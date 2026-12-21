/**
 * `[[link]]` resolution rules (shared by lint and dream).
 *
 * Why extracted: `zk_lint` asks "do source links in MEMORY still point to live notes", and `zk_dream` asks
 * "has this candidate already been promoted into MEMORY" — both must answer the same question (which note
 * does this `[[target]]` map to now). Duplicating the resolution order would eventually diverge and the same
 * MEMORY would get different answers from the two tools.
 *
 * Fixed order: literal path → with `.md` → same name under `archive/` → ID in index → live note title / filename.
 * Archive titles are **not** reverse-looked-up: archives are excluded from search by default; another index
 * would be a second source of truth.
 * When the index scan is incomplete, "not found" is not "does not exist": return `unknown` and let the caller choose wording.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withoutFences } from './fence.js';
import { parseFrontmatter } from './frontmatter.js';
/** Accepts `[[path]]` / `[[path|alias]]` / `[[path#section]]`, capturing the path and optional fragment. */
export const WIKI_LINK = /\[\[([^\]|#]+)(?:#([^\]|]*))?(?:\|[^\]]*)?\]\]/g;
export function isSessionEvidenceTarget(target) {
    return /^raw\/.*\.jsonl$/i.test(target);
}
export function wikiLinkTargets(text) {
    return withoutFences(text).split('\n')
        .flatMap((line) => Array.from(line.matchAll(WIKI_LINK), (match) => match[1].trim()))
        .filter(Boolean);
}
/** Normalize title: collapse whitespace + lowercase without altering characters (CJK unaffected; "A B" != "AB") */
export function normalizeTitle(title) {
    return String(title ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}
/**
 * Identity key for "same note": use the stable id when present, otherwise fall back to path for old notes / journals.
 * Rename / move / reindex does not change the frontmatter id, so this key does not drift with search addresses.
 */
export function noteKey(note) {
    const id = String(note.id ?? '').trim();
    return id ? `id:${id}` : `path:${note.path}`;
}
export function wikiIndex(notes) {
    const byTitle = new Map();
    const byId = new Map();
    for (const note of notes) {
        for (const key of [normalizeTitle(note.title), normalizeTitle(path.basename(note.path, path.extname(note.path)))]) {
            if (key && !byTitle.has(key))
                byTitle.set(key, note.path);
        }
        const id = String(note.id ?? '').trim();
        if (id && !byId.has(id))
            byId.set(id, note.path);
    }
    return { byTitle, byId };
}
function insideNotebook(cfg, abs) {
    const root = path.resolve(cfg.notebook);
    const p = path.resolve(abs);
    return p === root || p.startsWith(root + path.sep);
}
function isFile(abs) {
    try {
        return fs.statSync(abs, { throwIfNoEntry: false })?.isFile() === true;
    }
    catch {
        return false;
    }
}
function fileStatus(abs) {
    try {
        return parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.status === 'superseded' ? 'archived' : 'live';
    }
    catch {
        return 'unknown';
    }
}
function relOf(cfg, abs) {
    return path.relative(cfg.notebook, abs).split(path.sep).join('/');
}
function targetPath(target) {
    return target.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}
/** Resolve only the literal path (including the old path of an archived note), never an index guess. */
function resolveWikiPath(cfg, rel, observe) {
    if (!rel)
        return undefined;
    const candidates = /\.md$/i.test(rel) ? [rel] : [rel, `${rel}.md`];
    const archive = cfg.archiveDir.replace(/\/+$/, '');
    for (const candidate of candidates) {
        const abs = path.resolve(cfg.notebook, candidate);
        if (!insideNotebook(cfg, abs))
            continue;
        observe?.(abs);
        if (!isFile(abs))
            continue;
        const hit = relOf(cfg, abs);
        // An explicit archive/ path = intentional reference to an old conclusion (supersede rewrites links this way), not drift
        if (hit === archive || hit.startsWith(`${archive}/`)) {
            return { status: 'archived', path: hit, explicit: true };
        }
        return { status: fileStatus(abs), path: hit, explicit: false };
    }
    // Link still uses the pre-archive path while the file moved into archive/ — exactly the drift to catch
    if (!rel.startsWith(`${archive}/`)) {
        for (const candidate of candidates) {
            const abs = path.resolve(cfg.notebook, archive, candidate);
            if (!insideNotebook(cfg, abs))
                continue;
            observe?.(abs);
            if (!isFile(abs))
                continue;
            return { status: 'archived', path: relOf(cfg, abs), explicit: false };
        }
    }
}
/** Only deterministic path matches can block a MEMORY entry. Titles and IDs may be absent or ambiguous. */
export function supersededWikiPath(cfg, target, observe) {
    const rel = targetPath(target);
    if (isSessionEvidenceTarget(rel))
        return undefined;
    if (!rel.includes('/') && !/\.md$/i.test(rel))
        return undefined;
    const hit = resolveWikiPath(cfg, rel, observe);
    return hit?.status === 'archived' ? hit.path : undefined;
}
/** Suggest a replacement only if the stored link currently resolves to a live file. */
export function wikiReplacementPath(cfg, oldPath) {
    let content;
    try {
        content = fs.readFileSync(path.join(cfg.notebook, oldPath), 'utf8');
    }
    catch {
        return undefined;
    }
    const [target] = wikiLinkTargets(parseFrontmatter(content).fields['superseded-by'] ?? '');
    if (!target)
        return undefined;
    const hit = resolveWikiPath(cfg, targetPath(target));
    return hit?.status === 'live' ? hit.path : undefined;
}
/** Resolve a `[[target]]` to a concrete file: live / archived (including manual status) / missing / unknown */
export function resolveWikiTarget(cfg, target, index, completeness = 'complete') {
    const rel = targetPath(String(target ?? ''));
    if (!rel)
        return { status: 'missing', path: '', explicit: false };
    // Dream checks raw Pi references separately, including their event fragments.
    if (isSessionEvidenceTarget(rel))
        return { status: 'unknown', path: '', explicit: false };
    const direct = resolveWikiPath(cfg, rel);
    if (direct)
        return direct;
    const archive = cfg.archiveDir.replace(/\/+$/, '');
    // Stable ID takes precedence over title; an index hit does not prove "live", so still check file status.
    // This makes path / title / id references give the same answer for `status: superseded`.
    const indexed = index?.byId.get(rel) ?? index?.byTitle.get(normalizeTitle(rel));
    if (indexed) {
        const abs = path.resolve(cfg.notebook, indexed);
        if (insideNotebook(cfg, abs)) {
            const hit = relOf(cfg, abs);
            const status = hit === archive || hit.startsWith(`${archive}/`) ? 'archived' : fileStatus(abs);
            return { status, path: indexed, explicit: false };
        }
    }
    return { status: completeness === 'complete' ? 'missing' : 'unknown', path: '', explicit: false };
}
