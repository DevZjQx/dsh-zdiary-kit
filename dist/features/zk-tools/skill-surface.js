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
    description: '知识库：查笔记、找来源、写笔记或日记、切库、维护记忆、周审或看统计前加载。',
    content: `# zdiary

调用 \`zdiary_open\`，用 \`tier\` 选工具档位：
- \`read\`：查笔记、找来源。
- \`read_write\`：写笔记、记日记、改链接或切库。
- \`all\`：全部 \`zk_*\` 工具（含写记忆、周审、统计）。

溯源：读原文，引用实际路径。
写入：核对当前库，仅按用户明确要求切库。改旧笔记前，若库里有 \`WORKFLOW.md\`，先读并按它确认范围；其他写入先只读核对受影响的笔记、链接和来源，列出拟改内容。重命名或替换：\`dry_run\` → 核对结果 → 用户确认 → 执行。
写记忆：用 zk_context 查库和预算，读原文核对结论、日期和路径。MEMORY.md / USER.md 只用 zk_memory_write：预演 → 确认 → 带预演的 stamp 作 expect_stamp 写入；不支持的改写交给人。
周审：只读 zk_lint，再只读 zk_dream。报告问题、候选与来源，由人裁决；获准后走写记忆流程。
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
