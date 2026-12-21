import fs from 'node:fs';
import path from 'node:path';
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
function readSession(notebook, target) {
    const parts = target.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..') || target.includes('\\'))
        return 'outside-raw';
    let realNotebook;
    let realFile;
    try {
        realNotebook = fs.realpathSync(notebook);
        realFile = fs.realpathSync(path.join(realNotebook, target));
    }
    catch (err) {
        return err.code === 'ENOENT' ? 'missing-file' : 'unreadable-file';
    }
    const relative = path.relative(path.join(realNotebook, 'raw'), realFile);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        return 'outside-raw';
    let content;
    try {
        const stat = fs.statSync(realFile);
        if (!stat.isFile())
            return 'unreadable-file';
        if (stat.size > MAX_SESSION_BYTES)
            return 'session-too-large';
        content = fs.readFileSync(realFile, 'utf8');
    }
    catch {
        return 'unreadable-file';
    }
    const events = new Map();
    let id = '';
    let malformed = false;
    for (const [index, line] of content.split('\n').entries()) {
        if (!line.trim())
            continue;
        let record;
        try {
            record = JSON.parse(line);
        }
        catch {
            malformed = true;
            continue;
        }
        if (index === 0 && record?.type === 'session' && typeof record.id === 'string')
            id = record.id;
        if (!record || typeof record.id !== 'string' || typeof record.type !== 'string' || record.type === 'session')
            continue;
        const { timestamp, message } = record;
        const event = { line: index + 1, type: record.type };
        if (typeof timestamp === 'string')
            event.timestamp = timestamp;
        if (typeof message?.role === 'string')
            event.role = message.role;
        if (typeof message?.toolName === 'string')
            event.toolName = message.toolName;
        events.set(record.id, events.has(record.id) ? null : event);
    }
    return id ? { id, events, malformed } : 'invalid-session';
}
/** Reuse recent session parses without retaining every session scanned by Dream. */
export function sessionEvidenceResolver(notebook) {
    const cache = new Map();
    return (target, anchor) => {
        const eventId = /^event=([\w-]+)$/.exec(anchor)?.[1];
        if (!eventId)
            return 'invalid-anchor';
        let session = cache.get(target);
        if (!session) {
            session = readSession(notebook, target);
            if (cache.size >= 2)
                cache.delete(cache.keys().next().value);
            cache.set(target, session);
        }
        if (typeof session === 'string')
            return session;
        const event = session.events.get(eventId);
        if (event === null)
            return 'ambiguous-event';
        if (!event)
            return session.malformed ? 'invalid-session' : 'missing-event';
        return { path: target, sessionId: session.id, eventId, ...event };
    };
}
