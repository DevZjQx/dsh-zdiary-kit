/**
 * "Tag-only paragraphs" in the body: the whole paragraph is just `#a #b`, with no prose at all.
 *
 * This is a second source of truth for frontmatter `tags` — since templates include `tags: []`,
 * `zk-new` only writes frontmatter (see `placeTags` in `frontmatter.ts`), but older versions / manually
 * written notes still keep the body line. When both exist zk takes the union: editing frontmatter alone
 * doesn't invalidate old tags, deleted tags still match `--tag`, and the prose no longer matches what people read.
 * So lint reports them and `zk-kit tidy` can remove them.
 *
 * This is the only definition: lint (report only) and tidy (dry run by default, --fix writes) must use the
 * same criterion, or "lint says 3 notes" and "command cleaned 5 notes" will disagree.
 */
import { fenceMask } from './fence.js';
import { formatFlowList, parseFlowList, parseFrontmatter, setFrontmatter } from './frontmatter.js';
/**
 * A whole line containing only hashtags: `#a`, `#a #b`, `#tag`.
 * Must match the entire line — `#tag` inside prose is not a tag paragraph and is not removable.
 * Character set matches zk's hashtag parsing (`\p{L}\p{N}_-`), so lint and zk agree.
 */
const TAG_LINE = /^[ \t]*#[\p{L}\p{N}_-]+(?:[ \t]+#[\p{L}\p{N}_-]+)*[ \t]*\r?$/u;
const TAG_TOKEN = /#([\p{L}\p{N}_-]+)/gu;
/**
 * Find tag-only paragraphs in the body.
 *
 * Skips three places: frontmatter, fenced code blocks, and the first content line of the body
 * (a no-space `#Heading` looks like a hashtag to zk but is structurally an H1 — deleting it deletes the title,
 * so leave it alone).
 * Consecutive tag lines count as one paragraph; tag lines separated by blank lines count as two
 * (both are deleted, and the blank line is collapsed too).
 */
export function findTagParagraphs(content) {
    const text = String(content ?? '');
    const lines = text.split('\n');
    const body = parseFrontmatter(text).body;
    const bodyStart = lines.length - body.split('\n').length;
    const bodyLines = lines.slice(bodyStart);
    const mask = fenceMask(bodyLines);
    const out = [];
    let firstContent = true;
    let current = null;
    const flush = () => {
        if (current)
            out.push(current);
        current = null;
    };
    for (let i = 0; i < bodyLines.length; i++) {
        const line = bodyLines[i];
        if (line.trim() === '') {
            flush();
            continue;
        }
        if (mask[i] || !TAG_LINE.test(line)) {
            flush();
            firstContent = false;
            continue;
        }
        // Do not touch the first content line: `#Heading` (no space) matches TAG_LINE but is structurally a heading
        if (firstContent) {
            firstContent = false;
            continue;
        }
        const tags = [...line.matchAll(TAG_TOKEN)].map((m) => m[1]);
        if (!tags.length) {
            flush();
            continue;
        }
        const start = bodyStart + i;
        if (current && current.end === start - 1) {
            current.end = start;
            current.tags.push(...tags);
        }
        else {
            flush();
            current = { start, end: start, tags };
        }
    }
    flush();
    return out;
}
/**
 * Whether a note's body tags can be cleaned: only decided when frontmatter has a parseable `tags` field.
 *
 * `null` has three cases, all meaning "do not touch": no `tags` field (flat / custom templates, where body
 * tags are zk's only index source), `tags` is not a flow list (guessing a block list wrong corrupts frontmatter),
 * or there are no tag-only paragraphs in the body.
 */
export function tagCleanup(content) {
    const fields = parseFrontmatter(content).fields;
    if (!('tags' in fields))
        return null;
    const frontmatterTags = parseFlowList(fields.tags ?? '');
    if (frontmatterTags === null)
        return null;
    const paragraphs = findTagParagraphs(content);
    if (!paragraphs.length)
        return null;
    const tags = [...new Set(paragraphs.flatMap((p) => p.tags))];
    const known = new Set(frontmatterTags);
    const drift = tags.filter((tag) => !known.has(tag));
    return { paragraphs, tags, frontmatterTags, drift, removable: drift.length === 0 };
}
/** Merge tags into frontmatter's `tags` field (keep existing order, append new tags); return unchanged if shape is unknown */
export function mergeTagsIntoFrontmatter(content, tags) {
    const fields = parseFrontmatter(content).fields;
    const existing = parseFlowList(fields.tags ?? '');
    if (existing === null)
        return content;
    const merged = [...existing];
    for (const tag of tags)
        if (!merged.includes(tag))
            merged.push(tag);
    return setFrontmatter(content, { tags: formatFlowList(merged) });
}
/**
 * Delete the given tag paragraphs and collapse a blank line immediately after each (otherwise a double blank
 * line remains between prose and `## Links`). Touches only these lines: everything else is rejoined unchanged,
 * so frontmatter and fenced code blocks are never rearranged.
 */
export function stripTagParagraphs(content, paragraphs) {
    if (!paragraphs.length)
        return content;
    const lines = String(content ?? '').split('\n');
    const gone = new Uint8Array(lines.length);
    for (const p of paragraphs) {
        for (let i = p.start; i <= p.end; i++)
            if (i >= 0 && i < lines.length)
                gone[i] = 1;
    }
    const keep = [];
    let justRemoved = false;
    for (let i = 0; i < lines.length; i++) {
        if (gone[i]) {
            justRemoved = true;
            continue;
        }
        // Blank line after a removed paragraph: collapse it too, keeping the original separator (the one before)
        if (justRemoved && lines[i].trim() === '')
            continue;
        justRemoved = false;
        keep.push(lines[i]);
    }
    return keep.join('\n');
}
