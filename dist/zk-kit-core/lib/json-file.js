/** Small helpers: read JSON (malformed files never crash the host) and write JSON atomically. */
import fs from 'node:fs';
import path from 'node:path';
export function readJson(file, fallback) {
    try {
        const raw = fs.readFileSync(file, 'utf8');
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
/** Write a temp file then rename: a crash midway never leaves half a JSON file */
export function writeJson(file, value, mode) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
}
