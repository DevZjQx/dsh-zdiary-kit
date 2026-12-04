/**
 * 模板小节的判定与合并：空槽识别（`emptyTemplateSlots`）与「正文自己写了同名小节」（`mergeTemplateSlots`）。
 *
 * 根因是模板的 `{{content}}` 位置：`ENTRY_TEMPLATE` 是 `## Summary` → `## Content` → `{{content}}`，
 * `SOURCE_TEMPLATE` 是 `## Summary` → `## Key claims` → `## Quotes` → `{{content}}`。
 * 正文第一行就是 `## Summary` / `## 一句话` 时，前面那些槽必然空着，或者同一节出现两次 ——
 * 这不是内容缺失，是排版噪声。
 *
 * 为什么只认这三个槽：
 *   · `## Summary` 本来就选填（`zk_new` 给了 summary 才填），空着不是问题；
 *   · `## Links` 大多数笔记没有出链，空着是常态；
 *   · 其余标题（`## 一句话` / `## 问题：…`）是正文自己的结构，空不空由作者决定。
 *
 * 只看「槽空着」不够：`## Content` 空 + 整篇没有正文（新建的空笔记）不算错位。
 * 所以再加一条：必须存在另一个有内容的二级小节，才说明内容在、只是没放进槽里。
 *
 * 只认 ATX 标题，收尾井号是装饰。frontmatter 和 HTML 块注释不算内容；
 * 围栏代码块算内容，但里面的 `##` 不算标题。
 */
import { fenceMarker } from './fence.js';
/** 模板里装正文 / 论断 / 摘录的二级小节（英文模板标题，小写比较） */
export const TEMPLATE_CONTENT_SLOTS = ['content', 'key claims', 'quotes'];
/** 空着也不代表错位的二级小节：Summary 选填，Links 常年为空 */
const NEUTRAL_SECTIONS = ['summary', '摘要', 'links', '链接'];
/** 正文与模板可能各写一份的二级小节：合并时按这些键认出「同一节」 */
const MERGE_KEYS = [...TEMPLATE_CONTENT_SLOTS, 'summary', '摘要', 'links', '链接'];
/** 链接小节：合并时按行去重，避免同一对双链出现两次 */
const LINK_KEYS = ['links', '链接'];
function normalizeHeading(title) {
    return title.trim().replace(/\s+/g, ' ').toLowerCase();
}
/** 分开保留正文与可识别标题的行；两份都保持原行号。 */
function sectionLines(input) {
    const body = input.slice();
    if ((body[0] ?? '').trim() === '---') {
        for (let i = 1; i < body.length; i++) {
            const text = body[i].trim();
            if (text === '---' || text === '...') {
                body.fill('', 0, i + 1);
                break;
            }
        }
    }
    const headingLines = body.slice();
    let fence = null;
    let inComment = false;
    for (let i = 0; i < body.length; i++) {
        const line = body[i];
        // 注释内的围栏与围栏内的注释都只是文本，不开启另一种块。
        if (inComment || (!fence && /^ {0,3}<!--/.test(line))) {
            headingLines[i] = '';
            let rest = inComment ? line : line.trimStart().slice(4);
            while (true) {
                const end = rest.indexOf('-->');
                inComment = end === -1;
                rest = inComment ? '' : rest.slice(end + 3).trimStart();
                if (!rest.startsWith('<!--'))
                    break;
                rest = rest.slice(4);
            }
            body[i] = rest;
            continue;
        }
        const marker = fenceMarker(line);
        if (fence || marker)
            headingLines[i] = '';
        if (!fence)
            fence = marker;
        else if (marker && marker.char === fence.char && marker.len >= fence.len && !marker.info)
            fence = null;
    }
    return { body, headingLines };
}
function headingsOf(masked) {
    const heads = [];
    for (let i = 0; i < masked.length; i++) {
        const m = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(masked[i] ?? '');
        if (!m)
            continue;
        const title = (m[2] ?? '').replace(/[ \t]+#+$/, '').trim();
        if (!title)
            continue;
        heads.push({ line: i + 1, level: (m[1] ?? '').length, title });
    }
    return heads;
}
/** 一篇笔记的二级小节标题（按出现顺序，围栏与注释里的不算）。给人看「这篇实际写了什么」。 */
export function sectionHeadings(content) {
    const { headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    return headingsOf(headingLines).filter((h) => h.level === 2).map((h) => h.title);
}
const isBlank = (line) => line.trim() === '';
function trimBlank(lines) {
    let start = 0;
    let end = lines.length;
    while (start < end && isBlank(lines[start]))
        start++;
    while (end > start && isBlank(lines[end - 1]))
        end--;
    return lines.slice(start, end);
}
/** 结尾只留一个换行（合并会在末尾留下多余空行） */
function endDoc(text) {
    return text.replace(/\n+$/, '\n');
}
/**
 * 找出空着的内容槽；没有（或没有「正文写到了别处」这个前提）就给空数组。
 * 纯函数、只读文本：`zk_new` 建完收尾与 `zk_lint` 巡检共用同一份判定。
 */
export function emptyTemplateSlots(content) {
    const { body, headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    const heads = headingsOf(headingLines);
    const slots = new Set(TEMPLATE_CONTENT_SLOTS);
    const neutral = new Set(NEUTRAL_SECTIONS);
    /** 这一节到下一个同级 / 更高级标题之间（1 起、含上界） */
    const sectionEnd = (k) => {
        for (let i = k + 1; i < heads.length; i++) {
            if (heads[i].level <= heads[k].level)
                return heads[i].line - 1;
        }
        return body.length;
    };
    const isEmptySection = (k) => {
        const end = sectionEnd(k);
        for (let ln = heads[k].line + 1; ln <= end; ln++) {
            if (body[ln - 1].trim() !== '')
                return false;
        }
        return true;
    };
    const adHoc = heads.some((h, k) => h.level === 2
        && !slots.has(normalizeHeading(h.title))
        && !neutral.has(normalizeHeading(h.title))
        && !isEmptySection(k));
    if (!adHoc)
        return [];
    return heads
        .filter((h, k) => h.level === 2 && slots.has(normalizeHeading(h.title)) && isEmptySection(k))
        .map((h) => ({ heading: h.title, line: h.line }));
}
/** 某一节的正文范围（0 起、左闭右开）：标题行之后到下一个同级 / 更高级标题之前 */
function sectionRange(heads, index, lineCount) {
    const start = heads[index].line;
    for (let i = index + 1; i < heads.length; i++) {
        if (heads[i].level <= heads[index].level)
            return [start, heads[i].line - 1];
    }
    return [start, lineCount];
}
/** 删掉一段行，顺手把两端的空行接缝收成一个 */
function removeLines(lines, start, end) {
    lines.splice(start, end - start);
    if (start > 0 && start < lines.length && isBlank(lines[start - 1]) && isBlank(lines[start])) {
        lines.splice(start, 1);
    }
}
/**
 * 内容搬完后仍然空着的模板内容槽，且正文在**别的二级小节**里确实有内容。
 * 与 `emptyTemplateSlots` 的区别：后者只在「另有一个自起小节」时报（巡检口径），
 * 这里只要别处有内容就算空壳 —— 例如只给了 `## Key claims`、`## Quotes` 就该删掉。
 */
function emptyContentShells(content) {
    const { body, headingLines } = sectionLines(String(content ?? '').split(/\r?\n/));
    const heads = headingsOf(headingLines);
    const sectionEnd = (k) => {
        for (let i = k + 1; i < heads.length; i++) {
            if (heads[i].level <= heads[k].level)
                return heads[i].line - 1;
        }
        return body.length;
    };
    const isEmpty = (k) => {
        const end = sectionEnd(k);
        for (let ln = heads[k].line + 1; ln <= end; ln++) {
            if (body[ln - 1].trim() !== '')
                return false;
        }
        return true;
    };
    const slots = heads
        .map((h, k) => ({ h, k }))
        .filter(({ h }) => h.level === 2 && TEMPLATE_CONTENT_SLOTS.includes(normalizeHeading(h.title)));
    return slots
        .filter(({ k }) => isEmpty(k) && heads.some((h, j) => j !== k && h.level === 2 && !isEmpty(j)))
        .map(({ h }) => ({ heading: h.title, line: h.line }));
}
/**
 * 把正文自己写的那份模板小节合进模板槽：`## Summary` / `## Content` / `## Key claims` / `## Quotes` /
 * `## Links` 重复出现时，后出现的那份内容搬进第一次出现的位置，重复标题删掉；`## Links` 按行去重。
 *
 * 搬完仍空着的内容槽（Content / Key claims / Quotes）在「正文另有内容」时整节删掉 ——
 * 留着就是模板的排版噪声，`emptyTemplateSlots` 也会一直报它。判断复用同一份 `emptyTemplateSlots`。
 *
 * 幂等：合并过的文本再跑一次不再变化。围栏 / 注释里的 `##` 不算标题。
 */
export function mergeTemplateSlots(content) {
    const merged = [];
    let lines = String(content ?? '').split(/\r?\n/);
    // 每次把「同一键的第二个小节」搬进模板槽（按文档顺序）；搬动之后重新取一次标题位置。
    for (let guard = 0; guard < 64; guard++) {
        const heads = headingsOf(sectionLines(lines).headingLines);
        const occurrences = new Map();
        heads.forEach((h, i) => {
            if (h.level !== 2)
                return;
            const key = normalizeHeading(h.title);
            if (!MERGE_KEYS.includes(key))
                return;
            const list = occurrences.get(key) ?? [];
            list.push(i);
            occurrences.set(key, list);
        });
        let first = -1;
        let later = -1;
        for (const list of occurrences.values()) {
            if (list.length < 2)
                continue;
            first = list[0];
            later = list[1];
            break;
        }
        if (first < 0 || later < 0)
            break;
        const target = heads[first];
        const duplicate = heads[later];
        const [targetStart, targetEnd] = sectionRange(heads, first, lines.length);
        const [dupStart, dupEnd] = sectionRange(heads, later, lines.length);
        const incoming = trimBlank(lines.slice(dupStart, dupEnd));
        // 先删后面的重复小节（它一定在模板槽之后，不影响前面的行号），再往槽里搬。
        removeLines(lines, duplicate.line - 1, dupEnd);
        const existing = trimBlank(lines.slice(targetStart, targetEnd));
        const link = LINK_KEYS.includes(normalizeHeading(target.title));
        let combined;
        if (link) {
            const seen = new Set();
            combined = [];
            for (const line of [...existing, ...incoming]) {
                const text = line.trim();
                if (!text || seen.has(text))
                    continue;
                seen.add(text);
                combined.push(line);
            }
        }
        else {
            combined = existing.length && incoming.length
                ? [...existing, '', ...incoming]
                : [...existing, ...incoming];
        }
        // 标题下留一个空行，节末再留一个空行（下一个标题由原位置接上）
        lines.splice(targetStart, targetEnd - targetStart, ...(combined.length ? ['', ...combined, ''] : ['']));
        merged.push(duplicate.title);
    }
    // 搬完仍空着的模板内容槽：正文另有内容时整节删掉（Summary / Links 不动）。
    const dropped = [];
    for (let guard = 0; guard < 8; guard++) {
        const text = lines.join('\n');
        // 只在「合并过」或「巡检本来就会报」时删壳：正文没有任何小节的来源笔记里，
        // 纯文本会落在最后一个槽（Quotes）下面 —— 那种情况删壳等于删掉唯一的结构，不动。
        if (!merged.length && !emptyTemplateSlots(text).length)
            break;
        const slot = emptyContentShells(text)[0];
        if (!slot)
            break;
        const heads = headingsOf(sectionLines(lines).headingLines);
        const index = heads.findIndex((h) => h.line === slot.line);
        if (index < 0)
            break;
        const [, end] = sectionRange(heads, index, lines.length);
        removeLines(lines, slot.line - 1, end);
        dropped.push(slot.heading);
    }
    return { text: endDoc(lines.join('\n')), merged, dropped };
}
