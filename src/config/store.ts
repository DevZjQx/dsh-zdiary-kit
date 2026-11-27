/**
 * 配置：默认值 + 白名单 + 归一化（宿主、设置页、CLI 三处共用这一份）。
 *
 * 只有一个配置文件：~/.dsh/zdiary/zdiary.config.json。
 * 设置页通过 keys 白名单合并 —— 加字段只改这里，不存在第二处。
 *
 * 多笔记本：`notebooks` 是「名字 → {path, structure}」，`active` 是当前那个的名字。
 * 路径与结构都是**笔记本自己的属性**，跟着条目落盘；派生值只有两个，都不落盘、都不可写：
 *   · `notebook` = notebooks[active].path 解析后的绝对路径；
 *   · `structure` = notebooks[active].structure（当前笔记本的结构模式）。
 * 磁盘上笔记本只有一个真相，就是 notebooks + active —— 没有第二个能盖过它的键。
 * 老配置只有 `notebook`（或 structure 是全局键）：读进来一次性迁进 `notebooks.default`，
 * 之后就不再有双向合并 —— notebooks 存在时，散落的 `notebook` 顶层键只当没看见。
 */
import fs from 'node:fs'
import path from 'node:path'
import { CFG_FILE, CFG_LOCK, defaultNotebook, expandHome, processWorkspace, resolveInWorkspace } from './paths.ts'
import { fileStamp } from '../lib/file-stamp.ts'
import { withFileLockSync } from '../lib/lock.ts'
import { readJson, writeJson } from '../lib/json-file.ts'

/** 结构模式：flat = 只有 notes/ + 日记；layered = raw/notes 分类目录/archive + 三套模板 */
export type Structure = 'flat' | 'layered'

/** 一个笔记本 = 一条记录：路径 + 它自己的结构模式 */
export interface NotebookEntry {
  /** 路径（未解析：空 = <工作区>/zdiary，相对路径按工作区解析） */
  path: string
  /** 这个笔记本的结构模式（目录长什么样是库的属性，不是用户的） */
  structure: Structure
}

export interface Config {
  /** 当前笔记本根目录（= notebooks[active].path 解析后；派生，不落盘、不可写） */
  notebook: string
  /** 全部笔记本：名字 → 记录 */
  notebooks: Record<string, NotebookEntry>
  /** 当前笔记本的名字（notebooks 的键） */
  active: string
  /** 当前笔记本的结构（= notebooks[active].structure；派生视图，落盘在条目里） */
  structure: Structure
  /** 普通笔记放哪个子目录（相对笔记本） */
  notesDir: string
  /** 日记放哪个子目录（相对笔记本） */
  dailyDir: string
  /** zk 配置里的 group 名（日记模板组） */
  dailyGroup: string
  /** 新笔记默认追加的标签（可空） */
  defaultTags: string[]
  /** 单次读取上限（字符）：zk-kit read 与 [alias] 工具的输出截断 */
  maxReadChars: number
  /**
   * 是否把笔记本 `.zk/config.toml` 的 `[alias]` 注册成 `zk_<名>` 工具。
   * 默认关：别名是 `$SHELL -c` 执行的任意命令，注册成工具等于把它交到模型手里 ——
   * 要显式打开（`zk-kit config set aliasTools=true`），不是默认生效。
   */
  aliasTools: boolean
  /** 启动时读取：在支持的宿主上按会话开放内置工具，默认关闭。 */
  skillFirst?: boolean
  /**
   * 是否记录召回信号 sidecar：`.zk/dsh-recall.json` 只按 path 聚合「哪篇 / 哪天 / 哪类检索命中」，
   * 不记查询词、不记正文、不上报。默认关：关掉时不读不写，`zk_dream` / `zk_context` 输出与老版一致；
   * 打开后这份信号才用于 topCited 排序、退役保护、同日淘汰与周审审计流。
   */
  recallSignal: boolean
  /** 注入预算（词）：AGENTS.md + USER.md + MEMORY.md 的总载荷，中文按 2 字 1 词 */
  memoryBudgetWords: number
  /** 人格上限（词）：PERSONA.md 上限；超了只告警，不截断 */
  personaBudgetWords: number
  /**
   * 全图统计上限（篇）：库超过这个数时不再建全图 —— zk_dream 跳过入链统计，
   * zk_lint 的单向链接改按篇反查。默认 2000，0 = 永不建全图。
   */
  graphBudgetNotes: number
  /** 归档目录（supersede 后的笔记搬到这里，保留原相对路径） */
  archiveDir: string
  /** 内置 zk 的版本（安装/升级用，不带 v） */
  zkVersion: string
  /** 显式指定 zk 可执行文件；留空 = 自动找 */
  zkPath: string
}

/** 默认笔记本的名字（老配置迁移过来的那个也叫这个） */
export const DEFAULT_NOTEBOOK_NAME = 'default'
/** 笔记本名：只接受文件名友好的字符，1-32 个 */
const NOTEBOOK_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/
/** 上限 50 个：再多就是填错了，别让配置无限长 */
const MAX_NOTEBOOKS = 50
/** 落盘与 patch 里的派生键：notebook 纯派生、structure 有专门语义、notebooks 整体替换 —— 都不走通用合并 */
const DERIVED_KEYS = new Set(['notebook', 'structure', 'notebooks'])

/** 名字合法吗（add / use 前先问，别让非法键进 JSON） */
export function isNotebookName(name: string): boolean {
  return NOTEBOOK_NAME_RE.test(String(name ?? '').trim())
}

export const DEFAULTS: Config = {
  // 两个派生值：normalizeConfig 算出来，这里只是占位（不参与落盘，也不单独使用）
  notebook: '',
  notebooks: { [DEFAULT_NOTEBOOK_NAME]: { path: '', structure: 'flat' } },
  active: DEFAULT_NOTEBOOK_NAME,
  structure: 'flat',
  notesDir: 'notes',
  dailyDir: 'journal',
  dailyGroup: 'daily',
  defaultTags: [],
  maxReadChars: 20_000,
  aliasTools: false,
  skillFirst: false,
  recallSignal: false,
  memoryBudgetWords: 500,
  personaBudgetWords: 240,
  graphBudgetNotes: 2_000,
  archiveDir: 'archive',
  zkVersion: '0.15.7',
  zkPath: '',
}

export const CONFIG_KEYS: ReadonlyArray<keyof Config> = Object.keys(DEFAULTS) as Array<keyof Config>

const clamp = (n: number, min: number, max: number, fallback: number): number =>
  Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback

/** 子目录只接受相对路径（防止 `/` 或 `../` 把笔记写到笔记本外面） */
function relativeDir(raw: unknown, fallback: string): string {
  const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!s) return fallback
  const parts = s.split('/').filter((p) => p && p !== '.' && p !== '..')
  return parts.length ? parts.join('/') : fallback
}

function tags(raw: unknown): string[] {
  const list: unknown[] = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，\s]+/)
  const out: string[] = []
  for (const item of list) {
    const t = String(item ?? '').trim().replace(/^#+/, '')
    if (!t || /[\s#]/.test(t)) continue
    if (!out.includes(t)) out.push(t)
    if (out.length >= 20) break
  }
  return out
}

/** 结构值：只认 flat / layered，其它一律退回 fallback（structure=xyz → flat，回显里会点名） */
function structureOf(raw: unknown, fallback: Structure): Structure {
  return raw === 'layered' ? 'layered' : raw === 'flat' ? 'flat' : fallback
}

/** 一条笔记本记录：新写法 {path, structure}，老写法裸路径字符串也认（structure 继承 fallback） */
function entryOf(value: unknown, fallback: Structure): NotebookEntry {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>
    return { path: String(v.path ?? '').trim(), structure: structureOf(v.structure, fallback) }
  }
  return { path: String(value ?? '').trim(), structure: fallback }
}

/**
 * 名字 → 记录；非法名字与非法值直接丢掉（不 throw）。
 * 条目没写 structure 时沿用同名旧记录的，再退 base —— 整体替换时不悄悄改别人的结构。
 */
function notebookEntries(raw: unknown, prev: Record<string, NotebookEntry>, base: Structure): Record<string, NotebookEntry> {
  const out: Record<string, NotebookEntry> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = String(key ?? '').trim()
    if (!NOTEBOOK_NAME_RE.test(name)) continue
    out[name] = entryOf(value, prev[name]?.structure ?? base)
    if (Object.keys(out).length >= MAX_NOTEBOOKS) break
  }
  return out
}

/** 笔记本路径：空 = 工作区里的默认位置；相对路径按工作区解析（不是进程 cwd） */
function notebookPath(raw: unknown, workspace: string): string {
  const s = String(raw ?? '').trim()
  return s ? resolveInWorkspace(expandHome(s), workspace) : defaultNotebook(workspace)
}

/**
 * 任意输入 → 合法 Config（永不 throw：设置页传垃圾也只落一个安全值）。
 *
 * workspace 决定「空路径 / 相对路径」落在哪：工具调用传会话 cwd，其余情况默认进程工作区。
 * 显式写死的绝对路径不受它影响 —— 显式配置优先。
 */
export function normalizeConfig(raw: unknown, workspace: string = processWorkspace()): Config {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  // 老配置里的全局 structure：只当「条目缺省」的 fallback 用；条目自己的 structure 优先
  const base = structureOf(src.structure, 'flat')
  let notebooks = notebookEntries(src.notebooks, {}, base)
  // 老配置只有 notebook：读进来就是 notebooks.default 的路径（一次性迁移）。
  // notebooks 已存在时顶层 notebook 是历史残留 —— 一个字都不听它（磁盘上笔记本只有一个真相）。
  if (Object.keys(notebooks).length === 0) {
    notebooks = { [DEFAULT_NOTEBOOK_NAME]: entryOf(String(src.notebook ?? ''), base) }
  }
  const activeRaw = String(src.active ?? '').trim()
  const active = activeRaw && NOTEBOOK_NAME_RE.test(activeRaw) && activeRaw in notebooks
    ? activeRaw
    : DEFAULT_NOTEBOOK_NAME in notebooks ? DEFAULT_NOTEBOOK_NAME : (Object.keys(notebooks)[0] ?? DEFAULT_NOTEBOOK_NAME)
  const entry = notebooks[active] ?? { path: '', structure: 'flat' as Structure }
  // 空 / null / 非数字退回默认值；0 是合法值（= 永不建全图），别把「没填」当成 0
  // 上限卡在 MAX_SCAN（10 000）：篇数最多也就数到这么多，再高的预算等于「永远建全图」
  const graphBudgetRaw = src.graphBudgetNotes
  const graphBudgetNotes = graphBudgetRaw === null || graphBudgetRaw === undefined || String(graphBudgetRaw).trim() === ''
    ? DEFAULTS.graphBudgetNotes
    : clamp(Number(graphBudgetRaw), 0, 10_000, DEFAULTS.graphBudgetNotes)
  return {
    notebook: notebookPath(entry.path, workspace),
    notebooks,
    active,
    structure: entry.structure,
    notesDir: relativeDir(src.notesDir, DEFAULTS.notesDir),
    dailyDir: relativeDir(src.dailyDir, DEFAULTS.dailyDir),
    dailyGroup: /^[A-Za-z0-9_-]{1,32}$/.test(String(src.dailyGroup ?? '')) ? String(src.dailyGroup) : DEFAULTS.dailyGroup,
    defaultTags: tags(src.defaultTags),
    maxReadChars: clamp(Number(src.maxReadChars), 1000, 200_000, DEFAULTS.maxReadChars),
    // 只认 true / "true"（设置页与 CLI 传字符串）：1 / "yes" / "false" 一律当未启用，
    // 免得拼错一个值就静默把别名注册成工具
    aliasTools: src.aliasTools === true || src.aliasTools === 'true',
    skillFirst: src.skillFirst === true || src.skillFirst === 'true',
    // 同一个口径：只认 true / "true"，拼错的值静默当未启用（sidecar 默认绝不落盘）
    recallSignal: src.recallSignal === true || src.recallSignal === 'true',
    memoryBudgetWords: clamp(Number(src.memoryBudgetWords), 50, 2000, DEFAULTS.memoryBudgetWords),
    personaBudgetWords: clamp(Number(src.personaBudgetWords), 50, 800, DEFAULTS.personaBudgetWords),
    graphBudgetNotes,
    archiveDir: relativeDir(src.archiveDir, DEFAULTS.archiveDir),
    zkVersion: /^\d+\.\d+\.\d+$/.test(String(src.zkVersion ?? '').trim().replace(/^v/i, ''))
      ? String(src.zkVersion).trim().replace(/^v/i, '')
      : DEFAULTS.zkVersion,
    // zk 可执行文件是整台机器共享的，不跟着会话工作区漂 —— 相对路径按进程工作区解析
    zkPath: String(src.zkPath ?? '').trim()
      ? resolveInWorkspace(expandHome(String(src.zkPath).trim()), processWorkspace())
      : '',
  }
}

/** 一个笔记本的解析结果（给 zk_context / 提示注入回显用；路径按 workspace 解析） */
export interface NotebookInfo {
  name: string
  path: string
  structure: Structure
  active: boolean
}

/** 所有已配置笔记本，保持配置里的顺序；路径规则与 cfg.notebook 一致 */
export function notebookInfos(cfg: Config, workspace: string = processWorkspace()): NotebookInfo[] {
  return Object.entries(cfg.notebooks).map(([name, entry]) => ({
    name,
    path: notebookPath(entry.path, workspace),
    structure: entry.structure,
    active: name === cfg.active,
  }))
}

/** 落盘用：去掉派生的 notebook / structure（磁盘上只有 notebooks + active 这一个真相） */
function toDisk(cfg: Config): Record<string, unknown> {
  const out: Record<string, unknown> = { ...cfg }
  delete out.notebook
  delete out.structure
  return out
}

/**
 * 配置读缓存：宿主每个 step 都会求值一次记忆注入，没有这层就是每步 readFileSync + JSON.parse。
 * 失效靠文件指纹（mtime/size/ino），不是超时 —— 手改配置、设置页保存、写回迁移都能立刻生效。
 * 带上 workspace：同一份配置在不同工作区解析出的笔记本绝对路径不同。
 */
let configCache: { stamp: string; workspace: string; value: Config } | null = null

/**
 * 读配置（每次现读，除非文件没变：设置页保存后工具下一句就看到新值）。
 * workspace 只在解析「空 / 相对」笔记本路径时用到：工具传会话 cwd，其余情况用进程工作区。
 */
export function config(workspace: string = processWorkspace()): Config {
  const stamp = fileStamp(CFG_FILE)
  if (configCache && configCache.stamp === stamp && configCache.workspace === workspace) {
    return configCache.value
  }
  const raw = readJson<Record<string, unknown>>(CFG_FILE, {})
  const next = normalizeConfig(raw, workspace)
  // 一次性迁移：老形状（没有 notebooks / 顶层还留着 notebook 或 structure / 条目还是裸字符串）
  // 读进来就写回新形状。这样以后翻默认值时，老 vault 的配置里已经有确定值。
  const legacy = !('notebooks' in raw)
    || ('structure' in raw)
    || ('notebook' in raw)
    || Object.values((raw.notebooks ?? {}) as Record<string, unknown>).some((v) => typeof v === 'string')
  let writable = true
  if (Object.keys(raw).length > 0 && legacy) {
    try { writeJson(CFG_FILE, toDisk(next)) } catch { writable = false /* 只读环境：下次再补 */ }
  }
  // 写回失败就不缓存：下次还得再试一次迁移（改了权限要能自愈）
  configCache = writable ? { stamp: fileStamp(CFG_FILE), workspace, value: next } : null
  return next
}

/**
 * 切到某个笔记本（只看不改：不动磁盘、不改配置）。
 * 名字不在 notebooks 里就按空路径算（= 工作区默认位置），调用方自己先校验。
 */
export function selectNotebook(cfg: Config, name: string, workspace: string = processWorkspace()): Config {
  const notebooks = { ...cfg.notebooks }
  if (!(name in notebooks)) notebooks[name] = { path: '', structure: cfg.structure }
  return normalizeConfig({ ...toDisk(cfg), notebooks, active: name }, workspace)
}

/**
 * 合并写入（只写白名单键），返回归一化后的完整配置。
 *
 * 三个派生键各有专门语义，不走通用合并：
 *   · `notebooks`：**整体替换**（删掉某个笔记本就是传回不含它的完整 map）。
 *     同时给了别的派生键也以它为准 —— 设置页整份发回来时那些是上一次的旧值。
 *   · `structure`：只在没给 notebooks 时生效，改的是**当前笔记本**的结构。
 *   · `notebook`：纯派生，patch 里出现直接忽略（改路径用 notebooks；CLI 会拦下并提示）。
 *
 * 并发：读-合并-写整段持 `CFG_LOCK`，多个进程（多开 DSH / CLI / 设置页）不会丢更新。
 * 给了 `expectStamp` 就先核对文件指纹 —— 设置页拿的是打开页面时的配置，
 * 别人刚切过笔记本就 409，而不是把对方的 active 覆盖回去。
 */
export function writeConfig(
  patch: Record<string, unknown>,
  workspace: string = processWorkspace(),
  opts: { expectStamp?: string } = {},
): Config {
  return withFileLockSync(CFG_LOCK, () => {
    if (opts.expectStamp && opts.expectStamp !== fileStamp(CFG_FILE)) throw new ConfigConflictError()
    // 锁内重读：等锁期间别的进程可能已经写过，不能拿进程内的缓存做合并基线
    const current = readConfigFresh(workspace)
    const merged: Record<string, unknown> = { ...toDisk(current) }
    for (const [k, v] of Object.entries(patch)) {
      if (DERIVED_KEYS.has(k)) continue
      if ((CONFIG_KEYS as ReadonlyArray<string>).includes(k)) merged[k] = v
    }
    // 不是对象就当没给（垃圾输入不许把整个笔记本表清空）
    const hasNotebooks = !!patch.notebooks && typeof patch.notebooks === 'object' && !Array.isArray(patch.notebooks)
    const activeRaw = String(merged.active ?? current.active ?? '').trim()
    const active = NOTEBOOK_NAME_RE.test(activeRaw) ? activeRaw : current.active
    const notebooks = hasNotebooks
      ? notebookEntries(patch.notebooks, current.notebooks, 'flat')
      : { ...current.notebooks }
    if (!hasNotebooks && 'structure' in patch) {
      const entry = notebooks[active] ?? { path: '', structure: 'flat' as Structure }
      notebooks[active] = { ...entry, structure: structureOf(patch.structure, 'flat') }
    }
    const next = normalizeConfig({ ...merged, notebooks, active }, workspace)
    // archiveDir 是全局项：旧归档目录非空时，任何一本已配置笔记本都不能直接改，
    // 否则切到那本后旧归档不再被排除，废弃笔记会重新进入检索与统计。
    if (next.archiveDir !== current.archiveDir) {
      const checked = new Set<string>()
      for (const info of notebookInfos(next, workspace)) {
        if (checked.has(info.path)) continue
        checked.add(info.path)
        const oldAbs = path.join(info.path, current.archiveDir)
        let entries: string[]
        try {
          entries = fs.readdirSync(oldAbs)
        } catch (err) {
          // 只有目录不存在才放行；没权限 / 路径类型异常都失败关闭，不能猜它是空的。
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
        if (entries.length > 0) {
          throw new ArchiveDirChangeError(current.archiveDir, next.archiveDir, oldAbs, entries.length)
        }
      }
    }
    writeJson(CFG_FILE, toDisk(next))
    configCache = null
    return next
  })
}

/** 配置文件的当前指纹（设置页用它做乐观并发：GET 拿 stamp，POST 带回） */
export function configStamp(): string {
  return fileStamp(CFG_FILE)
}

/** 设置页保存时发现配置被别处改过 —— 调用方翻成 409 + 最新配置 */
export class ConfigConflictError extends Error {
  constructor() {
    super('配置已被其他会话或 CLI 修改')
    this.name = 'ConfigConflictError'
  }
}

/**
 * archiveDir 从「空目录 / 不存在」改成别的值时被拒。
 * 不是技术限制，是不让「改一个字符串」静默把旧归档放回检索：插件不迁移文件。
 */
export class ArchiveDirChangeError extends Error {
  constructor(oldDir: string, newDir: string, absPath: string, count: number) {
    super(
      `archiveDir 从 "${oldDir}" 改成 "${newDir}" 被拒绝：旧归档目录 ${absPath} 里还有 ${count} 项。\n` +
      '旧归档不会自动迁移，改完会让废弃笔记重新进入检索 —— 先手动迁移，或保持原值。',
    )
    this.name = 'ArchiveDirChangeError'
  }
}

/** 锁内用的干净读取：不吃 configCache，合并基线必须是磁盘上的现状 */
function readConfigFresh(workspace: string): Config {
  return normalizeConfig(readJson<Record<string, unknown>>(CFG_FILE, {}), workspace)
}
