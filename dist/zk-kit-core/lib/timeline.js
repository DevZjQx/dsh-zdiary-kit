/**
 * Journal timeline validation: report only, never modify files.
 *
 * Why a separate layer: journal `## HH:MM` / `### HH:MM` headings are a human working surface; empty blocks,
 * out-of-order entries, and mixed levels never make zk error and do not affect search — they only make the
 * timeline hard to read in order. Auto-reordering changes body order and makes diffs unreviewable, so this
 * produces an issue list only; humans or the agent decide whether to fix.
 *
 * Two structures judged separately:
 *   · layered (has `## Events`, case-insensitive): time entries must be `### HH:MM` under Events before the next `##`;
 *   · flat (no `## Events`): time entries must be `## HH:MM`, appended in file order.
 * Requiring `## Events` uniformly would turn every flat journal red at once, so the first `## Events` decides structure.
 * Case-insensitive to match `appendDaily`: `sectionRange` finds the section with `/^##\s+Events\s*$/i`;
 * if this were case-sensitive, `## EVENTS` would be treated as flat and every `### HH:MM` would report a placement error.
 */
import { fenceMask } from './fence.js';
/** Valid time heading: 00:00–23:59, optionally followed by a full-width / half-width parenthetical title */
const TIME_TITLE = /^(?:[01]\d|2[0-3]):[0-5]\d(?:\s*[（(].*[）)])?$/;
/** Looks like a time (catches 11:5x / 9:5 / 24:00 / 12:60 / 12:45 headings): format errors are reported too */
const TIME_LIKE = /^\d{1,2}:\d{1,2}/;
/** ATX heading; Setext unsupported (journals do not use it, and it would treat rules as headings) */
const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*$/;
/** Trailing ATX hashes are decorative (`### 12:00 ##` has title `12:00`), same rule as zk's atxHeading */
const CLOSING_HASHES = /[ \t]+#+$/;
/**
 * Mask frontmatter and fenced code line by line: contents become blank lines, line numbers stay unchanged.
 * Otherwise example `## 12:00` inside fences would be treated as real time entries.
 */
function maskLines(body) {
    const lines = String(body ?? '').split('\n');
    const masked = lines.slice();
    // frontmatter only at the very start; if no closing line, do not strip (matches zk's tolerant behavior)
    if ((lines[0] ?? '').trim() === '---') {
        for (let i = 1; i < lines.length; i++) {
            if ((lines[i] ?? '').trim() === '---' || (lines[i] ?? '').trim() === '...') {
                for (let j = 0; j <= i; j++)
                    masked[j] = '';
                break;
            }
        }
    }
    const fenced = fenceMask(masked);
    for (let i = 0; i < masked.length; i++)
        if (fenced[i])
            masked[i] = '';
    return masked;
}
function parseHeadings(lines) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const hit = HEADING.exec(lines[i] ?? '');
        if (!hit)
            continue;
        out.push({
            index: i,
            line: i + 1,
            level: (hit[1] ?? '').length,
            title: (hit[2] ?? '').replace(CLOSING_HASHES, '').trim(),
        });
    }
    return out;
}
function minutesOf(title) {
    const hit = /^(\d{2}):(\d{2})/.exec(title);
    if (!hit)
        return null;
    return Number(hit[1]) * 60 + Number(hit[2]);
}
/** Whether there is a non-blank line between a heading and the next same-or-higher heading */
function isEmptyBlock(lines, headings, at) {
    const current = headings[at];
    if (!current)
        return false;
    const next = headings[at + 1];
    const end = next && next.level <= current.level ? next.index : lines.length;
    for (let i = current.index + 1; i < end; i++) {
        if ((lines[i] ?? '').trim() !== '')
            return false;
    }
    return true;
}
/**
 * Timeline issue list (up to `max`).
 *
 * Rules: only valid time headings participate in ordering / empty-block checks; malformed headings report
 * format only and do not participate in sorting, so "11:5x" is not both a format error and out of order.
 * Adjacent entries in the same minute are not reported as duplicates.
 */
export function timelineIssues(body, structure = 'auto', max = 50) {
    const lines = maskLines(body);
    const headings = parseHeadings(lines);
    const issues = [];
    // Same rule as appendDaily's sectionRange (case-insensitive): otherwise `## EVENTS` would be treated as flat
    const eventsAt = headings.findIndex((h) => h.level === 2 && h.title.toLowerCase() === 'events');
    const events = eventsAt >= 0 ? headings[eventsAt] : null;
    const mode = structure === 'auto'
        ? (events ? 'layered' : 'flat')
        : structure;
    let eventsEnd = lines.length;
    if (mode === 'layered' && events) {
        for (let i = eventsAt + 1; i < headings.length; i++) {
            if ((headings[i]?.level ?? 7) <= 2) {
                eventsEnd = headings[i]?.index ?? lines.length;
                break;
            }
        }
    }
    const entries = [];
    for (let i = 0; i < headings.length; i++) {
        const h = headings[i];
        if (!TIME_LIKE.test(h.title))
            continue;
        const valid = TIME_TITLE.test(h.title);
        if (!valid) {
            issues.push({
                line: h.line,
                kind: 'format',
                title: h.title,
                detail: 'Format: time must be two-digit HH:MM (00:00–23:59); put notes in parentheses',
            });
            continue;
        }
        const inEvents = Boolean(events) && h.index > (events?.index ?? -1) && h.index < eventsEnd;
        let inPlace = true;
        if (mode === 'layered') {
            const levelOk = h.level === 3;
            if (!levelOk || !inEvents) {
                inPlace = false;
                const why = !levelOk && !inEvents
                    ? 'level should be ### and it is not under ## Events'
                    : !levelOk
                        ? `level should be ### (currently ${'#'.repeat(h.level)})`
                        : 'not under ## Events';
                issues.push({
                    line: h.line,
                    kind: 'placement',
                    title: h.title,
                    detail: `Placement: ${why}`,
                });
            }
        }
        else if (h.level !== 2) {
            inPlace = false;
            issues.push({
                line: h.line,
                kind: 'placement',
                title: h.title,
                detail: `Placement: level should be ## (currently ${'#'.repeat(h.level)})`,
            });
        }
        if (inPlace) {
            entries.push({ heading: h, headingIndex: i, inPlace, minutes: minutesOf(h.title) });
        }
    }
    // Empty blocks: only entries with correct placement; no non-blank line before next same-or-higher heading means empty
    for (const entry of entries) {
        if (!isEmptyBlock(lines, headings, entry.headingIndex))
            continue;
        issues.push({
            line: entry.heading.line,
            kind: 'empty',
            title: entry.heading.title,
            detail: 'Empty block: no body under time heading',
        });
    }
    // Out of order: only report t < prev (same minute allowed), compared in document order
    let prev = null;
    for (const entry of entries) {
        if (entry.minutes === null)
            continue;
        if (prev && prev.minutes !== null && entry.minutes < prev.minutes) {
            issues.push({
                line: entry.heading.line,
                kind: 'order',
                title: entry.heading.title,
                detail: `Out of order: ${entry.heading.title} comes after ${prev.heading.title}`,
            });
        }
        prev = entry;
    }
    issues.sort((a, b) => a.line - b.line);
    return issues.slice(0, max);
}
/** Counts for the four kinds; shared by the page and lint summary */
export function timelineCounts(issues) {
    const counts = { empty: 0, order: 0, format: 0, placement: 0 };
    for (const issue of issues)
        counts[issue.kind] += 1;
    return counts;
}
const KIND_LABEL = {
    empty: 'empty',
    order: 'out of order',
    format: 'format',
    placement: 'placement',
};
/** `Timeline: 12 issues (empty 5 · out of order 2 · format 1 · placement 4)`; empty string when no issues */
export function timelineSummary(issues, subject = 'Timeline') {
    if (issues.length === 0)
        return '';
    const counts = timelineCounts(issues);
    const parts = Object.keys(KIND_LABEL)
        .filter((kind) => counts[kind] > 0)
        .map((kind) => `${KIND_LABEL[kind]} ${counts[kind]}`);
    return `${subject}: ${issues.length} issue${issues.length === 1 ? '' : 's'} (${parts.join(' · ')})`;
}
