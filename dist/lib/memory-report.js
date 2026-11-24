/**
 * zk_memory_report：MEMORY 条目级 utility 报告（只报告，不执行）。
 *
 * MEMORY 是每步注入的核心资产，但 agent 写 MEMORY 前后都看不到
 * 「哪条一直被召回、哪条从未被召回」。插件本来就有三份分散信号：
 * 召回 sidecar（count / last / days / queryKinds）、memoryCapacity 的 dropCandidates、
 * zk_dream 的 retireCandidates —— 这里把它们拼成一份「每条条目的 utility 视图」，
 * 全部取现成口径，不新造第三个数：
 *   · lastRecall / recallDays / recallKinds ← recall-signal.ts 的 recallEntryOf（与 lastRecallOf 同一份 lookup）；
 *   · evictionPlan ← memory.ts 的 evictionOrderOf（与 dropCandidates / 注入截断同一套排序）；
 *   · retireAdvice ← retire.ts 的 retireCandidatesOf（与 zk_dream.retireCandidates 同一集合、同一排序）。
 *
 * 四条铁律在这里的落法：
 *   · 零 LLM：全部是机械聚合与日期算术；
 *   · 只报告：不写盘、不改 MEMORY 一个字 —— 淘汰由 agent 用原生 edit 或 zk_memory_write 的 retire 落地；
 *   · 老 vault：无 sidecar / 无 MEMORY.md 时字段条件出现，输出退化成纯日期表，不出错；
 *   · 0 个 zk 子进程：MEMORY.md + sidecar（可选）+ 本地目录遍历（懒构建的 wiki 索引），绝不调 zk。
 */
import fs from 'node:fs';
import path from 'node:path';
import { countWords, evictionOrderOf, memoryEntryTitle } from './memory.js';
import { daysSinceDate, entryDate, isRetiredEntry, splitMemoryEntries } from './memory-format.js';
import { hasRecallSignal, readRecallSignal, recallEntryOf, RECALL_PROTECT_DAYS } from './recall-signal.js';
import { retireCandidatesOf, retireEntrySummary, sourceTargetsOf } from './retire.js';
import { parseFrontmatter } from './frontmatter.js';
import { isMetaPath } from './meta.js';
import { resolveWikiTarget, wikiIndex } from './wikilink.js';
/**
 * hot 的界：最近这么多天内被召回过。机械口径，与 warm 的 RECALL_PROTECT_DAYS = 30
 * （recall-signal.ts 的退役保护天数，附录 C 锚点）配对使用；STALE_DAYS = 90 / MAX_RETIRE = 10
 * 在 lib/retire.ts，这里不重复定义。
 */
export const HOT_DAYS = 7;
/**
 * band 判据（纯机械，常量都来自附录 C 的锚点）：
 *   · hot = HOT_DAYS(7) 天内被召回；warm = RECALL_PROTECT_DAYS(30) 天内；cold = 有记录但更久；
 *   · never = 无召回记录且 age > 30 天；
 *   · 无召回记录但 age ≤ 30 天 → null（不归任何 band：太新，「没有记录」还不是「从未被用」）。
 * 仅在召回信号开启时调用；信号关闭时 band 字段整体不出现。
 */
export function bandOfEntry(row, now) {
    if (row.lastRecall) {
        const days = daysSinceDate(row.lastRecall, now);
        // 有记录但日期坏得算不出天数：当「有记录但不在保护期内」（cold），不假装它没被用过
        if (days === null)
            return 'cold';
        if (days <= HOT_DAYS)
            return 'hot';
        if (days <= RECALL_PROTECT_DAYS)
            return 'warm';
        return 'cold';
    }
    if (row.ageDays > RECALL_PROTECT_DAYS)
        return 'never';
    return null;
}
/** 空索引：路径式目标照样能解析（纯 fs 检查），只有标题 / id 式目标才需要真索引 */
function emptyIndex() {
    return wikiIndex([]);
}
/**
 * 本地目录遍历建活笔记索引（0 子进程，参考 archive-probe 的 readdir 模式）。
 * 收集范围与 zk 检索同口径：排除 raw/、archive/ 与根目录 meta 文件（lib/zk.ts 的 excludedNames），
 * 归档笔记不进索引 —— 标题式链接只在活笔记里找（wikilink.ts 的解析顺序）。
 * 不设上限、不静默截断：这条路径只在「存在路径解析不了的目标」时才走（懒构建），
 * 而 MEMORY 条目数有限，全量遍历的成本可控。
 */
function scanLocalNotes(cfg) {
    const out = [];
    const root = cfg.notebook;
    const archive = cfg.archiveDir.replace(/\/+$/, '');
    const stack = [root];
    while (stack.length) {
        const dir = stack.pop();
        let items = [];
        try {
            items = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const item of items) {
            const abs = path.join(dir, item.name);
            const rel = path.relative(root, abs).split(path.sep).join('/');
            if (item.isDirectory()) {
                // .zk 是插件 / zk 的状态目录；raw 与 archive 不进检索 —— 索引也不收
                if (item.name === '.zk' || rel === 'raw' || rel === archive)
                    continue;
                stack.push(abs);
                continue;
            }
            if (!item.isFile() || !/\.md$/i.test(item.name))
                continue;
            if (isMetaPath(rel))
                continue;
            let fields = {};
            try {
                fields = parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields;
            }
            catch {
                continue;
            }
            out.push({
                title: String(fields.title ?? '').trim() || path.basename(rel, path.extname(rel)),
                path: rel,
                id: String(fields.id ?? '').trim() || undefined,
            });
        }
    }
    return out;
}
/**
 * MEMORY 条目级 utility 报告。纯读：MEMORY.md + sidecar（可选）+ 本地目录遍历（懒构建），
 * 不跑 zk、不写文件。entries 只列活条目（退役条目不算，与 memoryCapacity 同口径）。
 */
export function memoryReport(cfg, opts = {}) {
    const now = opts.now ?? new Date();
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
    const bandFilter = opts.band && opts.band !== 'all' ? opts.band : undefined;
    const signal = readRecallSignal(cfg);
    const signalActive = hasRecallSignal(signal);
    let body = '';
    try {
        body = fs.readFileSync(path.join(cfg.notebook, 'MEMORY.md'), 'utf8');
    }
    catch { /* 缺文件 = 空报告 */ }
    const rows = splitMemoryEntries(body)
        .map((entry, index) => ({ entry, index, date: entryDate(entry) }))
        .filter((row) => !isRetiredEntry(row.entry));
    // 懒索引：先用空索引把全部活条目的来源目标解析一遍（路径式都能中）；
    // 只有真存在解析不了的目标（标题 / id 式、或断链）才本地遍历建索引 —— 避免每次调用全库扫描。
    const targets = [];
    for (const row of rows) {
        for (const target of sourceTargetsOf(row.entry)) {
            if (!targets.includes(target))
                targets.push(target);
        }
    }
    let index = emptyIndex();
    let notes = [];
    if (targets.some((target) => resolveWikiTarget(cfg, target, index).status === 'missing')) {
        notes = scanLocalNotes(cfg);
        index = wikiIndex(notes);
    }
    const counts = { total: rows.length, hot: 0, warm: 0, cold: 0, never: 0 };
    const annotated = rows.map((row) => {
        // 信号关闭时连 lookup 都不碰：band / lastRecall 整体缺失，输出退化成纯日期表
        const last = signalActive ? recallEntryOf(signal, row.entry) : null;
        const lastRecall = last?.last ?? '';
        const ageDays = row.date ? (daysSinceDate(row.date, now) ?? -1) : -1;
        const band = signalActive ? bandOfEntry({ lastRecall, ageDays }, now) : null;
        if (band)
            counts[band] += 1;
        return { row, last, lastRecall, ageDays, band };
    });
    // 淘汰顺序与 memoryCapacity 的 dropCandidates 同一套排序（memory.ts 的同一份实现）；
    // order 覆盖全部活条目，wouldFreeWords = 顺序内条目词数合计
    const order = evictionOrderOf(rows, signal);
    const evictionPlan = {
        wouldFreeWords: order.reduce((sum, row) => sum + countWords(row.entry), 0),
        // 与 dropCandidates.title 同一份摘要口径（memory.ts 的 memoryEntryTitle：首行、压空白、≤40 字）
        order: order.map((row) => memoryEntryTitle(row.entry)),
    };
    const shown = annotated
        .filter((x) => !bandFilter || x.band === bandFilter)
        .slice(0, limit);
    const entries = shown.map(({ row, last, lastRecall, ageDays, band }) => ({
        entry: retireEntrySummary(row.entry),
        date: row.date ?? '',
        ageDays,
        words: countWords(row.entry),
        ...(last ? { lastRecall, recallDays: last.days.length, recallKinds: last.queryKinds.length } : {}),
        sources: sourceTargetsOf(row.entry).map((target) => ({
            target,
            status: resolveWikiTarget(cfg, target, index).status,
        })),
        ...(band ? { band } : {}),
    }));
    return {
        signalActive,
        entries,
        counts,
        evictionPlan,
        // 与 zk_dream.retireCandidates 同一份实现：notes 用本地遍历的三元组（zk_dream 传 scanNotes），
        // 两边对同一批活笔记达成一致时清单才会相同；不需要索引时传空数组（全部目标都走路径解析）
        retireAdvice: retireCandidatesOf(cfg, notes, now, signal),
    };
}
