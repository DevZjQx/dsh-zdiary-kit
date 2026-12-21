/**
 * 15.2 recall signal sidecar: **optional local aggregate counters**, not a query log.
 *
 * When `zk_search` / `zk_query` / `zk_recall` hit, record per path "which note, which day, which search kind",
 * providing "actually used" evidence for MEMORY promotion (topCited), retirement protection (retireCandidates),
 * same-day eviction, and weekly audit streams; otherwise never-recalled notes would never get such a signal.
 *
 * Hard boundaries:
 *   · No query terms, no body text, no reporting; `title` is only the hit note's title, used to match MEMORY's
 *     title-style `[[source]]` links;
 *   · Off by default (`cfg.recallSignal`); when off, neither read nor written, output byte-identical to before;
 *   · Atomic write (tmp + rename) + silent failures; counters must not make tool calls fail;
 *   · No timers in the plugin; triggered only inside tool calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { WIKI_LINK } from './wikilink.js';
export const RECALL_SIGNAL_FILE = path.join('.zk', 'dsh-recall.json');
/** Max distinct recall dates kept per note to prevent unbounded sidecar growth */
export const MAX_RECALL_DAYS = 30;
/** Fixed sampling rate for weekly audit stream (score-independent, deterministic) */
export const AUDIT_RATE = 0.1;
/** MEMORY entries recalled within this many days are not retirement candidates */
export const RECALL_PROTECT_DAYS = 30;
const empty = () => ({ version: 1, since: '', byPath: {} });
/** Cache "is this signal non-empty" per signal object: with 10k notes, for...in / Object.keys enumerates O(n)
 *  each time while sort comparators call it hundreds of times per path. Computed once in readRecallSignal, then O(1). */
const activeCache = new WeakMap();
/** Switch off / no notebook / malformed file: always empty signal, caller behavior identical to before */
export function readRecallSignal(cfg) {
    if (cfg.recallSignal !== true || !cfg.notebook)
        return empty();
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(cfg.notebook, RECALL_SIGNAL_FILE), 'utf8'));
        const out = empty();
        if (typeof raw?.since === 'string')
            out.since = raw.since;
        let count = 0;
        if (raw && typeof raw.byPath === 'object' && raw.byPath) {
            for (const [p, value] of Object.entries(raw.byPath)) {
                const e = value;
                if (!e || typeof e !== 'object')
                    continue;
                count += 1;
                out.byPath[p] = {
                    count: Number.isFinite(Number(e.count)) ? Math.max(0, Math.trunc(Number(e.count))) : 0,
                    last: typeof e.last === 'string' ? e.last : '',
                    days: Array.isArray(e.days)
                        ? e.days.filter((d) => typeof d === 'string').slice(-MAX_RECALL_DAYS)
                        : [],
                    queryKinds: Array.isArray(e.queryKinds)
                        ? e.queryKinds.filter((k) => k === 'search' || k === 'query' || k === 'recall')
                        : [],
                    title: typeof e.title === 'string' ? e.title : '',
                };
            }
        }
        activeCache.set(out, count > 0);
        return out;
    }
    catch {
        return empty();
    }
}
/** Only actual recall records make the signal "active"; switch on but empty file follows the old behavior.
 *  readRecallSignal computes this per object; manually constructed objects (tests / external) fall back to a short check. */
export function hasRecallSignal(signal) {
    const known = activeCache.get(signal);
    if (known !== undefined)
        return known;
    let active = false;
    for (const key in signal.byPath) {
        if (key) {
            active = true;
            break;
        }
    }
    activeCache.set(signal, active);
    return active;
}
/** Record a hit: same path within one batch counted once; silent failures (counters, not a ledger) */
export function bumpRecall(cfg, hits, kind) {
    if (cfg.recallSignal !== true || !hits.length || !cfg.notebook)
        return;
    const file = path.join(cfg.notebook, RECALL_SIGNAL_FILE);
    const signal = readRecallSignal(cfg);
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (!signal.since)
        signal.since = now.toISOString();
    const seen = new Set();
    for (const hit of hits) {
        if (!hit.path || seen.has(hit.path))
            continue;
        seen.add(hit.path);
        const prev = signal.byPath[hit.path] ?? { count: 0, last: '', days: [], queryKinds: [], title: hit.title ?? '' };
        signal.byPath[hit.path] = {
            count: prev.count + 1,
            last: today,
            days: prev.days.includes(today) ? prev.days : [...prev.days, today].slice(-MAX_RECALL_DAYS),
            queryKinds: prev.queryKinds.includes(kind) ? prev.queryKinds : [...prev.queryKinds, kind],
            title: hit.title || prev.title,
        };
    }
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(signal), 'utf8');
        fs.renameSync(tmp, file);
    }
    catch {
        try {
            fs.rmSync(tmp, { force: true });
        }
        catch { /* if cleanup fails too, let it go */ }
    }
}
/**
 * Reuse one index within a tool call: `memoryCapacity`'s sort comparator calls `lastRecallOf` repeatedly;
 * rebuilding full lookup each time degrades 10k sidecar to seconds. signal is read-only (writes happen on independent copy in bumpRecall),
 * so cache per object with WeakMap; readRecallSignal returns a new object each time, never stale across calls.
 *
 * Store **full sidecar entries** not just last dates: zk_memory_report recallDays / recallKinds
 * need the same record; both accessors share one lookup, so "last and days" never disagree.
 * Same as old: records without last date do not match (old `e.last > ''` false),
 * multiple same-key entries take latest last (first wins on ties).
 */
const lookupCache = new WeakMap();
/** Sort comparator compares same entry repeatedly in one call; results cached per (signal, entry) */
const resultCache = new WeakMap();
function recallLookup(signal) {
    const cached = lookupCache.get(signal);
    if (cached)
        return cached;
    const lookup = new Map();
    for (const [p, e] of Object.entries(signal.byPath)) {
        const stem = p.replace(/\.[^./]+$/, '');
        for (const key of [p, stem, e.title]) {
            if (key && e.last && e.last > (lookup.get(key)?.last ?? ''))
                lookup.set(key, e);
        }
    }
    lookupCache.set(signal, lookup);
    return lookup;
}
/**
 * MEMORY entry → full sidecar entry. The sidecar's path / stem / title are all indexed as keys,
 * so title-style `[[title]]` and path-style `[[notes/x]]` both match (pure JS, no zk run).
 * `lastRecallOf` and `zk_memory_report`'s recallDays / recallKinds go through this single entry point —
 * "which entry was last recalled and when" has one definition only. Returns null when no match.
 * signal is read-only and entry is a string, so results are deterministic — cached per entry within a call
 * to avoid repeated parsing in sort comparators.
 */
export function recallEntryOf(signal, entry) {
    if (!hasRecallSignal(signal))
        return null;
    let results = resultCache.get(signal);
    if (!results) {
        results = new Map();
        resultCache.set(signal, results);
    }
    const cached = results.get(entry);
    if (cached !== undefined)
        return cached;
    const lookup = recallLookup(signal);
    let best = null;
    for (const m of String(entry).matchAll(WIKI_LINK)) {
        const target = String(m[1] ?? '').trim();
        const hit = lookup.get(target) ?? lookup.get(target.replace(/\.[^./]+$/, ''));
        if (hit && (best === null || hit.last > best.last))
            best = hit;
    }
    results.set(entry, best);
    return best;
}
/**
 * MEMORY entry → most recent recall date. Reuses the same lookup in recallEntryOf (behavior byte-identical
 * to older versions), ensuring one definition for "which entry was last recalled and when".
 */
export function lastRecallOf(signal, entry) {
    return recallEntryOf(signal, entry)?.last ?? '';
}
