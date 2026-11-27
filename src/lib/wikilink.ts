/**
 * `[[链接]]` 的解析口径（lint 与 dream 共用）。
 *
 * 为什么要抽出来：`zk_lint` 查「MEMORY 里的来源链接还指向活笔记吗」，`zk_dream` 查
 * 「这条候选是不是已经晋升进 MEMORY 了」—— 两处都要回答同一个问题（这个 `[[目标]]` 现在对应哪篇笔记），
 * 各写一份的话，解析顺序迟早分叉，于是同一份 MEMORY 在两个工具里给出不同答案。
 *
 * 顺序固定：原路径 → 加 `.md` → `archive/` 下同名 → 索引中的 ID → 活笔记标题 / 文件名。
 * 归档标题**不**反查：归档默认不进检索，再造一套索引就成了第二真相。
 * 索引没扫全时不把「没找到」当「不存在」：返回 `unknown`，由调用方决定怎么措辞。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../config/store.ts'
import { parseFrontmatter } from './frontmatter.ts'
import type { Completeness } from './zk.ts'

/** `[[路径]]` / `[[路径|别名]]` / `[[路径#小节]]` 都认，取路径部分 */
export const WIKI_LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g

/** 标题归一化：压空白 + 小写，不改字（中文不受影响，也不会把「A B」和「AB」当成同一个） */
export function normalizeTitle(title: string): string {
  return String(title ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * 「同一篇」的身份键：有稳定 id 就只看 id，老笔记 / 日记退回 path。
 * 改名 / 移动 / 重建索引不会改 frontmatter 里的 id，所以这个键不随检索地址漂移。
 */
export function noteKey(note: { id?: string; path: string }): string {
  const id = String(note.id ?? '').trim()
  return id ? `id:${id}` : `path:${note.path}`
}

/** 活笔记的索引：标题与文件名 → 路径，稳定 id → 路径 */
export interface WikiIndex {
  byTitle: Map<string, string>
  byId: Map<string, string>
}

export function wikiIndex(notes: Array<{ title: string; path: string; id?: string }>): WikiIndex {
  const byTitle = new Map<string, string>()
  const byId = new Map<string, string>()
  for (const note of notes) {
    for (const key of [normalizeTitle(note.title), normalizeTitle(path.basename(note.path, path.extname(note.path)))]) {
      if (key && !byTitle.has(key)) byTitle.set(key, note.path)
    }
    const id = String(note.id ?? '').trim()
    if (id && !byId.has(id)) byId.set(id, note.path)
  }
  return { byTitle, byId }
}

export type WikiStatus = 'live' | 'archived' | 'missing' | 'unknown'

export interface WikiResolution {
  status: WikiStatus
  /** 笔记本相对路径；未解析到路径时为空串 */
  path: string
  /**
   * true = 链接本身就写在 `archive/` 下（有意引用旧结论，supersede 重写入链就是这个形状）。
   * 只有「链接还停在旧路径、文件已经搬走」才算漂移 —— 两者都是 archived，但一个要报、一个不报。
   */
  explicit: boolean
}

function insideNotebook(cfg: Config, abs: string): boolean {
  const root = path.resolve(cfg.notebook)
  const p = path.resolve(abs)
  return p === root || p.startsWith(root + path.sep)
}

function isFile(abs: string): boolean {
  try { return fs.statSync(abs, { throwIfNoEntry: false })?.isFile() === true } catch { return false }
}

function fileStatus(abs: string): WikiStatus {
  try {
    return parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.status === 'superseded' ? 'archived' : 'live'
  } catch { return 'unknown' }
}

function relOf(cfg: Config, abs: string): string {
  return path.relative(cfg.notebook, abs).split(path.sep).join('/')
}

/** 把一个 `[[目标]]` 落到具体文件上：活笔记 / 已归档（含手工 status）/ 不存在 / 未能确认 */
export function resolveWikiTarget(
  cfg: Config, target: string, index?: WikiIndex, completeness: Completeness = 'complete',
): WikiResolution {
  const rel = String(target ?? '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
  if (!rel) return { status: 'missing', path: '', explicit: false }
  const candidates = /\.md$/i.test(rel) ? [rel] : [rel, `${rel}.md`]
  const archive = cfg.archiveDir.replace(/\/+$/, '')

  for (const candidate of candidates) {
    const abs = path.resolve(cfg.notebook, candidate)
    if (!insideNotebook(cfg, abs) || !isFile(abs)) continue
    const hit = relOf(cfg, abs)
    // 显式写 archive/ 路径 = 有意引用旧结论（supersede 就是这样重写入链的），不算漂移
    if (hit === archive || hit.startsWith(`${archive}/`)) {
      return { status: 'archived', path: hit, explicit: true }
    }
    return { status: fileStatus(abs), path: hit, explicit: false }
  }

  // 链接还停在废弃前的路径：文件已经搬进 archive/ —— 这正是要抓的漂移
  if (!rel.startsWith(`${archive}/`)) {
    for (const candidate of candidates) {
      const abs = path.resolve(cfg.notebook, archive, candidate)
      if (!insideNotebook(cfg, abs) || !isFile(abs)) continue
      return { status: 'archived', path: relOf(cfg, abs), explicit: false }
    }
  }

  // 稳定 ID 优先于标题；索引命中不是「活笔记」的证明，仍然核对文件状态。
  // 这样路径 / 标题 / id 三种写法对 `status: superseded` 给同一个答案。
  const indexed = index?.byId.get(rel) ?? index?.byTitle.get(normalizeTitle(rel))
  if (indexed) {
    const abs = path.resolve(cfg.notebook, indexed)
    if (insideNotebook(cfg, abs)) {
      const hit = relOf(cfg, abs)
      const status = hit === archive || hit.startsWith(`${archive}/`) ? 'archived' : fileStatus(abs)
      return { status, path: indexed, explicit: false }
    }
  }
  return { status: completeness === 'complete' ? 'missing' : 'unknown', path: '', explicit: false }
}
