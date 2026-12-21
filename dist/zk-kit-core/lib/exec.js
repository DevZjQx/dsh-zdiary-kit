/** Spawn child processes (zk / tar) with timeout, abort, and stdin input; normalize errors as ZkExecError. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
/**
 * In-process counters for the cost table (scripts/bench.ts): how many child processes were spawned and
 * how many bytes they returned. The production path only adds two integer additions; bench resets before each case.
 */
export const execStats = { calls: 0, bytes: 0 };
export class ExecError extends Error {
    code;
    stderr;
    /** Killed by our own timeout / abort (not exiting on its own) — used to detect indexing timeouts */
    killed;
    constructor(message, code, stderr, killed = false) {
        super(message);
        this.name = 'ExecError';
        this.code = code;
        this.stderr = stderr;
        this.killed = killed;
    }
}
/** Run an executable and return { code, stdout, stderr }; throws on ENOENT / timeout */
export function run(exe, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(exe, args, {
            cwd: opts.cwd,
            env: opts.env,
            signal: opts.signal,
            timeout: opts.timeoutMs ?? 60_000,
            maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
            encoding: 'utf8',
            windowsHide: true,
        }, (err, stdout, stderr) => {
            const out = String(stdout ?? '');
            const errText = String(stderr ?? '');
            execStats.calls += 1;
            execStats.bytes += Buffer.byteLength(out) + Buffer.byteLength(errText);
            if (err) {
                const code = typeof err.code === 'number' ? err.code : null;
                const hint = code === null ? String(err.message ?? err) : '';
                const killed = err.killed === true;
                reject(new ExecError(hint || (errText.trim() || `exit ${code}`), code, errText, killed));
                return;
            }
            resolve({ code: 0, stdout: out, stderr: errText });
        });
        if (opts.input !== undefined) {
            child.stdin?.on('error', () => { });
            child.stdin?.end(opts.input);
        }
        else {
            child.stdin?.end();
        }
    });
}
/** Find an executable on PATH (Windows respects PATHEXT) */
export function findOnPath(name) {
    const raw = process.env.PATH ?? '';
    const exts = process.platform === 'win32'
        ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    for (const dir of raw.split(path.delimiter)) {
        if (!dir)
            continue;
        for (const ext of exts) {
            const candidate = path.join(dir, name + ext);
            try {
                const st = fs.statSync(candidate);
                if (st.isFile())
                    return candidate;
            }
            catch { /* try next */ }
        }
    }
    return null;
}
