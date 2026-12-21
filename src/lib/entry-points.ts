// Core owns selection; DSH renders the entry points in Chinese.
import type { EntryPoint } from '../../node_modules/zk-kit-core/dist/lib/entry-points.js'
export * from '../../node_modules/zk-kit-core/dist/lib/entry-points.js'

export function entryPointLines(
  points: EntryPoint[] | undefined,
  opts: { truncated?: boolean; skipQuery?: boolean } = {},
): string {
  if (!points?.length) return ''
  // 两种来源分开写：`query` 是「你的查询在 MEMORY 里有对应结论」，来源可能不在本批结果里；
  // `result` 只是本批结果的注解。混在一起写，agent 会以为两件事一样。
  const query = opts.skipQuery ? [] : points.filter((p) => p.via === 'query')
  const result = points.filter((p) => p.via !== 'query')
  if (!query.length && !result.length) return ''
  const where = (p: EntryPoint): string => p.resolved
    ? p.path
    : `[[${p.title}]]（不在本批结果里：用 zk_walk 走进去）`
  const block = (title: string, list: EntryPoint[]): string => title +
    list.map((p) => `· ${p.entry} → ${where(p)}`).join('\n') + '\n'
  return '\n\n' +
    (query.length ? block('MEMORY 里与查询相关的入口（来源不必在本批结果里）：\n', query) : '') +
    (result.length ? block('已晋升结论的入口（MEMORY.md 指向本批结果）：\n', result) : '') +
    (opts.truncated ? '（只回前 5 条：还有更多入口没列）' : '')
}
