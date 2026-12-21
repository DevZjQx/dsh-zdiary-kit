/**
 * All zk CLI interaction lives here (lib layer; features call functions, never assemble arguments).
 *
 * Conventions:
 *   · Always pass `--notebook-dir <notebook> --no-input` — independent of cwd, never prompts;
 *   · Reads use `zk list --format json` (zk's own parsed output; never guess frontmatter);
 *   · Writes use `zk new` (filenames, templates, index all handled by zk), body via stdin into `{{content}}`;
 *   · Every path argument goes through absPathOf: never read or write files outside the notebook.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BIN_DIR } from '../config/paths.js';
import { ExecError, findOnPath, run } from './exec.js';
import { readJson, writeJson } from './json-file.js';
import { withFileLockSync } from './lock.js';
import { parseFrontmatter, placeTags, setFrontmatter } from './frontmatter.js';
import { isMetaPath, META_NAMES } from './meta.js';
import { similarCandidates, similarTags } from './similar.js';
import { linkContextOf } from './edge-context.js';
import { fenceMask } from './fence.js';
import { emptyTemplateSlots, mergeTemplateSlots, sectionHeadings } from './sections.js';
import { normalizeTitle, noteKey } from './wikilink.js';
export class ZkError extends Error {
    hint;
    /**
     * Machine-readable category ('not-found' / 'outside' / 'bad-path' ...).
     * Callers should branch on this, never match message text — one wording change silently breaks matching.
     */
    code;
    constructor(message, hint, code) {
        super(message);
        this.name = 'ZkError';
        this.hint = hint;
        this.code = code;
    }
}
const SORT_TERMS = {
    'created-desc': 'created-',
    // zk's -/+ suffix pins the direction, not reverses it (NoteSorterFromString): created / modified default to desc,
    // so `created` and `created-` are the same — ascending must explicitly pass `created+`, or asc / desc are identical.
    'created-asc': 'created+',
    'modified-desc': 'modified-',
    'title-asc': 'title',
};
/** ISO time → local date YYYY-MM-DD (zk gives UTC; do not treat it as calendar date) */
export function localDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime()))
        return '';
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${mm}-${dd}`;
}
/** Max retirement reason length: frontmatter is a human audit line, not a free-text container */
const MAX_SUPERSEDE_REASON = 200;
/** Single sentence, single line; newlines break frontmatter, overlong mechanically truncated (no content judgment) */
function normalizeReason(input) {
    const one = String(input ?? '').replace(/\s+/g, ' ').trim();
    if (!one)
        return null;
    return one.length > MAX_SUPERSEDE_REASON ? one.slice(0, MAX_SUPERSEDE_REASON - 1) + '…' : one;
}
export function managedBin() {
    return path.join(BIN_DIR, process.platform === 'win32' ? 'zk.exe' : 'zk');
}
export function hasNotebook(cfg) {
    try {
        return fs.existsSync(path.join(cfg.notebook, '.zk', 'config.toml'));
    }
    catch {
        return false;
    }
}
/** `zk --version` → "0.15.7"; cannot run / bad output → null */
export async function versionOf(bin) {
    try {
        const r = await run(bin, ['--version'], { timeoutMs: 10_000 });
        const m = r.stdout.match(/(\d+\.\d+\.\d+)/);
        return m ? m[1] : null;
    }
    catch {
        return null;
    }
}
const located = new Map();
/** Find zk: explicit path → $ZK_BIN → PATH → managed directory (no probing beyond --version) */
export function resolveZk(cfg) {
    const key = [cfg.zkPath, process.env.ZK_BIN ?? '', managedBin()].join('|');
    const hit = located.get(key);
    if (hit)
        return hit;
    // Cache successes only: after installing zk / changing path, next call must see it immediately (caching null forces restart)
    const probe = (async () => {
        const candidates = [];
        if (cfg.zkPath)
            candidates.push({ bin: cfg.zkPath, source: 'config' });
        if (process.env.ZK_BIN)
            candidates.push({ bin: process.env.ZK_BIN, source: 'env' });
        const onPath = findOnPath('zk');
        if (onPath)
            candidates.push({ bin: onPath, source: 'path' });
        const managed = managedBin();
        if (fs.existsSync(managed))
            candidates.push({ bin: managed, source: 'managed' });
        for (const c of candidates) {
            const version = await versionOf(c.bin);
            if (version)
                return { bin: c.bin, version, source: c.source };
        }
        return null;
    })();
    located.set(key, probe);
    probe.then((loc) => { if (!loc)
        located.delete(key); }, () => { located.delete(key); });
    return probe;
}
export async function requireZk(cfg) {
    const loc = await resolveZk(cfg);
    if (!loc) {
        throw new ZkError('zk executable not found', 'DSH Settings → Knowledge base (zk) → "Install managed zk"; or install one yourself (brew install zk / go install github.com/zk-org/zk@latest), or set its path under "zk path" in settings');
    }
    return loc;
}
function baseArgs(cfg) {
    return ['--notebook-dir', cfg.notebook, '--no-input'];
}
/** A warning line on stderr (`zk: warning: ...`), also appears with exit 0 */
const WARNING_LINE = /^zk: warning: /;
/**
 * Index policy. Tests tune `waitMs` / `lockWaitMs` / `autoBuildMaxNotes` to millisecond waits;
 * production uses defaults (do not read from config — these numbers are empirically determined).
 */
export const indexPolicy = {
    /** Build budget: 10k / 3 links ~13 min (6.6 s + 26 ms × links), with 2x headroom */
    buildTimeoutMs: 30 * 60_000,
    /** Max blocking wait for a tool call during cold build; if not done, fail the call while background continues */
    waitMs: 15_000,
    /**
     * Max wait on read path when another process holds the lock (explicit rebuild passes `waitMs`).
     * Cannot be 15 s: a 10k library build takes minutes and every read would stall meanwhile.
     */
    lockWaitMs: 2_000,
    /** Up to this size let the command build itself: 200 notes ~1 s, safe under long timeout */
    autoBuildMaxNotes: 200,
    /** After repeated build failures, report errors without restarting processes during this window (prevents fork storms) */
    failureCooldownMs: 60_000,
};
const builds = new Map();
const buildFailures = new Map();
function indexPaths(cfg) {
    const db = path.join(cfg.notebook, '.zk', 'notebook.db');
    return { db, journal: db + '-journal', wal: db + '-wal' };
}
/** Disk only, no child processes: ready / missing / interrupted (half library) */
export function indexStateOf(cfg) {
    const { db, journal, wal } = indexPaths(cfg);
    if (!fs.existsSync(db))
        return 'missing';
    if (fs.existsSync(journal) || fs.existsSync(wal))
        return 'interrupted';
    return 'ready';
}
function indexStatePaths(cfg) {
    const base = path.join(cfg.notebook, '.zk');
    return { file: path.join(base, 'dsh-index-state.json'), lock: path.join(base, 'dsh-index-state.lock') };
}
function readIndexState(cfg) {
    const raw = readJson(indexStatePaths(cfg).file, {});
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    return { generation: num(raw?.generation), indexedGeneration: num(raw?.indexedGeneration) };
}
/** Read-modify-write under one cross-process lock, or concurrency with markIndexed loses a write (dirty cleared wrongly) */
function withIndexState(cfg, fn) {
    const { file, lock } = indexStatePaths(cfg);
    return withFileLockSync(lock, () => {
        const [next, value] = fn(readIndexState(cfg));
        writeJson(file, next);
        return value;
    });
}
/** Mark dirty after write: a mark failure must never make an already written change look failed */
export function markIndexDirty(cfg) {
    try {
        withIndexState(cfg, (s) => [{ ...s, generation: s.generation + 1 }, undefined]);
    }
    catch {
        const { file } = indexStatePaths(cfg);
        const s = readIndexState(cfg);
        try {
            writeJson(file, { ...s, generation: s.generation + 1 });
        }
        catch { /* cannot even write state file: give up */ }
    }
}
/** Build succeeded: clear only writes from before this build started */
function markIndexed(cfg, generation) {
    try {
        withIndexState(cfg, (s) => [
            { ...s, indexedGeneration: Math.max(s.indexedGeneration, generation) },
            undefined,
        ]);
    }
    catch { /* cannot clear: leave dirty for next reader; correctness unaffected */ }
}
/** Show current diff to tests / doctor; no write API exposed */
export function indexDirtyState(cfg) {
    return readIndexState(cfg);
}
/**
 * Coarse "index may be behind" check (doctor / zk_lint hint only, no auto-rebuild).
 *
 * Two clues:
 *   1. Dirty left by our own writes (generation > indexedGeneration) — accurate;
 *   2. External edits outside the plugin: only top-level entry mtime (10⁴ notes avoids 10⁴ stats).
 *      Directory mtime changes only on **add / delete / rename**; editing an existing file's body does not —
 *      so external body edits are **always missed**, not "possibly missed". Comments and wording must not downplay this.
 */
export function indexLagHint(cfg) {
    if (!hasNotebook(cfg))
        return null;
    const { db } = indexPaths(cfg);
    let dbMtime;
    try {
        dbMtime = fs.statSync(db).mtimeMs;
    }
    catch {
        return 'Index database missing; next search will rebuild';
    }
    const s = readIndexState(cfg);
    if (s.generation > s.indexedGeneration) {
        return `${s.generation - s.indexedGeneration} write${s.generation - s.indexedGeneration === 1 ? '' : 's'} not yet indexed (next search refreshes automatically)`;
    }
    const metas = META_NAMES;
    let newest = 0;
    try {
        for (const entry of fs.readdirSync(cfg.notebook, { withFileTypes: true })) {
            if (entry.name === '.zk' || metas.includes(entry.name))
                continue;
            try {
                newest = Math.max(newest, fs.statSync(path.join(cfg.notebook, entry.name)).mtimeMs);
            }
            catch { /* unreadable: skip */ }
        }
    }
    catch {
        return null;
    }
    // 1 s slack: indexing and writing within same second is not "behind"
    return newest > dbMtime + 1000
        ? 'Top-level notebook entries added / removed / renamed, or index behind vault (external body edits are not detected); click "Rebuild index" in settings'
        : null;
}
/** Estimate note count only to report "first scan N notes"; not exact, capped at 20k (large libraries need not finish) */
function approxNoteCount(cfg, cap = 20_000) {
    let count = 0;
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (count >= cap)
                return;
            if (entry.name.startsWith('.'))
                continue;
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory())
                walk(abs);
            else if (entry.isFile() && entry.name.endsWith('.md'))
                count += 1;
        }
    };
    walk(cfg.notebook);
    return count;
}
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('aborted'));
            return;
        }
        const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
        const onAbort = () => { cleanup(); reject(new Error('aborted')); };
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function indexFailureText(err) {
    if (err instanceof ExecError) {
        if (err.killed)
            return `Timeout (not finished within ${Math.round(indexPolicy.buildTimeoutMs / 60_000)} minutes)`;
        const lines = err.stderr.trim().split('\n').filter(Boolean).slice(-2).join(' / ');
        return (lines || err.message).slice(0, 300);
    }
    return String(err).slice(0, 300);
}
const INDEX_HINT = 'Click "Rebuild index" in settings, or run zk index in this notebook for full output';
/** Grace period after lock file creation before token write finishes: unreadable JSON in this window is not stale */
const LOCK_WRITE_GRACE_MS = 5_000;
function buildLockPath(cfg) {
    return path.join(cfg.notebook, '.zk', 'dsh-index.lock');
}
/**
 * Cross-process single-flight (R6): O_EXCL lock, holder runs the whole `zk index`.
 * builds Map covers in-process; this lock covers "plugin process A and CLI process B both see dirty".
 * Stale locks judged by "is pid alive / over build budget", so a crashed process never blocks indexing forever.
 */
function tryAcquireIndexLock(cfg) {
    const file = buildLockPath(cfg);
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    catch (err) {
        return { kind: 'failed', reason: errnoText(err) };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
        let fd;
        try {
            fd = fs.openSync(file, 'wx');
        }
        catch (err) {
            const code = err.code;
            // Only EEXIST means "someone holds the lock"; EACCES / EROFS / ENOSPC mean cannot create
            if (code !== 'EEXIST')
                return { kind: 'failed', reason: errnoText(err) };
            if (!indexLockStale(file))
                return { kind: 'held' };
            try {
                fs.rmSync(file, { force: true });
            }
            catch { /* someone else is also cleaning: try next round */ }
            continue;
        }
        try {
            fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, at: Date.now() }));
        }
        catch (err) {
            // Half-written lock must be removed by us: leaving it makes others wait a full grace period
            try {
                fs.rmSync(file, { force: true });
            }
            catch { /* cannot remove: rely on grace period */ }
            return { kind: 'failed', reason: errnoText(err) };
        }
        finally {
            try {
                fs.closeSync(fd);
            }
            catch { /* already closed */ }
        }
        return { kind: 'acquired', lock: { token } };
    }
    return { kind: 'held' };
}
function errnoText(err) {
    const code = err?.code;
    return code || (err instanceof Error ? err.message : String(err));
}
function indexLockStale(file) {
    let st;
    try {
        st = fs.statSync(file);
    }
    catch {
        return true;
    } // lock gone: retry next round
    const age = Date.now() - st.mtimeMs;
    if (age > indexPolicy.buildTimeoutMs)
        return true;
    let data;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        // Just openSync'd, token not written yet (or half written): grant a few seconds.
        // Treating as stale would delete a fresh lock and run two zk index processes — exactly what this lock prevents.
        return age > LOCK_WRITE_GRACE_MS;
    }
    if (typeof data.pid === 'number') {
        try {
            process.kill(data.pid, 0);
        }
        catch {
            return true;
        }
    }
    return false;
}
function releaseIndexLock(cfg, lock) {
    const file = buildLockPath(cfg);
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.token === lock.token)
            fs.rmSync(file, { force: true });
    }
    catch { /* already removed by someone else */ }
}
/**
 * Start an index build: in-process single-flight via builds Map, cross-process via caller-acquired lock.
 * lock omitted only in two cases: cold build path (db already incomplete, mutually exclusive with flush),
 * and fallback when lock cannot be created (behaves like pre-R6, so explicit rebuild does not fail).
 * On success clear dirty to the generation snapshotted before build: writes during build leave a diff, never cleared wrongly.
 */
function startIndexBuild(cfg, loc, signal, lock) {
    const key = cfg.notebook;
    const startedAt = Date.now();
    const generation = readIndexState(cfg).generation;
    const promise = run(loc.bin, [...baseArgs(cfg), 'index', '--quiet'], {
        signal,
        timeoutMs: indexPolicy.buildTimeoutMs,
    }).then(() => {
        buildFailures.delete(key);
        markIndexed(cfg, generation);
    }, (err) => {
        const message = indexFailureText(err);
        buildFailures.set(key, { at: Date.now(), message });
        throw new ZkError(`Index build failed: ${message}`, INDEX_HINT, 'index-failed');
    }).finally(() => {
        if (lock)
            releaseIndexLock(cfg, lock);
        builds.delete(key);
    });
    const build = { promise, startedAt };
    builds.set(key, build);
    // Background tasks often have no awaiter: never let rejection become unhandledRejection
    promise.catch(() => { });
    return build;
}
const STALE_INDEX_WARNING = 'Index refresh not finished yet; this read used a complete but possibly stale index (new writes visible later); do not run zk index manually';
/** Dedupe same warning per "notebook + generation": on 10k libraries every read flooding the log drowns it */
const staleWarned = new Map();
function warnStaleOnce(cfg, warning) {
    const generation = readIndexState(cfg).generation;
    if (staleWarned.get(cfg.notebook) === generation)
        return;
    staleWarned.set(cfg.notebook, generation);
    console.warn(`[zdiary] ${warning}`);
}
function indexIsDirty(cfg) {
    const s = readIndexState(cfg);
    return s.generation > s.indexedGeneration;
}
/** Wait for one build to settle; never throws or swallows background task (timeout only makes caller fall back to stale) */
async function waitForBuild(build, signal) {
    let settled = null;
    void build.promise.then(() => { settled = 'ok'; }, () => { settled = 'error'; });
    const deadline = Date.now() + indexPolicy.waitMs;
    while (settled === null && Date.now() < deadline) {
        try {
            await sleep(150, signal);
        }
        catch {
            return 'timeout';
        }
    }
    return settled ?? 'timeout';
}
/**
 * When another process holds the lock: wait for release, never start a second zk index.
 * Read path waits only `indexPolicy.lockWaitMs` (2 s): a 10k build takes minutes; waiting 15 s stalls every read.
 */
async function waitForIndexLockRelease(cfg, signal, budgetMs = indexPolicy.lockWaitMs) {
    const file = buildLockPath(cfg);
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
        if (!fs.existsSync(file))
            return true;
        try {
            await sleep(150, signal);
        }
        catch {
            return false;
        }
    }
    return false;
}
/**
 * Refresh incremental index before read (R6 "readable after write"). Returns a warning, or null.
 *
 * Priority: when db is incomplete (missing / interrupted), **never build here**;
 * leave it to `ensureIndexReady` — it decides "small library builds itself / large library builds in background and reports index-building".
 * So stale fallback can only land on "complete but stale db", never read a half db,
 * and never reintroduces the "read → kill → half db → read" loop fixed by the cold-start guard.
 *
 * Hooked on zk() the single read entry, searchNotesDetailed / lint / dream and findNote / stats / reverse queries
 * are all covered; when clean it is just one stat + one state-file read.
 */
export async function flushIndexIfDirty(cfg, signal) {
    if (!hasNotebook(cfg))
        return null;
    if (indexStateOf(cfg) !== 'ready')
        return null;
    if (!indexIsDirty(cfg))
        return null;
    const key = cfg.notebook;
    let build = builds.get(key);
    if (!build) {
        // Resolve binary before acquiring lock: reverse order makes requireZk error leave the lock file for 30 minutes until stale
        const loc = await requireZk(cfg);
        for (let attempt = 0; attempt < 2 && !build; attempt += 1) {
            const acquired = tryAcquireIndexLock(cfg);
            if (acquired.kind === 'failed') {
                return `Cannot create index lock (${acquired.reason}): this read used a complete but possibly stale index; check .zk permissions and disk, then click "Rebuild index" in settings`;
            }
            if (acquired.kind === 'held') {
                // Another process building: wait a little; if not released, continue with complete but stale db (dirty kept)
                const released = await waitForIndexLockRelease(cfg, signal);
                if (!indexIsDirty(cfg))
                    return null;
                if (!released)
                    break;
                continue;
            }
            build = startIndexBuild(cfg, loc, signal, acquired.lock);
        }
        if (!build)
            return STALE_INDEX_WARNING;
    }
    const settled = await waitForBuild(build, signal);
    if (settled === 'error')
        return 'Index refresh failed: this read used a complete but possibly stale index (dirty kept, will retry next time)';
    if (settled === 'timeout')
        return STALE_INDEX_WARNING;
    return null;
}
/** Journal present and db still growing → another zk process is writing; do not contend */
async function indexBeingWritten(cfg) {
    const { db } = indexPaths(cfg);
    const stamp = () => {
        try {
            const s = fs.statSync(db);
            return s.size + ':' + s.mtimeMs;
        }
        catch {
            return '';
        }
    };
    const before = stamp();
    await sleep(250);
    return before !== stamp();
}
function indexBuildingError(cfg, state, elapsedMs) {
    const waited = Math.max(1, Math.round(elapsedMs / 1000));
    const head = state === 'missing'
        ? `Index not ready yet (first scan of ${approxNoteCount(cfg)} notes, waited ${waited} s)`
        : `Index incomplete (last build interrupted), rebuilding in background (waited ${waited} s)`;
    return new ZkError(head, 'Building in background; retry in a moment; first build on a large library may take minutes — do not run zk index concurrently', 'index-building');
}
async function waitForIndex(cfg, build, state, signal) {
    const deadline = Date.now() + indexPolicy.waitMs;
    let settled = null;
    let failure = null;
    void build.promise.then(() => { settled = 'ok'; }, (err) => { settled = 'error'; failure = err; });
    while (settled === null && Date.now() < deadline)
        await sleep(150, signal);
    if (settled === 'error')
        throw failure;
    if (settled === 'ok' && indexStateOf(cfg) === 'ready')
        return;
    throw indexBuildingError(cfg, state, Date.now() - build.startedAt);
}
/**
 * Ensure index is usable before running a command; returns timeout for this command.
 * Read commands are never killed at 60 s while "index not built yet" — that is exactly the start of the half-db loop.
 */
async function ensureIndexReady(cfg, loc, signal) {
    if (!hasNotebook(cfg))
        return 60_000;
    const state = indexStateOf(cfg);
    if (state === 'ready')
        return 60_000;
    const running = builds.get(cfg.notebook);
    if (running) {
        await waitForIndex(cfg, running, state, signal);
        return 60_000;
    }
    const failed = buildFailures.get(cfg.notebook);
    if (failed && Date.now() - failed.at < indexPolicy.failureCooldownMs) {
        throw new ZkError(`Index build failed: ${failed.message}`, INDEX_HINT, 'index-failed');
    }
    if (state === 'interrupted' && await indexBeingWritten(cfg)) {
        throw new ZkError('Index is being built by another zk process (.zk/notebook.db-journal still changing)', 'Wait for it to finish; do not run zk index concurrently', 'index-building');
    }
    if (approxNoteCount(cfg) <= indexPolicy.autoBuildMaxNotes) {
        // Small library: let this command build itself — an extra zk index is slower
        return indexPolicy.buildTimeoutMs;
    }
    await waitForIndex(cfg, startIndexBuild(cfg, loc), state, signal);
    return 60_000;
}
/**
 * Run a zk command and return stdout; non-zero exit → ZkError (with zk's last stderr lines).
 *
 * `opts.warnings` collects stderr warnings on exit 0: zk only mutters here when frontmatter cannot be parsed;
 * not collecting means that note silently disappears from the index (unsearchable and absent from every lint bucket).
 *
 * `init` / `index` bypass the index guard: former has no notebook yet, latter is an explicit rebuild (caller supplies timeout).
 * Aliases (runAlias) bypass too — user commands, unknown whether they touch the index.
 */
export async function zk(cfg, args, opts = {}) {
    const loc = await requireZk(cfg);
    const explicitBuild = args[0] === 'init' || args[0] === 'index';
    // First flush "readable after write", then ensureIndexReady checks db completeness: flush runs only on complete db;
    // if it leaves a journal on timeout, the guard right after blocks this read (see flushIndexIfDirty priority).
    if (!explicitBuild) {
        const warning = await flushIndexIfDirty(cfg, opts.signal);
        if (warning)
            warnStaleOnce(cfg, warning);
    }
    const timeoutMs = explicitBuild
        ? (opts.timeoutMs ?? 60_000)
        : (opts.timeoutMs ?? await ensureIndexReady(cfg, loc, opts.signal));
    try {
        const r = await run(loc.bin, [...baseArgs(cfg), ...args], {
            input: opts.input,
            signal: opts.signal,
            timeoutMs,
        });
        if (opts.warnings) {
            for (const line of r.stderr.split('\n')) {
                const trimmed = line.trim();
                if (WARNING_LINE.test(trimmed))
                    opts.warnings.push(trimmed);
            }
        }
        return r.stdout;
    }
    catch (err) {
        if (err instanceof ExecError) {
            if (err.killed && timeoutMs > 60_000) {
                throw new ZkError('Index build timed out (this command was interrupted waiting for index)', 'Index may still be building; retry later or click "Rebuild index" in settings', 'index-failed');
            }
            throw new ZkError(err.message, undefined, 'zk-failed');
        }
        throw err;
    }
}
/**
 * Run `zk <alias> [argv...]`.
 *
 * Why not `$SHELL -c`: aliases can contain `$@`, pipes, `$SHELL` syntax that only zk interprets fully;
 * the plugin passes argv as an array to zk, which handles quoting, so model-supplied args never enter a shell.
 *
 * Two environment details:
 *   · `ZK_NOTEBOOK_DIR`: aliases usually write `zk list ...`; inner zk finds the same notebook via this;
 *   · `PATH`: inner `zk` must resolve — users may put zk in managed dir / custom path, not necessarily on PATH.
 *
 * No `--no-input`: it would appear in the alias's `$@` (`zk ls --no-input` accepts it, arbitrary commands may not).
 * Interactive aliases (`edit` etc.) are not suitable for tool calls anyway; timeout covers them.
 */
export async function runAlias(cfg, name, argv = [], opts = {}) {
    const loc = await requireZk(cfg);
    const env = { ...process.env, ZK_NOTEBOOK_DIR: cfg.notebook };
    // Ensure `zk ...` inside aliases uses the binary resolved here (PATH may hit another version first)
    const resolved = path.isAbsolute(loc.bin) ? loc.bin : findOnPath(loc.bin);
    let parts = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
    if (resolved) {
        const binDir = path.dirname(resolved);
        parts = [binDir, ...parts.filter((dir) => dir !== binDir)];
    }
    env.PATH = parts.join(path.delimiter);
    try {
        const r = await run(loc.bin, [name, ...argv], {
            cwd: opts.cwd ?? cfg.notebook,
            env,
            signal: opts.signal,
            timeoutMs: opts.timeoutMs ?? 60_000,
        });
        return { alias: name, stdout: r.stdout, stderr: r.stderr };
    }
    catch (err) {
        if (err instanceof ExecError) {
            throw new ZkError(`Alias "${name}" failed: ${err.stderr.trim() || err.message}`, 'Check [alias] commands in .zk/config.toml; interactive commands (e.g. edit) are not suitable for tool calls', 'zk-failed');
        }
        throw err;
    }
}
/** `zk: warning: error parsing note content <absPath>: <reason>` */
const PARSE_WARNING = /^zk: warning: error parsing note content (.+?): (.+)$/;
/**
 * Pick notes with frontmatter parse failures from collected warnings.
 *
 * Archive / raw / meta files matter little even when malformed (not in index queries anyway);
 * reporting them drowns real problems — filter by the same `excludedNames` rule.
 */
export function parseErrorWarnings(cfg, warnings) {
    const excluded = excludedNames(cfg);
    const seen = new Set();
    const out = [];
    for (const line of warnings) {
        const m = line.match(PARSE_WARNING);
        if (!m)
            continue;
        const abs = path.resolve(cfg.notebook, m[1]);
        if (excluded.some((p) => abs === p || abs.startsWith(p + path.sep)))
            continue;
        const rel = path.relative(cfg.notebook, abs).split(path.sep).join('/');
        if (seen.has(rel))
            continue;
        seen.add(rel);
        out.push({ path: rel, reason: m[2].trim() });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
}
/** Collapse whitespace, strip zk <zk:match> highlighting, truncate to 240 chars */
function clipSnippet(value) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first !== 'string')
        return '';
    return first.replace(/<\/?zk:match>/g, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}
/**
 * R2: hit snippet.
 *
 * In zk 0.15.7 snippets[0] measured **is the first paragraph** (identical to lead on long notes),
 * not locating deep hits. So first check whether snippet contains a query term; if not, take
 * "earliest hit ± window" from rawContent; only if neither exists fall back to snippets[0].
 * Lean field format has no rawContent, caller passes snippets[0] only.
 */
function buildSnippet(raw, terms) {
    const first = clipSnippet(raw.snippets);
    if (terms.length === 0 || terms.some((t) => t && first.includes(t)))
        return first;
    const content = String(raw.rawContent ?? raw.body ?? '');
    let at = -1;
    for (const t of terms) {
        const i = content.indexOf(t);
        if (i >= 0 && (at < 0 || i < at))
            at = i;
    }
    if (at < 0)
        return first;
    return content.slice(Math.max(0, at - 80), Math.max(0, at - 80) + 240)
        .replace(/<\/?zk:match>/g, '').replace(/\s+/g, ' ').trim();
}
function toRecord(raw, cfg, terms = []) {
    const rawTags = Array.isArray(raw.tags) ? raw.tags : [];
    const absPath = String(raw.absPath ?? '');
    // ⚠️ When zk runs with --notebook-dir outside cwd, path becomes cwd-relative `../../...`;
    // absPath is always correct → recompute notebook-relative path from absPath.
    const relPath = absPath
        ? path.relative(cfg.notebook, absPath).split(path.sep).join('/')
        : String(raw.path ?? '').split(path.sep).join('/');
    const metadata = (raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? raw.metadata
        : {});
    const meta = (key) => {
        const v = metadata[key];
        return v === undefined || v === null ? '' : String(v);
    };
    return {
        title: String(raw.title ?? ''),
        path: relPath,
        absPath,
        link: String(raw.link ?? ''),
        tags: rawTags.map((t) => String(t)),
        created: String(raw.created ?? ''),
        modified: String(raw.modified ?? ''),
        lead: String(raw.lead ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
        snippet: buildSnippet(raw, terms),
        summary: '',
        words: Number(raw.wordCount ?? 0),
        metadata,
        id: meta('id'),
        status: meta('status'),
        type: meta('type'),
        authority: meta('authority'),
    };
}
function parseList(stdout) {
    const text = stdout.trim();
    if (!text)
        return [];
    // After `--quiet` there may still be trailing lines like "Found N notes" → take only the first JSON value
    const start = text.indexOf('[');
    if (start < 0)
        return [];
    const end = text.lastIndexOf(']');
    if (end <= start)
        return [];
    try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
/** Search / list notes */
/**
 * Paths/filenames excluded from every query.
 * Two pitfalls:
 *   · No globs (`-x 'archive/**'` silently fails);
 *   · `-x` resolves **relative to cwd**, not `--notebook-dir` — the plugin runs in arbitrary cwd,
 *     so always use absolute paths; otherwise exclusions silently stop working on another machine / cwd.
 */
export function excludedNames(cfg, opts = {}) {
    const rels = ['raw'];
    if (!opts.includeArchived)
        rels.push(cfg.archiveDir);
    rels.push(...META_NAMES);
    return rels.map((rel) => path.join(cfg.notebook, rel));
}
/** Whether a relative path is under a directory (including itself) — maps dailyDir to type=daily */
export function isUnderDir(rel, dir) {
    const d = String(dir ?? '').replace(/\/+$/, '');
    return !!d && (rel === d || rel.startsWith(d + '/'));
}
/** FTS5 unicode61 splits only on letter/digit runs: a whole CJK sentence is one token, substring queries miss */
const CJK_TEXT = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
/** Single rule for body hashtags: shared by `noteFromDisk` parsing and `taglessCjkWarning` */
const HASHTAG_SRC = '(?:^|\\s)#([\\p{L}\\p{N}_-]+)';
const HASHTAG = new RegExp(HASHTAG_SRC, 'u');
/** Whether query contains CJK: worth one extra regex pass (incomplete CJK recall is a known failure mode) */
export function hasCjk(text) {
    return CJK_TEXT.test(String(text ?? ''));
}
const REGEX_META = /[.*+?^${}()|[\]\\]/g;
const escapeRegex = (s) => s.replace(REGEX_META, '\\$&');
/**
 * R3: split a multi-word CJK query into words. Split on whitespace / punctuation, dedupe, keep ≥2 chars, max 4;
 * fewer than 2 words, pure ASCII, or more than 4 words returns [], leaving the existing "whole-string regex" two-pass strategy.
 */
export function splitCjkQuery(query) {
    const q = String(query ?? '').trim();
    if (!hasCjk(q))
        return [];
    const words = [...new Set(q.split(/[\s\p{P}\p{S}]+/u).filter((w) => [...w].length >= 2))];
    return words.length >= 2 && words.length <= 4 ? words : [];
}
/** Multi-word regex: escaped alternation, still one process recall (no N processes per word) */
export function cjkAlternation(words) {
    return `(?:${words.map(escapeRegex).join('|')})`;
}
/** How many query words a hit covers (literal substrings) */
function coverageOf(text, words) {
    let n = 0;
    for (const w of words)
        if (text.includes(w))
            n += 1;
    return n;
}
/**
 * Field format for full scans: 10k JSON measured 17.2 MB,
 * these fields need ~2 MB and omit body / rawContent / snippets.
 *
 * Control chars as delimiters: almost never appear in title / tags / lead; lead goes last,
 * parser rejoins remaining parts so delimiters in body never split records.
 */
const LEAN_FIELD = '\u001f';
const LEAN_RECORD = '\u001e';
const LEAN_TAG = '\u001c';
const LEAN_FIELDS = [
    '{{absPath}}',
    '{{title}}',
    '{{wordCount}}',
    '{{created}}',
    '{{modified}}',
    `{{join tags "${LEAN_TAG}"}}`,
    '{{metadata.status}}',
    '{{metadata.type}}',
    '{{metadata.authority}}',
    '{{metadata.date}}',
    '{{metadata.supersede-reason}}',
    '{{metadata.id}}',
];
const LEAN_TEMPLATE = [...LEAN_FIELDS, '{{lead}}'].join(LEAN_FIELD);
/**
 * Structured search with query also fetches snippets[0] (R2). Only with query:
 * queryless `zk_query` scans the whole library; adding this column makes 10k full scans carry extra body text.
 * lead stays last; parser rejoins remaining parts.
 */
const SEARCH_LEAN_TEMPLATE = [...LEAN_FIELDS, '{{snippets}}', '{{lead}}'].join(LEAN_FIELD);
/** zk template gives `2026-01-02 03:04:05 +0000 UTC`; convert to Date-friendly ISO (zk stores UTC) */
function leanIso(value) {
    const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(value).trim());
    return m ? `${m[1]}T${m[2]}Z` : String(value).trim();
}
/**
 * Parse LEAN_TEMPLATE / SEARCH_LEAN_TEMPLATE output. Field order matches template;
 * fewer fixed fields than expected means zk behavior changed; mark malformed (caller reports unknown, not empty notes).
 */
function parseLeanList(stdout, cfg, withSnippet = false) {
    const text = String(stdout ?? '');
    if (!text.trim())
        return { notes: [], malformed: false };
    const notes = [];
    let malformed = false;
    // 12 fixed fields (incl. id) + (optional) snippet + lead; lead last, extra parts rejoined
    const leadAt = withSnippet ? 13 : 12;
    for (const chunk of text.split(LEAN_RECORD)) {
        const record = chunk.replace(/^[\r\n]+|[\r\n]+$/g, '');
        if (!record.trim())
            continue;
        const parts = record.split(LEAN_FIELD);
        if (parts.length < leadAt) {
            malformed = true;
            continue;
        }
        const [absPath, title, words, created, modified, tags, status, type, authority, date, reason, id] = parts;
        const snippet = withSnippet ? clipSnippet(parts[12]) : '';
        const lead = parts.slice(leadAt).join(LEAN_FIELD).replace(/\s+/g, ' ').trim().slice(0, 200);
        const abs = absPath ?? '';
        if (!abs) {
            malformed = true;
            continue;
        }
        const rel = path.relative(cfg.notebook, abs).split(path.sep).join('/');
        const metadata = {};
        if (status)
            metadata.status = status;
        if (type)
            metadata.type = type;
        if (authority)
            metadata.authority = authority;
        if (date)
            metadata.date = date;
        if (reason)
            metadata['supersede-reason'] = reason;
        if (id)
            metadata.id = id;
        notes.push({
            title: String(title ?? ''),
            path: rel,
            absPath: abs,
            link: `[[${rel.replace(/\.[^./]+$/, '')}]]`,
            tags: String(tags ?? '').split(LEAN_TAG).map((t) => t.trim()).filter(Boolean),
            created: leanIso(created ?? ''),
            modified: leanIso(modified ?? ''),
            lead,
            snippet,
            summary: '',
            words: Number(words ?? 0),
            metadata,
            id: String(id ?? ''),
            status: String(status ?? ''),
            type: String(type ?? ''),
            authority: String(authority ?? ''),
        });
    }
    return { notes, malformed };
}
/**
 * Search + which match strategy was used.
 *
 * Falling back only on zero hits is not enough for CJK: when FTS hits 1–2 notes the model thinks "that's all",
 * then creates duplicates. So **CJK queries run both passes** (FTS + `-M re`), deduped and merged by path;
 * pure ASCII keeps one process and avoids the cost.
 */
export async function searchNotesDetailed(cfg, opts = {}, signal) {
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 10)));
    const statuses = (opts.status ?? []).filter(Boolean);
    const types = (opts.type ?? []).filter(Boolean);
    const jsFilter = statuses.length > 0 || types.length > 0;
    // With JS filters take more than first 200: in a 10k library first 200 may have only 3 active
    // while the library has 50 — silent missing results, not truncation. zk has no offset, no real paging;
    // use one lean full scan (10k ≈ 2 MB / 2.6 s vs 17.2 MB JSON), fetch MAX_SCAN + 1,
    // exceeding MAX_SCAN proves "capped" rather than exactly 10,000.
    const scanLimit = MAX_SCAN;
    // R3: split multi-word CJK. Whole-string queries keep the two-pass strategy; multi-word regex uses escaped
    // alternation (one process recall), then ranks by rawContent coverage (R3 item 2).
    const cjkWords = splitCjkQuery(opts.query ?? '');
    const queryTerms = cjkWords.length > 0
        ? cjkWords
        : (String(opts.query ?? '').trim() ? [String(opts.query ?? '').trim()] : []);
    const regexQuery = cjkWords.length > 0 ? cjkAlternation(cjkWords) : opts.query;
    const build = (strategy, format, fetchLimit) => {
        const args = ['list', '--quiet', '--no-pager', '--format', format, '--limit', String(fetchLimit)];
        if (format === LEAN_TEMPLATE || format === SEARCH_LEAN_TEMPLATE)
            args.push('-d', LEAN_RECORD);
        for (const name of excludedNames(cfg, { includeArchived: opts.includeArchived }))
            args.push('-x', name);
        if (opts.query)
            args.push('-m', strategy === 're' ? String(regexQuery) : opts.query);
        if (strategy)
            args.push('-M', strategy);
        for (const t of opts.tags ?? [])
            args.push('-t', t);
        if (opts.since)
            args.push('--created-after', opts.since);
        if (opts.until)
            args.push('--created-before', opts.until);
        if (opts.orphan)
            args.push('--orphan');
        if (opts.brokenLinks)
            args.push('--broken-links');
        // R1: with query and no explicit sort (or explicit relevance) do not pass --sort,
        // otherwise zk's created- overrides FTS relevance; relevance without query falls back to created-desc.
        const sortTerm = opts.sort === 'relevance'
            ? (opts.query ? undefined : SORT_TERMS['created-desc'])
            : (opts.sort ? SORT_TERMS[opts.sort] : undefined);
        if (sortTerm)
            args.push('--sort', sortTerm);
        for (const p of opts.paths ?? [])
            args.push(p);
        return args;
    };
    // 0.1.0 old notes have no frontmatter: missing status counts as active,
    // otherwise `status: ['active']` returns nothing on flat vaults (silent empty is harder to debug than error).
    // daily template has no frontmatter: `type: daily` falls back to dailyDir path,
    // otherwise tools can pass the enum value while queries always hit 0.
    const keep = (n) => (statuses.length === 0 || statuses.includes(n.status || 'active')) &&
        (types.length === 0 || types.includes(n.type) || (types.includes('daily') && isUnderDir(n.path, cfg.dailyDir)));
    /** No JS filter: limit + 1 suffices for hasMore; keep JSON (small, full fields) */
    const plainStrategy = async (strategy) => {
        const raws = parseList(await zk(cfg, build(strategy, 'json', limit + 1), { signal }));
        const notes = raws.map((raw) => toRecord(raw, cfg, queryTerms));
        const coverage = new Map();
        if (cjkWords.length > 0) {
            for (let i = 0; i < raws.length; i += 1) {
                coverage.set(notes[i].path, coverageOf(`${String(raws[i].title ?? '')} ${String(raws[i].rawContent ?? '')}`, cjkWords));
            }
        }
        return { notes, examined: notes.length, coverage };
    };
    /** With JS filter: scan MAX_SCAN + 1, filter then truncate to limit; field format see LEAN_TEMPLATE */
    const filteredStrategy = async (strategy) => {
        // Only with query fetch snippets[0] (R2): queryless scans would otherwise carry extra body text.
        const format = opts.query ? SEARCH_LEAN_TEMPLATE : LEAN_TEMPLATE;
        const parsed = parseLeanList(await zk(cfg, build(strategy, format, scanLimit + 1), { signal }), cfg, !!opts.query);
        const notes = parsed.notes.filter(keep);
        const coverage = new Map();
        if (cjkWords.length > 0) {
            // LEAN has no rawContent: coverage from title / lead / snippet only (best effort).
            for (const n of notes)
                coverage.set(n.path, coverageOf(`${n.title} ${n.lead} ${n.snippet}`, cjkWords));
        }
        return {
            notes,
            examined: parsed.notes.length,
            capped: parsed.notes.length > scanLimit,
            malformed: parsed.malformed,
            coverage,
        };
    };
    /** Merge coverage from both passes, sort coverage desc → original order (FTS first) → created-desc */
    const rank = (notes, ...maps) => {
        if (cjkWords.length === 0)
            return notes;
        const coverage = new Map();
        for (const m of maps) {
            for (const [p, c] of m ?? [])
                coverage.set(p, Math.max(coverage.get(p) ?? 0, c));
        }
        const order = new Map(notes.map((n, i) => [n.path, i]));
        return [...notes].sort((a, b) => (coverage.get(b.path) ?? 0) - (coverage.get(a.path) ?? 0)
            || (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0)
            || String(b.created).localeCompare(String(a.created)));
    };
    const finish = (notes, examined, extra = {}) => {
        const more = notes.length > limit || extra.capped === true;
        const completeness = more
            ? 'partial'
            : extra.malformed || extra.strategyFailed ? 'unknown' : 'complete';
        // R2: only complete gives exact total in notes.length; partial / unknown omit total.
        const total = completeness === 'complete' ? { total: notes.length } : {};
        // 15.6: read disk to fill summary for visible hits only (O(limit) local IO, zero child processes); scanNotes does not use this
        return { notes: attachSummaries(cfg, notes.slice(0, limit)), hasMore: more, completeness, scanned: examined, ...total, matchStrategy: 'fts' };
    };
    /**
     * mixed must look at "visible results after truncation": when FTS fills limit, regex extras
     * are sliced off even if present; cannot report mixed (UI would claim full-text gaps were filled).
     */
    const strategyOf = (base, merged) => {
        const top = new Set(base.slice(0, limit).map((n) => n.path));
        const visibleExtra = merged.slice(0, limit).some((n) => !top.has(n.path));
        return visibleExtra ? (base.length ? 'mixed' : 'regex') : base.length ? 'fts' : 'regex';
    };
    if (!jsFilter) {
        try {
            const hits = await plainStrategy();
            // No query / pure ASCII: keep single process
            if (!opts.query || !hasCjk(opts.query)) {
                if (hits.examined === 0 && opts.query) {
                    const retry = await plainStrategy('re');
                    return { ...finish(retry.notes, retry.examined), matchStrategy: 'regex' };
                }
                return finish(hits.notes, hits.examined);
            }
            // CJK present: run FTS and regex once each, merge deduped (FTS order first, regex fills gaps).
            // Catch regex errors separately: when FTS already has results, a substring error must not fail the whole search.
            let regex = null;
            let strategyFailed = false;
            try {
                regex = await plainStrategy('re');
            }
            catch (err) {
                if (!(err instanceof ZkError))
                    throw err;
                strategyFailed = true;
            }
            const seen = new Set(hits.notes.map((n) => n.path));
            const merged = [...hits.notes];
            for (const n of regex?.notes ?? []) {
                if (seen.has(n.path))
                    continue;
                seen.add(n.path);
                merged.push(n);
            }
            const ranked = rank(merged, hits.coverage, regex?.coverage);
            return {
                ...finish(ranked, hits.examined + (regex?.examined ?? 0), { strategyFailed }),
                matchStrategy: strategyOf(hits.notes, ranked),
            };
        }
        catch (err) {
            if (opts.query && err instanceof ZkError) {
                const retry = await plainStrategy('re');
                return { ...finish(rank(retry.notes, retry.coverage), retry.examined), matchStrategy: 'regex' };
            }
            throw err;
        }
    }
    // ── With status / type filters: fetch enough then filter ────────
    try {
        const hits = await filteredStrategy();
        if (!opts.query || !hasCjk(opts.query)) {
            if (hits.examined === 0 && opts.query) {
                const retry = await filteredStrategy('re');
                return { ...finish(retry.notes, retry.examined, retry), matchStrategy: 'regex' };
            }
            return finish(hits.notes, hits.examined, hits);
        }
        let regex = null;
        let strategyFailed = false;
        try {
            regex = await filteredStrategy('re');
        }
        catch (err) {
            if (!(err instanceof ZkError))
                throw err;
            strategyFailed = true;
        }
        const seen = new Set(hits.notes.map((n) => n.path));
        const merged = [...hits.notes];
        for (const n of regex?.notes ?? []) {
            if (seen.has(n.path))
                continue;
            seen.add(n.path);
            merged.push(n);
        }
        const ranked = rank(merged, hits.coverage, regex?.coverage);
        return {
            ...finish(ranked, hits.examined + (regex?.examined ?? 0), {
                capped: hits.capped || regex?.capped === true,
                malformed: hits.malformed || regex?.malformed === true,
                strategyFailed,
            }),
            matchStrategy: strategyOf(hits.notes, ranked),
        };
    }
    catch (err) {
        if (opts.query && err instanceof ZkError) {
            const retry = await filteredStrategy('re');
            return { ...finish(rank(retry.notes, retry.coverage), retry.examined, retry), matchStrategy: 'regex' };
        }
        throw err;
    }
}
/** Legacy entry returning notes only (most callers) */
export async function searchNotes(cfg, opts = {}, signal) {
    return (await searchNotesDetailed(cfg, opts, signal)).notes;
}
/** Max notes scanned per lint / dream run: hitting cap warns, never silently truncates (silent failures are hardest to debug) */
export const MAX_SCAN = 10_000;
/**
 * Fetch all notes at once (lint / dream / home) and state clearly whether scan completed.
 *
 * Fetch `limit + 1`: exactly limit cannot prove cap; one extra distinguishes
 * "exactly 10,000 notes" from "there is a 10,001st". Uses LEAN_TEMPLATE:
 * 10k measured JSON 17.2 MB / 2.3 s, lean ~2 MB / 2.6 s, 8x fewer bytes.
 * `warnings` see `zk()`.
 */
export async function scanNotes(cfg, opts = {}, signal) {
    const limit = Math.min(MAX_SCAN, Math.max(1, Math.trunc(opts.limit ?? MAX_SCAN)));
    const args = ['list', '--quiet', '--no-pager', '--format', LEAN_TEMPLATE, '-d', LEAN_RECORD, '--limit', String(limit + 1)];
    for (const name of excludedNames(cfg, { includeArchived: opts.includeArchived }))
        args.push('-x', name);
    // Read-only view uses modified-desc for "recently updated": let zk sort before truncating to limit + 1,
    // never sort the whole library in JS (keys from SORT_TERMS; unknown values keep zk default).
    const sortTerm = opts.sort ? SORT_TERMS[opts.sort] : undefined;
    if (sortTerm)
        args.push('--sort', sortTerm);
    const parsed = parseLeanList(await zk(cfg, args, { signal, warnings: opts.warnings }), cfg);
    const capped = parsed.notes.length > limit;
    const notes = capped ? parsed.notes.slice(0, limit) : parsed.notes;
    // Same rule as finish in searchNotesDetailed: partial (cap hit) overrides unknown (parse failure);
    // when both, say "more exist" before "parse may be incomplete".
    const completeness = capped ? 'partial' : parsed.malformed ? 'unknown' : 'complete';
    return { notes, completeness, scanned: notes.length, limit };
}
/** Legacy entry returning notes only. Use `scanNotes` when tri-state is needed (lint / dream / home). */
export async function allNotes(cfg, opts = {}, signal) {
    return (await scanNotes(cfg, opts, signal)).notes;
}
/**
 * Pick notes with zk filters, fetch **absolute paths** only.
 * Never `{{path}}`: it is cwd-relative and becomes `../../tmp/...` in another cwd (same pitfall).
 * One process per filter kind, never per note; fetch MAX_SCAN + 1 to distinguish "exactly 10,000" from "more exist".
 */
export async function scanNotesWithFlag(cfg, flag, signal) {
    const args = ['list', '--quiet', '--no-pager', '--format', '{{absPath}}', '--limit', String(MAX_SCAN + 1), flag];
    for (const name of excludedNames(cfg))
        args.push('-x', name);
    const out = await zk(cfg, args, { signal });
    const all = out.split('\n').map((line) => line.trim()).filter(Boolean);
    const capped = all.length > MAX_SCAN;
    const paths = capped ? all.slice(0, MAX_SCAN) : all;
    return { paths, completeness: capped ? 'partial' : 'complete', scanned: paths.length };
}
/**
 * `zk graph` `--limit` cap. It limits **notes loaded** (`zk graph --help`: `Limit the number of notes found`),
 * not edges — measured 1 source + 6 targets with `--limit 3` returns only 2 edges. Incomplete edges cause **false positives**; see `graphEdges`.
 */
export const MAX_GRAPH_NOTES = 10_000;
/**
 * All wiki link edges (one `zk graph`). Paths are **notebook-relative**, compared by path, targetId not cached (ids change).
 *
 * `truncated` must propagate: zk does not error on `--limit`, and if the missing edge is a backlink,
 * S→X is misread as one-way — the only truncation in lint that causes **false positives** (note scan cap only misses).
 *
 * Judge by JSON `notes` array length (notes actually loaded, `--limit 3` → 3). Counting only nodes in edges misses:
 * with sparse links neither endpoint may load and zero edges return, `nodes.size` stays 0 (`--limit 3` measured 0 edges).
 * Only fall back to edge node count when `notes` is absent (old zk).
 */
export async function graphEdges(cfg, signal, opts = {}) {
    const limit = Math.min(MAX_GRAPH_NOTES, Math.max(1, Math.trunc(opts.limit ?? MAX_GRAPH_NOTES)));
    const args = ['graph', '--quiet', '--format', 'json', '--limit', String(limit)];
    for (const name of excludedNames(cfg, { includeArchived: opts.includeArchived }))
        args.push('-x', name);
    const text = await zk(cfg, args, { signal });
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start)
        return { edges: [], truncated: false, completeness: 'unknown' };
    let graph;
    try {
        graph = JSON.parse(text.slice(start, end + 1));
    }
    catch {
        return { edges: [], truncated: false, completeness: 'unknown' };
    }
    const out = [];
    const nodes = new Set();
    for (const link of graph.links ?? []) {
        const sourcePath = String(link.sourcePath ?? '');
        const targetPath = String(link.targetPath ?? '');
        const snippetStart = Number(link.snippetStart);
        if (!sourcePath || !targetPath)
            continue;
        out.push({ sourcePath, targetPath, snippetStart: Number.isFinite(snippetStart) ? snippetStart : -1 });
        nodes.add(sourcePath);
        nodes.add(targetPath);
    }
    // notes is actual loaded note count; OR both conditions — over-warn rather than silently drop the warning
    const loaded = Array.isArray(graph.notes) ? graph.notes.length : 0;
    const truncated = loaded >= limit || nodes.size >= limit;
    // Without notes array (old zk), nodes below limit cannot prove complete
    const completeness = truncated ? 'partial' : Array.isArray(graph.notes) ? 'complete' : 'unknown';
    return { edges: out, truncated, completeness };
}
/**
 * Default full-graph budget (notes): config `graphBudgetNotes` takes precedence (defaults to this).
 *
 * Measured: 1k / 0 links 0.45 s, 10k / 1 link 26–31 s / 17 MB; cost grows linearly with links
 * (6.6 s + 26 ms × links); real vaults with 2–5 links/note exceed 60 s at 10k.
 * Above this do not call `graphEdges`: use per-note reverse queries (`backlinksOf` / `outlinksOf`),
 * report partial explicitly, never pass "returned results" off as complete.
 */
export const GRAPH_BUDGET_NOTES = 2_000;
/** Default per-note query cap: enough for display; link-rewriting callers pass a larger limit */
export const MAX_LINK_NOTES = 200;
/**
 * Per-note link queries: one `zk list --link-to` / `--linked-by`, never a full graph.
 *
 * ⚠️ **Absolute paths only**. Measured on zk 0.15.7: relative path, title, or nonexistent path makes the filter
 * act as if omitted and returns the **whole library** — block it up front rather than treat that as inbound links.
 */
async function linkedNotes(cfg, flag, rel, opts = {}, signal) {
    const root = path.resolve(cfg.notebook);
    const abs = path.resolve(cfg.notebook, rel);
    if (abs !== root && !abs.startsWith(root + path.sep))
        return { notes: [], truncated: false, completeness: 'complete' };
    if (!fs.existsSync(abs))
        return { notes: [], truncated: false, completeness: 'complete' };
    const limit = Math.min(MAX_SCAN, Math.max(1, Math.trunc(opts.limit ?? MAX_LINK_NOTES)));
    const args = ['list', '--quiet', '--no-pager', '--format', 'json', '--limit', String(limit + 1), flag, abs];
    for (const name of excludedNames(cfg, { includeArchived: opts.includeArchived }))
        args.push('-x', name);
    const raws = parseList(await zk(cfg, args, { signal }));
    const notes = raws.map((raw) => toRecord(raw, cfg));
    const truncated = notes.length > limit;
    const result = { notes: notes.slice(0, limit), truncated, completeness: truncated ? 'partial' : 'complete' };
    if (opts.keepContent) {
        const contents = new Map();
        for (let i = 0; i < notes.length; i += 1) {
            contents.set(notes[i].path, String(raws[i]?.rawContent ?? raws[i]?.body ?? ''));
        }
        result.contents = contents;
    }
    return result;
}
/** Who links to this note (backlinks). Paths are notebook-relative; missing target returns empty, never whole library */
export async function backlinksOf(cfg, rel, opts = {}, signal) {
    const found = await linkedNotes(cfg, '--link-to', rel, opts, signal);
    return { ...found, notes: found.notes.filter((n) => n.path !== rel) };
}
/** Who this note links to (outlinks). Same: missing target returns empty */
export async function outlinksOf(cfg, rel, opts = {}, signal) {
    const found = await linkedNotes(cfg, '--linked-by', rel, opts, signal);
    return { ...found, notes: found.notes.filter((n) => n.path !== rel) };
}
/** Normalize `[[target|alias]]` / `[[target#section]]` / `./notes/x.md` to bare target `notes/x` */
function walkSeedTarget(raw) {
    let target = String(raw ?? '').trim();
    const wrapped = /^\[\[([^\]]*)\]\]$/.exec(target);
    if (wrapped)
        target = String(wrapped[1] ?? '');
    return target.split('|')[0].split('#')[0].trim().replace(/\\/g, '/').replace(/^\.\//, '');
}
/** Looks like a path (contains / or note extension) — path form checks disk, not index */
function looksLikePath(target) {
    return target.includes('/') || NOTE_EXT.test(target);
}
function seedAt(cfg, rel, opts = {}) {
    const root = path.resolve(cfg.notebook);
    const abs = path.resolve(cfg.notebook, rel);
    if (abs !== root && !abs.startsWith(root + path.sep))
        return null;
    // Seed is also an "entry into the network": meta / raw are not navigable notes; archive needs explicit allow.
    // Same rule as neighbor-side `excludedNames` — cannot filter neighbors while letting any seed in.
    const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    // Allow resolving when callers need accurate "this is meta / raw" errors (writing links, specifying replacement)
    if (!opts.allowExcluded && isMetaPath(norm))
        return null;
    if (!opts.allowExcluded && (norm === 'raw' || norm.startsWith('raw/')))
        return null;
    if (!opts.includeArchived && inArchive(cfg, norm))
        return null;
    try {
        if (!fs.statSync(abs).isFile())
            return null;
    }
    catch {
        return null;
    }
    let title = '';
    try {
        title = String(parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.title ?? '');
    }
    catch { /* title only for display */ }
    return { title: title || path.basename(rel, path.extname(rel)), path: rel, absPath: abs };
}
/**
 * Strict note reference resolution: path / `[[path]]` checks disk only (0 child processes); title / `[[id]]`
 * runs one `zk list -M exact` (1 child process).
 *
 * **No full-text fallback**: wrong path / missing title means not found; never pass off search top1 as target.
 * Real incident: `[[notes/concepts/...]]` pointed to a nonexistent file and old `findNote` fell back to full-text search,
 * silently linking it to an unrelated note while `linkNotes` reported success.
 * So "references written into the vault" (wiki links, replacement notes, graph walk seeds) must use this entry.
 *
 * Why not "full scan + resolveWikiTarget": on 10k that is a full `zk list` (~2.6 s / 2 MB),
 * raising single-seed one-hop from 2 processes to 3, violating R8 cost.
 * `-M exact` matches frontmatter id and title, but it is per-word not whole-string exact
 * (`memory budget` also hits `memory budget another note`), so candidates are compared again in JS
 * on id / title / filename; mismatch means not found — never use first hit as seed.
 */
export async function resolveNoteRef(cfg, raw, opts = {}, signal) {
    const target = walkSeedTarget(raw);
    if (!target)
        return null;
    if (looksLikePath(target)) {
        const candidates = NOTE_EXT.test(target) ? [target] : [target, `${target}.md`];
        for (const candidate of candidates) {
            const hit = seedAt(cfg, candidate, opts);
            if (hit)
                return hit;
        }
        return null;
    }
    const args = [
        'list', '--quiet', '--no-pager', '--format', LEAN_TEMPLATE, '-d', LEAN_RECORD,
        '--limit', '5', '-M', 'exact', '-m', target,
    ];
    // Same exclusion rule as neighbors: with include_archived a seed may be an archived note
    for (const name of excludedNames(cfg, { includeArchived: opts.includeArchived }))
        args.push('-x', name);
    const notes = parseLeanList(await zk(cfg, args, { signal }), cfg).notes;
    const wanted = normalizeTitle(target);
    const hit = notes.find((n) => n.id && n.id === target)
        ?? notes.find((n) => normalizeTitle(n.title) === wanted)
        ?? notes.find((n) => normalizeTitle(path.basename(n.path, path.extname(n.path))) === wanted);
    return hit ? { title: hit.title || path.basename(hit.path, path.extname(hit.path)), path: hit.path, absPath: hit.absPath } : null;
}
/**
 * R8: walk one hop from a seed (per-note queries, no full graph).
 *
 * Cost: path seed = `both` 2 child processes (backlinksOf + outlinksOf; 10k measured in docs/bench-baseline.md);
 * title / id seed adds one `-M exact` resolution (3 total). `limit` hard-clamped to `MAX_LINK_NOTES` = 200,
 * not `MAX_SCAN` — that with `--format json` emits 17 MB, bringing back full-graph cost.
 * Excludes archive / raw / meta by default (same rule as `excludedNames`): both neighbors and **seed** filtered,
 * never one side only.
 *
 * Each neighbor carries `section` / `linkLine` (edge section and line):
 * inbound uses neighbor JSON's already-transferred `rawContent`, outbound reads seed file once — **0 extra child processes** either way.
 * Without these fields `lead` is the same text for every outlink of a seed, giving only 8 titles.
 */
export async function walkFrom(cfg, opts, signal) {
    const direction = opts.direction ?? 'both';
    const limit = Math.min(MAX_LINK_NOTES, Math.max(1, Math.trunc(opts.limit ?? 10)));
    const seed = await resolveNoteRef(cfg, opts.seed, { includeArchived: opts.includeArchived }, signal);
    if (!seed)
        return { seed: null, notes: [], truncated: false, completeness: 'complete' };
    const directions = direction === 'both' ? ['in', 'out'] : [direction];
    const notes = [];
    const seen = new Set();
    let truncated = false;
    // Outbound "that line" is in the seed; inbound is in neighbors (JSON already carries rawContent)
    let seedContent = '';
    if (direction !== 'in') {
        try {
            seedContent = fs.readFileSync(seed.absPath, 'utf8');
        }
        catch {
            seedContent = '';
        }
    }
    for (const relation of directions) {
        const found = relation === 'in'
            ? await backlinksOf(cfg, seed.path, { limit, includeArchived: opts.includeArchived, keepContent: true }, signal)
            : await outlinksOf(cfg, seed.path, { limit, includeArchived: opts.includeArchived }, signal);
        if (found.truncated)
            truncated = true;
        for (const note of found.notes) {
            // Dedupe by identity key: mutually linked notes appear in both directions, report once (in before out)
            const key = noteKey(note);
            if (seen.has(key))
                continue;
            seen.add(key);
            const ctx = relation === 'out'
                ? linkContextOf(seedContent, note, seed.path)
                : linkContextOf(found.contents?.get(note.path) ?? '', seed, note.path);
            notes.push({
                title: note.title, path: note.path, absPath: note.absPath, relation, lead: note.lead,
                ...(ctx ? { section: ctx.section, linkLine: ctx.line } : {}),
            });
        }
    }
    return { seed, notes, truncated, completeness: truncated ? 'partial' : 'complete' };
}
/**
 * Flags **dropped** by `zk-kit query`: they bypass unified exclusions or break JSON parsing.
 * Both long and short names listed (`--exclude` / `-x` are two spellings of one thing).
 */
const LIST_FLAGS_DROPPED = new Set([
    'notebook-dir', 'working-dir', 'format', 'exclude', 'no-input', 'no-pager', 'quiet', 'json', 'help',
    'f', 'x', 'W', 'P', 'q', 'h',
]);
const LIST_FLAGS_WITH_VALUE = new Set(['notebook-dir', 'working-dir', 'format', 'exclude', 'f', 'x', 'W']);
/** Sanitize passthrough args: drop invariant-breaking flags with their values, keep the rest untouched */
export function sanitizeListArgs(argv) {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] ?? '');
        if (!arg || arg === '--')
            continue;
        if (arg.startsWith('--')) {
            const name = arg.slice(2).split('=')[0];
            if (LIST_FLAGS_DROPPED.has(name)) {
                if (!arg.includes('=') && LIST_FLAGS_WITH_VALUE.has(name))
                    i++;
                continue;
            }
            out.push(arg);
            continue;
        }
        // Negative numbers are values (e.g. after --created-after), not short flags
        if (arg.length > 1 && arg[0] === '-' && !/^-\d/.test(arg)) {
            const name = arg[1];
            if (LIST_FLAGS_DROPPED.has(name)) {
                if (arg.length === 2 && LIST_FLAGS_WITH_VALUE.has(name))
                    i++;
                continue;
            }
        }
        out.push(arg);
    }
    return out;
}
/**
 * `zk list` passthrough entry (human CLI). Exclusions and format injected here, not by callers.
 *
 * Zero hits with `-m` falls back to regex (`-M re`): FTS5 does not split CJK; without fallback
 * `query -m CJK phrase` silently returns empty (same pitfall as searchNotes).
 * If the user supplied `-M`, respect it and do not override.
 */
export async function queryNotes(cfg, argv, signal) {
    const passthrough = sanitizeListArgs(argv);
    const base = ['list', '--quiet', '--no-pager', '--format', 'json'];
    for (const name of excludedNames(cfg))
        base.push('-x', name);
    const runOnce = async (extra) => parseList(await zk(cfg, [...base, ...passthrough, ...extra], { signal })).map((raw) => toRecord(raw, cfg));
    const hasMatch = passthrough.some((a) => a === '-m' || a === '--match' || a.startsWith('--match=') || a.startsWith('-m='));
    const hasStrategy = passthrough.some((a) => a === '-M' || a === '--match-strategy' || a.startsWith('--match-strategy=') || a.startsWith('-M='));
    const hits = await runOnce([]);
    if (hits.length === 0 && hasMatch && !hasStrategy)
        return await runOnce(['-M', 're']);
    return hits;
}
/** Path → absolute path; outside notebook rejected */
export function absPathOf(cfg, p) {
    const raw = String(p ?? '').trim();
    if (!raw)
        throw new ZkError('Path cannot be empty', undefined, 'bad-path');
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cfg.notebook, raw);
    const nb = path.resolve(cfg.notebook);
    if (abs !== nb && !abs.startsWith(nb + path.sep)) {
        throw new ZkError(`Path is outside notebook: ${p}`, 'Only files under ' + nb + ' may be read or written', 'outside');
    }
    // .zk/ is zk's own index and config: reading is meaningless, writing corrupts the notebook
    const rel = path.relative(nb, abs);
    if (rel === '.zk' || rel.startsWith('.zk' + path.sep) || rel.startsWith('.zk/')) {
        throw new ZkError(`Cannot directly read/write zk internal files: ${p}`, '.zk/ is managed by zk itself', 'outside');
    }
    return abs;
}
export function relPathOf(cfg, abs) {
    return path.relative(cfg.notebook, abs).split(path.sep).join('/');
}
/**
 * raw/ is read-only source material, in excludedNames: writing succeeds without error but is excluded from the index —
 * "written, no error, unsearchable" is harder to debug than failing directly. So block at the write entry.
 * Reads unaffected: raw material can still be read.
 */
function assertWritablePath(cfg, abs) {
    const rel = relPathOf(cfg, abs);
    if (rel === 'raw' || rel.startsWith('raw/')) {
        throw new ZkError(`raw/ is read-only source material and cannot be written: ${rel}`, 'Write conclusions to notes/, observations to daily; read source material in place, never edit or move');
    }
}
/**
 * archive/ only holds old conclusions moved by `supersede`: creating there does not error,
 * but archive is in excludedNames — the note vanishes from search, stats, and backlinks.
 * Only supersede writes archive: `zk_rename` into archive has its own guard (see renameNote); here block "create" only.
 */
export function assertNotArchiveCreate(cfg, rel) {
    const clean = (value) => String(value ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
    const target = clean(rel);
    const archive = clean(cfg.archiveDir);
    if (!archive)
        return;
    if (target === archive || target.startsWith(archive + '/')) {
        throw new ZkError(`${archive}/ only holds retired notes moved by supersede and cannot be created in: ${target || archive}`, `Write new notes under ${cfg.notesDir}/ or ${cfg.dailyDir}/; use zk_supersede to retire old conclusions`);
    }
}
/**
 * Root meta files are the human working surface: create / link / retire would bypass zk_append's guard,
 * losing the audit trail of "who changed memory", and could even move MEMORY.md into archive/.
 * Same-named files in subdirectories remain ordinary notes, unaffected.
 */
function assertNotMeta(cfg, abs, action) {
    const rel = relPathOf(cfg, abs);
    if (!isMetaPath(rel))
        return;
    throw new ZkError(`${rel} is a meta file and cannot be ${action}`, `${META_NAMES.join(' / ')} are edited directly by humans and agents; same-named files in subdirectories are ordinary notes`);
}
function noteFromDisk(cfg, abs) {
    const content = fs.readFileSync(abs, 'utf8');
    const stat = fs.statSync(abs);
    const heading = content.match(/^#\s+(.+)$/m);
    const tags = [...content.matchAll(new RegExp(HASHTAG_SRC, 'gu'))].map((m) => m[1]);
    const fields = parseFrontmatter(content).fields;
    return {
        title: heading ? heading[1].trim() : path.basename(abs, path.extname(abs)),
        path: relPathOf(cfg, abs),
        absPath: abs,
        link: '',
        tags: [...new Set(tags)],
        created: stat.birthtime.toISOString(),
        modified: stat.mtime.toISOString(),
        lead: '',
        snippet: '',
        summary: summarizeContent(content),
        words: content.split(/\s+/).filter(Boolean).length,
        metadata: { ...fields },
        id: fields.id ?? '',
        status: fields.status ?? '',
        type: fields.type ?? '',
        authority: fields.authority ?? '',
        content,
        chars: content.length,
    };
}
/** Read one note by path (notebook-relative or absolute inside notebook) */
export async function readNote(cfg, p, signal) {
    const abs = absPathOf(cfg, p);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile())
        throw new ZkError(`Note not found: ${p}`, undefined, 'not-found');
    let record = null;
    try {
        const rel = relPathOf(cfg, abs);
        const found = await searchNotes(cfg, { paths: [rel], limit: 20 }, signal);
        record = found.find((n) => path.resolve(n.absPath || n.path) === abs) ?? null;
    }
    catch { /* broken index does not block direct file read */ }
    const doc = noteFromDisk(cfg, abs);
    if (!record)
        return doc;
    return { ...doc, ...record, content: doc.content, chars: doc.chars, title: record.title || doc.title, tags: record.tags.length ? record.tags : doc.tags };
}
/**
 * Find one note by path or query (read-only display).
 *
 * Path form (contains `/` or extension) checks disk only: missing file returns null, **no full-text fallback** —
 * that would turn "wrong path" silently into "show another note", same pitfall as wrong links (see resolveNoteRef).
 * Wiki links use extensionless stems, so path form tries adding `.md` once.
 * Title / keyword form still searches: this is `show --query`'s fuzzy entry.
 */
export async function findNote(cfg, query, signal) {
    const trimmed = query.trim();
    if (!trimmed)
        return null;
    if (trimmed.includes('/') || NOTE_EXT.test(trimmed)) {
        for (const candidate of NOTE_EXT.test(trimmed) ? [trimmed] : [trimmed, `${trimmed}.md`]) {
            const abs = absPathOf(cfg, candidate);
            if (fs.statSync(abs, { throwIfNoEntry: false })?.isFile())
                return readNote(cfg, candidate, signal);
        }
        return null;
    }
    const [hit] = await searchNotes(cfg, { query: trimmed, limit: 1 }, signal);
    if (!hit)
        return null;
    return readNote(cfg, hit.absPath || hit.path, signal);
}
/** Disallowed filename chars: path separators + Windows-invalid chars (vault syncs to Windows / goes into zips) */
const BAD_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f]/;
/**
 * Validate a caller-supplied filename (basename only, no extension).
 *
 * Only checks "can this become a file": exceeding the 255-byte path component limit gives ENAMETOOLONG,
 * which is not actionable; replaced here with an actionable message. Readability not judged here.
 */
function normalizeNoteName(raw) {
    const name = String(raw ?? '').trim().replace(NOTE_EXT, '');
    if (!name)
        throw new ZkError('Filename cannot be empty', 'Omit name to let zk generate from title; if given it must have content');
    if (name === '.' || name === '..')
        throw new ZkError(`Filename cannot be ${name}`);
    if (name.startsWith('.'))
        throw new ZkError(`Filename cannot start with .: ${name}`, 'A leading dot makes it a hidden file; remove it');
    if (BAD_FILE_NAME.test(name)) {
        throw new ZkError(`Filename contains invalid characters: ${name}`, 'Give only the filename, no / \\ : * ? " < > |; use dir to change directory');
    }
    // 255 is the path component limit including extension (.md takes 3 bytes)
    if (Buffer.byteLength(name) > 252) {
        throw new ZkError(`Filename too long: ${Buffer.byteLength(name)} bytes`, 'Filesystem component limit is 255 bytes; shorten to 252 bytes or less (about 80 CJK chars)');
    }
    return name;
}
/**
 * Stable ID: 10 hex chars random (40 bit, negligible collision at 10⁴ notes).
 * Lowercase hex only; never collides with path / `.md` suffix / CJK titles, recognizable as `[[id]]`.
 */
export function newNoteId() {
    return randomBytes(5).toString('hex');
}
/**
 * Create a note with zk new (body via stdin → template {{content}}).
 *
 * Name collision: `zk new` on existing filename exits 0, **writes no content**, only echoes path — unchecked, content is silently lost.
 * So snapshot the directory before creating; if filename existed, throw (original content untouched, safe to retry).
 */
export async function createNote(cfg, input, signal, scan = (c, s) => allNotes(c, { includeArchived: true }, s)) {
    const title = input.title.trim();
    if (!title)
        throw new ZkError('Title cannot be empty');
    // Given name is a definite basename: validate first, rename after creation
    const wanted = input.name ? normalizeNoteName(input.name) : '';
    const dir = (input.dir ?? cfg.notesDir).replace(/^\/+/, '') || '.';
    const skipOnConflict = input.onConflict === 'skip';
    /** Existing file title: frontmatter first, then filename stem (do not use requested title on skip collision) */
    const titleOf = (abs, fallback) => {
        try {
            const title = parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.title;
            return String(title ?? '').trim() || fallback;
        }
        catch {
            return fallback;
        }
    };
    /** `onConflict: 'skip'` result: existing note's path and shape with `created: false` */
    const existingResult = (abs, existingTitle) => {
        let sections = [];
        let id = '';
        try {
            const text = fs.readFileSync(abs, 'utf8');
            sections = sectionHeadings(text);
            id = String(parseFrontmatter(text).fields.id ?? '');
        }
        catch { /* unreadable: give path only */ }
        return {
            path: relPathOf(cfg, abs), absPath: abs, title: existingTitle, created: false,
            archived: [], similar: [], tagHints: [], summaryApplied: false,
            emptyTemplateSections: [], mergedSlots: [], droppedSlots: [], sections, id,
        };
    };
    // One full scan (incl. archive) does two jobs: live duplicate check + archive same-title hint.
    // Previously two `zk list` runs: scanning the same vault twice with an extra process.
    const dupCheck = cfg.structure !== 'layered';
    let archived = [];
    let similar = [];
    let snapshot = null;
    if (hasNotebook(cfg)) {
        try {
            snapshot = await scan(cfg, signal);
        }
        catch (err) {
            // flat title dedup is a hard pre-write gate (unchecked silently loses content); scan failure must fail closed;
            // layered duplicates rejected by zk; archive hint is extra — if scan fails, still create, prefer fewer hints.
            if (dupCheck)
                throw err;
        }
        if (snapshot) {
            // flat uses zk default random {{id}} filenames; filename dedup never hits; title duplicates must be checked before create.
            // layered groups use {{slug title}}; same-name in same dir rejected by zk; different dirs allowed (lint hints).
            // Visible notes only: archive old conclusions do not participate, titles may be reused.
            if (dupCheck) {
                const key = normalizeTitle(title);
                const existing = snapshot.find((n) => !inArchive(cfg, n.path) && normalizeTitle(n.title) === key);
                if (existing) {
                    if (skipOnConflict)
                        return existingResult(absPathOf(cfg, existing.path), existing.title);
                    throw new ZkError(`A note with this title already exists: ${existing.path}`, 'Use another title, or edit that note with read / edit; archived old conclusions do not count, titles may be reused');
                }
            }
            else if (wanted) {
                // Layered notes with name bypass zk slug collision (filename decoupled from title, so not rejected),
                // so add a same-dir title check — same rule as lint duplicateTitles.
                const key = normalizeTitle(title);
                const dirKey = dir.replace(/\/+$/, '');
                const existing = snapshot.find((n) => !inArchive(cfg, n.path)
                    && path.posix.dirname(n.path) === dirKey
                    && normalizeTitle(n.title) === key);
                if (existing) {
                    if (skipOnConflict)
                        return existingResult(absPathOf(cfg, existing.path), existing.title);
                    throw new ZkError(`Same-title note already exists in this directory: ${existing.path}`, 'Use another title, or edit that note with read / edit');
                }
            }
            archived = archivedHits(cfg, snapshot, title);
        }
    }
    // zk resolves relative dirs against cwd, not notebook → always absolute paths;
    // run absPathOf first: never mkdir `../..` before zk rejects.
    const dirAbs = absPathOf(cfg, dir);
    assertNotArchiveCreate(cfg, relPathOf(cfg, dirAbs));
    assertWritablePath(cfg, dirAbs);
    // name is definite: pre-check with default extension; do not let zk create a root meta file
    if (wanted)
        assertNotMeta(cfg, path.join(dirAbs, `${wanted}.md`), 'created');
    fs.mkdirSync(dirAbs, { recursive: true });
    const before = new Set(fs.readdirSync(dirAbs));
    // name is definite, collision detectable before create: zk collision is exit 0 + dropped content, do not wait
    const clash = wanted && [...before].find((f) => path.basename(f, path.extname(f)) === wanted);
    if (clash) {
        if (skipOnConflict) {
            const clashAbs = path.join(dirAbs, clash);
            return existingResult(clashAbs, titleOf(clashAbs, path.basename(clash, path.extname(clash))));
        }
        throw new ZkError(`A note with this name already exists: ${dir === '.' ? '' : dir + '/'}${clash}`, 'Use another name, or edit that note with read / edit');
    }
    // Tags first go into body (template's `{{content}}` position is correct); after create decide whether to move to frontmatter:
    // only this supports both "template has tags field" (layered) and "only body hashtag indexable" (flat).
    const inputTags = [...new Set((input.tags ?? []).map((t) => String(t).trim().replace(/^#+/, '')).filter(Boolean))];
    const injected = inputTags.length ? withTagsDetailed(input.content ?? '', inputTags) : { content: input.content ?? '', appended: null };
    const args = ['new', dirAbs, '-t', title, '-i', '-p'];
    if (input.group)
        args.push('-g', input.group);
    // Pass only when type/authority given: flat daily/notes templates have no {{extra.*}}, harmless but unnecessary
    if (input.type)
        args.push('--extra', `type=${input.type}`);
    if (input.authority)
        args.push('--extra', `authority=${input.authority}`);
    const stdout = await zk(cfg, args, { signal, input: injected.content });
    const last = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
    if (!last)
        throw new ZkError('zk new did not return a note path');
    const abs = path.isAbsolute(last) ? last : path.resolve(cfg.notebook, last);
    if (!fs.existsSync(abs))
        throw new ZkError(`zk reported success but file does not exist: ${abs}`);
    // If extension changed to .markdown etc, pre-check may miss; guard here too (only delete file created this run)
    const createdRel = relPathOf(cfg, abs);
    // Similar titles (P2): compare in **actual directory** (layered without dir: decided by type / group).
    // Hint only, never blocks — exact duplicates already errored; same implementation as zk_lint similarTitles.
    if (snapshot) {
        similar = similarCandidates(snapshot.filter((n) => !inArchive(cfg, n.path)), title, path.posix.dirname(createdRel));
    }
    if (isMetaPath(createdRel)) {
        if (!before.has(path.basename(abs))) {
            try {
                fs.rmSync(abs, { force: true });
            }
            catch { /* block even if cannot delete */ }
        }
        throw new ZkError(`${createdRel} is a meta file and cannot be created`, `${META_NAMES.join(' / ')} are edited directly by humans and agents; same-named files in subdirectories are ordinary notes`);
    }
    if (before.has(path.basename(abs))) {
        if (skipOnConflict)
            return existingResult(abs, titleOf(abs, title));
        throw new ZkError(`A note with this name already exists: ${relPathOf(cfg, abs)}`, 'On collision zk does not overwrite (this body was dropped; original file untouched). Use another title, or edit that note with read / edit');
    }
    // name changes basename only, not directory: relative links and [[stem]] unaffected, so this is a pure file move.
    // Cross-directory rename must rewrite links; that is zk_rename / renameNote's job, not this path.
    let finalAbs = abs;
    if (wanted && path.basename(abs, path.extname(abs)) !== wanted) {
        const targetAbs = path.join(path.dirname(abs), wanted + (path.extname(abs) || '.md'));
        try {
            fs.renameSync(abs, targetAbs);
        }
        catch (err) {
            throw new ZkError(`Note created but rename failed: ${err instanceof Error ? err.message : String(err)}`, `File is still at ${relPathOf(cfg, abs)}; rename it manually or delete and retry`);
        }
        finalAbs = targetAbs;
        // Index still has zk-generated filename: without refreshing, next search / stats read stale path
        await refreshIndexQuietly(cfg, signal);
    }
    // Summary can only be filled after create: template `## Summary` starts empty and `{{content}}` sits below it — body cannot write this section
    let summaryApplied = false;
    let summaryWarning;
    if (input.summary?.trim()) {
        try {
            const text = fs.readFileSync(finalAbs, 'utf8');
            const filled = fillSummary(text, input.summary);
            summaryApplied = filled.applied;
            if (filled.text !== text) {
                fs.writeFileSync(finalAbs, filled.text, 'utf8');
                markIndexDirty(cfg); // zk new indexed pre-fill file; summary searchable after next index
            }
            if (!filled.applied) {
                summaryWarning = 'summary not written: body already has a Summary section (not overwritten); edit that section directly';
            }
        }
        catch (err) {
            // Note already created: cleanup failure degrades to warning only; do not make the whole write look failed
            summaryWarning = `summary not written: ${err instanceof Error ? err.message : String(err)} (file created; edit that section directly)`;
        }
    }
    // Stable ID: write id only for notes created by zk_new; old notes / journals never backfilled.
    // Write after create: zk new -i indexed template output; changing file marks dirty for next read (R6).
    // Tag placement decided here too: template `tags` field merges and removes appended body line; else body stays.
    // Swallow cleanup failures (same as markIndexDirty): note exists; never make cleanup look like create failure.
    try {
        const text = fs.readFileSync(finalAbs, 'utf8');
        let next = placeTags(text, inputTags, injected.appended);
        if (!parseFrontmatter(next).fields.id)
            next = setFrontmatter(next, { id: newNoteId() });
        if (next !== text) {
            fs.writeFileSync(finalAbs, next, 'utf8');
            markIndexDirty(cfg);
        }
    }
    catch { /* cleanup failed: file on disk, no rollback, no misleading error */ }
    // Template slot merge: when body wrote `## Summary` / `## Content` / `## Key claims` / `## Quotes` / `## Links`,
    // move content into template slots, delete duplicate headings and empty shells — `{{content}}` lands after slots, merging avoids duplicates.
    // Swallow cleanup failures: note exists; never make formatting cleanup look like create failure.
    let mergedSlots = [];
    let droppedSlots = [];
    try {
        const text = fs.readFileSync(finalAbs, 'utf8');
        const result = mergeTemplateSlots(text);
        if (result.text !== text) {
            fs.writeFileSync(finalAbs, result.text, 'utf8');
            markIndexDirty(cfg);
        }
        mergedSlots = result.merged;
        droppedSlots = result.dropped;
    }
    catch { /* cleanup failed: file on disk, no rollback */ }
    // Empty template content slots (body created its own `##`): unavoidable shape when `{{content}}` sits below `## Content`.
    // Report only, no body edits — same as fillSummary's "fill only, never delete"; logic in lib/sections.ts shared with lint.
    let emptyTemplateSections = [];
    let sections = [];
    let id = '';
    try {
        const text = fs.readFileSync(finalAbs, 'utf8');
        emptyTemplateSections = emptyTemplateSlots(text).map((slot) => slot.heading);
        sections = sectionHeadings(text);
        id = String(parseFrontmatter(text).fields.id ?? '');
    }
    catch { /* cleanup failed: file on disk, no rollback */ }
    // Similar tags: use only pre-create snapshot (rescanning is an extra process); archived old vocabulary excluded
    let tagHints = [];
    if (inputTags.length && snapshot) {
        const counts = new Map();
        for (const note of snapshot) {
            if (inArchive(cfg, note.path))
                continue;
            for (const tag of note.tags)
                counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
        const inventory = [...counts].map(([tag, count]) => ({ tag, count }));
        tagHints = inputTags.flatMap((input) => similarTags(input, inventory, 2).map((hit) => ({ ...hit, input })));
    }
    return {
        created: true,
        path: relPathOf(cfg, finalAbs),
        absPath: finalAbs,
        title,
        archived,
        similar,
        tagHints,
        summaryApplied,
        summaryWarning,
        emptyTemplateSections,
        mergedSlots,
        droppedSlots,
        sections,
        id,
    };
}
/** Whether notebook-relative path is under archive (supersede moves files there keeping path) */
export function inArchive(cfg, rel) {
    return rel === cfg.archiveDir || rel.startsWith(`${cfg.archiveDir}/`);
}
/**
 * Same-title old conclusions in archive — mechanical duplicate check, no judgment about "is it the same mistake".
 *
 * zk_new title dedup only checks live notes; after supersede the title is free. Reuse allowed,
 * but include supersede-reason: re-proposing the same wrong conclusion usually starts with reusing this title.
 * Input is pre-create full snapshot from createNote: pure memory, no extra zk run.
 */
function archivedHits(cfg, notes, title) {
    const key = normalizeTitle(title);
    if (!key)
        return [];
    return notes
        .filter((n) => inArchive(cfg, n.path))
        .filter((n) => normalizeTitle(n.title) === key)
        .map((n) => ({
        path: n.path,
        title: n.title,
        reason: String(n.metadata['supersede-reason'] ?? '').trim(),
    }));
}
/**
 * Body range of `## Name` section (line numbers, half-open): after heading to next level-1/2 heading.
 * Returns null when section absent — caller falls back to appending at file end.
 */
function sectionRange(content, name) {
    const lines = content.split('\n');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const heading = new RegExp(`^##\\s+${escaped}\\s*$`, 'i');
    const start = lines.findIndex((line) => heading.test(line));
    if (start < 0)
        return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^#{1,2}\s+\S/.test(lines[i])) {
            end = i;
            break;
        }
    }
    return { start: start + 1, end };
}
/** Inline ATX heading: `## Name` (trailing hashes decorative, not part of title) */
function atxHeading(line) {
    const m = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
    if (!m)
        return null;
    const title = m[2].replace(/[ \t]+#+$/, '').trim();
    return title ? { level: m[1].length, title } : null;
}
/** Both `## Summary` and legacy localized summary headings count: shared by fillSummary and summarizeContent */
function isSummaryTitle(title) {
    return /^(summary|\u6458\u8981)$/i.test(title.trim());
}
/**
 * 15.6: extract a one-sentence summary from body, read-only.
 * frontmatter `summary` scalar first; otherwise read `## Summary` section up to next same-or-higher heading,
 * collapse whitespace, truncate to 240 chars. Missing / unreadable section returns empty string (old notes have no fake summary).
 */
export function summarizeContent(content) {
    const fromMeta = String(parseFrontmatter(content).fields.summary ?? '').replace(/\s+/g, ' ').trim();
    if (fromMeta)
        return fromMeta.slice(0, 240);
    const lines = String(content ?? '').split('\n');
    const fenced = fenceMask(lines);
    const heads = lines.map((line, i) => (fenced[i] ? null : atxHeading(line)));
    const target = heads.findIndex((h) => h !== null && isSummaryTitle(h.title));
    if (target < 0)
        return '';
    const head = heads[target];
    let end = lines.length;
    for (let i = target + 1; i < lines.length; i += 1) {
        const next = heads[i];
        if (next && next.level <= head.level) {
            end = i;
            break;
        }
    }
    return lines.slice(target + 1, end).join('\n').replace(/\s+/g, ' ').trim().slice(0, 240);
}
/**
 * 15.6: fill `summary` for **visible** hits only. Per-note `readFileSync` is local file IO, not a child process,
 * does not change LEAN template or index, not used by full scans — hooked only at search result exit (O(limit)).
 * Non-empty summary skipped, avoiding repeated disk reads in read-only view.
 */
export function attachSummaries(cfg, notes) {
    return notes.map((n) => {
        if (n.summary)
            return n;
        const abs = n.absPath || (n.path ? path.resolve(cfg.notebook, n.path) : '');
        if (!abs)
            return n;
        try {
            return { ...n, summary: summarizeContent(fs.readFileSync(abs, 'utf8')) };
        }
        catch {
            return n;
        }
    });
}
/**
 * Fill a one-sentence summary into `## Summary`.
 *
 * This section starts empty in templates and had no write path — `{{content}}` sits below `## Content`,
 * summary was manual. This adds the target in three cases:
 *   · Empty `## Summary` (template) → fill it;
 *   · Section absent (flat note has only `# Title`) → add section under level-1 heading;
 *   · Already has content (body wrote Summary) → touch nothing, return applied=false for caller warning.
 *
 * Fill only, never delete: duplicate `## Content` / `## Summary` go to `mergeTemplateSlots` (`createNote` cleanup),
 * not this function.
 */
export function fillSummary(content, summary) {
    // Summary is one paragraph: newlines create a second paragraph in section; collapse to one line
    const body = String(summary ?? '').replace(/\s+/g, ' ').trim();
    if (!body)
        return { text: content, applied: false };
    const lines = String(content ?? '').split('\n');
    const fenced = fenceMask(lines);
    const heads = lines.map((line, i) => (fenced[i] ? null : atxHeading(line)));
    const target = heads.findIndex((h) => h !== null && isSummaryTitle(h.title));
    if (target >= 0) {
        const head = heads[target];
        let end = lines.length;
        for (let i = target + 1; i < lines.length; i += 1) {
            const next = heads[i];
            if (next && next.level <= head.level) {
                end = i;
                break;
            }
        }
        if (lines.slice(target + 1, end).some((line) => line.trim() !== ''))
            return { text: content, applied: false };
        // Body wrote its own Summary (template section is just empty shell): it already has an owner; do not overwrite or add another
        const writtenByContent = heads.some((h, k) => k >= end && h !== null && h.level === head.level && isSummaryTitle(h.title));
        if (writtenByContent)
            return { text: content, applied: false };
        const out = [...lines.slice(0, target + 1), '', body, '', ...lines.slice(end)];
        return { text: endDoc(out), applied: true };
    }
    // flat / custom template: add section under level-1 heading; no level-1 heading means do not guess position
    const h1 = heads.findIndex((h) => h !== null && h.level === 1);
    if (h1 < 0)
        return { text: content, applied: false };
    const rest = lines.slice(h1 + 1);
    while (rest.length && rest[0].trim() === '')
        rest.shift();
    return { text: endDoc([...lines.slice(0, h1 + 1), '', '## Summary', '', body, '', ...rest]), applied: true };
}
/** Leave one trailing newline (joining may leave extra blank lines; trailing whitespace is meaningless) */
function endDoc(lines) {
    return lines.join('\n').replace(/\n+$/, '\n');
}
/**
 * Append to a note (blank lines added; optional level-2 heading first).
 *
 * When `section` is given and present, append at that section's end with heading demoted to level 3 — journal template's
 * `## Events` is body position; a sibling `## HH:MM` would become a sibling section and land after
 * `## Loose ends`. When absent (flat journal / custom journal), append at file end as before.
 */
export function appendToNote(cfg, p, text, opts = {}) {
    const abs = absPathOf(cfg, p);
    if (!fs.existsSync(abs))
        throw new ZkError(`Note not found: ${p}`);
    assertWritablePath(cfg, abs);
    // Meta files are the human working surface: appending turns them into a log and loses audit trail of who changed memory
    if (isMetaPath(relPathOf(cfg, abs))) {
        throw new ZkError(`${relPathOf(cfg, abs)} is a meta file and cannot be appended with zk_append`, `Edit ${META_NAMES.join(' / ')} directly (rewrite the whole file; git diff stays reviewable)`);
    }
    const body = String(text ?? '').trim();
    if (!body)
        throw new ZkError('Appended text cannot be empty');
    const current = fs.readFileSync(abs, 'utf8');
    // Heading is one line: newlines push following body out of section
    const title = opts.heading ? opts.heading.replace(/\s+/g, ' ').trim() : '';
    const range = opts.section ? sectionRange(current, opts.section) : null;
    if (range) {
        const lines = current.split('\n');
        const parts = [
            lines.slice(0, range.start).join('\n'),
            lines.slice(range.start, range.end).join('\n'),
            `${title ? `### ${title}\n\n` : ''}${body}`,
            lines.slice(range.end).join('\n'),
        ].map((part) => part.trim()).filter(Boolean);
        fs.writeFileSync(abs, `${parts.join('\n\n')}\n`, 'utf8');
    }
    else {
        const sep = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n';
        const heading = title ? `## ${title}\n\n` : '';
        fs.appendFileSync(abs, `${sep}${heading}${body}\n`, 'utf8');
    }
    const bytes = fs.statSync(abs).size;
    markIndexDirty(cfg);
    return { path: relPathOf(cfg, abs), appendedChars: body.length, bytes };
}
/**
 * Ensure "today's journal" exists and return its path.
 * created detected by directory snapshot (zk date template prevents predicting filename, but before/after compare works).
 */
export async function ensureDailyNote(cfg, opts = {}, signal) {
    const dirAbs = path.resolve(cfg.notebook, cfg.dailyDir);
    fs.mkdirSync(dirAbs, { recursive: true });
    const before = new Set(fs.readdirSync(dirAbs));
    const args = ['new', dirAbs, '-p'];
    if (cfg.dailyGroup)
        args.push('-g', cfg.dailyGroup);
    if (opts.date)
        args.push('--date', opts.date);
    const stdout = await zk(cfg, args, { signal });
    const last = stdout.trim().split('\n').filter(Boolean).pop() ?? '';
    if (!last)
        throw new ZkError('zk new did not return a journal path');
    const abs = path.isAbsolute(last) ? last : path.resolve(cfg.notebook, last);
    const created = !before.has(path.basename(abs));
    return { path: relPathOf(cfg, abs), absPath: abs, created };
}
/**
 * Append an entry to a journal (layered template writes `### HH:MM` inside `## Events`;
 * flat template still appends `## HH:MM` at file end)
 */
export function appendDaily(cfg, p, entry, now = new Date()) {
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    return appendToNote(cfg, p, entry, { heading: `${hh}:${mm}`, section: 'Events' });
}
const NOTE_EXT = /\.(md|markdown|org|txt)$/i;
/** Notebook-relative path without extension — the part written in zk wiki links */
export function linkStemOf(cfg, abs) {
    return relPathOf(cfg, abs).replace(NOTE_EXT, '');
}
/** Add a wiki link from from to to (skip if duplicate) */
export async function linkNotes(cfg, fromPath, target, signal) {
    const fromAbs = absPathOf(cfg, fromPath);
    if (!fs.existsSync(fromAbs))
        throw new ZkError(`Note not found: ${fromPath}`, undefined, 'not-found');
    assertWritablePath(cfg, fromAbs);
    assertNotMeta(cfg, fromAbs, 'used as link source');
    // Strict resolution: target must exist, never accept "search top1 looks similar" (see resolveNoteRef).
    // Archive not filtered (explicit paths always linkable); meta / raw resolved then accurate error via assertNotMeta,
    // never just "not found".
    const targetDoc = await resolveNoteRef(cfg, target, { includeArchived: true, allowExcluded: true }, signal);
    if (!targetDoc) {
        // Writing a `[[...]]` to thin air becomes a broken link; error now with closest notes instead
        // Hint searches target itself: path form takes basename (wrong path may still match a same-named note)
        const bare = walkSeedTarget(target);
        const hintQuery = bare.includes('/') ? bare.slice(bare.lastIndexOf('/') + 1).replace(NOTE_EXT, '') : bare;
        let hints = [];
        try {
            hints = hintQuery
                ? (await searchNotes(cfg, { query: hintQuery, limit: 3 }, signal)).map((n) => `${n.title} (${n.path})`)
                : [];
        }
        catch { /* index unavailable: report error only */ }
        throw new ZkError(`Note to link not found: ${target}`, hints.length ? `Did you mean: ${hints.join(', ')}` : 'Search the title with zk_search, or create it with zk_new', 'not-found');
    }
    const targetAbs = absPathOf(cfg, targetDoc.absPath || targetDoc.path);
    assertNotMeta(cfg, targetAbs, 'used as link target');
    if (targetAbs === fromAbs)
        throw new ZkError('Cannot link a note to itself', 'Choose another target note', 'self-link');
    const stem = linkStemOf(cfg, targetAbs);
    const link = `[[${stem}]]`;
    const source = fs.readFileSync(fromAbs, 'utf8');
    if (source.includes(link)) {
        return { from: relPathOf(cfg, fromAbs), to: relPathOf(cfg, targetAbs), link, added: false };
    }
    const sep = source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n';
    // Section heading uses `## Links`; reuse existing legacy localized Links heading in old notes, never append a second section
    const heading = /^##\s+(?:Links|\u94fe\u63a5)\s*$/m.test(source) ? '' : '## Links\n\n';
    fs.appendFileSync(fromAbs, `${sep}${heading}- ${link}\n`, 'utf8');
    markIndexDirty(cfg);
    return { from: relPathOf(cfg, fromAbs), to: relPathOf(cfg, targetAbs), link, added: true };
}
export async function notebookStats(cfg, signal) {
    const exclude = excludedNames(cfg).flatMap((name) => ['-x', name]);
    const count = async (args) => {
        const out = await zk(cfg, ['list', '--quiet', '--no-pager', '--format', '{{path}}', ...exclude, ...args], { signal });
        return out.split('\n').filter((l) => l.trim()).length;
    };
    // One full scan (incl. archive) gets everything: note count / tags / archive count / superseded all from it.
    // Previously "extra list for count + recursive archive scan reading each file for status" —
    // large archives meant reading the whole archive just to count.
    //
    // Three queries must be sequential: with dirty index each zk process rescans itself (.zk/notebook.db);
    // concurrent processes see each other's half-written results, making archive and active disagree in one stat.
    const brokenLinks = await count(['--broken-links']);
    const orphans = await count(['--orphan']);
    const scan = await scanNotes(cfg, { includeArchived: true }, signal);
    const all = scan.notes;
    const live = all.filter((n) => !inArchive(cfg, n.path));
    // Tag count from visible notes only: zk tag list has no -x and would include raw/archive/meta tags.
    return {
        notes: live.length,
        tags: new Set(live.flatMap((n) => n.tags)).size,
        brokenLinks,
        orphans,
        archived: all.length - live.length,
        // Includes archived and manually marked but unmoved (normal flow moves; covers mistakes)
        superseded: all.filter((n) => n.status === 'superseded').length,
        ...distributionOf(live),
        completeness: scan.completeness,
        scanLimit: scan.limit,
    };
}
/**
 * Directory / tag distribution: static INDEX.md goes stale; live distribution needs no second truth.
 * Data comes from loaded live notes, no extra zk process.
 */
function distributionOf(live) {
    const dirs = new Map();
    const tags = new Map();
    for (const note of live) {
        const top = note.path.includes('/') ? note.path.slice(0, note.path.indexOf('/')) : '.';
        dirs.set(top, (dirs.get(top) ?? 0) + 1);
        for (const tag of note.tags)
            tags.set(tag, (tags.get(tag) ?? 0) + 1);
    }
    const byDir = [...dirs]
        .map(([dir, count]) => ({ dir, count }))
        .sort((a, b) => b.count - a.count || a.dir.localeCompare(b.dir));
    const byTag = [...tags]
        .map(([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        .slice(0, 10);
    return { byDir, byTag };
}
/**
 * Explicit rebuild (settings "Rebuild index" / `zk-kit index`): uses build budget (30 min), no 120 s kill.
 * If in-process background build exists, wait for it; cross-process acquire `dsh-index.lock` first, never start a second zk process
 * (concurrent ones only collide on SQLite write lock). `lockWaitMs` only for explicit rebuild: write path (refreshIndexQuietly)
 * should not block itself on someone else's build.
 * If lock cannot be created (permissions / disk), fall back to direct build: explicit rebuild must not fail on lock acquisition.
 */
export async function indexNotebook(cfg, signal, opts = {}) {
    const running = builds.get(cfg.notebook);
    if (running) {
        await running.promise;
        return;
    }
    const loc = await requireZk(cfg);
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const acquired = tryAcquireIndexLock(cfg);
        if (acquired.kind === 'failed') {
            await startIndexBuild(cfg, loc, signal).promise;
            return;
        }
        if (acquired.kind === 'acquired') {
            await startIndexBuild(cfg, loc, signal, acquired.lock).promise;
            return;
        }
        // Another process building: wait for release, never start a second zk index
        const released = await waitForIndexLockRelease(cfg, signal, opts.lockWaitMs ?? indexPolicy.lockWaitMs);
        if (released)
            return;
    }
    throw new ZkError('Another process is building the index; not starting a second zk index', `Waited ${Math.round((opts.lockWaitMs ?? indexPolicy.lockWaitMs) / 1000)} s; retry later or wait for it (index state visible in settings)`, 'index-building');
}
/**
 * Refresh incremental index after we changed files (rename / archive move).
 *
 * Without it the index stays dirty: each zk process rescans itself on dirty index and concurrent runs fight
 * (zk_stats sees inconsistent archive counts across its three queries). Index is just cache;
 * refresh failure must not turn "rename already on disk" into an error, so exceptions are swallowed here.
 */
async function refreshIndexQuietly(cfg, signal) {
    // Mark dirty before refreshing: if refresh fails (zk missing / lock contention), mark stays for next reader to retry instead of stale index forever
    markIndexDirty(cfg);
    try {
        await indexNotebook(cfg, signal);
    }
    catch { /* next reader rescans; worst case that read sees old path */ }
}
/**
 * All source notes (relative paths) linking to a note — per-note reverse query (`--link-to`), no full graph.
 *
 * For one note's inbound links, full graph takes 26–31 s (10k) vs 0.4 s reverse query; rename / supersede
 * are write paths, even less reason to pay full-library cost for one rename.
 * Limit `MAX_SCAN`: notes with >10k inbound links do not exist; hitting it means broken index.
 */
async function inboundSources(cfg, rel, signal, opts = {}) {
    const found = await backlinksOf(cfg, rel, { includeArchived: opts.includeArchived, limit: MAX_SCAN }, signal);
    return found.notes.map((n) => n.path);
}
/**
 * Retire a note: mark status → rewrite inbound links → move into archive/ (keeping relative path).
 *
 * Why rewrite links: wiki links are path-based; moving the file breaks every inbound link.
 * Order: rewrite inbound links (to future archive path) → update own frontmatter → rename;
 * replayable on normal path: second call sees status superseded and returns directly.
 * Exception: if frontmatter written but rename fails, retry returns directly; move the file into archive/ manually.
 * No manual index rebuild (zk catches up next run), but callers must not rely on old targetId in same turn.
 */
export async function supersedeNote(cfg, opts, signal) {
    const dryRun = opts.dryRun !== false;
    const reason = normalizeReason(opts.reason);
    const abs = absPathOf(cfg, opts.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile())
        throw new ZkError(`Note not found: ${opts.path}`);
    assertWritablePath(cfg, abs);
    const rel = relPathOf(cfg, abs);
    assertNotMeta(cfg, abs, 'retired');
    const content = fs.readFileSync(abs, 'utf8');
    const fields = parseFrontmatter(content).fields;
    const inArchive = rel === cfg.archiveDir || rel.startsWith(`${cfg.archiveDir}/`);
    if (fields.status === 'superseded') {
        return {
            dryRun,
            performed: false,
            alreadySuperseded: true,
            path: rel,
            archivePath: inArchive ? rel : `${cfg.archiveDir}/${rel}`,
            supersededBy: fields['superseded-by'] ?? null,
            reason: fields['supersede-reason'] ?? null,
            rewrittenLinks: [],
            missingLinks: [],
        };
    }
    if (inArchive) {
        throw new ZkError(`This note is already in archive but status is not superseded: ${rel}`, 'Archive holds retired notes only; check its status first instead of moving it around');
    }
    // ── Replacement: must exist and be live ──────────────────────────
    let byStem = null;
    const by = opts.by?.trim();
    if (by) {
        // Resolve archive too: distinguish "not found" from "replacement itself archived"
        const target = await resolveNoteRef(cfg, by, { includeArchived: true, allowExcluded: true }, signal);
        if (!target)
            throw new ZkError(`Replacement note not found: ${by}`, 'Create it first, then point by to it');
        const targetAbs = absPathOf(cfg, target.absPath || target.path);
        assertNotMeta(cfg, targetAbs, 'used as replacement');
        if (targetAbs === abs)
            throw new ZkError('Replacement cannot be the note itself');
        if (target.path === cfg.archiveDir || target.path.startsWith(`${cfg.archiveDir}/`)) {
            throw new ZkError(`Replacement is itself archived: ${target.path}`, 'Use a live note as successor');
        }
        const targetStatus = parseFrontmatter(fs.readFileSync(targetAbs, 'utf8')).fields.status;
        if (targetStatus === 'superseded') {
            throw new ZkError(`Replacement is itself superseded: ${target.path}`, 'Fix that chain first; never point retirement at retirement');
        }
        byStem = linkStemOf(cfg, targetAbs);
    }
    const archivePath = `${cfg.archiveDir}/${rel}`;
    const archiveAbs = path.join(cfg.notebook, archivePath);
    if (fs.existsSync(archiveAbs)) {
        throw new ZkError(`Archive path already occupied: ${archivePath}`, 'Handle that file first or rename would overwrite it');
    }
    // ── Inbound links: only rewrite exact `[[old path]]` matches ──────
    const oldStem = linkStemOf(cfg, abs);
    const newStem = archivePath.replace(NOTE_EXT, '');
    const rewrittenLinks = [];
    const missingLinks = [];
    for (const source of await inboundSources(cfg, rel, signal)) {
        const sourceAbs = path.join(cfg.notebook, source);
        let text;
        try {
            text = fs.readFileSync(sourceAbs, 'utf8');
        }
        catch {
            continue;
        }
        const replaced = text.split(`[[${oldStem}]]`).length - 1;
        if (replaced === 0) {
            missingLinks.push(source);
            continue;
        }
        rewrittenLinks.push({ path: source, replaced });
        if (!dryRun)
            fs.writeFileSync(sourceAbs, text.split(`[[${oldStem}]]`).join(`[[${newStem}]]`), 'utf8');
    }
    if (!dryRun) {
        const patch = {
            status: 'superseded',
            'superseded-by': byStem ? `[[${byStem}]]` : undefined,
        };
        // JSON.stringify = valid YAML double-quoted scalar: colons in reason never corrupt frontmatter
        if (reason)
            patch['supersede-reason'] = JSON.stringify(reason);
        fs.writeFileSync(abs, setFrontmatter(content, patch), 'utf8');
        fs.mkdirSync(path.dirname(archiveAbs), { recursive: true });
        fs.renameSync(abs, archiveAbs);
        // Moving makes index dirty: immediate zk_stats counts this as neither archived nor active (see refreshIndexQuietly)
        await refreshIndexQuietly(cfg, signal);
    }
    return {
        dryRun,
        performed: !dryRun,
        alreadySuperseded: false,
        path: rel,
        archivePath,
        supersededBy: byStem ? `[[${byStem}]]` : null,
        reason,
        rewrittenLinks,
        missingLinks,
    };
}
/** Wiki link: [[target|alias]] / [[target#section]] (no newlines or nested brackets) */
const WIKI_LINK = /\[\[([^[\]\n]+)\]\]/g;
/** Markdown inline link / image: [text](target "title"), target may be angle-bracketed */
const MD_LINK = /(!?\[[^\]\n]*\]\()(<[^>\n]+>|[^)\s]+)([^)\n]*\))/g;
/** Candidate path exists as file in notebook → absolute path (wiki links often omit extension) */
function existingFile(cfg, base) {
    const nb = path.resolve(cfg.notebook);
    for (const abs of [base, base + '.md', base + '.markdown']) {
        if (abs !== nb && !abs.startsWith(nb + path.sep))
            continue;
        try {
            if (fs.existsSync(abs) && fs.statSync(abs).isFile())
                return abs;
        }
        catch { /* unreadable treated as no match */ }
    }
    return null;
}
/**
 * Resolve a wiki link target. zk paths are **notebook-root relative** (not relative to link's directory; ../ makes no edge),
 * plus filename-only allowed (global filename match). URLs / pure anchors / nonexistent targets return null.
 */
function resolveWikiTarget(cfg, target, stems) {
    const raw = target.trim();
    if (!raw || raw.startsWith('#') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw))
        return null;
    const rel = raw.replace(/^\/+/, '');
    if (!rel)
        return null;
    const byRoot = existingFile(cfg, path.resolve(cfg.notebook, rel));
    if (byRoot)
        return { abs: byRoot, style: 'root' };
    if (rel.includes('/'))
        return null;
    const hits = stems.get(rel.replace(NOTE_EXT, '')) ?? [];
    // Duplicate filenames may make zk pick wrong too — never guess; leave to humans
    return hits.length === 1 ? { abs: hits[0], style: 'stem' } : null;
}
/** Markdown links resolve relative to current file only (root-relative makes no edge in zk) */
function resolveMarkdownTarget(cfg, sourceDir, target) {
    const raw = target.trim();
    if (!raw || raw.startsWith('#') || raw.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw))
        return null;
    return existingFile(cfg, path.resolve(sourceDir, raw));
}
/** Write notebook-root-relative path (wiki links; no leading /, zk rejects it) */
function rootLinkPath(cfg, targetAbs, keepExt) {
    const rel = relPathOf(cfg, targetAbs);
    return keepExt ? rel : rel.replace(NOTE_EXT, '');
}
/** Write path relative from outDir to targetAbs (Markdown links; escaping left to caller) */
function relativeLinkPath(outDir, targetAbs, keepExt) {
    let rel = path.relative(outDir, targetAbs).split(path.sep).join('/');
    if (!rel)
        rel = path.basename(targetAbs);
    return keepExt ? rel : rel.replace(NOTE_EXT, '');
}
/** Rewrite links in a Markdown chunk per plan; return new text and changed count. Fenced example links untouched */
function relinkText(cfg, text, plan) {
    let changed = 0;
    const lines = String(text).split('\n');
    const masked = fenceMask(lines);
    const wikiOf = (line) => line.replace(WIKI_LINK, (whole, inner) => {
        const bar = inner.indexOf('|');
        const head = bar >= 0 ? inner.slice(0, bar) : inner;
        const tail = bar >= 0 ? inner.slice(bar) : '';
        const hash = head.indexOf('#');
        const target = (hash >= 0 ? head.slice(0, hash) : head).trim();
        const anchor = hash >= 0 ? head.slice(hash) : '';
        if (!target)
            return whole;
        const resolved = resolveWikiTarget(cfg, target, plan.stems);
        if (!resolved)
            return whole;
        const next = plan.remap.get(resolved.abs);
        // Directory change does not affect wiki links (resolved by root / filename); only self-links need rewrite
        if (!next)
            return whole;
        const out = rootLinkPath(cfg, next, NOTE_EXT.test(target));
        const rebuilt = '[[' + out + anchor + tail + ']]';
        if (rebuilt === whole)
            return whole;
        changed++;
        return rebuilt;
    });
    const mdOf = (line) => line.replace(MD_LINK, (whole, prefix, dest, tail) => {
        const angled = dest.startsWith('<') && dest.endsWith('>');
        const raw = angled ? dest.slice(1, -1) : dest;
        if (!raw || raw.startsWith('#'))
            return whole;
        const hash = raw.indexOf('#');
        const pathPart = hash >= 0 ? raw.slice(0, hash) : raw;
        const frag = hash >= 0 ? raw.slice(hash) : '';
        if (!pathPart)
            return whole;
        const resolved = resolveMarkdownTarget(cfg, plan.sourceDir, pathPart);
        if (!resolved)
            return whole;
        const next = plan.remap.get(resolved) ?? (plan.rebaseMarkdown ? resolved : undefined);
        if (!next)
            return whole;
        const rel = relativeLinkPath(plan.outDir, next, NOTE_EXT.test(pathPart));
        // Spaces / parens must be escaped in Markdown targets (use %xx uniformly, no editor guessing)
        const escaped = /[\s()%]/.test(rel) ? encodeURI(rel).replace(/\(/g, '%28').replace(/\)/g, '%29') : rel;
        const rebuilt = prefix + (angled ? '<' + escaped + '>' : escaped) + frag + tail;
        if (rebuilt === whole)
            return whole;
        changed++;
        return rebuilt;
    });
    return { text: lines.map((line, i) => (masked[i] ? line : mdOf(wikiOf(line)))).join('\n'), changed };
}
/** Normalize new path: filename or directory (trailing /), extension preserved; absPathOf catches escapes */
function renameTargetRel(cfg, oldAbs, to) {
    const raw = String(to ?? '').trim();
    if (!raw)
        throw new ZkError('New path cannot be empty', 'Give a relative path, e.g. notes/new-title.md');
    const oldExt = path.extname(oldAbs);
    const oldBase = path.basename(oldAbs);
    let rel;
    if (path.isAbsolute(raw)) {
        rel = relPathOf(cfg, absPathOf(cfg, raw));
    }
    else {
        rel = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');
    }
    // Directory form: trailing /, or existing directory → keep original filename
    const asDir = rel.endsWith('/');
    let target = asDir ? `${rel.replace(/\/+$/, '')}/${oldBase}` : rel;
    if (!asDir) {
        const probe = path.resolve(cfg.notebook, target);
        try {
            if (fs.existsSync(probe) && fs.statSync(probe).isDirectory())
                target = `${target}/${oldBase}`;
        }
        catch { /* probe failed: treat as file, existsSync catches later */ }
    }
    target = target.replace(/\/{2,}/g, '/').replace(/^\/+/, '');
    const ext = path.extname(target);
    if (!ext)
        target += oldExt;
    else if (ext.toLowerCase() !== oldExt.toLowerCase()) {
        throw new ZkError(`Rename cannot change format: ${ext} ≠ ${oldExt}`, 'Change filename or directory only; to change format create a note and zk_supersede');
    }
    return target;
}
/**
 * Rename / move a note and rewrite links pointing to it.
 *
 * Order: compute all rewrites in memory (resolution uses current disk, old file still exists) → rename → write back.
 * Rewriting inbound first then moving leaves "target does not exist yet" intermediate on disk; reverse leaves "links briefly broken" —
 * both leave partial state on mid-process crash, differing only in how retry reconnects. Rename first is chosen here:
 * once file is moved, remaining is text rewriting and repeated calls never move again.
 * Replayable: second call finds old path missing and reports "note not found".
 */
export async function renameNote(cfg, opts, signal) {
    const dryRun = opts.dryRun !== false;
    const oldAbs = absPathOf(cfg, opts.path);
    if (!fs.existsSync(oldAbs) || !fs.statSync(oldAbs).isFile())
        throw new ZkError(`Note not found: ${opts.path}`);
    const oldRel = relPathOf(cfg, oldAbs);
    if (isMetaPath(oldRel)) {
        throw new ZkError(`${oldRel} is a meta file and cannot be renamed`, `${META_NAMES.join(' / ')} names are conventions (injection and exclusion rely on them); edit content directly`);
    }
    assertWritablePath(cfg, oldAbs);
    if (oldRel === cfg.archiveDir || oldRel.startsWith(`${cfg.archiveDir}/`)) {
        throw new ZkError(`Archived notes cannot be renamed: ${oldRel}`, `Paths under ${cfg.archiveDir}/ are rewrite targets of supersede; moving them breaks historical links again`);
    }
    const oldBase = path.basename(oldAbs, path.extname(oldAbs));
    if (path.dirname(oldRel) === cfg.dailyDir && /^\d{4}-\d{2}-\d{2}$/.test(oldBase)) {
        throw new ZkError(`Journals are date-named and cannot be renamed: ${oldRel}`, 'After rename zk_daily creates another note for the same day; use zk_append to organize, zk_supersede to retire');
    }
    const newRel = renameTargetRel(cfg, oldAbs, opts.to);
    const newAbs = absPathOf(cfg, newRel);
    if (newAbs === oldAbs)
        throw new ZkError('New path equals old path', 'Give a different filename or directory');
    if (isMetaPath(newRel)) {
        throw new ZkError(`Cannot rename a note into a meta file: ${newRel}`, `${META_NAMES.join(' / ')} are root convention files; edit them directly`);
    }
    assertWritablePath(cfg, newAbs);
    if (newRel === cfg.archiveDir || newRel.startsWith(`${cfg.archiveDir}/`)) {
        throw new ZkError(`Cannot rename a note into archive: ${newRel}`, 'Only zk_supersede writes archive; use it to retire the note');
    }
    if (fs.existsSync(newAbs)) {
        throw new ZkError(`Target path already occupied: ${newRel}`, 'Rename never overwrites files; handle that file first or choose another name');
    }
    // ── Inbound: zk graph (live notes) + root meta files (not in graph) ──
    const stems = new Map();
    try {
        for (const note of await allNotes(cfg, { includeArchived: true }, signal)) {
            const key = path.basename(note.path).replace(NOTE_EXT, '');
            const list = stems.get(key) ?? [];
            list.push(note.absPath || path.join(cfg.notebook, note.path));
            stems.set(key, list);
        }
    }
    catch { /* without index fall back to root paths only: rewrite fewer, never extra */ }
    // Archived notes also link to live notes: omitting them silently breaks historical inbound links (lint cannot see archive)
    const graphSources = new Set(await inboundSources(cfg, oldRel, signal, { includeArchived: true }));
    const sources = new Set(graphSources);
    for (const name of META_NAMES) {
        try {
            if (fs.existsSync(path.join(cfg.notebook, name)))
                sources.add(name);
        }
        catch { /* one unreadable file does not affect others */ }
    }
    const rewrittenLinks = [];
    const missingLinks = [];
    const pending = [];
    const remap = new Map([[oldAbs, newAbs]]);
    for (const source of sources) {
        const sourceAbs = path.join(cfg.notebook, source);
        let text;
        try {
            text = fs.readFileSync(sourceAbs, 'utf8');
        }
        catch {
            if (graphSources.has(source))
                missingLinks.push(source);
            continue;
        }
        const out = relinkText(cfg, text, {
            sourceDir: path.dirname(sourceAbs),
            outDir: path.dirname(sourceAbs),
            remap,
            rebaseMarkdown: false,
            stems,
        });
        if (out.changed === 0) {
            // Graph says it links here but body has no recognizable syntax: maybe in code block / odd syntax; needs human review
            if (graphSources.has(source))
                missingLinks.push(source);
            continue;
        }
        rewrittenLinks.push({ path: source, replaced: out.changed });
        if (!dryRun)
            pending.push({ abs: sourceAbs, text: out.text });
    }
    // ── Its own relative links: after moving, same text points elsewhere ──
    const selfRaw = fs.readFileSync(oldAbs, 'utf8');
    const self = relinkText(cfg, selfRaw, {
        sourceDir: path.dirname(oldAbs),
        outDir: path.dirname(newAbs),
        remap,
        rebaseMarkdown: true,
        stems,
    });
    if (!dryRun) {
        fs.mkdirSync(path.dirname(newAbs), { recursive: true });
        fs.renameSync(oldAbs, newAbs);
        if (self.changed > 0)
            fs.writeFileSync(newAbs, self.text, 'utf8');
        for (const item of pending)
            fs.writeFileSync(item.abs, item.text, 'utf8');
        // All paths changed: without refreshing index, next search answers with old paths / old inbound links
        await refreshIndexQuietly(cfg, signal);
    }
    return {
        dryRun,
        performed: !dryRun,
        path: oldRel,
        newPath: newRel,
        rewrittenLinks,
        missingLinks,
        selfRewritten: self.changed,
    };
}
/** Whether body already has this #tag (no adjacent tag chars: #topicx does not count as #topic) */
function hasHashtag(body, tag) {
    if (!tag)
        return false;
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}_-])#${escaped}(?![\\p{L}\\p{N}_-])`, 'u').test(body);
}
/**
 * Body tags: return updated body and **the line actually appended**.
 *
 * Why return that line: after creation, if template has frontmatter `tags` field, tags move there,
 * and the appended body line must be removed exactly (only our line; existing user tag lines untouched).
 */
export function withTagsDetailed(content, tags) {
    const body = String(content ?? '').replace(/\s+$/, '');
    if (!tags.length)
        return { content: body, appended: null };
    // Skip tags already in body: previously body #tag plus input tags produced an identical duplicate line
    const missing = tags.filter((tag) => !hasHashtag(body, tag));
    if (!missing.length)
        return { content: body, appended: null };
    const line = missing.map((t) => `#${t}`).join(' ');
    return { content: body ? `${body}\n\n${line}` : line, appended: line };
}
export function withTags(content, tags) {
    return withTagsDetailed(content, tags).content;
}
/**
 * Warning for untagged CJK notes: write path is the only cheap fix point.
 *
 * Why "untagged" not "unsearchable": CJK queries already merge substring matching, so body is still findable;
 * real cost is the next gate — `zk_dream`'s mechanical gate rejects untagged notes from promotion candidates,
 * and `zk_stats` byTag distribution omits them. Tags remain the only deterministically filterable dimension.
 *
 * Hint only, never blocks — index pages / temporary comparisons need no tags; `defaultTags` non-empty never reaches here.
 * Criterion uses final tags (input + defaults empty) and no body hashtag, avoiding false positives.
 */
export function taglessCjkWarning(title, content, tags) {
    if (tags.length > 0)
        return null;
    if (HASHTAG.test(String(content ?? '')))
        return null;
    if (!CJK_TEXT.test(String(title ?? '')) && !CJK_TEXT.test(String(content ?? '')))
        return null;
    return 'CJK note has no tags: the zk_dream "untagged" gate rejects it from promotion candidates and byTag distribution omits it; add tags or set default tags';
}
