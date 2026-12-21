/**
 * File fingerprint: used to invalidate cached disk reads.
 *
 * Why not mtimeMs: millisecond resolution cannot catch two writes within the same millisecond — tests and
 * agent batch edits do that constantly; bigint stat's mtimeNs is nanosecond-resolution on mainstream
 * filesystems, with size / ino as additional guards. Unreadable files (missing / no permission) are
 * recorded as absent uniformly: when a file appears or disappears the fingerprint changes naturally.
 */
import fs from 'node:fs';
export function fileStamp(file) {
    try {
        const st = fs.statSync(file, { bigint: true });
        return `${st.mtimeNs}:${st.size}:${st.ino}`;
    }
    catch {
        return 'absent';
    }
}
