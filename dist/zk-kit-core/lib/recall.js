import { countWords } from './memory.js';
import { entryPointsOf } from './entry-points.js';
import { archivedCounterparts } from './archive-probe.js';
import { bumpUsage } from './usage.js';
import { bumpRecall } from './recall-signal.js';
import { searchNotesDetailed } from './zk.js';
export const DEFAULT_RECALL_BUDGET = 500;
export const MAX_RECALL_BUDGET = 5_000;
export const DEFAULT_RECALL_LIMIT = 30;
export const MAX_RECALL_LIMIT = 200;
/** Fixed truncation point for line resolution: first 40 words of detail (countWords rule). Fixed rendering, never cut by remaining budget */
export const MAX_LINE_WORDS = 40;
/** CJK detection matching countWords in memory.ts; no g flag so per-char test is not affected by lastIndex */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/**
 * Truncate to first max words by countWords: 2 CJK chars = 1 word (accumulate chars, ceil), contiguous non-CJK
 * non-whitespace text = 1 word. Over limit truncates before that half CJK char / word —
 * the cutoff is fixed (MAX_LINE_WORDS), part of line-resolution format, not cutting by remaining budget.
 */
function truncateWords(text, max) {
    if (max <= 0)
        return '';
    let cjk = 0;
    let latin = 0;
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (CJK_CHAR.test(ch)) {
            if (Math.ceil((cjk + 1) / 2) + latin > max)
                break;
            cjk += 1;
            i += 1;
            continue;
        }
        let j = i;
        while (j < text.length && !/\s/.test(text[j]) && !CJK_CHAR.test(text[j]))
            j += 1;
        if (Math.ceil(cjk / 2) + latin + 1 > max)
            break;
        latin += 1;
        i = j;
    }
    return text.slice(0, i).trimEnd();
}
/** Group key: type first, then first tag, otherwise "Uncategorized". Grouping only affects round-robin order; within a group search order is preserved */
function groupOf(n) {
    if (n.type)
        return n.type;
    if (n.tags.length)
        return '#' + n.tags[0];
    return 'Uncategorized';
}
/** Take one from each group in rotation: the first group cannot eat the whole budget */
function roundRobin(notes) {
    const groups = new Map();
    for (const n of notes) {
        const key = groupOf(n);
        if (!groups.has(key))
            groups.set(key, []);
        groups.get(key).push(n);
    }
    const queues = [...groups.values()];
    const out = [];
    for (let round = 0; out.length < notes.length; round += 1) {
        let added = false;
        for (const q of queues) {
            if (q[round]) {
                out.push(q[round]);
                added = true;
            }
        }
        if (!added)
            break;
    }
    return out;
}
/** Same rule as detailOf in feature.ts: 15.6 prefers summary, falls back to snippet / lead when empty (lead is practically H1) */
function detailOf(n) {
    return n.summary || (n.snippet && n.snippet !== n.lead ? n.snippet : (n.lead ?? ''));
}
function entryText(n, index) {
    const badges = [n.type, ...n.tags.map((t) => '#' + t)].filter(Boolean);
    const meta = [n.absPath || n.path, `${n.words} words total`, ...badges].filter(Boolean).join(' · ');
    const detail = detailOf(n);
    return `## ${index + 1}. ${n.title || n.path}\n${meta}${detail ? '\n\n' + detail : ''}`;
}
/** Line resolution (index line): `· Title — first 40 words of detail · absolute path`. detail uses same detailOf rule as entryText */
function lineText(n) {
    const title = n.title || n.path;
    const detail = truncateWords(detailOf(n), MAX_LINE_WORDS);
    return detail
        ? `· ${title} — ${detail} · ${n.absPath || n.path}`
        : `· ${title} · ${n.absPath || n.path}`;
}
/**
 * One search + in-memory assembly. Candidate count is opts.limit (default 30); no extra zk process for assembly;
 * each note includes absPath, and full text is still read via the host's native read.
 */
export async function assembleRecall(cfg, opts = {}, signal) {
    const budget = Math.min(MAX_RECALL_BUDGET, Math.max(1, Math.trunc(Number(opts.budget) || DEFAULT_RECALL_BUDGET)));
    const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, Math.trunc(Number(opts.limit) || DEFAULT_RECALL_LIMIT)));
    // degrade is an assembly mode, not a search parameter: do not pass it through to zk
    const { fit: fitOpt, ...searchOpts } = opts;
    const degrade = fitOpt === 'degrade';
    const result = await searchNotesDetailed(cfg, {
        ...searchOpts,
        limit,
        sort: opts.sort ?? (opts.query ? 'relevance' : 'created-desc'),
    }, signal);
    const items = [];
    const seen = new Set();
    // R9: entry cards precede assembled text. `via: 'query'` notes may be outside current results —
    // this is Luhmann's index direction (keyword → card number); `via: 'result'` ones are already in this text, no duplicate budget.
    const entryPoints = entryPointsOf(cfg, result.notes, { query: opts.query });
    let entryPointsInText = false;
    const entryLines = entryPoints.points.filter((p) => p.via === 'query')
        .map((p) => `· ${p.entry} → ${p.resolved ? p.absPath : `[[${p.title}]] (follow with zk_walk)`}`);
    let text = '';
    if (entryLines.length) {
        const block = `Entry points (MEMORY matches):\n${entryLines.join('\n')}`;
        if (countWords(block) <= budget) {
            text = block;
            entryPointsInText = true;
        }
    }
    let used = text ? countWords(text) : 0;
    let index = 0;
    let degraded = 0;
    for (const n of roundRobin(result.notes)) {
        const note = {
            title: n.title, path: n.path, absPath: n.absPath, summary: n.summary, included: false, reason: 'over-budget',
        };
        if (seen.has(n.path)) {
            note.reason = 'duplicate';
            items.push(note);
            continue;
        }
        seen.add(n.path);
        const detail = detailOf(n);
        if (!n.title && !detail) {
            note.reason = 'empty';
            items.push(note);
            continue;
        }
        const entry = entryText(n, index);
        // Try the whole block: separators count too, and countWords CJK boundaries make incremental sums inaccurate, so measure the full text
        const candidate = text ? text + '\n\n' + entry : entry;
        const words = countWords(candidate);
        if (words > budget) {
            // degrade: when detail does not fit, retry at line resolution; only mark over-budget if line does not fit either.
            // line resolution takes no `## N.` number (index lines are unnumbered); numbers count detail entries only
            if (degrade) {
                const lineCandidate = text ? text + '\n\n' + lineText(n) : lineText(n);
                const lineWords = countWords(lineCandidate);
                if (lineWords <= budget) {
                    text = lineCandidate;
                    used = lineWords;
                    note.included = true;
                    note.reason = 'included';
                    note.resolution = 'line';
                    degraded += 1;
                    items.push(note);
                    continue;
                }
            }
            note.reason = 'over-budget';
            items.push(note);
            continue;
        }
        text = candidate;
        used = words;
        note.included = true;
        note.reason = 'included';
        if (degrade)
            note.resolution = 'detail';
        index += 1;
        items.push(note);
    }
    const counters = opts.includeArchived
        ? { entries: [], scanned: 0, truncated: false }
        : archivedCounterparts(cfg, result.notes, { query: opts.query });
    bumpUsage(cfg, [
        'recall',
        ...(entryPoints.points.length ? ['entryPoints'] : []),
        ...(counters.entries.length ? ['counterEntries'] : []),
    ]);
    bumpRecall(cfg, result.notes.map((n) => ({ path: n.path, title: n.title })), 'recall');
    return {
        text, used, budget,
        completeness: result.completeness,
        hasMore: result.hasMore,
        notes: items,
        entryPoints: entryPoints.points,
        entryPointsTruncated: entryPoints.truncated,
        entryPointsInText,
        counterEntries: counters.entries,
        counterEntriesTruncated: counters.truncated,
        // New field only appears in degrade mode: whole mode keeps old return shape, lossless JSON byte-identical to before
        ...(degrade ? { degraded } : {}),
    };
}
