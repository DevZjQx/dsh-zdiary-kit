/**
 * 预演计划句柄（`ops_ref`）：把这次收到的 ops 落成一个临时文件，让**下一次调用**
 * （PTC 里是另一个进程）能原样取回载荷，而不是让模型把几 KB 正文重打一遍。
 *
 * 真机事故：`run_code` 里 `const ops` 不跨轮存活，模型原话「my ops definition was in
 * the previous process, lost」，只能在新进程里重写 5 条正文 —— 还写丢了模板小节。
 *
 * 为什么这不算「跨调用缓存」（那个口径仍然禁止）：
 *   · 文件里只有**调用方自己发来的 ops**，插件的判断（ready / blocked）一个都不存；
 *   · `stamp` 仍对 ops 内容取哈希，落盘前从文件读回再算一遍 —— 文件被改过就整批拒绝；
 *   · 落盘后删除，残留按 TTL / 条数清理。
 * 所以它省的是「重发载荷」，不是「重新确认前提」。
 *
 * 放 tmpdir 不放工作区：不进 git、不污染用户目录；同一台主机上的 PTC 进程都能读。
 * 目录按笔记本路径哈希分桶、0700，文件 0600 —— 计划里有笔记正文，不给别人看。
 */
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ZkError } from './zk.ts'

/** 计划文件活多久：一天足够一次「预演 → 人工/模型确认 → 落盘」的往返 */
const TTL_MS = 24 * 60 * 60 * 1000
/** 每个笔记本最多留几份：预演重跑几次不会把目录堆满 */
const KEEP_PER_NOTEBOOK = 20

interface PlanFile {
  v: 1
  /** 计划属于哪个笔记本：换个库拿着同一个 ref 必须拒绝，否则会把 A 库的正文写进 B 库 */
  notebook: string
  createdAt: string
  ops: Array<Record<string, unknown>>
}

/** `<tmp>/dsh-zk-kit/plans/<笔记本路径哈希前 16 位>` */
export function plansDir(notebook: string): string {
  const key = createHash('sha256').update(path.resolve(notebook)).digest('hex').slice(0, 16)
  return path.join(os.tmpdir(), 'dsh-zk-kit', 'plans', key)
}

/**
 * 把这次预演用的 ops 落成文件，返回绝对路径（= `ops_ref`）。
 * 写不进去（只读 tmp、磁盘满）时返回空串：调用方退回「重发 ops」的老路，预演本身不受影响。
 */
export function writePlan(notebook: string, ops: Array<Record<string, unknown>>): string {
  const dir = plansDir(notebook)
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = path.join(dir, `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.json`)
    const payload: PlanFile = { v: 1, notebook: path.resolve(notebook), createdAt: new Date().toISOString(), ops }
    fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 })
    prunePlans(dir)
    return file
  } catch {
    return ''
  }
}

/** 读回落盘要用的 ops；ref 必须是预演亲手发出的那类路径，且内容与 stamp 对得上（由调用方比对） */
export function readPlan(notebook: string, ref: string): Array<Record<string, unknown>> {
  const dir = plansDir(notebook)
  const file = path.resolve(ref)
  if (!inside(dir, file)) {
    throw new ZkError(
      `ops_ref 不是预演返回的路径：${ref}`,
      '只接受 dry_run 响应里的 ops_ref；想自己写文件就改用 ops 原样再发一遍',
    )
  }
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    throw new ZkError(
      `计划文件不在了：${ref}`,
      '可能已被清理（计划只留 24 小时）：重新 dry_run 一次，用新返回的 ops_ref 落盘',
      'not-found',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new ZkError(`ops_ref 指向的文件不是 JSON：${ref}`, '重新 dry_run 一次，别手改这个文件')
  }
  const plan = parsed as Partial<PlanFile> | null
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.ops) || plan.ops.some((op) => !op || typeof op !== 'object')) {
    throw new ZkError(`ops_ref 指向的文件不是预演计划：${ref}`, '重新 dry_run 一次，别手改这个文件')
  }
  if (plan.notebook !== path.resolve(notebook)) {
    throw new ZkError(
      `ops_ref 属于另一个笔记本：${ref}`,
      '预演的戳只在同一个库里有效：在当前笔记本重新 dry_run 一次',
    )
  }
  return plan.ops as Array<Record<string, unknown>>
}

/** 落盘成功后删掉计划文件（一次预演只能兑一次；残留的反正也会被 prune 清掉） */
export function deletePlan(ref: string): void {
  try { fs.rmSync(ref, { force: true }) } catch { /* 删不掉不影响已落盘的笔记 */ }
}

function inside(dir: string, file: string): boolean {
  const base = path.resolve(dir)
  const abs = path.resolve(file)
  if (abs === base || !abs.startsWith(base + path.sep)) return false
  // 目录里可能被塞了软链：按真实路径再比一次，别让 ref 借道读到库外文件
  try {
    const realBase = fs.realpathSync(base)
    const real = fs.realpathSync(abs)
    return real !== realBase && real.startsWith(realBase + path.sep)
  } catch {
    return true // 文件不存在：交给 readFileSync 报「计划文件不在了」
  }
}

/** 过期 + 超量的计划文件清掉；清理失败不影响预演 */
function prunePlans(dir: string): void {
  let entries: Array<{ file: string; mtime: number }>
  try {
    entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const file = path.join(dir, name)
        return { file, mtime: fs.statSync(file).mtimeMs }
      })
  } catch {
    return
  }
  const now = Date.now()
  entries.sort((a, b) => b.mtime - a.mtime)
  for (const [index, entry] of entries.entries()) {
    if (index >= KEEP_PER_NOTEBOOK || now - entry.mtime > TTL_MS) deletePlan(entry.file)
  }
}
