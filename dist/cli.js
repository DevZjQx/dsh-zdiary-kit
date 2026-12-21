#!/usr/bin/env node
/**
 * 人也能用的命令行（和 agent 的 zk_* 工具走同一套 lib，不重复实现）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, writeConfig, selectNotebook, isNotebookName, CONFIG_KEYS } from './config/store.js';
import { CFG_FILE } from './config/paths.js';
import { NOTE_KINDS, ensureNotebook, fixGroupConfig, groupOverlapNotes, newNoteDir, structureStatus } from './lib/notebook.js';
import { buildMemoryPayload, formatFileShares } from './lib/memory.js';
import { installZk, sourceLabel } from './lib/install.js';
import { resolveZk, searchNotesDetailed, queryNotes, createNote, readNote, findNote, appendToNote, ensureDailyNote, appendDaily, linkNotes, notebookStats, indexNotebook, indexPolicy, taglessCjkWarning, hasNotebook, localDate, ZkError, allNotes, parseErrorWarnings, indexLagHint, walkFrom, } from './lib/zk.js';
import { formatLintExtras, formatMemoryLinks, formatOneWay, lintNotebook, personaStatus, timelineStatus } from './lib/lint.js';
import { assembleRecall } from './lib/recall.js';
import { entryPointLines, entryPointsOf } from './lib/entry-points.js';
import { archivedCounterparts, describeCounterEntries } from './lib/archive-probe.js';
import { dreamNotebook, STALE_DAYS, verifyMemoryClaim } from './lib/dream.js';
import { isVerificationVerdict, readMemoryVerifications } from './lib/memory-verification.js';
import { correctMemoryClaim } from './lib/memory-correction.js';
import { tidyTags } from './lib/tidy.js';
const HELP = `zk-kit —— dsh-zdiary-kit 的命令行

  zk-kit doctor                       自检：zk / 笔记本 / 模板 / group / 索引
  zk-kit install [版本]                安装内置 zk（默认取配置里的版本）
  zk-kit init [--with-agents] [--with-persona]
                                      建好（或补齐）笔记本；flat 下加 --with-agents 才写 AGENTS.md 模板；--with-persona 写 PERSONA.md 人格模板（缺了才写）
  zk-kit groups [--fix] [--dry-run]  对照配置与 .zk/config.toml 的 group（默认 dry-run；--fix 只改插件建的 paths，写前备份）
  zk-kit persona                     人格状态：PERSONA.md 的用量 / 上限 / 体检（只读）
  zk-kit new --title T [--name 文件名] [--summary 摘要] [--body B] [--tags a,b] [--dir notes] [--type source|concept|entity|pattern]
  zk-kit search [词] [--tags a,b] [--since 日期] [--limit 5] [--json]
  zk-kit recall [词] [--budget 500] [--limit 30] [--tags a,b] [--fit whole|degrade] [--json]
                                      检索 + 按词数预算装配成一段上下文（只读；--fit degrade 时放不下的先降索引行再试一次）
  zk-kit walk <种子> [--direction both|in|out] [--limit 10] [--json]
                                      一跳邻居（按篇反查，不建全图；--limit 是每个方向的上限；种子可为路径 / 精确标题 / id，只读）
  zk-kit read <路径> | --query 词 [--max-chars n] [--json]
  zk-kit daily [--entry 一段] [--date yesterday]
  zk-kit append <路径> --text 一段 [--heading 标题]
  zk-kit link <来源路径> <目标路径或标题>
  zk-kit lint [--stale-days 90] [--links-only] [--include-provenance] [--max 50]
                                      体检：断链 / 孤儿 / 无标签 / 单向链接 / 陈旧 / 重名（只读）
  zk-kit dream [--days N]             晋升材料与记忆依据（只读）
  zk-kit verify <claim-id> --verdict pending|supported|contradicted|insufficient
  zk-kit verify --history            读取复核历史
  zk-kit correct <claim-id> --replacement '- 新结论 (YYYY-MM-DD) [[notes/source]]' [--confirm]
  zk-kit tidy [--fix]                 收掉正文里与 frontmatter 重复的标签段（默认预演；--fix 才落盘，幂等）
  zk-kit query [-- <zk list 参数>]     透传 zk list（--notebook-dir / --format / -x 会被替换掉）
  zk-kit index                        重建索引
  zk-kit notebooks                    列出所有笔记本（* 是当前那个；[flat/layered] 是各自的结构）
  zk-kit notebooks add 名 路径         加一个笔记本（路径空 = <工作区>/zdiary；结构跟当前笔记本一致）
  zk-kit notebooks use 名              切换默认笔记本（新会话生效；自动建好目标笔记本，幂等）
  zk-kit notebooks remove 名           从配置移除一个笔记本（只删配置，磁盘目录与笔记保留；至少留一个；删的是当前那个就自动切到剩下的第一个）
  zk-kit config [get [键]]             看配置（不传键 = 全量；未知键报错）
  zk-kit config set 键=值 [键=值 …]     改配置（只落盘，不建目录；structure 改的是当前笔记本，切完跑 zk-kit init）

除 doctor / help / config set 外，其余子命令加 --json 输出结构化结果。`;
function parse(argv) {
    const out = { pos: [], flags: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--') {
            out.pos.push(...argv.slice(i + 1));
            break;
        }
        if (!a.startsWith('--')) {
            out.pos.push(a);
            continue;
        }
        const eq = a.indexOf('=');
        if (eq > 0) {
            out.flags[a.slice(2, eq)] = a.slice(eq + 1);
            continue;
        }
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
            out.flags[key] = next;
            i++;
        }
        else {
            out.flags[key] = true;
        }
    }
    return out;
}
const str = (v) => (v === true || v === undefined ? '' : String(v));
const list = (v) => str(v).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
const print = (value, asJson) => {
    console.log(asJson || typeof value !== 'string' ? JSON.stringify(value, null, 2) : value);
};
/** 配置值给人看：数组摊平、笔记本表摊成 名=路径 [结构]，其它照原样（`print` 会把非字符串 JSON 化） */
const fmtValue = (v) => {
    if (Array.isArray(v))
        return v.length ? v.join(', ') : '[]';
    if (v && typeof v === 'object') {
        return Object.entries(v)
            .map(([k, val]) => {
            const entry = val;
            if (entry && typeof entry === 'object' && 'path' in entry) {
                return `${k}=${String(entry.path ?? '') || '(默认)'} [${String(entry.structure ?? '')}]`;
            }
            return `${k}=${String(val ?? '') || '(默认)'}`;
        })
            .join(', ');
    }
    return String(v);
};
const KEYS = CONFIG_KEYS;
const isKey = (k) => KEYS.includes(k);
const USAGE_CONFIG = `用法：zk-kit config [get [键]] | zk-kit config set 键=值 [键=值 …]（键：${KEYS.join(' / ')}）`;
const USAGE_NOTEBOOKS = '用法：zk-kit notebooks [add 名 路径 | use 名 | remove 名]';
/** 列出笔记本：解析后的路径 + 各自的结构 + 是不是 zk 笔记本（换笔记本就是换 active，子目录那些是全局的） */
function notebookList(cfg) {
    const names = Object.keys(cfg.notebooks);
    const width = Math.max(7, ...names.map((n) => n.length));
    const lines = [`笔记本 ${names.length} 个（当前 ${cfg.active}）：`];
    for (const name of names) {
        const target = selectNotebook(cfg, name);
        const mark = name === cfg.active ? '*' : ' ';
        lines.push(`${mark} ${name.padEnd(width)}  ${target.notebook} [${target.structure}]${hasNotebook(target) ? '' : '（不是 zk 笔记本 —— 跑 zk-kit init）'}`);
    }
    return lines.join('\n');
}
/**
 * 切换后自动建好目标笔记本（ensureNotebook 幂等，缺了才补）。
 * 失败只告警不改退出码 —— 切换本身已经落盘；返回值拼进人看的那行输出。
 */
async function autoInit(next) {
    try {
        const r = await ensureNotebook(next);
        return r.initialized ? '（已自动建好）' : '';
    }
    catch (err) {
        console.error(`⚠️ 自动初始化失败：${err instanceof Error ? err.message : String(err)} —— 跑 zk-kit init 重试`);
        return '';
    }
}
/** 名字不存在时的报错：顺手把现有的列出来（打错名字不用再跑一次 list） */
function missingNotebook(name, cfg) {
    return new ZkError(`没有这个笔记本：${name || '（空）'}（现有：${Object.keys(cfg.notebooks).join('、')}）`);
}
function noteList(notes) {
    if (!notes.length)
        return '没有匹配的笔记';
    const lines = [`${notes.length} 条：`];
    for (const [i, n] of notes.entries()) {
        const tags = n.tags.length ? ' · ' + n.tags.map((t) => '#' + t).join(' ') : '';
        lines.push(`${i + 1}. ${n.title || n.path}\n   ${n.path} · ${localDate(n.created)}${tags}${n.lead ? '\n   ' + n.lead : ''}`);
    }
    return lines.join('\n');
}
function lintReport(r) {
    const sample = (items) => {
        const head = items.slice(0, 5).map((n) => n.path).join('、');
        return items.length > 5 ? head + ' …' : head;
    };
    const row = (label, total, items) => total === 0 ? `✓ ${label}：0` : `✗ ${label}：${total} 篇 — ${sample(items)}`;
    const lines = [`体检 ${r.notebook}：${r.notes} 篇笔记（陈旧阈值 ${r.staleDays} 天）`];
    lines.push(r.parseErrors.total === 0
        ? '✓ 解析失败：0'
        : `✗ 解析失败：${r.parseErrors.total} 篇 — ` +
            r.parseErrors.items.slice(0, 5).map((e) => `${e.path}（${e.reason}）`).join('、') +
            (r.parseErrors.total > 5 ? ' …' : '') +
            '｜这些笔记没进索引：搜不到，也不进别的项；修好 frontmatter 重跑一次');
    lines.push(row('断链', r.brokenLinks.total, r.brokenLinks.items));
    lines.push(row('孤儿', r.orphans.total, r.orphans.items));
    lines.push(row('无标签', r.tagless.total, r.tagless.items));
    const oneWay = r.oneWayLinks;
    lines.push(formatOneWay(oneWay));
    lines.push(r.stale.total === 0
        ? '✓ 陈旧：0'
        : `✗ 陈旧：${r.stale.total} 篇 — ` + r.stale.items.slice(0, 5).map((s) => `${s.path}（${s.modified}）`).join('、'));
    lines.push(r.duplicateTitles.total === 0
        ? '✓ 重名标题：0'
        : `✗ 重名标题：${r.duplicateTitles.total} 组 — ` + r.duplicateTitles.items.slice(0, 3).map((d) => `「${d.title}」→ ${d.paths.join(' / ')}`).join('；'));
    const memLine = formatMemoryLinks(r.memoryLinks);
    if (memLine)
        lines.push(memLine);
    lines.push(...formatLintExtras(r));
    if (r.similarTitles.completeness === 'partial') {
        lines.push('⚠️ 疑似重复只比较了部分笔记：可能漏报' +
            (r.similarTitles.droppedGroups > 0 ? `（${r.similarTitles.droppedGroups} 组超过 300 篇，只比较了前 300 篇）` : '') +
            (r.completeness === 'partial' ? '（笔记扫描触顶）' : ''));
    }
    if (r.completeness === 'partial')
        lines.push(`⚠️ 笔记数触到扫描上限（${r.scanLimit} 篇）：结果不完整（只会漏报，不会误报）`);
    else if (r.completeness === 'unknown')
        lines.push('⚠️ 扫描结果无法完整解析：下面的数字不能当成全部（可能少报）');
    if (oneWay.completeness === 'partial')
        lines.push('⚠️ 建图笔记载入触到上限：单向链接可能误报（回链边未加载）');
    else if (oneWay.completeness === 'unknown')
        lines.push('⚠️ 无法确认单向链接的边集是否完整（旧版 zk 未给出载入篇数）：可能误报');
    lines.push('（只报告，没有改动任何文件）');
    return lines.join('\n');
}
function tidyReport(r) {
    const skipped = r.skipped > 0 ? `（跳过 ${r.skipped} 篇：文件过大或读不出来）` : '';
    const head = r.dryRun
        ? `预演：${r.notes} 篇可收 / ${r.paragraphs} 段（没改文件）`
        : `已收 ${r.changed} 篇 / ${r.paragraphs} 段`;
    const lines = [`整理正文标签：扫 ${r.scanned} 篇${skipped} — ${head}`];
    if (r.truncated)
        lines.push('⚠️ 笔记数触到扫描上限：结果不完整（只会漏收，不会误收）');
    if (r.notes === 0 && r.drift.length === 0) {
        lines.push('✓ 没有需要收的正文标签段');
        return lines.join('\n');
    }
    for (const item of r.items.slice(0, 20)) {
        lines.push(`  ${item.path}（${item.paragraphs} 段：${item.tags.map((t) => '#' + t).join(' ')}）`);
    }
    if (r.items.length > 20)
        lines.push(`  … 另有 ${r.items.length - 20} 篇`);
    if (r.drift.length > 0) {
        lines.push(`⚠️ 正文标签不在 frontmatter：${r.drift.length} 篇 —— 没动（删段会丢标签，并集会复活旧词）`);
        for (const item of r.drift.slice(0, 5)) {
            lines.push(`  ${item.path}（${item.tags.map((t) => '#' + t).join(' ')}）`);
        }
        if (r.drift.length > 5)
            lines.push(`  … 另有 ${r.drift.length - 5} 篇`);
    }
    if (r.dryRun && r.notes > 0)
        lines.push('确认后加 --fix 落盘（只删标签段与多余空行，不动结论）');
    else if (!r.dryRun && r.notes > 0)
        lines.push('（收完的笔记下次不再出现；索引已标脏，下一次检索自动补）');
    return lines.join('\n');
}
function dreamReport(r) {
    const lines = [
        `做梦：近 ${r.windowDays} 天（自 ${r.since}）— 窗口 ${r.counts.window} 篇（日记 ${r.counts.daily}）· 候选 ${r.counts.candidates} · 拒绝 ${r.counts.rejected} · 未完成 ${r.counts.looseEnds} · 已晋升 ${r.counts.promoted} · 积压 ${r.counts.backlog}`,
    ];
    // 余量按记忆侧总词算：只报内容词等于说「还有 10 词」，而框与提示早就把它吃完了；
    // 人格单独注入、不占记忆预算，所以先从 totalWords 里扣掉，别把它叫成「提示」。
    const memoryTotal = r.memory.totalWords - r.memory.personaWords;
    const promptWords = Math.max(0, memoryTotal - r.memory.words);
    lines.push(`记忆：内容 ${r.memory.words}/${r.memory.budget} 词 + 提示 ${promptWords} = ${memoryTotal} 词（余 ${r.memory.headroom}）` +
        (r.memory.personaWords > 0 ? ` · 人格 ${r.memory.personaWords} 词（单独注入，不计入记忆预算）` : ''));
    if (r.missingId > 0)
        lines.push(`· 稳定 ID：${r.missingId} 篇没有 id — 新笔记自动写入，老笔记只提示、不回填`);
    if (r.retireCandidates.length) {
        lines.push('可考虑退役：');
        for (const c of r.retireCandidates.slice(0, 10)) {
            const when = c.date ? `${c.date}（${c.age} 天）` : '无日期';
            const why = c.reason === 'stale'
                ? `超过 ${STALE_DAYS} 天未复核`
                : c.reason === 'source-superseded' ? '来源已归档' : '来源不存在';
            lines.push(`  · ${c.entry} — ${when} · ${why}`);
        }
    }
    if (r.evidence) {
        const e = r.evidence;
        lines.push(`依据回对：${e.total} 条现行结论 · ${e.unverified} 条没有可回对原话（缺口，写 DREAMS.md 时裁决）`);
        for (const x of e.entries.slice(0, 10)) {
            lines.push(`  · ${x.entry} [${x.verdict}/${x.evidenceStatus}] ${x.claimId}${x.unverified ? '  ⚠ 无原话可回对' : ''}`);
            for (const s of x.sources.slice(0, 3)) {
                const bits = [];
                if (s.urls.length)
                    bits.push('原文 ' + s.urls.join('、'));
                if (s.quotes.length)
                    bits.push('出处 ' + s.quotes.join(' / '));
                if (s.links.length)
                    bits.push('再走一跳 ' + s.links.join('、'));
                lines.push(`      ${s.hop === 2 ? '↳ ' : ''}${s.path}${bits.length ? '：' + bits.join(' · ') : ''}`);
            }
        }
        lines.push('  （只给材料：结论对不对由你对原话裁决，插件不改 MEMORY.md）');
    }
    if (r.newNotes.length) {
        lines.push('晋升候选：');
        for (const [i, n] of r.newNotes.slice(0, 10).entries()) {
            const tags = n.tags.length ? ' · ' + n.tags.map((t) => '#' + t).join(' ') : '';
            const lead = n.lead ? `\n     ${n.lead}` : '';
            const citedBy = n.citedBy.length ? `\n     被引：${n.citedBy.join('、')}` : '';
            const used = n.daysMentioned > 0 ? ` · 日记 ${n.daysMentioned} 天` : '';
            lines.push(`  ${i + 1}. ${n.title || n.path}  [${n.type || '—'} · ${n.authority || '—'}]  ${n.path}${tags} · 被引 ${n.cited}${used}${lead}${citedBy}`);
        }
        if (r.newNotes.length > 10)
            lines.push(`  …还有 ${r.newNotes.length - 10} 篇`);
    }
    if (r.alreadyPromoted.length) {
        lines.push('已在 MEMORY（不再重复提）：');
        for (const n of r.alreadyPromoted.slice(0, 10)) {
            lines.push(`  · ${n.title || n.path}（${n.path}）· ${n.promotedBy === 'link' ? '按链接命中' : '标题出现在条目里'}`);
        }
        if (r.alreadyPromoted.length > 10)
            lines.push(`  …还有 ${r.alreadyPromoted.length - 10} 篇`);
    }
    if (r.backlog.length) {
        lines.push('窗口外仍未晋升（按被引数）：');
        for (const n of r.backlog.slice(0, 10))
            lines.push(`  · ${n.title || n.path}（${n.path}）· 被引 ${n.cited}`);
        if (r.counts.backlog > r.backlog.length)
            lines.push(`  …还有 ${r.counts.backlog - r.backlog.length} 篇`);
    }
    if (r.rejected.length) {
        lines.push('机械拒绝（不进候选）：');
        for (const x of r.rejected.slice(0, 10))
            lines.push(`  · ${x.title || x.path}（${x.path}）：${x.reason}`);
        if (r.rejected.length > 10)
            lines.push(`  …还有 ${r.rejected.length - 10} 篇`);
    }
    if (r.dailyLooseEnds.length) {
        lines.push('未完成（daily）：');
        for (const d of r.dailyLooseEnds.slice(0, 10))
            lines.push(`  · ${d.path}：${d.items.join('；')}`);
    }
    if (r.topCited.length) {
        lines.push('被引用最多：');
        for (const [i, c] of r.topCited.slice(0, 5).entries()) {
            lines.push(`  ${i + 1}. ${c.title || c.path}（${c.path}）· 被引 ${c.cited} 次` +
                (c.daysMentioned > 0 ? ` · 日记 ${c.daysMentioned} 天（最近 ${c.lastMentioned}）` : ''));
        }
    }
    if (!r.newNotes.length && !r.dailyLooseEnds.length && !r.topCited.length)
        lines.push('这个窗口里没有新材料。');
    if (r.completeness === 'partial')
        lines.push(`⚠️ 笔记数触到扫描上限（${r.scanLimit} 篇）：窗口与排名都不完整`);
    else if (r.completeness === 'unknown')
        lines.push('⚠️ 扫描结果无法完整解析：窗口与排名可能不完整');
    if (r.graphSkipped) {
        lines.push(`⚠️ 库超过全图统计上限（${r.graphBudget} 篇），这次没统计入链：被引数与 topCited 是空的，不代表没人引用；可在设置页调整「全图统计上限（篇）」（graphBudgetNotes）`);
    }
    lines.push('（只报告：MEMORY.md / DREAMS.md 由你按 AGENTS.md 写）');
    return lines.join('\n');
}
/** group 路径重叠：config = 配置本身冲突（⚠️），file = config.toml 里已经撞了（✗） */
function overlapLines(st) {
    return groupOverlapNotes(st).map((note) => `${note.level === 'file' ? '✗' : '⚠️'} ${note.text}`);
}
function groupsReport(cfg, st, fixed) {
    if (fixed) {
        if (!fixed.changed) {
            // 有 skip 就不是「没需要修的」—— 是「想修但修不了」，得说清哪一条没改
            const skipped = fixed.updates.filter((update) => update.action === 'skip');
            const lines = [`group 配置：${fixed.notebook} —— ${skipped.length ? '没有写文件' : '没有需要修的（未写文件）'}`];
            for (const update of skipped)
                lines.push(`  · ${update.name}：未改 —— ${update.reason ?? ''}`);
            for (const warning of fixed.warnings)
                lines.push('⚠️ ' + warning);
            return lines.join('\n');
        }
        const lines = [`已修复 group 配置：${fixed.notebook}（备份 ${fixed.backup}）`];
        for (const update of fixed.updates) {
            if (update.action === 'paths') {
                lines.push(`  ✓ ${update.name}：${update.actualPaths?.join('、') ?? '解析不了'} → ${update.expectedPaths.join('、')}`);
            }
            else if (update.action === 'rename') {
                lines.push(`  ✓ ${update.from} → ${update.name}（只改组头，路径与模板不变）`);
            }
            else if (update.action === 'append') {
                lines.push(`  + ${update.name}：追加 ${update.expectedPaths.join('、')}`);
            }
            else {
                lines.push(`  · ${update.name}：未改 —— ${update.reason ?? ''}`);
            }
        }
        lines.push(...overlapLines(st));
        for (const warning of fixed.warnings)
            lines.push('⚠️ ' + warning);
        lines.push('（只改插件建的 group 的 paths / 组头；template / extra / 自定义 group 一字未动）');
        return lines.join('\n');
    }
    const lines = [`group 配置：${cfg.notebook}${st.groupsOk ? '（与配置一致）' : ''}`];
    if (!fs.existsSync(path.join(cfg.notebook, '.zk', 'config.toml'))) {
        lines.push('✗ 还没有 .zk/config.toml —— 先跑 zk-kit init');
        return lines.join('\n');
    }
    for (const group of st.groups) {
        if (!group.present) {
            lines.push(group.conflict
                ? `✗ ${group.name}：缺（路径 ${group.expectedPaths.join('、')} 已被 group "${group.conflict}" 占用）`
                : `✗ ${group.name}：缺（期望 ${group.expectedPaths.join('、')}）`);
        }
        else if (group.duplicate) {
            lines.push(`⚠️ ${group.name}：重复出现，解析不了`);
        }
        else if (!group.pathsOk) {
            lines.push(`⚠️ ${group.name}：期望 ${group.expectedPaths.join('、')}，实际 ${group.actualPaths?.join('、') ?? '解析不了'}` +
                (group.actualPaths === null ? '（可能是多行数组，手动编辑 .zk/config.toml）' : ''));
        }
        else {
            const template = group.templateOk ? '' : ` · template=${group.actualTemplate ?? '（无）'}（配置期望 ${group.expectedTemplate}）`;
            lines.push(`✓ ${group.name}：${group.actualPaths?.join('、')}${template}`);
        }
    }
    lines.push(...overlapLines(st));
    lines.push('（dry-run：不改文件；--fix 只改 dsh-zdiary-kit 建的 group 的 paths，写前备份 .zk/config.toml.bak）');
    return lines.join('\n');
}
async function doctor() {
    const cfg = config();
    const zk = await resolveZk(cfg);
    const rows = [];
    rows.push(`${zk ? '✓' : '✗'} zk：${zk ? `${zk.version}（${zk.source}）${zk.bin}` : '没找到 —— 跑 zk-kit install'}`);
    const exists = hasNotebook(cfg);
    rows.push(`${exists ? '✓' : '✗'} 笔记本：${cfg.notebook}${exists ? '' : '（不是 zk 笔记本 —— 跑 zk-kit init）'}`);
    const template = path.join(cfg.notebook, '.zk', 'templates', 'daily.md');
    rows.push(`${fs.existsSync(template) ? '✓' : '✗'} 日记模板：${template}`);
    const st = structureStatus(cfg);
    for (const group of st.groups) {
        if (!group.present) {
            rows.push(group.conflict
                ? `✗ group ${group.name}：缺（期望 ${group.expectedPaths.join('、')}，已被 group "${group.conflict}" 占用；跑 zk-kit groups --fix）`
                : `✗ group ${group.name}：缺（期望 ${group.expectedPaths.join('、')}；跑 zk-kit groups --fix）`);
        }
        else if (group.duplicate) {
            rows.push(`⚠️ group ${group.name}：重复出现，解析不了 —— 手动检查 .zk/config.toml`);
        }
        else if (!group.pathsOk) {
            rows.push(`⚠️ group ${group.name}：期望 ${group.expectedPaths.join('、')}，实际 ${group.actualPaths?.join('、') ?? '解析不了'}` +
                (group.actualPaths === null ? '（可能是多行数组 —— 手动编辑 .zk/config.toml）' : '（跑 zk-kit groups --fix）'));
        }
        else {
            const templateNote = group.templateOk ? '' : ` · template=${group.actualTemplate ?? '（无）'}`;
            rows.push(`✓ group ${group.name}：${group.actualPaths?.join('、')}${templateNote}`);
        }
    }
    rows.push(...overlapLines(st));
    const structureOk = st.ready && (!st.agents.required || st.agents.present);
    const drift = st.mode === 'flat' && st.extra.length
        ? ` · ⚠️ 盘上有分层目录 ${st.extra.join('、')}：新建笔记会落在 ${cfg.notesDir}/ 根`
        : '';
    rows.push(`${structureOk ? '✓' : '✗'} 结构：${st.mode} · ` +
        (st.ready ? `${st.dirs.length} 个目录齐全` : `缺 ${st.missing.join('、')}（跑 zk-kit init）`) +
        (st.agents.required ? (st.agents.present ? ' · AGENTS.md 就绪' : ' · 缺 AGENTS.md（跑 zk-kit init）') : '') +
        drift);
    if (exists) {
        const timeline = timelineStatus(cfg);
        // 跳过的篇数也点名：不写就等于「这块查过了、没问题」
        const skipped = timeline.skipped > 0 ? `；跳过 ${timeline.skipped} 篇` : '';
        rows.push(timeline.total > 0
            ? `· 时间轴：${timeline.total} 处（${timeline.notes} 篇${skipped}；zk_lint 看详情）`
            : `· 时间轴：0 处${skipped}`);
    }
    const payload = buildMemoryPayload(cfg);
    const present = payload.files.filter((f) => f.present);
    rows.push(present.length === 0
        ? '✓ 记忆：暂未启用（根目录没有 AGENTS.md / USER.md / MEMORY.md）'
        : `${payload.words <= payload.budget ? '✓' : '✗'} 记忆：${payload.words}/${payload.budget} 词（${formatFileShares(payload.files, payload.tocWords)}）` +
            (payload.truncatedWords > 0 ? `，已截断 ${payload.truncatedWords} 词` : '') +
            (payload.retiredWords > 0 ? `，退役省略 ${payload.retiredWords} 词` : ''));
    const c = payload.persona;
    rows.push(c.present
        ? `${c.overBudget ? '⚠️' : '✓'} 人格：正文（含标题）${c.contentWords}/${c.budget} 词（${c.files.filter((f) => f.present).map((f) => `${f.name} ${f.words} 词`).join(' · ')}）` +
            (c.overBudget ? `，超 ${c.overWords} 词（人格不截断）` : '')
        : '· 人格：未启用（根目录没有 PERSONA.md —— 跑 zk-kit init --with-persona）');
    // 缺文件 = 未启用，不值得再用一条 ⚠️ 重复上面那行；旧版 / 占位符才体检
    if (c.present) {
        const personaIssues = personaStatus(cfg).items;
        if (personaIssues.length > 0) {
            rows.push(`⚠️ 人格体检：${personaIssues.map((i) => `${i.file} ${i.detail}`).join('；')}`);
        }
    }
    if (exists) {
        // 记忆在跑、但没有工作约定：默认安装里这是常态（flat 不自动写 AGENTS.md），
        // 代价是「每条结论附来源 / 先 read 核对来源 / 每周整理」这些约定与周提醒全都不生效。
        const hasMemory = fs.existsSync(path.join(cfg.notebook, 'MEMORY.md'));
        const hasAgents = fs.existsSync(path.join(cfg.notebook, 'AGENTS.md'));
        if (hasMemory && !hasAgents) {
            rows.push(`⚠️ 记忆在跑，但缺 AGENTS.md：约定与周提醒未启用 —— 跑 zk-kit init --with-agents（或设置页「写入 AGENTS.md 模板」）`);
        }
    }
    if (zk && exists) {
        try {
            const s = await notebookStats(cfg);
            rows.push(`✓ 索引：${s.notes} 篇笔记 / ${s.tags} 个标签 / 断链 ${s.brokenLinks} / 孤立 ${s.orphans}`);
            // 外部编辑（不经过工具）没有 dirty 标记：靠 db 与目录的 mtime 粗判，只提示不自动重建
            const lag = indexLagHint(cfg);
            if (lag)
                rows.push(`⚠️ 索引可能落后：${lag}`);
            // frontmatter 写坏的笔记不在索引里：zk 只在 stderr 吭一声，不主动收就永远没人知道
            const warnings = [];
            await allNotes(cfg, { warnings });
            const parseErrors = parseErrorWarnings(cfg, warnings);
            if (parseErrors.length > 0) {
                rows.push(`⚠️ 解析失败：${parseErrors.length} 篇 — ` +
                    parseErrors.slice(0, 3).map((e) => `${e.path}（${e.reason}）`).join('、') +
                    '（不在索引里：搜不到，也不进巡检的任何一项）');
            }
        }
        catch (err) {
            rows.push('✗ 索引：' + (err instanceof Error ? err.message : String(err)));
        }
    }
    console.log(rows.join('\n'));
    // ⚠️ 是内容问题（笔记写坏了），不是装坏了 —— 别让它把 doctor 的退出码翻掉；
    // · 是「未启用 / 未配置」（如人格文件缺失）：同样不算装坏
    return rows.every((r) => r.startsWith('✓') || r.startsWith('⚠️') || r.startsWith('·'));
}
async function main() {
    const argv = process.argv.slice(2);
    const cmd = argv[0] ?? 'doctor';
    const raw = argv.slice(1);
    const { pos, flags } = parse(raw);
    const json = flags.json === true;
    const cfg = config();
    switch (cmd) {
        case 'doctor':
        case 'status':
            if (!(await doctor()))
                process.exitCode = 1;
            return;
        case 'install': {
            const version = (str(flags.version) || pos[0] || cfg.zkVersion).replace(/^v/i, '');
            // 与设置页 /install 同一套校验：版本号会进 URL 和缓存文件名
            if (!/^\d+\.\d+\.\d+$/.test(version))
                throw new ZkError('版本号不合法：' + version);
            const result = await installZk(version);
            print(json ? result : `已安装 zk ${result.version} → ${result.path}\n源：${sourceLabel(result.mirror)}（${result.url}）`, json);
            return;
        }
        case 'init': {
            const withAgents = flags['with-agents'] === true || flags['with-agents'] === 'true';
            const withPersona = flags['with-persona'] === true || flags['with-persona'] === 'true';
            const r = await ensureNotebook(cfg, undefined, { withAgents, withPersona });
            print(json ? r : `笔记本 ${r.notebook}（结构 ${cfg.structure}）\n` +
                `初始化：${r.initialized ? '是' : '已是笔记本'} · 目录：${r.dirsCreated.length ? '新建 ' + r.dirsCreated.join('、') : '已齐全'}\n` +
                `模板：${r.templatesWritten.length ? r.templatesWritten.join(' / ') : '已存在'} · group：${r.groupsAdded.length ? r.groupsAdded.join(' / ') : '已存在'} · AGENTS.md：${r.agentsWritten ? '已写入' : (cfg.structure === 'layered' || withAgents ? '已存在' : '未写（flat 要 --with-agents）')} · WORKFLOW.md：${r.workflowWritten ? '已写入' : (cfg.structure === 'layered' ? '已存在' : 'flat 不写')} · 人格：${withPersona ? (r.personaWritten ? '已写 PERSONA.md' : 'PERSONA.md 已存在') : '未写（要 --with-persona）'}` +
                (r.groupWarnings.length ? `\n⚠️ ${r.groupWarnings.join('\n⚠️ ')}` : ''), json);
            return;
        }
        case 'persona': {
            const payload = buildMemoryPayload(cfg);
            const c = payload.persona;
            const issues = personaStatus(cfg);
            if (!json) {
                if (!c.present) {
                    print(`人格：未启用（根目录没有 PERSONA.md）\n写入模板：zk-kit init --with-persona；写入后缺文件 = 未启用、不算错，占位符 {{...}} 由人填。`, false);
                }
                else {
                    const files = c.files.filter((f) => f.present).map((f) => `${f.name} ${f.words} 词`).join(' · ');
                    const lines = [
                        `人格：正文（含标题）${c.contentWords}/${c.budget} 词（${files}）` +
                            (c.overBudget ? ` · 超 ${c.overWords} 词（人格不截断）` : ''),
                        `注入：${c.words} 词${c.noticeWords > 0 ? `（正文 ${c.contentWords} + 提示 ${c.noticeWords}）` : ''} · 记忆段之前、永远注入、不参与截断`,
                        `总量：正文 人格 ${c.contentWords} + 记忆 ${payload.words} = ${c.contentWords + payload.words} 词；记忆载荷 ${payload.totalWords} 词`,
                    ];
                    for (const i of issues.items)
                        lines.push(`⚠️ ${i.file} ${i.detail}`);
                    print(lines.join('\n'), false);
                }
            }
            else {
                print({ persona: c, issues }, true);
            }
            return;
        }
        case 'groups': {
            const fix = flags.fix === true || flags.fix === 'true';
            const dryRun = flags['dry-run'] === true || flags['dry-run'] === 'true';
            if (fix && !dryRun) {
                const result = fixGroupConfig(cfg);
                print(json ? { ...structureStatus(cfg), fix: result } : groupsReport(cfg, structureStatus(cfg), result), json);
                return;
            }
            const st = structureStatus(cfg);
            print(json ? { ...st, dryRun: true } : groupsReport(cfg, st, null), json);
            return;
        }
        case 'new': {
            const title = str(flags.title) || pos[0] || '';
            if (!title)
                throw new ZkError('用法：zk-kit new --title 标题 [--summary 摘要] [--name 文件名] [--body 正文] [--tags a,b] [--dir 目录] [--type 类型]');
            const type = str(flags.type) || undefined;
            if (type && !NOTE_KINDS.includes(type)) {
                throw new ZkError(`--type 只能是：${NOTE_KINDS.join(' / ')}`);
            }
            const tags = [...new Set([...cfg.defaultTags, ...list(flags.tags)]
                    .map((t) => t.trim().replace(/^#+/, ''))
                    .filter(Boolean))];
            const body = str(flags.body);
            const created = await createNote(cfg, {
                title,
                name: str(flags.name) || undefined,
                summary: str(flags.summary) || undefined,
                content: body,
                dir: newNoteDir(cfg, { dir: str(flags.dir) || undefined, type }),
                type,
                tags,
            });
            const archived = created.archived;
            print(json ? { ...created, tags } : `已创建 ${created.path}${tags.length ? ' · ' + tags.map((t) => '#' + t).join(' ') : ''}`, json);
            if (created.summaryWarning)
                console.error('⚠️ ' + created.summaryWarning);
            const tagWarning = taglessCjkWarning(title, body, tags);
            if (tagWarning)
                console.error('⚠️ ' + tagWarning);
            for (const hit of created.tagHints) {
                console.error(`⚠️ 标签近义：${hit.kind === 'case' ? '大小写变体' : '近义'}：#${hit.input} ≈ #${hit.tag}（${hit.count} 篇）—— 要统一就改这一篇的 tags`);
            }
            for (const hit of archived) {
                console.error(`⚠️ 归档里有同名旧结论：${hit.path}${hit.reason ? `（废弃原因：${hit.reason}）` : '（没有记录废弃原因）'} —— 先读它，确认不是同一个结论再复用标题`);
            }
            return;
        }
        case 'search': {
            const query = pos[0] || str(flags.query) || undefined;
            const result = await searchNotesDetailed(cfg, {
                query,
                tags: list(flags.tags),
                since: str(flags.since) || undefined,
                limit: Number(str(flags.limit)) || 10,
                // R1：有 query 且没给 --sort 时保住 FTS 相关性顺序
                sort: str(flags.sort) || (query ? 'relevance' : 'created-desc'),
            });
            const how = result.matchStrategy === 'mixed'
                ? '\n（中文查询：全文 + 子串合并，已补上全文索引漏掉的）'
                : result.matchStrategy === 'regex' ? '\n（全文无结果，已退回子串匹配）' : '';
            // 与 zk_search 同口径：MEMORY 入口 + 死胡同提醒（都是零子进程的本地读），措辞共用一份
            const entryPoints = entryPointsOf(cfg, result.notes, { query });
            const entryLines = entryPointLines(entryPoints.points, { truncated: entryPoints.truncated });
            const counters = describeCounterEntries(archivedCounterparts(cfg, result.notes, { query }), { zeroHit: !result.notes.length });
            const counterLines = counters ? '\n\n' + counters : '';
            print(json ? result.notes : noteList(result.notes) + how + entryLines + counterLines, json);
            return;
        }
        case 'recall': {
            await ensureNotebook(cfg);
            const r = await assembleRecall(cfg, {
                query: pos[0] || str(flags.query) || undefined,
                tags: list(flags.tags),
                since: str(flags.since) || undefined,
                until: str(flags.until) || undefined,
                limit: Number(str(flags.limit)) || undefined,
                budget: Number(str(flags.budget)) || undefined,
                // 与 zk_recall 工具同口径：只认 degrade（whole 是缺省行为，不传等价）
                fit: str(flags.fit) === 'degrade' ? 'degrade' : undefined,
            });
            const kept = r.notes.filter((n) => n.included).length;
            const counters = describeCounterEntries({ entries: r.counterEntries, truncated: r.counterEntriesTruncated }, { zeroHit: !r.notes.length });
            // 入口块放不进预算时（entryPointsInText === false）在正文外补回来：与工具同口径，不静默丢
            const entries = entryPointLines(r.entryPoints, { truncated: r.entryPointsTruncated, skipQuery: r.entryPointsInText });
            // 命中却全被预算挡下 ≠ 没有匹配：别把「装不下」说成「库里没有」
            const body = r.text || (r.notes.length
                ? `命中 ${r.notes.length} 篇，但都放不进 ${r.budget} 词预算（--json 的 notes[].reason 说明每条为什么被挡）`
                : '没有匹配的笔记');
            print(json ? r : body +
                `\n\n（${r.used}/${r.budget} 词 · 收录 ${kept}/${r.notes.length} 篇）` +
                // 与工具 render 同口径：降级是显式状态，不是静默截断（只在 --fit degrade 且真降了级时出现）
                (r.degraded ? `\n（${r.degraded} 条只列了索引行（resolution=line），全文用原生 read 取回）` : '') +
                entries + (counters ? '\n\n' + counters : ''), json);
            return;
        }
        case 'walk': {
            const seed = pos[0] || str(flags.path);
            if (!seed)
                throw new ZkError('用法：zk-kit walk <路径 / 精确标题 / id> [--direction both|in|out] [--limit 10]');
            await ensureNotebook(cfg);
            const direction = (str(flags.direction) || 'both');
            if (!['both', 'in', 'out'].includes(direction))
                throw new ZkError(`方向只能是 both / in / out：${direction}`);
            const r = await walkFrom(cfg, {
                seed,
                direction,
                limit: Number(str(flags.limit)) || undefined,
                includeArchived: flags.include_archived === true,
            });
            if (json) {
                print(r, true);
                return;
            }
            if (!r.seed) {
                print(`没找到种子笔记：${seed}\n要写路径，或精确标题 / id；不精确匹配时不猜`, false);
                return;
            }
            const head = `${r.notes.length} 篇 1 跳邻居（种子 ${r.seed.path}）`;
            const lines = r.notes.map((n) => {
                const why = n.linkLine ? `\n   〔${n.section || '无小节'}〕 ${n.linkLine}` : '';
                return `${n.relation === 'in' ? '←' : '→'} ${n.path}  ${n.title}${why}`;
            });
            print([head, ...lines, r.truncated ? '（邻居没列全：触到 limit）' : ''].filter(Boolean).join('\n'), false);
            return;
        }
        case 'read': {
            const target = str(flags.query) ? '' : (pos[0] ?? '');
            if (!target && !flags.query)
                throw new ZkError('用法：zk-kit read <路径> 或 zk-kit read --query 搜索词');
            const doc = target ? await readNote(cfg, target) : await findNote(cfg, str(flags.query));
            if (!doc)
                throw new ZkError('没找到这篇笔记');
            const limit = Number(str(flags.maxChars)) || cfg.maxReadChars;
            const content = doc.content.length > limit ? doc.content.slice(0, limit) + '\n\n…（已截断）' : doc.content;
            print(json ? { ...doc, content } : `# ${doc.title}\n${doc.path}\n\n${content}`, json);
            return;
        }
        case 'daily': {
            const daily = await ensureDailyNote(cfg, { date: str(flags.date) || undefined });
            if (str(flags.entry))
                appendDaily(cfg, daily.path, str(flags.entry));
            print(json ? daily : `日记 ${daily.created ? '已新建' : '已存在'}：${daily.path}${str(flags.entry) ? '（已追加一段）' : ''}`, json);
            return;
        }
        case 'append': {
            const p = pos[0];
            if (!p || !str(flags.text))
                throw new ZkError('用法：zk-kit append <路径> --text 一段');
            const r = appendToNote(cfg, p, str(flags.text), { heading: str(flags.heading) || undefined });
            print(json ? r : `已追加 → ${r.path}（${r.bytes} 字节）`, json);
            return;
        }
        case 'link': {
            const [from, to] = [pos[0], pos[1]];
            if (!from || !to)
                throw new ZkError('用法：zk-kit link <来源路径> <目标路径或标题>');
            const r = await linkNotes(cfg, from, to);
            print(json ? r : `${r.from} → ${r.link}${r.added ? '（已添加）' : '（已存在）'}`, json);
            return;
        }
        case 'lint': {
            await ensureNotebook(cfg);
            const r = await lintNotebook(cfg, {
                staleDays: Number(str(flags['stale-days'])) || 90,
                linksOnly: flags['links-only'] === true || flags['links-only'] === 'true',
                includeProvenance: flags['include-provenance'] === true || flags['include-provenance'] === 'true',
                oneWayMax: Number(str(flags['max'])) || undefined,
            });
            print(json ? r : lintReport(r), json);
            return;
        }
        case 'dream': {
            await ensureNotebook(cfg);
            // 没给 --days 就不传：窗口要跟着 DREAMS.md 的「上次做梦」走，别在这里钉死 7 天
            const days = Number(str(flags.days));
            const r = await dreamNotebook(cfg, Number.isFinite(days) && days > 0 ? { days } : {});
            print(json ? r : dreamReport(r), json);
            return;
        }
        case 'verify': {
            if (flags.history === true) {
                print(readMemoryVerifications(cfg), json);
                return;
            }
            const verdict = str(flags.verdict);
            if (!pos[0] || !isVerificationVerdict(verdict))
                throw new ZkError('用法：zk-kit verify <claim-id> --verdict pending|supported|contradicted|insufficient');
            print(await verifyMemoryClaim(cfg, pos[0], verdict), json);
            return;
        }
        case 'correct': {
            if (!pos[0] || !str(flags.replacement))
                throw new ZkError('用法：zk-kit correct <claim-id> --replacement <条目> [--confirm]');
            print(await correctMemoryClaim(cfg, { claimId: pos[0], replacement: str(flags.replacement), confirm: flags.confirm === true, expectStamp: str(flags['expect-stamp']) || undefined }), json);
            return;
        }
        case 'tidy': {
            await ensureNotebook(cfg);
            const fix = flags.fix === true || flags.fix === 'true';
            const r = await tidyTags(cfg, { dryRun: !fix });
            print(json ? r : tidyReport(r), json);
            return;
        }
        case 'query': {
            await ensureNotebook(cfg);
            // 透传不给 parse() 处理：-- 之后的参数要原样交给 zk
            const notes = await queryNotes(cfg, raw.filter((a) => a !== '--'));
            print(json ? notes : noteList(notes), json);
            return;
        }
        case 'index': {
            // 显式重建：别的进程在建就等它（等满 waitMs），不另起第二个 zk index
            await indexNotebook(cfg, undefined, { lockWaitMs: indexPolicy.waitMs });
            print(json ? { ok: true } : '✓ 索引已重建', json);
            return;
        }
        case 'notebooks': {
            const sub = pos[0] ?? 'list';
            if (sub === 'list') {
                const items = Object.keys(cfg.notebooks).map((name) => {
                    const target = selectNotebook(cfg, name);
                    return { name, path: target.notebook, structure: target.structure, initialized: hasNotebook(target) };
                });
                print(json ? { active: cfg.active, notebooks: items } : notebookList(cfg), json);
                return;
            }
            if (sub === 'add') {
                const name = pos[1] ?? '';
                const p = pos.slice(2).join(' ');
                if (!isNotebookName(name)) {
                    throw new ZkError(`笔记本名字不合法：${name || '（空）'}（只接受字母、数字、_ 与 -，1-32 字符）\n${USAGE_NOTEBOOKS}`);
                }
                // 新笔记本结构跟当前那个一致（以前结构是全局的，这就是它的迁移语义）
                const next = writeConfig({ notebooks: { ...cfg.notebooks, [name]: { path: p, structure: cfg.structure } } });
                const target = selectNotebook(next, name);
                if (!hasNotebook(target))
                    console.error(`⚠️ ${target.notebook} 还不是 zk 笔记本 —— 切过去（zk-kit notebooks use ${name}）会自动建好`);
                const tail = next.active === name ? '' : `（当前还是 ${next.active}）`;
                print(json ? { name, notebook: target.notebook, structure: target.structure } : `已新增笔记本 ${name} → ${target.notebook}（结构 ${target.structure}）${tail}`, json);
                return;
            }
            if (sub === 'use') {
                const name = pos[1] ?? '';
                if (!(name in cfg.notebooks))
                    throw missingNotebook(name, cfg);
                const next = writeConfig({ active: name });
                // 切换即就绪：ensureNotebook 幂等，缺了才补；失败只告警（配置已经落盘）
                const tail = await autoInit(next);
                print(json ? { active: next.active, notebook: next.notebook } : `默认笔记本 → ${next.active}（${next.notebook}）${tail}\n（只影响新会话；已经跑着的会话用 zk_use 跟随）`, json);
                return;
            }
            if (sub === 'remove') {
                const name = pos[1] ?? '';
                if (!(name in cfg.notebooks))
                    throw missingNotebook(name, cfg);
                const map = { ...cfg.notebooks };
                delete map[name];
                const rest = Object.keys(map);
                if (!rest.length)
                    throw new ZkError('至少要留一个笔记本');
                const patch = { notebooks: map };
                const switched = cfg.active === name;
                if (switched)
                    patch.active = rest[0];
                const next = writeConfig(patch);
                const tail = switched ? await autoInit(next) : '';
                print(json ? { removed: name, active: next.active, diskKept: true } : `已从配置移除笔记本 ${name}（当前 ${next.active}）· 磁盘目录与笔记保留${tail}`, json);
                return;
            }
            throw new ZkError(USAGE_NOTEBOOKS);
        }
        case 'config': {
            const sub = pos[0] ?? 'get';
            if (sub === 'get') {
                const key = pos[1] ?? '';
                if (!key) {
                    const lines = KEYS.map((k) => `${k} = ${fmtValue(cfg[k])}`);
                    lines.push('', `配置：${CFG_FILE}`);
                    print(json ? cfg : lines.join('\n'), json);
                    return;
                }
                if (!isKey(key))
                    throw new ZkError(`没有配置项 ${key} —— ${USAGE_CONFIG}`);
                print(json ? { [key]: cfg[key] } : fmtValue(cfg[key]), json);
                return;
            }
            if (sub === 'set') {
                const patch = {};
                for (const item of pos.slice(1)) {
                    const at = item.indexOf('=');
                    const key = at > 0 ? item.slice(0, at) : '';
                    if (!key)
                        throw new ZkError(USAGE_CONFIG);
                    // 派生键有专门语义，单键赋值只会造出第二种真相 —— 直接拦下并指路
                    if (key === 'notebook') {
                        throw new ZkError('notebook 是派生值（= notebooks[active] 解析后），不落盘也不可写 —— 改路径：zk-kit notebooks add 名 路径；切换：zk-kit notebooks use 名');
                    }
                    if (key === 'notebooks') {
                        throw new ZkError('notebooks 是整体映射，不接受单键赋值 —— 用 zk-kit notebooks add / use / remove 管理');
                    }
                    if (!isKey(key))
                        throw new ZkError(USAGE_CONFIG);
                    patch[key] = item.slice(at + 1);
                }
                if (!Object.keys(patch).length)
                    throw new ZkError(USAGE_CONFIG);
                const next = writeConfig(patch);
                const touched = Object.keys(patch).filter(isKey);
                console.log(touched.map((k) => `${k} = ${fmtValue(next[k])}`).join('\n'));
                // 归一化会把不合法值悄悄换成安全值（例：structure=xyz → flat），不回显就等于命令"成功了但没生效"
                const normalized = touched.filter((k) => fmtValue(next[k]) !== String(patch[k]).trim());
                if (normalized.length) {
                    console.error('⚠️ 归一化：' + normalized.map((k) => `${k} 写入 "${String(patch[k])}" → 实际 "${fmtValue(next[k])}"`).join('；'));
                }
                // 与设置页同一套告警：只保存配置不自动建目录，切结构后要显式 init
                const warn = [];
                if (next.zkPath && !fs.existsSync(next.zkPath))
                    warn.push('zk 路径不存在：' + next.zkPath);
                if (!hasNotebook(next)) {
                    warn.push('这个目录还不是 zk 笔记本 —— 跑 zk-kit init');
                }
                else {
                    const st = structureStatus(next);
                    if (st.missing.length)
                        warn.push(`结构是 ${st.mode}，但还缺目录：${st.missing.join('、')} —— 跑 zk-kit init`);
                    if (st.agents.required && !st.agents.present)
                        warn.push('layered 结构缺 AGENTS.md —— 跑 zk-kit init');
                }
                for (const line of warn)
                    console.error('⚠️ ' + line);
                return;
            }
            throw new ZkError(USAGE_CONFIG);
        }
        case 'help':
        case '--help':
        case '-h':
            console.log(HELP);
            return;
        default:
            throw new ZkError(`不认识的命令：${cmd}（zk-kit help 看用法）`);
    }
}
main().catch((err) => {
    const msg = err instanceof ZkError && err.hint ? `${err.message}\n提示：${err.hint}` : err instanceof Error ? err.message : String(err);
    console.error('✗ ' + msg);
    process.exitCode = 1;
});
