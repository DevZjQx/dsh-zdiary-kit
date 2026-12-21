/**
 * MEMORY retirement candidates for `zk_dream`.
 * Rules are mechanical only and do not judge whether an entry is still useful (that is the agent's job):
 *   · Dated and older than STALE_DAYS → stale;
 *   · Entry's `[[source]]` points to archived / missing → source-superseded / source-missing;
 *   · Explicit `archive/` links are intentional references to old conclusions (same rule as lint), not broken sources;
 *   · Entries without dates or links are not candidates (already reported by lint's undated / unlinked checks);
 *   · When recall signal is enabled, entries recalled within 30 days are protected (RECALL_PROTECT_DAYS).
 */
import fs from 'node:fs';
import path from 'node:path';
import { withoutFences } from './fence.js';
import { daysSinceDate, entryDate, isRetiredEntry, splitMemoryEntries } from './memory-format.js';
import { resolveWikiTarget, WIKI_LINK, wikiIndex } from './wikilink.js';
import { lastRecallOf, RECALL_PROTECT_DAYS } from './recall-signal.js';
/** Days without review before a candidate is eligible for retirement (mechanical age only) */
export const STALE_DAYS = 90;
/** Max retirement candidates returned: material for review, not a cleanup list */
export const MAX_RETIRE = 10;
/**
 * `[[source]]` targets in an entry (fences removed, empty targets dropped, deduplicated).
 * MEMORY entry splitting and link resolution share this one definition — retirement candidates, evidence
 * lookup, and utility reports all use it, so the same MEMORY never yields different source sets.
 */
export function sourceTargetsOf(entry) {
    const out = [];
    for (const match of withoutFences(entry).matchAll(WIKI_LINK)) {
        const target = String(match[1] ?? '').trim();
        if (target && !out.includes(target))
            out.push(target);
    }
    return out;
}
/**
 * Entry first-line summary (up to 100 characters): strip list markers, collapse whitespace.
 * retireCandidates / dream.evidence / zk_memory_report `entries[].entry` share this definition.
 */
export function retireEntrySummary(entry) {
    const summary = (entry.split('\n', 1)[0] ?? '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
    return summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
}
/**
 * Retirement candidates: mechanical rules only, no judgment about usefulness.
 * When the scan is incomplete, candidates come only from verified sources or entry age: an unresolved target
 * is not a "broken source".
 */
export function retireCandidatesOf(cfg, notes, now, signal, completeness = 'complete') {
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8');
    }
    catch {
        return [];
    }
    const index = wikiIndex(notes);
    const out = [];
    const seen = new Set();
    for (const entry of splitMemoryEntries(body)) {
        if (isRetiredEntry(entry))
            continue;
        // 15.2: recently recalled entries are not retirement candidates — gating must see "it is actually used"
        const last = lastRecallOf(signal, entry);
        if (last && (daysSinceDate(last, now) ?? Infinity) <= RECALL_PROTECT_DAYS)
            continue;
        const date = entryDate(entry) ?? '';
        const age = date ? (daysSinceDate(date, now) ?? -1) : -1;
        let reason = null;
        for (const target of sourceTargetsOf(entry)) {
            const hit = resolveWikiTarget(cfg, target, index, completeness);
            // Explicit archive/ links are intentional references (supersede rewrites links this way): same rule as lint, not broken;
            // When the index scan is incomplete, unknown must not count as broken — otherwise candidates would mislead
            if (hit.status === 'live' || hit.status === 'unknown' || hit.explicit)
                continue;
            reason = hit.status === 'archived' ? 'source-superseded' : 'source-missing';
            break;
        }
        if (!reason && age > STALE_DAYS)
            reason = 'stale';
        if (!reason)
            continue;
        const one = retireEntrySummary(entry);
        if (!one || seen.has(one))
            continue;
        seen.add(one);
        out.push({ entry: one, date, age, reason });
    }
    // Oldest first; undated (-1) sort last (do not pretend they are older)
    out.sort((a, b) => b.age - a.age || a.entry.localeCompare(b.entry));
    return out.slice(0, MAX_RETIRE);
}
