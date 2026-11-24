import { countWords } from './memory.js';
import { entryPointsOf } from './entry-points.js';
import { archivedCounterparts } from './archive-probe.js';
import { bumpUsage } from './usage.js';
import { bumpRecall } from './recall-signal.js';
import { searchNotesDetailed } from './zk.js';
export const DEFAULT_RECALL_BUDGET = 500;
export const MAX_RECALL_BUDGET = 5_000;
export const DEFAULT_RECALL_LIMIT = 30;
export const MAX_RECALL_LIMIT = 200;
/** line 档的固定截断点：detail 取前 40 词（countWords 口径）。固定规则渲染，不按剩余预算切半句 */
export const MAX_LINE_WORDS = 40;
/** 与 memory.ts 的 countWords 同一口径的 CJK 判定；不带 g flag，逐字 test 不会被 lastIndex 坑 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
/**
 * 按 countWords 口径截前 max 词：CJK 2 字 1 词（逐字累加、ceil 进位），
 * 连续非 CJK 非空白算 1 词。超限就在那半个 CJK 字 / 那个词之前截断 ——
 * 截断点是固定的（MAX_LINE_WORDS），属于 line 档格式的一部分，不是按剩余预算切半句。
 */
function truncateWords(text, max) {
    if (max <= 0)
        return '';
    let cjk = 0;
    let latin = 0;
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (/\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (CJK_CHAR.test(ch)) {
            if (Math.ceil((cjk + 1) / 2) + latin > max)
                break;
            cjk += 1;
            i += 1;
            continue;
        }
        let j = i;
        while (j < text.length && !/\s/.test(text[j]) && !CJK_CHAR.test(text[j]))
            j += 1;
        if (Math.ceil(cjk / 2) + latin + 1 > max)
            break;
        latin += 1;
        i = j;
    }
    return text.slice(0, i).trimEnd();
}
/** 分组键：type 优先，其次首个标签，都没有归「未分类」。分组只决定装配的轮转顺序，组内保持检索顺序 */
function groupOf(n) {
    if (n.type)
        return n.type;
    if (n.tags.length)
        return '#' + n.tags[0];
    return '未分类';
}
/** 各轮转一次地取：预算不会被排在最前的那一类全吃掉 */
function roundRobin(notes) {
    const groups = new Map();
    for (const n of notes) {
        const key = groupOf(n);
        if (!groups.has(key))
            groups.set(key, []);
        groups.get(key).push(n);
    }
    const queues = [...groups.values()];
    const out = [];
    for (let round = 0; out.length < notes.length; round += 1) {
        let added = false;
        for (const q of queues) {
            if (q[round]) {
                out.push(q[round]);
                added = true;
            }
        }
        if (!added)
            break;
    }
    return out;
}
/** 与 feature.ts 的 detailOf 同口径：15.6 先用 summary，空串再退回 snippet / lead（lead 实测就是 H1） */
function detailOf(n) {
    return n.summary || (n.snippet && n.snippet !== n.lead ? n.snippet : (n.lead ?? ''));
}
function entryText(n, index) {
    const badges = [n.type, ...n.tags.map((t) => '#' + t)].filter(Boolean);
    const meta = [n.absPath || n.path, `全文 ${n.words} 词`, ...badges].filter(Boolean).join(' · ');
    const detail = detailOf(n);
    return `## ${index + 1}. ${n.title || n.path}\n${meta}${detail ? '\n\n' + detail : ''}`;
}
/** line 档（索引行）：`· 标题 — detail 前 40 词 · 绝对路径`。detail 与 entryText 同一份 detailOf 口径 */
function lineText(n) {
    const title = n.title || n.path;
    const detail = truncateWords(detailOf(n), MAX_LINE_WORDS);
    return detail
        ? `· ${title} — ${detail} · ${n.absPath || n.path}`
        : `· ${title} · ${n.absPath || n.path}`;
}
/**
 * 一次检索 + 内存装配。候选数由 opts.limit 决定（缺省 30），不再为装配多起一个 zk 进程；
 * 每条附 absPath，需要全文时仍由宿主原生 read 取。
 */
export async function assembleRecall(cfg, opts = {}, signal) {
    const budget = Math.min(MAX_RECALL_BUDGET, Math.max(1, Math.trunc(Number(opts.budget) || DEFAULT_RECALL_BUDGET)));
    const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, Math.trunc(Number(opts.limit) || DEFAULT_RECALL_LIMIT)));
    // degrade 是装配档位，不是检索参数：别把它透传给 zk
    const { fit: fitOpt, ...searchOpts } = opts;
    const degrade = fitOpt === 'degrade';
    const result = await searchNotesDetailed(cfg, {
        ...searchOpts,
        limit,
        sort: opts.sort ?? (opts.query ? 'relevance' : 'created-desc'),
    }, signal);
    const items = [];
    const seen = new Set();
    // R9：入口卡排在装配正文之前。`via: 'query'` 的条目指向的笔记可以不在本次结果里 ——
    // 这是卢曼的索引方向（关键词 → 卡号），`via: 'result'` 那些已经在这段正文里，不重复占预算。
    const entryPoints = entryPointsOf(cfg, result.notes, { query: opts.query });
    let entryPointsInText = false;
    const entryLines = entryPoints.points.filter((p) => p.via === 'query')
        .map((p) => `· ${p.entry} → ${p.resolved ? p.absPath : `[[${p.title}]]（用 zk_walk 走进去）`}`);
    let text = '';
    if (entryLines.length) {
        const block = `入口（MEMORY 命中）：\n${entryLines.join('\n')}`;
        if (countWords(block) <= budget) {
            text = block;
            entryPointsInText = true;
        }
    }
    let used = text ? countWords(text) : 0;
    let index = 0;
    let degraded = 0;
    for (const n of roundRobin(result.notes)) {
        const note = {
            title: n.title, path: n.path, absPath: n.absPath, summary: n.summary, included: false, reason: 'over-budget',
        };
        if (seen.has(n.path)) {
            note.reason = 'duplicate';
            items.push(note);
            continue;
        }
        seen.add(n.path);
        const detail = detailOf(n);
        if (!n.title && !detail) {
            note.reason = 'empty';
            items.push(note);
            continue;
        }
        const entry = entryText(n, index);
        // 整条试算：分隔符也计入预算，且 countWords 的 CJK 边界让逐条累加不准，直接算整段最稳
        const candidate = text ? text + '\n\n' + entry : entry;
        const words = countWords(candidate);
        if (words > budget) {
            // degrade：detail 放不下先降 line 档再试一次；line 也放不下才记 over-budget。
            // line 档不占 `## N.` 编号（索引行没有编号），编号仍只数 detail 档
            if (degrade) {
                const lineCandidate = text ? text + '\n\n' + lineText(n) : lineText(n);
                const lineWords = countWords(lineCandidate);
                if (lineWords <= budget) {
                    text = lineCandidate;
                    used = lineWords;
                    note.included = true;
                    note.reason = 'included';
                    note.resolution = 'line';
                    degraded += 1;
                    items.push(note);
                    continue;
                }
            }
            note.reason = 'over-budget';
            items.push(note);
            continue;
        }
        text = candidate;
        used = words;
        note.included = true;
        note.reason = 'included';
        if (degrade)
            note.resolution = 'detail';
        index += 1;
        items.push(note);
    }
    const counters = opts.includeArchived
        ? { entries: [], scanned: 0, truncated: false }
        : archivedCounterparts(cfg, result.notes, { query: opts.query });
    bumpUsage(cfg, [
        'recall',
        ...(entryPoints.points.length ? ['entryPoints'] : []),
        ...(counters.entries.length ? ['counterEntries'] : []),
    ]);
    bumpRecall(cfg, result.notes.map((n) => ({ path: n.path, title: n.title })), 'recall');
    return {
        text, used, budget,
        completeness: result.completeness,
        hasMore: result.hasMore,
        notes: items,
        entryPoints: entryPoints.points,
        entryPointsTruncated: entryPoints.truncated,
        entryPointsInText,
        counterEntries: counters.entries,
        counterEntriesTruncated: counters.truncated,
        // 新字段只在 degrade 模式出现：whole 模式保持旧返回形状，无损 JSON 与旧输出逐字节一致
        ...(degrade ? { degraded } : {}),
    };
}
