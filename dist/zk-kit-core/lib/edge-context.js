/**
 * Why a wiki link exists: the line containing the link plus its enclosing `##` / `###` section.
 *
 * Why needed: `zk_walk` used to return only the neighbor's title + `lead`, and `lead` is the neighbor's first
 * paragraph — every outgoing link from the same seed got the **exact same** first sentence, so eight edges
 * looked identical. Luhmann's Sammelverweise are hubs not because a card lists 25 numbers, but because it says
 * "about X, see these places". Without that line, one hop degrades to "8 titles", only a filter away from
 * unguided random sampling of the whole library.
 *
 * Cost: `linkedNotes` uses `zk list --format json`, and `rawContent` **is already in the transferred bytes**;
 * this just uses the part that was thrown away — pure memory / one local read, **no extra zk process**.
 *
 * Rules: only wiki links and Markdown inline links; if none is found, omit the field (no guessing, and
 * "mentions the title" does not count as a link).
 */
import path from 'node:path';
import { fenceMask } from './fence.js';
import { normalizeTitle } from './wikilink.js';
/** Max echoed line length (code points): truncate with ellipsis, never stuff a whole paragraph into tool output */
const MAX_LINE = 160;
const WIKI = /\[\[([^[\]\n]+)\]\]/g;
/** Markdown inline link / image: [text](target "title"), target may use angle brackets */
const MD = /!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\s]+)[^)\n]*\)/g;
const HEADING = /^(#{2,3})\s+(.+?)\s*#*\s*$/;
/** Take `x` from `[[x|alias#section]]`; strip angle brackets from `<a%20b.md>` */
function destOf(rawLink) {
    return String(rawLink ?? '').split('|')[0].split('#')[0].trim().replace(/^<|>$/g, '');
}
/** Whether a link target points to this note: stable id / title / relative path / filename stem */
function pointsAt(dest, target, sourcePath) {
    const raw = destOf(dest).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!raw)
        return false;
    if (target.id && raw === target.id)
        return true;
    // Markdown links may be relative to the current file: resolve from the source file's directory so ../ forms match
    const joined = raw.startsWith('/') ? raw.replace(/^\/+/, '') : path.posix.normalize(path.posix.join(path.posix.dirname(sourcePath), raw));
    const noExt = joined.replace(/\.(md|markdown)$/i, '');
    const wantPath = normalizeTitle(target.path.replace(/\.(md|markdown)$/i, ''));
    const wantTitle = normalizeTitle(target.title);
    const wantStem = normalizeTitle(path.posix.basename(target.path, path.posix.extname(target.path)));
    const got = normalizeTitle(noExt);
    if (got === wantPath || got === wantTitle)
        return true;
    return normalizeTitle(path.posix.basename(noExt)) === wantStem;
}
/** Collapse whitespace + truncate with a visible ellipsis, never silently shortening */
function clip(line) {
    const flat = line.replace(/\s+/g, ' ').trim();
    const chars = [...flat];
    return chars.length > MAX_LINE ? chars.slice(0, MAX_LINE).join('') + '…' : flat;
}
/**
 * Find the line in `markdown` that points at target. `sourcePath` is the notebook-relative path of the note
 * containing `markdown` (used to resolve relative Markdown link targets).
 *
 * Returns null when not found — the link may be plain text or have been rewritten, and neither case should
 * fabricate a line.
 */
export function linkContextOf(markdown, target, sourcePath) {
    const content = String(markdown ?? '');
    if (!content.trim())
        return null;
    const lines = content.split('\n');
    const fenced = fenceMask(lines);
    let section = '';
    for (let i = 0; i < lines.length; i++) {
        // `[[...]]` inside code blocks are examples, not links
        if (fenced[i])
            continue;
        const line = lines[i] ?? '';
        const heading = line.match(HEADING);
        if (heading) {
            section = heading[2].trim();
            continue;
        }
        let hit = false;
        for (const m of line.matchAll(WIKI)) {
            if (pointsAt(m[1] ?? '', target, sourcePath)) {
                hit = true;
                break;
            }
        }
        if (!hit) {
            for (const m of line.matchAll(MD)) {
                if (pointsAt(m[1] ?? '', target, sourcePath)) {
                    hit = true;
                    break;
                }
            }
        }
        if (hit)
            return { section, line: clip(line) };
    }
    return null;
}
