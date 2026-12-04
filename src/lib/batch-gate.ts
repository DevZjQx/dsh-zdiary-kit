/**
 * `zk_batch` 的写入前闸门：只判「确定可判」的形状，语义判断一律不碰。
 *
 * 判据全部复用既有实现，这里只把结论从「写完之后提示」挪到「写之前拦住」：
 *   · 空模板小节：根因写在 lib/sections.ts 头注释里 —— 正文第一行就是自己起的 `## x` 时，
 *     模板的 `## Content` / `## Key claims` 槽必然空着（`{{content}}` 落在它们下面）。
 *     写前用**真实模板 + 正文**渲染一遍，再交给 sections.ts 判（`templateSlotBlock`）：
 *     「槽空着」与第一行是不是中性小节无关，正文以 `## Summary` 开头、后面再起 `## 证据`
 *     时一样会空（只盯第一行会漏判这一整类）。模板读不到时退回只看第一行的粗判据。
 *   · 标签只差大小写（`similarTags` 的 kind === 'case'）：无歧义，硬拒并给出库里已有的写法。
 *   · 标签互为包含 / 字符相近（kind === 'similar'）：有歧义（`记忆` ⊂ `AI记忆` 可能是两件事），
 *     只警告 —— 与 zk_new 的既有口径一致（`tagHints` 注释：新标签本身是正常写作）。
 *
 * 这里不做的事：不判断标题是否「该合并」、不看正文是否「收紧」、不猜标签语义。
 * 那些没有 oracle，归人。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Config } from '../config/store.ts'
import { effectivePaths, normGroupPath, parseGroupBlocks } from './notebook-config.ts'
import { TEMPLATE_CONTENT_SLOTS, emptyTemplateSlots } from './sections.ts'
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
 *
 * 注意这是**粗判据**：它只看第一行，放行 `## Summary` 不代表整篇不错位（后面再起
 * `## 证据` 就会让 Key claims / Quotes 空着）。能读模板时以 `templateSlotBlock` 为准，
 * 这里只做模板读不到时的兜底。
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

/** 模板名 → 绝对路径：zk 的规则是「绝对路径或 ~/ 原样，其余相对 .zk/templates/」 */
function templateAbsPath(notebook: string, name: string): string {
  if (name.startsWith('~/')) return path.join(os.homedir(), name.slice(2))
  if (path.isAbsolute(name)) return name
  return path.join(notebook, '.zk', 'templates', name)
}

/** `[note] template`（zk 默认 default.md）；只读到下一个 section 为止。 */
function defaultTemplateName(configText: string): string {
  let section = ''
  for (const line of configText.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line)
    if (header) {
      section = header[1]!.trim()
      continue
    }
    if (section !== 'note') continue
    const hit = /^\s*template\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line)
    if (hit) return (hit[1] ?? hit[2] ?? '').trim() || 'default.md'
  }
  return 'default.md'
}

/**
 * 新笔记会命中哪个模板：给了 group 就用那个组（zk `-g` 会按组选模板），
 * 否则按目录找路径前缀命中的组（zk 0.15：最具体的那条赢），再回退到 `[note] template`。
 */
function templateNameFor(configText: string, dir: string, group?: string): string {
  const blocks = parseGroupBlocks(configText)
  if (group) {
    const named = blocks.get(group)
    if (named && !named.duplicate) return named.template?.trim() || defaultTemplateName(configText)
  }
  const target = normGroupPath(dir)
  let best: { path: string; template: string | null } | null = null
  for (const block of blocks.values()) {
    const paths = effectivePaths(block)
    if (!paths) continue
    for (const raw of paths) {
      const prefix = normGroupPath(raw)
      if (prefix !== '' && target !== prefix && !target.startsWith(prefix + '/')) continue
      if (!best || prefix.length > best.path.length) best = { path: prefix, template: block.template }
    }
  }
  return best?.template?.trim() || defaultTemplateName(configText)
}

/**
 * 用真实模板预演这篇笔记会长成什么样，再交给 sections.ts 判空槽。
 *
 * sections.ts 的判据是「内容槽空着 + 另有非槽非中性的 h2 有内容」，跟第一行是不是中性小节
 * 无关：正文以 `## Summary` 开头、后面再起 `## 证据` 时，模板的 Key claims / Quotes 一样空着
 * （zk_new 落盘后报的就是这个）。只看第一行会漏掉这一整类，所以这里渲染整篇再判。
 *
 * 模板读不到、或没有 `{{content}}` 时不猜：返回空串，交给 `leadingHeadingBlock` 兜底。
 */
export function templateSlotBlock(
  cfg: Config,
  notebookConfig: string,
  dir: string,
  body: string,
  group?: string,
): string {
  const name = templateNameFor(notebookConfig, dir, group)
  let template: string
  try {
    template = fs.readFileSync(templateAbsPath(cfg.notebook, name), 'utf8')
  } catch {
    return ''
  }
  if (!template.includes('{{content}}')) return ''
  const slots = emptyTemplateSlots(template.replaceAll('{{content}}', body)).map((slot) => slot.heading)
  if (!slots.length) return ''
  return `正文会让模板 ${name} 的内容槽空着：${slots.join('、')} —— 正文写在了模板小节外面。` +
    '两种修法：把这段内容并进模板已有的小节（删掉自己起的那行标题，让它成为该小节的开头），或者换一个文档结构。'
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
