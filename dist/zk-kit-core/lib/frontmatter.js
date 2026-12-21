/**
 * Minimal frontmatter editor: recognizes only `key: value` scalar lines.
 *
 * Why hand-rolled instead of a YAML library:
 *   · Only scalars like `status` / `superseded-by` need editing; other lines (`tags: []`, `title: with: colon`)
 *     must remain byte-for-byte unchanged;
 *   · Deserializing and reserializing rearranges comments, quoting style, and field order, turning one
 *     supersede into a whole-file diff.
 * So this only does line-level replace / append and never touches unrecognized syntax.
 */
const DELIM = /^---[ \t]*$/;
const KEY_LINE = /^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/;
/** Parse leading frontmatter; returns empty fields if absent (body is the original text) */
export function parseFrontmatter(content) {
    const text = String(content ?? '');
    const lines = text.split('\n');
    if (!DELIM.test(lines[0] ?? ''))
        return { fields: {}, body: text };
    const end = lines.findIndex((line, i) => i > 0 && DELIM.test(line));
    if (end < 0)
        return { fields: {}, body: text };
    const fields = {};
    for (const line of lines.slice(1, end)) {
        const m = line.match(KEY_LINE);
        if (m)
            fields[m[1]] = stripQuotes(m[2]);
    }
    return { fields, body: lines.slice(end + 1).join('\n') };
}
function stripQuotes(raw) {
    const v = raw.trim();
    // Double quotes go through JSON: escapes like \" and \n decode to the actual characters, not literals with backslashes
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
        try {
            return String(JSON.parse(v));
        }
        catch {
            return v.slice(1, -1);
        }
    }
    if (v.length >= 2 && v.startsWith("'") && v.endsWith("'"))
        return v.slice(1, -1);
    return v;
}
/**
 * Set scalar fields: replace existing lines in place, append missing ones before the closing delimiter;
 * a value of `undefined` means "delete this field". Creates a minimal block if there is no frontmatter.
 */
export function setFrontmatter(content, patch) {
    const text = String(content ?? '');
    const lines = text.split('\n');
    const has = DELIM.test(lines[0] ?? '');
    const end = has ? lines.findIndex((line, i) => i > 0 && DELIM.test(line)) : -1;
    const wellFormed = has && end > 0;
    const head = [];
    const replaced = new Set();
    for (const line of wellFormed ? lines.slice(1, end) : []) {
        const m = line.match(KEY_LINE);
        if (m && m[1] in patch) {
            // Replace in place: field order stays stable, so a supersede diff is just that one line
            replaced.add(m[1]);
            const value = patch[m[1]];
            if (value !== undefined)
                head.push(`${m[1]}: ${value}`);
            continue;
        }
        head.push(line);
    }
    for (const [key, value] of Object.entries(patch)) {
        if (!replaced.has(key) && value !== undefined)
            head.push(`${key}: ${value}`);
    }
    const body = wellFormed ? lines.slice(end + 1).join('\n') : text;
    const block = ['---', ...head, '---'].join('\n');
    return wellFormed ? `${block}\n${body}` : `${block}\n\n${body}`;
}
/**
 * Parse / generate YAML flow lists (only for `tags`): `[]`, `[a, b]`, `["a, b", c]`.
 *
 * Why flow form only: templates use `tags: []`, and tools only need to take a union in that field;
 * block lists (`tags:` followed by `- a`) come in indented and continuation forms, and one wrong guess
 * corrupts the whole frontmatter — unknown shapes return null so callers fall back to body hashtag lines
 * without touching a byte.
 */
export function parseFlowList(raw) {
    const text = String(raw ?? '').trim();
    if (!text.startsWith('[') || !text.endsWith(']'))
        return null;
    const inner = text.slice(1, -1).trim();
    if (!inner)
        return [];
    const parts = [];
    let current = '';
    let quote = '';
    for (const ch of inner) {
        if (quote) {
            current += ch;
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === ',') {
            parts.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    parts.push(current.trim());
    return parts.filter(Boolean).map(stripQuotes);
}
/** Bare words that YAML interprets as booleans / null */
const YAML_RESERVED = /^(?:true|false|null|yes|no|on|off|~)$/i;
/** Format a tag as a flow list item: no quotes when possible (matching hand-written style), double quotes for spaces / punctuation */
function formatListItem(value) {
    const plain = /^[\p{L}\p{N}_][\p{L}\p{N}_.#+-]*$/u.test(value) && !YAML_RESERVED.test(value);
    return plain ? value : JSON.stringify(value);
}
/** `[a, b]`: matches hand-written style when values need no quotes */
export function formatFlowList(values) {
    return `[${values.map(formatListItem).join(', ')}]`;
}
/**
 * Where tags go (single source of truth): if the template has a frontmatter `tags` field, merge into it and
 * remove the body hashtag line appended when creating the note; if the field is absent (flat / custom
 * templates) or has an unknown shape, keep the body line — it is the only place zk can index.
 *
 * `appendedLine` is the line **we** appended when creating the note (`#a #b`), not user-written:
 * remove only that line; leave any existing tag lines in the body untouched.
 */
export function placeTags(content, tags, appendedLine) {
    if (!tags.length)
        return content;
    const parsed = parseFrontmatter(content);
    if (!('tags' in parsed.fields))
        return content;
    const existing = parseFlowList(parsed.fields.tags ?? '');
    if (existing === null)
        return content;
    const merged = [...existing];
    for (const tag of tags)
        if (!merged.includes(tag))
            merged.push(tag);
    let text = content;
    if (appendedLine) {
        const escaped = appendedLine.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Appended with a blank line separator: remove that blank line too so no gap remains before later sections
        text = text.replace(new RegExp(`\\n\\n${escaped}(?=\\n|$)`), '');
    }
    return setFrontmatter(text, { tags: formatFlowList(merged) });
}
