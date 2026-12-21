/**
 * Read-only parser for groups in `.zk/config.toml`.
 *
 * Why parse ourselves instead of adding a TOML dependency:
 *   · We only care about `[group."name"]`'s `paths` / `template` and the comment before it;
 *   · Writes only do "replace plugin-owned group paths lines / rename group header"; regex line edits are safer
 *     than serializing the whole TOML — user comments, order, and custom keys are never rearranged.
 *
 * Rule: **if it cannot be parsed, return null; never guess**. Callers treat null as "missing / needs repair",
 * never modifying files based on a partial parse.
 */
/** Group headers `[group."name"]` / `[group.'name']` / `[group.bare]` (trailing comments allowed) */
const GROUP_HEADER = /^\s*\[group\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(note|extra))?\]\s*(?:#.*)?$/;
function arrayOf(raw) {
    const text = raw.trim();
    if (!text.startsWith('[') || !text.endsWith(']'))
        return null;
    const inner = text.slice(1, -1).trim();
    if (!inner)
        return [];
    const items = [];
    let i = 0;
    while (i < inner.length) {
        while (i < inner.length && /[\s,]/.test(inner[i]))
            i++;
        if (i >= inner.length)
            break;
        const quote = inner[i];
        if (quote !== '"' && quote !== "'")
            return null;
        i++;
        const start = i;
        while (i < inner.length && inner[i] !== quote) {
            // Double-quoted strings only support \" escapes; single quotes are TOML literals with no escapes
            if (quote === '"' && inner[i] === '\\')
                i++;
            i++;
        }
        if (i >= inner.length)
            return null;
        items.push(inner.slice(start, i));
        i++;
        while (i < inner.length && inner[i] !== ',') {
            if (!/\s/.test(inner[i]))
                return null;
            i++;
        }
    }
    return items;
}
/** Value → single-line raw value (strip trailing comment; # inside quotes is not a comment) */
function valueOf(line) {
    let quote = '';
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quote) {
            if (quote === '"' && ch === '\\') {
                i++;
                continue;
            }
            if (ch === quote)
                quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '#')
            return line.slice(0, i).trim();
    }
    return line.trim();
}
/** Parse the whole config.toml and return name → GroupBlock (keeps duplicate flag on repeated names) */
export function parseGroupBlocks(text) {
    const blocks = new Map();
    const comments = [];
    let current = null;
    let section = null;
    for (const line of text.split(/\r?\n/)) {
        const header = GROUP_HEADER.exec(line);
        if (header) {
            const name = header[1] ?? header[2] ?? header[3] ?? '';
            const sub = header[4];
            if (!sub) {
                const existing = blocks.get(name);
                current = existing
                    ? { ...existing, duplicate: true, paths: null, pathsState: 'invalid', template: null }
                    : { name, paths: null, pathsState: 'absent', template: null, comment: comments.length ? comments.join('\n') : null, header: line, duplicate: false };
                blocks.set(name, current);
                section = 'base';
            }
            else {
                // Subtable must follow same-named base; ignore when missing (invalid TOML anyway)
                current = blocks.get(name) ?? null;
                section = current ? sub : null;
            }
            comments.length = 0;
            continue;
        }
        if (/^\s*\[/.test(line)) { // Other section: end current group but keep comment buffer for next block
            current = null;
            section = null;
            comments.length = 0;
            continue;
        }
        const trimmed = line.trim();
        if (trimmed.startsWith('#')) {
            comments.push(trimmed);
            continue;
        }
        if (!trimmed) {
            comments.length = 0;
            continue;
        }
        if (!current || !section) {
            comments.length = 0;
            continue;
        }
        // Duplicate group: invalid TOML; ignore following keys (keep paths/template = null)
        if (current.duplicate) {
            comments.length = 0;
            continue;
        }
        const eq = trimmed.indexOf('=');
        if (eq <= 0) {
            comments.length = 0;
            continue;
        }
        const key = trimmed.slice(0, eq).trim();
        const value = valueOf(trimmed.slice(eq + 1));
        if (section === 'base' && key === 'paths') {
            current.paths = arrayOf(value);
            current.pathsState = current.paths ? 'set' : 'invalid';
        }
        else if (section === 'note' && key === 'template') {
            current.template = unquote(value);
        }
        comments.length = 0;
    }
    return blocks;
}
function unquote(value) {
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
        return value.slice(1, -1);
    }
    return null;
}
/** Whether the group header was written by dsh-zdiary-kit (only these may be changed by `--fix`) */
export function isPluginOwned(block) {
    return !!block.comment && block.comment.includes('dsh-zdiary-kit');
}
/**
 * Paths zk actually uses for grouping. Omitting `paths` is equivalent to `[name]` (verbatim from zk-generated
 * config comments: "Omitting `paths` is equivalent to providing a single path equal to the name of the group"),
 * so a missing key does not mean "no path" but occupies a same-named directory — conflict checks must include it.
 * Parse failure / duplicate group returns null (no trustworthy paths, no guessing).
 */
export function effectivePaths(block) {
    if (block.duplicate)
        return null;
    if (block.pathsState === 'set')
        return block.paths;
    return block.pathsState === 'absent' ? [block.name] : null;
}
/** Normalize path: `./notes/` and `notes` are the same directory */
export function normGroupPath(rel) {
    const clean = rel.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/').replace(/\/+$/, '');
    return clean === '.' ? '' : clean;
}
/**
 * Whether two paths are the same directory (`./notes/` and `notes` are equal).
 *
 * Exact match only: parent/child directories are **valid** — zk 0.15 groups by most specific path,
 * so `notes` and `notes/concepts` coexist, with notes in the subdirectory using the latter (verified on a real install).
 * Only identical paths make group selection an implementation detail (observed: the first definition wins).
 */
export function sameGroupPath(a, b) {
    return normGroupPath(a) === normGroupPath(b);
}
/** Whether two path lists match (order-insensitive; null never matches) */
export function samePaths(actual, expected) {
    if (!actual || actual.length !== expected.length)
        return false;
    const a = actual.map(normGroupPath).sort();
    const b = expected.map(normGroupPath).sort();
    return a.every((p, i) => p === b[i]);
}
