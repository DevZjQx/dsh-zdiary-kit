/**
 * zk_memory_report：MEMORY 现行条目、计数与检索命中观测（只报告，不执行）。
 *
 * 报告只用两类现成数据：
 *   · MEMORY.md 的现行条目（退役条目不算）与来源链接；
 *   · recall-signal.ts 的 sidecar 命中记录（count / last / days / queryKinds）。
 *
 * 边界：
 *   · 只读：不写盘、不改 MEMORY 一个字、不写 sidecar；
 *   · 零 LLM：全部是机械聚合与日期算术；
 *   · 命中只表示「检索结果包含来源」，不代表条目被阅读过；
 *   · 直接路径用本地 fs 解析，0 个 zk 子进程；只有展示的链接里仍有未解析目标时，
 *     才做一次有上限的 zk 扫描（`scanNotes`，最多 MAX_SCAN 条，触顶/解析失败即不完整）；
 *   · 扫描不完整时，未能确认的目标是 `unknown`，不是「断链」。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../config/store.ts'
import { countWords } from './memory.ts'
import { daysSinceDate, entryDate, isRetiredEntry, splitMemoryEntries } from './memory-format.ts'
import { hasRecallSignal, readRecallSignal, recallEntryOf, RECALL_PROTECT_DAYS } from './recall-signal.ts'
import { retireEntrySummary, sourceTargetsOf } from './retire.ts'
import { resolveWikiTarget, wikiIndex } from './wikilink.ts'
import type { WikiStatus } from './wikilink.ts'
import { hasNotebook, MAX_SCAN, scanNotes } from './zk.ts'
import { memoryClaimId, readMemoryVerifications } from './memory-verification.ts'
import type { VerificationVerdict } from './memory-verification.ts'

/** hot 的界：最近这么多天内观测到命中。与 warm 的 RECALL_PROTECT_DAYS = 30 配对使用。 */
export const HOT_DAYS = 7

export type MemoryBand = 'hot' | 'warm' | 'cold' | 'never'
export type BandFilter = 'all' | MemoryBand

export interface MemoryReportSource {
  /** 条目里的 `[[目标]]` 原文（去重后） */
  target: string
  /** live = 活笔记；archived = 归档或手工 status: superseded；missing = 确认不存在；unknown = 未能确认 */
  status: WikiStatus
}

export interface MemoryReportEntry {
  claimId: string
  verdict: VerificationVerdict
  /** 条目首行摘要（≤100 字，与 dream 的 retireCandidates 同一份口径） */
  entry: string
  /** YYYY-MM-DD；没有可解析的日期时为空串 */
  date: string
  /** 距今天数；无日期为 -1（不猜日期） */
  ageDays: number
  /** 整条词数（countWords，中文 2 字 1 词） */
  words: number
  /** 仅观测开启且有命中记录时出现：最近一次观测到命中的日期 */
  lastRecall?: string
  /** 仅观测开启且有命中记录时出现：观测到命中的不同日期数（sidecar 的 days.length） */
  recallDays?: number
  /** 仅观测开启且有命中记录时出现：命中过的检索种类数（sidecar 的 queryKinds.length） */
  recallKinds?: number
  /** 条目里每个 `[[来源]]` 的落地状态 */
  sources: MemoryReportSource[]
  /**
   * 仅观测开启时出现；年轻且无命中记录（age ≤ 30 天）的条目不分档。
   * never = 条目超过 30 天且没有观测到命中 —— 不是「没人用」，更不是「没读过」。
   */
  band?: MemoryBand
}

export interface MemoryReport {
  /** false = 命中观测关闭或数据不可用；此时不返回 band / lastRecall */
  signalActive: boolean
  entries: MemoryReportEntry[]
  /** 对全部现行条目统计（不受 limit 分页 / band 过滤影响）；观测关闭时四个 band 计数都是 0 */
  counts: { total: number; hot: number; warm: number; cold: number; never: number }
}

export interface MemoryReportOptions {
  /** 最多列几条（钳 1–200，默认 50）；不影响 counts */
  limit?: number
  /** 只看哪个 band（默认 all）；观测关闭时没有 band 可过滤，等于 all */
  band?: BandFilter
  /** 测试用；默认 now */
  now?: Date
  /** 测试用：本次 zk 扫描上限（默认 MAX_SCAN）；触顶时未解析目标记 unknown */
  scanLimit?: number
}

/**
 * band 判据（纯机械）：
 *   · hot = HOT_DAYS(7) 天内观测到命中；warm = RECALL_PROTECT_DAYS(30) 天内；cold = 有记录但更久；
 *   · never = 无命中记录且 age > 30 天；
 *   · 无命中记录但 age ≤ 30 天 → null（太新，「没有记录」还不是「从未被用」）。
 * 仅在观测开启时调用；关闭时 band 字段整体不出现。
 */
export function bandOfEntry(row: { lastRecall: string; ageDays: number }, now: Date): MemoryBand | null {
  if (row.lastRecall) {
    const days = daysSinceDate(row.lastRecall, now)
    // 有记录但日期坏得算不出天数：当「有记录但不在保护期内」（cold），不假装它没被用过
    if (days === null) return 'cold'
    if (days <= HOT_DAYS) return 'hot'
    if (days <= RECALL_PROTECT_DAYS) return 'warm'
    return 'cold'
  }
  if (row.ageDays > RECALL_PROTECT_DAYS) return 'never'
  return null
}

/** 空的索引：路径式目标照样能解析（纯 fs 检查），标题 / id 式会返回 unknown */
const EMPTY_INDEX = wikiIndex([])

/**
 * MEMORY 条目级报告。纯读：MEMORY.md + sidecar（可选）+ 至多一次有上限的 zk 扫描。
 * entries 只列现行条目（退役条目不算）。
 */
export async function memoryReport(
  cfg: Config,
  opts: MemoryReportOptions = {},
  signal?: AbortSignal,
): Promise<MemoryReport> {
  const now = opts.now ?? new Date()
  const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)))
  const bandFilter = opts.band && opts.band !== 'all' ? opts.band : undefined
  const recallSignal = readRecallSignal(cfg)
  const signalActive = hasRecallSignal(recallSignal)

  let body = ''
  try { body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8') } catch { /* 缺文件 = 空报告 */ }
  const rows = splitMemoryEntries(body).filter((entry) => !isRetiredEntry(entry))

  const counts = { total: rows.length, hot: 0, warm: 0, cold: 0, never: 0 }
  const annotated = rows.map((entry) => {
    const date = entryDate(entry) ?? ''
    // 观测关闭时连 lookup 都不碰：band / lastRecall 整体缺失，输出退化成纯日期表
    const last = signalActive ? recallEntryOf(recallSignal, entry) : null
    const ageDays = date ? (daysSinceDate(date, now) ?? -1) : -1
    const band = signalActive ? bandOfEntry({ lastRecall: last?.last ?? '', ageDays }, now) : null
    if (band) counts[band] += 1
    return { entry, date, last, ageDays, band }
  })

  const shown = annotated
    .filter((row) => !signalActive || !bandFilter || row.band === bandFilter)
    .slice(0, limit)
    .map((row) => ({ ...row, targets: sourceTargetsOf(row.entry) }))

  // 直接路径用空索引先解析一遍：路径式目标不依赖索引，也就不需要 zk。
  // 只有仍未解析的目标才值得付出一次有上限的扫描。
  const resolved = new Map<string, WikiStatus>()
  const unresolved: string[] = []
  for (const { targets } of shown) {
    for (const target of targets) {
      if (resolved.has(target)) continue
      const hit = resolveWikiTarget(cfg, target, EMPTY_INDEX, 'unknown')
      resolved.set(target, hit.status)
      if (hit.status === 'unknown' && !hit.path) unresolved.push(target)
    }
  }
  if (unresolved.length && hasNotebook(cfg)) {
    try {
      const scanLimit = Math.min(MAX_SCAN, Math.max(1, Math.trunc(opts.scanLimit ?? MAX_SCAN)))
      const scan = await scanNotes(cfg, { limit: scanLimit }, signal)
      const index = wikiIndex(scan.notes)
      for (const target of unresolved) {
        resolved.set(target, resolveWikiTarget(cfg, target, index, scan.completeness).status)
      }
    } catch (err) {
      // zk 不可用：保留直接路径的核实结果，其余仍是未知（不是断链）。
      if (signal?.aborted) throw err
    }
  }

  const verdicts = new Map(readMemoryVerifications(cfg).map((record) => [record.claimId, record.verdict]))
  const entries: MemoryReportEntry[] = shown.map(({ entry, date, last, ageDays, band, targets }) => ({
    claimId: memoryClaimId(entry),
    verdict: verdicts.get(memoryClaimId(entry)) ?? 'pending',
    entry: retireEntrySummary(entry),
    date,
    ageDays,
    words: countWords(entry),
    ...(last ? { lastRecall: last.last, recallDays: last.days.length, recallKinds: last.queryKinds.length } : {}),
    sources: targets.map((target) => ({ target, status: resolved.get(target) ?? 'unknown' })),
    ...(band ? { band } : {}),
  }))

  return { signalActive, entries, counts }
}
