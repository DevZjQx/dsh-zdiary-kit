/**
 * `zk_batch` 的写入前闸门：只判「确定可判」的形状，语义判断一律不碰。
 *
 * 判据全部复用既有实现，这里只把结论从「写完之后提示」挪到「写之前拦住」：
 *   · 空模板小节：根因写在 lib/sections.ts 头注释里 —— 正文第一行就是自己起的 `## x` 时，
 *     模板的 `## Content` / `## Key claims` 槽必然空着（`{{content}}` 落在它们下面）。
 *     写前只看正文形状即可，不必等文件建出来再读一遍。判据与之对齐：正文第一行是
 *     **模板自己的槽或中性小节**时不算错位（那种情况 sections.ts 也不会报）。
 *   · 标签只差大小写（`similarTags` 的 kind === 'case'）：无歧义，硬拒并给出库里已有的写法。
 *   · 标签互为包含 / 字符相近（kind === 'similar'）：有歧义（`记忆` ⊂ `AI记忆` 可能是两件事），
 *     只警告 —— 与 zk_new 的既有口径一致（`tagHints` 注释：新标签本身是正常写作）。
 *
 * 这里不做的事：不判断标题是否「该合并」、不看正文是否「收紧」、不猜标签语义。
 * 那些没有 oracle，归人。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../config/store.ts'
import { TEMPLATE_CONTENT_SLOTS } from './sections.ts'
import { similarTags } from './similar.ts'
import { absPathOf, inArchive, ZkError } from './zk.ts'
import type { NoteRecord } from './zk.ts'

/**
 * sections.ts 的 `NEUTRAL_SECTIONS` 没有导出，这里同步一份。
 * 它决定「正文第一行是 `## Summary` / `## Links` 时算不算错位」——改那边要改这边。
 */
const NEUTRAL_SECTIONS: readonly string[] = ['summary', '摘要', 'links', '链接']

const normalizeHeading = (title: string): string => title.trim().replace(/\s+/g, ' ').toLowerCase()

/** 标题键：批内查重用。比 createNote 的 normalizeTitle 更宽松（多收一次 NFKC），只用于「是不是同一个」 */
export function titleKey(title: string): string {
  return String(title ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * 正文第一行就是自己起的二级标题 → 返回拦截原因（空串 = 放行）。
 *
 * 为什么只认 `##`：sections.ts 的 ad-hoc 判据只看 level 2；正文以 `#` 开头不会让内容槽「错位」。
 * 为什么放行模板自己的槽：正文第一行写 `## Content` 时槽不空，sections.ts 不报（那会多出一个
 * 重复标题，属于 zk_new 描述里已经提醒的另一件事，不在这里拦）。
 */
export function leadingHeadingBlock(body: string): string {
  const first = String(body ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '')
  if (!first) return ''
  const m = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(first)
  if (!m) return ''
  const level = (m[1] ?? '').length
  const title = (m[2] ?? '').replace(/[ \t]+#+$/, '').trim()
  if (level !== 2 || !title) return ''
  const key = normalizeHeading(title)
  if (TEMPLATE_CONTENT_SLOTS.includes(key) || NEUTRAL_SECTIONS.includes(key)) return ''
  return `正文第一行是「## ${title}」：模板的内容槽（## Content / ## Key claims / ## Quotes）会空着，正文被写到了槽外面。` +
    '两种修法：把这段内容并进模板已有的小节（这行标题删掉，让它成为该小节的开头），或者换一个文档结构。'
}

export interface TagCollision {
  /** 本次要写的标签（原样） */
  input: string
  /** 库里已有的写法 */
  existing: string
  /** 已有写法被多少篇用过 */
  count: number
}

export interface TagGateResult {
  /** 只差大小写：无歧义，硬拒 */
  blocked: TagCollision[]
  /** 互为包含 / 字符相近：有歧义，只警告 */
  warnings: TagCollision[]
}

/** 标签闸门：`case` 硬拒、`similar` 只警告，判据与写出路径共用 lib/similar.ts 的 same 一份 */
export function tagGate(
  tags: readonly string[],
  inventory: Iterable<{ tag: string; count: number }>,
): TagGateResult {
  const blocked: TagCollision[] = []
  const warnings: TagCollision[] = []
  const seen = new Set<string>()
  for (const raw of tags) {
    for (const hit of similarTags(raw, inventory, 2)) {
      const key = `${hit.kind}:${hit.tag}`
      // 同一条操作里 #LLM 与 #llm 都写时，别把同一个已有标签报两遍
      if (seen.has(key)) continue
      seen.add(key)
      const collision = { input: String(raw), existing: hit.tag, count: hit.count }
      if (hit.kind === 'case') blocked.push(collision)
      else warnings.push(collision)
    }
  }
  return { blocked, warnings }
}

/**
 * 标签清单：与 createNote 算 `tagHints` 的口径一致（归档里的旧词汇不算）。
 * `extra` 是本次批量里前面几条刚写进去的标签 —— 批内自撞也要看得见。
 */
export function tagInventory(
  cfg: Config,
  notes: readonly NoteRecord[],
  extra?: ReadonlyMap<string, number>,
): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>()
  for (const note of notes) {
    if (inArchive(cfg, note.path)) continue
    for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  }
  for (const [tag, n] of extra ?? []) counts.set(tag, (counts.get(tag) ?? 0) + n)
  return [...counts].map(([tag, count]) => ({ tag, count }))
}

/** 绑定笔记本、写入配置、同一组有序操作和索引快照。索引排序不参与指纹。 */
export function snapshotStamp(
  cfg: Config, notebookConfig: string, notes: readonly NoteRecord[], ops: Array<Record<string, unknown>>,
): string {
  const hash = createHash('sha256')
  hash.update(JSON.stringify([cfg.notebook, cfg.structure, cfg.notesDir, cfg.dailyDir,
    cfg.dailyGroup, cfg.archiveDir, cfg.defaultTags, notebookConfig,
    ops.map((op) => Object.entries(op).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))]))
  const rows = notes.map((note) => JSON.stringify([note.path, note.title, note.id, note.modified, [...note.tags].sort()]))
  for (const row of rows.sort()) hash.update('\n' + row)
  return hash.digest('hex')
}

/**
 * 库里的同标题重名（写前预判，口径抄 createNote）：
 *   · flat：任意非归档笔记同标题即撞（createNote 的 dupCheck 就是这个）；
 *   · layered：同目录同标题才撞，不同目录允许同名。
 * 与 createNote（lib/zk.ts 的 `dupCheck` 分支）保持同一判据，改那边要改这边。
 */
export function existingTitleDup(
  cfg: Config,
  notes: readonly NoteRecord[],
  title: string,
  dir: string,
): NoteRecord | null {
  const key = titleKey(title)
  if (!key) return null
  const dirKey = dir.replace(/\/+$/, '')
  return notes.find((note) => !inArchive(cfg, note.path)
    && (cfg.structure === 'layered' ? path.posix.dirname(note.path) === dirKey : true)
    && titleKey(note.title) === key) ?? null
}

const NOTE_EXT = /\.(md|markdown|org|txt)$/i

/** 与 core 的 normalizeNoteName 同口径；原始 name 仍交给 createNote，避免重复去后缀。 */
export function batchName(raw: string): string {
  const name = raw.trim().replace(NOTE_EXT, '')
  if (!name || name.startsWith('.') || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || Buffer.byteLength(name) > 252) {
    throw new ZkError('无效的 name：只给文件名，不带目录，且不超过 252 字节')
  }
  return name
}

/** 给了 name 时，目标文件是否已经存在（createNote 按 basename 查撞名）。 */
export function existingNameClash(cfg: Config, dir: string, wanted: string): string {
  let entries: string[]
  try {
    entries = fs.readdirSync(absPathOf(cfg, dir))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
  const hit = entries.find((file) => path.basename(file, path.extname(file)) === wanted)
  return hit ? path.posix.join(dir, hit) : ''
}
