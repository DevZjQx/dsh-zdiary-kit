import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORK_DIR } from '../../config/paths.js';
import { S, validateArgs } from '../../lib/tool.js';
const tiers = ['read', 'write', 'read_write', 'all'];
const highestFirst = [...tiers].reverse();
const skill = {
    name: 'zdiary', source: 'runtime', provider: 'dsh-zdiary-kit',
    invocation: { modelInvocable: true, userInvocable: false },
    description: '操作 zdiary 知识库前加载：查笔记或核对来源、写笔记或记日记、改链接或切库、维护记忆、做周审或看统计。',
    content: `# zdiary

## 开放工具

调用 \`zdiary_open({ tier: "…" })\`，选能完成任务的最低档（下一步生效）。
- \`read\`：查笔记、读原文、找来源。
- \`write\`：在 read 之上加新建 / 追加 / 双链 / 日记 / 切库 —— 写笔记的常用档。
- \`read_write\`：再加改名、废弃旧笔记。只做整理时才需要。
- \`all\`：全部内置工具；写记忆、周审、看统计用这一档。

## 程序化调用（PTC / run_code）

- **第一轮就开对档**：这轮要写就 \`zdiary_open({ tier: "write" })\`，别让「先查后写」多花一轮。
- **只读并发**：\`Promise.all([...])\` 一次发多个 \`zk_search\` / \`zk_query\` / \`read\`。写调用是串行的，别并发写。
- **循环写**：\`for (const n of notes) { const r = await tools.zk_new({ ...n, on_conflict: "skip" }); console.log(r.path, r.id) }\`。
  \`on_conflict: "skip"\` 撞标题不抛错；\`zk_link\` 目标找不到默认返回 \`ok:false\`，要「失败即停」才传 \`strict: true\`。
- **每轮是新进程**：上一轮的 \`const\` 不在了。要接着用就打印出来，或从 \`r.absPath\` 重新读。
- **只打印需要的字段**：\`path\` / \`id\` / \`sections\` / 告警 \`code\`；别打印整篇正文，中间结果不进对话。
- **一个程序一个阶段**：查 → 写 → 核，别把搜索和大批写入塞进同一个程序。

## 查阅与写入

- **溯源**：读原文，引用实际路径。
- **写入前**：先用 \`zk_context\` 核对当前库；只在用户明确要求时切库。改已有笔记前，若有 \`WORKFLOW.md\`，先读并按它列清单、等用户确认。其他写入先只读核对受影响的笔记、链接和来源，列出拟改内容。
- **重命名或替换**：用 \`zk_rename\` 或 \`zk_supersede\`，先传 \`dry_run: true\` 查看影响清单，核对后请用户确认，再传 \`dry_run: false\` 执行。

## 记忆与周审

- **写记忆**：用 \`zk_context\` 核对当前库和记忆预算，读原文核对结论、日期和来源路径。直接修改 \`MEMORY.md\` / \`USER.md\` 只用 \`zk_memory_write\`：先以 \`dry_run: true\` 预演，用户确认后以 \`dry_run: false\` 执行，并把预演返回的 \`stamp\` 传给 \`expect_stamp\`。工具不支持的改写交给用户处理。
- **周审**：先运行只读的 \`zk_lint\`，再运行只读的 \`zk_dream\`。报告问题、候选和来源，等用户裁决；获准写入记忆后，按上面的写记忆流程执行。
`,
};
export function disposeRegistrations(disposers) {
    while (disposers.length) {
        try {
            disposers.pop()();
        }
        catch { /* 继续撤销剩余的自有注册 */ }
    }
}
/** 各档标记独立，较低档的并发写入不会覆盖较高档。 */
function markerDir(id) {
    return path.join(WORK_DIR, 'tool-tiers', createHash('sha256').update(id).digest('hex'));
}
function hasMarker(file) {
    try {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        return stat?.isFile() === true && stat.size === 0;
    }
    catch {
        return false;
    }
}
export function registerSkillSurface(host, tools, builtins, skills) {
    if (typeof tools.resolve !== 'function' || typeof tools.get !== 'function' ||
        typeof host.on !== 'function' || typeof skills?.register !== 'function')
        return;
    const get = tools.get.bind(tools);
    const read = ['zk_search', 'zk_query', 'zk_recall', 'zk_walk', 'zk_context'];
    const write = [...read, 'zk_use', 'zk_new', 'zk_daily', 'zk_append', 'zk_link'];
    const tierTools = {
        read,
        write,
        read_write: [...write, 'zk_supersede', 'zk_rename'],
        all: builtins.map(tool => tool.name),
    };
    const disposers = [];
    const volatile = new Map();
    const loaded = new WeakSet();
    let live = true;
    const dispose = () => { live = false; volatile.clear(); disposeRegistrations(disposers); };
    try {
        for (const name of ['zdiary_open', ...tierTools.all]) {
            if (get(name))
                throw new Error(`${name} 已注册`);
        }
        const tierSchema = S.enum('工具档位', [...tiers]);
        const parameters = S.obj('选择工具档位', { tier: tierSchema }, ['tier']);
        // DSH 将同一上下文传给本步全部 when，只需读取一次档位。
        const steps = new WeakMap();
        function admitted(ctx) {
            if (!live)
                return null;
            const step = steps.get(ctx);
            if (step !== undefined)
                return step;
            const id = ctx.agent?.id;
            let available = null;
            if (id && loaded.has(ctx.agent) && get('zdiary_open', ctx.agent) === opener) {
                const dir = markerDir(id);
                const memoryTier = volatile.get(id);
                const tier = highestFirst.find(tier => tier === memoryTier || hasMarker(path.join(dir, tier)));
                available = tier ? tierTools[tier] : [];
            }
            steps.set(ctx, available);
            return available;
        }
        const opener = {
            name: 'zdiary_open',
            description: '按已加载的 zdiary 技能指引选档，从下一步起开放本会话的知识库工具。要写笔记直接选 write 档（前档依次包含，最低档够用就好）。',
            parameters,
            output: {
                schema: S.obj('已选择的工具档位', {
                    tier: tierSchema, tools: S.arr('选中的工具', S.str('工具名')), persisted: S.bool('已保存到本地'),
                }, ['tier', 'tools', 'persisted']),
                render(_args, value) {
                    const v = value;
                    return [{ type: 'text', text: `下一步至少可用：${v.tools.join('、')}${v.persisted ? '' : '。本地状态未保存；插件重载后需重新选择。'}` }];
                },
            },
            async execute(args, exec) {
                const issues = validateArgs(parameters, args);
                if (issues.length)
                    throw new Error(`参数不合法：${issues.join('；')}`);
                exec?.signal?.throwIfAborted();
                const agent = exec?.agent;
                const id = agent?.id;
                if (!live || !id)
                    throw new Error('拿不到当前会话 id，或工具已卸载');
                if (!loaded.has(agent))
                    throw new Error('请先用 skill 加载 zdiary');
                const { tier } = args;
                const dir = markerDir(id);
                const file = path.join(dir, tier);
                let persisted = true;
                try {
                    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                    fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
                }
                catch {
                    persisted = hasMarker(file);
                    const previous = volatile.get(id);
                    if (!persisted && (!previous || tiers.indexOf(tier) > tiers.indexOf(previous))) {
                        volatile.set(id, tier);
                    }
                }
                return { tier, tools: [...tierTools[tier]], persisted };
            },
        };
        disposers.push(skills.register(skill));
        // 只认宿主最终提交的成功结果；技能注册、目录发现和用户消息不算加载。
        disposers.push(host.on('tools/result', (exec, result) => {
            if (!live || exec.name !== 'skill' || !exec.agent?.id || exec.signal?.aborted || result.isError)
                return;
            const value = result.value;
            if (value?.name === skill.name && value.provider === skill.provider && value.content === skill.content)
                loaded.add(exec.agent);
        }));
        disposers.push(tools.register(opener, { when: ctx => admitted(ctx) !== null }));
        for (const tool of builtins) {
            disposers.push(tools.register(tool, { when: ctx => admitted(ctx)?.includes(tool.name) ?? false }));
        }
        return { dispose };
    }
    catch (err) {
        dispose();
        console.warn(`[zdiary] 技能优先注册失败，内置工具未开放：${String(err)}`);
    }
}
