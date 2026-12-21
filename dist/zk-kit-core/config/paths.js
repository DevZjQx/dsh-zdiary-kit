/**
 * Path constants (single source of truth).
 *
 * They live in two places for different reasons:
 *   · **Config / managed zk / cache** live in ~/.dsh/zdiary — independent of sessions and reused across projects;
 *   · **Notebook** defaults to <workspace>/zdiary inside the workspace — the session file policy (workspace-write)
 *     only allows reads/writes inside the workspace. If the notebook lived outside it, the agent would need
 *     danger-full-access just to Read/Edit those .md files; inside the workspace it only needs workspace-write,
 *     and people and other tools can see it too.
 * The plugin itself runs in the host process via node:fs / child processes and is not bound by that policy —
 * but there is no reason to make users relax permissions just to read their journal.
 */
import os from 'node:os';
import path from 'node:path';
export const HOME = os.homedir();
/** DSH's own home (respects $DSH_HOME, matching the host) */
export const DSH_HOME = process.env.DSH_HOME
    ? path.resolve(process.env.DSH_HOME)
    : path.join(HOME, '.dsh');
/** Plugin working directory (config / zk binary / cache) */
export const WORK_DIR = path.join(DSH_HOME, 'zdiary');
export const CFG_FILE = path.join(WORK_DIR, 'zdiary.config.json');
/** Cross-process lock when writing config (reads take no lock: writeJson uses tmp + rename, so readers see old or new) */
export const CFG_LOCK = path.join(WORK_DIR, 'zdiary.config.lock');
/** Session-level notebook selection: one small file per session, so they never overwrite each other */
export const SESSION_DIR = path.join(WORK_DIR, 'sessions');
/** Managed zk binary (used by resolveZk when no system zk is found) */
export const BIN_DIR = path.join(WORK_DIR, 'bin');
export const CACHE_DIR = path.join(WORK_DIR, 'cache');
/**
 * Process-level workspace fallback: $DSH_WORKSPACE → process cwd (read fresh each time).
 *
 * The intended value is "the caller session's workspace": the host passes agent.id into tool execution
 * and prompt assembly, which then looks up the session cwd (see lib/workspace.ts). This function is the
 * fallback when no session is available — the settings page, CLI, and bare assembly without an agent use it.
 */
export function processWorkspace() {
    const env = String(process.env.DSH_WORKSPACE ?? '').trim();
    return env ? path.resolve(env) : process.cwd();
}
/** Default notebook location: inside the workspace (under the writable root), not ~/.dsh */
export function defaultNotebook(workspace = processWorkspace()) {
    return path.join(workspace, 'zdiary');
}
/** Expand `~`; return empty values as-is */
export function expandHome(p) {
    const s = String(p ?? '').trim();
    if (!s)
        return '';
    if (s === '~')
        return HOME;
    if (s.startsWith('~/') || s.startsWith('~\\'))
        return path.join(HOME, s.slice(2));
    return s;
}
/** Resolve relative paths against the workspace (not the process cwd — they can differ) */
export function resolveInWorkspace(p, workspace = processWorkspace()) {
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(workspace, p);
}
