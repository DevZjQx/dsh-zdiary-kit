/**
 * Dead-end probe: when search hits a live note, also check whether the archive holds a **superseded version of
 * the same conclusion**, and surface the retirement reason.
 *
 * Why needed: `supersede`d old conclusions are excluded from search via `excludedNames`, and were only
 * mentioned once when `zk_new` wrote the same name. So agents could not see "this path was tried and failed"
 * while reading / thinking, and had to walk into the same dead end again — exactly the work division from
 * HackerNoon says to avoid. This is not modesty about incomplete search; it is actively hiding counterexamples.
 *
 * Cost: **zero child processes, zero zk calls**. Reads only files under `archive/` (which only holds old
 * conclusions moved there by supersede), comparing titles by similarity (same rules as `lib/similar.ts`).
 * Scan count has a hard cap; hitting it is reported explicitly.
 *
 * Boundaries: does not judge "is it the same mistake" (that is the agent's job), only mechanical title
 * comparison; does not change default results or `completeness` — it is a hint, not a second result list.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { similarKeyOf, similarScore } from './similar.js';
/** Max entries returned per run: this is a hint, not a result list */
export const MAX_COUNTER_ENTRIES = 3;
/** Max archived notes scanned (sets truncated instead of silently under-scanning) */
export const MAX_ARCHIVE_SCAN = 2_000;
/** Max current hits used as probes (results may be long; the probe takes first N: a hint, not full comparison) */
export const MAX_COUNTER_PROBES = 50;
/**
 * Human-readable text (shared by tool render and `zk-kit search` so wording never diverges).
 * `zeroHit` = no live notes matched this search: make clear "none" does not mean "never existed".
 */
export function describeCounterEntries(counters, opts = {}) {
    const tail = counters.truncated ? '\n(archive exceeded the scan limit: only part was checked; not seeing all != none)' : '';
    if (!counters.entries.length)
        return tail.trim() ? tail : '';
    const head = opts.zeroHit
        ? '⚠️ No live notes matched, but the archive holds old conclusions with the same title (check the retirement reason before proposing again):'
        : '⚠️ The archive holds old conclusions with the same title (check the retirement reason before proposing again):';
    const lines = counters.entries.map((e) => {
        const why = e.reason ? `Retired because: ${e.reason}` : 'No retirement reason recorded';
        const by = e.supersededBy ? ` · superseded by ${e.supersededBy}` : '';
        return `· ${e.title} (${e.path}, similarity ${e.score}) — ${why}${by}\n  Full text: ${e.absPath}`;
    });
    return head + '\n' + lines.join('\n') + tail;
}
/** Recursively list markdown in the archive (without readdirSync recursive, unavailable on older Node) */
function listArchived(root, limit) {
    const files = [];
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop();
        let items = [];
        try {
            items = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const item of items) {
            const abs = path.join(dir, item.name);
            if (item.isDirectory()) {
                stack.push(abs);
                continue;
            }
            if (!item.isFile() || !/\.md$/i.test(item.name))
                continue;
            if (files.length >= limit)
                return { files, truncated: true };
            files.push(abs);
        }
    }
    return { files, truncated: false };
}
function readArchived(cfg, abs) {
    let fields = {};
    try {
        fields = parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields;
    }
    catch {
        return null;
    }
    const rel = path.relative(cfg.notebook, abs).split(path.sep).join('/');
    const title = String(fields.title ?? '').trim() || path.basename(rel, path.extname(rel));
    const key = similarKeyOf(title);
    if (!key)
        return null;
    return {
        title,
        path: rel,
        absPath: abs,
        reason: String(fields['supersede-reason'] ?? '').trim(),
        supersededBy: String(fields['superseded-by'] ?? '').trim(),
        key,
    };
}
/**
 * Superseded versions in the archive matching the same conclusion as this search.
 *
 * Comparison targets:
 *   · Hits present → compare each hit note's title ("was this conclusion retired before?");
 *   · Zero hits with a query → compare the query string as a title ("not in the library" != "never existed").
 * With zero hits only the query is compared: query-as-title matching is noisy, so enable it only in that case.
 */
export function archivedCounterparts(cfg, notes, opts = {}) {
    const empty = { entries: [], scanned: 0, truncated: false };
    const root = path.join(cfg.notebook, cfg.archiveDir);
    if (!fs.existsSync(root))
        return empty;
    // Comparison targets: hit note titles; fall back to query string when zero hits
    const probes = [];
    if (notes.length === 0) {
        const query = String(opts.query ?? '').trim();
        const key = query ? similarKeyOf(query) : null;
        if (key)
            probes.push({ matched: '', key });
    }
    else {
        for (const note of notes.slice(0, MAX_COUNTER_PROBES)) {
            const key = similarKeyOf(note.title || '');
            if (key)
                probes.push({ matched: note.path, key });
        }
    }
    if (!probes.length)
        return empty;
    const { files, truncated } = listArchived(root, MAX_ARCHIVE_SCAN);
    const archived = [];
    for (const abs of files) {
        if (abs === root)
            continue;
        const note = readArchived(cfg, abs);
        if (note)
            archived.push(note);
    }
    const picked = [];
    const seen = new Set();
    for (const probe of probes) {
        for (const note of archived) {
            if (seen.has(note.path))
                continue;
            const score = similarScore(probe.key, note.key);
            if (score === null)
                continue;
            seen.add(note.path);
            picked.push({
                matched: probe.matched,
                title: note.title,
                path: note.path,
                absPath: note.absPath,
                reason: note.reason,
                supersededBy: note.supersededBy,
                score,
            });
        }
    }
    picked.sort((a, b) => b.score - a.score);
    return {
        entries: picked.slice(0, MAX_COUNTER_ENTRIES),
        scanned: files.length,
        truncated,
    };
}
