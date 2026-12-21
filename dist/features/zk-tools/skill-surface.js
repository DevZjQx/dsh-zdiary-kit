import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORK_DIR } from '../../config/paths.js';
import { S, validateArgs } from '../../lib/tool.js';
const tiers = ['read', 'read_write', 'all'];
const highestFirst = [...tiers].reverse();
const skill = {
    name: 'zdiary', source: 'runtime', provider: 'dsh-zdiary-kit',
    invocation: { modelInvocable: true, userInvocable: false },
    description: '操作 zdiary 知识库前加载：查笔记或核对来源、写笔记或记日记、改链接或切库、维护记忆、做周审或看统计。',
    content: `# zdiary

## 开放工具

调用 \`zdiary_open({ tier: "…" })\`，选能完成任务的最低档。
- \`read\`：查笔记、读原文、找来源。
- \`read_write\`：读写笔记、记日记、改链接、重命名、替换旧笔记或切库。
- \`all\`：全部内置工具；写记忆、周审、看统计用这一档。

## 查阅与写入

- **溯源**：读原文，引用实际路径。
- **写入前**：先用 \`zk_context\` 核对当前库；只在用户明确要求时切库。改已有笔记前，若有 \`WORKFLOW.md\`，先读并按它列清单、等用户确认。其他写入先只读核对受影响的笔记、链接和来源，列出拟改内容。
- **重命名或替换**：用 \`zk_rename\` 或 \`zk_supersede\`，先传 \`dry_run: true\` 查看影响清单，核对后请用户确认，再传 \`dry_run: false\` 执行。

## 记忆与周审

- **写记忆**：用 \`zk_context\` 核对当前库和记忆预算，读原文核对结论、日期和来源路径。直接修改 \`MEMORY.md\` / \`USER.md\` 只用 \`zk_memory_write\`：先以 \`dry_run: true\` 预演，用户确认后以 \`dry_run: false\` 执行，并把预演返回的 \`stamp\` 传给 \`expect_stamp\`。工具不支持的改写交给用户处理。
- **周审**：先运行只读的 \`zk_lint\` 和只读的 \`zk_dream\`，核对来源后等用户裁决。用 \`zk_memory_write\` 的 verify（claim_id、verdict）预演并经用户确认后记录裁决。经用户确认需修改结论时，直接编辑 \`MEMORY.md\` 并检查来源链接。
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
    const supportsOld = typeof tools.resolve === 'function';
    const supportsNew = typeof tools.include === 'function';
    if (typeof tools.get !== 'function' || typeof tools.register !== 'function' ||
        typeof host.on !== 'function' || typeof skills?.register !== 'function' ||
        (!supportsOld && !supportsNew))
        return;
    const get = tools.get.bind(tools);
    const readExisting = (name) => {
        try {
            return get(name);
        }
        catch {
            return undefined;
        }
    };
    const read = ['zk_search', 'zk_query', 'zk_recall', 'zk_walk', 'zk_context'];
    const tierTools = {
        read,
        read_write: [...read, 'zk_use', 'zk_new', 'zk_daily', 'zk_append', 'zk_link', 'zk_supersede', 'zk_rename'],
        all: builtins.map(tool => tool.name),
    };
    const disposers = [];
    const volatile = new Map();
    const loaded = new WeakSet();
    let live = true;
    const dispose = () => { live = false; volatile.clear(); disposeRegistrations(disposers); };
    try {
        for (const name of ['zdiary_open', ...tierTools.all]) {
            if (readExisting(name))
                throw new Error(`${name} 已注册`);
        }
        const tierSchema = S.enum('工具档位', [...tiers]);
        const parameters = S.obj('选择工具档位', { tier: tierSchema }, ['tier']);
        function tierFor(agent, openerReady) {
            if (!live || !agent?.id || !openerReady || !loaded.has(agent))
                return null;
            const dir = markerDir(agent.id);
            const memoryTier = volatile.get(agent.id);
            const tier = highestFirst.find(candidate => candidate === memoryTier || hasMarker(path.join(dir, candidate)));
            return tier ? tierTools[tier] : [];
        }
        // 0.2：DSH 将同一上下文传给本步全部 when，只需读取一次档位。
        const steps = new WeakMap();
        function admitted(ctx) {
            if (!live)
                return null;
            const step = steps.get(ctx);
            if (step !== undefined)
                return step;
            let openerReady = false;
            try {
                openerReady = get('zdiary_open', ctx.agent) === opener;
            }
            catch { /* 拿不到注册表 → 视为未就绪 */ }
            const available = tierFor(ctx.agent, openerReady);
            steps.set(ctx, available);
            return available;
        }
        const opener = {
            name: 'zdiary_open',
            description: '按已加载的 zdiary 技能指引选档，从下一步起开放本会话的知识库工具。',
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
        if (supportsOld) {
            disposers.push(tools.register(opener, { when: ctx => admitted(ctx) !== null }));
            for (const tool of builtins) {
                disposers.push(tools.register(tool, { when: ctx => admitted(ctx)?.includes(tool.name) ?? false }));
            }
        }
        else {
            // 0.3 去掉了 tools.resolve 与 register 的 when，改为 include 一个每次查询时
            // 按 Agent 作用域现读的只读注册表（与官方 AgentToolRegistry 同一条通路）。
            const entries = new Map();
            entries.set(opener.name, opener);
            for (const tool of builtins)
                entries.set(tool.name, tool);
            const scopeAgent = (scope) => {
                if (!scope || typeof scope !== 'object')
                    return undefined;
                const value = scope;
                return value.agent && typeof value.agent === 'object' ? value.agent : value;
            };
            const registry = {
                get(name, scope) {
                    const tool = entries.get(name);
                    if (!tool)
                        return undefined;
                    if (scope === undefined)
                        return tool;
                    const available = tierFor(scopeAgent(scope), true);
                    if (available === null)
                        return undefined;
                    if (name === opener.name)
                        return tool;
                    return available.includes(name) ? tool : undefined;
                },
                getAll(scope) {
                    const all = [...entries.values()];
                    if (scope === undefined)
                        return all;
                    const available = tierFor(scopeAgent(scope), true);
                    if (available === null)
                        return [];
                    return all.filter(tool => tool.name === opener.name || available.includes(tool.name));
                },
            };
            disposers.push(tools.include(registry));
        }
        return { dispose };
    }
    catch (err) {
        dispose();
        console.warn(`[zdiary] 技能优先注册失败，内置工具未开放：${String(err)}`);
    }
}
