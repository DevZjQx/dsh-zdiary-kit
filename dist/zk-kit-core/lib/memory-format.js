/**
 * Memory entry format rules (single source of truth): memory / dream / lint all use them,
 * so "what counts as retired" and "which day counts as a date" are never defined three times and half-updated.
 *
 * Mechanical parsing only, no semantic judgment:
 *   · Entry = top-level list item + its indented continuation lines (matching MEMORY.md conventions);
 *   · Retired = first line `- [superseded ...]` (case-insensitive);
 *   · Date = `YYYY-MM-DD` on the first line, and it must be a real calendar date (`2026-99-99` is invalid);
 *   · A fenced code block belongs wholly to its entry as continuation: `- ` / `[[...]]` inside are examples,
 *     not entries or sources.
 */
import { fenceMask, withoutFences } from './fence.js';
/** Top-level list item; indented sub-items count as continuation, not new entries */
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+/;
/** Retired entry: `- [superseded 2026-01-01] old conclusion → [[new conclusion]]`. Must be case-insensitive, same as lint */
const RETIRED = /^\s*(?:[-*+]|\d+[.)])\s+\[superseded\b/i;
/** Line-level rule (for memory page badges); shares RETIRED */
export const RETIRED_ENTRY_RE = RETIRED;
/** Only mechanically parseable dates: `YYYY-MM-DD` and actually validated (not just regex match) */
const DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
function validDate(y, m, d) {
    const year = Number(y);
    const month = Number(m);
    const day = Number(d);
    const at = new Date(year, month - 1, day);
    return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day;
}
function firstLine(entry) {
    return entry.split('\n', 1)[0] ?? '';
}
/** Top-level list entries with their zero-based line ranges (end exclusive). Prose is not an entry. */
export function memoryEntryRanges(lines) {
    const out = [];
    const fenced = fenceMask(lines);
    let start = -1;
    for (let i = 0; i <= lines.length; i++) {
        const line = lines[i] ?? '';
        if (fenced[i] || (start >= 0 && /^\s+\S/.test(line)))
            continue;
        if (start >= 0)
            out.push({ entry: lines.slice(start, i).join('\n'), start, end: i });
        start = LIST_ITEM.test(line) ? i : -1;
    }
    return out;
}
export function splitMemoryEntries(body) {
    return memoryEntryRanges(String(body ?? '').split('\n')).map(({ entry }) => entry);
}
/** Omit whole entries, including indented continuations and attached fences, without touching the file. */
export function omitMemoryEntries(body, omit) {
    const lines = String(body ?? '').split('\n');
    const ranges = memoryEntryRanges(lines).filter(({ entry }) => omit(entry));
    // Keep blank separators: removing one could turn detached prose into a continuation.
    for (const { start, end } of ranges.toReversed())
        lines.splice(start, end - start);
    return { body: lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^(?:[^\S\n]*\n)+/, '').trimEnd(), count: ranges.length };
}
/** true = entry first line is `[superseded ...]` (case-insensitive) */
export function isRetiredEntry(entry) {
    return RETIRED.test(firstLine(entry));
}
/** Date on the entry's first line; null when missing or invalid (`2026-99-99` is not guessed as December) */
export function entryDate(entry) {
    const m = DATE.exec(firstLine(entry));
    if (!m)
        return null;
    return validDate(m[1], m[2], m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
/**
 * Wiki-link sources in an entry; only checks presence, existence is lint's job.
 * Target must be non-blank: `[[   ]]` is not a source (lint's `WIKI_LINK` also treats blank targets as no link);
 * `[[target|alias]]` / `[[target#section]]` count.
 */
const LINK = /\[\[[^\]\n]*\S[^\]\n]*\]\]/;
/**
 * Count format debt: mechanical counting only, never guess dates or invent sources — humans and the agent write those.
 * Injection and the memory page only surface gaps; otherwise "evict by date" would do nothing on old undated libraries.
 * Retired entries do not count: they are retired by convention and should not keep being flagged for format.
 */
export function memoryFormatDebt(body) {
    const entries = splitMemoryEntries(body).filter((entry) => !isRetiredEntry(entry));
    let undated = 0;
    let unlinked = 0;
    for (const entry of entries) {
        if (!entryDate(entry))
            undated += 1;
        if (!LINK.test(withoutFences(entry)))
            unlinked += 1;
    }
    return { total: entries.length, undated, unlinked };
}
export function memoryOrderDebt(body) {
    const entries = splitMemoryEntries(body).filter((entry) => !isRetiredEntry(entry));
    const dated = entries
        .map((entry, index) => ({ at: index + 1, date: entryDate(entry) }))
        .filter((row) => row.date !== null);
    if (dated.length === 0)
        return { outOfOrder: 0, newestAt: 0, oldestTies: 0, oldestDate: '' };
    let maxSeen = '';
    let outOfOrder = 0;
    let newestDate = '';
    let newestAt = 0;
    for (const row of dated) {
        // Newer than every entry above: per "new entries at top" it should be first
        if (maxSeen && row.date > maxSeen)
            outOfOrder += 1;
        if (row.date > maxSeen)
            maxSeen = row.date;
        if (row.date > newestDate) {
            newestDate = row.date;
            newestAt = row.at;
        }
    }
    const oldestDate = dated.reduce((min, row) => (row.date < min ? row.date : min), dated[0].date);
    const oldestTies = dated.filter((row) => row.date === oldestDate).length;
    return { outOfOrder, newestAt, oldestTies, oldestDate };
}
/**
 * Remove retired entries (whole entries, no partial lines) and return the body plus removed count.
 * Files on disk are untouched — omission only happens on the injection path; memory page / git still see them.
 */
export function stripRetiredEntries(body) {
    return omitMemoryEntries(body, isRetiredEntry);
}
/**
 * Local calendar days since a date (not ms diff / 86400000 rounded — DST would give 6.958 days).
 * Returns null for invalid dates; future dates return negative numbers (callers decide how to report).
 */
export function daysSinceDate(date, now = new Date()) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? '').trim());
    if (!m || !validDate(m[1], m[2], m[3]))
        return null;
    const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((today.getTime() - at.getTime()) / 86_400_000);
}
