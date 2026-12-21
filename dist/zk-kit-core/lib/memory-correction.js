import fs from 'node:fs';
import path from 'node:path';
import { memoryEntryRanges, isRetiredEntry } from './memory-format.js';
import { memoryClaimId } from './memory-verification.js';
import { wikiLinkTargets } from './wikilink.js';
import { withFileLockSync } from './lock.js';
/** Preview or apply a narrow correction: replace one exact claim and retire it, preserving the old text as history. */
export async function correctMemoryClaim(cfg, opts) {
    const file = path.join(cfg.notebook, 'MEMORY.md');
    const replacement = opts.replacement.trim();
    if (!/^[-*+]\s+\S/.test(replacement) || /[\r\n]/.test(replacement))
        throw new Error('replacement must be a single non-empty MEMORY list entry');
    if (/\[superseded\b/i.test(replacement))
        throw new Error('replacement cannot itself be retired');
    const result = withFileLockSync(`${file}.correction.lock`, () => {
        const original = fs.readFileSync(file, 'utf8');
        const ranges = memoryEntryRanges(original.split('\n'));
        const matches = ranges.filter(({ entry }) => !isRetiredEntry(entry) && memoryClaimId(entry) === opts.claimId);
        if (matches.length === 0) {
            // Idempotent retry after the durable MEMORY write (e.g. Recall failed or the process exited).
            const archived = ranges.find(({ entry }) => {
                const restored = entry.replace(/^(\s*[-*+]\s+)\[superseded \d{4}-\d{2}-\d{2}\] /i, '$1');
                return isRetiredEntry(entry) && memoryClaimId(restored) === opts.claimId;
            })?.entry;
            const existingReplacement = ranges.some(({ entry }) => !isRetiredEntry(entry) && entry === replacement);
            if (opts.confirm && archived && existingReplacement) {
                return { result: {
                        dryRun: false, claimId: opts.claimId, replacement, affectedEntries: 1, archivedEntries: 1,
                        affectedNotes: [], affectedRules: [],
                        impact: { scope: 'direct-wikilinks-and-exact-policy-text', complete: false, unreadable: [] },
                        memoryChanged: false, recall: { checked: false, foundReplacement: false, staleClaimPresent: false },
                    }, archived };
            }
            throw new Error('MEMORY entry changed or no longer exists; run dream again');
        }
        if (matches.length !== 1)
            throw new Error('Claim ID is ambiguous');
        const target = matches[0];
        const duplicate = ranges.find(({ entry }) => !isRetiredEntry(entry) && entry === replacement);
        if (duplicate)
            throw new Error('Replacement already exists in MEMORY; refusing to create a duplicate');
        const archived = target.entry.replace(/^\s*([-*+]\s+)/, `$1[superseded ${new Date().toISOString().slice(0, 10)}] `);
        const affectedNotes = wikiLinkTargets(target.entry).filter((link) => link.includes('/') && !link.startsWith('archive/'));
        const affectedRules = [];
        const unreadable = [];
        for (const name of ['AGENTS.md', 'USER.md', 'WORKFLOW.md']) {
            const policyFile = path.join(cfg.notebook, name);
            try {
                if (fs.readFileSync(policyFile, 'utf8').includes(target.entry))
                    affectedRules.push(name);
            }
            catch (err) {
                if (err.code !== 'ENOENT')
                    unreadable.push(name);
            }
        }
        const lines = original.split('\n');
        const updated = [...lines.slice(0, target.start), replacement, archived, ...lines.slice(target.end)].join('\n');
        if (opts.confirm) {
            // Recheck immediately before replace: edits by tools that do not use this lock must not be silently lost.
            if (fs.readFileSync(file, 'utf8') !== original) {
                throw new Error('MEMORY changed during correction; no changes written. Run dream and preview again.');
            }
            const tmp = `${file}.${process.pid}.correction.tmp`;
            fs.writeFileSync(tmp, updated, 'utf8');
            fs.renameSync(tmp, file);
        }
        return {
            result: {
                dryRun: !opts.confirm, claimId: opts.claimId, replacement,
                affectedEntries: 1, archivedEntries: 1, affectedNotes, affectedRules,
                impact: { scope: 'direct-wikilinks-and-exact-policy-text', complete: false, unreadable },
                memoryChanged: !!opts.confirm,
                recall: { checked: false, foundReplacement: false, staleClaimPresent: false },
            },
            archived,
        };
    });
    if (!opts.confirm)
        return result.result;
    // Keep Recall outside the lock: if search fails, the correction remains durable and verification can be retried.
    const { assembleRecall } = await import('./recall.js');
    const recall = await assembleRecall(cfg, { query: replacement.replace(/^[-*+]\s+/, ''), limit: 30 });
    const displayEntry = (entry) => (entry.split('\n', 1)[0] ?? '').replace(/\s+/g, ' ').trim();
    const stale = result.archived.replace(/^(\s*[-*+]\s+)\[superseded \d{4}-\d{2}-\d{2}\] /i, '$1');
    return {
        ...result.result,
        recall: {
            checked: true,
            foundReplacement: recall.entryPointsInText && recall.entryPoints.some((point) => point.via === 'query' && point.entry === displayEntry(replacement)),
            staleClaimPresent: recall.entryPoints.some((point) => point.entry === displayEntry(stale)),
        },
    };
}
