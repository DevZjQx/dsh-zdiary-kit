#!/usr/bin/env bun
/**
 * PTC 回归：两个**独立进程**各打一轮，模拟 `run_code` 每轮新进程。
 *
 * 真机上踩过的两个坑，这里都钉住：
 *   1. 上一轮的 `const ops` 不跨轮存活 —— 所以不能有「预演 → 带句柄落盘」的两段式；
 *      写就是普通循环，`on_conflict: "skip"` 撞标题不抛错。
 *   2. 工具结果只有打印 / 返回的部分进对话 —— 轮询要用结构化字段（`ok` / `code` / `sections`），
 *      不能指望 `render` 里的话。
 *
 *   ZK_BIN=/path/to/zk bun run ptc-smoke
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const zkBin = process.env.ZK_BIN || 'zk'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-ptc-'))
const notebook = path.join(home, 'notebook')
process.env.DSH_HOME = home
process.env.DSH_WORKSPACE = home

const { writeConfig } = await import('../src/config/store.ts')
const { ensureNotebook } = await import('../src/lib/notebook.ts')
const { config } = await import('../src/config/store.ts')

writeConfig({ notebooks: { default: { path: notebook, structure: 'layered' } }, zkPath: zkBin, defaultTags: [] })
await ensureNotebook(config())

const feature = path.join(root, 'src/features/zk-tools/feature.ts')
const prelude = `
const { buildTools } = await import(${JSON.stringify(feature)})
const tools = buildTools(() => ${JSON.stringify(home)})
const t = (name) => {
  const tool = tools.find((x) => x.name === name)
  if (!tool) throw new Error('没有工具 ' + name)
  return tool
}
const ctx = { signal: AbortSignal.timeout(120_000), workspace: ${JSON.stringify(home)} }
`

/** 跑一个「程序」，返回它最后一行 JSON */
function program(code: string, label: string): Record<string, unknown> {
  const wrapped = `(async () => {${prelude}\n${code}\n})()`
  const r = spawnSync(process.execPath, ['-e', wrapped], {
    env: { ...process.env, DSH_HOME: home, DSH_WORKSPACE: home },
    encoding: 'utf8',
    timeout: 180_000,
  })
  if (r.status !== 0) throw new Error(`${label} 失败（exit ${r.status}）：\n${r.stderr || r.stdout}`)
  const line = r.stdout.trim().split('\n').filter(Boolean).pop()
  if (!line) throw new Error(`${label} 没有输出`)
  try { return JSON.parse(line) as Record<string, unknown> } catch { throw new Error(`${label} 的输出不是 JSON：${line.slice(0, 300)}`) }
}

// 第一轮：只读。程序结束时进程就没了，后面拿不到任何内存状态。
const read = program(`
  const q = await t('zk_query').execute({ limit: 10 }, ctx)
  const c = await t('zk_context').execute({}, ctx)
  console.log(JSON.stringify({ total: q.total, count: q.count, notebook: c.notebook }))
`, '只读轮')
if (read.total !== 0) throw new Error('空库的 zk_query.total 不是 0：' + JSON.stringify(read))

// 第二轮：新进程里循环写 + 软失败链接，全部靠值判断，不靠 render 文案。
const write = program(`
  const notes = [
    { title: 'PTC 甲', name: 'ptc-a', type: 'source', body: '## Key claims\\n\\n- 甲' },
    { title: 'PTC 甲', name: 'ptc-a', type: 'source', body: '重复' },
    { title: 'PTC 乙', name: 'ptc-b', type: 'source', body: '## Key claims\\n\\n- 乙' },
  ]
  const created = []
  for (const note of notes) {
    const r = await t('zk_new').execute({ ...note, on_conflict: 'skip' }, ctx)
    created.push({ created: r.created, path: r.path, id: r.id, sections: r.sections, empty: r.emptyTemplateSections })
  }
  const bad = await t('zk_link').execute({ from: created[0].path, to: '不存在的目标' }, ctx)
  const good = await t('zk_link').execute({ from: created[0].path, to: created[2].path }, ctx)
  const q = await t('zk_query').execute({ limit: 10 }, ctx)
  console.log(JSON.stringify({
    created,
    bad: { ok: bad.ok, code: bad.code },
    good: { ok: good.ok, added: good.added },
    total: q.total,
  }))
`, '写入轮')

const created = write.created as Array<Record<string, unknown>>
if (created.length !== 3) throw new Error('循环没跑完：' + JSON.stringify(created))
if (created[0]!.created !== true || created[1]!.created !== false || created[2]!.created !== true) {
  throw new Error('on_conflict: skip 的 created 形状不对：' + JSON.stringify(created.map((c) => c.created)))
}
if (created[0]!.path !== created[1]!.path) throw new Error('撞名 skip 没指向已有那篇')
if (!String(created[0]!.id).match(/^[0-9a-f]{10}$/)) throw new Error('zk_new 没返回稳定 id：' + String(created[0]!.id))
if (String(created[0]!.empty).includes('Key claims')) throw new Error('模板槽没合并：' + JSON.stringify(created[0]))
if (!Array.isArray(created[0]!.sections) || !(created[0]!.sections as string[]).includes('Key claims')) {
  throw new Error('sections 没反映落盘形状：' + JSON.stringify(created[0]))
}
const bad = write.bad as { ok: boolean; code: string }
if (bad.ok !== false || bad.code !== 'not-found') throw new Error('错链没有软失败：' + JSON.stringify(bad))
const good = write.good as { ok: boolean; added: boolean }
if (good.ok !== true || good.added !== true) throw new Error('正常链接没成功：' + JSON.stringify(good))
if (write.total !== 2) throw new Error('第三轮读到的篇数不对（应看到前两轮落盘的 2 篇）：' + String(write.total))

// 落盘真的存在，且模板槽合并生效（没有重复的 ## Key claims）
for (const p of ['notes/sources/ptc-a.md', 'notes/sources/ptc-b.md']) {
  const abs = path.join(notebook, p)
  if (!fs.existsSync(abs)) throw new Error('没落盘：' + p)
  const raw = fs.readFileSync(abs, 'utf8')
  if ((raw.match(/^## Key claims$/gm) ?? []).length !== 1) throw new Error('模板槽重影：' + p)
}

fs.rmSync(home, { recursive: true, force: true })
console.log('✓ PTC 两进程回归：循环写 / 撞名 skip / 软失败链接 / 模板槽合并')
