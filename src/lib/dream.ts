// Core owns candidate selection, evidence tracing and verification. DSH keeps its
// localized memory payload and budget accounting.
import fs from 'node:fs'
import path from 'node:path'
import { dreamNotebook as coreDream, lastDreamDate as coreLastDreamDate, daysSinceDream } from '../../node_modules/zk-kit-core/dist/lib/dream.js'
import type { DreamOptions, DreamResult as CoreDreamResult } from '../../node_modules/zk-kit-core/dist/lib/dream.js'
import type { Config } from '../config/store.ts'
import { memoryUsage } from './memory.ts'
import type { MemoryUsage } from './memory.ts'
export * from '../../node_modules/zk-kit-core/dist/lib/dream.js'

export type DreamResult = Omit<CoreDreamResult, 'memory'> & { memory: MemoryUsage }

export function lastDreamDate(body: string): string | null {
  return coreLastDreamDate(body.replace(/Last dream/gi, '上次做梦'))
}

export async function dreamNotebook(cfg: Config, opts: DreamOptions = {}, signal?: AbortSignal): Promise<DreamResult> {
  let days = opts.days
  if (days === undefined) {
    let body = ''
    try { body = fs.readFileSync(path.join(cfg.notebook, 'DREAMS.md'), 'utf8') } catch { /* no stamp */ }
    const last = lastDreamDate(body)
    if (last) days = daysSinceDream(last, opts.now) ?? undefined
  }
  const result = await coreDream(cfg, { ...opts, days }, signal)
  return { ...result, memory: memoryUsage(cfg) }
}
