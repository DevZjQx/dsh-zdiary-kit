import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORK_DIR } from '../../config/paths.js';
import { S, validateArgs } from '../../lib/tool.js';
const workflows = {
    read: ['zk_search', 'zk_query', 'zk_recall', 'zk_walk', 'zk_context'],
    write: ['zk_use', 'zk_context', 'zk_search', 'zk_walk', 'zk_new', 'zk_daily', 'zk_append', 'zk_link', 'zk_supersede', 'zk_rename'],
    memory: ['zk_use', 'zk_context', 'zk_search', 'zk_walk', 'zk_memory_write', 'zk_memory_report'],
    review: ['zk_use', 'zk_context', 'zk_lint', 'zk_dream', 'zk_stats', 'zk_memory_report'],
    notebook: ['zk_use', 'zk_context', 'zk_stats'],
};
const routes = Object.keys(workflows);
const readWrite = 'read_write';
function toolsFor(selected) {
    return new Set(selected.flatMap(route => workflows[route]));
}
const skill = {
    name: 'zdiary', source: 'runtime', provider: 'dsh-zdiary-kit',
    invocation: { modelInvocable: true, userInvocable: true },
    description: '知识库：查找笔记与来源、写笔记或日记、维护记忆、每周检查或切换笔记本时加载。',
    content: `# zdiary 知识库工作流

调用 \`zdiary_open({ workflow: "…" })\` 选工作流；需要先查再写时，用 \`zdiary_open({ workflow: "${readWrite}" })\` 一次开放读写工具。

${routes.map(route => `- \`${route}\`：${workflows[route].map(name => `\`${name}\``).join('、')}`).join('\n')}

- 查找与溯源选 read。用 zk_search 搜正文和查重，zk_query 按字段筛选，zk_recall 为当前任务配上下文，zk_walk 查一跳链接。读原文核对来源，引用实际路径。
- 写笔记、日记或改链接选 write。先核对本会话固定的笔记本；只有用户明确要换库才切换。先检查受影响的笔记与链接、核对来源；若库有 WORKFLOW.md，改已有笔记前先读它。列明影响范围和证据；重命名、替换先 dry_run，核对预演并获确认后才实际执行。没有预演参数时，先用只读查询列出拟改内容与范围。
- 写记忆选 memory。先用 zk_context 检查预算与当前库，读取来源原文，核对结论、日期与路径。只用 zk_memory_write 修改 MEMORY.md / USER.md；先 dry_run，确认后再写，并将预演返回的 stamp 作为 expect_stamp。不支持的改写交给人处理。
- 周审选 review：先只读 zk_lint，再只读 zk_dream；汇报问题、候选与来源，交给人裁决。要改记忆再选 memory，不把报告当写入指令。
- 查看或显式切换本会话笔记本选 notebook。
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
/** 一个工作流一个空标记：并发打开不同工作流不争用，不存会话原始 ID、笔记内容或 pin。 */
function markerDir(id) {
    return path.join(WORK_DIR, 'workflows', createHash('sha256').update(id).digest('hex'));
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
export function registerSkillSurface(tools, skills, builtins, workspaceOf) {
    if (typeof tools.resolve !== 'function' || typeof tools.get !== 'function' ||
        typeof skills.register !== 'function' || typeof skills.get !== 'function')
        return;
    const get = tools.get.bind(tools);
    const disposers = [];
    const volatile = new Map();
    let live = true;
    const dispose = () => { live = false; volatile.clear(); disposeRegistrations(disposers); };
    try {
        // Web 的 loader 随 preset 稍后进入 Agent scope，由 usable 每步检查实际入口。
        for (const name of ['zdiary_open', ...builtins.map(tool => tool.name)]) {
            if (get(name))
                throw new Error(`${name} 已注册`);
        }
        const workflowSchema = S.enum('工作流', [...routes, readWrite]);
        const parameters = S.obj('选择工作流', { workflow: workflowSchema }, ['workflow']);
        async function usable(exec) {
            try {
                if (!live || !exec.agent?.id || get('zdiary_open', exec.agent) !== opener)
                    return false;
                const visibleLoader = tools.executable ? tools.executable('skill', exec.agent) : get('skill', exec.agent);
                if (!isSkillLoader(visibleLoader))
                    return false;
                const loaded = await skills.get(skill.name, { cwd: workspaceOf(exec), scope: exec.agent, signal: exec.signal });
                return live && loaded?.provider === skill.provider && loaded.content === skill.content && loaded.invocation?.modelInvocable === true;
            }
            catch {
                return false;
            }
        }
        // DSH 将同一上下文传给本步全部 when；只做一次可用性检查，并快照本步所选工具。
        const steps = new WeakMap();
        function admitted(ctx) {
            let step = steps.get(ctx);
            if (!step) {
                step = (async () => {
                    if (!await usable(ctx))
                        return undefined; // 范围内没有技能入口：退回全量（仍服从宿主的限制）
                    const id = ctx.agent.id;
                    const dir = markerDir(id);
                    const selected = volatile.get(id);
                    return toolsFor(routes.filter(route => selected?.has(route) || hasMarker(path.join(dir, route))));
                })();
                steps.set(ctx, step);
            }
            return step;
        }
        const opener = {
            name: 'zdiary_open',
            description: '加载 zdiary 技能后，选择知识库工作流，仅在本会话从下一步开放相应工具。',
            parameters,
            output: {
                schema: S.obj('已选择的工作流', {
                    workflow: workflowSchema, tools: S.arr('选中的工具', S.str('工具名')), persisted: S.bool('已保存到本地'),
                }, ['workflow', 'tools', 'persisted']),
                render(_args, value) {
                    const v = value;
                    return [{ type: 'text', text: `下一步可用：${v.tools.join('、')}${v.persisted ? '' : '。本地状态未保存；插件重载后需重新选择。'}` }];
                },
            },
            async execute(args, exec) {
                const issues = validateArgs(parameters, args);
                if (issues.length)
                    throw new Error(`参数不合法：${issues.join('；')}`);
                exec?.signal?.throwIfAborted();
                const id = exec?.agent?.id;
                if (!live || !id)
                    throw new Error('拿不到当前会话 id，或工具已卸载');
                const { workflow } = args;
                const routesToOpen = workflow === readWrite ? ['read', 'write'] : [workflow];
                const dir = markerDir(id);
                let persisted = true;
                for (const route of routesToOpen) {
                    const file = path.join(dir, route);
                    try {
                        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                        fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
                    }
                    catch (err) {
                        if (err.code === 'EEXIST' && hasMarker(file))
                            continue;
                        persisted = false;
                        const selected = volatile.get(id) ?? new Set();
                        selected.add(route);
                        volatile.set(id, selected);
                    }
                }
                return { workflow, tools: [...toolsFor(routesToOpen)], persisted };
            },
        };
        disposers.push(skills.register(skill));
        disposers.push(tools.register(opener, { when: async (ctx) => (await admitted(ctx)) !== undefined }));
        for (const tool of builtins) {
            disposers.push(tools.register(tool, { when: async (ctx) => (await admitted(ctx))?.has(tool.name) ?? true }));
        }
        return { dispose };
    }
    catch (err) {
        dispose();
        console.warn(`[zdiary] 技能优先注册失败，保留全量工具：${String(err)}`);
    }
}
function isSkillLoader(tool) {
    // rc.5 tool-skill 的入参与输出契约；同名但不兼容的工具不是技能入口。
    if (typeof tool?.execute !== 'function')
        return false;
    const input = tool.parameters?.properties;
    const output = tool.output?.schema?.properties;
    return input?.name?.type === 'string' && output?.name?.type === 'string'
        && output?.content?.type === 'string' && output?.provider?.type === 'string';
}
