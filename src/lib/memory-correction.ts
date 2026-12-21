import fs from 'node:fs'
import path from 'node:path'
import type { Config } from '../config/store.ts'
import { correctMemoryClaim as coreCorrect } from '../../node_modules/zk-kit-core/dist/lib/memory-correction.js'
import type { MemoryCorrectionOptions } from '../../node_modules/zk-kit-core/dist/lib/memory-correction.js'
import { countWords, memoryCapacity } from './memory.ts'
import { entryDate, isRetiredEntry, splitMemoryEntries } from './memory-format.ts'
import { memoryClaimId } from './memory-verification.ts'
import { resolveWikiTarget, supersededWikiPath, wikiLinkTargets } from './wikilink.ts'
import { fileStamp } from './file-stamp.ts'
import { isMetaPath } from './meta.ts'
export type { MemoryCorrectionResult } from '../../node_modules/zk-kit-core/dist/lib/memory-correction.js'

/** Keep the DSH write gates when applying a core correction. */
export async function correctMemoryClaim(cfg: Config, opts: MemoryCorrectionOptions & { expectStamp?: string }) {
  const file = path.join(cfg.notebook, 'MEMORY.md')
  const stamp = fileStamp(file)
  if (opts.expectStamp && opts.expectStamp !== stamp) throw new Error('MEMORY 已变化，请重新预演')
  const replacement = opts.replacement.trim()
  const targets = wikiLinkTargets(replacement)
  if (!entryDate(replacement) || !targets.length || targets.some((target) => {
    const hit = resolveWikiTarget(cfg, target)
    return hit.status !== 'live' || isMetaPath(hit.path)
  })) {
    throw new Error('纠错条目必须带合法日期与可直接解析的活来源路径')
  }
  const entries = splitMemoryEntries(fs.readFileSync(file, 'utf8'))
  const old = entries.find((entry) => !isRetiredEntry(entry) && memoryClaimId(entry) === opts.claimId)
  if (old) {
    // Replacing an already blocked claim does not free any injection budget.
    if (!/^[-*+]\s+/.test(old)) throw new Error('纠错目前仅支持无序列表条目')
    const eligible = !wikiLinkTargets(old).some((target) => supersededWikiPath(cfg, target))
    const extraWords = Math.max(0, countWords(replacement) - (eligible ? countWords(old) : 0))
    if (extraWords > 0 && memoryCapacity(cfg, { extraWords }).wouldTruncate) throw new Error('纠错会导致记忆超预算，请先腾出容量')
  }
  if (fileStamp(file) !== stamp) throw new Error('MEMORY 已变化，请重新预演')
  return { ...await coreCorrect(cfg, opts), stamp }
}
