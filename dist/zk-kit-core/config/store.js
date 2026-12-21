/**
 * Config: defaults + whitelist + normalization (shared by host, settings page, and CLI).
 *
 * There is only one config file: ~/.dsh/zdiary/zdiary.config.json.
 * The settings page merges through a keys whitelist — adding a field only changes here, nowhere else.
 *
 * Multiple notebooks: `notebooks` maps "name → {path, structure}", `active` names the current one.
 * Path and structure are **properties of each notebook** and are persisted with the entry; only two derived
 * values exist and neither is persisted or writable:
 *   · `notebook` = resolved absolute path of notebooks[active].path;
 *   · `structure` = notebooks[active].structure (the current notebook's structure mode).
 * On disk the only truth is notebooks + active — no second key can override it.
 * Legacy configs with only `notebook` (or global structure) are migrated once into `notebooks.default`;
 * afterward there is no bidirectional merge — when notebooks exists, stranded top-level `notebook` is ignored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CFG_FILE, CFG_LOCK, defaultNotebook, expandHome, processWorkspace, resolveInWorkspace } from './paths.js';
import { fileStamp } from '../lib/file-stamp.js';
import { withFileLockSync } from '../lib/lock.js';
import { readJson, writeJson } from '../lib/json-file.js';
/** Default notebook name (migrated legacy configs also use this) */
export const DEFAULT_NOTEBOOK_NAME = 'default';
/** Notebook name: filename-friendly characters only, 1-32 of them */
const NOTEBOOK_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** Max 50: more is a mistake, and config should not grow without bound */
const MAX_NOTEBOOKS = 50;
/** Derived keys on disk and in patches: notebook is pure derived, structure has special semantics, notebooks replaces wholesale — none use generic merge */
const DERIVED_KEYS = new Set(['notebook', 'structure', 'notebooks']);
/** Whether a name is valid (ask before add / use so invalid keys never enter JSON) */
export function isNotebookName(name) {
    return NOTEBOOK_NAME_RE.test(String(name ?? '').trim());
}
export const DEFAULTS = {
    // Two derived values: computed by normalizeConfig; these are placeholders only (not persisted, not used alone)
    notebook: '',
    notebooks: { [DEFAULT_NOTEBOOK_NAME]: { path: '', structure: 'flat' } },
    active: DEFAULT_NOTEBOOK_NAME,
    structure: 'flat',
    notesDir: 'notes',
    dailyDir: 'journal',
    dailyGroup: 'daily',
    defaultTags: [],
    maxReadChars: 20_000,
    aliasTools: false,
    skillFirst: false,
    recallSignal: false,
    memoryBudgetWords: 500,
    personaBudgetWords: 240,
    graphBudgetNotes: 2_000,
    archiveDir: 'archive',
    zkVersion: '0.15.7',
    zkPath: '',
};
export const CONFIG_KEYS = Object.keys(DEFAULTS);
const clamp = (n, min, max, fallback) => Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
/** Subdirectories accept relative paths only (prevents `/` or `../` writing notes outside the notebook) */
function relativeDir(raw, fallback) {
    const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!s)
        return fallback;
    const parts = s.split('/').filter((p) => p && p !== '.' && p !== '..');
    return parts.length ? parts.join('/') : fallback;
}
function tags(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，\s]+/);
    const out = [];
    for (const item of list) {
        const t = String(item ?? '').trim().replace(/^#+/, '');
        if (!t || /[\s#]/.test(t))
            continue;
        if (!out.includes(t))
            out.push(t);
        if (out.length >= 20)
            break;
    }
    return out;
}
/** Structure value: only flat / layered accepted; anything else falls back (structure=xyz → flat, echoed in output) */
function structureOf(raw, fallback) {
    return raw === 'layered' ? 'layered' : raw === 'flat' ? 'flat' : fallback;
}
/** One notebook record: new form {path, structure}; legacy bare path string accepted (structure inherits fallback) */
function entryOf(value, fallback) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const v = value;
        return { path: String(v.path ?? '').trim(), structure: structureOf(v.structure, fallback) };
    }
    return { path: String(value ?? '').trim(), structure: fallback };
}
/**
 * Name → record; invalid names and values are dropped (no throw).
 * When an entry omits structure, reuse the same-named previous record, then fall back to base — wholesale replacement never silently changes others' structure.
 */
function notebookEntries(raw, prev, base) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return out;
    for (const [key, value] of Object.entries(raw)) {
        const name = String(key ?? '').trim();
        if (!NOTEBOOK_NAME_RE.test(name))
            continue;
        out[name] = entryOf(value, prev[name]?.structure ?? base);
        if (Object.keys(out).length >= MAX_NOTEBOOKS)
            break;
    }
    return out;
}
/** Notebook path: empty = workspace default; relative paths resolve against workspace (not process cwd) */
function notebookPath(raw, workspace) {
    const s = String(raw ?? '').trim();
    return s ? resolveInWorkspace(expandHome(s), workspace) : defaultNotebook(workspace);
}
/**
 * Any input → valid Config (never throws: garbage from settings just produces a safe value).
 *
 * workspace decides where empty / relative paths land: tool calls pass session cwd; otherwise process workspace.
 * Explicit absolute paths are unaffected — explicit config wins.
 */
export function normalizeConfig(raw, workspace = processWorkspace()) {
    const src = (raw && typeof raw === 'object' ? raw : {});
    // Global structure in legacy config: only used as fallback for entries missing structure; entry's own wins
    const base = structureOf(src.structure, 'flat');
    let notebooks = notebookEntries(src.notebooks, {}, base);
    // Legacy config with only notebook: read as notebooks.default path (one-time migration).
    // When notebooks exists, top-level notebook is historical residue — ignore it entirely (one truth on disk).
    if (Object.keys(notebooks).length === 0) {
        notebooks = { [DEFAULT_NOTEBOOK_NAME]: entryOf(String(src.notebook ?? ''), base) };
    }
    const activeRaw = String(src.active ?? '').trim();
    const active = activeRaw && NOTEBOOK_NAME_RE.test(activeRaw) && activeRaw in notebooks
        ? activeRaw
        : DEFAULT_NOTEBOOK_NAME in notebooks ? DEFAULT_NOTEBOOK_NAME : (Object.keys(notebooks)[0] ?? DEFAULT_NOTEBOOK_NAME);
    const entry = notebooks[active] ?? { path: '', structure: 'flat' };
    // Empty / null / non-numeric falls back to default; 0 is valid (= never build full graph), do not treat "unset" as 0
    // Cap at MAX_SCAN (10,000): note count cannot exceed that, so higher budgets mean "always build full graph"
    const graphBudgetRaw = src.graphBudgetNotes;
    const graphBudgetNotes = graphBudgetRaw === null || graphBudgetRaw === undefined || String(graphBudgetRaw).trim() === ''
        ? DEFAULTS.graphBudgetNotes
        : clamp(Number(graphBudgetRaw), 0, 10_000, DEFAULTS.graphBudgetNotes);
    return {
        notebook: notebookPath(entry.path, workspace),
        notebooks,
        active,
        structure: entry.structure,
        notesDir: relativeDir(src.notesDir, DEFAULTS.notesDir),
        dailyDir: relativeDir(src.dailyDir, DEFAULTS.dailyDir),
        dailyGroup: /^[A-Za-z0-9_-]{1,32}$/.test(String(src.dailyGroup ?? '')) ? String(src.dailyGroup) : DEFAULTS.dailyGroup,
        defaultTags: tags(src.defaultTags),
        maxReadChars: clamp(Number(src.maxReadChars), 1000, 200_000, DEFAULTS.maxReadChars),
        // Only true / "true" accepted (settings and CLI pass strings): 1 / "yes" / "false" all mean disabled,
        // so a typo never silently registers aliases as tools
        aliasTools: src.aliasTools === true || src.aliasTools === 'true',
        skillFirst: src.skillFirst === true || src.skillFirst === 'true',
        // Same rule: only true / "true"; typos silently mean disabled (sidecar never persists by default)
        recallSignal: src.recallSignal === true || src.recallSignal === 'true',
        memoryBudgetWords: clamp(Number(src.memoryBudgetWords), 50, 2000, DEFAULTS.memoryBudgetWords),
        personaBudgetWords: clamp(Number(src.personaBudgetWords), 50, 800, DEFAULTS.personaBudgetWords),
        graphBudgetNotes,
        archiveDir: relativeDir(src.archiveDir, DEFAULTS.archiveDir),
        zkVersion: /^\d+\.\d+\.\d+$/.test(String(src.zkVersion ?? '').trim().replace(/^v/i, ''))
            ? String(src.zkVersion).trim().replace(/^v/i, '')
            : DEFAULTS.zkVersion,
        // The zk executable is machine-wide and does not follow session workspace — relative paths resolve against process workspace
        zkPath: String(src.zkPath ?? '').trim()
            ? resolveInWorkspace(expandHome(String(src.zkPath).trim()), processWorkspace())
            : '',
    };
}
/** All configured notebooks in config order; path rules match cfg.notebook */
export function notebookInfos(cfg, workspace = processWorkspace()) {
    return Object.entries(cfg.notebooks).map(([name, entry]) => ({
        name,
        path: notebookPath(entry.path, workspace),
        structure: entry.structure,
        active: name === cfg.active,
    }));
}
/** For disk: strip derived notebook / structure (on disk the only truth is notebooks + active) */
function toDisk(cfg) {
    const out = { ...cfg };
    delete out.notebook;
    delete out.structure;
    return out;
}
/**
 * Config read cache: the host evaluates memory injection every step; without this it is readFileSync + JSON.parse per step.
 * Invalidated by file fingerprint (mtime/size/ino), not timeouts — manual edits, settings saves, and migration writes take effect immediately.
 * Includes workspace: the same config resolves to different notebook absolute paths in different workspaces.
 */
let configCache = null;
/**
 * Read config (fresh each time unless the file is unchanged: after settings save, the next tool call sees new values).
 * workspace is only used to resolve empty / relative notebook paths: tool calls pass session cwd, otherwise process workspace.
 */
export function config(workspace = processWorkspace()) {
    const stamp = fileStamp(CFG_FILE);
    if (configCache && configCache.stamp === stamp && configCache.workspace === workspace) {
        return configCache.value;
    }
    const raw = readJson(CFG_FILE, {});
    const next = normalizeConfig(raw, workspace);
    // One-time migration: legacy shape (no notebooks / top-level notebook or structure still present / entries are bare strings)
    // is written back in the new shape on read, so future default changes find explicit values in old vaults.
    const legacy = !('notebooks' in raw)
        || ('structure' in raw)
        || ('notebook' in raw)
        || Object.values((raw.notebooks ?? {})).some((v) => typeof v === 'string');
    let writable = true;
    if (Object.keys(raw).length > 0 && legacy) {
        try {
            writeJson(CFG_FILE, toDisk(next));
        }
        catch {
            writable = false; /* read-only environment: retry next time */
        }
    }
    // Do not cache if write-back failed: retry migration next time (self-heal after permission change)
    configCache = writable ? { stamp: fileStamp(CFG_FILE), workspace, value: next } : null;
    return next;
}
/**
 * Switch to a notebook (view only: no disk or config changes).
 * A name not in notebooks is treated as empty path (= workspace default); callers validate first.
 */
export function selectNotebook(cfg, name, workspace = processWorkspace()) {
    const notebooks = { ...cfg.notebooks };
    if (!(name in notebooks))
        notebooks[name] = { path: '', structure: cfg.structure };
    return normalizeConfig({ ...toDisk(cfg), notebooks, active: name }, workspace);
}
/**
 * Merge-write (whitelisted keys only) and return the normalized full config.
 *
 * The three derived keys have special semantics, not generic merge:
 *   · `notebooks`: **wholesale replacement** (deleting a notebook means sending the full map without it).
 *     When other derived keys are also given, this wins — settings sends stale values from when the page opened.
 *   · `structure`: effective only when notebooks is not given; changes the **current notebook**'s structure.
 *   · `notebook`: pure derived; ignored in patches (change paths via notebooks; CLI rejects and explains).
 *
 * Concurrency: read-merge-write holds `CFG_LOCK` so multiple processes (DSH / CLI / settings) never lose updates.
 * With `expectStamp`, verify the file fingerprint first — settings holds config from page open;
 * if someone switched notebooks, return 409 instead of overwriting their active.
 */
export function writeConfig(patch, workspace = processWorkspace(), opts = {}) {
    return withFileLockSync(CFG_LOCK, () => {
        if (opts.expectStamp && opts.expectStamp !== fileStamp(CFG_FILE))
            throw new ConfigConflictError();
        // Re-read inside the lock: another process may have written while waiting; never use in-process cache as merge base
        const current = readConfigFresh(workspace);
        const merged = { ...toDisk(current) };
        for (const [k, v] of Object.entries(patch)) {
            if (DERIVED_KEYS.has(k))
                continue;
            if (CONFIG_KEYS.includes(k))
                merged[k] = v;
        }
        // Non-object means not provided (garbage input must never wipe the whole notebook map)
        const hasNotebooks = !!patch.notebooks && typeof patch.notebooks === 'object' && !Array.isArray(patch.notebooks);
        const activeRaw = String(merged.active ?? current.active ?? '').trim();
        const active = NOTEBOOK_NAME_RE.test(activeRaw) ? activeRaw : current.active;
        const notebooks = hasNotebooks
            ? notebookEntries(patch.notebooks, current.notebooks, 'flat')
            : { ...current.notebooks };
        if (!hasNotebooks && 'structure' in patch) {
            const entry = notebooks[active] ?? { path: '', structure: 'flat' };
            notebooks[active] = { ...entry, structure: structureOf(patch.structure, 'flat') };
        }
        const next = normalizeConfig({ ...merged, notebooks, active }, workspace);
        // archiveDir is global: when the old archive directory is non-empty, no configured notebook may change it,
        // or after switching to that notebook the old archive stops being excluded and retired notes re-enter search and stats.
        if (next.archiveDir !== current.archiveDir) {
            const checked = new Set();
            for (const info of notebookInfos(next, workspace)) {
                if (checked.has(info.path))
                    continue;
                checked.add(info.path);
                const oldAbs = path.join(info.path, current.archiveDir);
                let entries;
                try {
                    entries = fs.readdirSync(oldAbs);
                }
                catch (err) {
                    // Only allow when directory does not exist; permission / path-type errors fail closed, never assume empty.
                    if (err.code === 'ENOENT')
                        continue;
                    throw err;
                }
                if (entries.length > 0) {
                    throw new ArchiveDirChangeError(current.archiveDir, next.archiveDir, oldAbs, entries.length);
                }
            }
        }
        writeJson(CFG_FILE, toDisk(next));
        configCache = null;
        return next;
    });
}
/** Current config file fingerprint (optimistic concurrency for settings: GET returns stamp, POST sends it back) */
export function configStamp() {
    return fileStamp(CFG_FILE);
}
/** Settings save found config changed elsewhere — caller translates to 409 + latest config */
export class ConfigConflictError extends Error {
    constructor() {
        super('Config was modified by another session or the CLI');
        this.name = 'ConfigConflictError';
    }
}
/**
 * Rejected when changing archiveDir away from an empty / nonexistent directory.
 * Not a technical limit: changing one string must not silently put the old archive back in search; the plugin does not move files.
 */
export class ArchiveDirChangeError extends Error {
    constructor(oldDir, newDir, absPath, count) {
        super(`Changing archiveDir from "${oldDir}" to "${newDir}" was rejected: old archive directory ${absPath} still has ${count} item(s).\n` +
            'Old archives are not migrated automatically, and changing this returns retired notes to search — migrate manually first or keep the old value.');
        this.name = 'ArchiveDirChangeError';
    }
}
/** Fresh read inside lock: bypasses configCache; merge base must be current disk state */
function readConfigFresh(workspace) {
    return normalizeConfig(readJson(CFG_FILE, {}), workspace);
}
