#!/usr/bin/env bun
/**
 * 冒烟测试：用假的宿主上下文加载**构建产物**，真跑工具 + 真发 HTTP 请求。
 *
 * 这不是单元测试（见 test/），而是「装进 DSH 之前最后一道门」：
 *   · dist 里的插件能被 apply；
 *   · 18 个内置工具能注册、能执行、能渲染（zk_context / zk_memory_report 也执行一次；`[alias]` 别名工具按配置另行追加）；
 *   · 8 条设置路由 + 4 条只读路由能工作（走真实的 http 请求；/install 只验非法版本，不联网下载）。
 *
 *   ZK_BIN=/path/to/zk bun run smoke
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const zkBin = process.env.ZK_BIN || 'zk'
if (!fs.existsSync(zkBin) && !process.env.PATH?.split(path.delimiter).some((d) => fs.existsSync(path.join(d, zkBin)))) {
  console.error('✗ 找不到 zk（给 ZK_BIN 或把 zk 放进 PATH）')
  process.exit(1)
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-smoke-'))
process.env.DSH_HOME = home
const notebook = path.join(home, 'notebook')

const { writeConfig } = await import('../dist/config/store.js')
writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, zkPath: zkBin })
fs.mkdirSync(notebook, { recursive: true })
fs.writeFileSync(path.join(notebook, 'AGENTS.md'), '# 约定\n\n先查重再写。\n')

const plugin = (await import('../dist/app/plugin.js')).default

type Tool = {
  name: string
  execute: (a: unknown, e: unknown) => Promise<unknown>
  output: { schema: unknown; render: (a: unknown, v: unknown) => Array<{ type: string; text: string }> }
}
const tools: Tool[] = []
const routes = new Map<string, (req: http.IncomingMessage, res: http.ServerResponse) => unknown>()
const promptSections: Array<{ name: string; order: number; text: string | (() => string) }> = []
/** 模拟 DSH 的浏览器会话栅栏：打开时没有 cookie 的请求一律 401 */
let requireCookie = false

const ctx = {
  get(name: string) {
    if (name === 'tools') return { register: (d: Tool) => { tools.push(d); return () => {} } }
    if (name === 'systemPrompt') {
      return {
        section: (s: typeof promptSections[number]) => { promptSections.push(s); return () => {} },
      }
    }
    if (name === 'webServer') {
      return {
        register: (spec: { path: string; handler: (req: http.IncomingMessage, res: http.ServerResponse) => unknown }) => {
          routes.set(spec.path, spec.handler)
          return () => { routes.delete(spec.path) }
        },
      }
    }
    if (name === 'connection') return { isTrusted: () => true, requestRejection: () => (requireCookie ? 401 : undefined) }
    return undefined
  },
  effect(fn: () => unknown) { fn() },
}

plugin.apply(ctx as never)

// 记忆注入：注册到 systemPrompt，且真读到了笔记本根目录的 AGENTS.md
const memorySection = promptSections.find((s) => s.name === 'zdiary:memory')
if (!memorySection) throw new Error('zdiary:memory 没有注册到 systemPrompt')
const injected = typeof memorySection.text === 'function' ? memorySection.text() : memorySection.text
if (!injected.includes('先查重再写')) throw new Error('注入内容没有读到 AGENTS.md')
console.log(`记忆注入：${memorySection.name} · order ${memorySection.order} · ${injected.length} 字符`)

// ── 输出 schema 必须落在 DSH 支持的子集里（超集会在 register 时直接 TypeError）──
const ALLOWED = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
function checkSchema(node: unknown, at: string): void {
  if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error(`${at} 不是 schema 对象`)
  const n = node as Record<string, unknown>
  for (const key of Object.keys(n)) if (!ALLOWED.has(key)) throw new Error(`${at} 用了不支持的 keyword：${key}`)
  if (Array.isArray(n.type)) throw new Error(`${at}.type 不能是数组`)
  if (n.type === 'object') {
    if (typeof n.additionalProperties !== 'boolean') throw new Error(`${at} 是 object 但没声明 additionalProperties`)
    const props = (n.properties ?? {}) as Record<string, unknown>
    for (const key of (n.required as string[] | undefined) ?? []) {
      if (!(key in props)) throw new Error(`${at}.required 里的 ${key} 不在 properties 里`)
    }
    for (const [key, sub] of Object.entries(props)) checkSchema(sub, `${at}.properties.${key}`)
  }
  if (n.type === 'array') checkSchema(n.items, `${at}.items`)
}
for (const tool of tools) checkSchema(tool.output.schema, `${tool.name}.output.schema`)

console.log('工具：' + tools.map((t) => t.name).join(', '))
console.log('路由：' + [...routes.keys()].join(', '))
if (tools.length !== 18) throw new Error('工具数量不对：' + tools.length)
// 8 条设置页路由 + 4 条只读路由（view / feed.xml / api/notes / api/note）
if (routes.size !== 12) throw new Error('路由数量不对：' + routes.size)

const call = async (name: string, args: unknown) => {
  const tool = tools.find((t) => t.name === name)
  if (!tool) throw new Error('没有工具 ' + name)
  const value = await tool.execute(args, { signal: AbortSignal.timeout(30_000) })
  const blocks = tool.output.render(args, value)
  console.log(`\n[${name}] → ${blocks.map((b) => b.text).join('\n').slice(0, 300)}`)
  return value as Record<string, unknown>
}

const created = await call('zk_new', { title: '冒烟测试笔记', body: '这是冒烟测试写进去的正文。', tags: ['smoke'] })
if (!fs.existsSync(String(created.absPath))) throw new Error('笔记没落盘：' + created.absPath)
if (String(created.absPath) !== path.join(notebook, String(created.path))) throw new Error('zk_new 的 absPath 与 notebook + path 对不上')
const batchOps = [
  { op: 'new', title: '批量冒烟笔记', name: 'smoke-batch', body: '批量正文。' },
  { op: 'append', path: 'notes/smoke-batch.md', text: '批量追加。' },
]
const batchPlan = await call('zk_batch', { ops: batchOps })
const batchPath = path.join(notebook, 'notes/smoke-batch.md')
if ((batchPlan.counts as { ready: number }).ready !== 2 || fs.existsSync(batchPath)) throw new Error('批量预演计划不对或改了笔记')
const batchDone = await call('zk_batch', { ops: batchOps, dry_run: false, expect_stamp: batchPlan.stamp })
if ((batchDone.counts as { ok: number }).ok !== 2 || !fs.readFileSync(batchPath, 'utf8').includes('批量追加。')) throw new Error('批量写入没有按顺序落盘')
// 记忆写工具默认预演，且预演绝不改盘
const memFile = path.join(notebook, 'MEMORY.md')
const memBefore = fs.existsSync(memFile) ? fs.readFileSync(memFile, 'utf8') : null
const memWrite = await call('zk_memory_write', {
  target: 'MEMORY', action: 'add', dry_run: true,
  entry: `- 冒烟结论（2026-11-12）[[${String(created.path)}]]`,
})
if (memWrite.accepted !== true || memWrite.performed !== false) throw new Error('zk_memory_write 预演没通过或不该写盘')
if ((fs.existsSync(memFile) ? fs.readFileSync(memFile, 'utf8') : null) !== memBefore) throw new Error('zk_memory_write 预演改了盘')
const searched = await call('zk_search', { query: '冒烟', limit: 5 })
const hit = (searched.notes as Array<Record<string, unknown>>)[0]
if (!hit?.absPath || !fs.existsSync(String(hit.absPath))) throw new Error('zk_search 没返回可用的 absPath')
// 检索结果带 summary 字段（老笔记 / 空 Summary 为空串，不假装有摘要）
if (typeof hit.summary !== 'string') throw new Error('zk_search 没返回 notes[].summary')
const recalled = await call('zk_recall', { query: '冒烟', budget: 200, limit: 5 })
if (Number(recalled.used) > Number(recalled.budget)) throw new Error('zk_recall 超预算')
if (!Array.isArray(recalled.notes) || !(recalled.notes as unknown[]).length) throw new Error('zk_recall 没有装配出笔记')
await call('zk_daily', { entry: '冒烟测试：日记也通了。' })
await call('zk_new', { title: '被链接的笔记', body: '目标。' })
await call('zk_link', { from: created.path, to: '被链接的笔记' })
const walked = await call('zk_walk', { path: created.path, direction: 'out' })
if (!(walked.notes as unknown[]).length) throw new Error('zk_walk 没返回出链邻居')
const neighbour = (walked.notes as Array<Record<string, unknown>>)[0]!
if (!neighbour?.linkLine) throw new Error('zk_walk 没给出这条边的那一行')
await call('zk_append', { path: created.path, text: '追加一段。', heading: '补充' })
const queried = await call('zk_query', { tags: ['smoke'], status: 'active' })
if (Number(queried.count) < 1) throw new Error('zk_query 没查到刚写的笔记')
const preview = await call('zk_supersede', { path: created.path })
if (preview.dryRun !== true || preview.performed !== false) throw new Error('zk_supersede 默认不是预演')
const renamed = await call('zk_rename', { path: created.path, to: 'notes/smoke-renamed.md' })
if (renamed.dryRun !== true || renamed.performed !== false) throw new Error('zk_rename 默认不是预演')
const linted = await call('zk_lint', {})
if (typeof (linted.orphans as Record<string, unknown>).total !== 'number') throw new Error('zk_lint 输出不对')
const dreamed = await call('zk_dream', { days: 7 })
if (!Array.isArray(dreamed.newNotes)) throw new Error('zk_dream 输出不对')
const stats = await call('zk_stats', {})
const usage = stats.usage as Record<string, number>
if (!(usage.walk >= 1)) throw new Error('zk_stats 没记到 zk_walk 的计数')
await call('zk_context', {})
// MEMORY 条目级报告：检查实际工具输出，不包含处置建议。
const reported = await call('zk_memory_report', {}) as Record<string, unknown>
if (!Array.isArray(reported.entries) || !reported.counts || typeof reported.signalActive !== 'boolean' ||
  'evictionPlan' in reported || 'retireAdvice' in reported) {
  throw new Error('zk_memory_report 输出不对')
}
await call('zk_use', {})

// ── 真发 HTTP：设置页 8 条 + 只读视图 4 条 ─────────────────────────────────
const server = http.createServer((req, res) => {
  const handler = routes.get(new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
  if (!handler) { res.statusCode = 404; res.end('no route'); return }
  Promise.resolve(handler(req, res)).catch((err) => { res.statusCode = 500; res.end(String(err)) })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port
const base = `http://127.0.0.1:${port}/dsh-zdiary-kit/api`

const getJson = async (p: string) => {
  const res = await fetch(base + p)
  const body = await res.json() as Record<string, unknown>
  if (!res.ok || body.ok === false) throw new Error(`GET ${p} 失败：${JSON.stringify(body)}`)
  return body
}
const postJson = async (p: string, payload: unknown = {}) => {
  const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
  const body = await res.json() as Record<string, unknown>
  if (!res.ok || body.ok === false) throw new Error(`POST ${p} 失败：${JSON.stringify(body)}`)
  return body
}

const settings = await getJson('/settings')
if ((settings.config as { skillFirst?: boolean }).skillFirst !== false || (settings.zk as { found: boolean }).found !== true) throw new Error('settings 快照不对')
const structure0 = settings.structure as { mode: string; ready: boolean; missing: string[] }
if (structure0.mode !== 'flat' || !structure0.ready) throw new Error('settings 快照里的结构状态不对：' + JSON.stringify(structure0))
const memory0 = settings.memory as { budget: number; words: number }
if (memory0.budget !== 500 || memory0.words <= 0) throw new Error('settings 快照里的记忆预算不对：' + JSON.stringify(memory0))
console.log('\n[GET /settings] zk =', JSON.stringify(settings.zk), '笔记数 =', JSON.stringify(settings.counts), '结构 =', structure0.mode, '记忆 =', memory0.words + '/' + memory0.budget)

const status = await getJson('/status')
console.log('[GET /status] notebook.exists =', (status.notebook as { exists: boolean }).exists)

const init = await postJson('/init')
console.log('[POST /init] 幂等 =', JSON.stringify(init.result))

const indexed = await postJson('/index')
console.log('[POST /index] 计数 =', JSON.stringify(indexed.counts))

// flat 的 opt-in 写模板：回包必须是 result.written（设置页读的就是它），且已存在绝不覆盖
const fixtureAgents = fs.readFileSync(path.join(notebook, 'AGENTS.md'), 'utf8')
const agentsKeep = await postJson('/agents')
if ((agentsKeep.result as { written?: boolean } | undefined)?.written !== false) {
  throw new Error('POST /agents 对已存在的 AGENTS.md 应该返回 written=false：' + JSON.stringify(agentsKeep.result))
}
if (fs.readFileSync(path.join(notebook, 'AGENTS.md'), 'utf8') !== fixtureAgents) {
  throw new Error('POST /agents 覆盖了已有的 AGENTS.md')
}
fs.rmSync(path.join(notebook, 'AGENTS.md'))
const agentsWrite = await postJson('/agents')
if ((agentsWrite.result as { written?: boolean } | undefined)?.written !== true) {
  throw new Error('POST /agents 缺失时应该写入：' + JSON.stringify(agentsWrite.result))
}
if (!fs.readFileSync(path.join(notebook, 'AGENTS.md'), 'utf8').includes('<!-- zdiary-template')) {
  throw new Error('POST /agents 写的不是模板')
}
// 还原夹具：后面的「补建不覆盖用户自己的 AGENTS.md」要用它
fs.writeFileSync(path.join(notebook, 'AGENTS.md'), fixtureAgents)
console.log('[POST /agents] 已存在不覆盖 ✓ · 缺失才写模板 ✓')

// 人格模板：同样是 opt-in + 缺了才写；写完再删掉，让后面的记忆注入仍按「无人格」夹具跑
const personaWrite = await postJson('/persona')
const cw = personaWrite.result as { personaWritten?: boolean } | undefined
if (cw?.personaWritten !== true) {
  throw new Error('POST /persona 缺失时应该写入 PERSONA 模板：' + JSON.stringify(personaWrite.result))
}
if (!fs.readFileSync(path.join(notebook, 'PERSONA.md'), 'utf8').includes('<!-- zdiary-persona')) {
  throw new Error('POST /persona 写的不是 PERSONA 模板')
}
const personaKeep = await postJson('/persona')
const ck = personaKeep.result as { personaWritten?: boolean } | undefined
if (ck?.personaWritten !== false) {
  throw new Error('POST /persona 对已存在的人格文件应该返回 false：' + JSON.stringify(personaKeep.result))
}
fs.rmSync(path.join(notebook, 'PERSONA.md'))
console.log('[POST /persona] 缺失才写模板 ✓ · 已存在不覆盖 ✓')

// ── 只读视图：GET 能看、写方法 405、JSON 不吐文件系统路径 ──
const origin = `http://127.0.0.1:${port}`
const viewRes = await fetch(origin + '/dsh-zdiary-kit/view')
const viewHtml = await viewRes.text()
if (!viewRes.ok || !viewHtml.includes('冒烟测试笔记')) throw new Error('只读首页没列出冒烟笔记')
const noteRes = await fetch(origin + '/dsh-zdiary-kit/view?p=note&path=' + encodeURIComponent(String(created.path)))
const noteHtml = await noteRes.text()
if (!noteRes.ok || !noteHtml.includes('这是冒烟测试写进去的正文')) throw new Error('只读笔记页没显示正文')
const viewPost = await fetch(origin + '/dsh-zdiary-kit/view', { method: 'POST' })
if (viewPost.status !== 405) throw new Error('只读视图没有拒绝 POST：' + viewPost.status)
const notesRes = await fetch(base + '/notes?limit=5')
const notesBody = await notesRes.json() as { ok: boolean; notes: Array<Record<string, unknown>> }
if (!notesRes.ok || !notesBody.ok || !notesBody.notes.length) throw new Error('只读 API 没返回笔记')
if (notesBody.notes.some((note) => 'absPath' in note)) throw new Error('只读 API 吐了 absPath')
const oneRes = await fetch(origin + '/dsh-zdiary-kit/api/note?path=' + encodeURIComponent(String(created.path)))
const oneBody = await oneRes.json() as { ok: boolean; note: { content: string; truncated: boolean } }
if (!oneRes.ok || !oneBody.ok || !oneBody.note.content.includes('这是冒烟测试写进去的正文')) throw new Error('只读单篇 API 没返回正文')
const tagsRes = await fetch(origin + '/dsh-zdiary-kit/view?p=tags')
const tagsHtml = await tagsRes.text()
if (!tagsRes.ok || !tagsHtml.includes('<h1>标签</h1>')) throw new Error('标签页没出来')
const feedRes = await fetch(origin + '/dsh-zdiary-kit/feed.xml')
if (!feedRes.ok || !String(feedRes.headers.get('content-type')).includes('rss+xml')) throw new Error('RSS 没出来')
console.log('[只读视图] 首页 / 笔记页 / 标签页 = 200 ✓ · POST = 405 ✓ · API 无 absPath ✓ · 单篇正文 ✓ · RSS ✓')

// ── 信任边界：只读视图不套 DSH 的浏览器 cookie 栅栏（curl / RSS 阅读器没有 cookie），设置路由必须套 ──
requireCookie = true
try {
  const openView = await fetch(origin + '/dsh-zdiary-kit/view')
  if (!openView.ok) throw new Error('只读视图被 cookie 栅栏挡住了：' + openView.status)
  const openFeed = await fetch(origin + '/dsh-zdiary-kit/feed.xml')
  if (!openFeed.ok) throw new Error('RSS 被 cookie 栅栏挡住了：' + openFeed.status)
  const gatedSettings = await fetch(base + '/settings')
  if (gatedSettings.status !== 401) throw new Error('设置路由没被 cookie 栅栏挡住：' + gatedSettings.status)
} finally {
  requireCookie = false
}
console.log('[信任边界] 只读视图 / RSS 不套 cookie 栅栏 ✓ · 设置路由 401 ✓')

// ── 多笔记本：notebooks + active 是真相，notebook / structure 是派生的 ──────────
const alt = path.join(home, 'alt')
const two = await postJson('/settings', { config: { notebooks: { default: notebook, alt }, active: 'alt' } })
if ((two.config as { active: string }).active !== 'alt') throw new Error('切换笔记本没落盘')
if ((two.notebook as { path: string }).path !== alt) throw new Error('快照没跟着 active 换：' + JSON.stringify(two.notebook))
// 切换即就绪：切过去的瞬间目标笔记本就该建好（ensureNotebook 幂等，不用再点初始化）
if ((two.notebook as { exists: boolean }).exists !== true) throw new Error('切换后没有自动建好目标笔记本')
// 设置页整份发回来时 notebook / structure 是上一次的旧值：它们是纯派生键，谁也盖不过 notebooks
const kept = await postJson('/settings', { config: { notebooks: { default: notebook, alt: alt + '2' }, notebook, active: 'alt' } })
if ((kept.notebook as { path: string }).path !== alt + '2') throw new Error('派生的 notebook 覆盖了 notebooks')
// 结构跟着笔记本走：active 的条目是什么结构，config.structure 就是什么
const perNb = await postJson('/settings', { config: { notebooks: { default: { path: notebook, structure: 'flat' }, alt: { path: alt + '2', structure: 'layered' } }, active: 'alt' } })
if ((perNb.config as { structure: string }).structure !== 'layered') throw new Error('结构没跟着 active 条目走：' + JSON.stringify(perNb.config))
console.log('[POST /settings] 多笔记本 → active =', (two.config as { active: string }).active, '· 切换后快照 =', (two.notebook as { path: string }).path, '· 切换即就绪 ✓ · 每笔记本结构 ✓')
// 切回默认笔记本：后面的 layered 补建仍在原来那个库上
await postJson('/settings', { config: { notebooks: { default: notebook }, active: 'default' } })

// 切到 layered：保存立刻生效（快照已变），但目录不会自己长出来 —— 必须显式补建
const switched = await postJson('/settings', { config: { structure: 'layered' } })
if ((switched.config as { structure: string }).structure !== 'layered') throw new Error('结构模式没落盘')
const pending = switched.structure as { mode: string; ready: boolean; missing: string[] }
if (pending.ready || pending.missing.length === 0) throw new Error('只保存配置不该自动建目录：' + JSON.stringify(pending))
console.log('[POST /settings] 切 layered → 待补建', pending.missing.join('、'))

const filled = await postJson('/init')
const filledResult = filled.result as { dirsCreated: string[]; agentsWritten: boolean }
if (!filledResult.dirsCreated.includes('raw')) throw new Error('补建没有建 raw/：' + JSON.stringify(filledResult))
// 这个 vault 开头就自己写了 AGENTS.md：补建必须保留它（既不覆盖，也不重复写模板）
if (fs.readFileSync(path.join(notebook, 'AGENTS.md'), 'utf8') !== '# 约定\n\n先查重再写。\n') {
  throw new Error('补建覆盖了用户自己的 AGENTS.md')
}
if (filledResult.agentsWritten) throw new Error('AGENTS.md 已存在却又写了一遍模板')
if (!fs.existsSync(path.join(notebook, String(created.path)))) throw new Error('补建把已有笔记搬走了：' + created.path)
const after = await getJson('/settings')
const structure1 = after.structure as { mode: string; ready: boolean; agents: { present: boolean } }
if (!structure1.ready || !structure1.agents.present) throw new Error('补建后结构不一致：' + JSON.stringify(structure1))
console.log('[POST /init] layered 补建 =', JSON.stringify(filledResult.dirsCreated))

// 跨站写请求必须被拒（信任栅栏 + Origin 核对）
const csrf = await fetch(base + '/init', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  body: '{}',
})
if (csrf.status !== 403) throw new Error('跨站 POST /init 没被拒绝：HTTP ' + csrf.status)
console.log('[POST /init] 跨站来源 = 403 ✓')

const selftest = await getJson('/selftest')
for (const item of selftest.items as Array<{ ok: boolean; name: string; detail: string }>) {
  console.log(`  ${item.ok ? '✓' : '✗'} ${item.name}：${item.detail}`)
}
if (selftest.ok !== true) throw new Error('自检没全过')

// /install 不联网：用非法版本号验证路由本身的校验分支（400），避免冒烟真的下载二进制
const badInstall = await fetch(base + '/install', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ version: 'not-a-version' }),
})
const badInstallBody = await badInstall.json() as { ok?: boolean; error?: string }
if (badInstall.status !== 400 || badInstallBody.ok !== false) {
  throw new Error('POST /install 非法版本没被拒绝：HTTP ' + badInstall.status + ' ' + JSON.stringify(badInstallBody))
}
console.log('[POST /install] 非法版本 = 400 ✓（不下载）')

// ── 乐观并发：页面拿的 stamp 过期 → 409，而不是把别处刚改的值覆盖回去 ──────
const fresh = await getJson('/settings')
const staleStamp = String(fresh.stamp ?? '')
if (!staleStamp) throw new Error('GET /settings 没返回 stamp')
// 模拟另一个会话 / CLI 在页面打开期间改了配置
writeConfig({ memoryBudgetWords: 700 })
const staleRes = await fetch(base + '/settings', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ stamp: staleStamp, config: { memoryBudgetWords: 500 } }),
})
if (staleRes.status !== 409) throw new Error('过期 stamp 没被拒绝：HTTP ' + staleRes.status)
const conflict = await staleRes.json() as { config?: { memoryBudgetWords?: number }; stamp?: string }
if (conflict.config?.memoryBudgetWords !== 700) throw new Error('409 没带回最新配置：' + JSON.stringify(conflict))
// 拿最新 stamp 重存才成功
const retried = await fetch(base + '/settings', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ stamp: conflict.stamp, config: { memoryBudgetWords: 500, skillFirst: true } }),
})
if (!retried.ok) throw new Error('带最新 stamp 的保存失败了：HTTP ' + retried.status)
const saved = await retried.json() as { config?: { skillFirst?: boolean }; warn?: string }
if (saved.config?.skillFirst !== true || !saved.warn?.includes('重载插件') || tools.length !== 18) {
  throw new Error('技能优先没有保存为启动配置：' + JSON.stringify(saved))
}
console.log('[POST /settings] 过期 stamp = 409 ✓ · 最新 stamp 重存 ✓')

server.close()
console.log('\n✓ 冒烟通过（工作目录 ' + home + '）')
