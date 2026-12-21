/**
 * Memory injection: read AGENTS.md / USER.md / MEMORY.md from the vault root,
 * truncate by `memoryBudgetWords`, and render text that can be injected into the system prompt.
 * Also reads DREAMS.md's "last dream" line (not part of the body, not budgeted) for a mechanical weekly reminder.
 * The persona layer (PERSONA.md) is injected as a separate segment, always before memory, never truncated;
 * over the cap only warns; missing file = not enabled, 0.9 vaults stay byte-identical.
 *
 * Hard rules:
 *   · Budget is the **total payload**, not just MEMORY.md;
 *   · Splitting degrades in three levels: `##` sections → top-level list items → blank-line paragraphs. With only `##`,
 *     `# Memory` + bullet points (the most common shape) produces no sections and budget would stop working entirely;
 *   · Truncation order is purely mechanical: first drop the **oldest dated** entry in MEMORY (if none dated, tail entry),
 *     then drop trailing sections of USER, finally keep only the first section of each; AGENTS.md is hard rules, never
 *     truncated (over budget alone only warns);
 *   · Retired entries (`- [superseded ...]`) stay on disk but are omitted from injection — retired by convention and
 *     should not consume budget. Active entries with a confirmed superseded source path are blocked as well;
 *   · Dropped paragraphs leave a **table of contents** (paragraph titles, counted in budget) so the agent can fetch
 *     bodies with native read — choosing which to read is the agent's job; the plugin only moves titles, never guesses relevance;
 *   · CJK counts as "1 word / 2 chars" — whitespace splitting severely underestimates CJK and makes budgets decorative.
 *
 * One more observability rule: truncation reports not only "how much was cut" but "who ate it" —
 * otherwise users see MEMORY never taking effect and suspect injection is not mounted (see AGENTS attribution in notice).
 *
 * Any file read failure is treated as "file absent": old vaults without these files still work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DREAM_INTERVAL_DAYS, daysSinceDream, lastDreamDate } from './dream.js';
import { fenceMask } from './fence.js';
import { fileStamp } from './file-stamp.js';
import { entryDate, isRetiredEntry, memoryFormatDebt, memoryOrderDebt, omitMemoryEntries, splitMemoryEntries } from './memory-format.js';
import { supersededWikiPath, wikiLinkTargets } from './wikilink.js';
import { templateVersionOf } from './agents-template.js';
import { hasRecallSignal, lastRecallOf, readRecallSignal } from './recall-signal.js';
import { PERSONA_META_FILES, MEMORY_META_FILES } from './meta.js';
/** The three priority-ordered meta files at vault root (defined in lib/meta.ts; local alias only) */
export const META_FILES = MEMORY_META_FILES;
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g;
/** Shared by doctor / settings: `AGENTS 193 · USER 30 · MEMORY 22 (was 82) (retired 10)`.
 *  "was X" reflects truncation only (retired already subtracted); retired entries are kept on disk and omitted,
 *  listed in their own parentheses — never mixed into one number. */
export function formatFileShares(files, tocWords = 0) {
    const parts = files
        .filter((f) => f.present || f.retiredWords > 0)
        .map((f) => {
        const label = f.name.replace(/\.md$/i, '');
        const kept = Math.max(0, f.originalWords - f.retiredWords - (f.blockedWords ?? 0));
        const truncated = kept > f.words ? ` (was ${kept})` : '';
        const retired = f.retiredWords > 0 ? ` (retired ${f.retiredWords})` : '';
        const blocked = f.blockedWords ? ` (blocked ${f.blockedWords})` : '';
        return `${label} ${f.words}${truncated}${retired}${blocked}`;
    });
    if (tocWords > 0)
        parts.push(`TOC ${tocWords}`);
    return parts.join(' · ');
}
/** Word count: CJK counts 2 chars = 1 word, everything else splits on whitespace */
export function countWords(text) {
    if (!text)
        return 0;
    const cjk = (text.match(CJK) ?? []).length;
    const latin = text.replace(CJK, ' ').split(/\s+/).filter(Boolean).length;
    return Math.ceil(cjk / 2) + latin;
}
/** Max TOC entries: beyond this just say "N more", so TOC does not eat the budget */
const TOC_MAX = 5;
/** Max length per TOC title (an entry may be a whole conclusion sentence) */
const TOC_TITLE_MAX = 40;
/** Echo usage at this fraction of budget: waiting until truncation is already the worst moment */
const MEMORY_NEAR_RATIO = 0.8;
/** Level-2 sections (original split rule) */
const SECTION = /^##\s+/;
/** Top-level list item; indented sub-items are continuation, not new entries */
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+/;
function finishSplit(head, sections, mode) {
    return {
        head: head.join('\n').trim(),
        sections: sections.map((s) => s.join('\n').trim()).filter(Boolean),
        mode,
    };
}
/** Split by top-level list items: indented continuations belong to previous item; `- ` in fences ignored (shared with 1b / single-section degrade) */
function splitItems(lines) {
    const head = [];
    const items = [];
    let current = null;
    const fenced = fenceMask(lines);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (!fenced[i] && LIST_ITEM.test(line)) {
            if (current)
                items.push(current);
            current = [line];
        }
        else if (current) {
            current.push(line);
        }
        else {
            head.push(line);
        }
    }
    if (current)
        items.push(current);
    return { head, items };
}
/**
 * Split one section one level deeper: section title folds into head (never dropped), body splits by top-level list items;
 * fewer than two items stays unchanged — a single item has no drop granularity, leave it to the "over budget" report.
 * Both initial split and "dropped down to one section" use this function so both paths have the same shape.
 */
function degradeSingleSection(split) {
    if (split.mode !== 'sections' || split.sections.length !== 1)
        return null;
    const [title, ...rest] = split.sections[0].split('\n');
    const inner = splitItems(rest);
    if (inner.items.length < 2)
        return null;
    const head = [split.head, title, inner.head.join('\n').trim()].filter(Boolean).join('\n\n');
    return finishSplit([head], inner.items, 'items');
}
/**
 * Three-level split degradation: `##` sections → top-level list items → blank-line paragraphs.
 * With only `##`, shapes like "`# Memory` + bullet list" yield no sections, the drop loop never runs, and budget
 * is completely ineffective (real vaults of 880 / 449 / 895 words had this shape). Degradation only affects over-budget
 * vaults: within budget, nothing from this function is used to rewrite anything.
 *
 * All three levels skip fenced lines — `- ` or blank lines inside code blocks are not droppable entries.
 */
function splitSections(body) {
    const lines = String(body ?? '').split('\n');
    const fenced = fenceMask(lines);
    // 1a) `##` sections
    const head = [];
    const sections = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (!fenced[i] && SECTION.test(line))
            sections.push([line]);
        else if (sections.length > 0)
            sections[sections.length - 1].push(line);
        else
            head.push(line);
    }
    if (sections.length > 0) {
        const split = finishSplit(head, sections, 'sections');
        // With one section, go one level deeper: `## Conclusions` + a list of `- conclusion` is the most common shape;
        // without degrading, the drop loop never runs and the whole file bypasses budget.
        return split.sections.length === 1 ? degradeSingleSection(split) ?? split : split;
    }
    // 1b) Top-level list items: `# Title` + several `- conclusion` lines is the most common MEMORY.md shape.
    // Require at least two: one item looks more like a prose bullet; leave it to paragraph splitting so it never stalls.
    const flat = splitItems(lines);
    if (flat.items.length >= 2)
        return finishSplit(flat.head, flat.items, 'items');
    // 1c) Blank-line paragraphs: even pure prose can drop by paragraph. First paragraph is head (usually title / intro), always kept.
    const paragraphs = [];
    let para = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (!fenced[i] && !line.trim()) {
            if (para)
                paragraphs.push(para);
            para = null;
            continue;
        }
        if (!para)
            para = [line];
        else
            para.push(line);
    }
    if (para)
        paragraphs.push(para);
    const [first, ...rest] = paragraphs;
    return finishSplit(first ?? [], rest, 'paragraphs');
}
function joinSections(split) {
    return [split.head, ...split.sections].filter(Boolean).join('\n\n');
}
/** Keep only the first section (preamble + first split piece).
 *  For single-section shapes splitSections already degraded to items, so "first section" is title + first item —
 *  otherwise this fallback would still keep the whole file and truncate nothing. */
function firstSection(body) {
    const split = splitSections(body);
    return joinSections({ head: split.head, sections: split.sections.slice(0, 1), mode: split.mode });
}
/**
 * Next entry to drop: when a date parses, choose the **oldest** (same date: later position first);
 * when no date parses return null — caller falls back to dropping from tail, old behavior unchanged.
 *
 * Why date instead of position: convention says "new conclusions at top", but nobody guarantees compliance;
 * dropping by position would delete the newest conclusion first, which is exactly what should stay.
 *
 * Same-day tiebreak (M4, same set as `memoryCapacity` dropCandidates): with recall signal on (15.2) and entries
 * carrying "last recall time", same-day ties drop the **least recently recalled** first; otherwise later position first.
 * With only split passed, behavior is byte-identical to 0.9 — changes affect only users who explicitly enable the signal,
 * and their `zk_context` preview (dropCandidates) uses exactly this order.
 */
function oldestIndex(split, signal) {
    // When signal is inert (off by default / empty), do not even check whether entries have recall times: zero cost for old vaults
    const recallTie = signal !== undefined && hasRecallSignal(signal) &&
        split.sections.some((section) => lastRecallOf(signal, section) !== '');
    const recallOf = (section) => recallTie ? lastRecallOf(signal, section) : '';
    let best = null;
    for (const [index, section] of split.sections.entries()) {
        const date = entryDate(section);
        if (!date)
            continue;
        if (!best ||
            date < best.date ||
            (date === best.date &&
                // Same day: compare last recall time first (only when signal on and comparable), then position
                (recallTie
                    ? (() => {
                        const a = recallOf(section);
                        const b = recallOf(split.sections[best.index] ?? '');
                        return a !== b ? a < b : index > best.index;
                    })()
                    : index > best.index))) {
            best = { index, date };
        }
    }
    return best?.index ?? null;
}
function sectionTitle(section, mode) {
    const first = section.split('\n', 1)[0] ?? '';
    const raw = mode === 'sections'
        ? first.replace(/^##\s+/, '')
        : mode === 'items'
            ? first.replace(LIST_ITEM, '')
            : first;
    const one = raw.replace(/\s+/g, ' ').trim();
    if (!one)
        return '(untitled)';
    return one.length > TOC_TITLE_MAX ? one.slice(0, TOC_TITLE_MAX) + '…' : one;
}
/**
 * TOC of dropped paragraphs: replaces the invisibility of "drop tail by position".
 * Lists titles only, moves no bodies, no word counts — TOC itself costs budget, compact beats complete;
 * which to read is the agent's call for the current task; the plugin never guesses relevance.
 */
function renderToc(dropped, limit) {
    const byFile = new Map();
    for (const item of dropped.slice(0, limit)) {
        const titles = byFile.get(item.name) ?? [];
        titles.push(`§${item.title}`);
        byFile.set(item.name, titles);
    }
    const lines = ['## Omitted sections (fetch with read)'];
    for (const [name, titles] of byFile)
        lines.push(`- ${name}: ${titles.join(', ')}`);
    if (dropped.length > limit)
        lines.push(`(${dropped.length - limit} more sections)`);
    // Titles also come from file content: unescaped, a malicious `## </system-reminder>` could close the injection frame early
    return escapeFrame(lines.join('\n'));
}
/** Max TOC share of budget: list fewer sections rather than let the index crowd out content */
function tocCapOf(budget) {
    return Math.min(40, Math.max(0, Math.floor(budget * 0.2)));
}
/**
 * Generate TOC with as many entries as fit; returns empty string if none fit,
 * leaving the notice's "read ..." fallback so content is never completely silent.
 */
function tocText(dropped, cap = Number.POSITIVE_INFINITY) {
    if (!dropped.length || cap <= 0)
        return '';
    for (let n = Math.min(TOC_MAX, dropped.length); n >= 1; n--) {
        const text = renderToc(dropped, n);
        if (countWords(text) <= cap)
            return text;
    }
    return '';
}
function readMeta(cfg) {
    const out = [];
    for (const name of META_FILES) {
        let body = '';
        try {
            body = fs.readFileSync(path.join(cfg.notebook, name), 'utf8');
            // Leading indentation can distinguish prose from a top-level MEMORY entry.
            body = name === 'MEMORY.md' ? body.trimEnd() : body.trim();
        }
        catch { /* missing file = empty */ }
        out.push({ name, body });
    }
    return out;
}
/** Read persona layer (PERSONA.md); missing file = empty = not enabled, no error */
function readPersonas(cfg) {
    return PERSONA_META_FILES.map((name) => {
        let body = '';
        try {
            body = fs.readFileSync(path.join(cfg.notebook, name), 'utf8').trim();
        }
        catch { /* missing file = empty */ }
        return { name, body };
    });
}
function escapeFrame(text) {
    // File content must not close our own <system-reminder> frame early
    return text.replaceAll('</system-reminder>', '<\\/system-reminder>');
}
/** Payload frame: constants so final assembly and every word count share the same text (otherwise counts disagree) */
const FRAME_HEAD = '<system-reminder>\n' +
    'The content below is read by zdiary from the knowledge base root as long-term conventions and memory; working conventions belong in AGENTS.md, not MEMORY.md.\n\n';
const FRAME_TAIL = '\n</system-reminder>';
function frameText(body) {
    return FRAME_HEAD + body + FRAME_TAIL;
}
/**
 * "Last dream" reminder: DREAMS.md is not injected, but its header line drives the weekly rhythm.
 * Only date arithmetic (mechanical); consolidation itself is still done by the agent per AGENTS.md — no plugin timers.
 * Cold start: without DREAMS.md say "never consolidated", otherwise the rhythm never activates on vaults that never ran zk_dream.
 * Whether to remind is decided by the caller by "has AGENTS.md": vaults not adopting these conventions should not be nagged every step.
 */
function dreamNote(cfg) {
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'DREAMS.md'), 'utf8');
    }
    catch {
        body = '';
    }
    if (!body.trim())
        return 'Dream: never consolidated — run zk_dream once, then write "Last dream: YYYY-MM-DD" into DREAMS.md';
    const last = lastDreamDate(body);
    if (!last)
        return 'Dream: DREAMS.md has no "Last dream: YYYY-MM-DD"; cannot tell whether it is due';
    const days = daysSinceDream(last);
    if (days === null)
        return 'Dream: DREAMS.md "Last dream" is not a valid date';
    const gap = Math.max(0, days);
    const ago = gap === 0 ? 'today' : `${gap} day${gap === 1 ? '' : 's'} ago`;
    if (gap < DREAM_INTERVAL_DAYS)
        return `Dream: last ${last} (${ago}), not yet ${DREAM_INTERVAL_DAYS} days`;
    return `Dream: last ${last} (${ago}), ${DREAM_INTERVAL_DAYS} days reached — zk_lint → zk_dream → write DREAMS.md and update this line`;
}
/** Cache only recent vaults: one process may serve multiple workspaces (each its own notebook) */
const PAYLOAD_CACHE_MAX = 8;
const payloadCache = new Map();
/** DREAMS.md is not in the body, but "last dream N days ago" is part of the payload — changes must recompute */
const STAMPED_FILES = [...PERSONA_META_FILES, ...META_FILES, 'DREAMS.md'];
function payloadKeyOf(cfg) {
    const stamps = STAMPED_FILES.map((name) => `${name}=${fileStamp(path.join(cfg.notebook, name))}`).join('|');
    // Dream reminder changes by local calendar day ("3 days ago" → "4 days ago"): invalidate by date even if files unchanged
    const now = new Date();
    const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    // Every budget affecting this payload must be in the key: config changes write no files, a missing key returns stale payload.
    return `${cfg.notebook}|${cfg.archiveDir}|${cfg.memoryBudgetWords}|${cfg.personaBudgetWords}|${day}|${stamps}`;
}
/**
 * Build the injection payload. Pure file reads, no zk, no mkdir: returns empty payload if notebook does not exist.
 *
 * The host attaches this to the system prompt's text function — **re-evaluated every step**. So there is a
 * fingerprint-invalidated cache: unchanged files (the common consecutive-step case) reuse the payload without
 * rereading or recounting; editing MEMORY.md is visible on the next evaluation.
 *
 * Source paths are also stamped: a note can be replaced or superseded without touching MEMORY.md.
 * @returns payload; `text === ''` means nothing to inject
 */
export function buildMemoryPayload(cfg) {
    const key = payloadKeyOf(cfg);
    const hit = payloadCache.get(key);
    if (hit && [...hit.sources].every(([file, stamp]) => fileStamp(file) === stamp))
        return hit.payload;
    const sources = new Map();
    const payload = computePayload(cfg, (file) => {
        if (!sources.has(file))
            sources.set(file, fileStamp(file));
    });
    if (!hit && payloadCache.size >= PAYLOAD_CACHE_MAX) {
        const oldest = payloadCache.keys().next().value;
        if (oldest !== undefined)
            payloadCache.delete(oldest);
    }
    payloadCache.set(key, { payload, sources });
    return payload;
}
function eligibleMemory(cfg, body, observeSource) {
    let retired = 0;
    const blocked = [];
    const filtered = omitMemoryEntries(body, (entry) => {
        if (isRetiredEntry(entry)) {
            retired += 1;
            return true;
        }
        if (!wikiLinkTargets(entry).some((target) => supersededWikiPath(cfg, target, observeSource)))
            return false;
        blocked.push(entry);
        return true;
    });
    return { body: filtered.count ? filtered.body : body, retired, blocked };
}
/** Actual computation (uncached). Word counts computed once: truncation modifies only `original` copies; original counts stay here. */
function computePayload(cfg, observeSource) {
    const budget = cfg.memoryBudgetWords;
    const files = readMeta(cfg);
    // Original disk text: alignment point for files[].originalWords and memory page; retired entries included
    const diskWords = new Map(files.map((f) => [f.name, countWords(f.body)]));
    const original = new Map(files.map((f) => [f.name, f.body]));
    // Omit retired and blocked entries before budgeting so neither bodies nor TOC titles can resurface.
    const { body: eligibleBody, retired, blocked } = eligibleMemory(cfg, original.get('MEMORY.md') ?? '', observeSource);
    original.set('MEMORY.md', eligibleBody);
    // Budget truncation does not count retired or blocked entries.
    const contentWords = new Map(files.map((f) => [f.name, countWords(original.get(f.name) ?? '')]));
    // Truncation rewrites this count; contentWords keeps originals for truncatedWords and files
    const words = new Map(contentWords);
    const total = () => [...words.values()].reduce((a, b) => a + b, 0);
    // Pre-truncation MEMORY body (retired removed): count format debt before dropping
    const memorySource = original.get('MEMORY.md') ?? '';
    // Format debt (P1): counts of missing dates / sources. Report only, never fill — but surface in injection,
    // otherwise "evict by date" does nothing on undated old vaults while lint runs only weekly.
    const debt = memoryFormatDebt(memorySource);
    // Ordering debt: same pre-truncation body with retired removed; reports "new entry not at top / oldest tie" only, no file edits
    const orderDebt = memoryOrderDebt(memorySource);
    // Template version shared with memory page (reads first-line marker only, no lint): 0 = no marker or no AGENTS.md
    const agentsBody = original.get('AGENTS.md') ?? '';
    const templateVersion = agentsBody.trim() ? templateVersionOf(agentsBody) : 0;
    /** One line for format + ordering debt; empty string when no gaps. skipUndated avoids repeating the number already reported by "drop by position" */
    const debtNote = (skipUndated) => {
        const parts = [];
        if (!skipUndated && debt.undated > 0)
            parts.push(`${debt.undated} undated`);
        if (debt.unlinked > 0)
            parts.push(`${debt.unlinked} without sources`);
        if (orderDebt.outOfOrder > 0)
            parts.push(`${orderDebt.outOfOrder} new entries not at top`);
        if (orderDebt.oldestTies > 1)
            parts.push(`${orderDebt.oldestTies} tied for oldest`);
        return parts.length > 0 ? `MEMORY ${parts.join(' · ')}` : '';
    };
    // ── Mechanical truncation: oldest MEMORY entry → trailing USER sections → keep first section only ──
    // Dropped paragraphs leave a TOC (paragraph titles) so the agent can read them back for the current task.
    // TOC itself costs budget, so each drop accounts for it; TOC has a cap, so the loop always converges.
    const dropped = [];
    const tocCap = tocCapOf(budget);
    let fellBack = false;
    // 15.2 / M4: truncation and "preview who will be dropped" must use the same tiebreak keys. Read signal once,
    // pass to oldestIndex (same-day by last recall) — when off it is empty and oldestIndex uses the old path.
    const signal = cfg.recallSignal === true ? readRecallSignal(cfg) : undefined;
    for (const name of ['MEMORY.md', 'USER.md']) {
        if (total() + countWords(tocText(dropped, tocCap)) <= budget)
            break;
        // Pre-drop original: TOC sorts by position in original file, while drop order jumps around by oldest date;
        // worse, "sections → items" mixes two coordinate systems (section index / item index) into one order,
        // scrambling TOC order. Use the character offset in the original: sections and items share one coordinate system.
        const pristine = original.get(name) ?? '';
        let split = splitSections(pristine);
        const mine = [];
        const over = () => total() + countWords(tocText([...dropped, ...mine], tocCap)) > budget;
        // Re-evaluate shape each round: multiple sections drop whole sections first; with one section left and degradable,
        // freeze the title and keep dropping items — otherwise it stops there and that one section can still blow the budget.
        while (over()) {
            if (split.sections.length <= 1) {
                const deeper = degradeSingleSection(split);
                if (!deeper)
                    break;
                split = deeper;
                continue;
            }
            // MEMORY drops oldest by date; no parseable date (or USER) falls back to tail, matching 0.8.3 behavior
            let index = split.sections.length - 1;
            if (name === 'MEMORY.md') {
                const oldest = oldestIndex(split, signal);
                if (oldest === null)
                    fellBack = true;
                else
                    index = oldest;
            }
            const section = split.sections.splice(index, 1)[0];
            // Identical text (two identical entries) gets the same offset: ties keep drop order, good enough
            const at = pristine.indexOf(section);
            mine.push({ name, title: sectionTitle(section, split.mode), order: at < 0 ? Number.MAX_SAFE_INTEGER : at });
            const body = joinSections(split);
            original.set(name, body);
            words.set(name, countWords(body));
        }
        // Rebuild TOC in original file order, not drop order — TOC must match the file
        mine.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        dropped.push(...mine);
    }
    if (total() + countWords(tocText(dropped, tocCap)) > budget) {
        for (const name of ['USER.md', 'MEMORY.md']) {
            const body = firstSection(original.get(name) ?? '');
            original.set(name, body);
            words.set(name, countWords(body));
        }
    }
    // If TOC itself does not fit, omit it: otherwise "truncation" becomes another over-budget source
    const tocDraft = tocText(dropped, tocCap);
    const toc = dropped.length > 0 && total() + countWords(tocDraft) <= budget ? tocDraft : '';
    const present = files.filter((f) => (original.get(f.name) ?? '').length > 0);
    const bodies = present.map((f) => `## ${f.name}\n\n${escapeFrame(original.get(f.name) ?? '')}`);
    const keptWords = total();
    // Retired entries are not truncation: retired by convention, not squeezed out by budget
    const omittedNote = retired > 0 ? `Omitted ${retired} retired entr${retired === 1 ? 'y' : 'ies'} (see MEMORY.md)` : '';
    const blockedNote = blocked.length > 0 ? `Blocked ${blocked.length} stale MEMORY.md ${blocked.length === 1 ? 'entry' : 'entries'} (see zk-kit lint)` : '';
    // These notices cost words too.
    let finalWords = keptWords + countWords(toc) + countWords(omittedNote) + countWords(blockedNote);
    const contentSum = files.reduce((sum, f) => sum + (contentWords.get(f.name) ?? 0), 0);
    // Report "how much body was truncated", not net decrease: TOC also costs words; mixing makes it look like little was cut
    const truncatedWords = Math.max(0, contentSum - keptWords);
    // Retired entry words: kept on disk, omitted from injection — reported separately from truncation so "was X" reflects truncation only
    // Count blocked entries with the eligible body so CJK rounding still happens once per file.
    const activeWords = blocked.length ? countWords([eligibleBody, ...blocked].join('\n')) : (contentWords.get('MEMORY.md') ?? 0);
    const retiredWords = Math.max(0, (diskWords.get('MEMORY.md') ?? 0) - activeWords);
    const blockedWords = Math.max(0, activeWords - (contentWords.get('MEMORY.md') ?? 0));
    let memoryInner = '';
    if (bodies.length > 0 || blockedNote) {
        const notes = [];
        // Include format debt with truncation (P1): measure first, omit whole suffix if it does not fit — notices cost words too.
        // When "drop by position only" is already reported, skip the undated half so the same number is not repeated.
        if (truncatedWords > 0) {
            const suffix = debtNote(fellBack && debt.undated > 0);
            const append = suffix && finalWords + countWords(` · ${suffix}`) <= budget ? ` · ${suffix}` : '';
            notes.push(`Truncated ${truncatedWords} word${truncatedWords === 1 ? '' : 's'}${append}`);
        }
        if (omittedNote)
            notes.push(omittedNote);
        if (blockedNote)
            notes.push(blockedNote);
        // No dates at all means dropping by position: say so, do not let people think it was date-based
        // Use the in-memory format debt, not recounted here (retired inclusion would disagree)
        if (fellBack && truncatedWords > 0) {
            if (debt.undated > 0)
                notes.push(`MEMORY has ${debt.undated} undated entries; dropping by position only`);
        }
        // If TOC does not fit, leave at least a pointer; otherwise dropped paragraphs are invisible to the model
        if (!toc && dropped.length > 0) {
            const names = [...new Set(dropped.map((d) => d.name))];
            notes.push(`Read the other ${dropped.length} sections with read: ${names.map((n) => path.join(cfg.notebook, n)).join(' / ')}`);
        }
        // Attribution: AGENTS is never truncated, so name it when it eats most of the budget — otherwise "why does memory never apply" is unanswerable.
        // Only when actually truncated and total payload is within budget: if already over, "over budget" below already names AGENTS.
        const agentsWords = words.get('AGENTS.md') ?? 0;
        if (truncatedWords > 0 && finalWords <= budget && agentsWords * 2 > budget) {
            notes.push(`AGENTS.md uses ${agentsWords}/${budget} words and is never truncated, leaving only ${Math.max(0, budget - agentsWords)} words for USER / MEMORY`);
        }
        if (finalWords > budget) {
            // Over budget, name who can no longer be dropped: saying only "AGENTS is never truncated" hides MEMORY's entry-shape issue
            const stuck = [];
            if (agentsWords > 0)
                stuck.push(`AGENTS.md is hard rules and never truncated (${agentsWords} words)`);
            for (const name of ['MEMORY.md', 'USER.md']) {
                const left = words.get(name) ?? 0;
                if (left <= 0)
                    continue;
                const what = splitSections(original.get(name) ?? '').mode;
                stuck.push(`${name} ${left} word${left === 1 ? '' : 's'} (no more ${what === 'items' ? 'items' : what === 'paragraphs' ? 'paragraphs' : 'sections'} to drop)`);
            }
            notes.push(`Over budget: content ${finalWords} words exceeds ${budget}; ${stuck.join(', ')}`);
        }
        // Echo usage near limit: growth is continuous; waiting for the first truncation is already the worst moment.
        // This line counts in finalWords (otherwise "280/300" is false); if it does not fit, add nothing — better silent than
        // letting the notice fill the budget. Exclusive with "truncated / over budget".
        if (notes.length === 0 && budget > 0 && finalWords >= budget * MEMORY_NEAR_RATIO) {
            // Two passes: measure this line's own cost, add it to finalWords, then report final number —
            // otherwise it says "280/300" while injecting 285 words (notices cost words too).
            const cost = countWords(`Memory uses ${finalWords}/${budget} words (100%)`);
            if (finalWords + cost <= budget) {
                finalWords += cost;
                // Format debt follows usage (P1): measure the whole line; if it does not fit, add nothing,
                // never a half line like "MEMORY 9 undated" while dropping "3 without sources".
                const suffix = debtNote(false);
                const debtCost = suffix ? countWords(` · ${suffix}`) : 0;
                if (suffix && finalWords + debtCost <= budget) {
                    finalWords += debtCost;
                    notes.push(`Memory uses ${finalWords}/${budget} words (${Math.round((finalWords / budget) * 100)}%) · ${suffix}`);
                }
                else {
                    notes.push(`Memory uses ${finalWords}/${budget} words (${Math.round((finalWords / budget) * 100)}%)`);
                }
            }
        }
        const notice = notes.length > 0 ? `\n\n(Injection budget ${budget} words: ${notes.join('; ')})` : '';
        // Only vaults using these conventions (AGENTS.md at root) get the weekly reminder
        const dream = files.some((f) => f.name === 'AGENTS.md' && f.body.length > 0) ? dreamNote(cfg) : '';
        memoryInner =
            bodies.join('\n\n') +
                (toc ? `\n\n${toc}` : '') +
                (dream ? `\n\n(${dream})` : '') +
                notice;
    }
    // ── Persona segment (role): always injected, before memory, never truncated ──
    // Over budget only warns, never silently drops.
    // No persona file = not enabled: not one extra word.
    const personaBudget = cfg.personaBudgetWords;
    const personas = readPersonas(cfg);
    const personaBodies = personas.filter((f) => f.body.length > 0);
    const personaBodyText = personaBodies.map((f) => `## ${f.name}\n\n${escapeFrame(f.body)}`).join('\n\n');
    // Budget counts body only (including file heading), never notices — otherwise "used / over" changes with notice length
    const personaContentWords = countWords(personaBodyText);
    const personaOver = personaBodies.length > 0 && personaContentWords > personaBudget;
    const personaNotes = [];
    if (personaOver) {
        personaNotes.push(`Persona cap ${personaBudget} words: used ${personaContentWords}, over by ${personaContentWords - personaBudget} (persona is never truncated)`);
    }
    const personaText = personaBodyText + (personaNotes.length > 0 ? `\n\n(${personaNotes.join('; ')})` : '');
    const personaWords = countWords(personaText);
    let text = '';
    if (memoryInner || personaText) {
        text = frameText((personaText ? personaText + '\n\n' : '') + memoryInner);
    }
    // Total actually received and overhead: same source as memoryUsage payload preview
    const totalWords = countWords(text);
    const payload = {
        text,
        words: finalWords,
        budget,
        ratio: budget > 0 ? Math.round((finalWords / budget) * 100) / 100 : 0,
        truncatedWords,
        retiredWords,
        retiredEntries: retired,
        ...(blocked.length ? { blockedEntries: blocked.length } : {}),
        tocWords: countWords(toc),
        formatDebt: debt,
        orderDebt,
        templateVersion,
        files: files.map((f) => ({
            name: f.name,
            present: f.body.trim().length > 0,
            words: words.get(f.name) ?? 0,
            // files[].body is always original file content (truncation only changes original copies); retired entries count in original
            originalWords: diskWords.get(f.name) ?? 0,
            retiredWords: f.name === 'MEMORY.md' ? retiredWords : 0,
            ...(f.name === 'MEMORY.md' && blocked.length ? { blockedWords } : {}),
        })),
        persona: {
            present: personaBodies.length > 0,
            contentWords: personaContentWords,
            words: personaWords,
            noticeWords: Math.max(0, personaWords - personaContentWords),
            budget: personaBudget,
            overBudget: personaOver,
            overWords: Math.max(0, personaContentWords - personaBudget),
            files: personas.map((f) => ({ name: f.name, present: f.body.length > 0, words: countWords(f.body) })),
        },
        totalWords,
        overheadWords: Math.max(0, totalWords - personaContentWords - finalWords),
    };
    return payload;
}
/**
 * Memory usage. Just a projection of `buildMemoryPayload` — no reread, no recount,
 * otherwise it becomes a third counting rule and doctor / settings / dream eventually disagree.
 */
export function memoryUsage(cfg) {
    const payload = buildMemoryPayload(cfg);
    return {
        words: payload.words,
        personaWords: payload.persona.words,
        totalWords: payload.totalWords,
        budget: payload.budget,
        // Persona is a separate layer: its whole segment (including notices) must not count against memory budget, or dream misreports headroom
        headroom: payload.budget - (payload.totalWords - payload.persona.words),
        undated: payload.formatDebt.undated,
        unlinked: payload.formatDebt.unlinked,
        retired: payload.retiredEntries,
        files: payload.files,
    };
}
/**
 * Whether "same-day tiebreak by last recall" applies: recall signal on (15.2) and some entry has a recall time.
 * With only signal passed, behavior is byte-identical to 0.9 — changes affect only users explicitly enabling signal.
 */
export function recallTieOf(rows, signal) {
    return signal !== undefined && hasRecallSignal(signal) &&
        rows.some((row) => lastRecallOf(signal, row.entry) !== '');
}
/**
 * Live-entry eviction order (same tiebreak keys as oldestIndex in injection truncation):
 * dated oldest first; same date drops least recently recalled first (when signal on and comparable),
 * otherwise later position first; undated falls back to tail (also later position first). Input untouched; returns new array.
 */
export function evictionOrderOf(rows, signal) {
    const recallTie = recallTieOf(rows, signal);
    const active = recallTie ? signal : null;
    const recallOf = (row) => active ? lastRecallOf(active, row.entry) : '';
    return [...rows].sort((a, b) => {
        if (a.date && b.date) {
            if (a.date !== b.date)
                return a.date < b.date ? -1 : 1;
            // Least recently recalled dropped first; with no signal on either side, original position tiebreak applies
            if (active) {
                const la = recallOf(a), lb = recallOf(b);
                if (la !== lb)
                    return la < lb ? -1 : 1;
            }
            return b.index - a.index;
        }
        if (a.date)
            return -1;
        if (b.date)
            return 1;
        return b.index - a.index;
    });
}
/** Entry first-line summary (for dropCandidates.title): collapse whitespace, truncate to max chars */
export function memoryEntryTitle(entry, max = TOC_TITLE_MAX) {
    const one = String(entry.split('\n', 1)[0] ?? '').replace(/\s+/g, ' ').trim();
    const title = one.length > max ? one.slice(0, max) + '…' : one;
    return title || '(untitled)';
}
/**
 * Capacity snapshot "before editing MEMORY": projection of `buildMemoryPayload` / `memoryUsage`, no new counting rule;
 * entry parsing reuses `splitMemoryEntries` / `entryDate` / `isRetiredEntry`, same as truncation and `zk_lint`.
 * Read-only: no zk, no file writes. Same-day ties use same keys as actual truncation: with recall signal on,
 * by last recall time (least recently recalled dropped first), otherwise later position — preview and actual never diverge.
 */
export function memoryCapacity(cfg, opts = {}) {
    // 15.2: off by default / no recall records changes nothing (suggestion text also keeps "by position")
    const signal = readRecallSignal(cfg);
    const payload = buildMemoryPayload(cfg);
    const usage = memoryUsage(cfg);
    const extraWords = typeof opts.extraWords === 'number' && Number.isFinite(opts.extraWords)
        ? Math.max(0, Math.trunc(opts.extraWords))
        : countWords(String(opts.proposedEntry ?? ''));
    const wouldTruncate = extraWords > usage.headroom;
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8');
    }
    catch { /* missing file = empty */ }
    const { body: eligibleBody, retired } = eligibleMemory(cfg, body);
    const debt = memoryFormatDebt(eligibleBody);
    const orderDebt = memoryOrderDebt(eligibleBody);
    const entries = splitMemoryEntries(eligibleBody)
        .map((entry, index) => ({ entry, index, date: entryDate(entry) }));
    // Oldest date / tie count use the single rule (same memoryOrderDebt as injection hints, memory page, zk_lint),
    // so "N entries share a date" agrees between zk_context and weekly lint
    const oldestDate = orderDebt.oldestDate;
    const sameDateCount = orderDebt.oldestTies;
    // 15.2: only enable the "last recall time" secondary key when entries actually carry recall signal; otherwise even text stays unchanged
    // (sort implementation is evictionOrderOf above; do not copy the comparator here)
    const recallTie = recallTieOf(entries, signal);
    const order = evictionOrderOf(entries, signal);
    const dropCandidates = order.slice(0, 5).map(({ entry, date }) => ({
        title: memoryEntryTitle(entry),
        date: date ?? '',
        words: countWords(entry),
        reason: !date ? 'undated' : sameDateCount > 1 && date === oldestDate ? 'same-date' : 'oldest',
    }));
    const format = [];
    if (debt.undated > 0)
        format.push('undated');
    if (debt.unlinked > 0)
        format.push('unlinked');
    if (retired > 0)
        format.push('retired');
    const parts = [extraWords > 0
            ? (wouldTruncate
                ? `Adding ${extraWords} more words triggers truncation (${usage.headroom} left); retire / trim entries in dropCandidates first`
                : `Room for ${usage.headroom - extraWords} more words`)
            : (usage.headroom < 0 ? `Over budget by ${-usage.headroom} words` : `${usage.headroom} words left`)];
    // Same-day is not "picked by date"; with recall signal (15.2) say explicitly that last recall time is used, not fake usage frequency
    if (sameDateCount > 1)
        parts.push(`${sameDateCount} share a date, ${recallTie ? 'tiebreak by last recall (fallback to position without signal)' : 'tiebreak by position'}`);
    if (format.length)
        parts.push(`Format debt: ${format.join(' / ')}`);
    return {
        words: payload.words,
        totalWords: payload.totalWords,
        budget: payload.budget,
        headroom: usage.headroom,
        extraWords,
        wouldTruncate,
        dropCandidates,
        format,
        sameDateCount,
        suggestion: parts.join('; '),
    };
}
