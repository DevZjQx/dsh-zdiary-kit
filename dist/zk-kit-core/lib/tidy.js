/**
 * `zk-kit tidy`: remove tag-only paragraphs in old notes that duplicate frontmatter `tags`.
 *
 * Why needed: since v3.x the write path only writes frontmatter (`placeTags`), so new notes no longer create
 * a second copy; but **existing notes** had no repair path — cleaning one notebook does not fix others.
 * Lint makes the debt visible; this pays it off, both sharing the same criterion in `body-tags.ts`.
 *
 * Three boundaries, all to "never change conclusions, never lose tags":
 *   · Delete only paragraphs containing **nothing but hashtags**; `#tag` inside sentences is not a target;
 *   · Delete only tags already covered by frontmatter (subset rule) — tags in body but not frontmatter are drift;
 *     deleting loses tags and unioning revives old ones, so leave it to humans;
 *   · Never touch notes without a `tags` field (flat / custom templates): body tags are zk's only index source.
 * Dry run by default, `--fix` writes; skips raw / archive / journal and root meta files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { markIndexDirty, scanNotes } from './zk.js';
import { isMetaPath } from './meta.js';
import { parseFrontmatter } from './frontmatter.js';
import { stripTagParagraphs, tagCleanup } from './body-tags.js';
import { isUnderDir } from './zk.js';
/** Same read cap as lint: the command should not pull a huge file into memory */
const TIDY_MAX_BYTES = 1024 * 1024;
/**
 * Scan the library and clean tag paragraphs by the criterion. Idempotent: cleaned notes never reappear.
 *
 * Scans live notes in the zk index (`scanNotes` already excludes raw / archive / meta), then skips journals by
 * dailyDir: journal templates have no `tags` field, and body hashtags are free-form there, not debt to clean.
 */
export async function tidyTags(cfg, opts = {}, signal) {
    const dryRun = opts.dryRun !== false;
    const scan = await scanNotes(cfg, {}, signal);
    const notes = scan.notes;
    const items = [];
    const drift = [];
    let scanned = 0;
    let skipped = 0;
    let paragraphs = 0;
    let changed = 0;
    for (const note of notes) {
        if (isMetaPath(note.path) || isUnderDir(note.path, cfg.dailyDir))
            continue;
        const abs = note.absPath ? path.resolve(note.absPath) : path.resolve(cfg.notebook, note.path);
        let content = '';
        try {
            if (fs.statSync(abs).size > TIDY_MAX_BYTES) {
                skipped += 1;
                continue;
            }
            content = fs.readFileSync(abs, 'utf8');
        }
        catch {
            skipped += 1;
            continue;
        }
        scanned += 1;
        const cleanup = tagCleanup(content);
        if (!cleanup)
            continue;
        if (!cleanup.removable) {
            // Report drift only: deleting loses tags, unioning revives old words — both need a human decision
            drift.push({ path: note.path, title: note.title, tags: cleanup.drift });
            continue;
        }
        items.push({
            path: note.path,
            title: note.title,
            paragraphs: cleanup.paragraphs.length,
            tags: cleanup.tags,
        });
        paragraphs += cleanup.paragraphs.length;
        if (dryRun)
            continue;
        const next = stripTagParagraphs(content, cleanup.paragraphs);
        // Safety check: tags must still be in frontmatter after removal; skip the note if shape changed, never corrupt it
        if (next === content || !('tags' in parseFrontmatter(next).fields))
            continue;
        try {
            fs.writeFileSync(abs, next, 'utf8');
            markIndexDirty(cfg);
            changed += 1;
        }
        catch {
            // One write failure should not make the whole cleanup look failed: it was listed and will be retried next run
            skipped += 1;
        }
    }
    return {
        dryRun,
        scanned,
        truncated: scan.completeness !== 'complete',
        skipped,
        notes: items.length,
        paragraphs,
        changed,
        items,
        drift,
    };
}
