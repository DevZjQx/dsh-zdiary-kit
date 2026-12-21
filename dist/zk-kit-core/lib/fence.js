/**
 * Single source of truth for Markdown fenced code blocks: rendering, timeline, memory splitting,
 * wiki-link context, and link rewriting all use it.
 *
 * Previously each module had its own `^\s*``` `, disagreeing on `~~~`, backtick count, and whether the
 * closing fence had to use the same character — so the same note could parse as links in the read-only view
 * and be treated as discardable entries in memory. Rules (CommonMark + original zk.ts implementation):
 *   · A fence marker line starts with 0–3 spaces + at least 3 of the same ` or ~ character; extra indentation does not count;
 *   · The closing line must use the same character, be at least as long as the opening fence, and have no info (language tag);
 *   · Fence marker lines and every line inside the block count as "inside a fence" — all callers skip them by this rule.
 */
/** Return the fence marker if the line is one, otherwise null */
export function fenceMarker(line) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(String(line ?? ''));
    if (!m)
        return null;
    const run = m[1] ?? '';
    return { char: run[0] === '~' ? '~' : '`', len: run.length, info: (m[2] ?? '').trim() };
}
/**
 * Whether each line belongs to a fenced code block (including the opening / closing marker lines).
 * Closing lines need the same character, length ≥ opening fence, and no info: ```js inside a block is just code, not a close.
 */
export function fenceMask(lines) {
    const mask = [];
    let open = null;
    for (const line of lines) {
        const m = fenceMarker(line);
        if (open) {
            mask.push(true);
            if (m && m.char === open.char && m.len >= open.len && !m.info)
                open = null;
        }
        else {
            mask.push(Boolean(m));
            if (m)
                open = m;
        }
    }
    return mask;
}
/** Drop fenced lines and rejoin the rest unchanged (for regexes that should only scan real prose) */
export function withoutFences(text) {
    const lines = String(text ?? '').split('\n');
    const mask = fenceMask(lines);
    return lines.filter((_, i) => !mask[i]).join('\n');
}
