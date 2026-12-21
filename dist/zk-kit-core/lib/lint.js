/**
 * Lint: report only, never modify notes.
 *
 * One `zk list` gets everything, then zk's native filters (orphans / broken links / untagged / missing backlinks)
 * each run once; "stale" and "duplicate" are computed in JS; one-way links use `zk graph` edges on small libraries
 * and per-note reverse queries on large ones (see `oneWayByQueries`).
 * On 200 notes, 5 processes suffice — the large-library path is also billed by "problem count", not "note count".
 *
 * Why "stale" is computed here: zk's `stale` is not a built-in filter; `zk list stale` only exists if you define
 * it in your own `[filter]` (only positional syntax was documented, never called built-in). So the plugin sets the threshold.
 *
 * Orphans and untagged **exclude journals**: journals are written daily, naturally have no inbound links and no tags;
 * reporting them all would drown out real problems (broken links, one-way links). Broken links still include journals —
 * errors there are real problems.
 *
 * Why "one-way links" is computed here: zk's `--missing-backlink` means "has at least one one-way link" (S links X, X
 * does not link back), and journals naturally have a stream of outgoing links — every note mentioned by a journal stays
 * in the bucket forever. That is not "note not connected", it is a normal reference direction.
 * So this computes it on edges and reports only one-way links with **non-journal sources**.
 *
 * Parse failures get a separate bucket: when frontmatter is malformed (typical: `tags: [#hello]`, `#` is not a tag
 * prefix), zk only mutters on stderr and skips the note, so it disappears from the index — unsearchable and absent
 * from every bucket above. Without reporting it, users only see "neighbors suddenly orphaned / broken" and never root cause.
 *
 * Memory layer (MEMORY.md / USER.md) `[[sources]]` get their own item: they are outside the index and supersede does
 * not rewrite them; after old conclusions move to archive/ links silently stay at old paths — broken, orphan, and
 * one-way checks all miss them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { backlinksOf, GRAPH_BUDGET_NOTES, graphEdges, indexLagHint, localDate, MAX_SCAN, scanNotes, scanNotesWithFlag, outlinksOf, parseErrorWarnings, } from './zk.js';
import { normalizeTitle, resolveWikiTarget, supersededWikiPath, WIKI_LINK, wikiIndex, wikiReplacementPath } from './wikilink.js';
import { fenceMask } from './fence.js';
import { emptyTemplateSlots } from './sections.js';
import { tagCleanup } from './body-tags.js';
import { parseFrontmatter } from './frontmatter.js';
import { daysSinceDate, entryDate, isRetiredEntry, memoryEntryRanges, memoryFormatDebt, memoryOrderDebt } from './memory-format.js';
import { AGENTS_TEMPLATE, AGENTS_TEMPLATE_FLAT, TEMPLATE_SENTINELS, TEMPLATE_VERSION, templateVersionOf, WORKFLOW_LEGACY_MARK_RE, WORKFLOW_SENTINELS, WORKFLOW_TEMPLATE, WORKFLOW_VERSION, workflowVersionOf, } from './agents-template.js';
import { PERSONA_TEMPLATE_SENTINELS, PERSONA_TEMPLATE_VERSION } from './persona-template.js';
import { timelineCounts, timelineIssues } from './timeline.js';
import { isDayString } from './dates.js';
import { similarKeyOf, similarScore, similarTags } from './similar.js';
/** Max items returned per category; totals reported separately */
export const MAX_ITEMS = 50;
/**
 * Large-library per-note query caps: 50 targets and 60 child processes, whichever comes first (each target needs
 * 2 processes, so ~30 targets; ~0.45 s each on a 10k library). Exceeding reports `edgesTruncated`, never silently underreports.
 */
const MAX_ONE_WAY_TARGETS = 50;
const MAX_ONE_WAY_QUERIES = 60;
/** Timeline scans only recent days: a year of journals reports hundreds of old issues and pushes today's out of the 50-item cap */
export const TIMELINE_WINDOW_DAYS = 90;
/** Do not read files larger than this (same as TIMELINE_MAX_BYTES: lint should not pull huge files into memory) */
export const EMPTY_SECTION_MAX_BYTES = 1024 * 1024;
/** Do not read journal files larger than this (doctor / lint should not pull 2 GiB logs into memory): skip and count as skipped */
export const TIMELINE_MAX_BYTES = 2 * 1024 * 1024;
/** Size line: `Scale: 150 non-journal notes (93 concepts / ...)` */
const INDEX_SCALE_RE = /(\d+)\s*(?:\u7bc7\s*\u975e\u65e5\u8bb0|non-journal notes)/;
const INDEX_DATE_RE = /(?:\u6700\u540e\u66f4\u65b0|Last updated)[\uFF1A:\s]*(\d{4}-\d{2}-\d{2})/;
/** Floor and ratio for note-count deviation: 3 notes off in a small vault is not worth reporting; 10% in a large one means "index a generation behind" */
const INDEX_DRIFT_MIN = 5;
const INDEX_DRIFT_RATIO = 0.1;
/** Days since "last updated" before it counts as expired */
const INDEX_STALE_DAYS = 14;
/** Title normalization and link resolution live in `lib/wikilink.ts` (dream uses same); re-exported so callers do not move */
export { normalizeTitle };
/** Same title appears in multiple notes (slug naming allows same title in different dirs; easy to pick wrong in search) */
export function duplicateTitles(notes, max = MAX_ITEMS) {
    const groups = new Map();
    for (const note of notes) {
        const key = normalizeTitle(note.title || path.basename(note.path, path.extname(note.path)));
        if (!key)
            continue;
        const hit = groups.get(key);
        if (hit)
            hit.paths.push(note.path);
        else
            groups.set(key, { title: note.title || key, paths: [note.path] });
    }
    const dup = [...groups.values()].filter((g) => g.paths.length > 1);
    dup.sort((a, b) => b.paths.length - a.paths.length || a.title.localeCompare(b.title));
    return { total: dup.length, items: dup.slice(0, max) };
}
/** Max notes compared pairwise per directory: beyond this truncate and set truncated so 10k notes never becomes O(n²) */
const SIMILAR_GROUP_MAX = 300;
/**
 * Similar titles: exact duplicate checks only catch typos — changing two characters in Chinese bypasses them.
 *
 * Purely mechanical: after NFKC + punctuation stripping, character-bigram Jaccard ≥ 0.6, or short string (≥ 6 chars)
 * contained in a longer one. Only compared **within the same directory** (same titles in different dirs are allowed);
 * exact matches go to duplicateTitles and are not repeated. Report only: `zk_new` does not block on it;
 * false positives would obstruct normal writing.
 *
 * Journals excluded (caller filters by `isDaily`): their titles are dates, and `2026-10-01` vs `2026-10-02`
 * has bigram Jaccard 0.86 — a year of journals yields thousands of "similar" groups, drowning real problems.
 * Pure numeric titles (dates / numbers) skipped too: they record "by day / by number", not the same conclusion twice.
 */
export function similarTitles(notes, scanTruncated, max = MAX_ITEMS) {
    const groups = new Map();
    for (const note of notes) {
        const title = note.title || path.basename(note.path, path.extname(note.path));
        // Empty titles and pure numbers (dates / IDs) are filtered here, same rule as zk_new write-path hints
        const target = similarKeyOf(title);
        if (!target)
            continue;
        const dir = path.posix.dirname(note.path);
        const list = groups.get(dir) ?? [];
        list.push({ title, path: note.path, exact: normalizeTitle(title), ...target });
        groups.set(dir, list);
    }
    let truncated = scanTruncated;
    let droppedGroups = 0;
    const found = [];
    for (const group of groups.values()) {
        let list = group;
        if (list.length > SIMILAR_GROUP_MAX) {
            truncated = true;
            droppedGroups += 1;
            list = list.slice(0, SIMILAR_GROUP_MAX);
        }
        for (let i = 0; i < list.length; i++) {
            for (let j = i + 1; j < list.length; j++) {
                const a = list[i];
                const b = list[j];
                // Identical after normalization: that is duplicateTitles' job (reporting here would duplicate the issue)
                if (a.exact === b.exact)
                    continue;
                // Similarity logic lives only in similar.ts: short titles (< 4 code points) are filtered there too
                const score = similarScore(a, b);
                if (score === null)
                    continue;
                found.push({
                    titles: [a.title, b.title],
                    paths: [a.path, b.path],
                    score,
                });
            }
        }
    }
    found.sort((a, b) => b.score - a.score || a.paths[0].localeCompare(b.paths[0]));
    const completeness = truncated ? 'partial' : 'complete';
    return { total: found.length, truncated, completeness, droppedGroups, items: found.slice(0, max) };
}
/** Of the three injected meta files only MEMORY / USER contain source links; AGENTS is rules and not checked */
const MEMORY_LINK_FILES = ['MEMORY.md', 'USER.md'];
/** Split by list entries (including indented continuations): only entries can be "missing sources" */
function collapse(text, max = 100) {
    const one = text.replace(/\s+/g, ' ').trim();
    return one.length > max ? one.slice(0, max) + '…' : one;
}
/**
 * Memory layer check: whether `[[sources]]` in MEMORY.md / USER.md still point to live notes.
 *
 * Why required: supersede rewrites only inbound links in `zk graph`, while meta files are excluded from the graph
 * by `excludedNames` — links in MEMORY.md do not move and broken-links cannot see them. Memory says X while X is retired
 * in the library: the most typical drift between memory and facts.
 *
 * Purely mechanical: path first (raw path → +.md → same name under archive/), then match **live notes** by title / filename;
 * archive titles are not reverse-looked-up — archives are excluded from search by default, another index would be a second truth.
 * "Semantic duplicates" are not checked either.
 */
export function memoryLinkIssues(cfg, notes, opts = {}) {
    const max = opts.max ?? MAX_ITEMS;
    const staleDays = Math.min(3650, Math.max(1, Math.trunc(opts.staleDays ?? 90)));
    const now = opts.now ?? new Date();
    const index = wikiIndex(notes);
    const items = [];
    const staleItems = [];
    const seen = new Set();
    let files = 0;
    let links = 0;
    let unlinked = 0;
    let undated = 0;
    let outOfOrder = 0;
    let newestAt = 0;
    let oldestTies = 0;
    let oldestDate = '';
    let retired = 0;
    let retiredBroken = 0;
    let staleTotal = 0;
    for (const name of MEMORY_LINK_FILES) {
        let body = '';
        try {
            body = fs.readFileSync(path.join(cfg.notebook, name), 'utf8');
        }
        catch {
            continue;
        }
        files += 1;
        const lines = body.split('\n');
        const fenced = fenceMask(lines);
        const entries = name === 'MEMORY.md' ? memoryEntryRanges(lines) : [];
        let nextEntry = 0;
        for (let i = 0; i < lines.length; i++) {
            // `[[...]]` inside code blocks are examples, not source links
            if (fenced[i])
                continue;
            while (entries[nextEntry] && i >= entries[nextEntry].end)
                nextEntry += 1;
            const range = entries[nextEntry];
            const activeEntry = range && i >= range.start ? range : undefined;
            const retiredEntry = activeEntry && isRetiredEntry(activeEntry.entry);
            const line = lines[i] ?? '';
            for (const match of line.matchAll(WIKI_LINK)) {
                links += 1;
                const target = String(match[1] ?? '').trim();
                // Blank targets like `[[   ]]` are not links and not "broken": resolver returns missing for them
                if (!target)
                    continue;
                // Retired entries are history. Their successor is checked separately below.
                if (retiredEntry)
                    continue;
                const archived = activeEntry && supersededWikiPath(cfg, target);
                if (activeEntry && archived) {
                    const key = `${name}\u0000${activeEntry.start}\u0000${target}`;
                    if (seen.has(key))
                        continue;
                    seen.add(key);
                    const replacementPath = wikiReplacementPath(cfg, archived);
                    items.push({
                        source: name, entry: collapse(lines[activeEntry.start] ?? ''), line: activeEntry.start + 1,
                        link: target, reason: 'superseded', path: archived,
                        ...(replacementPath ? { replacementPath } : {}),
                    });
                    continue;
                }
                const resolved = resolveWikiTarget(cfg, target, index, opts.completeness);
                // Explicit archive links outside active entries are historical references. Other archived
                // matches still warrant a link diagnostic, even when they did not block the entry.
                if (resolved.status === 'live' || resolved.status === 'unknown' || resolved.explicit)
                    continue;
                const issue = { reason: resolved.status === 'archived' ? 'superseded' : 'missing', path: resolved.path };
                const key = `${name}\u0000${target}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                items.push({ source: name, entry: collapse(line), link: target, reason: issue.reason, path: issue.path });
            }
        }
        // Only MEMORY.md counts "no source / no date / retired / stale": USER.md is a preferences list whose entries usually lack sources
        if (name === 'MEMORY.md') {
            // Date / source gaps use the single rule memoryFormatDebt (retired excluded, `[[   ]]` not a source),
            // also used by injection hints and memory page — the same "N without sources" must not have three values.
            const debt = memoryFormatDebt(body);
            undated = debt.undated;
            unlinked = debt.unlinked;
            // Ordering debt uses the same single rule: injection hints, memory page, zk_context, and this agree
            const order = memoryOrderDebt(body);
            outOfOrder = order.outOfOrder;
            newestAt = order.newestAt;
            oldestTies = order.oldestTies;
            oldestDate = order.oldestDate;
            for (const { entry } of entries) {
                const first = entry.split('\n', 1)[0] ?? '';
                // Retired lines: kept on disk, omitted from injection; only check the new conclusion they point to is live
                if (isRetiredEntry(entry)) {
                    retired += 1;
                    const next = /→\s*\[\[([^\]|#]+)/.exec(entry);
                    const resolved = next ? resolveWikiTarget(cfg, String(next[1] ?? '').trim(), index, opts.completeness) : null;
                    if (!resolved || resolved.status === 'missing' || resolved.status === 'archived')
                        retiredBroken += 1;
                    continue;
                }
                // Dates are validated: `2026-99-99` is neither dated nor reported as stale
                const date = entryDate(entry);
                if (!date)
                    continue;
                const age = daysSinceDate(date, now);
                if (age !== null && age > staleDays) {
                    staleTotal += 1;
                    if (staleItems.length < max)
                        staleItems.push({ entry: collapse(first), date, age });
                }
            }
        }
    }
    return {
        files,
        links,
        total: items.length,
        unlinked,
        undated,
        outOfOrder,
        newestAt,
        oldestTies,
        oldestDate,
        retired,
        retiredBroken,
        stale: { total: staleTotal, staleDays, items: staleItems },
        items: items.slice(0, max),
    };
}
/**
 * One-line "memory links" summary: shared by `zk-kit lint` and `zk_lint` so wording never diverges.
 * Returns null when the vault has not enabled the memory layer (files = 0), taking no line.
 */
export function formatMemoryLinks(bucket) {
    if (bucket.files === 0)
        return null;
    const parts = [];
    if (bucket.total > 0) {
        const sample = bucket.items.slice(0, 3).map((i) => {
            const why = i.reason === 'superseded' ? 'superseded' + (i.path ? ` → ${i.path}` : '') : 'missing';
            const where = i.line ? `${i.source}:${i.line}` : i.source;
            const replacement = i.replacementPath ? `; replacement: ${i.replacementPath}` : '';
            return `${where} [[${i.link}]] (${why}${replacement})`;
        }).join(', ');
        parts.push(`${bucket.total} broken — ${sample}${bucket.total > 3 ? ' …' : ''}`);
    }
    else {
        parts.push(bucket.links > 0 ? `${bucket.links} verifiable` : 'No [[source links]] in MEMORY.md / USER.md');
    }
    if (bucket.unlinked > 0)
        parts.push(`${bucket.unlinked} entries without source links`);
    if (bucket.undated > 0)
        parts.push(`${bucket.undated} entries without dates (YYYY-MM-DD)`);
    if (bucket.outOfOrder > 0)
        parts.push(`${bucket.outOfOrder} new entries not at top (newest is #${bucket.newestAt})`);
    if (bucket.oldestTies > 1)
        parts.push(`${bucket.oldestTies} tied for oldest (${bucket.oldestDate}, position tiebreak)`);
    if (bucket.retired > 0) {
        parts.push(bucket.retiredBroken > 0
            ? `${bucket.retired} retired; ${bucket.retiredBroken} point to a non-live new conclusion`
            : `${bucket.retired} retired`);
    }
    if (bucket.stale.total > 0)
        parts.push(`${bucket.stale.total} not reviewed for over ${bucket.stale.staleDays} days`);
    return `${bucket.total === 0 && bucket.retiredBroken === 0 ? '✓' : '✗'} Memory links: ${parts.join(' | ')}`;
}
const TIMELINE_KINDS = [
    ['empty', 'empty'],
    ['order', 'out of order'],
    ['format', 'format'],
    ['placement', 'placement'],
];
/** One-line timeline text: shared by zk_lint / zk-kit lint; empty string when no issues, taking no line */
export function formatTimeline(bucket) {
    if (bucket.total === 0)
        return '';
    // Use full counts from bucket, not recomputed from truncated items: otherwise "12 issues" and "empty 5 · out of order 2" disagree
    const parts = TIMELINE_KINDS.filter(([kind]) => bucket.counts[kind] > 0)
        .map(([kind, label]) => `${label} ${bucket.counts[kind]}`);
    const skipped = bucket.skipped > 0 ? `; skipped ${bucket.skipped} note${bucket.skipped === 1 ? '' : 's'}` : '';
    const sample = bucket.items.slice(0, 3).map((item) => {
        const first = item.issues[0];
        return `${item.path} (line ${first.line}: ${first.title} — ${first.detail})`;
    });
    return `✗ Timeline: ${bucket.total} issue${bucket.total === 1 ? '' : 's'} (${bucket.notes} notes; scanned ${bucket.scanned}${skipped}) | ${parts.join(' · ')}` +
        (sample.length > 0 ? ` — ${sample.join('; ')}` : '');
}
/**
 * One-line one-way links text: shared by `zk_lint` and `zk-kit lint` (duplicating would half-update).
 * When list is cut by `oneWayMax`, say "add the flag to see all" — otherwise it becomes the 11-15 hand-copy-outside-vault incident.
 */
export function formatOneWay(bucket, maxShown = 5) {
    const label = bucket.linksOnly ? 'One-way links (Links)' : 'One-way links';
    const bodyNote = bucket.bodyOnly > 0
        ? (bucket.linksOnly ? ` (${bucket.bodyOnly} body references not counted)` : ` (${bucket.bodyOnly} body references)`)
        : '';
    const prov = bucket.provenance;
    const provNote = prov.edges > 0 && !bucket.includeProvenance
        ? `; provenance links ${prov.targets} notes / ${prov.edges} edges counted only (concept↔source is a directional provenance link, not listed by default; include_provenance=true lists them)`
        : '';
    if (bucket.total === 0)
        return `✓ ${label}: 0${bodyNote}${provNote}`;
    const items = bucket.items.slice(0, maxShown).map((i) => `${i.path} ← ${i.from.join(', ')}`);
    const cut = bucket.itemsTruncated
        ? ` (list truncated: first ${bucket.items.length} of ${bucket.total}; add one_way_max / --max to see all)`
        : bucket.total > items.length ? ' …' : '';
    return `✗ ${label}: ${bucket.total} note${bucket.total === 1 ? '' : 's'} / ${bucket.edges} one-way edge${bucket.edges === 1 ? '' : 's'}${bodyNote}${provNote} — ${items.join('; ')}${cut}`;
}
/**
 * Text for the later buckets (missing fields / tag hygiene / template version), also written once:
 * duplicating in `zk-kit lint` and `zk_lint` gets half-updated. Empty array = all fine, taking no lines.
 */
export function formatLintExtras(r) {
    const lines = [];
    const timeline = formatTimeline(r.timeline);
    if (timeline)
        lines.push(timeline);
    const emptySections = r.emptySections;
    if (emptySections && emptySections.total > 0) {
        // Echo only a few notes: totals report full count, extras use ellipsis, never pretend listing all
        const listed = emptySections.items.slice(0, 5);
        const shown = listed
            .map((i) => `${i.path} (${i.empty.map((e) => e.heading).join(', ')})`)
            .join(', ');
        lines.push(`⚠️ Empty template sections: ${emptySections.total} in ${emptySections.notes} note${emptySections.notes === 1 ? '' : 's'} — ${shown}` +
            (emptySections.notes > listed.length ? ' …' : '') +
            ' | body created its own ## section while template content slot (Content / Key claims / Quotes) is empty; delete that empty heading or merge content into that section' +
            (emptySections.skipped > 0 ? ` (${emptySections.skipped} notes not read: too large or unreadable)` : '') +
            ' (report only, no edits)');
    }
    else if (emptySections && emptySections.skipped > 0) {
        lines.push(`⚠️ Empty template section scan incomplete: ${emptySections.skipped} notes not read (too large or unreadable)`);
    }
    const bodyTags = r.bodyTags;
    if (bodyTags && bodyTags.notes > 0) {
        const listed = bodyTags.items.slice(0, 5);
        lines.push(`✗ Duplicate body tags: ${bodyTags.notes} note${bodyTags.notes === 1 ? '' : 's'} / ${bodyTags.paragraphs} paragraph${bodyTags.paragraphs === 1 ? '' : 's'} — ` +
            listed.map((i) => `${i.path} (${i.paragraphs} paragraph${i.paragraphs === 1 ? '' : 's'})`).join(', ') +
            (bodyTags.notes > listed.length ? ' …' : '') +
            ' | frontmatter tags already cover these tags; body lines are a second source of truth (zk takes union: editing frontmatter alone does not invalidate old tags); ' +
            'zk-kit tidy --fix removes them (dry run by default)' +
            (bodyTags.skipped > 0 ? ` (${bodyTags.skipped} notes not read: too large or unreadable)` : ''));
    }
    if (bodyTags && bodyTags.driftNotes > 0) {
        const listed = bodyTags.drift.slice(0, 3);
        lines.push(`⚠️ Body tags missing from frontmatter: ${bodyTags.driftNotes} note${bodyTags.driftNotes === 1 ? '' : 's'} — ` +
            listed.map((i) => `${i.path} (${i.tags.map((t) => '#' + t).join(' ')})`).join(', ') +
            (bodyTags.driftNotes > listed.length ? ' …' : '') +
            ' | deleting loses tags, union revives old words; humans decide (report only, no edits)');
    }
    if (r.missingId > 0) {
        lines.push(`· Stable ID: ${r.missingId} notes without id — new notes get one automatically; old notes warned only, never backfilled`);
    }
    // Missing file = persona not enabled (default): no error, no line.
    // Warn only on old version / placeholders / marker mismatch — otherwise every old vault adds a permanent ⚠️ and trains people to ignore it.
    const persona = r.persona.items;
    const allMissing = persona.length > 0 && persona.every((i) => i.kind === 'missing');
    if (!allMissing && persona.length > 0) {
        // Different directions need different instructions: old needs content merge, newer needs plugin upgrade, mismatch needs sentinel check.
        // Mixing into "old handled by humans" would call "newer than plugin" old too; the laziest model action is editing the number.
        const groups = [
            {
                label: ' old version',
                items: persona.filter((i) => i.kind === 'old'),
                hint: 'merge new content before updating first-line marker; changing the number alone is not an upgrade',
            },
            {
                label: ' version newer than plugin',
                items: persona.filter((i) => i.kind === 'newer'),
                hint: 'the plugin is the old one; do not edit version number in the file; upgrade the plugin first',
            },
            {
                label: ' marker/body mismatch',
                items: persona.filter((i) => i.kind === 'mismatch'),
                hint: 'likely only version number changed; merge content per new template, not just the number',
            },
            {
                label: '',
                items: persona.filter((i) => i.kind === 'missing' || i.kind === 'placeholder'),
                hint: 'report only: missing file = not enabled; placeholders filled by humans',
            },
        ];
        for (const group of groups) {
            if (group.items.length === 0)
                continue;
            lines.push(`⚠️ Persona${group.label}: ${group.items.map((i) => `${i.file} ${i.detail}`).join('; ')} | ${group.hint}`);
        }
    }
    if (r.incomplete.total > 0) {
        lines.push(`✗ Missing frontmatter fields: ${r.incomplete.total} note${r.incomplete.total === 1 ? '' : 's'} — ` +
            r.incomplete.items.slice(0, 5).map((i) => `${i.path} (missing ${i.missing.join('/')})`).join(', ') +
            (r.incomplete.total > 5 ? ' …' : '') +
            ' | missing fields become empty strings in the index, silently disabling mechanical status / authority gates');
    }
    if (r.tags.reported) {
        const cv = r.tags.caseVariants;
        const sg = r.tags.singletons;
        // Singletons suggest "nearest existing tag": weekly review wants actionable merge candidates, not bare tag names
        const sgSample = sg.items.slice(0, 5)
            .map((i) => (i.suggest.length ? `${i.tag}→${i.suggest[0].tag}` : i.tag))
            .join(', ');
        lines.push(cv.total === 0
            ? `✓ Tag hygiene: ${r.tags.total} tags, no case variants; ${sg.total} singleton${sg.total === 1 ? '' : 's'}` +
                (sgSample ? ` (${sgSample})` : '')
            : `✗ Tag hygiene: ${cv.total} case-variant group${cv.total === 1 ? '' : 's'} — ` +
                cv.items.slice(0, 3).map((g) => `${g.variants.join(' / ')} (${g.total})`).join('; ') +
                `; ${sg.total} singleton${sg.total === 1 ? '' : 's'}` + (sgSample ? ` (${sgSample})` : ''));
    }
    if (r.template.stale) {
        const t = r.template;
        if (t.mismatch) {
            lines.push(`⚠️ AGENTS.md marker is v${t.version}, but body does not match v${t.version}` +
                (t.mismatchDetail ? ` (${t.mismatchDetail})` : '') +
                ' — likely only the version number was changed; the marker is a declaration, not a switch; merge per the new template below, then update it.');
        }
        else if (t.version > t.current) {
            // Plugin older than vault (user downgraded plugin or hand-wrote higher marker): giving old template makes agent revert rules
            lines.push(`⚠️ AGENTS.md template version is newer than plugin (v${t.version} > current v${t.current}) — ` +
                'the plugin is the old one; do not edit the file to match it; upgrade the plugin first. No old template is given here to avoid reverting rules.');
        }
        else {
            lines.push(`⚠️ AGENTS.md is ${t.version === 0 ? 'old / unmarked' : `old template v${t.version}`}` +
                ` (current v${t.current}) — report only, never overwrite. ` +
                (t.currentText
                    ? `New template below: merge as needed, do not overwrite your customized rules wholesale; after merging, update the first-line marker to v${t.current} (changing the number alone is not an upgrade).`
                    : ''));
        }
        if (t.currentText) {
            lines.push('--- New template starts ---');
            lines.push(t.currentText.trimEnd());
            lines.push('--- New template ends ---');
        }
    }
    const wf = r.template.workflow;
    if (wf.stale) {
        if (wf.detail) {
            lines.push(`⚠️ WORKFLOW.md marker is v${wf.version}, but body does not match v${wf.version} (${wf.detail})` +
                ' — likely only the version number was changed; merge per the new template below, then update the marker.');
        }
        else if (wf.version > wf.current) {
            lines.push(`⚠️ WORKFLOW.md template version is newer than plugin (v${wf.version} > current v${wf.current}) — ` +
                'the plugin is the old one; do not edit the file to match it; upgrade the plugin first. No old template is given here to avoid reverting rules.');
        }
        else {
            const why = wf.legacyMark
                ? 'first line still uses the legacy shared marker `<!-- zdiary-template: vN -->` (v12 and earlier shared one number; now it is zdiary-workflow v' + wf.current + ')'
                : wf.version === 0 ? 'no version marker (handwritten / old)' : `old template v${wf.version} (current v${wf.current})`;
            lines.push(`⚠️ WORKFLOW.md ${why} — report only, never overwrite. ` +
                (wf.currentText
                    ? 'New template below: merge rules you added on this page as needed, then replace the first-line marker (changing the number alone is not an upgrade).'
                    : ''));
        }
        if (wf.currentText) {
            lines.push('--- New WORKFLOW template starts ---');
            lines.push(wf.currentText.trimEnd());
            lines.push('--- New WORKFLOW template ends ---');
        }
    }
    const index = r.index;
    if (index?.present && index.drifted) {
        const claimed = index.claimedNotes === undefined ? 'no size line' : `claims ${index.claimedNotes} non-journal notes`;
        const date = index.claimedDate
            ? ` (last updated ${index.claimedDate}${index.ageDays === undefined ? '' : `, ${index.ageDays} days ago`})`
            : '';
        const gap = index.claimedNotes === undefined ? '' : `, actual ${index.actualNotes} notes (diff ${Math.abs(index.claimedNotes - index.actualNotes)})`;
        lines.push(`⚠️ INDEX.md size line is stale: ${claimed}${date}${gap} | report only: update that line or drop the size claim, ` +
            'do not let the entry table become a second source of truth that expires');
    }
    if (r.similarTitles.total > 0) {
        const sample = r.similarTitles.items.slice(0, 3)
            .map((g) => `"${g.titles[0]}" / "${g.titles[1]}" (${g.score.toFixed(2)})`)
            .join('; ');
        lines.push(`⚠️ Similar titles: ${r.similarTitles.total} group${r.similarTitles.total === 1 ? '' : 's'} — ${sample}` +
            (r.similarTitles.total > 3 ? ' …' : '') +
            ' | report only; humans decide merging');
    }
    if (r.indexHint) {
        lines.push('· Non-journal notes reached 150: root has no INDEX.md yet — create a master index when needed (zk_stats has live directory / tag distribution)');
    }
    return lines;
}
export function oneWayLinks(edges, notes, skipSource) {
    const linked = new Set(edges.map((e) => e.sourcePath + '\u0000' + e.targetPath));
    const byPath = new Map(notes.map((n) => [n.path, n]));
    const out = new Map();
    for (const edge of edges) {
        if (edge.sourcePath === edge.targetPath)
            continue;
        if (skipSource(edge.sourcePath))
            continue;
        if (linked.has(edge.targetPath + '\u0000' + edge.sourcePath))
            continue;
        if (!byPath.has(edge.targetPath))
            continue;
        const sources = out.get(edge.targetPath) ?? new Map();
        const starts = sources.get(edge.sourcePath) ?? [];
        starts.push(edge.snippetStart);
        sources.set(edge.sourcePath, starts);
        out.set(edge.targetPath, sources);
    }
    return [...out].map(([target, sources]) => ({
        target,
        from: [...sources]
            .map(([source, snippetStarts]) => ({ path: source, snippetStarts }))
            .sort((a, b) => a.path.localeCompare(b.path)),
    }));
}
/** Of the template's four fields these three are prerequisites for mechanical rules (title falls back to filename, unchecked) */
const REQUIRED_FIELDS = ['type', 'status', 'authority'];
/**
 * Missing frontmatter fields: `toRecord` turns missing status / type / authority into empty strings,
 * so "authority not written" = "authority normal" — silently disabling dream's informal gate.
 * The index cannot distinguish "absent" from "empty", so frontmatter is read per note; cost is O(n) disk reads,
 * guarded by live non-journal only and truncated when scan limit hit.
 *
 * Checked only in layered: flat notes never write these fields (no group / templates);
 * reporting this bucket there would turn the whole vault red — noise, not a discoverable state.
 */
export function incompleteFrontmatter(cfg, notes, skip, scanTruncated, max = 20) {
    const byField = { type: 0, status: 0, authority: 0 };
    const items = [];
    let total = 0;
    for (const note of notes) {
        if (skip(note.path))
            continue;
        let fields;
        try {
            fields = parseFrontmatter(fs.readFileSync(path.resolve(cfg.notebook, note.path), 'utf8')).fields;
        }
        catch {
            continue;
        }
        const missing = REQUIRED_FIELDS.filter((key) => !String(fields[key] ?? '').trim());
        if (!missing.length)
            continue;
        total += 1;
        for (const key of missing)
            byField[key] += 1;
        if (items.length < max)
            items.push({ path: note.path, missing });
    }
    return { total, truncated: scanTruncated, byField, items };
}
/** Small libraries skip tag hygiene: a few singletons among 20 tags is normal; reporting is just noise */
const TAG_MIN = 30;
/**
 * Tag hygiene: tags patch CJK recall gaps; nobody watches the patch's own hygiene.
 * Case variants are purely mechanical (`#Agent` / `#agent`); singletons are tags written once and never again.
 * Report only, never merge — in another vault they may be two distinct concepts; humans decide.
 */
export function tagHygiene(notes, max = 20) {
    const counts = new Map();
    for (const note of notes)
        for (const tag of note.tags)
            counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const tags = [...counts.keys()];
    if (tags.length < TAG_MIN) {
        return { total: tags.length, reported: false, caseVariants: { total: 0, items: [] }, singletons: { total: 0, items: [] } };
    }
    const groups = new Map();
    for (const tag of tags) {
        const key = tag.toLowerCase();
        const list = groups.get(key) ?? [];
        list.push(tag);
        groups.set(key, list);
    }
    const variants = [...groups.values()]
        .filter((group) => group.length > 1)
        .map((group) => {
        group.sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b));
        return { variants: group, total: group.reduce((sum, tag) => sum + (counts.get(tag) ?? 0), 0) };
    })
        .sort((a, b) => b.total - a.total || a.variants[0].localeCompare(b.variants[0]));
    // Inventory only includes tags used more than once: similarity between singletons has no value (both written once)
    const inventory = [...counts].filter(([, count]) => count > 1).map(([tag, count]) => ({ tag, count }));
    const singletons = tags
        .filter((tag) => counts.get(tag) === 1)
        .sort((a, b) => a.localeCompare(b))
        .map((tag) => ({ tag, suggest: similarTags(tag, inventory, 2) }));
    return {
        total: tags.length,
        reported: true,
        caseVariants: { total: variants.length, items: variants.slice(0, max) },
        singletons: { total: singletons.length, items: singletons.slice(0, 10) },
    };
}
const PERSONA_MARK_RE = /<!--\s*zdiary-persona:\s*v(\d+)\s*-->/;
const PLACEHOLDER_RE = /\{\{\s*[^}]+\s*\}\}/g;
/**
 * Human-readable form of sentinel text: detail is inserted into **single-line** lint / doctor / settings warnings,
 * while a sentinel may contain newlines (those anchoring frontmatter fields at line start) —
 * inserting it raw splits one warning into two lines and drops the "| hint" too.
 */
function showSentinel(text) {
    return text.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).join(' ');
}
/** Returns null when body matches sentinels; otherwise human-readable mismatch reason */
function sentinelIssue(body, rule) {
    if (!rule)
        return null;
    const quote = (texts) => texts.map((text) => `"${showSentinel(text)}"`).join(', ');
    // Report both: reporting only "missing" hides "old line still present", making people hit it again after one fix
    const parts = [];
    const missing = (rule.required ?? []).filter((text) => !body.includes(text));
    if (missing.length > 0)
        parts.push(`missing current-version content: ${quote(missing)}`);
    const leftover = (rule.forbidden ?? []).filter((text) => body.includes(text));
    if (leftover.length > 0)
        parts.push(`still contains removed old-version content: ${quote(leftover)}`);
    return parts.length > 0 ? parts.join('; ') : null;
}
/**
 * Persona checks: missing file = not enabled (not an error, but visible to zk_lint);
 * old = marker older than current template; newer than plugin = plugin is the old one, do not edit file to match;
 * marker/body mismatch = marker claims current version while body keeps old content (only first-line number changed);
 * placeholder = template {{...}} still unfilled ("unfilled" is a mechanically detectable "half-enabled" state).
 * Report only, never overwrite — humans may edit persona.
 */
export function personaStatus(cfg) {
    const items = [];
    const files = [
        { name: 'PERSONA.md', mark: PERSONA_MARK_RE, current: PERSONA_TEMPLATE_VERSION },
    ];
    for (const f of files) {
        let body = '';
        try {
            body = fs.readFileSync(path.join(cfg.notebook, f.name), 'utf8');
        }
        catch {
            items.push({ file: f.name, kind: 'missing', detail: 'file absent at root (zk-kit init --with-persona or settings can write template)' });
            continue;
        }
        const hit = f.mark.exec(body);
        const version = hit ? Number(hit[1]) : 0;
        if (version > f.current) {
            items.push({
                file: f.name,
                kind: 'newer',
                detail: `version marker newer than plugin (v${version} > current v${f.current})`,
            });
        }
        else if (version !== f.current) {
            items.push({
                file: f.name,
                kind: 'old',
                detail: version === 0
                    ? `no version marker (current v${f.current})`
                    : `old version v${version} (current v${f.current})`,
            });
        }
        else {
            const mismatch = sentinelIssue(body, PERSONA_TEMPLATE_SENTINELS[f.name]?.[version]);
            if (mismatch) {
                items.push({ file: f.name, kind: 'mismatch', detail: `marker is v${version}, but body ${mismatch}` });
            }
        }
        const placeholders = [...new Set(body.match(PLACEHOLDER_RE) ?? [])];
        if (placeholders.length > 0) {
            items.push({ file: f.name, kind: 'placeholder', detail: `unfilled placeholders: ${placeholders.join(', ')}` });
        }
    }
    return { total: items.length, items };
}
/**
 * `INDEX.md` size-line check (pure parsing, no zk): `Scale: N non-journal notes` and `Last updated YYYY-MM-DD`.
 * Criteria fixed here: deviation > max(5, 10% actual) or date > 14 days — independent of `staleDays`,
 * which is "how long since a note changed"; this is "how long since the index followed".
 */
export function indexStatus(cfg, nonDaily, now = new Date()) {
    const actualNotes = nonDaily.length;
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'INDEX.md'), 'utf8');
    }
    catch {
        return { present: false, actualNotes, drifted: false };
    }
    const scale = INDEX_SCALE_RE.exec(body);
    const date = INDEX_DATE_RE.exec(body);
    const claimedNotes = scale ? Number(scale[1]) : undefined;
    const claimedDate = date && isDayString(date[1]) ? date[1] : undefined;
    let ageDays;
    if (claimedDate) {
        const [year, month, day] = claimedDate.split('-').map(Number);
        const at = new Date(year, month - 1, day).getTime();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        ageDays = Math.max(0, Math.round((today - at) / 86_400_000));
    }
    const noteDrift = claimedNotes === undefined
        ? false
        : Math.abs(claimedNotes - actualNotes) > Math.max(INDEX_DRIFT_MIN, Math.ceil(actualNotes * INDEX_DRIFT_RATIO));
    const dateDrift = ageDays !== undefined && ageDays > INDEX_STALE_DAYS;
    return {
        present: true,
        ...(claimedNotes === undefined ? {} : { claimedNotes }),
        ...(claimedDate === undefined ? {} : { claimedDate }),
        actualNotes,
        ...(ageDays === undefined ? {} : { ageDays }),
        drifted: noteDrift || dateDrift,
    };
}
/**
 * Template version: the template is a behavioral contract, not static docs — injected every turn, one wrong sentence
 * executes wrong rules every turn. But users may edit templates, so never auto-overwrite; version markers make "outdated"
 * discoverable, report only.
 *
 * When marker equals current version, check body sentinels: changing only the first-line number to vN while body stays old
 * would make lint think merge is done — still reported, with current template text.
 */
export function templateStatus(cfg) {
    const workflow = workflowStatus(cfg);
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'AGENTS.md'), 'utf8');
    }
    catch {
        return { present: false, version: 0, current: TEMPLATE_VERSION, stale: false, workflow };
    }
    const version = templateVersionOf(body);
    const mismatchDetail = version === TEMPLATE_VERSION
        ? sentinelIssue(body, TEMPLATE_SENTINELS[TEMPLATE_VERSION])
        : null;
    const stale = version !== TEMPLATE_VERSION || mismatchDetail !== null;
    const base = { present: true, version, current: TEMPLATE_VERSION, stale, workflow };
    const currentText = cfg.structure === 'flat' ? AGENTS_TEMPLATE_FLAT : AGENTS_TEMPLATE;
    // When not stale, do not leave currentText: undefined — host validates lossless JSON; undefined invalidates the whole call;
    // Also omit when version newer than plugin: the plugin should upgrade, not the user roll back
    if (mismatchDetail !== null)
        return { ...base, mismatch: true, mismatchDetail, currentText };
    return version < TEMPLATE_VERSION ? { ...base, currentText } : base;
}
/**
 * WORKFLOW.md version check: separate from AGENTS (independent marker and sentinels).
 *
 * Why separate check: WORKFLOW.md at v12 and earlier shared `zdiary-template: vN` with AGENTS,
 * while lint only read AGENTS.md — real vaults had "AGENTS bumped to v12, WORKFLOW still v11" with nobody reporting.
 * Missing file not reported: flat vault init does not write this page.
 */
export function workflowStatus(cfg) {
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'WORKFLOW.md'), 'utf8');
    }
    catch {
        return { present: false, version: 0, current: WORKFLOW_VERSION, stale: false };
    }
    const version = workflowVersionOf(body);
    const mismatchDetail = version === WORKFLOW_VERSION
        ? sentinelIssue(body, WORKFLOW_SENTINELS[WORKFLOW_VERSION])
        : null;
    const stale = version !== WORKFLOW_VERSION || mismatchDetail !== null;
    const base = { present: true, version, current: WORKFLOW_VERSION, stale };
    const legacy = version === 0 && WORKFLOW_LEGACY_MARK_RE.test(body);
    const withLegacy = legacy ? { ...base, legacyMark: true } : base;
    if (mismatchDetail !== null)
        return { ...withLegacy, detail: mismatchDetail, currentText: WORKFLOW_TEMPLATE };
    // Version newer than plugin: plugin should upgrade; do not hand old template to make it revert
    return version < WORKFLOW_VERSION ? { ...withLegacy, currentText: WORKFLOW_TEMPLATE } : withLegacy;
}
/**
 * Empty template sections: `## Content` / `## Key claims` / `## Quotes` empty while body wrote in another `##` section.
 *
 * Decision logic in `lib/sections.ts` (shared with `zk_new` cleanup); this only reads disk and counts.
 * Journals excluded: layered `## Observations` / `## Loose ends` empty is layout.
 * Files over `EMPTY_SECTION_MAX_BYTES` or unreadable count as `skipped`, not `scanned` —
 * never treat "not read" as "no issues".
 */
export function emptySectionStatus(cfg, notes, isDaily, max = MAX_ITEMS) {
    let scanned = 0;
    let skipped = 0;
    let total = 0;
    const items = [];
    for (const note of notes) {
        const abs = note.absPath ? path.resolve(note.absPath) : path.resolve(cfg.notebook, note.path);
        // Journals excluded: layered template Observations / Loose ends empty is layout (true for every new day), not noise
        if (isDaily(abs))
            continue;
        let body = '';
        try {
            if (fs.statSync(abs).size > EMPTY_SECTION_MAX_BYTES) {
                skipped += 1;
                continue;
            }
            body = fs.readFileSync(abs, 'utf8');
        }
        catch {
            skipped += 1;
            continue;
        }
        scanned += 1;
        const empty = emptyTemplateSlots(body);
        if (empty.length === 0)
            continue;
        total += empty.length;
        items.push({ path: note.path, title: note.title, empty });
    }
    return { scanned, skipped, notes: items.length, total, truncated: items.length > max, items: items.slice(0, max) };
}
/**
 * Duplicate body tags: read bodies and find tag-only paragraphs already covered by frontmatter.
 *
 * Shares `body-tags.ts` rules with `zk-kit tidy` (otherwise lint and repair disagree).
 * Journals excluded: journal templates have no `tags` field and body hashtags are free-form; flat notes without a `tags`
 * field excluded too: body tags are zk's only index source there and deleting them loses tags.
 */
export function bodyTagStatus(cfg, notes, isDaily, max = MAX_ITEMS) {
    let scanned = 0;
    let skipped = 0;
    let paragraphs = 0;
    const items = [];
    const drift = [];
    for (const note of notes) {
        const abs = note.absPath ? path.resolve(note.absPath) : path.resolve(cfg.notebook, note.path);
        if (isDaily(abs))
            continue;
        let body = '';
        try {
            if (fs.statSync(abs).size > EMPTY_SECTION_MAX_BYTES) {
                skipped += 1;
                continue;
            }
            body = fs.readFileSync(abs, 'utf8');
        }
        catch {
            skipped += 1;
            continue;
        }
        scanned += 1;
        const cleanup = tagCleanup(body);
        if (!cleanup)
            continue;
        if (!cleanup.removable) {
            drift.push({ path: note.path, title: note.title, tags: cleanup.drift });
            continue;
        }
        paragraphs += cleanup.paragraphs.length;
        items.push({ path: note.path, title: note.title, paragraphs: cleanup.paragraphs.length, tags: cleanup.tags });
    }
    return {
        scanned,
        skipped,
        notes: items.length,
        paragraphs,
        driftNotes: drift.length,
        truncated: items.length > max || drift.length > max,
        items: items.slice(0, max),
        drift: drift.slice(0, max),
    };
}
/**
 * Journal timeline for the last `TIMELINE_WINDOW_DAYS` days.
 *
 * Walks dailyDir directly instead of reusing `allNotes`: doctor calls it too and must produce this line even without zk.
 * Date comes from filename `YYYY-MM-DD`; only non-date shapes (custom templates) fall back to file birthtime —
 * same rule as dream's noteDate.
 */
export function timelineStatus(cfg, now = new Date(), max = MAX_ITEMS) {
    const root = path.resolve(cfg.notebook, cfg.dailyDir);
    const files = [];
    const walk = (dir) => {
        let entries = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.'))
                    walk(abs);
                continue;
            }
            if (entry.isFile() && /\.md$/i.test(entry.name))
                files.push(abs);
        }
    };
    walk(root);
    const nowMs = now.getTime();
    const cutoff = nowMs - TIMELINE_WINDOW_DAYS * 86_400_000;
    let scanned = 0;
    let skipped = 0;
    let total = 0;
    const counts = { empty: 0, order: 0, format: 0, placement: 0 };
    const items = [];
    for (const abs of files.sort()) {
        const rel = path.relative(cfg.notebook, abs).split(path.sep).join('/');
        const stem = path.basename(rel, path.extname(rel));
        let day = '';
        if (isDayString(stem)) {
            day = stem;
        }
        else {
            try {
                day = localDate(fs.statSync(abs).birthtime.toISOString());
            }
            catch {
                skipped += 1;
                continue;
            }
        }
        if (!isDayString(day))
            continue;
        const [year, month, date] = day.split('-').map(Number);
        const at = new Date(year, month - 1, date).getTime();
        if (!(at >= cutoff))
            continue;
        let body = '';
        try {
            if (fs.statSync(abs).size > TIMELINE_MAX_BYTES) {
                skipped += 1;
                continue;
            }
            body = fs.readFileSync(abs, 'utf8');
        }
        catch {
            skipped += 1;
            continue;
        }
        scanned += 1;
        // Counts are full, items keep first MAX_ITEMS per note: kind counts must sum to total,
        // otherwise "60 issues" with breakdown from only first 50 notes contradicts itself.
        const issues = timelineIssues(body, 'auto', Number.MAX_SAFE_INTEGER);
        if (issues.length === 0)
            continue;
        total += issues.length;
        const own = timelineCounts(issues);
        for (const kind of Object.keys(counts))
            counts[kind] += own[kind];
        items.push({ path: rel, issues: issues.slice(0, MAX_ITEMS) });
    }
    return { scanned, skipped, notes: items.length, total, counts, items: items.slice(0, max) };
}
export async function lintNotebook(cfg, opts = {}, signal) {
    const staleDays = Math.min(3650, Math.max(1, Math.trunc(opts.staleDays ?? 90)));
    const now = opts.now ?? new Date();
    const cutoff = now.getTime() - staleDays * 86_400_000;
    // Sequential, not concurrent: zk refreshes the index on every call (writes SQLite); concurrent processes collide on locks;
    // one process ~50ms, 5 runs still far below the "200 notes in 3 seconds" acceptance line.
    // Warnings collected from first list only: every bad note would report on every process; collecting five times needs dedup.
    const warnings = [];
    const dailyAbs = path.resolve(cfg.notebook, cfg.dailyDir);
    const isDaily = (abs) => path.resolve(abs) === dailyAbs || path.resolve(abs).startsWith(dailyAbs + path.sep);
    const scan = await scanNotes(cfg, { warnings }, signal);
    const notes = scan.notes;
    const orphanScan = await scanNotesWithFlag(cfg, '--orphan', signal);
    const brokenScan = await scanNotesWithFlag(cfg, '--broken-links', signal);
    const taglessScan = await scanNotesWithFlag(cfg, '--tagless', signal);
    const orphanAbs = orphanScan.paths;
    const brokenAbs = brokenScan.paths;
    const taglessAbs = taglessScan.paths;
    // Any filter hitting its limit means its bucket is short; tri-state takes worst (partial > unknown > complete)
    const worst = (values) => values.includes('partial') ? 'partial' : values.includes('unknown') ? 'unknown' : 'complete';
    const completeness = worst([scan.completeness, orphanScan.completeness, brokenScan.completeness, taglessScan.completeness]);
    // Do not use `path.resolve(n.absPath || n.path)`: when absPath is missing, relative path resolves against process cwd and keys break.
    const byAbs = new Map(notes.map((n) => [n.absPath ? path.resolve(n.absPath) : path.resolve(cfg.notebook, n.path), n]));
    const byPath = new Map(notes.map((n) => [n.path, n]));
    const bucket = (absPaths, max = MAX_ITEMS) => {
        const items = absPaths
            .map((abs) => byAbs.get(path.resolve(abs)))
            .filter((n) => Boolean(n))
            .sort((a, b) => a.path.localeCompare(b.path))
            .slice(0, max)
            .map((n) => ({ title: n.title, path: n.path }));
        return { total: absPaths.length, items };
    };
    // `zk graph` snippetStart is a UTF-8 byte offset: compute Links section in bytes too so they compare directly.
    // Only reads source files with one-way edges (single digits in current vault), not every note.
    const sectionCache = new Map();
    const linksSection = (rel) => {
        if (sectionCache.has(rel))
            return sectionCache.get(rel) ?? null;
        let text = '';
        try {
            text = fs.readFileSync(path.resolve(cfg.notebook, rel), 'utf8');
        }
        catch {
            sectionCache.set(rel, null);
            return null;
        }
        const head = /^##[ \t]+(?:Links|\u94fe\u63a5)[ \t]*\r?$/m.exec(text);
        if (!head) {
            sectionCache.set(rel, null);
            return null;
        }
        const after = head.index + head[0].length;
        const next = /^#{1,2}[ \t]+\S/m.exec(text.slice(after));
        const endChar = next ? after + next.index : text.length;
        const section = {
            start: Buffer.byteLength(text.slice(0, head.index), 'utf8'),
            end: Buffer.byteLength(text.slice(0, endChar), 'utf8'),
        };
        sectionCache.set(rel, section);
        return section;
    };
    const whereOf = (rel, starts) => {
        const section = linksSection(rel);
        if (!section)
            return 'body';
        return starts.some((s) => s >= section.start && s < section.end) ? 'links' : 'body';
    };
    // ── One-way links: one full graph on small libraries; per-note queries on large ones ──
    // Full graph on 10k / 1 link takes 26–31 s / 17 MB; 2–5 links exceed the 60 s timeout;
    // per-note backlinks already use `backlinksOf`, and lint takes the same path above budget.
    const sourceTextCache = new Map();
    const sourceText = (rel) => {
        const cached = sourceTextCache.get(rel);
        if (cached !== undefined)
            return cached;
        let text = '';
        try {
            text = fs.readFileSync(path.resolve(cfg.notebook, rel), 'utf8');
        }
        catch {
            text = '';
        }
        sourceTextCache.set(rel, text);
        return text;
    };
    /** Per-note queries have no snippetStart: scan source file to tell Links section vs body */
    const linkWhereOf = (sourceRel, targetRel) => {
        const text = sourceText(sourceRel);
        if (!text)
            return 'body';
        const keys = new Set([targetRel, targetRel.replace(/\.md$/i, ''), path.basename(targetRel, path.extname(targetRel)), byPath.get(targetRel)?.title ?? '']
            .map((k) => normalizeTitle(k))
            .filter(Boolean));
        const head = /^##[ \t]+(?:Links|\u94fe\u63a5)[ \t]*\r?$/m.exec(text);
        let start = -1;
        let end = -1;
        if (head) {
            start = head.index + head[0].length;
            const next = /^#{1,2}[ \t]+\S/m.exec(text.slice(start));
            end = next ? start + next.index : text.length;
        }
        for (const m of text.matchAll(WIKI_LINK)) {
            if (!keys.has(normalizeTitle(String(m[1] ?? ''))))
                continue;
            const at = m.index ?? 0;
            if (start >= 0 && at >= start && at < end)
                return 'links';
        }
        return 'body';
    };
    /**
     * Large-library one-way links: zk first gives targets missing backlinks (one `--missing-backlink`),
     * then per target `--link-to` gets sources and per source `--linked-by` checks backlinks (cached).
     * Cost grows with problem count, not library size; hitting a limit reports partial, never silently underreports.
     */
    const oneWayByQueries = async () => {
        let left = MAX_ONE_WAY_QUERIES;
        const spend = () => (left > 0 ? ((left -= 1), true) : false);
        const missing = await scanNotesWithFlag(cfg, '--missing-backlink', signal);
        let truncated = missing.completeness !== 'complete';
        const targets = missing.paths
            .map((abs) => path.relative(cfg.notebook, abs).split(path.sep).join('/'))
            .filter((rel) => byPath.has(rel) && !isDaily(path.resolve(cfg.notebook, rel)))
            .sort((a, b) => a.localeCompare(b));
        const capped = targets.slice(0, MAX_ONE_WAY_TARGETS);
        if (targets.length > capped.length)
            truncated = true;
        const rows = [];
        for (const target of capped) {
            if (!spend()) {
                truncated = true;
                break;
            }
            const back = await backlinksOf(cfg, target, { limit: MAX_SCAN }, signal);
            if (back.truncated)
                truncated = true;
            if (!back.notes.length)
                continue;
            if (!spend()) {
                truncated = true;
                break;
            }
            // Backlink direction is T → S: fetch target's own outlinks and see whether it links back to sources
            const linked = await outlinksOf(cfg, target, { limit: MAX_SCAN }, signal);
            if (linked.truncated)
                truncated = true;
            const outs = new Set(linked.notes.map((n) => n.path));
            const from = [];
            for (const note of back.notes) {
                if (note.path === target || isDaily(path.resolve(cfg.notebook, note.path)))
                    continue;
                if (outs.has(note.path))
                    continue;
                from.push({ path: note.path, where: linkWhereOf(note.path, target) });
            }
            if (from.length)
                rows.push({ target, from: from.sort((a, b) => a.path.localeCompare(b.path)) });
        }
        return { rows, truncated };
    };
    // Budget comes from config (settings-tunable); opts.graphBudget is test override only
    const graphBudget = Math.max(0, Math.trunc(opts.graphBudget ?? cfg.graphBudgetNotes ?? GRAPH_BUDGET_NOTES));
    const oneWayRows = [];
    let oneWayTruncated = false;
    let oneWayCompleteness = 'complete';
    if (notes.length <= graphBudget) {
        const graph = await graphEdges(cfg, signal);
        oneWayTruncated = graph.truncated;
        oneWayCompleteness = graph.completeness;
        // Graph paths are notebook-relative: join to absolute before checking daily (isDaily takes absolute paths)
        for (const row of oneWayLinks(graph.edges, notes, (p) => isDaily(path.resolve(cfg.notebook, p)))) {
            oneWayRows.push({
                target: row.target,
                from: row.from.map((s) => ({ path: s.path, where: whereOf(s.path, s.snippetStarts) })),
            });
        }
    }
    else {
        const scanned = await oneWayByQueries();
        oneWayRows.push(...scanned.rows);
        oneWayTruncated = scanned.truncated;
        oneWayCompleteness = scanned.truncated ? 'partial' : 'complete';
    }
    const linksOnly = opts.linksOnly === true;
    const includeProvenance = opts.includeProvenance === true;
    const oneWayMax = Math.min(500, Math.max(1, Math.trunc(opts.oneWayMax ?? MAX_ITEMS)));
    /** Provenance links: cross-type edges between concept and source (same type excluded; pattern / entity excluded) */
    const provenanceOf = (fromPath, toPath) => {
        const from = byPath.get(fromPath)?.type;
        const to = byPath.get(toPath)?.type;
        return (from === 'concept' ? to === 'source' : from === 'source' ? to === 'concept' : false);
    };
    const oneWayItems = [];
    const typeCounts = new Map();
    let oneWayEdges = 0;
    let bodyOnly = 0;
    let provenanceEdges = 0;
    let provenanceTargets = 0;
    for (const row of oneWayRows) {
        // Targets exclude journals too: ordinary notes linking to a journal ("today I did X") is also a normal direction;
        // requiring journals to link back to every mentioned note is the same problem as requiring notes to link back to journals.
        if (isDaily(path.resolve(cfg.notebook, row.target)))
            continue;
        const target = byPath.get(row.target);
        if (!target)
            continue;
        const all = [];
        const links = [];
        const body = [];
        for (const source of row.from) {
            all.push(source.path);
            if (source.where === 'links')
                links.push(source.path);
            else
                body.push(source.path);
        }
        // bodyOnly always counts all body edges: hidden when linksOnly, but callers need to know how many
        bodyOnly += body.length;
        if (linksOnly && links.length === 0)
            continue;
        const counted = linksOnly ? links : all;
        const provenance = counted.filter((s) => provenanceOf(s, row.target));
        const actionable = counted.filter((s) => !provenanceOf(s, row.target));
        for (const source of counted) {
            const key = `${byPath.get(source)?.type || '-'}→${target.type || '-'}`;
            const rowCount = typeCounts.get(key) ?? { from: byPath.get(source)?.type || '-', to: target.type || '-', edges: 0 };
            rowCount.edges += 1;
            typeCounts.set(key, rowCount);
        }
        provenanceEdges += provenance.length;
        if (provenance.length > 0 && actionable.length === 0)
            provenanceTargets += 1;
        const from = includeProvenance ? counted : actionable;
        if (from.length === 0)
            continue;
        oneWayEdges += from.length;
        oneWayItems.push({
            title: target.title,
            path: target.path,
            from,
            where: linksOnly ? 'links' : links.length === 0 ? 'body' : body.length === 0 ? 'links' : 'mixed',
        });
    }
    oneWayItems.sort((a, b) => a.path.localeCompare(b.path));
    const oneWayBucket = {
        total: oneWayItems.length,
        edges: oneWayEdges,
        bodyOnly,
        linksOnly,
        provenance: { targets: provenanceTargets, edges: provenanceEdges },
        includeProvenance,
        byType: [...typeCounts.values()].sort((a, b) => b.edges - a.edges || a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
        edgesTruncated: oneWayTruncated,
        itemsTruncated: oneWayItems.length > oneWayMax,
        completeness: oneWayCompleteness,
        items: oneWayItems.slice(0, oneWayMax),
    };
    const parseErrors = parseErrorWarnings(cfg, warnings);
    const scanTruncated = completeness !== 'complete';
    const staleNotes = notes
        .map((n) => ({ note: n, at: Date.parse(n.modified) }))
        .filter((x) => Number.isFinite(x.at) && x.at < cutoff)
        .sort((a, b) => a.at - b.at);
    const stale = {
        total: staleNotes.length,
        items: staleNotes.slice(0, MAX_ITEMS).map((x) => ({
            title: x.note.title,
            path: x.note.path,
            modified: localDate(x.note.modified),
        })),
    };
    // Journals excluded from next two: titles are dates (similarity inevitably high) and count grows daily
    // (a year of journals pushes any vault past 150 though it holds only dozens of knowledge notes).
    const nonDaily = notes.filter((n) => !isDaily(path.resolve(cfg.notebook, n.path)));
    return {
        notebook: cfg.notebook,
        notes: notes.length,
        // Read-only count: journals are date-named with naturally stable paths, excluded; old notes lacking id expected, never backfilled
        missingId: nonDaily.filter((n) => !n.id).length,
        truncated: scanTruncated,
        completeness,
        scanLimit: scan.limit,
        staleDays,
        parseErrors: { total: parseErrors.length, items: parseErrors.slice(0, MAX_ITEMS) },
        orphans: bucket(orphanAbs.filter((abs) => !isDaily(abs))),
        brokenLinks: bucket(brokenAbs),
        stale,
        tagless: bucket(taglessAbs.filter((abs) => !isDaily(abs))),
        oneWayLinks: oneWayBucket,
        duplicateTitles: duplicateTitles(notes),
        // Journals are daily with date titles: comparing them yields only false positives (see similarTitles comment)
        similarTitles: similarTitles(nonDaily, scanTruncated),
        memoryLinks: memoryLinkIssues(cfg, notes, { staleDays, now, completeness: scan.completeness }),
        incomplete: cfg.structure === 'layered'
            ? incompleteFrontmatter(cfg, notes, (rel) => isDaily(path.resolve(cfg.notebook, rel)), scanTruncated)
            : { total: 0, truncated: false, byField: { type: 0, status: 0, authority: 0 }, items: [] },
        tags: tagHygiene(notes),
        template: templateStatus(cfg),
        persona: personaStatus(cfg),
        timeline: timelineStatus(cfg, now),
        // Template shells (`## Content` empty while body wrote under another `##`): body-reading bucket, non-journal only;
        // report limit / skipped counts truthfully, never treat "not read" as "no issue"
        emptySections: emptySectionStatus(cfg, notes, isDaily),
        bodyTags: bodyTagStatus(cfg, notes, isDaily),
        // 150 non-journal notes is where search starts getting blurry: hint only, do not generate a static index (goes stale and needs an owner)
        indexHint: nonDaily.length >= 150 && !fs.existsSync(path.join(cfg.notebook, 'INDEX.md')),
        index: indexStatus(cfg, nonDaily, now),
        // Computed last: earlier read commands already flushed pending dirty state; what remains is "could not refresh / external edit"
        indexLag: indexLagHint(cfg) ?? '',
    };
}
