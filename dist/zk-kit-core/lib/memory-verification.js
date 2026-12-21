import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from './json-file.js';
import { withFileLockSync } from './lock.js';
export const VERDICTS = ['pending', 'supported', 'contradicted', 'insufficient'];
/** Content-address the full entry so editing a claim cannot inherit its previous verdict. */
export function memoryClaimId(entry) {
    return createHash('sha256').update(entry.replace(/\r\n/g, '\n').replace(/\r$/, '')).digest('hex');
}
export function isVerificationVerdict(value) {
    return VERDICTS.some((verdict) => verdict === value);
}
export function citationStatus(citations) {
    if (!citations.length)
        return 'none';
    const first = citations[0].status;
    return citations.every((citation) => citation.status === first) ? first : 'partial';
}
function verificationFile(cfg) {
    return path.join(cfg.notebook, '.zk', 'memory-verifications.json');
}
function isCitation(value) {
    if (!value || typeof value !== 'object')
        return false;
    const citation = value;
    return typeof citation.target === 'string' &&
        (citation.status === 'reachable' || citation.status === 'unreachable' || citation.status === 'unchecked') &&
        [citation.anchor, citation.from, citation.reason].every((field) => field === undefined || typeof field === 'string');
}
function isRecord(value) {
    if (!value || typeof value !== 'object')
        return false;
    const record = value;
    return typeof record.claim === 'string' && record.claimId === memoryClaimId(record.claim) &&
        typeof record.checkedAt === 'string' && Number.isFinite(Date.parse(record.checkedAt)) &&
        isVerificationVerdict(record.verdict) && typeof record.superseded === 'boolean' &&
        Array.isArray(record.evidence) && record.evidence.every(isCitation) && record.evidenceStatus === citationStatus(record.evidence);
}
export function readMemoryVerifications(cfg) {
    const file = verificationFile(cfg);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return [];
        throw err;
    }
    try {
        const data = JSON.parse(text);
        if (data?.version === 1 && Array.isArray(data.records) && data.records.every(isRecord))
            return data.records;
    }
    catch { /* Surface malformed data and preserve it on disk. */ }
    throw new Error(`Invalid memory verification history at ${file}`);
}
export function appendMemoryVerification(cfg, record) {
    const file = verificationFile(cfg);
    withFileLockSync(`${file}.lock`, () => {
        writeJson(file, { version: 1, records: [...readMemoryVerifications(cfg), record] }, 0o600);
    });
}
