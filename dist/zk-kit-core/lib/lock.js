/**
 * Cross-process file lock: create a lock file with O_EXCL; the critical section is a few milliseconds
 * (read-merge-write config).
 *
 * Why synchronous: writeConfig is a synchronous API (shared by CLI / settings page / tests), and making it
 * async would spread everywhere. The critical section does not await or call back into the host; blocking
 * time is one disk read + one disk write, waiting at most 3 seconds when the lock is held.
 *
 * Locks left by crashes are considered stale by mtime (default 15 seconds) — the critical section is far
 * shorter, so active holders are not evicted; after eviction, two writers still decide a unique winner via O_EXCL.
 */
import fs from 'node:fs';
import path from 'node:path';
/** Synchronous sleep: Atomics.wait avoids burning CPU; fall back to spinning if a runtime forbids main-thread wait */
function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch {
        const end = Date.now() + ms;
        while (Date.now() < end) { /* spin */ }
    }
}
function isStale(file, staleMs) {
    try {
        return Date.now() - fs.statSync(file).mtimeMs > staleMs;
    }
    catch {
        // Just released by someone else: treat as not stale and retry EEXIST / succeed next round
        return false;
    }
}
/** Run fn under the file lock; throws if the lock cannot be acquired (caller decides how to report it) */
export function withFileLockSync(file, fn, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 3000;
    const staleMs = opts.staleMs ?? 15_000;
    const pollMs = opts.pollMs ?? 20;
    const started = Date.now();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let fd = null;
    while (fd === null) {
        try {
            fd = fs.openSync(file, 'wx');
            try {
                fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
            }
            catch (err) {
                fs.closeSync(fd);
                fs.rmSync(file, { force: true });
                throw err;
            }
        }
        catch (err) {
            if (err.code !== 'EEXIST')
                throw err;
            if (isStale(file, staleMs)) {
                try {
                    fs.rmSync(file, { force: true });
                }
                catch { /* someone else is also cleaning: try next round */ }
                continue;
            }
            if (Date.now() - started > timeoutMs) {
                throw new Error(`Timed out waiting for lock: another process is writing (${file}); try again later`);
            }
            sleepSync(pollMs);
        }
    }
    try {
        return fn();
    }
    finally {
        try {
            fs.closeSync(fd);
        }
        catch { /* already closed */ }
        try {
            fs.rmSync(file, { force: true });
        }
        catch { /* already removed by stale cleanup */ }
    }
}
