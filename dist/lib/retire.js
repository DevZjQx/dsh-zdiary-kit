/**
 * MEMORY 退役候选的共享口径（唯一一份）：`zk_dream` 的 `retireCandidates` 与
 * `zk_memory_report` 的 `retireAdvice` 都从这里取。
 *
 * 为什么要单独一层：同一份 MEMORY 若在两处各写一套「该退役」的机械规则，
 * 就会给 agent 两份不一样的清单 —— 这正是项目文档反复禁止的「三处三个数」。
 * 规则只做机械判断，不判断「这条还有没有用」（那是 agent 的语义活）：
 *   · 有日期且超过 STALE_DAYS → stale；
 *   · 条目里的 `[[来源]]` 指向归档 / 不存在 → source-superseded / source-missing；
 *   · 显式写 `archive/` 的链接是有意引用旧结论（与 lint 同口径），不算来源断了；
 *   · 无日期、无链接的不算候选（它们已经由 lint 的 undated / unlinked 报告）；
 *   · 召回信号开启且 30 天内被召回过的条目受保护（RECALL_PROTECT_DAYS）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withoutFences } from './fence.js';
import { daysSinceDate, entryDate, isRetiredEntry, splitMemoryEntries } from './memory-format.js';
import { resolveWikiTarget, WIKI_LINK, wikiIndex } from './wikilink.js';
import { lastRecallOf, RECALL_PROTECT_DAYS } from './recall-signal.js';
/** 超过多少天没复核算「可考虑退役」（只做机械年龄判断） */
export const STALE_DAYS = 90;
/** 退役候选最多回几条：给材料，不是给清理清单 */
export const MAX_RETIRE = 10;
/**
 * 条目里的 `[[来源]]` 目标（去围栏、去空目标、去重）。
 * MEMORY 条目切分与链接解析只在这里一份口径 —— 退役候选、依据回对与 utility 报告共用，
 * 免得同一份 MEMORY 在两处解出不同的来源集合。
 */
export function sourceTargetsOf(entry) {
    const out = [];
    for (const match of withoutFences(entry).matchAll(WIKI_LINK)) {
        const target = String(match[1] ?? '').trim();
        if (target && !out.includes(target))
            out.push(target);
    }
    return out;
}
/**
 * 条目首行摘要（最多 100 字）：去掉列表符号、压空白。
 * retireCandidates / dream.evidence / zk_memory_report 的 `entries[].entry` 同这一份口径。
 */
export function retireEntrySummary(entry) {
    const summary = (entry.split('\n', 1)[0] ?? '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
    return summary.length > 100 ? summary.slice(0, 100) + '…' : summary;
}
/**
 * 退役候选：只做机械规则，不判断「这条还有没有用」。
 * `notes` 只用于建活笔记索引（title / id 式 `[[来源]]` 的解析），所以参数只要 wikiIndex 需要的三元组：
 * zk_dream 传 `scanNotes` 的 NoteRecord[]、zk_memory_report 传本地遍历的三元组都行，
 * 但两边必须对同一批活笔记达成一致，清单才会是同一份。
 */
export function retireCandidatesOf(cfg, notes, now, signal) {
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8');
    }
    catch {
        return [];
    }
    const index = wikiIndex(notes);
    const out = [];
    const seen = new Set();
    for (const entry of splitMemoryEntries(body)) {
        if (isRetiredEntry(entry))
            continue;
        // 15.2：近期被召回过的条目不算退役候选 —— 门控要看得见「其实一直被用到」
        const last = lastRecallOf(signal, entry);
        if (last && (daysSinceDate(last, now) ?? Infinity) <= RECALL_PROTECT_DAYS)
            continue;
        const date = entryDate(entry) ?? '';
        const age = date ? (daysSinceDate(date, now) ?? -1) : -1;
        let reason = null;
        for (const target of sourceTargetsOf(entry)) {
            const hit = resolveWikiTarget(cfg, target, index);
            // 显式写 archive/ 的链接是有意引用（supersede 就是这样重写入链的）：与 lint 一个口径，不算来源断了
            if (hit.status === 'live' || hit.explicit)
                continue;
            reason = hit.status === 'archived' ? 'source-superseded' : 'source-missing';
            break;
        }
        if (!reason && age > STALE_DAYS)
            reason = 'stale';
        if (!reason)
            continue;
        const one = retireEntrySummary(entry);
        if (!one || seen.has(one))
            continue;
        seen.add(one);
        out.push({ entry: one, date, age, reason });
    }
    // 越旧越靠前；无日期（-1）的排在最后（不假装它们更旧）
    out.sort((a, b) => b.age - a.age || a.entry.localeCompare(b.entry));
    return out.slice(0, MAX_RETIRE);
}
