/**
 * 会话工作区：这次调用（工具执行 / 提示词装配）到底该看哪个目录。
 *
 * DSH 的会话在创建时带一个验证过的绝对 cwd（SessionHeader.cwd），工具上下文与
 * system-prompt 的装配上下文都带 agent.id（= session id）—— 所以「同一个宿主进程、
 * 多个工作区」也能各看各的，注入和工具看同一份记忆。
 * 拿不到会话（设置页 / CLI / 裸装配没带 agent）时，调用方退回进程工作区。
 */
import path from 'node:path';
/** 取这次调用的会话工作区；没有会话 / 没有 cwd / 宿主报错 → undefined */
export function sessionWorkspace(exec, sessions, workingDirectory) {
    const id = exec?.agent?.id;
    if (!id || !sessions)
        return undefined;
    try {
        const session = sessions.get(id);
        if (!session)
            return undefined;
        // 0.3：会话可以换工作目录，header.cwd 只记录创建时的原项目；优先读生效目录
        let effective;
        try {
            const dir = workingDirectory?.get(session);
            if (typeof dir === 'string' && dir)
                effective = dir;
        }
        catch { /* 没服务 / 读失败 → 退回旧字段 */ }
        const cwd = effective ?? session.header?.cwd;
        return typeof cwd === 'string' && cwd ? path.resolve(cwd) : undefined;
    }
    catch {
        return undefined;
    }
}
