// Core owns candidate selection, evidence tracing and verification. DSH keeps its
// localized memory payload and budget accounting.
import fs from 'node:fs';
import path from 'node:path';
import { dreamNotebook as coreDream, lastDreamDate as coreLastDreamDate, daysSinceDream } from '../zk-kit-core/lib/dream.js';
import { memoryUsage } from './memory.js';
export * from '../zk-kit-core/lib/dream.js';
export function lastDreamDate(body) {
    return coreLastDreamDate(body.replace(/Last dream/gi, '上次做梦'));
}
export async function dreamNotebook(cfg, opts = {}, signal) {
    let days = opts.days;
    if (days === undefined) {
        let body = '';
        try {
            body = fs.readFileSync(path.join(cfg.notebook, 'DREAMS.md'), 'utf8');
        }
        catch { /* no stamp */ }
        const last = lastDreamDate(body);
        if (last)
            days = daysSinceDream(last, opts.now) ?? undefined;
    }
    const result = await coreDream(cfg, { ...opts, days }, signal);
    return { ...result, memory: memoryUsage(cfg) };
}
