/**
 * Template section detection and merging: empty-slot detection (`emptyTemplateSlots`) and
 * "body wrote its own section with the same title" (`mergeTemplateSlots`).
 *
 * Root cause is where `{{content}}` sits in the template: `ENTRY_TEMPLATE` is `## Summary` → `## Content` → `{{content}}`,
 * `SOURCE_TEMPLATE` is `## Summary` → `## Key claims` → `## Quotes` → `{{content}}`.
 * When the body starts with `## Summary` / `## One sentence`, earlier slots stay empty or the same section
 * appears twice — this is formatting noise, not missing content.
 *
 * Why only these three slots:
 *   · `## Summary` is optional anyway (`zk_new` fills it only when summary is given); empty is fine;
 *   · `## Links` is empty for most notes without outgoing links; that is normal;
 *   · Other headings (`## One sentence` / `## Question: ...`) are the body's own structure; the author decides.
 *
 * "Slot is empty" alone is not enough: empty `## Content` + no body at all (a new empty note) is not misplacement.
 * So require another level-2 section with content, proving content exists but was not placed in the slot.
 *
 * Only ATX headings count; trailing hashes are decorative. frontmatter and HTML block comments do not count as content;
 * fenced code blocks count as content, but `##` inside them are not headings.
 */
import { fenceMarker } from './fence.js';
/** Level-2 template sections holding content / claims / quotes (English template titles, compared lowercase) */
export const TEMPLATE_CONTENT_SLOTS = ['content', 'key claims', 'quotes'];
/** Level-2 sections where empty is not misplacement: Summary is optional, Links is usually empty */
const NEUTRAL_SECTIONS = ['summary', '\u6458\u8981', 'links', '\u94fe\u63a5'];
/** Level-2 sections that body and template may each write: merge recognizes "same section" by these keys */
const MERGE_KEYS = [...TEMPLATE_CONTENT_SLOTS, 'summary', '\u6458\u8981', 'links', '\u94fe\u63a5'];
/** Link sections: deduplicated by line when merging so the same wiki link does not appear twice */
const LINK_KEYS = ['links', '\u94fe\u63a5'];
function normalizeHeading(title) {
    return title.trim().replace(/\s+/g, ' ').toLowerCase();
}
/** Keep body and heading-recognizable lines separately; both preserve original line numbers. */
function sectionLines(input) {
    const body = input.slice();
    if ((body[0] ?? '').trim() === '---') {
        for (let i = 1; i < body.length; i++) {
            const text = body[i].trim();
            if (text === '---' || text === '...') {
                body.fill('', 0, i + 1);
                break;
            }
        }
    }
    const headingLines = body.slice();
    let fence = null;
    let inComment = false;
    for (let i = 0; i < body.length; i++) {
        const line = body[i];
        // Fences inside comments and comments inside fences are plain text; neither opens the other kind of block.
        if (inComment || (!fence && /^ {0,3}<!--/.test(line))) {
            headingLines[i] = '';
            let rest = inComment ? line : line.trimStart().slice(4);
            while (true) {
                const end = rest.indexOf('-->');
                inComment = end === -1;
                rest = inComment ? '' : rest.slice(end + 3).trimStart();
                if (!rest.startsWith('<!--'))
                    break;
                rest = rest.slice(4);
            }
            body[i] = rest;
            continue;
        }
        const marker = fenceMarker(line);
        if (fence || marker)
            headingLines[i] = '';
        if (!fence)
            fence = marker;
        else if (marker && marker.char === fence.char && marker.len >= fence.len && !marker.info)
            fence = null;
    }
    return { body, headingLines };
}
function headingsOf(masked) {
    const heads = [];
    for (let i = 0; i < masked.length; i++) {
        const m = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(masked[i] ?? '');
        if (!m)
            continue;
        const title = (m[2] ?? '').replace(/[ \t]+#+$/, '').trim();
        if (!title)
            continue;
        heads.push({ line: i + 1, level: (m[1] ?? '').length, title });
    }
    return heads;
}
/** Level-2 section headings of a note (in order; fenced code and comments excluded). Shows "what this note actually contains". */
export function sectionHeadings(content) {
    const { headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    return headingsOf(headingLines).filter((h) => h.level === 2).map((h) => h.title);
}
const isBlank = (line) => line.trim() === '';
function trimBlank(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && isBlank(lines[start]))
        start++;
    while (end > start && isBlank(lines[end - 1]))
        end--;
    return lines.slice(start, end);
}
/** Leave exactly one trailing newline (merging can leave extra blank lines at the end) */
function endDoc(text) {
    return text.replace(/\n+$/, '\n');
}
/**
 * Find empty content slots; returns [] if none (or if content was not written elsewhere).
 * Pure function over text: `zk_new` post-create cleanup and `zk_lint` share this judgment.
 */
export function emptyTemplateSlots(content) {
    const { body, headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    const heads = headingsOf(headingLines);
    const slots = new Set(TEMPLATE_CONTENT_SLOTS);
    const neutral = new Set(NEUTRAL_SECTIONS);
    /** End line of this section before the next same-or-higher heading (1-based, inclusive) */
    const sectionEnd = (k) => {
        for (let i = k + 1; i < heads.length; i++) {
            if (heads[i].level <= heads[k].level)
                return heads[i].line - 1;
        }
        return body.length;
    };
    const isEmptySection = (k) => {
        const end = sectionEnd(k);
        for (let ln = heads[k].line + 1; ln <= end; ln++) {
            if (body[ln - 1].trim() !== '')
                return false;
        }
        return true;
    };
    const adHoc = heads.some((h, k) => h.level === 2
        && !slots.has(normalizeHeading(h.title))
        && !neutral.has(normalizeHeading(h.title))
        && !isEmptySection(k));
    if (!adHoc)
        return [];
    return heads
        .filter((h, k) => h.level === 2 && slots.has(normalizeHeading(h.title)) && isEmptySection(k))
        .map((h) => ({ heading: h.title, line: h.line }));
}
/** Body range of a section (0-based, half-open): after its heading line up to the next same-or-higher heading */
function sectionRange(heads, index, lineCount) {
    const start = heads[index].line;
    for (let i = index + 1; i < heads.length; i++) {
        if (heads[i].level <= heads[index].level)
            return [start, heads[i].line - 1];
    }
    return [start, lineCount];
}
/** Delete a range of lines and collapse the blank-line seam at both ends into one */
function removeLines(lines, start, end) {
    lines.splice(start, end - start);
    if (start > 0 && start < lines.length && isBlank(lines[start - 1]) && isBlank(lines[start])) {
        lines.splice(start, 1);
    }
}
/**
 * Template content slots that stay empty after moving content, while the body has content in **another level-2 section**.
 * Difference from `emptyTemplateSlots`: that one only reports when there is an ad-hoc section (lint rule);
 * here any content elsewhere makes it an empty shell — e.g. only `## Key claims` given, so `## Quotes` should be deleted.
 */
function emptyContentShells(content) {
    const { body, headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    const heads = headingsOf(headingLines);
    const sectionEnd = (k) => {
        for (let i = k + 1; i < heads.length; i++) {
            if (heads[i].level <= heads[k].level)
                return heads[i].line - 1;
        }
        return body.length;
    };
    const isEmpty = (k) => {
        const end = sectionEnd(k);
        for (let ln = heads[k].line + 1; ln <= end; ln++) {
            if (body[ln - 1].trim() !== '')
                return false;
        }
        return true;
    };
    const slots = heads
        .map((h, k) => ({ h, k }))
        .filter(({ h }) => h.level === 2 && TEMPLATE_CONTENT_SLOTS.includes(normalizeHeading(h.title)));
    return slots
        .filter(({ k }) => isEmpty(k) && heads.some((h, j) => j !== k && h.level === 2 && !isEmpty(j)))
        .map(({ h }) => ({ heading: h.title, line: h.line }));
}
/**
 * Merge the body's own copy of template sections into template slots: when `## Summary` / `## Content` /
 * `## Key claims` / `## Quotes` / `## Links` appear more than once, move later content into the first
 * occurrence and delete duplicate headings; `## Links` is deduplicated by line.
 *
 * Content slots still empty after moving (Content / Key claims / Quotes) are deleted entirely when the body has
 * content elsewhere — keeping them is template formatting noise and `emptyTemplateSlots` keeps reporting them.
 * Reuses the same `emptyTemplateSlots` logic.
 *
 * Idempotent: running on already merged text makes no change. `##` inside fences / comments are not headings.
 */
export function mergeTemplateSlots(content) {
    const merged = [];
    let lines = String(content ?? '').split(/\r?\n/);
    // Each iteration moves the second section with same key into the template slot (document order); re-read heading positions after moving.
    for (let guard = 0; guard < 64; guard++) {
        const heads = headingsOf(sectionLines(lines).headingLines);
        const occurrences = new Map();
        heads.forEach((h, i) => {
            if (h.level !== 2)
                return;
            const key = normalizeHeading(h.title);
            if (!MERGE_KEYS.includes(key))
                return;
            const list = occurrences.get(key) ?? [];
            list.push(i);
            occurrences.set(key, list);
        });
        let first = -1;
        let later = -1;
        for (const list of occurrences.values()) {
            if (list.length < 2)
                continue;
            first = list[0];
            later = list[1];
            break;
        }
        if (first < 0 || later < 0)
            break;
        const target = heads[first];
        const duplicate = heads[later];
        const [targetStart, targetEnd] = sectionRange(heads, first, lines.length);
        const [dupStart, dupEnd] = sectionRange(heads, later, lines.length);
        const incoming = trimBlank(lines.slice(dupStart, dupEnd));
        // Delete the later duplicate section first (it is after the template slot and does not affect earlier line numbers), then move content in.
        removeLines(lines, duplicate.line - 1, dupEnd);
        const existing = trimBlank(lines.slice(targetStart, targetEnd));
        const link = LINK_KEYS.includes(normalizeHeading(target.title));
        let combined;
        if (link) {
            const seen = new Set();
            combined = [];
            for (const line of [...existing, ...incoming]) {
                const text = line.trim();
                if (!text || seen.has(text))
                    continue;
                seen.add(text);
                combined.push(line);
            }
        }
        else {
            combined = existing.length && incoming.length
                ? [...existing, '', ...incoming]
                : [...existing, ...incoming];
        }
        // Leave one blank line under the heading and one at the end of the section (next heading follows at its original place)
        lines.splice(targetStart, targetEnd - targetStart, ...(combined.length ? ['', ...combined, ''] : ['']));
        merged.push(duplicate.title);
    }
    // Template content slots still empty after moving: delete the whole section when body has content elsewhere (Summary / Links untouched).
    const dropped = [];
    for (let guard = 0; guard < 8; guard++) {
        const text = lines.join('\n');
        // Only drop shells when "merged" or "lint would report it": in source notes with no body sections,
        // plain text sits under the last slot (Quotes) — deleting the shell there removes the only structure, so leave it.
        if (!merged.length && !emptyTemplateSlots(text).length)
            break;
        const slot = emptyContentShells(text)[0];
        if (!slot)
            break;
        const heads = headingsOf(sectionLines(lines).headingLines);
        const index = heads.findIndex((h) => h.line === slot.line);
        if (index < 0)
            break;
        const [, end] = sectionRange(heads, index, lines.length);
        removeLines(lines, slot.line - 1, end);
        dropped.push(slot.heading);
    }
    return { text: endDoc(lines.join('\n')), merged, dropped };
}
