/**
 * Local aggregate counters (**not** a usage log): only count how often each tool is called; no query terms,
 * no paths, no reporting.
 *
 * Why needed: through 3.9.0, acceptance for entry points / one-hop traversal was purely mechanical
 * (child process count, transferred bytes, schema, reconciliation with `graph`); none asked whether the path
 * was actually used. So "add entry points + traversal" could only be argued correct. This provides the one
 * observable proxy: `usage` in `zk_stats` — after release, watch whether `walk` / `entryPoints` / `counterEntries` grow.
 *
 * Rules:
 *   · Monotonic (never decremented); `since` is the first count timestamp; no file means all zeros.
 *   · Write failures are swallowed — counters must not make tool calls fail or make tool output look succeeded/failed.
 *   · Atomic writes (tmp + rename); concurrent calls can lose at most an increment or two (counters, not a ledger).
 */
import fs from 'node:fs';
import path from 'node:path';
/** Stored in `.zk/`: alongside `dsh-index-state.json`, excluded from the zk index */
export const USAGE_FILE = path.join('.zk', 'dsh-usage.json');
export function readUsage(cfg) {
    const file = path.join(cfg.notebook, USAGE_FILE);
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const counts = {};
        if (raw && typeof raw.counts === 'object' && raw.counts) {
            for (const [key, value] of Object.entries(raw.counts)) {
                const n = Number(value);
                if (Number.isFinite(n) && n >= 0)
                    counts[key] = Math.trunc(n);
            }
        }
        return { since: typeof raw?.since === 'string' ? raw.since : '', counts };
    }
    catch {
        return { since: '', counts: {} };
    }
}
/**
 * Increment each key by 1. Returns immediately if `keys` is empty (avoids a pointless read).
 * Failures are silent: read-only notebook / full disk / concurrent writer — none should affect the tool call.
 */
export function bumpUsage(cfg, keys) {
    if (!keys.length || !cfg.notebook)
        return;
    const file = path.join(cfg.notebook, USAGE_FILE);
    const usage = readUsage(cfg);
    const since = usage.since || new Date().toISOString();
    for (const key of keys)
        usage.counts[key] = (usage.counts[key] ?? 0) + 1;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, since, counts: usage.counts }), 'utf8');
        fs.renameSync(tmp, file);
    }
    catch {
        try {
            fs.rmSync(tmp, { force: true });
        }
        catch { /* if cleanup fails too, let it go */ }
    }
}
