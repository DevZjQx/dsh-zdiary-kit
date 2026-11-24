/**
 * R4 召回装配层（只读，检索之后的装配）。
 *
 * 检索（R1–R3）之后按词数预算把命中笔记拼成一段可直接读的上下文：
 * 只做机械装配，不读全文、不做语义判断 / LLM rerank、不跨回合 dedup、不新增 zk 进程。
 * 预算放不下就整条丢弃（不切半句）；`fit: 'degrade'` 时先降到索引行档再试一次，
 * 降级是显式状态（resolution / degraded），不是静默截断。检索侧的三态一并透出，
 * 免得「装配过的」被当成「全部命中」。
 */
import type { Config } from '../config/store.ts'
import { countWords } from './memory.ts'
import { entryPointsOf } from './entry-points.ts'
import type { EntryPoint } from './entry-points.ts'
import { archivedCounterparts } from './archive-probe.ts'
import type { CounterEntry } from './archive-probe.ts'
import { bumpUsage } from './usage.ts'
import { bumpRecall } from './recall-signal.ts'
import { searchNotesDetailed } from './zk.ts'
import type { Completeness, NoteRecord, SearchOptions } from './zk.ts'

export interface RecallOptions extends SearchOptions {
  /** 词数预算（countWords 口径：CJK 2 字 1 词）；缺省 500，夹紧到 1–5000 */
  budget?: number
  /** 预算放不下时的档位：`whole` 整条丢弃（缺省，输出与旧版逐字节一致）；`degrade` 先降到索引行档再试一次 */
  fit?: 'whole' | 'degrade'
}

export type RecallReason = 'included' | 'duplicate' | 'empty' | 'over-budget'

export interface RecallNote {
  title: string
  path: string
  absPath: string
  /** 15.6：`## Summary` 首段 / frontmatter summary；老笔记为空串 */
  summary: string
  included: boolean
  reason: RecallReason
  /** 仅 `fit: 'degrade'` 出现：这条以哪档分辨率装进正文（duplicate / empty / over-budget 不给） */
  resolution?: 'detail' | 'line'
}

export interface RecallResult {
  text: string
  used: number
  budget: number
  /** 沿用检索侧三态：装配只覆盖本次检索到的候选，不代表库里没有别的 */
  completeness: Completeness
  hasMore: boolean
  notes: RecallNote[]
  /** R9：MEMORY.md 的活条目（`via: query` 的来源可以不在本次结果里） */
  entryPoints: EntryPoint[]
  /** true = 命中的入口超过上限，只回了前几条（上限不许静默） */
  entryPointsTruncated: boolean
  /**
   * true = `via: 'query'` 的入口已经写进 `text`（占同一份预算）；false = 预算放不下，还没写。
   * 给 render 用：这是结构化状态，不要靠 `text.includes('入口…')` 反推 —— 笔记正文里也可能有那串字。
   */
  entryPointsInText: boolean
  /** 死胡同探针：归档里与本次候选同名的废弃结论（零子进程；没有就是空数组） */
  counterEntries: CounterEntry[]
  /** true = 归档扫描触到上限，只看了前 N 篇（没看全 ≠ 没有） */
  counterEntriesTruncated: boolean
  /** 仅 `fit: 'degrade'` 出现：以 line 档装配的条数（降级是显式状态，不是静默截断） */
  degraded?: number
}

export const DEFAULT_RECALL_BUDGET = 500
export const MAX_RECALL_BUDGET = 5_000
export const DEFAULT_RECALL_LIMIT = 30
export const MAX_RECALL_LIMIT = 200
/** line 档的固定截断点：detail 取前 40 词（countWords 口径）。固定规则渲染，不按剩余预算切半句 */
export const MAX_LINE_WORDS = 40

/** 与 memory.ts 的 countWords 同一口径的 CJK 判定；不带 g flag，逐字 test 不会被 lastIndex 坑 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/

/**
 * 按 countWords 口径截前 max 词：CJK 2 字 1 词（逐字累加、ceil 进位），
 * 连续非 CJK 非空白算 1 词。超限就在那半个 CJK 字 / 那个词之前截断 ——
 * 截断点是固定的（MAX_LINE_WORDS），属于 line 档格式的一部分，不是按剩余预算切半句。
 */
function truncateWords(text: string, max: number): string {
  if (max <= 0) return ''
  let cjk = 0
  let latin = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch)) { i += 1; continue }
    if (CJK_CHAR.test(ch)) {
      if (Math.ceil((cjk + 1) / 2) + latin > max) break
      cjk += 1
      i += 1
      continue
    }
    let j = i
    while (j < text.length && !/\s/.test(text[j]!) && !CJK_CHAR.test(text[j]!)) j += 1
    if (Math.ceil(cjk / 2) + latin + 1 > max) break
    latin += 1
    i = j
  }
  return text.slice(0, i).trimEnd()
}

/** 分组键：type 优先，其次首个标签，都没有归「未分类」。分组只决定装配的轮转顺序，组内保持检索顺序 */
function groupOf(n: NoteRecord): string {
  if (n.type) return n.type
  if (n.tags.length) return '#' + n.tags[0]
  return '未分类'
}

/** 各轮转一次地取：预算不会被排在最前的那一类全吃掉 */
function roundRobin(notes: NoteRecord[]): NoteRecord[] {
  const groups = new Map<string, NoteRecord[]>()
  for (const n of notes) {
    const key = groupOf(n)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(n)
  }
  const queues = [...groups.values()]
  const out: NoteRecord[] = []
  for (let round = 0; out.length < notes.length; round += 1) {
    let added = false
    for (const q of queues) {
      if (q[round]) { out.push(q[round]); added = true }
    }
    if (!added) break
  }
  return out
}

/** 与 feature.ts 的 detailOf 同口径：15.6 先用 summary，空串再退回 snippet / lead（lead 实测就是 H1） */
function detailOf(n: NoteRecord): string {
  return n.summary || (n.snippet && n.snippet !== n.lead ? n.snippet : (n.lead ?? ''))
}

function entryText(n: NoteRecord, index: number): string {
  const badges = [n.type, ...n.tags.map((t) => '#' + t)].filter(Boolean)
  const meta = [n.absPath || n.path, `全文 ${n.words} 词`, ...badges].filter(Boolean).join(' · ')
  const detail = detailOf(n)
  return `## ${index + 1}. ${n.title || n.path}\n${meta}${detail ? '\n\n' + detail : ''}`
}

/** line 档（索引行）：`· 标题 — detail 前 40 词 · 绝对路径`。detail 与 entryText 同一份 detailOf 口径 */
function lineText(n: NoteRecord): string {
  const title = n.title || n.path
  const detail = truncateWords(detailOf(n), MAX_LINE_WORDS)
  return detail
    ? `· ${title} — ${detail} · ${n.absPath || n.path}`
    : `· ${title} · ${n.absPath || n.path}`
}

/**
 * 一次检索 + 内存装配。候选数由 opts.limit 决定（缺省 30），不再为装配多起一个 zk 进程；
 * 每条附 absPath，需要全文时仍由宿主原生 read 取。
 */
export async function assembleRecall(cfg: Config, opts: RecallOptions = {}, signal?: AbortSignal): Promise<RecallResult> {
  const budget = Math.min(MAX_RECALL_BUDGET, Math.max(1, Math.trunc(Number(opts.budget) || DEFAULT_RECALL_BUDGET)))
  const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, Math.trunc(Number(opts.limit) || DEFAULT_RECALL_LIMIT)))
  // degrade 是装配档位，不是检索参数：别把它透传给 zk
  const { fit: fitOpt, ...searchOpts } = opts
  const degrade = fitOpt === 'degrade'
  const result = await searchNotesDetailed(cfg, {
    ...searchOpts,
    limit,
    sort: opts.sort ?? (opts.query ? 'relevance' : 'created-desc'),
  }, signal)

  const items: RecallNote[] = []
  const seen = new Set<string>()
  // R9：入口卡排在装配正文之前。`via: 'query'` 的条目指向的笔记可以不在本次结果里 ——
  // 这是卢曼的索引方向（关键词 → 卡号），`via: 'result'` 那些已经在这段正文里，不重复占预算。
  const entryPoints = entryPointsOf(cfg, result.notes, { query: opts.query })
  let entryPointsInText = false
  const entryLines = entryPoints.points.filter((p) => p.via === 'query')
    .map((p) => `· ${p.entry} → ${p.resolved ? p.absPath : `[[${p.title}]]（用 zk_walk 走进去）`}`)
  let text = ''
  if (entryLines.length) {
    const block = `入口（MEMORY 命中）：\n${entryLines.join('\n')}`
    if (countWords(block) <= budget) {
      text = block
      entryPointsInText = true
    }
  }
  let used = text ? countWords(text) : 0
  let index = 0
  let degraded = 0
  for (const n of roundRobin(result.notes)) {
    const note: RecallNote = {
      title: n.title, path: n.path, absPath: n.absPath, summary: n.summary, included: false, reason: 'over-budget',
    }
    if (seen.has(n.path)) {
      note.reason = 'duplicate'
      items.push(note)
      continue
    }
    seen.add(n.path)
    const detail = detailOf(n)
    if (!n.title && !detail) {
      note.reason = 'empty'
      items.push(note)
      continue
    }
    const entry = entryText(n, index)
    // 整条试算：分隔符也计入预算，且 countWords 的 CJK 边界让逐条累加不准，直接算整段最稳
    const candidate = text ? text + '\n\n' + entry : entry
    const words = countWords(candidate)
    if (words > budget) {
      // degrade：detail 放不下先降 line 档再试一次；line 也放不下才记 over-budget。
      // line 档不占 `## N.` 编号（索引行没有编号），编号仍只数 detail 档
      if (degrade) {
        const lineCandidate = text ? text + '\n\n' + lineText(n) : lineText(n)
        const lineWords = countWords(lineCandidate)
        if (lineWords <= budget) {
          text = lineCandidate
          used = lineWords
          note.included = true
          note.reason = 'included'
          note.resolution = 'line'
          degraded += 1
          items.push(note)
          continue
        }
      }
      note.reason = 'over-budget'
      items.push(note)
      continue
    }
    text = candidate
    used = words
    note.included = true
    note.reason = 'included'
    if (degrade) note.resolution = 'detail'
    index += 1
    items.push(note)
  }

  const counters = opts.includeArchived
    ? { entries: [] as CounterEntry[], scanned: 0, truncated: false }
    : archivedCounterparts(cfg, result.notes, { query: opts.query })
  bumpUsage(cfg, [
    'recall',
    ...(entryPoints.points.length ? ['entryPoints' as const] : []),
    ...(counters.entries.length ? ['counterEntries' as const] : []),
  ])
  bumpRecall(cfg, result.notes.map((n) => ({ path: n.path, title: n.title })), 'recall')
  return {
    text, used, budget,
    completeness: result.completeness,
    hasMore: result.hasMore,
    notes: items,
    entryPoints: entryPoints.points,
    entryPointsTruncated: entryPoints.truncated,
    entryPointsInText,
    counterEntries: counters.entries,
    counterEntriesTruncated: counters.truncated,
    // 新字段只在 degrade 模式出现：whole 模式保持旧返回形状，无损 JSON 与旧输出逐字节一致
    ...(degrade ? { degraded } : {}),
  }
}
