/**
 * read-only（宿主半边）—— 给人看的只读视图 / RSS / JSON 接口。
 *
 * 设计边界（和设置页的写 API 完全分开）：
 *   · 只挂 4 条 GET 路由，全部在 /dsh-zdiary-kit 下，和 DSH 同端口，不自己 listen；
 *   · 方法门：GET / HEAD 以外一律 405，默认拒绝 —— 不是「没写 POST 就算只读」；
 *   · 副作用门：只调 hasNotebook / scanNotes / searchNotes / readNote / backlinksOf / outlinksOf，
 *     **不调 ensureNotebook**（那会建库）、不跑 init / index / install；
 *   · 面门：不读 /api/settings 的 snapshot，不返回 zkPath / 配置文件路径 / absPath；
 *   · 地址门：只认回环（Host + 对端地址），DSH 绑到 0.0.0.0 时视图也不会跟着上网。
 *
 * 这里是「读」，写入仍然只走 agent 的 zk_* 工具与 CLI —— 锁、stamp、冲突处理都在那边。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isLoopback, json, ROUTE_BASE } from '../../lib/http.ts'
import { config } from '../../config/store.ts'
import type { Config } from '../../config/store.ts'
import { absPathOf, attachSummaries, backlinksOf, hasNotebook, inArchive, indexLagHint, isUnderDir, localDate, outlinksOf, readNote, scanNotes, searchNotes, ZkError } from '../../lib/zk.ts'
import type { NoteDoc, NoteRecord, NoteScanResult } from '../../lib/zk.ts'
import { isMetaPath } from '../../lib/meta.ts'
import { buildMemoryPayload, formatFileShares } from '../../lib/memory.ts'
import { RETIRED_ENTRY_RE } from '../../lib/memory-format.ts'
import { TEMPLATE_VERSION } from '../../lib/agents-template.ts'
import { parseFrontmatter } from '../../lib/frontmatter.ts'
import { NOTE_TYPE_VALUES } from '../../lib/notebook.ts'
import { stripPersonaMarker } from '../../lib/persona-template.ts'
import { esc, layout, renderMarkdown } from './html.ts'
import { timelineIssues, timelineSummary } from '../../lib/timeline.ts'
import type { RouteHandler } from '../../lib/dsh.ts'

const BASE = ROUTE_BASE
const VIEW = `${BASE}/view`
const FEED = `${BASE}/feed.xml`
const API_NOTES = `${BASE}/api/notes`
const API_NOTE = `${BASE}/api/note`

/** 页面 / API 单篇正文上限：日记再长也不该把浏览器拖死 */
const MAX_CONTENT = 200_000
/** 磁盘文件上限：超过就不读（readNote 会把整篇读进内存） */
const MAX_FILE = 2 * 1024 * 1024
/**
 * 只读视图只认 zk 索引得到的扩展名（md / markdown）。
 * 别照抄 zk.ts 的 NOTE_EXT：那里带 org / txt 是为了剥双链的扩展名，
 * 而 zk 默认不索引 org / txt —— 放进来只会得到「能直连、永远搜不到、还被 markdown 渲染坏」的页面。
 */
const NOTE_EXT = /\.(?:md|markdown)$/i
/** 首页「已归档（superseded）」一节最多列多少篇：与「最近更新 30 / 日记 10」一样有界，其余给总数 */
const ARCHIVE_PREVIEW = 50

export interface ReadOnlyDeps {
  route: (pathname: string, handler: RouteHandler) => void
}

/** 站内链接：查询串路由（宿主的 register 只支持 exact，拼不出 /note/:id） */
function viewHref(params: Record<string, string>): string {
  return `${VIEW}?${new URLSearchParams(params).toString()}`
}
function noteHref(rel: string): string {
  return viewHref({ p: 'note', path: rel })
}

function byModified(a: NoteRecord, b: NoteRecord): number {
  return String(b.modified || b.created).localeCompare(String(a.modified || a.created))
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 对外文案：只回插件自己写的校验文案；zk 进程 / 文件系统的原文写日志，不写进页面。
 * zk 的 stderr 与 spawn 报错常带绝对路径（笔记本、zk 二进制），页面和 JSON 都不该带出去。
 */
function publicMessage(err: unknown): string {
  if (err instanceof ZkError && err.code !== 'zk-failed') return err.message
  try { console.warn('[zdiary] 只读视图：' + messageOf(err)) } catch { /* ignore */ }
  return '读取失败（详细原因见 DSH 日志）'
}

/**
 * 请求自己的 origin。DSH 的 TLS 由 webServer 直接终结（node:https），
 * 所以 `socket.encrypted` 就是真实协议 —— 别把 RSS 的链接写死成 http。
 */
function requestOrigin(req: IncomingMessage): string {
  const secure = (req.socket as unknown as { encrypted?: boolean } | undefined)?.encrypted === true
  return `${secure ? 'https' : 'http'}://${String(req.headers.host ?? '127.0.0.1')}`
}

/**
 * 解析请求 URL。Host 是客户端可控的：畸形值（例如 `127.0.0.1:80,evil`）会让 new URL 抛错，
 * 在路由外抛出去只会落到兜底的 500 JSON —— 在这里统一收成 400。
 */
function parseRequestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(String(req.url ?? '/'), `http://${String(req.headers.host ?? '127.0.0.1')}`)
  } catch {
    return null
  }
}

/** 所有只读响应共用的安全头：无脚本、不可被框、无 referer、不缓存 */
function secure(res: ServerResponse): void {
  res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'DENY')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('cross-origin-resource-policy', 'same-origin')
  res.setHeader('cache-control', 'no-store')
}

function sendHtml(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(body)
}

function sendText(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  res.statusCode = status
  res.setHeader('content-type', type)
  res.end(body)
}

/**
 * 公共门：先上安全头，再判地址 / 方法。
 * 所有路由共用它 —— 只读保证只有这一处，不靠「每个 handler 都记得写」。
 * 地址判定用 lib/http 的 isLoopback（Host + 对端都要回环），不在这里另写一份。
 */
function guard(req: IncomingMessage, res: ServerResponse, mode: 'html' | 'json' | 'xml'): boolean {
  secure(res)
  if (!isLoopback(req)) {
    const msg = '只读视图只在回环地址（127.0.0.1 / localhost）上开放'
    if (mode === 'json') json(res, 403, { ok: false, error: msg })
    else if (mode === 'xml') sendText(res, 403, msg)
    else sendHtml(res, 403, layout({ title: '禁止访问', notebook: '只读视图', body: `<h1>禁止访问</h1><p class="error">${esc(msg)}</p>` }))
    return false
  }
  const method = String(req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD')
    const msg = '只读视图不支持写请求（只接受 GET / HEAD）'
    if (mode === 'json') json(res, 405, { ok: false, error: msg })
    else if (mode === 'xml') sendText(res, 405, msg)
    else sendHtml(res, 405, layout({ title: '只读', notebook: '只读视图', body: `<h1>只读</h1><p class="error">${esc(msg)}</p>` }))
    return false
  }
  return true
}

interface State {
  cfg: Config
  ready: boolean
  /** 不可用时给人看的一句话（不带绝对路径） */
  reason: string
}

/** 只判断「有没有初始化过」，绝不顺手建库 */
function state(): State {
  const cfg = config()
  if (!hasNotebook(cfg)) {
    return { cfg, ready: false, reason: '笔记本还没初始化（缺 .zk/config.toml）：到设置页点「初始化 / 补建」，或让 agent 先写一篇。' }
  }
  return { cfg, ready: true, reason: '' }
}

function shell(cfg: Config, title: string, body: string, note?: string): string {
  return layout({ title, notebook: cfg.active || 'zdiary', body, note })
}

function noticePage(res: ServerResponse, cfg: Config, title: string, message: string, status = 200): void {
  sendHtml(res, status, shell(cfg, title, `<h1>${esc(title)}</h1><p class="notice">${esc(message)}</p><p><a href="${VIEW}">返回首页</a></p>`))
}

function errorPage(res: ServerResponse, cfg: Config, status: number, title: string, message: string): void {
  sendHtml(res, status, shell(cfg, title, `<h1>${esc(title)}</h1><p class="error">${esc(message)}</p><p><a href="${VIEW}">返回首页</a></p>`))
}

function tagCounts(notes: NoteRecord[]): Array<[string, number]> {
  const counts = new Map<string, number>()
  for (const note of notes) for (const tag of note.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

function tagLinks(tags: string[]): string {
  return tags.map((tag) => `<a href="${esc(viewHref({ p: 'tag', tag }))}">#${esc(tag)}</a>`).join(' ')
}

/** zk 索引里的 type：老笔记没有就给一个可读的占位，不猜 */
function typeLabel(type: string): string {
  return type || '笔记'
}

/**
 * 结构徽标：type 一律小字（原始 zk 值：source / concept / daily…，不翻译、不猜），
 * status 只有非 active 才上徽标 —— 满屏 active 徽标等于没有徽标；
 * superseded 单独一个 class，让它一眼能和 retired 区分开。
 */
function noteBadges(note: { type: string; status: string }): string {
  const status = note.status && note.status !== 'active'
    ? ` <span class="badge ${esc(note.status)}">${esc(note.status)}</span>`
    : ''
  return `<span class="type">${esc(typeLabel(note.type))}</span>${status}`
}

function noteTable(cfg: Config, notes: NoteRecord[]): string {
  if (!notes.length) return '<p class="meta">没有笔记。</p>'
  // 15.6：scanNotes 来的结果没读过正文，只对这一批（recent / journal / 搜索 / 标签，都有界）补摘要
  const rows = attachSummaries(cfg, notes).map((note) => {
    const date = localDate(note.modified || note.created) || '—'
    const brief = note.summary.length > 80 ? note.summary.slice(0, 80) + '…' : note.summary
    const badges = noteBadges(note)
    return `<tr><td class="meta">${esc(date)}</td><td><a href="${esc(noteHref(note.path))}">${esc(note.title || note.path)}</a>${badges}</td><td class="meta">${esc(brief || '—')}</td><td class="meta">${tagLinks(note.tags)}</td></tr>`
  }).join('')
  return `<table><tr><th>日期</th><th>标题</th><th>摘要</th><th>标签</th></tr>${rows}</table>`
}

function searchForm(value = ''): string {
  return `<form class="search" method="get" action="${VIEW}"><input type="search" name="q" value="${esc(value)}" placeholder="搜索标题、正文…" aria-label="搜索"><button type="submit">搜索</button></form>`
}

/**
 * 首页 / 标签页要「有没有扫全」；MAX_SCAN 是唯一的载入上限（不再用 2000 截断计数）。
 * 连归档一起扫（includeArchived）：被 supersede 的旧结论也是库的一部分，
 * 排除口径吞掉它们，首页的「已归档（superseded）」一节就永远空着 ——
 * 「最近更新」与标签计数在下面已经各自滤回 active，不会把归档混进去。
 * 与 agent 的 `include_archived` 同一份口径：zk_* 查得回，人看的页面也看得见。
 */
async function loadScan(cfg: Config): Promise<NoteScanResult> {
  return scanNotes(cfg, { includeArchived: true })
}

/** 只需要笔记的调用方（搜索兜底 / 记忆页反链解析） */
async function loadAll(cfg: Config): Promise<NoteRecord[]> {
  return (await loadScan(cfg)).notes
}

/** 搜索 / 标签走 zk；`q` 与 `tag` 同时给就是两个条件一起收（zk 按 AND 处理，不静默忽略其中一个） */
interface PickedNotes {
  notes: NoteRecord[]
  /** partial 扫描时的「≥」前缀：篇数数字不再单独撒谎 */
  atLeast: string
}

async function pickNotes(cfg: Config, opts: { q?: string; tag?: string; type?: string; status?: string; limit: number; includeArchived?: boolean }): Promise<PickedNotes> {
  if (opts.q || opts.tag) {
    const notes = await searchNotes(cfg, {
      query: opts.q,
      tags: opts.tag ? [opts.tag] : [],
      type: opts.type ? [opts.type] : [],
      status: opts.status ? [opts.status] : [],
      limit: opts.limit,
      sort: 'modified-desc',
      includeArchived: opts.includeArchived,
    })
    return { notes, atLeast: '' }
  }
  if (opts.type || opts.status) {
    // 无 query 的 type / status 过滤也走 zk：JS 层过滤建立在全量扫描上，
    // 归档目录的旧结论只有 includeArchived 才进得来（与标签过滤同一份口径）。
    const notes = await searchNotes(cfg, {
      type: opts.type ? [opts.type] : [],
      status: opts.status ? [opts.status] : [],
      limit: opts.limit,
      sort: 'modified-desc',
      includeArchived: opts.includeArchived,
    })
    return { notes, atLeast: '' }
  }
  const scan = await scanNotes(cfg, { includeArchived: opts.includeArchived, sort: 'modified-desc' })
  return { notes: scan.notes.slice(0, opts.limit), atLeast: scan.completeness === 'complete' ? '' : '≥' }
}

// ── 页面 ──────────────────────────────────────────────────────────────

async function handleHome(res: ServerResponse, cfg: Config): Promise<void> {
  const scan = await loadScan(cfg)
  const all = scan.notes
  const atLeast = scan.completeness === 'complete' ? '' : '≥'
  const active = all.filter((note) => note.status !== 'superseded')
  const archived = all.filter((note) => note.status === 'superseded')
  const recent = [...active].sort(byModified).slice(0, 30)
  // 归档只在自己的小节里露面：日记一节也滤回 active，别让一篇 superseded 的日记同时出现在两处
  const journal = active.filter((note) => isUnderDir(note.path, cfg.dailyDir) || note.type === 'daily').sort(byModified).slice(0, 10)
  // 这一节不能无界：10k 库的归档可能上万行，与旁边两节的口径不一致 —— 只列最近 ARCHIVE_PREVIEW 篇
  const archivedRecent = [...archived].sort(byModified).slice(0, ARCHIVE_PREVIEW)
  const tags = tagCounts(active)
  const body = [
    `<h1>${esc(cfg.active || 'zdiary')}</h1>`,
    searchForm(),
    `<p class="meta">${atLeast}${all.length} 篇笔记（${atLeast}${active.length} 篇活跃 · ${atLeast}${archived.length} 篇已归档） · ${atLeast}${tags.length} 个标签 · 只读</p>`,
    '<h2>最近更新</h2>',
    noteTable(cfg, recent),
    '<h2>日记</h2>',
    noteTable(cfg, journal),
    archived.length
      ? '<h2>已归档（superseded）</h2>' + noteTable(cfg, archivedRecent) +
        (archived.length > archivedRecent.length
          ? `<p class="meta">共 ${atLeast}${archived.length} 篇已归档，这里只列最近 ${ARCHIVE_PREVIEW} 篇（按修改时间）。</p>`
          : '')
      : '',
    '<h2>标签</h2>',
    tags.length
      ? `<p class="tags">${tags.slice(0, 80).map(([tag, count]) => `<a href="${esc(viewHref({ p: 'tag', tag }))}">#${esc(tag)}</a><span class="count">${count}</span>`).join(' · ')}</p>`
      : '<p class="meta">还没有标签。</p>',
  ].join('\n')
  const note = scan.completeness === 'partial'
    ? `只扫描了前 ${scan.limit} 篇（库更大）；更早的请用搜索。`
    : scan.completeness === 'unknown' ? '索引结果无法完整解析：下面的数字可能偏少。' : undefined
  // 索引滞后提示（P0，B8）：`indexLagHint` 已在 doctor / zk_lint 用同一句文案，
  // 视图只复用、不自己编 —— 「外部改正文一定漏报」这个口径由那边统一维护。
  // 判不出（null）就不写：页脚不能比索引更确定。
  const lag = indexLagHint(cfg)
  sendHtml(res, 200, shell(cfg, '首页', body, lag ? `${note ? note + ' · ' : ''}${lag}` : note))
}

async function handleSearch(res: ServerResponse, cfg: Config, q: string): Promise<void> {
  const notes = await searchNotes(cfg, { query: q, limit: 100, sort: 'modified-desc' })
  const body = [
    `<p class="crumb"><a href="${VIEW}">首页</a> / 搜索</p>`,
    `<h1>搜索：${esc(q)}</h1>`,
    searchForm(q),
    `<p class="meta">${notes.length} 条结果（最多 100 条）</p>`,
    noteTable(cfg, notes),
  ].join('\n')
  sendHtml(res, 200, shell(cfg, `搜索 ${q}`, body))
}

/** MEMORY.md 渲染：退役条目整条（含缩进续行）加删除线与徽标，其余照常渲染 */
function renderMemoryBody(body: string, linkFor: (target: string) => string | null): string {
  const lines = String(body).split('\n')
  const out: string[] = []
  let plain: string[] = []
  const flush = (): void => {
    if (plain.length > 0) {
      out.push(renderMarkdown(plain.join('\n'), { linkFor, skipFirstH1: true }))
      plain = []
    }
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (RETIRED_ENTRY_RE.test(line)) {
      flush()
      const retired: string[] = []
      while (i < lines.length) {
        const l = lines[i] ?? ''
        if (RETIRED_ENTRY_RE.test(l) || (retired.length > 0 && /^\s+\S/.test(l))) {
          retired.push(l)
          i += 1
          continue
        }
        break
      }
      out.push(
        `<div class="retired"><s>${retired.map((l) => esc(l)).join('<br>')}</s>` +
        '<span class="badge retired">retired</span></div>',
      )
      continue
    }
    plain.push(line)
    i += 1
  }
  flush()
  return out.join('\n')
}

/**
 * 记忆页：人的周审入口 —— 人格 / 用户 / 工作约定 / 记忆 / 周审五段 + 载荷预览。
 * 不走 `loadNote`：根目录 meta 被 `loadAll` 排除、也被 `loadNote` 明确拒绝；
 * 这里按常量直接读盘，再复用渲染层的转义与双链白名单。
 * 载荷预览只转义展示（与 zk_context 同源），不提供编辑 —— 写仍然只走 zk_* / 编辑器。
 */
async function handleMemory(res: ServerResponse, cfg: Config): Promise<void> {
  let scan: NoteScanResult | null = null
  try { scan = await loadScan(cfg) } catch { /* 索引挂了也能读记忆，双链退化成纯文字 */ }
  const all = scan?.notes ?? []
  const linkFor = linkResolver(all)

  const read = (name: string): string => {
    try { return fs.readFileSync(path.join(cfg.notebook, name), 'utf8') } catch { return '' }
  }
  const fileArticle = (name: string, note?: string): string => {
    const body = read(name)
    return (note ? `<p class="meta">${note}</p>` : '') + (body.trim()
      ? `<article>${renderMarkdown(body, { linkFor, skipFirstH1: true })}</article>`
      : '<p class="meta">还没写。</p>')
  }

  const payload = buildMemoryPayload(cfg)
  const shares = formatFileShares(payload.files, payload.tocWords)
  const usage =
    `记忆 ${payload.words}/${payload.budget} 词（${shares || '三份都空'}）` +
    (payload.truncatedWords > 0 ? ` · 已截断 ${payload.truncatedWords} 词` : '') +
    (payload.retiredWords > 0 ? ` · 退役省略 ${payload.retiredWords} 词` : '')

  // 格式债（P1）：用量下面单列一行 —— 周审入口要能一眼看到日期 / 来源 / 模板版本三处缺口。
  // 数字取载荷里的 formatDebt / templateVersion（与注入同一份，不重读文件、不跑 lint）；
  // 不补日期、不猜来源；全干净就不写这一行。
  const debt = payload.formatDebt
  const templateVersion = payload.templateVersion
  // 没有 AGENTS.md 时 templateVersion 也是 0：靠 files[].present 区分「没模板」与「旧模板」
  const agentsPresent = payload.files.some((f) => f.name === 'AGENTS.md' && f.present)
  const formatParts: string[] = []
  if (debt.undated > 0 || debt.unlinked > 0) {
    formatParts.push(`${debt.undated}/${debt.total} 条没日期`, `${debt.unlinked} 条没来源`)
  }
  if (agentsPresent && templateVersion !== TEMPLATE_VERSION) {
    formatParts.push(`AGENTS 模板 ${templateVersion === 0 ? '无版本标记' : `v${templateVersion}`}（当前 v${TEMPLATE_VERSION}）`)
  }
  const formatLine = formatParts.length > 0 ? `格式：${formatParts.join(' · ')}` : ''

  // 位置债：工作约定里「新条目写顶部 / 超预算按日期丢最旧」的机械核对（只报告，不改文件）。
  // 数字取载荷里的 orderDebt（与注入、zk_lint、zk_context 同一份）；全干净就不写这一行。
  const order = payload.orderDebt
  const orderParts: string[] = []
  if (order.outOfOrder > 0) orderParts.push(`${order.outOfOrder} 条新条目没写顶部（最新在第 ${order.newestAt} 条）`)
  if (order.oldestTies > 1) orderParts.push(`${order.oldestTies} 条并列最旧（${order.oldestDate}，按位置决胜）`)
  const orderLine = orderParts.length > 0 ? `位置（工作约定核对）：${orderParts.join(' · ')}` : ''

  // 人格段：超上限只告警
  const c = payload.persona
  const personaSummary = c.present
    ? c.files.filter((f) => f.present).map((f) => `${f.name} ${f.words} 词`).join(' · ') +
      ` · 正文（含标题）${c.contentWords}/${c.budget} 词` +
      (c.overBudget ? ` · ⚠️ 超 ${c.overWords} 词（人格不截断，请缩减或调 personaBudgetWords）` : '')
    : '未启用：根目录没有 PERSONA.md —— 初始化带 --with-persona 或在设置页写入模板；缺文件不算错。'
  const personaSections = (['PERSONA.md'] as const).map((name) => {
    // 版本标记与 frontmatter 是机器元数据：页面像笔记页一样剥掉，改成一行可读的字段
    const body = stripPersonaMarker(read(name))
    const fields = parseFrontmatter(body).fields
    const meta = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join(' · ')
    return [
      `<h3>${esc(name)}</h3>`,
      meta ? `<p class="meta">${esc(meta)}</p>` : '',
      body.trim()
        ? `<article>${renderMarkdown(body, { linkFor, skipFirstH1: true })}</article>`
        : '<p class="meta">还没写。</p>',
    ].filter(Boolean).join('\n')
  })

  // 记忆段：退役行删除线 + 徽标（不再看起来像活条目）
  const memoryBody = read('MEMORY.md')
  const memorySection = memoryBody.trim()
    ? `<article>${renderMemoryBody(memoryBody, linkFor)}</article>`
    : '<p class="meta">还没写。</p>'

  const dreamBody = read('DREAMS.md')
  const counts =
    `人格正文 ${c.contentWords} 词 · 记忆 ${payload.words} 词 · 记忆载荷 ${payload.totalWords} 词（含框与提示 ${payload.overheadWords}）`

  const body = [
    `<p class="crumb"><a href="${VIEW}">首页</a> / 记忆</p>`,
    '<h1>记忆</h1>',
    `<p class="meta">${esc(usage)}</p>`,
    formatLine ? `<p class="meta">${esc(formatLine)}</p>` : '',
    orderLine ? `<p class="meta">${esc(orderLine)}</p>` : '',
    scan && scan.completeness !== 'complete'
      ? `<p class="meta">${scan.completeness === 'partial' ? `只扫描了前 ${scan.limit} 篇：页面里的双链可能没解析到更早的笔记。` : '索引结果无法完整解析：页面里的双链可能不完整。'}</p>`
      : '',
    '<p class="meta">根目录 meta 由人和 agent 直接编辑，不进检索；这里只读，不提供编辑。</p>',
    `<h2>人格</h2>`,
    `<p class="meta">${esc(personaSummary)}</p>`,
    ...personaSections,
    '<h2>用户</h2>',
    fileArticle('USER.md', '用户偏好。'),
    '<h2>工作约定</h2>',
    fileArticle('AGENTS.md', '硬规则，永不截断；属于记忆预算。'),
    '<h2>记忆</h2>',
    `<p class="meta">${esc(payload.files.filter((f) => f.name === 'MEMORY.md').map((f) => (f.retiredWords > 0 ? `退役 ${f.retiredWords} 词只留在磁盘，不注入` : '')).filter(Boolean).join(' · '))}</p>`,
    memorySection,
    '<h2>周审</h2>',
    '<p class="meta">只有「上次做梦：YYYY-MM-DD」一行参与每周提醒，不注入正文；其余是周审记录。</p>',
    dreamBody.trim()
      ? `<article>${renderMarkdown(dreamBody, { linkFor, skipFirstH1: true })}</article>`
      : '<p class="meta">还没写。</p>',
    '<h2>载荷预览</h2>',
    `<p class="meta">这一轮模型实际收到的文本（转义展示、只读、与 zk_context 同源）：${esc(counts)}</p>`,
    '<h3>记忆段</h3>',
    payload.text
      ? `<details><summary>展开</summary><pre>${esc(payload.text)}</pre></details>`
      : '<p class="meta">空：没有可注入的内容。</p>',
  ].join('\n')
  sendHtml(res, 200, shell(cfg, '记忆', body))
}

/** 结构过滤的 status 只有两态；type 取值跟 NOTE_TYPE_VALUES 一份真相 */
const STATUS_VALUES = ['active', 'superseded']

/** 「type=source · status=superseded」这样的可读串；两个都空就是「不过滤」 */
function structureSummary(type: string, status: string): string {
  return [type ? `type=${type}` : '', status ? `status=${status}` : ''].filter(Boolean).join(' · ') || '不过滤'
}

/** type / status 过滤表单：纯 GET、无 JS，select 的当前值回显 */
function structureForm(current: { type: string; status: string }, tag: string | null): string {
  const hidden = tag !== null
    ? `<input type="hidden" name="p" value="tag"><input type="hidden" name="tag" value="${esc(tag)}">`
    : '<input type="hidden" name="p" value="tags">'
  const options = (values: readonly string[], picked: string, empty: string): string =>
    `<option value=""${picked ? '' : ' selected'}>${esc(empty)}</option>` +
    values.map((v) => `<option value="${v}"${v === picked ? ' selected' : ''}>${esc(v)}</option>`).join('')
  return `<form class="search" method="get" action="${VIEW}">${hidden}` +
    `<select name="type" aria-label="按 type 过滤">${options(NOTE_TYPE_VALUES, current.type, '全部 type')}</select> ` +
    `<select name="status" aria-label="按 status 过滤">${options(STATUS_VALUES, current.status, '全部 status')}</select> ` +
    '<button type="submit">过滤</button></form>'
}

async function handleTags(res: ServerResponse, cfg: Config, type: string, status: string): Promise<void> {
  const scan = await loadScan(cfg)
  const notes = scan.notes
  const atLeast = scan.completeness === 'complete' ? '' : '≥'
  const active = notes.filter((note) => note.status !== 'superseded')
  const archived = notes.filter((note) => note.status === 'superseded')
  const tags = tagCounts(active)
  const body = [
    `<p class="crumb"><a href="${VIEW}">首页</a> / 标签</p>`,
    '<h1>标签</h1>',
    `<p class="meta">${atLeast}${tags.length} 个标签 · ${atLeast}${notes.length} 篇笔记（${atLeast}${active.length} 篇活跃 · ${atLeast}${archived.length} 篇已归档）` +
      (scan.completeness === 'complete' ? '' : `（只扫描了前 ${scan.limit} 篇）`) + '</p>',
    structureForm({ type, status }, null),
    (type || status)
      ? `<p class="meta">过滤：${esc(structureSummary(type, status))} · <a href="${esc(viewHref({ p: 'tags' }))}">清除</a></p>` +
        noteTable(cfg, await pickNotes(cfg, { type, status, limit: 200, includeArchived: true }).then((picked) => picked.notes))
      : '',
    tags.length
      ? `<p class="tags">${tags.map(([tag, count]) => `<a href="${esc(viewHref({ p: 'tag', tag }))}">#${esc(tag)}</a><span class="count">${count}</span>`).join(' · ')}</p>`
      : '<p class="meta">还没有标签。</p>',
  ].join('\n')
  sendHtml(res, 200, shell(cfg, '标签', body))
}

async function handleTag(res: ServerResponse, cfg: Config, tag: string, type: string, status: string): Promise<void> {
  if (!tag) {
    noticePage(res, cfg, '标签', '没给标签名：从首页或标签页点一个进来。', 400)
    return
  }
  // 归档旧结论也用同一个标签查回（include_archived）：agent 用 zk_search 的 include_archived
  // 能查回被 supersede 的结论，这一页不再被排除口径整个吞掉。
  const picked = await pickNotes(cfg, { tag, type, status, limit: 200, includeArchived: true })
  const notes = picked.notes
  const archivedCount = notes.filter((note) => inArchive(cfg, note.path)).length
  const body = [
    `<p class="crumb"><a href="${VIEW}">首页</a> / <a href="${esc(viewHref({ p: 'tags' }))}">标签</a></p>`,
    `<h1>#${esc(tag)}</h1>`,
    `<p class="meta">${notes.length} 篇（最多 200 篇${archivedCount ? `，其中归档 ${archivedCount} 篇` : ''}）</p>` +
    structureForm({ type, status }, tag) +
    ((type || status) ? `<p class="meta">过滤：${esc(structureSummary(type, status))}</p>` : '') +
    noteTable(cfg, notes),
  ].join('\n')
  sendHtml(res, 200, shell(cfg, `#${tag}`, body))
}

/**
 * 随机一篇：交给 zk 的 `--sort random --limit 1` —— 不把全库拉进内存再抽签，
 * 10k 库也只有一次子进程。归档由 scanNotes 默认的 `-x` 排除：随机推的是活笔记。
 * 302 到笔记页：地址栏落到真实路径，收藏 / 分享拿到的是一篇具体笔记，不是「再抽一次」。
 */
async function handleRandom(res: ServerResponse, cfg: Config): Promise<void> {
  const [picked] = (await scanNotes(cfg, { limit: 1, sort: 'random' })).notes
  if (!picked) {
    noticePage(res, cfg, '随机', '没有可随机的活笔记（库里还没有笔记，或都进了归档）。')
    return
  }
  res.statusCode = 302
  res.setHeader('location', noteHref(picked.path))
  res.end()
}

interface LoadedNote {
  doc: NoteDoc
  rel: string
}

/** 读一篇：路径必须在笔记本内、不是 .zk / 根 meta、扩展名与大小都过关 */
async function loadNote(cfg: Config, input: string): Promise<LoadedNote> {
  const abs = absPathOf(cfg, input)
  const rel = path.relative(cfg.notebook, abs).split(path.sep).join('/')
  if (isMetaPath(rel)) throw new ZkError(`根目录的 meta 文件（${rel}）不在只读视图里显示`, undefined, 'meta')
  if (!NOTE_EXT.test(abs)) throw new ZkError('只读视图只显示 .md / .markdown', undefined, 'unsupported')
  const stat = fs.statSync(abs, { throwIfNoEntry: false })
  if (!stat || !stat.isFile()) throw new ZkError(`笔记不存在：${input}`, undefined, 'not-found')
  if (stat.size > MAX_FILE) {
    throw new ZkError(`文件太大（${Math.round(stat.size / 1024)} KiB），只读视图不加载超过 2 MiB 的文件`, undefined, 'too-large')
  }
  return { doc: await readNote(cfg, rel), rel }
}

/** 把 [[目标]] 解析成站内链接：路径 → 去扩展名路径 → 标题 → 文件名 */
function linkResolver(notes: NoteRecord[]): (target: string) => string | null {
  const byPath = new Map<string, NoteRecord>()
  const byTitle = new Map<string, NoteRecord>()
  const byBase = new Map<string, NoteRecord>()
  for (const note of notes) {
    if (!byPath.has(note.path)) byPath.set(note.path, note)
    const noExt = note.path.replace(NOTE_EXT, '')
    if (!byPath.has(noExt)) byPath.set(noExt, note)
    if (note.title && !byTitle.has(note.title)) byTitle.set(note.title, note)
    const base = path.basename(noExt)
    if (!byBase.has(base)) byBase.set(base, note)
  }
  return (input: string): string | null => {
    const target = input.trim().replace(/^<|>$/g, '').replace(/^\.\//, '').replace(/^\/+/, '').split('#')[0] ?? ''
    if (!target) return null
    const hit = byPath.get(target) ?? byTitle.get(target) ?? byBase.get(target)
    return hit ? noteHref(hit.path) : null
  }
}

async function handleNote(res: ServerResponse, cfg: Config, rel: string): Promise<void> {
  if (!rel) {
    noticePage(res, cfg, '笔记', '没给路径：从首页或搜索结果点一篇进来。', 400)
    return
  }
  let loaded: LoadedNote
  try {
    loaded = await loadNote(cfg, rel)
  } catch (err) {
    const missing = err instanceof ZkError && err.code === 'not-found'
    errorPage(res, cfg, missing ? 404 : 400, missing ? '没有这篇笔记' : '打不开这篇笔记', publicMessage(err))
    return
  }

  let all: NoteRecord[] = []
  try { all = await loadAll(cfg) } catch { /* 索引挂了也能显示正文，双链退化成纯文字 */ }
  const linkFor = linkResolver(all)

  let backlinks: NoteRecord[] = []
  let backlinksTruncated = false
  try {
    // 按篇反查：打开一篇笔记不该为全库建图（10k 要 26–31 s）
    const found = await backlinksOf(cfg, loaded.rel)
    backlinks = found.notes.sort((a, b) => a.title.localeCompare(b.title))
    backlinksTruncated = found.truncated
  } catch { /* 反链读不出来就不显示 */ }

  let outlinks: NoteRecord[] = []
  let outlinksTruncated = false
  try {
    // 出链：同一套按篇反查（--linked-by），归档目标也列出来 ——
    // 指向被 supersede 旧结论的边，正是「为什么换了结论」的线索，不该因为目标在归档目录就消失。
    const found = await outlinksOf(cfg, loaded.rel, { includeArchived: true })
    outlinks = found.notes.sort((a, b) => a.title.localeCompare(b.title))
    outlinksTruncated = found.truncated
  } catch { /* 出链读不出来就不显示 */ }

  // 被 supersede 的笔记：把 supersede 写下的「被谁取代 / 为什么」读出来（frontmatter 一行，不再跑 zk）
  let supersededBy: string | null = null
  let supersedeReason: string | null = null
  if (loaded.doc.status === 'superseded') {
    supersededBy = String(loaded.doc.metadata['superseded-by'] ?? '') || null
    supersedeReason = String(loaded.doc.metadata['supersede-reason'] ?? '') || null
  }

  const content = loaded.doc.content.length > MAX_CONTENT
    ? loaded.doc.content.slice(0, MAX_CONTENT)
    : loaded.doc.content
  const truncated = content.length < loaded.doc.content.length

  // 时间轴警告：只在日记页出现，正文照原 markdown 渲染（空块保持空 h3）。
  // 不受 zk_lint 的 90 天窗口限制：打开哪篇查哪篇。
  const timeline = isUnderDir(loaded.rel, cfg.dailyDir)
    ? timelineIssues(loaded.doc.content, 'auto')
    : []
  const timelineNotice = timeline.length === 0 ? '' : [
    `<div class="notice">${esc(timelineSummary(timeline))}`,
    '<details><summary>明细</summary>',
    `<ul>${timeline.map((i) => `<li>行 ${i.line}：${esc(i.title)} — ${esc(i.detail)}</li>`).join('')}</ul>`,
    '</details></div>',
  ].join('\n')

  const body = [
    `<p class="crumb"><a href="${VIEW}">首页</a> / ${esc(typeLabel(loaded.doc.type))}</p>`,
    `<h1>${esc(loaded.doc.title || loaded.rel)}</h1>`,
    `<p class="meta">${noteBadges(loaded.doc)} · ${esc(localDate(loaded.doc.created) || '—')} · ${loaded.doc.words} 词${loaded.doc.tags.length ? ' · ' + tagLinks(loaded.doc.tags) : ''}</p>`,
    (supersededBy || supersedeReason)
      ? `<p class="notice">已废弃（superseded）：${supersededBy ? `被 ${esc(supersededBy)} 取代` : '没有写被谁取代'}${supersedeReason ? ` —— ${esc(supersedeReason)}` : ''}</p>`
      : '',
    timelineNotice,
    truncated ? `<p class="notice">正文超过 ${MAX_CONTENT} 字符，这里只显示前 ${MAX_CONTENT} 字符。</p>` : '',
    `<article>${renderMarkdown(content, { linkFor, skipFirstH1: true })}</article>`,
    '<h2>出链</h2>',
    outlinks.length
      ? `<ul>${outlinks.slice(0, 100).map((note) => `<li><a href="${esc(noteHref(note.path))}">${esc(note.title || note.path)}</a>${noteBadges(note)}</li>`).join('')}</ul>` +
        (outlinksTruncated || outlinks.length > 100
          ? `<p class="meta">${outlinksTruncated ? '出链超过 200 条' : `共 ${outlinks.length} 条`}，这里只列前 100 条。</p>`
          : '')
      : '<p class="meta">这篇没有链到其它笔记。</p>',
    '<h2>反链</h2>',
    backlinks.length
      ? `<ul>${backlinks.slice(0, 100).map((note) => `<li><a href="${esc(noteHref(note.path))}">${esc(note.title || note.path)}</a></li>`).join('')}</ul>` +
        (backlinksTruncated || backlinks.length > 100
          ? `<p class="meta">${backlinksTruncated ? '反链超过 200 条' : `共 ${backlinks.length} 条`}，这里只列前 100 条。</p>`
          : '')
      : '<p class="meta">没有其它笔记链到这里。</p>',
  ].join('\n')

  sendHtml(res, 200, shell(cfg, loaded.doc.title || loaded.rel, body))
}

async function handleView(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!guard(req, res, 'html')) return
  const url = parseRequestUrl(req)
  if (!url) {
    sendHtml(res, 400, layout({ title: '请求不合法', notebook: '只读视图', body: '<h1>请求不合法</h1><p class="error">Host 头不是合法地址。</p>' }))
    return
  }
  const st = state()
  const p = url.searchParams.get('p') ?? ''
  const q = (url.searchParams.get('q') ?? '').trim()
  const tag = (url.searchParams.get('tag') ?? '').trim()
  // 结构过滤：type / status 都是纯 GET 查询串（无 JS，Web 1.0 口径）；
  // 未知值不猜：原样传给 zk 的 JS 层过滤，匹配不到就是空结果，页面照常可读。
  const type = (url.searchParams.get('type') ?? '').trim()
  const status = (url.searchParams.get('status') ?? '').trim()

  if (!st.ready) {
    noticePage(res, st.cfg, '只读视图', st.reason)
    return
  }
  try {
    if (p === 'note') return await handleNote(res, st.cfg, (url.searchParams.get('path') ?? '').trim())
    if (p === 'memory') return await handleMemory(res, st.cfg)
    if (p === 'random') return await handleRandom(res, st.cfg)
    if (p === 'tags') return await handleTags(res, st.cfg, type, status)
    if (p === 'tag') return await handleTag(res, st.cfg, tag, type, status)
    if (q) return await handleSearch(res, st.cfg, q)
    return await handleHome(res, st.cfg)
  } catch (err) {
    errorPage(res, st.cfg, err instanceof ZkError ? 503 : 500, '读不出来', publicMessage(err))
  }
}

// ── JSON / RSS ────────────────────────────────────────────────────────

function publicNote(note: NoteRecord): Record<string, unknown> {
  return {
    title: note.title,
    path: note.path,
    tags: note.tags,
    created: localDate(note.created),
    modified: localDate(note.modified),
    type: note.type,
    status: note.status,
    lead: note.lead,
    words: note.words,
  }
}

function limitOf(url: URL): number {
  const raw = Number.parseInt(url.searchParams.get('limit') ?? '', 10)
  if (!Number.isFinite(raw)) return 50
  return Math.min(200, Math.max(1, raw))
}

async function handleApiNotes(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!guard(req, res, 'json')) return
  const url = parseRequestUrl(req)
  if (!url) { json(res, 400, { ok: false, error: 'Host 头不是合法地址' }); return }
  const st = state()
  if (!st.ready) { json(res, 503, { ok: false, error: st.reason }); return }
  const q = (url.searchParams.get('q') ?? '').trim()
  const tag = (url.searchParams.get('tag') ?? '').trim()
  const type = (url.searchParams.get('type') ?? '').trim()
  const status = (url.searchParams.get('status') ?? '').trim()
  try {
    // includeArchived 跟着过滤条件走：归档目录默认被 `-x` 排除，`?status=superseded` / 归档里的
    // `?type=source` 不带它就是恒空（静默空结果）。默认列表保持「不含归档」的既有口径不变。
    const picked = await pickNotes(st.cfg, { q, tag, type, status, limit: limitOf(url), includeArchived: Boolean(type || status) })
    json(res, 200, { ok: true, count: picked.notes.length, notes: picked.notes.map(publicNote) })
  } catch (err) {
    json(res, 503, { ok: false, error: publicMessage(err) })
  }
}

async function handleApiNote(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!guard(req, res, 'json')) return
  const url = parseRequestUrl(req)
  if (!url) { json(res, 400, { ok: false, error: 'Host 头不是合法地址' }); return }
  const st = state()
  if (!st.ready) { json(res, 503, { ok: false, error: st.reason }); return }
  const rel = (url.searchParams.get('path') ?? '').trim()
  if (!rel) { json(res, 400, { ok: false, error: '缺少 path 参数（相对笔记本的笔记路径）' }); return }
  try {
    const { doc, rel: normalized } = await loadNote(st.cfg, rel)
    const content = doc.content.length > MAX_CONTENT ? doc.content.slice(0, MAX_CONTENT) : doc.content
    json(res, 200, {
      ok: true,
      note: {
        ...publicNote(doc),
        path: normalized,
        content,
        chars: doc.content.length,
        truncated: content.length < doc.content.length,
      },
    })
  } catch (err) {
    const missing = err instanceof ZkError && err.code === 'not-found'
    json(res, missing ? 404 : 400, { ok: false, error: publicMessage(err) })
  }
}

function rssDate(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toUTCString()
}

/**
 * RSS：只在真读到索引时才给 200。
 * 没初始化 / zk 挂了就回 503 + 原因 —— 一个 200 的空频道会被阅读器当成功缓存住，
 * 用户看到的是「今天没有新笔记」，而不是「插件坏了」。
 */
async function handleFeed(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!guard(req, res, 'xml')) return
  const st = state()
  if (!st.ready) { sendText(res, 503, st.reason); return }
  let notes: NoteRecord[]
  try {
    // RSS 是「最近更新」的订阅面，与首页同一份口径：supersede 过的旧结论不进 feed。
    // 否则它们会被 supersede 时的改写顶到最前面，把真正的更新挤下去（首页已滤回 active）。
    notes = (await loadAll(st.cfg)).filter((note) => note.status !== 'superseded').sort(byModified).slice(0, 30)
  } catch (err) {
    sendText(res, 503, publicMessage(err))
    return
  }
  const origin = requestOrigin(req)
  const items = notes.map((note) => [
    '<item>',
    `<title>${esc(note.title || note.path)}</title>`,
    `<link>${esc(origin + noteHref(note.path))}</link>`,
    `<guid isPermaLink="false">${esc(note.path)}</guid>`,
    `<pubDate>${esc(rssDate(note.modified || note.created))}</pubDate>`,
    `<description>${esc(note.lead)}</description>`,
    '</item>',
  ].join('')).join('')
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<rss version="2.0"><channel>',
    `<title>${esc((st.cfg.active || 'zdiary') + ' · 只读笔记')}</title>`,
    `<link>${esc(origin + VIEW)}</link>`,
    '<description>只读笔记流（最近 30 篇）</description>',
    '<language>zh-CN</language>',
    items,
    '</channel></rss>',
  ].join('')
  sendText(res, 200, xml, 'application/rss+xml; charset=utf-8')
}

// ── 挂载 ──────────────────────────────────────────────────────────────

export function registerReadOnly({ route }: ReadOnlyDeps): void {
  // handler 自己 guard / 解析 URL：畸形 Host 在 guard 里或 parseRequestUrl 里就被收住，
  // 不会在路由外抛错落到兜底的 500 JSON
  route(VIEW, handleView)
  route(FEED, handleFeed)
  route(API_NOTES, handleApiNotes)
  route(API_NOTE, handleApiNote)
}
