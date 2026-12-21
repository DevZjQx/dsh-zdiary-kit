/**
 * R9: make `MEMORY.md` a search entry point.
 *
 * Rule: each live MEMORY entry is already a "concept → entry" card; `[[source]]` links inside are entry points.
 *
 * Two directions, both required:
 *   · `via: 'result'` — the note an entry points to **matched this search**: attach the promoted conclusion to results
 *     (3.9.0 semantics);
 *   · `via: 'query'` — **the entry itself matches the query**: the source need not be in results. This is Luhmann's
 *     index direction (keyword → card number → the card need not contain that word). The old implementation was
 *     limited by `byPath` and only became an annotation.
 *
 * Three boundaries:
 *   · String parsing only, no semantic judgment (relevance is the agent's job);
 *   · Zero child processes: `via: 'result'` indexes only the passed result notes; `via: 'query'` reads the source
 *     file's frontmatter once only when the entry matches the query (≤ MAX_ENTRY_POINTS local reads),
 *     **never scans the library or runs zk**;
 *   · Parse failure / missing MEMORY.md always degrades to "omit this section", never fails search or claims complete.
 *
 * Parsing reuses lint / dream / memory rules: `splitMemoryEntries` / `isRetiredEntry` / `WIKI_LINK` /
 * `resolveWikiTarget` — retired lines and active entries pointing at superseded paths are not live entry points.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { isMetaPath } from './meta.js';
import { isRetiredEntry, splitMemoryEntries } from './memory-format.js';
import { normalizeTitle, resolveWikiTarget, supersededWikiPath, wikiIndex, wikiLinkTargets } from './wikilink.js';
/** Max entry points echoed at once: this is a human checklist, not a second result list */
export const MAX_ENTRY_POINTS = 5;
/** CJK runs: whole strings rarely appear verbatim in entries; add bigrams so the same term matches */
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
/**
 * Query → comparison terms. ASCII splits on whitespace (≥2 code points), CJK runs add bigrams.
 * Used only for the mechanical check "is this conclusion on the same topic as your query"; no ranking, no result changes.
 */
export function queryTerms(query) {
    const q = normalizeTitle(String(query ?? ''));
    if (!q)
        return [];
    const terms = new Set();
    for (const word of q.split(/\s+/))
        if ([...word].length >= 2)
            terms.add(word);
    for (const run of q.match(CJK_RUN) ?? []) {
        const chars = [...run];
        if (chars.length < 3)
            continue;
        for (let i = 0; i + 1 < chars.length; i += 1)
            terms.add(chars[i] + chars[i + 1]);
    }
    return [...terms];
}
function matchesQuery(text, terms) {
    if (!terms.length)
        return false;
    const hay = normalizeTitle(text);
    return terms.some((term) => hay.includes(term));
}
/** raw / root meta are not navigable notes: pointing an entry there is useless */
function isNonNotePath(rel) {
    if (isMetaPath(rel))
        return true;
    return rel === 'raw' || rel.startsWith('raw/');
}
/** Targets outside results: read only this note's frontmatter (0 child processes); unreadable means not an entry */
function liveNoteAt(cfg, rel) {
    const root = path.resolve(cfg.notebook);
    const abs = path.resolve(cfg.notebook, rel);
    if (!abs.startsWith(root + path.sep))
        return null;
    try {
        const fields = parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields;
        const title = String(fields.title ?? '').trim() || path.basename(rel, path.extname(rel));
        return { title, absPath: abs };
    }
    catch {
        return null;
    }
}
/**
 * Read MEMORY.md: keep only live entries with `[[links]]` (plain-text entries have no parseable entry point).
 * Missing / unreadable file → empty array (old and pre-0.9 vaults search as usual).
 */
export function liveMemoryEntries(cfg) {
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8');
    }
    catch {
        return [];
    }
    if (!body.trim())
        return [];
    const out = [];
    for (const entry of splitMemoryEntries(body)) {
        if (isRetiredEntry(entry))
            continue;
        const targets = wikiLinkTargets(entry);
        // One confirmed superseded source blocks the entire claim, even if another link is live.
        if (!targets.length || targets.some((target) => supersededWikiPath(cfg, target)))
            continue;
        out.push({ entry: (entry.split('\n', 1)[0] ?? '').replace(/\s+/g, ' ').trim(), targets });
    }
    return out;
}
/**
 * Human-readable text (shared by tool render and `zk-kit search` / `zk-kit recall` so wording never diverges).
 * Adds nothing when there are no entry points (old vault output identical to before).
 *
 * `skipQuery`: when `via: 'query'` entries are already in recall text (`entryPointsInText`), add only the other kind
 * so space is not duplicated.
 */
export function entryPointLines(points, opts = {}) {
    if (!points?.length)
        return '';
    // Write the two sources separately: `query` means "your query has a matching conclusion in MEMORY" and the
    // source may be outside this batch; `result` only annotates this batch's results. Mixing them confuses the agent.
    const query = opts.skipQuery ? [] : points.filter((p) => p.via === 'query');
    const result = points.filter((p) => p.via !== 'query');
    if (!query.length && !result.length)
        return '';
    const where = (p) => p.resolved
        ? p.path
        : `[[${p.title}]] (not in this batch: follow with zk_walk)`;
    const block = (title, list) => title +
        list.map((p) => `· ${p.entry} → ${where(p)}`).join('\n') + '\n';
    return '\n\n' +
        (query.length ? block('MEMORY entry points matching the query (source need not be in this batch):\n', query) : '') +
        (result.length ? block('Promoted-conclusion entry points (MEMORY.md points to this batch):\n', result) : '') +
        (opts.truncated ? '(only first 5 returned: more entry points omitted)' : '');
}
/**
 * Entry points for this search. Two sources (query matches first, then result matches), in MEMORY file order,
 * up to MAX_ENTRY_POINTS:
 *   1. Entry itself matches `query` → target need not be in results (path-style `[[source path]]` reads locally;
 *      title-style still needs to be in results);
 *   2. Entry points to a note matching this search → annotation on results.
 * Each entry takes only its first resolvable target; retired lines / archived targets excluded.
 */
export function entryPointsOf(cfg, notes, opts = {}) {
    const entries = liveMemoryEntries(cfg);
    if (entries.length === 0)
        return { points: [], truncated: false };
    const index = wikiIndex(notes);
    const byPath = new Map(notes.map((note) => [note.path, note]));
    const terms = queryTerms(opts.query);
    const out = [];
    const seen = new Set();
    let matched = 0;
    const add = (point) => {
        matched += 1;
        if (out.length >= MAX_ENTRY_POINTS)
            return;
        out.push(point);
        seen.add(point.entry);
    };
    // 1) Entries matching the query: source may be outside results — this is a real "entry point", not an annotation
    if (terms.length) {
        for (const entry of entries) {
            if (seen.has(entry.entry))
                continue;
            if (!matchesQuery(entry.entry, terms))
                continue;
            for (const target of entry.targets) {
                const hit = resolveWikiTarget(cfg, target, index);
                if (hit.status === 'archived')
                    continue; // Retired conclusions belong to the dead-end probe, not live entries
                if (hit.status === 'live') {
                    if (isNonNotePath(hit.path))
                        continue;
                    const known = byPath.get(hit.path);
                    if (known) {
                        add({ entry: entry.entry, title: known.title || hit.path, path: hit.path, absPath: known.absPath, via: 'query', resolved: true });
                        break;
                    }
                    const disk = liveNoteAt(cfg, hit.path);
                    if (disk) {
                        add({ entry: entry.entry, title: disk.title, path: hit.path, absPath: disk.absPath, via: 'query', resolved: true });
                        break;
                    }
                    continue;
                }
                // Title / id notation not in this batch: give only the entry name, never spawn another zk process for a path.
                // Let `zk_walk <title>` resolve it — Luhmann's index also gives card numbers, not cards.
                if (isNonNotePath(target))
                    continue;
                add({ entry: entry.entry, title: target, path: '', absPath: '', via: 'query', resolved: false });
                break;
            }
        }
    }
    // 2) Entries pointing to current hits: annotation on results (3.9.0 semantics, unchanged)
    for (const entry of entries) {
        if (seen.has(entry.entry))
            continue;
        for (const target of entry.targets) {
            const hit = resolveWikiTarget(cfg, target, index);
            if (hit.status !== 'live')
                continue;
            const note = byPath.get(hit.path);
            if (!note)
                continue;
            add({ entry: entry.entry, title: note.title || note.path, path: note.path, absPath: note.absPath, via: 'result', resolved: true });
            break;
        }
    }
    return { points: out, truncated: matched > out.length };
}
