/**
 * 集成测试：真的起 zk 进程、真的读写文件。
 *
 *   ZK_BIN=/path/to/zk bun test
 *
 * 没装 zk 时自动跳过（配置归一化不依赖 zk，照常跑）。
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-test-'))
process.env.DSH_HOME = home
// 默认笔记本跟着工作区走（不是 DSH_HOME），测试里钉死，别让 cwd 决定结果
process.env.DSH_WORKSPACE = home

const zkBin = process.env.ZK_BIN ?? 'zk'
const notebook = path.join(home, 'notebook')

const store = await import('../src/config/store.ts')
const session = await import('../src/config/session.ts')
const zk = await import('../src/lib/zk.ts')
const memory = await import('../src/lib/memory.ts')
const memoryFormat = await import('../src/lib/memory-format.ts')
const notebookLib = await import('../src/lib/notebook.ts')
const agentsTpl = await import('../src/lib/agents-template.ts')
const notebookConfig = await import('../src/lib/notebook-config.ts')
const lintLib = await import('../src/lib/lint.ts')
const batchPlanLib = await import('../src/lib/batch-plan.ts')
const sectionsLib = await import('../src/lib/sections.ts')
const dreamLib = await import('../src/lib/dream.ts')
const toolsFeature = await import('../src/features/zk-tools/feature.ts')
const settingsFeature = await import('../src/features/settings/feature.ts')
const workspaceLib = await import('../src/lib/workspace.ts')
const toolLib = await import('../src/lib/tool.ts')
const aliasLib = await import('../src/lib/alias.ts')
const fm = await import('../src/lib/frontmatter.ts')
const installLib = await import('../src/lib/install.ts')
const readonlyFeature = await import('../src/features/readonly/feature.ts')
const readonlyHtml = await import('../src/features/readonly/html.ts')
const timelineLib = await import('../src/lib/timeline.ts')
const similarLib = await import('../src/lib/similar.ts')
const execLib = await import('../src/lib/exec.ts')
const recallLib = await import('../src/lib/recall.ts')
const entryPointsLib = await import('../src/lib/entry-points.ts')
const archiveProbe = await import('../src/lib/archive-probe.ts')
const usageLib = await import('../src/lib/usage.ts')
const edgeContext = await import('../src/lib/edge-context.ts')
const wikilinkLib = await import('../src/lib/wikilink.ts')
const fenceLib = await import('../src/lib/fence.ts')
const bodyTagsLib = await import('../src/lib/body-tags.ts')
const tidyLib = await import('../src/lib/tidy.ts')
const memoryWriteLib = await import('../src/lib/memory-write.ts')
const recallSignalLib = await import('../src/lib/recall-signal.ts')
const memoryReportLib = await import('../src/lib/memory-report.ts')
const evidenceLib = await import('../src/lib/evidence.ts')

store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
const cfg = store.config()

const personaTpl = await import('../src/lib/persona-template.ts')
const metaLib = await import('../src/lib/meta.ts')

const available = (await zk.versionOf(zkBin)) !== null
const it = available ? test : test.skip

// 跳过 ≠ 通过：直接 `bun test` 又没 zk 时，必须留下一条红的，否则「全绿」是假的。
if (!available) {
  test('zk 不可用（集成测试已全部跳过）', () => {
    throw new Error(`找不到 zk：${zkBin}。给 ZK_BIN=/path/to/zk，或用 bun run test（按插件顺序解析）`)
  })
}

/** 宿主按无损 JSON 快照校验工具输出：undefined / 函数 / 非有限数都会让整次调用报 invalid output */
function lossyPaths(value: unknown, at = 'value'): string[] {
  if (value === undefined) return [at]
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return [at]
  if (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))) return [at]
  if (Array.isArray(value)) return value.flatMap((item, i) => lossyPaths(item, `${at}[${i}]`))
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => lossyPaths(item, `${at}.${key}`))
  }
  return []
}

/**
 * 返回值里有没有 output schema 没声明的 key。
 * schema 一律 additionalProperties: false —— 多一个 key，宿主一开始校验就是整次 invalid output，
 * 而 render 与测试都只看字段值，抓不到这种漂移。
 */
function undeclaredKeys(value: unknown, schema: Record<string, unknown>, at = 'value'): string[] {
  if (Array.isArray(value)) {
    const items = schema.items as Record<string, unknown> | undefined
    return items ? value.flatMap((item, i) => undeclaredKeys(item, items, `${at}[${i}]`)) : []
  }
  if (!value || typeof value !== 'object') return []
  if (schema.type !== 'object') return []
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
    if (!(key in props)) return [`${at}.${key}`]
    return undeclaredKeys(item, props[key], `${at}.${key}`)
  })
}

afterAll(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* 临时目录，删不掉也无所谓 */ }
})

describe('技能优先的宿主注册', () => {
  const names = toolsFeature.buildTools().map(tool => tool.name).sort()
  const signal = new AbortController().signal
  type Tool = import('../src/lib/dsh.ts').ToolDefinitionLike
  type When = import('../src/lib/dsh.ts').ToolRegistrationOptionsLike['when']
  type Skill = import('../src/lib/dsh.ts').SkillRegistrationLike
  type Agent = { id?: string }
  type ResultListener = Parameters<NonNullable<import('../src/lib/dsh.ts').PluginContext['on']>>[1]
  async function mount(opts: { old?: boolean; noSkills?: boolean; failOnce?: string; collision?: Tool } = {}) {
    const plugin = (await import('../src/app/plugin.ts')).default
    const registry = new Map<string, { tool: Tool; when?: When }>()
    if (opts.collision) registry.set(opts.collision.name, { tool: opts.collision })
    const get = (name: string) => registry.get(name)?.tool
    const resolve = async (agent: Agent) => {
      const ctx = { agent, signal }
      const admitted = new Map<string, Tool>()
      for (const [name, { tool, when }] of registry) {
        if (!when || await when(ctx)) admitted.set(name, tool)
      }
      return { get: (name: string) => registry.get(name)?.tool === admitted.get(name) ? admitted.get(name) : undefined,
        names: () => [...admitted.keys()].filter(name => registry.get(name)?.tool === admitted.get(name)).sort() }
    }
    let failOnce = opts.failOnce
    const tools = { get, resolve: opts.old ? undefined : resolve,
      register(tool: Tool, options?: { when?: When }) {
        if (tool.name === failOnce) { failOnce = undefined; throw new Error('模拟注册失败') }
        if (registry.has(tool.name)) throw new Error('同名工具')
        registry.set(tool.name, { tool, when: options?.when })
        return () => { if (registry.get(tool.name)?.tool === tool) registry.delete(tool.name) }
      },
    }
    let loaded: Skill | undefined
    const skills = {
      register(skill: Skill) {
        loaded = skill
        return () => { if (loaded === skill) loaded = undefined }
      },
      async get() { return loaded },
    }
    const disposers: Array<() => void> = []
    const services = { tools, skills: opts.noSkills ? undefined : skills }
    let listener: ResultListener | undefined
    plugin.apply({ get: (name) => services[name as keyof typeof services], on(event, fn) {
      expect(event).toBe('tools/result')
      listener = fn
      return () => { listener = undefined }
    }, effect: (fn) => {
      const dispose = fn(); if (dispose) disposers.push(dispose)
    } } as import('../src/lib/dsh.ts').PluginContext)
    return { get, resolve, skills, result: (...args: Parameters<ResultListener>) => listener?.(...args),
      load(agent: Agent) { listener?.({ name: 'skill', agent, signal }, { isError: false, value: loaded }) },
      close() { for (const dispose of disposers.reverse()) dispose() } }
  }

  test('默认全量；开关只在加载时读取，开启后缺宿主能力不开放内置工具', async () => {
    expect(store.normalizeConfig({}).skillFirst).toBe(false)
    expect(store.normalizeConfig({ skillFirst: 'yes' }).skillFirst).toBe(false)
    expect(store.normalizeConfig({ skillFirst: 'true' }).skillFirst).toBe(true)
    const agent = { id: 'default-host' }
    const off = await mount()
    try {
      expect(store.writeConfig({ skillFirst: true }).skillFirst).toBe(true)
      expect((await off.resolve(agent)).names()).toEqual(names)
      for (const opts of [{ old: true }, { noSkills: true }]) {
        const host = await mount(opts)
        try {
          expect((await host.resolve(agent)).names()).toEqual([])
          expect(host.get('zdiary_open')).toBeUndefined()
        } finally { host.close() }
      }
    } finally { off.close(); store.writeConfig({ skillFirst: false }) }
  })

  test('只有宿主确认成功加载本插件的技能后才能选档，旧工作流标记不恢复', async () => {
    store.writeConfig({ skillFirst: true })
    const host = await mount()
    const agent = { id: 'skill-first-load-gate' }
    try {
      const { createHash } = await import('node:crypto')
      const { WORK_DIR } = await import('../src/config/paths.ts')
      const legacy = path.join(WORK_DIR, 'workflows', createHash('sha256').update(agent.id).digest('hex'))
      fs.mkdirSync(legacy, { recursive: true })
      fs.writeFileSync(path.join(legacy, 'read'), '')
      fs.writeFileSync(path.join(legacy, 'write'), '')
      const before = await host.resolve(agent)
      const open = host.get('zdiary_open')!
      const value = await host.skills.get()
      const exec = { name: 'skill', agent, signal }
      for (const [call, result] of [
        [exec, { isError: true, value }],
        [exec, { isError: false, value: { ...value, content: 'foreign' } }],
        [exec, { isError: false, value: { ...value, provider: 'foreign' } }],
        [{ ...exec, name: 'other_tool' }, { isError: false, value }],
      ] as const) {
        host.result(call, result)
        expect((await host.resolve(agent)).names()).toEqual([])
      }
      await expect(open.execute({ tier: 'read' }, exec)).rejects.toThrow('请先用 skill 加载 zdiary')
      expect(open.description).not.toMatch(/read|周审|记日记/)
      expect(value?.content).toMatch(/^- `read_write`：.*写笔记/m)
      host.load(agent)
      expect(before.names()).toEqual([])
      expect((await host.resolve(agent)).names()).toEqual(['zdiary_open'])
      expect(open.parameters).toMatchObject({ properties: { tier: { enum: ['read', 'read_write', 'all'] } }, required: ['tier'] })
      await expect(open.execute({ workflow: 'read' }, { agent, signal })).rejects.toThrow('参数不合法')
      await open.execute({ tier: 'read' }, { agent, signal })
      expect((await host.resolve(agent)).names()).toEqual(['zdiary_open', 'zk_context', 'zk_query', 'zk_recall', 'zk_search', 'zk_walk'])
    } finally { host.close(); store.writeConfig({ skillFirst: false }) }
  })

  test('档位下一步升级、会话隔离、继续使用原工具契约与笔记本 pin、重载后恢复', async () => {
    const agent = { id: 'skill-first-main' }
    const other = { id: 'skill-first-other' }
    store.writeConfig({ skillFirst: true })
    const host = await mount()
    try {
      host.load(agent)
      const first = await host.resolve(agent)
      expect(first.names()).toEqual(['zdiary_open'])
      const skill = await host.skills.get()
      expect(skill?.content).toMatch(/周审.*只读.*`zk_lint`.*只读.*`zk_dream`/)
      expect(skill?.content).toMatch(/写记忆.*只用 `zk_memory_write`.*`stamp`.*`expect_stamp`/)
      const open = first.get('zdiary_open')!
      await expect(open.execute({ tier: '__proto__' }, { agent, signal })).rejects.toThrow('参数不合法')
      await expect(open.execute({ tier: 'read', tool: 'zk_new' }, { agent, signal })).rejects.toThrow('参数不合法')
      await expect(open.execute({ tier: 'read' }, { signal })).rejects.toThrow('会话 id')
      expect(await open.execute({ tier: 'read' }, { agent, signal })).toMatchObject({ tier: 'read', persisted: true })
      expect(first.names()).toEqual(['zdiary_open'])
      expect(session.sessionNotebook(agent.id)).toBeNull()
      const second = await host.resolve(agent)
      expect(second.names()).toEqual(['zdiary_open', 'zk_context', 'zk_query', 'zk_recall', 'zk_search', 'zk_walk'])
      expect((await host.resolve(other)).names()).toEqual([])
      expect((await host.resolve({})).names()).toEqual([])
      const context = second.get('zk_context')!
      const original = toolsFeature.buildTools().find(tool => tool.name === 'zk_context')!
      expect(context.parameters).toEqual(original.parameters)
      expect(context.output.schema).toEqual(original.output.schema)
      expect(await context.execute({}, { agent, signal })).toEqual(await original.execute({}, { agent, signal }))
      expect(session.sessionNotebook(agent.id)).toBe('default')
      for (const tier of ['write', 'review', 'memory', 'notebook']) {
        await expect(open.execute({ tier }, { agent, signal })).rejects.toThrow('参数不合法')
      }
      const opened = await open.execute({ tier: 'all' }, { agent, signal }) as { tools: string[]; persisted: boolean }
      expect(opened.persisted).toBe(true)
      expect([...opened.tools].sort()).toEqual(names)
      expect(second.get('zk_lint')).toBeUndefined()
      const all = ['zdiary_open', ...names].sort()
      const third = await host.resolve(agent)
      expect(third.names()).toEqual(all)
      await open.execute({ tier: 'read' }, { agent, signal })
      expect((await host.resolve(agent)).names()).toEqual(all)
      host.close()
      expect(third.names()).toEqual([])
      expect(await host.skills.get()).toBeUndefined()
      await expect(open.execute({ tier: 'all' }, { agent, signal })).rejects.toThrow('已卸载')
      const resumed = await mount()
      try {
        const sameId = { id: agent.id }
        expect((await resumed.resolve(sameId)).names()).toEqual([])
        resumed.load(sameId)
        expect((await resumed.resolve(sameId)).names()).toEqual(all)
        expect((await resumed.resolve(other)).names()).toEqual([])
        expect(session.sessionNotebook(agent.id)).toBe('default')
      } finally { resumed.close() }
    } finally { host.close(); store.writeConfig({ skillFirst: false }) }
  })

  test('read_write 一次开放读写工具，下一步生效并在重载后恢复', async () => {
    const agent = { id: 'skill-first-read-write' }
    const other = { id: 'skill-first-read-write-other' }
    const expected = ['zk_search', 'zk_query', 'zk_recall', 'zk_walk', 'zk_context',
      'zk_use', 'zk_new', 'zk_batch', 'zk_daily', 'zk_append', 'zk_link', 'zk_supersede', 'zk_rename']
    const visible = ['zdiary_open', ...expected].sort()
    store.writeConfig({ skillFirst: true })
    const host = await mount()
    try {
      host.load(agent)
      const first = await host.resolve(agent)
      expect(first.names()).toEqual(['zdiary_open'])
      const open = first.get('zdiary_open')!
      const args = { tier: 'read_write' }
      const result = await open.execute(args, { agent, signal })
      expect(result).toEqual({ ...args, tools: expected, persisted: true })
      expect(toolLib.validateArgs(open.output!.schema!, result)).toEqual([])
      expect(await open.execute(args, { agent, signal })).toEqual(result)
      expect(first.names()).toEqual(['zdiary_open'])
      expect((await host.resolve(agent)).names()).toEqual(visible)
      expect((await host.resolve(other)).names()).toEqual([])
      host.close()
      const resumed = await mount()
      try {
        resumed.load(agent)
        expect((await resumed.resolve(agent)).names()).toEqual(visible)
      } finally { resumed.close() }
    } finally { host.close(); store.writeConfig({ skillFirst: false }) }
  })

  test('部分失败或重名时不遗留隐藏工具，不删除外来注册', async () => {
    const agent = { id: 'skill-first-collision' }
    store.writeConfig({ skillFirst: true })
    try {
      const builtin = toolsFeature.buildTools().find(tool => tool.name === 'zk_walk')!
      const opener = { ...builtin, name: 'zdiary_open' }
      for (const opts of [{ failOnce: 'zk_new' }, { collision: builtin }, { collision: opener }]) {
        const host = await mount(opts)
        try {
          expect((await host.resolve(agent)).names()).toEqual('collision' in opts ? [opts.collision!.name] : [])
          expect(await host.skills.get()).toBeUndefined()
        } finally { host.close() }
        if ('collision' in opts) expect(host.get(opts.collision!.name)).toBe(opts.collision)
      }
    } finally { store.writeConfig({ skillFirst: false }) }
  })
})

describe('config', () => {
  test('归一化：子目录不许跑出笔记本、数值夹紧、标签去重', () => {
    const c = store.normalizeConfig({
      notebook: '~/notes',
      notesDir: '../../etc',
      dailyDir: '/absolute/journal',
      dailyGroup: 'bad name!',
      defaultTags: '#work, work, 读书',
      maxReadChars: 999_999,
      zkVersion: 'v1.2.3',
      zkPath: '',
    })
    expect(c.notesDir).toBe('etc')
    expect(c.dailyDir).toBe('absolute/journal')
    expect(c.dailyGroup).toBe('daily')
    expect(c.defaultTags).toEqual(['work', '读书'])
    expect(c.maxReadChars).toBe(200_000)
    expect(c.zkVersion).toBe('1.2.3')
    expect(c.notebook).toBe(path.join(os.homedir(), 'notes'))
  })

  test('全图统计上限：默认 2000、可调、0 合法、空与非法值回默认', () => {
    expect(store.normalizeConfig({}).graphBudgetNotes).toBe(2_000)
    expect(store.normalizeConfig({ graphBudgetNotes: 5_000 }).graphBudgetNotes).toBe(5_000)
    expect(store.normalizeConfig({ graphBudgetNotes: '500' }).graphBudgetNotes).toBe(500)
    expect(store.normalizeConfig({ graphBudgetNotes: 0 }).graphBudgetNotes).toBe(0)
    expect(store.normalizeConfig({ graphBudgetNotes: -1 }).graphBudgetNotes).toBe(0)
    // 上限 = MAX_SCAN：篇数只能数到 10 000，更高的预算等于「永远建全图」
    expect(store.normalizeConfig({ graphBudgetNotes: 10_001 }).graphBudgetNotes).toBe(10_000)
    expect(store.normalizeConfig({ graphBudgetNotes: 99_999_999 }).graphBudgetNotes).toBe(10_000)
    expect(store.normalizeConfig({ graphBudgetNotes: '' }).graphBudgetNotes).toBe(2_000)
    expect(store.normalizeConfig({ graphBudgetNotes: null }).graphBudgetNotes).toBe(2_000)
    expect(store.normalizeConfig({ graphBudgetNotes: 'abc' }).graphBudgetNotes).toBe(2_000)
  })

  test('笔记本默认落在工作区里；相对路径按工作区解析', () => {
    expect(store.normalizeConfig({}).notebook).toBe(path.join(home, 'zdiary'))
    expect(store.normalizeConfig({ notebook: 'zdiary' }).notebook).toBe(path.join(home, 'zdiary'))
    expect(store.normalizeConfig({ notebook: './vault' }).notebook).toBe(path.join(home, 'vault'))
  })

  test('写入只认白名单键', () => {
    const c = store.writeConfig({ notebook, nonsense: 'x' } as never)
    expect((c as unknown as Record<string, unknown>).nonsense).toBeUndefined()
  })

  test('老配置只有 notebook：读进来就是 notebooks.default', () => {
    const c = store.normalizeConfig({ notebook: '/legacy/vault' })
    expect(c.notebooks).toEqual({ default: { path: '/legacy/vault', structure: 'flat' } })
    expect(c.active).toBe('default')
    expect(c.notebook).toBe('/legacy/vault')
  })

  test('notebooks 存在时顶层 notebook 被无视：迁移是单向的，不再互相覆盖', () => {
    const c = store.normalizeConfig({ notebooks: { default: { path: '/new/vault' } }, notebook: '/old/vault' })
    expect(c.notebooks.default.path).toBe('/new/vault')
    expect(c.notebook).toBe('/new/vault')
  })

  test('老配置的全局 structure 是条目缺省；条目自己的优先', () => {
    const inherited = store.normalizeConfig({ notebooks: { a: '/a', b: { path: '/b' } }, structure: 'layered' })
    expect(inherited.notebooks.a.structure).toBe('layered')
    expect(inherited.notebooks.b.structure).toBe('layered')
    const own = store.normalizeConfig({ notebooks: { a: '/a', b: { path: '/b', structure: 'flat' } }, structure: 'layered' })
    expect(own.notebooks.a.structure).toBe('layered')
    expect(own.notebooks.b.structure).toBe('flat')
  })

  test('结构跟着笔记本走：派生 structure 看 active，切到谁就是谁的', () => {
    const c = store.normalizeConfig({ notebooks: { a: { path: '/a', structure: 'flat' }, b: { path: '/b', structure: 'layered' } }, active: 'b' })
    expect(c.structure).toBe('layered')
    const back = store.selectNotebook(c, 'a')
    expect(back.structure).toBe('flat')
    expect(back.notebook).toBe('/a')
  })

  test('多笔记本：active 决定 notebook，路径各自解析', () => {
    const c = store.normalizeConfig({ notebooks: { default: '~/a', work: 'b' }, active: 'work' })
    expect(c.active).toBe('work')
    expect(c.notebook).toBe(path.join(home, 'b'))
    expect(store.normalizeConfig({ notebooks: { default: '~/a', work: 'b' } }).notebook).toBe(path.join(os.homedir(), 'a'))
    // 空表 / 非法名字 / 未知 active：都不炸，退回一个能用的笔记本
    expect(store.normalizeConfig({ notebooks: {} }).notebooks).toEqual({ default: { path: '', structure: 'flat' } })
    const junk = store.normalizeConfig({ notebooks: { 'bad name': '/x', ok: '/y' }, active: 'nope' })
    expect(Object.keys(junk.notebooks)).toEqual(['ok'])
    expect(junk.active).toBe('ok')
  })

  test('selectNotebook：只换 notebook / active，别人的路径不动', () => {
    const c = store.normalizeConfig({ notebooks: { default: '/a', work: '/w' }, active: 'default' })
    const work = store.selectNotebook(c, 'work')
    expect(work.notebook).toBe('/w')
    expect(work.active).toBe('work')
    expect(work.notebooks).toEqual({ default: { path: '/a', structure: 'flat' }, work: { path: '/w', structure: 'flat' } })
    expect(store.selectNotebook(c, 'default').notebook).toBe('/a')
  })

  test('writeConfig：notebooks 整体替换、active 切换、派生键谁也盖不过 map', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      store.writeConfig({ notebooks: { default: { path: '/a', structure: 'flat' }, work: { path: '/w', structure: 'layered' } }, active: 'work' })
      expect(store.config().active).toBe('work')
      expect(store.config().notebook).toBe('/w')
      expect(store.config().structure).toBe('layered')

      // 单写 notebook 是纯派生键：直接忽略（改路径用 notebooks）
      store.writeConfig({ notebook: '/w2' })
      expect(store.config().notebooks.work.path).toBe('/w')
      expect(store.config().notebook).toBe('/w')

      // 单写 structure = 只改当前笔记本的结构
      store.writeConfig({ structure: 'flat' })
      expect(store.config().notebooks.work.structure).toBe('flat')
      expect(store.config().notebooks.default.structure).toBe('flat')

      // 设置页整份发回来：notebooks 是真相，派生的 notebook / structure 是旧值，不能让它们捣乱
      store.writeConfig({ notebooks: { default: { path: '/a' }, work: { path: '/w3', structure: 'layered' } }, notebook: '/w2', structure: 'flat', active: 'work' })
      expect(store.config().notebooks.work.path).toBe('/w3')
      expect(store.config().notebooks.work.structure).toBe('layered')
      expect(store.config().notebook).toBe('/w3')

      // 条目没写 structure：沿用同名旧条目的，不悄悄改别人的
      store.writeConfig({ notebooks: { default: '/a', work: '/w4' } })
      expect(store.config().notebooks.work.structure).toBe('layered')
      expect(store.config().notebooks.default.structure).toBe('flat')

      // 派生值不落盘：磁盘上只有 notebooks + active
      const onDisk = JSON.parse(fs.readFileSync(paths.CFG_FILE, 'utf8')) as Record<string, unknown>
      expect('notebook' in onDisk).toBe(false)
      expect('structure' in onDisk).toBe(false)
      expect(onDisk.notebooks).toEqual({ default: { path: '/a', structure: 'flat' }, work: { path: '/w4', structure: 'layered' } })
      expect(onDisk.active).toBe('work')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  test('writeConfig：stamp 不匹配就冲突，匹配才落盘', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const stamp = store.configStamp()
    try {
      expect(() => store.writeConfig({ notesDir: 'wrong' }, undefined, { expectStamp: 'stale' }))
        .toThrow(store.ConfigConflictError)
      expect(store.config().notesDir).not.toBe('wrong')

      const next = store.writeConfig({ notesDir: 'notes2' }, undefined, { expectStamp: stamp })
      expect(next.notesDir).toBe('notes2')
      expect(store.configStamp()).not.toBe(stamp)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  test('老配置缺 notebooks：读一次就把 notebooks / active 写回', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      fs.writeFileSync(paths.CFG_FILE, JSON.stringify({ notebook: '/legacy', structure: 'flat' }))
      expect(store.config().notebooks).toEqual({ default: { path: '/legacy', structure: 'flat' } })
      const onDisk = JSON.parse(fs.readFileSync(paths.CFG_FILE, 'utf8')) as Record<string, unknown>
      expect(onDisk.notebooks).toEqual({ default: { path: '/legacy', structure: 'flat' } })
      expect(onDisk.active).toBe('default')
      // 迁移后顶层不再留旧键 —— 结构已经搬进条目
      expect('notebook' in onDisk).toBe(false)
      expect('structure' in onDisk).toBe(false)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  test('老配置缺 structure：读一次就把默认值显式写回', async () => {
    const paths = await import('../src/config/paths.ts')
    fs.writeFileSync(paths.CFG_FILE, JSON.stringify({ notebook, zkPath: zkBin, defaultTags: ['default'] }))
    const c = store.config()
    expect(c.structure).toBe('flat')
    expect(c.archiveDir).toBe('archive')
    const onDisk = JSON.parse(fs.readFileSync(paths.CFG_FILE, 'utf8')) as Record<string, unknown>
    // 结构落在条目里；其余默认值照旧显式落盘（以后翻默认值不牵连老 vault）
    expect(onDisk.notebooks).toEqual({ default: { path: notebook, structure: 'flat' } })
    expect('structure' in onDisk).toBe(false)
    expect(onDisk.memoryBudgetWords).toBe(500)
  })
})

describe('会话固定笔记本', () => {
  test('切全局默认不带动已用过的会话；新会话跟默认；pin 落盘', async () => {
    const paths = await import('../src/config/paths.ts')
    const workDir = path.join(home, 'work-vault')
    const one = { default: { path: notebook, structure: 'flat' as const } }
    try {
      store.writeConfig({ notebooks: { ...one, work: { path: workDir, structure: 'flat' } }, active: 'default' })

      // 第一次调用：快照当时的默认值
      expect(session.configFor(home, 'sess-a').active).toBe('default')

      // 别处切库：已用的会话不动，新会话跟默认
      store.writeConfig({ active: 'work' })
      expect(session.configFor(home, 'sess-a').active).toBe('default')
      expect(session.configFor(home, 'sess-b').active).toBe('work')
      expect(store.config().active).toBe('work')

      // 每会话一份，互不覆盖；id 也落盘，方便排查
      const pins = fs.readdirSync(paths.SESSION_DIR)
        .map((f) => JSON.parse(fs.readFileSync(path.join(paths.SESSION_DIR, f), 'utf8')) as { id: string; notebook: string })
      expect(pins.find((p) => p.id === 'sess-a')?.notebook).toBe('default')
      expect(pins.find((p) => p.id === 'sess-b')?.notebook).toBe('work')

      // pin 指向的笔记本被删掉：回到默认值，不卡在空配置上
      store.writeConfig({ notebooks: one, active: 'default' })
      expect(session.configFor(home, 'sess-b').active).toBe('default')
    } finally {
      store.writeConfig({ notebooks: one, active: 'default' })
    }
  })
})

describe('工作区解析', () => {
  test('默认笔记本按传入的工作区走；显式路径不受影响', () => {
    const a = store.normalizeConfig({ notebooks: { default: '' }, active: 'default' }, '/tmp/ws-a')
    expect(a.notebook).toBe('/tmp/ws-a/zdiary')
    // 同一份配置，换工作区就是换笔记本（不重启、不落盘）
    const b = store.normalizeConfig({ notebooks: { default: '' }, active: 'default' }, '/tmp/ws-b')
    expect(b.notebook).toBe('/tmp/ws-b/zdiary')
    // 显式绝对路径优先：工作区怎么变都不动
    const fixed = store.normalizeConfig({ notebooks: { default: '/fixed/vault' }, active: 'default' }, '/tmp/ws-b')
    expect(fixed.notebook).toBe('/fixed/vault')
    // 显式相对路径：按传入的工作区解析
    const rel = store.normalizeConfig({ notebooks: { default: 'kb' }, active: 'default' }, '/tmp/ws-b')
    expect(rel.notebook).toBe('/tmp/ws-b/kb')
  })

  test('会话 cwd：exec.agent.id → sessions.get(id).header.cwd', () => {
    const sessions = {
      get: (id: string) => (id === 's1' ? { header: { cwd: '/work/project-a' } } : undefined),
    }
    expect(workspaceLib.sessionWorkspace({ agent: { id: 's1' } }, sessions)).toBe('/work/project-a')
    expect(workspaceLib.sessionWorkspace({ agent: { id: 's2' } }, sessions)).toBeUndefined()
    expect(workspaceLib.sessionWorkspace({}, sessions)).toBeUndefined()
    expect(workspaceLib.sessionWorkspace({ agent: { id: 's1' } }, undefined)).toBeUndefined()
    // 宿主会话服务抛错 / 会话没有 cwd：都退回 undefined（调用方用进程工作区）
    expect(workspaceLib.sessionWorkspace({ agent: { id: 's1' } }, { get: () => { throw new Error('boom') } })).toBeUndefined()
    expect(workspaceLib.sessionWorkspace({ agent: { id: 's1' } }, { get: () => ({ header: {} }) })).toBeUndefined()
  })

  test('工具按这次调用的工作区取笔记本（zk_context 不读进程工作区）', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-ws-'))
    try {
      fs.mkdirSync(path.join(ws, 'zdiary'), { recursive: true })
      fs.writeFileSync(path.join(ws, 'zdiary', 'AGENTS.md'), '# 约定\n\n测试工作区的约定。\n')
      store.writeConfig({ notebooks: { default: '' }, active: 'default' })
      const defs = toolsFeature.buildTools((exec) =>
        exec?.agent?.id === 'sess-1' ? ws : '/nonexistent-ws')
      const tool = defs.find((d) => d.name === 'zk_context')
      expect(tool).toBeDefined()
      const value = await tool!.execute({}, { signal: AbortSignal.timeout(5_000), agent: { id: 'sess-1' } }) as { text: string }
      expect(value.text).toContain('测试工作区的约定')
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

describe('memory', () => {
  const build = (files: Record<string, string>, budget = 300) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-memory-'))
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
    try {
      return memory.buildMemoryPayload(store.normalizeConfig({ notebook: dir, memoryBudgetWords: budget }))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  test('缓存层：同一份内容复用；文件 / 预算一变下一次立刻重算', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-cache-'))
    const cfg = store.normalizeConfig({ notebook: dir, memoryBudgetWords: 300 })
    try {
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), '# 记忆\n选了 SQLite。')
      const first = memory.buildMemoryPayload(cfg)
      expect(first.text).toContain('选了 SQLite。')
      // 宿主每个 step 都会求值：文件没动就不该再读盘、再算一遍
      expect(memory.buildMemoryPayload(cfg)).toBe(first)

      fs.writeFileSync(path.join(dir, 'MEMORY.md'), '# 记忆\n改用 Postgres。')
      const fresh = memory.buildMemoryPayload(cfg)
      expect(fresh.text).toContain('改用 Postgres。')
      expect(fresh.text).not.toContain('选了 SQLite。')

      // 预算变了，截断结果就得重算
      expect(memory.buildMemoryPayload({ ...cfg, memoryBudgetWords: 50 })).not.toBe(fresh)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('词数：中文按 2 字 1 词，空白切分只算拉丁', () => {
    expect(memory.countWords('中文标题测试')).toBe(3)
    expect(memory.countWords('hello world')).toBe(2)
    expect(memory.countWords('中文 hello')).toBe(2)
    expect(memory.countWords('')).toBe(0)
  })

  test('三份文件都不存在 → 空载荷，不抛错', () => {
    const p = build({})
    expect(p.text).toBe('')
    expect(p.words).toBe(0)
    expect(p.truncatedWords).toBe(0)
    expect(p.files.every((f) => !f.present)).toBe(true)
  })

  test('预算内：三份都进载荷，顺序 AGENTS → USER → MEMORY', () => {
    const p = build({ 'AGENTS.md': '# 规则\n先查重再写。', 'USER.md': '# 偏好\n中文回答。', 'MEMORY.md': '# 记忆\n选了 SQLite。' })
    expect(p.truncatedWords).toBe(0)
    expect(p.text).toContain('## AGENTS.md')
    expect(p.text.indexOf('## AGENTS.md')).toBeLessThan(p.text.indexOf('## USER.md'))
    expect(p.text.indexOf('## USER.md')).toBeLessThan(p.text.indexOf('## MEMORY.md'))
    expect(p.text.startsWith('<system-reminder>')).toBe(true)
    expect(p.tocWords).toBe(0)
    expect(p.text).not.toContain('未注入的段落')
    const mem = p.files.find((f) => f.name === 'MEMORY.md')
    expect(mem?.originalWords).toBe(mem?.words) // 没截断：原词数 = 保留词数
  })

  test('超预算：先丢 MEMORY 尾部整段，并回显截断词数', () => {
    const memoryBody = ['## 一', 'a '.repeat(30), '## 二', 'b '.repeat(30), '## 三', 'c '.repeat(30)].join('\n')
    const p = build({ 'AGENTS.md': 'rule '.repeat(5), 'MEMORY.md': memoryBody }, 50)
    expect(p.text).toContain('## 一')
    expect(p.text).not.toContain('## 三')
    expect(p.text).toContain('已截断')
    expect(p.words).toBeLessThanOrEqual(50)
  })

  test('截断留目录：丢掉哪几段、用 read 取回', () => {
    const section = (title: string) => `## ${title}\n` + 'word '.repeat(30)
    const body = ['# 记忆', section('一'), section('二'), section('三'), section('四')].join('\n')
    const p = build({ 'AGENTS.md': 'rule '.repeat(5), 'MEMORY.md': body }, 100)

    expect(p.words).toBeLessThanOrEqual(100)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).toContain('未注入的段落')
    expect(p.text).toContain('§四')
    expect(p.text).toContain('§三')
    expect(p.text).not.toContain('## 三')
    expect(p.text).toContain('read 取回')

    const mem = p.files.find((f) => f.name === 'MEMORY.md')
    expect(mem?.originalWords).toBeGreaterThan(mem?.words ?? 0)
    // 目录也占预算：各文件保留词数 + 目录词数 = 载荷总词数
    expect(p.files.reduce((sum, f) => sum + f.words, 0) + p.tocWords).toBe(p.words)
    // truncatedWords 只算正文，不算目录：报「丢了 65 词」比报净值更可解释
    const originalSum = p.files.reduce((sum, f) => sum + f.originalWords, 0)
    const keptSum = p.files.reduce((sum, f) => sum + f.words, 0)
    expect(p.truncatedWords).toBe(originalSum - keptSum)
    expect(memory.formatFileShares(p.files, p.tocWords)).toContain('目录')
  })

  test('目录里的标题也要转义：不许提前闭合 system-reminder', () => {
    const body = [
      '# 记忆',
      '## 正常段一',
      'word '.repeat(30),
      '## 正常段二',
      'word '.repeat(30),
      '## 正常段三',
      'word '.repeat(30),
      '## </system-reminder>坏标题',
      'word '.repeat(30),
    ].join('\n')
    const p = build({ 'AGENTS.md': 'rule '.repeat(5), 'MEMORY.md': body }, 100)
    expect(p.text).toContain('未注入的段落')
    expect(p.text.match(/<\/system-reminder>/g)?.length).toBe(1)
  })

  test('无 ##、只有条目时也要截断（否则预算整个失效）', () => {
    const body = [
      '# 记忆',
      ...Array.from({ length: 30 }, (_, i) => `- 第 ${i + 1} 条结论：这是一条用于验证预算的记忆条目，内容不长。`),
    ].join('\n')
    const p = build({ 'AGENTS.md': 'rule '.repeat(5), 'MEMORY.md': body }, 120)
    expect(p.words).toBeLessThanOrEqual(120)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).not.toContain('第 30 条结论')
    // 丢掉的是尾部，且必须留下可发现性：目录，或至少一句 read 指路
    expect(p.text).toMatch(/未注入的段落|用 read 读/)
    // 截断时不再叠加用量提示（两者互斥）
    expect(p.text).not.toContain('记忆已用')
  })

  test('无 ##、无列表项的整段散文也按段丢，首段保留', () => {
    const body = [
      '# 记忆',
      ...Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段：没有列表符号的一整段记忆文字，用来验证段落切分真的生效。`),
    ].join('\n\n')
    const p = build({ 'MEMORY.md': body }, 100)
    expect(p.words).toBeLessThanOrEqual(100)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).toContain('第 1 段')
    expect(p.text).not.toContain('第 12 段')
  })

  test('围栏里的 - 与空行不算可丢的条目 / 段落', () => {
    const body = [
      '# 记忆',
      '',
      '```',
      '- 代码里的条目',
      '## 也不是小节',
      '',
      'still code',
      '```',
      '',
      ...Array.from({ length: 6 }, (_, i) => `- 真条目${i + 1}：内容内容内容。`),
    ].join('\n')
    // 预算宽裕：一个字都不动
    const roomy = build({ 'MEMORY.md': body }, 500)
    expect(roomy.truncatedWords).toBe(0)
    expect(roomy.text).toContain('代码里的条目')
    // 紧预算：围栏整块在 head 里（永远保留），只丢真正的条目
    const tight = build({ 'MEMORY.md': body }, 50)
    expect(tight.text).toContain('代码里的条目')
    expect(tight.truncatedWords).toBeGreaterThan(0)
    expect(tight.text).not.toContain('真条目六')
  })

  test('单条就超预算时不再切，点名「已无更多可丢」而不是只怪 AGENTS', () => {
    const p = build({ 'MEMORY.md': '# 记忆\n\n- 唯一一条：' + '很长 '.repeat(120) }, 50)
    expect(p.words).toBeGreaterThan(50)
    expect(p.text).toContain('预算不足')
    expect(p.text).toContain('MEMORY.md')
    expect(p.text).toMatch(/已无更多可丢的(条目|段落|小节)/)
  })

  test('只有一个 ## 小节时按条目继续丢，且先丢日期最旧的一条', () => {
    const entries = Array.from({ length: 12 }, (_, i) => {
      const day = String(i + 1).padStart(2, '0')
      return '- 2026-01-' + day + ' 第 ' + (i + 1) + ' 条结论：这是一条用于验证单节降级的记忆条目。'
    })
    const body = ['# MEMORY', '', '> 策展核心。', '', '## 结论', '', ...entries].join('\n')
    const p = build({ 'AGENTS.md': 'rule '.repeat(5), 'MEMORY.md': body }, 120)
    expect(p.words).toBeLessThanOrEqual(120)
    // `words` 是业务预算口径（不含框与 notice）；真实注入是 totalWords，可以超预算 —— 既有设计，
    // 不要把上面那句读成「真实载荷 ≤ 预算」（`headroom` 为负是合法的）
    expect(p.totalWords).toBe(memory.countWords(p.text))
    expect(p.totalWords).toBeGreaterThan(p.words)
    expect(p.truncatedWords).toBeGreaterThan(0)
    // 小节标题冻结在 head 里，不参与丢弃
    expect(p.text).toContain('## 结论')
    expect(p.text).toContain('2026-01-12')
    // 丢的是日期最旧那几条，不是尾部
    expect(p.text).not.toContain('2026-01-01')
  })

  test('单节且条目没日期时按位置丢尾部，并说明只能按位置丢', () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      '- 第 ' + (i + 1) + ' 条结论：没有日期的记忆条目，内容不长但足够占预算。')
    const body = ['# MEMORY', '## 结论', '', ...items].join('\n')
    const p = build({ 'MEMORY.md': body }, 110)
    expect(p.words).toBeLessThanOrEqual(110)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).toContain('第 1 条结论')
    expect(p.text).not.toContain('第 12 条结论')
    expect(p.text).toContain('没日期')
    expect(p.text).toContain('只能按位置丢')
  })

  test('两节丢到只剩一节后，继续按条目丢', () => {
    const items = Array.from({ length: 8 }, (_, i) =>
      '- 记 ' + (i + 1) + '：这一条用于验证两节降到一节之后的继续丢。')
    const body = ['# MEMORY', '## 一', ...items, '## 二', 'tail '.repeat(40)].join('\n')
    const p = build({ 'MEMORY.md': body }, 70)
    expect(p.words).toBeLessThanOrEqual(70)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).not.toContain('## 二')
    expect(p.text).toContain('## 一')
    expect(p.text).toContain('记 1：')
    expect(p.text).not.toContain('记 8：')
  })

  test('接近上限时用量行带上格式债，且仍不超预算', () => {
    const body = ['# MEMORY', '', '## 结论', '',
      ...Array.from({ length: 4 }, (_, i) => '- 第 ' + (i + 1) + ' 条结论：这是一条没有日期也没有来源的记忆条目，用来验证格式债提示。')].join('\n')
    const p = build({ 'MEMORY.md': body }, 100)
    expect(p.truncatedWords).toBe(0)
    expect(p.words).toBeLessThanOrEqual(100)
    expect(p.text).toContain('记忆已用')
    expect(p.text).toContain('MEMORY 4 条没日期 · 4 条没来源')
  })

  test('格式债放不下就整条不加，不能说一半', () => {
    const body = ['# MEMORY', '', '## 结论', '',
      ...Array.from({ length: 4 }, (_, i) => '- 第 ' + (i + 1) + ' 条结论：这是一条没有日期也没有来源的记忆条目，用来验证格式债提示。')].join('\n')
    // 只差几词：用量行照常报，格式债一句都不出现（不许剩「MEMORY 4 条没日期」）
    const p = build({ 'MEMORY.md': body }, 95)
    expect(p.text).toContain('记忆已用')
    expect(p.text).not.toContain('没日期')
    expect(p.text).not.toContain('没来源')
  })

  test('截断时也报格式债，且不和「只能按位置丢」重复报没日期', () => {
    const body = ['# MEMORY', '', '## 结论', '',
      ...Array.from({ length: 9 }, (_, i) => '- 第 ' + (i + 1) + ' 条结论：这是一条没有日期也没有来源的记忆条目，用来验证格式债提示。')].join('\n')
    const p = build({ 'MEMORY.md': body }, 135)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).toContain('已截断')
    expect(p.text).toContain('MEMORY 9 条没来源')
    expect(p.text.match(/9 条没日期/g)?.length).toBe(1)
  })

  test('预算内的单节文件一个字都不动', () => {
    const items = Array.from({ length: 4 }, (_, i) => '- 条目 ' + (i + 1) + '：内容。')
    const body = ['# MEMORY', '', '## 结论', '', ...items].join('\n')
    const p = build({ 'MEMORY.md': body }, 500)
    expect(p.truncatedWords).toBe(0)
    expect(p.text).toContain('条目 1')
    expect(p.text).toContain('条目 4')
    expect(p.text).not.toContain('未注入')
  })

  test('目录按文件位置排：多节丢到单节、再按条目丢之后，条目仍排在小节之前', () => {
    // 两节：一（三条长条目）+ 乙。乙 先被当整节丢掉，一 再降级成条目丢尾部。
    // 两套坐标（小节序号 / 条目序号）混在一起时，这里会把「乙」排到「条目三」前面。
    const long = 'word '.repeat(78).trim()
    const body = [
      '# 用户', '', '## 一',
      `- 条目一：${long}`, `- 条目二：${long}`, `- 条目三：${long}`,
      '## 乙', 'tail tail tail tail tail tail tail tail tail tail',
    ].join('\n')
    const p = build({ 'USER.md': body }, 200)
    expect(p.truncatedWords).toBeGreaterThan(0)
    expect(p.text).toContain('未注入的段落')
    const toc = p.text.slice(p.text.indexOf('未注入的段落'))
    expect(toc.indexOf('§条目三')).toBeGreaterThan(-1)
    expect(toc.indexOf('§乙')).toBeGreaterThan(-1)
    // 文件里「条目三」在「乙」之前 → 目录也得是这个顺序
    expect(toc.indexOf('§条目三')).toBeLessThan(toc.indexOf('§乙'))
  })

  test('接近上限回显用量，且这一行算进预算', () => {
    const near = build({ 'MEMORY.md': '# 记忆\n' + 'w '.repeat(79) }, 100)
    expect(near.text).toContain('记忆已用')
    expect(near.words).toBeLessThanOrEqual(100)
    expect(near.ratio).toBeGreaterThanOrEqual(0.8)
    expect(near.ratio).toBeLessThanOrEqual(1)

    // 80% 以下不加：别把诊断信息变成每步的噪音
    const roomy = build({ 'MEMORY.md': '# 记忆\n' + 'w '.repeat(60) }, 100)
    expect(roomy.text).not.toContain('记忆已用')
    expect(roomy.ratio).toBeLessThan(0.8)
  })

  test('截断归因：AGENTS 吃掉大半预算时点名，预算宽裕时一个字都不加', () => {
    const memoryBody = ['## 一', 'x '.repeat(40), '## 二', 'y '.repeat(40), '## 三', 'z '.repeat(40)].join('\n')
    const tight = build({ 'AGENTS.md': 'rule '.repeat(120), 'MEMORY.md': memoryBody }, 200)
    expect(tight.truncatedWords).toBeGreaterThan(0)
    expect(tight.words).toBeLessThanOrEqual(200)
    expect(tight.text).toContain('AGENTS.md 占 120/200 词')
    expect(tight.text).toContain('留给 USER / MEMORY 的只有 80 词')

    // 没截断 = 不加：别让正常的载荷每步都多这几句
    const roomy = build({ 'AGENTS.md': 'rule '.repeat(10), 'MEMORY.md': '## 一\nx x' }, 200)
    expect(roomy.truncatedWords).toBe(0)
    expect(roomy.text).not.toContain('AGENTS.md 占')

    // AGENTS 自己就超预算：走「预算不足」那条，不重复点名
    const over = build({ 'AGENTS.md': 'rule '.repeat(220), 'MEMORY.md': '## 一\nx x' }, 200)
    expect(over.text).toContain('AGENTS.md 为硬规则')
    expect(over.text).not.toContain('且不参与截断')
  })

  test('AGENTS.md 是硬规则：单独超预算也不截断，只告警', () => {
    const rules = 'rule '.repeat(80) + 'LAST-RULE'
    const p = build({ 'AGENTS.md': rules, 'MEMORY.md': '## 记忆\n' + 'x '.repeat(20) }, 50)
    expect(p.text).toContain('LAST-RULE')
    expect(p.text).toContain('AGENTS.md 为硬规则')
    expect(p.words).toBeGreaterThan(50)
  })

  test('做梦提醒：只认 AGENTS.md；没有它一个字都不加', () => {
    const p = build({ 'USER.md': '中文回答。' })
    expect(p.text).not.toContain('做梦')
  })

  test('做梦提醒：有 AGENTS.md 但没做过梦 → 提示先跑一次', () => {
    const p = build({ 'AGENTS.md': 'rule' })
    expect(p.text).toContain('从未整理过')
    expect(p.text).toContain('zk_dream')
  })

  test('做梦提醒：未到期只报日期，到期才给动作', () => {
    const day = (offset: number) => {
      const d = new Date()
      d.setDate(d.getDate() + offset)
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    const fresh = build({ 'AGENTS.md': 'rule', 'DREAMS.md': `# 梦\n\n上次做梦：${day(-2)}\n` })
    expect(fresh.text).toContain('未到 7 天')
    expect(fresh.text).not.toContain('zk_dream')

    const stale = build({ 'AGENTS.md': 'rule', 'DREAMS.md': `# 梦\n\n上次做梦：${day(-9)}\n` })
    expect(stale.text).toContain('（9 天前）')
    expect(stale.text).toContain('zk_dream')
  })

  test('做梦提醒：DREAMS.md 没标记就不猜，只说明无法判断', () => {
    const p = build({ 'AGENTS.md': 'rule', 'DREAMS.md': '# 梦\n\n只有报告，没有日期行\n' })
    expect(p.text).toContain('没有「上次做梦')
    expect(p.text).not.toContain('zk_dream')
  })

  test('有 systemPrompt 时注册 zdiary:notebook / zdiary:memory 到 section', async () => {
    const plugin = (await import('../src/app/plugin.ts')).default
    type Contribution = { name: string; order: number; text: string | (() => string); interpolate?: boolean; required?: boolean }
    const sections: Contribution[] = []
    const withPrompt = {
      get: (name: string) => (name === 'systemPrompt'
        ? {
            section: (s: Contribution) => { sections.push(s); return () => undefined },
          }
        : undefined),
      effect: (fn: () => undefined | (() => void)) => { fn() },
    }
    plugin.apply(withPrompt as never)
    expect(sections.map((s) => s.name)).toEqual(['zdiary:notebook', 'zdiary:memory'])
    expect(sections[0].order).toBe(5190)
    expect(sections[1].order).toBe(5200)
    // 笔记本提示与记忆都是内容类：不插值，`{{…}}` 原样保留
    expect(sections[0].interpolate).toBe(false)
    expect(sections[1].interpolate).toBe(false)

    const bare = { get: () => undefined, effect: (fn: () => undefined | (() => void)) => { fn() } }
    expect(() => plugin.apply(bare as never)).not.toThrow()
  })

  test('笔记本提示：当前库带路径与结构，多库时列出其余库', async () => {
    const plugin = (await import('../src/app/plugin.ts')).default
    const work = path.join(home, 'work-notebook')
    const sections: Array<{ name: string; text: string | (() => string) }> = []
    const fake = {
      get: (name: string) => (name === 'systemPrompt'
        ? {
            section: (s: typeof sections[number]) => { sections.push(s); return () => undefined },
            context: () => () => undefined,
          }
        : undefined),
      effect: (fn: () => undefined | (() => void)) => { fn() },
    }
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, work: { path: work, structure: 'layered' } },
      active: 'default',
    })
    try {
      plugin.apply(fake as never)
      const section = sections.find((s) => s.name === 'zdiary:notebook')
      expect(section).toBeDefined()
      const line = (section!.text as () => string)()
      expect(line).toContain('当前笔记本「default」（flat）')
      expect(line).toContain(notebook)
      expect(line).toContain('另有：work')
      expect(line).toContain('zk_use')
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })

  test('注入按会话工作区取记忆（装配上下文带 agent）；裸调用退回进程工作区', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-inject-'))
    // 空路径才按工作区解析：把 default 重置成空，结束后还原
    store.writeConfig({ notebooks: { default: '' }, active: 'default' })
    try {
      fs.mkdirSync(path.join(ws, 'zdiary'), { recursive: true })
      fs.writeFileSync(path.join(ws, 'zdiary', 'AGENTS.md'), '# 约定\n\n会话工作区的注入记忆。\n')
      const plugin = (await import('../src/app/plugin.ts')).default
      const sections: Array<{ name: string; text: string | ((ctx?: { agent?: { id?: string } }) => string) }> = []
      const fake = {
        get: (name: string) => {
          if (name === 'systemPrompt') return {
            section: (s: typeof sections[number]) => { sections.push(s); return () => undefined },
            context: () => () => undefined,
          }
          if (name === 'sessions') return { get: (id: string) => (id === 'sess-ws' ? { header: { cwd: ws } } : undefined) }
          return undefined
        },
        effect: (fn: () => undefined | (() => void)) => { fn() },
      }
      plugin.apply(fake as never)
      const memorySection = sections.find((s) => s.name === 'zdiary:memory')!
      const text = memorySection.text as (ctx?: { agent?: { id?: string } }) => string
      // 和 zk_* 工具同一口径：agent.id → sessions.get(id).header.cwd
      expect(text({ agent: { id: 'sess-ws' } })).toContain('会话工作区的注入记忆')
      expect(text({ agent: { id: 'nope' } })).not.toContain('会话工作区的注入记忆')
      // 裸装配（不带 agent）容忍字段缺席，退回进程工作区
      expect(typeof text()).toBe('string')
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
      fs.rmSync(ws, { recursive: true, force: true })
    }
  })
})

describe('notebook bootstrap', () => {
  it('建库：目录 / config.toml / 日记 group / 日记模板，第二次全为 false', async () => {
    const first = await notebookLib.ensureNotebook(cfg)
    expect(first.initialized).toBe(true)
    expect(first.configPatched).toBe(true)
    expect(first.templateWritten).toBe(true)
    expect(fs.existsSync(path.join(notebook, '.zk', 'config.toml'))).toBe(true)
    const toml = fs.readFileSync(path.join(notebook, '.zk', 'config.toml'), 'utf8')
    expect(toml).toContain('[group."daily"]')
    expect(toml).toContain('template = "daily.md"')
    expect(fs.readFileSync(path.join(notebook, '.zk', 'templates', 'daily.md'), 'utf8')).toContain('{{content}}')

    const again = await notebookLib.ensureNotebook(cfg)
    expect(again.initialized).toBe(false)
    expect(again.configPatched).toBe(false)
    expect(again.templateWritten).toBe(false)
    expect(again.dirsCreated).toEqual([])
    expect(again.templatesWritten).toEqual([])
    expect(again.groupsAdded).toEqual([])
  })

  it('不覆盖已有配置：自己有的 group 不再追加', async () => {
    const custom = store.normalizeConfig({ notebook: path.join(home, 'nb2'), zkPath: zkBin, dailyGroup: 'mine', dailyDir: 'diary' })
    await notebookLib.ensureNotebook(custom)
    const file = path.join(custom.notebook, '.zk', 'config.toml')
    const before = fs.readFileSync(file, 'utf8')
    const result = await notebookLib.ensureNotebook(custom)
    expect(result.configPatched).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })
})

describe('配置收敛（group）', () => {
  test('解析 group：双 / 单引号 / 裸键、缺 paths、重复、注释归属', () => {
    const text = [
      '# dsh-zdiary-kit：日记笔记组',
      '[group."daily"]',
      'paths = ["journal"]',
      '',
      '[group."daily".note]',
      'template = "daily.md"',
      '',
      '# 用户自己写的',
      "[group.'single']",
      "paths = ['a', 'b']",
      '',
      '[group."nopaths"]',
      '',
      '[group."dup"]',
      'paths = ["x"]',
      '',
      '[group."dup"]',
      'paths = ["y"]',
      '',
      // 裸键组头是合法 TOML（zk 自己的模板就这么写）：必须认，还认 .note 子表与行尾注释
      '[group.bare]',
      "paths = ['b', 'c']  # 行尾注释",
      '',
      '[group.bare2]',
      '[group.bare2.note]',
      'template = "daily.md"',
    ].join('\n')
    const blocks = notebookConfig.parseGroupBlocks(text)
    const daily = blocks.get('daily')!
    expect(daily.paths).toEqual(['journal'])
    expect(daily.pathsState).toBe('set')
    expect(daily.template).toBe('daily.md')
    expect(daily.comment).toContain('dsh-zdiary-kit')
    expect(notebookConfig.isPluginOwned(daily)).toBe(true)
    expect(blocks.get('single')!.paths).toEqual(['a', 'b'])
    expect(notebookConfig.isPluginOwned(blocks.get('single')!)).toBe(false)
    expect(blocks.get('nopaths')!.paths).toBeNull()
    // 缺 paths 不是「没有路径」：zk 按同名目录归组
    expect(blocks.get('nopaths')!.pathsState).toBe('absent')
    expect(notebookConfig.effectivePaths(blocks.get('nopaths')!)).toEqual(['nopaths'])
    expect(blocks.get('bare')!.paths).toEqual(['b', 'c'])
    expect(blocks.get('bare2')!.template).toBe('daily.md')
    expect(notebookConfig.effectivePaths(blocks.get('bare2')!)).toEqual(['bare2'])
    expect(blocks.get('dup')!.duplicate).toBe(true)
    expect(blocks.get('dup')!.paths).toBeNull()
    expect(notebookConfig.effectivePaths(blocks.get('dup')!)).toBeNull()
    expect(notebookConfig.samePaths(['./journal/'], ['journal'])).toBe(true)
    expect(notebookConfig.samePaths(['journal', 'extra'], ['journal'])).toBe(false)
    expect(notebookConfig.sameGroupPath('./notes/', 'notes')).toBe(true)
    // 父子目录是合法的（zk 按最具体的路径归组），不算冲突
    expect(notebookConfig.sameGroupPath('notes', 'notes/concepts')).toBe(false)
    expect(notebookConfig.sameGroupPath('notes', 'journal')).toBe(false)
  })

  it('改 dailyDir：groupsOk=false，init 不追加重复 group，--fix 只改 paths', async () => {
    const dir = path.join(home, 'nb-groups-daily')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    expect(notebookLib.structureStatus(base).groupsOk).toBe(true)

    const changed = { ...base, dailyDir: 'diary' }
    const before = notebookLib.structureStatus(changed)
    expect(before.groupsOk).toBe(false)
    expect(before.groups[0].expectedPaths).toEqual(['diary'])
    expect(before.groups[0].actualPaths).toEqual(['journal'])
    expect(before.groupWarnings.length).toBe(1)

    const again = await notebookLib.ensureNotebook(changed)
    expect(again.groupsAdded).toEqual([])
    expect(again.groupWarnings.length).toBe(1)
    const unchanged = fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')
    expect(unchanged.match(/^\[group\."daily"\]/gm)?.length).toBe(1)
    expect(unchanged).not.toContain('[group."diary"]')

    const fixed = notebookLib.fixGroupConfig(changed)
    expect(fixed.changed).toBe(true)
    expect(fixed.updates.some((u) => u.action === 'paths')).toBe(true)
    expect(fixed.backup).toBeTruthy()
    expect(fs.existsSync(fixed.backup!)).toBe(true)
    const toml = fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')
    expect(toml).toContain('paths = ["diary"]')
    expect(toml).not.toContain('paths = ["journal"]')
    expect(notebookLib.structureStatus(changed).groupsOk).toBe(true)
  })

  it('改 dailyGroup：不追加抢同一路径的 group；--fix 把旧组头改名（含 .note）', async () => {
    const dir = path.join(home, 'nb-groups-rename')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)

    const renamed = { ...base, dailyGroup: 'diary' }
    const before = fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')
    const result = await notebookLib.ensureNotebook(renamed)
    expect(result.groupsAdded).toEqual([])
    expect(result.groupWarnings.some((w) => w.includes('占用'))).toBe(true)
    expect(fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')).toBe(before)

    const fixed = notebookLib.fixGroupConfig(renamed)
    expect(fixed.updates.some((u) => u.action === 'rename' && u.from === 'daily')).toBe(true)
    const toml = fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')
    expect(toml).toContain('[group."diary"]')
    expect(toml).toContain('[group."diary".note]')
    expect(toml).not.toContain('[group."daily"]')
    // 改名不动路径与模板
    expect(toml).toContain('paths = ["journal"]')
    expect(toml).toContain('template = "daily.md"')
    expect(notebookLib.structureStatus(renamed).groupsOk).toBe(true)
  })

  it('--fix 不覆盖自定义 template / extra', async () => {
    const dir = path.join(home, 'nb-groups-custom')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const file = path.join(dir, '.zk', 'config.toml')
    const custom = fs.readFileSync(file, 'utf8')
      .replace('template = "daily.md"', 'template = "mine.md"') +
      '\n[group."daily".extra]\nowner = "me"\n'
    fs.writeFileSync(file, custom)

    const changed = { ...base, dailyDir: 'entries' }
    const fixed = notebookLib.fixGroupConfig(changed)
    expect(fixed.changed).toBe(true)
    const toml = fs.readFileSync(file, 'utf8')
    expect(toml).toContain('paths = ["entries"]')
    expect(toml).toContain('template = "mine.md"')
    expect(toml).toContain('owner = "me"')
  })

  it('archiveDir：旧目录非空拒绝改动；空目录 / 不存在允许', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const dir = path.join(home, 'nb-archive-guard')
    try {
      fs.mkdirSync(path.join(dir, 'archive'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'archive', 'old.md'), '# 废弃\n')
      store.writeConfig({ notebooks: { default: { path: dir, structure: 'flat' } }, active: 'default', archiveDir: 'archive' })

      expect(() => store.writeConfig({ archiveDir: 'attic' })).toThrow(store.ArchiveDirChangeError)
      expect(store.config().archiveDir).toBe('archive')

      // 空目录允许改
      fs.rmSync(path.join(dir, 'archive', 'old.md'))
      store.writeConfig({ archiveDir: 'attic' })
      expect(store.config().archiveDir).toBe('attic')

      // 旧目录不存在也允许改
      store.writeConfig({ archiveDir: 'gone' })
      expect(store.config().archiveDir).toBe('gone')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  it('archiveDir：非当前笔记本也受保护，读取失败不按空目录放行', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const active = path.join(home, 'nb-archive-active')
    const other = path.join(home, 'nb-archive-other')
    try {
      fs.mkdirSync(path.join(other, 'archive'), { recursive: true })
      fs.writeFileSync(path.join(other, 'archive', 'retired.md'), '# 废弃\n')
      store.writeConfig({
        notebooks: {
          default: { path: active, structure: 'flat' },
          other: { path: other, structure: 'flat' },
        },
        active: 'default',
        archiveDir: 'archive',
      })

      // archiveDir 是全局项：当前库为空，也不能漏掉另一本里的非空旧归档
      expect(() => store.writeConfig({ archiveDir: 'attic' })).toThrow(store.ArchiveDirChangeError)
      expect(store.config().archiveDir).toBe('archive')

      // ENOENT 之外的读取失败必须失败关闭，不能猜旧归档是空的
      fs.rmSync(path.join(other, 'archive'), { recursive: true, force: true })
      fs.writeFileSync(path.join(other, 'archive'), 'not a directory')
      expect(() => store.writeConfig({ archiveDir: 'attic' })).toThrow()
      expect(store.config().archiveDir).toBe('archive')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  it('dailyDir 撞上已有 group 的路径：groupsOk=false，--fix 一个都不写', async () => {
    const dir = path.join(home, 'nb-groups-samepath')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered', dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const same = { ...base, dailyDir: 'notes/concepts' }

    const st = notebookLib.structureStatus(same)
    expect(st.groupsOk).toBe(false)
    expect(st.expectedOverlaps).toContainEqual({ a: 'daily', b: 'concept', path: 'notes/concepts' })
    expect(st.groupWarnings.some((w) => w.includes('都用 notes/concepts'))).toBe(true)
    expect(notebookLib.groupOverlapNotes(st)[0].level).toBe('config')

    // 写下去就是两个 group 用同一条路径：整轮不改，连备份都不留
    const before = fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')
    const fixed = notebookLib.fixGroupConfig(same)
    expect(fixed.changed).toBe(false)
    expect(fixed.backup).toBeNull()
    expect(fixed.updates.some((u) => u.action === 'skip' && (u.reason ?? '').includes('同一条路径'))).toBe(true)
    expect(fs.readFileSync(path.join(dir, '.zk', 'config.toml'), 'utf8')).toBe(before)
  })

  it('config.toml 里已经同路径：报 actualOverlaps，--fix 把插件建的改回期望', async () => {
    const dir = path.join(home, 'nb-groups-actual')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(base)
    const file = path.join(dir, '.zk', 'config.toml')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('paths = ["notes/concepts"]', 'paths = ["journal"]'))

    const st = notebookLib.structureStatus(base)
    expect(st.groupsOk).toBe(false)
    expect(st.actualOverlaps).toContainEqual({ a: 'daily', b: 'concept', path: 'journal' })
    expect(notebookLib.groupOverlapNotes(st)).toContainEqual({
      level: 'file',
      text: 'group "daily" 与 "concept" 的 paths 都是 journal —— 手动检查 .zk/config.toml',
    })

    expect(notebookLib.fixGroupConfig(base).changed).toBe(true)
    expect(notebookLib.structureStatus(base).groupsOk).toBe(true)
  })

  it('--fix 不把 paths 改到用户 group 占着的路径', async () => {
    const dir = path.join(home, 'nb-groups-rival')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const file = path.join(dir, '.zk', 'config.toml')
    fs.appendFileSync(file, '\n# 用户自己的\n[group."mine"]\npaths = ["entries"]\n')

    const before = fs.readFileSync(file, 'utf8')
    const fixed = notebookLib.fixGroupConfig({ ...base, dailyDir: 'entries' })
    expect(fixed.changed).toBe(false)
    expect(fixed.updates.some((u) => u.action === 'skip' && (u.reason ?? '').includes('mine'))).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(before)
  })

  it('父子目录不算冲突：dailyDir 落在 notes/ 下仍可 --fix（zk 按最具体的路径归组）', async () => {
    const dir = path.join(home, 'nb-groups-parent')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered', dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const changed = { ...base, dailyDir: 'notes' }

    expect(notebookLib.structureStatus(changed).expectedOverlaps).toEqual([])
    expect(notebookLib.fixGroupConfig(changed).changed).toBe(true)
    const st = notebookLib.structureStatus(changed)
    expect(st.groups[0].actualPaths).toEqual(['notes'])
    expect(st.groupsOk).toBe(true)
  })

  it('未加引号的组头：识别、不追加重复组（曾把 config 写成重复表，zk 拒读），--fix 仍能改 paths / 组头', async () => {
    const dir = path.join(home, 'nb-groups-bare')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const file = path.join(dir, '.zk', 'config.toml')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
      .replaceAll('[group."daily"]', '[group.daily]')
      .replaceAll('[group."daily".note]', '[group.daily.note]'))

    expect(notebookLib.structureStatus(base).groupsOk).toBe(true)
    const again = await notebookLib.ensureNotebook(base)
    expect(again.groupsAdded).toEqual([])
    expect(again.groupWarnings).toEqual([])
    const text = fs.readFileSync(file, 'utf8')
    // 回归：认不出裸键表头就会追加 [group."daily"] —— 同名 TOML 表定义两次，zk 拒读整个配置
    expect(text.match(/^\[group\.daily\]$/gm)?.length).toBe(1)
    expect(text).not.toContain('[group."daily"]')
    await zk.indexNotebook(base) // zk 真的读得懂这份配置

    const fixed = notebookLib.fixGroupConfig({ ...base, dailyDir: 'entries' })
    expect(fixed.changed).toBe(true)
    expect(fixed.updates.some((u) => u.action === 'paths')).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toContain('paths = ["entries"]')

    const renamed = notebookLib.fixGroupConfig({ ...base, dailyDir: 'entries', dailyGroup: 'diary' })
    expect(renamed.updates.some((u) => u.action === 'rename' && u.from === 'daily')).toBe(true)
    const after = fs.readFileSync(file, 'utf8')
    expect(after).toContain('[group."diary"]')
    expect(after).toContain('[group."diary".note]')
    expect(after).not.toContain('[group.daily]')
  })

  it('省略 paths 的 group 按同名目录占位：不追加同路径组（zk 语义）', async () => {
    const dir = path.join(home, 'nb-groups-implicit')
    const base = store.normalizeConfig({ notebook: dir, zkPath: zkBin, dailyDir: 'journal' })
    await notebookLib.ensureNotebook(base)
    const file = path.join(dir, '.zk', 'config.toml')
    // 用户自己写的组：没写 paths —— zk 把它当成 paths = ["journal"]（组名 = 目录）
    const text = fs.readFileSync(file, 'utf8')
      .replace(/# dsh-zdiary-kit：日记笔记组[\s\S]*?template = "daily\.md"\n/, '')
    fs.writeFileSync(file, text + '\n# 用户自己的\n[group."journal"]\n')

    const st = notebookLib.structureStatus(base)
    expect(st.groupsOk).toBe(false)
    expect(st.groups[0].conflict).toBe('journal')
    const res = await notebookLib.ensureNotebook(base)
    expect(res.groupsAdded).toEqual([])
    expect(res.groupWarnings.some((w) => w.includes('已被 group "journal" 占用'))).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).not.toContain('[group."daily"]')
    await zk.indexNotebook(base)
  })
})

describe('记忆生命周期', () => {
  const buildMem = (files: Record<string, string>, budget = 300) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m2-'))
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
    try {
      const cfg = store.normalizeConfig({ notebook: dir, memoryBudgetWords: budget })
      return { cfg, payload: memory.buildMemoryPayload(cfg), dir }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('按最旧日期丢条目，目录按文件位置而不是丢弃顺序', () => {
    const entry = (label: string, date: string, word: string) =>
      `- ${label} 结论（${date}） ` + `${word} `.repeat(30)
    const body = [
      '# 记忆',
      '',
      entry('B', '2025-06-01', 'bword'),
      entry('A', '2025-01-01', 'aword'),
      entry('C', '2025-09-01', 'cword'),
      entry('D', '2026-01-01', 'dword'),
    ].join('\n')
    const { payload } = buildMem({ 'MEMORY.md': body }, 120)

    expect(payload.truncatedWords).toBeGreaterThan(0)
    // 丢的是最旧的两条（A / B），而不是文件末尾的两条（C / D 还在正文里）
    expect(payload.text).not.toContain('- A 结论')
    expect(payload.text).not.toContain('- B 结论')
    expect(payload.text).toContain('- C 结论')
    expect(payload.text).toContain('- D 结论')
    // 目录按原文件位置排：B（第一条）在 A 之前，尽管先被丢的是 A
    expect(payload.text).toContain('§B 结论')
    expect(payload.text).toContain('§A 结论')
    expect(payload.text.indexOf('§B 结论')).toBeLessThan(payload.text.indexOf('§A 结论'))
  })

  it('一条日期都没有时退回尾部丢，并在 notice 里说明', () => {
    const body = [
      '# 记忆',
      ...Array.from({ length: 8 }, (_, i) => `- 第 ${i + 1} 条：没有日期的结论，内容不长但足够占预算。`),
    ].join('\n')
    const { payload } = buildMem({ 'MEMORY.md': body }, 60)
    expect(payload.truncatedWords).toBeGreaterThan(0)
    expect(payload.text).not.toContain('第 8 条')
    expect(payload.text).toContain('只能按位置丢')
  })

  it('退役条目：注入省略（含缩进续行 / 子列表）、notice 计数、大小写都算', () => {
    const body = [
      '# 记忆',
      '',
      '- 活条目（2026-01-01）[[notes/keep.md]]',
      '- [Superseded 2026-02-01] 旧条目 → [[notes/new.md]]',
      '  - 旧条目的子列表，也不该留下',
      '  这一行是旧条目的续行，不该留下',
      '- 末尾的活条目（2026-03-01）',
      '',
    ].join('\n')
    const { payload } = buildMem({ 'MEMORY.md': body })
    // 缩进子列表属于上一条顶层条目，不能另起一条逃过退役省略
    expect(memoryFormat.splitMemoryEntries(body)).toHaveLength(3)
    expect(payload.text).toContain('活条目')
    expect(payload.text).toContain('末尾的活条目')
    expect(payload.text).not.toContain('旧条目')
    expect(payload.text).not.toContain('子列表')
    expect(payload.text).not.toContain('续行')
    expect(payload.text).toContain('已省略 1 条退役条目')
    // 退役不是截断：truncatedWords 不把省略算进去
    expect(payload.truncatedWords).toBe(0)
  })

  it('dream：退役行的链接仍算已晋升，旧标题不再算', async () => {
    const dir = path.join(home, 'nb-m2-dream')
    const cfg = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfg)
    const reused = await zk.createNote(cfg, { title: '重复标题的旧结论', dir: 'notes/concepts', content: '正文 #keep' })
    const successor = await zk.createNote(cfg, { title: '新结论替代旧结论', dir: 'notes/concepts', content: '正文 #keep' })
    fs.writeFileSync(path.join(dir, 'archive', '旧结论.md'), '# 旧\n')
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
      '# 记忆',
      `- [superseded 2026-02-01] 重复标题的旧结论 → [[${successor.path}]]`,
      '- 老结论（2025-01-01）[[notes/已经不存在.md]]',
      '- 显式引用归档（2026-10-25）[[archive/旧结论.md]]',
      '',
    ].join('\n'))

    const dream = await dreamLib.dreamNotebook(cfg, { days: 7 })
    // 链接匹配用原文：退役行里的 → [[新结论]] 是合法的已晋升指针
    expect(dream.alreadyPromoted.map((n) => n.path)).toContain(successor.path)
    expect(dream.alreadyPromoted.find((n) => n.path === successor.path)?.promotedBy).toBe('link')
    // 标题匹配用 strip 之后的正文：旧标题不再算已晋升，复用同名的笔记回到候选
    expect(dream.newNotes.map((n) => n.path)).toContain(reused.path)
    // 退役候选：来源不存在 + 超过 90 天未复核；退役行本身不进候选
    expect(dream.retireCandidates.map((c) => c.reason)).toContain('source-missing')
    expect(dream.retireCandidates.map((c) => c.entry).some((e) => e.includes('老结论'))).toBe(true)
    expect(dream.retireCandidates.map((c) => c.entry).some((e) => e.includes('重复标题的旧结论'))).toBe(false)
    // 显式写 archive/ 的链接是有意引用旧结论（与 lint 同口径）：不算来源断了，不进退役候选
    expect(dream.retireCandidates.map((c) => c.entry).some((e) => e.includes('显式引用归档'))).toBe(false)
    // 余量与注入同一口径
    expect(dream.memory.budget).toBe(cfg.memoryBudgetWords)
    expect(dream.memory.totalWords).toBeGreaterThanOrEqual(dream.memory.words)
  })

  it('memoryUsage：words 与 payload 一致，totalWords 含框，余量可以为负', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m2-usage-'))
    try {
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), '# 记忆\n\n- 结论（2026-01-01）\n')
      const cfg = store.normalizeConfig({ notebook: dir, memoryBudgetWords: 300 })
      const payload = memory.buildMemoryPayload(cfg)
      const usage = memory.memoryUsage(cfg)
      expect(usage.words).toBe(payload.words)
      expect(usage.totalWords).toBe(memory.countWords(payload.text))
      expect(usage.totalWords).toBeGreaterThan(usage.words)
      expect(usage.headroom).toBe(300 - usage.totalWords)

      // AGENTS 硬规则不截断：内容没超、整段载荷超了，余量为负
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'rule '.repeat(400))
      const over = memory.memoryUsage(cfg)
      expect(over.headroom).toBeLessThan(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stale：89 / 90 天不报、91 天报；非法日期不算有日期', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m2-stale-'))
    try {
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# 记忆',
        '- 八十九天（2026-03-04）',
        '- 九十天（2026-03-03）',
        '- 九十一天（2026-03-02）',
        '- 坏日期（2026-99-99）',
        '',
      ].join('\n'))
      const cfg = store.normalizeConfig({ notebook: dir })
      const bucket = lintLib.memoryLinkIssues(cfg, [], { staleDays: 90, now: new Date(2026, 5, 1) })
      expect(bucket.stale.total).toBe(1)
      expect(bucket.stale.items[0]).toMatchObject({ date: '2026-03-02', age: 91 })
      expect(bucket.undated).toBe(1)
      expect(lintLib.formatMemoryLinks(bucket)).toContain('1 条超过 90 天未复核')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('注入载荷不再携带过期来源计数（0650cee 回退）', () => {
  test('来源已废弃的活条目只留在 lint / dream，注入文本无 staleSources、无过期 notice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-stale-'))
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'notes', 'former.md'), '---\ntitle: 旧来源\nstatus: superseded\n---\n\n旧正文\n')
    const body = '# 记忆\n\n- 2026-01-01 结论甲 [[notes/former]]\n'
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), body)
    try {
      const p = memory.buildMemoryPayload(store.normalizeConfig({ notebook: dir }))
      expect(p.text).toBe(
        '<system-reminder>\n以下内容由 zdiary 从知识库根目录读出，是长期约定与记忆；工作约定放在 AGENTS.md，不要写进 MEMORY.md。\n\n## MEMORY.md\n\n# 记忆\n\n- 2026-01-01 结论甲 [[notes/former]]\n</system-reminder>',
      )
      expect(p.text).not.toContain('来源已废弃')
      expect('staleSources' in p).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('structure: layered', () => {
  const layeredDir = path.join(home, 'nb-layered')
  const layered = store.normalizeConfig({ notebook: layeredDir, zkPath: zkBin, structure: 'layered' })

  it('一次建好目录 / 三套模板 / 五个 group，第二次零改动', async () => {
    const first = await notebookLib.ensureNotebook(layered)
    expect(first.initialized).toBe(true)
    expect(first.groupsAdded).toEqual(['daily', 'source', 'concept', 'entity', 'pattern'])
    expect(first.templatesWritten.sort()).toEqual(['daily.md', 'entry.md', 'source.md'])
    for (const dir of ['raw', 'notes/sources', 'notes/concepts', 'notes/entities', 'notes/patterns', 'archive']) {
      expect(fs.existsSync(path.join(layeredDir, dir))).toBe(true)
    }
    const toml = fs.readFileSync(path.join(layeredDir, '.zk', 'config.toml'), 'utf8')
    for (const group of ['daily', 'source', 'concept', 'entity', 'pattern']) expect(toml).toContain(`[group."${group}"]`)
    // group 的 paths 必须跟实际建的目录逐字对上（entity → entities，不是 entitys）
    for (const dir of ['sources', 'concepts', 'entities', 'patterns']) expect(toml).toContain(`paths = ["notes/${dir}"]`)
    expect(toml).not.toContain('notes/entitys')
    expect(toml).toContain('filename = \'{{slug title}}\'')
    expect(toml).toContain('type = "concept"')

    const again = await notebookLib.ensureNotebook(layered)
    expect(again.dirsCreated).toEqual([])
    expect(again.templatesWritten).toEqual([])
    expect(again.groupsAdded).toEqual([])
  })

  it('模板都含 {{content}}，用模板建的笔记有 type/title/date 且正文在', async () => {
    for (const name of ['daily.md', 'source.md', 'entry.md']) {
      const body = fs.readFileSync(path.join(layeredDir, '.zk', 'templates', name), 'utf8')
      expect(body).toContain('{{content}}')
    }
    const created = await zk.createNote(layered, {
      title: '分层概念笔记',
      dir: 'notes/concepts',
      content: '这条正文必须落进 {{content}} 的位置。 #visible',
    })
    const raw = fs.readFileSync(created.absPath, 'utf8')
    expect(raw).toContain('type: concept')
    expect(raw).toContain('title: 分层概念笔记')
    expect(raw).toMatch(/date: \d{4}-\d{2}-\d{2}/)
    expect(raw).toContain('这条正文必须落进')
  })

  it('meta 文件与 raw/archive 不进入检索与统计', async () => {
    fs.writeFileSync(path.join(layeredDir, 'AGENTS.md'), '# 约定\n\nUNIQUE-META-TOKEN #metaonly\n')
    fs.writeFileSync(path.join(layeredDir, 'raw', 'clip.md'), '# 素材\n\nUNIQUE-RAW-TOKEN #rawtag\n')
    fs.writeFileSync(path.join(layeredDir, 'archive', 'old.md'), '# 旧结论\n\n#archivetag\n')
    await zk.indexNotebook(layered)
    const meta = await zk.searchNotes(layered, { query: 'UNIQUE-META-TOKEN' })
    const raw = await zk.searchNotes(layered, { query: 'UNIQUE-RAW-TOKEN' })
    expect(meta.length).toBe(0)
    expect(raw.length).toBe(0)
    const stats = await zk.notebookStats(layered)
    expect(stats.notes).toBe(1) // 只有 notes/concepts 里那篇
    expect(stats.tags).toBe(1) // raw / meta / archive 的标签不参与统计
    const all = await zk.searchNotes(layered, { limit: 50 })
    expect(all.some((n) => n.path.startsWith('.zk/'))).toBe(false)
  })

  it('name：文件名不再跟标题走，同目录的重复标题仍然拦下', async () => {
    const created = await zk.createNote(layered, {
      title: '给中文标题配短文件名',
      name: '短文件名',
      dir: 'notes/concepts',
      content: '正文',
    })
    expect(created.path).toBe('notes/concepts/短文件名.md')
    expect(fs.readFileSync(created.absPath, 'utf8')).toContain('title: 给中文标题配短文件名')

    // 文件名和标题脱钩后 zk 的 slug 撞名就失效了：同目录同名标题要在建之前拦住
    await expect(zk.createNote(layered, {
      title: '给中文标题配短文件名',
      name: '另一个短名',
      dir: 'notes/concepts',
    })).rejects.toThrow(/同目录下已有同名笔记/)
    expect(fs.existsSync(path.join(layeredDir, 'notes/concepts/另一个短名.md'))).toBe(false)
  })
})

describe('建完收尾：摘要', () => {
  const collideDir = path.join(home, 'nb-collide')
  const collide = store.normalizeConfig({ notebook: collideDir, zkPath: zkBin, structure: 'layered' })
  const flatDir = path.join(home, 'nb-summary-flat')
  const flat = store.normalizeConfig({ notebook: flatDir, zkPath: zkBin })

  it('正文自带 ## Content：原样留着，建完不做静默折叠', async () => {
    await notebookLib.ensureNotebook(collide)
    const created = await zk.createNote(collide, {
      title: '正文带小节',
      dir: 'notes/concepts',
      content: '## Content\n\n正文一句',
    })
    const raw = fs.readFileSync(created.absPath, 'utf8')
    // 模板空壳 + 正文那一节都在：重复标题靠 body 的入参说明预防，不靠事后删正文
    expect(raw.match(/^## Content$/gm)?.length).toBe(2)
    expect(raw).toContain('正文一句')
  })

  it('P2：正文以 ## 开头时点出空着的模板内容槽，正文一个字不改', async () => {
    await notebookLib.ensureNotebook(collide)
    const created = await zk.createNote(collide, {
      title: '空壳小节',
      dir: 'notes/concepts',
      content: '## 一句话\n\n正文一句',
    })
    expect(created.emptyTemplateSections).toEqual(['Content'])
    // 只提示、不静默折叠：模板那一节还在（删不删由调用方决定）
    const raw = fs.readFileSync(created.absPath, 'utf8')
    expect(raw).toContain('## Summary\n\n## Content\n\n## 一句话')

    const commented = await zk.createNote(collide, {
      title: '带注释的空壳',
      dir: 'notes/concepts',
      content: '<!-- 占位 -->\n\n  ## 自定义\n\n正文一句',
    })
    expect(commented.emptyTemplateSections).toEqual(['Content'])

    // 正文写在 Content 下面：没有空壳，不误报
    const plain = await zk.createNote(collide, { title: '正常小节', dir: 'notes/concepts', content: '正文一句' })
    expect(plain.emptyTemplateSections).toEqual([])

    // 来源模板的两个内容槽都在 {{content}} 之前：正文一开头就是 ## 就都空着
    const source = await zk.createNote(collide, {
      title: '空壳来源',
      dir: 'notes/sources',
      type: 'source',
      content: '## 核心做法\n\n做法一句',
    })
    expect(source.emptyTemplateSections).toEqual(['Key claims', 'Quotes'])
  })

  it('summary 填进模板里空着的 ## Summary', async () => {
    await notebookLib.ensureNotebook(collide)
    const created = await zk.createNote(collide, {
      title: '带摘要',
      dir: 'notes/concepts',
      summary: '一句话摘要',
      content: '正文一句',
    })
    expect(created.summaryApplied).toBe(true)
    expect(created.summaryWarning).toBeUndefined()
    const raw = fs.readFileSync(created.absPath, 'utf8')
    expect(raw.match(/^## Summary$/gm)?.length).toBe(1)
    expect(raw).toContain('## Summary\n\n一句话摘要\n\n## Content')
    expect(raw).toContain('## Content\n\n正文一句')
  })

  it('flat：没有这一小节就在一级标题下面补一节；新笔记自带稳定 id', async () => {
    await notebookLib.ensureNotebook(flat)
    const created = await zk.createNote(flat, { title: '扁平带摘要', summary: '扁平摘要', content: '正文' })
    expect(created.summaryApplied).toBe(true)
    const raw = fs.readFileSync(created.absPath, 'utf8')
    // 稳定 ID 给没有 frontmatter 的 flat 笔记补一个最小块：正文形状必须逐字不变
    const { fields, body } = fm.parseFrontmatter(raw)
    expect(fields.id).toMatch(/^[0-9a-f]{10}$/)
    expect(body.replace(/^\n+/, '').startsWith('# 扁平带摘要\n\n## Summary\n\n扁平摘要\n\n正文')).toBe(true)
  })

  it('summary 是空白：当作没给，不写也不告警', async () => {
    const created = await zk.createNote(collide, {
      title: '空白摘要',
      dir: 'notes/concepts',
      summary: '   ',
      content: '正文',
    })
    expect(created.summaryApplied).toBe(false)
    expect(created.summaryWarning).toBeUndefined()
    const raw = fs.readFileSync(created.absPath, 'utf8')
    expect(raw).toContain('## Summary\n\n## Content')
  })

  it('正文自己写了 Summary：不覆盖，返回 summaryApplied=false 并给出原因', async () => {
    const created = await zk.createNote(collide, {
      title: '正文自带摘要',
      dir: 'notes/concepts',
      summary: '参数里的摘要',
      content: '## Summary\n\n正文里的摘要',
    })
    expect(created.summaryApplied).toBe(false)
    expect(created.summaryWarning).toContain('summary 没写进去')
    const raw = fs.readFileSync(created.absPath, 'utf8')
    // 模板那段空壳也留着（只填不删），所以这里是两节 —— 这正是要告警的原因
    expect(raw.match(/^## Summary$/gm)?.length).toBe(2)
    expect(raw).toContain('正文里的摘要')
    expect(raw).not.toContain('参数里的摘要')
  })
})

describe('notes', () => {
  it('withTags：正文里已经写过的标签不再重复追加', () => {
    expect(zk.withTags('正文\n\n#素材 #来源', ['素材', '来源'])).toBe('正文\n\n#素材 #来源')
    expect(zk.withTags('正文 #素材', ['素材', '来源'])).toBe('正文 #素材\n\n#来源')
    // 边界：#素材库 不是 #素材
    expect(zk.withTags('正文 #素材库', ['素材'])).toBe('正文 #素材库\n\n#素材')
  })

  it('创建 → 搜索 → 读取', async () => {
    const created = await zk.createNote(cfg, {
      title: '卡片盒笔记法',
      content: zk.withTags('把想法写成原子笔记，再用双链连起来。', ['zettelkasten', 'method']),
    })
    expect(created.path.startsWith('notes/')).toBe(true)
    const disk = fs.readFileSync(created.absPath, 'utf8')
    expect(disk).toContain('# 卡片盒笔记法')
    expect(disk).toContain('#zettelkasten')

    const hits = await zk.searchNotes(cfg, { query: '原子笔记', limit: 5 })
    expect(hits.map((n) => n.path)).toContain(created.path)
    expect(hits[0].tags).toContain('zettelkasten')

    const doc = await zk.readNote(cfg, created.path)
    expect(doc.title).toBe('卡片盒笔记法')
    expect(doc.content).toContain('双链')
    expect(doc.chars).toBeGreaterThan(10)
  })

  it('flat 模式同名标题也直接报错（不依赖随机文件名撞名）', async () => {
    const first = await zk.createNote(cfg, { title: 'flat 同名标题', content: '第一次的正文' })
    await expect(zk.createNote(cfg, { title: 'flat 同名标题', content: '第二次的正文' })).rejects.toThrow(/同名笔记已存在/)
    expect(fs.readFileSync(first.absPath, 'utf8')).toContain('第一次的正文')
    expect(fs.readFileSync(first.absPath, 'utf8')).not.toContain('第二次的正文')
  })

  it('name 指定文件名：标题 / 正文不动，只换路径；扩展名不重复', async () => {
    const created = await zk.createNote(cfg, { title: '命名参数', name: '短名.md', content: '正文还在' })
    expect(path.basename(created.path)).toBe('短名.md')
    const disk = fs.readFileSync(created.absPath, 'utf8')
    expect(disk).toContain('# 命名参数')
    expect(disk).toContain('正文还在')
    expect((await zk.readNote(cfg, created.path)).title).toBe('命名参数')
  })

  it('name 撞名 / 非法字符：建之前就报错，目录里不多出文件', async () => {
    const dirAbs = path.dirname((await zk.createNote(cfg, { title: '占位标题', name: '占位文件' })).absPath)
    const before = fs.readdirSync(dirAbs).length
    await expect(zk.createNote(cfg, { title: '另一个标题', name: '占位文件' })).rejects.toThrow(/同名笔记已存在/)
    await expect(zk.createNote(cfg, { title: '越界标题', name: 'notes/越界' })).rejects.toThrow(/不能用的字符/)
    await expect(zk.createNote(cfg, { title: '空名标题', name: '  ' })).rejects.toThrow(/不能为空/)
    expect(fs.readdirSync(dirAbs).length).toBe(before)
  })

  it('扫描失败时：layered 照建（fail-open），flat 仍然拦下（fail-closed）', async () => {
    // 造一个「全库扫描一定失败」的版本：不伪装 zk 二进制，两个平台都能跑
    const boom: zk.NoteScan = async () => { throw new zk.ZkError('boom: 全库扫描挂了') }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-scan-'))
    const flatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-scan-flat-'))
    try {
      // layered：同名由 zk 自己拒，归档提醒只是附加信息 —— 扫不动也要照建，宁可少一条提醒
      const layered = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
      await notebookLib.ensureNotebook(layered)
      const built = await zk.createNote(layered, { title: '扫描挂掉也照建', dir: 'notes/concepts', content: '正文' }, undefined, boom)
      expect(fs.existsSync(built.absPath)).toBe(true)
      expect(built.archived).toEqual([])

      // flat：标题查重是写入前的硬门槛（不查会静默丢正文）—— 扫不了就不建
      const flat = store.normalizeConfig({ notebook: flatDir, zkPath: zkBin })
      await notebookLib.ensureNotebook(flat)
      await expect(zk.createNote(flat, { title: 'flat 扫不了就不建', content: '正文' }, undefined, boom)).rejects.toThrow(/boom/)
      expect(fs.readdirSync(path.join(flatDir, flat.notesDir))).toHaveLength(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(flatDir, { recursive: true, force: true })
    }
  })

  it('标签过滤与日期过滤', async () => {
    const byTag = await zk.searchNotes(cfg, { tags: ['zettelkasten'] })
    expect(byTag.length).toBe(1)
    const recent = await zk.searchNotes(cfg, { since: '2000-01-01' })
    expect(recent.length).toBeGreaterThan(0)
    const none = await zk.searchNotes(cfg, { query: '绝对不可能出现的词xyzzy' })
    expect(none.length).toBe(0)
  })

  it('追加与双链（幂等）', async () => {
    const a = await zk.createNote(cfg, { title: '来源 A', content: 'A 的内容' })
    const b = await zk.createNote(cfg, { title: '目标 B', content: 'B 的内容' })

    const appended = zk.appendToNote(cfg, a.path, '补一条证据', { heading: '补充' })
    expect(appended.path).toBe(a.path)
    expect(fs.readFileSync(a.absPath, 'utf8')).toContain('## 补充\n\n补一条证据')

    const linked = await zk.linkNotes(cfg, a.path, '目标 B')
    expect(linked.added).toBe(true)
    expect(linked.link).toBe('[[notes/' + b.path.split('/')[1].replace(/\.md$/, '') + ']]')
    expect(fs.readFileSync(a.absPath, 'utf8')).toContain('## Links')

    const again = await zk.linkNotes(cfg, a.path, b.path)
    expect(again.added).toBe(false)
    expect(fs.readFileSync(a.absPath, 'utf8').match(/\[\[notes\//g)?.length).toBe(1)
  })

  it('错链：路径形态目标不存在就拒绝，不拿检索 top1 冒充（真机事故回归）', async () => {
    const a = await zk.createNote(cfg, { title: '错链来源', content: '正文，还没有链接' })
    // 库里有标题相近的笔记：旧实现的 findNote 会退回全文检索，把它当成目标链上
    await zk.createNote(cfg, { title: '1017提升空间', content: '空间正文' })
    await expect(zk.linkNotes(cfg, a.path, 'notes/concepts/转发等于转嫁理解成本'))
      .rejects.toThrow(/找不到要链接的笔记/)
    expect(fs.readFileSync(a.absPath, 'utf8')).not.toContain('[[')

    // 双链写的是不带后缀的 stem：路径补 .md 后能精确命中磁盘
    const b = await zk.createNote(cfg, { title: '错链精确目标', content: '正文' })
    const linked = await zk.linkNotes(cfg, a.path, b.path.replace(/\.md$/, ''))
    expect(linked.link).toBe('[[' + b.path.replace(/\.md$/, '') + ']]')

    // 标题只认归一化后精确相等：多一个字就是「找不到」，不当模糊匹配
    await expect(zk.linkNotes(cfg, a.path, '错链精确目标的')).rejects.toThrow(/找不到要链接的笔记/)
    // findNote 同一口径：路径形态不存在就是 null，不退化成关键词检索
    expect(await zk.findNote(cfg, 'notes/concepts/转发等于转嫁理解成本')).toBeNull()
  })

  it('双链小节沿用旧标题「## 链接」', async () => {
    const a = await zk.createNote(cfg, { title: '旧格式 A', content: '内容' })
    const b = await zk.createNote(cfg, { title: '旧格式 B', content: '内容' })
    fs.appendFileSync(a.absPath, '\n## 链接\n', 'utf8')
    await zk.linkNotes(cfg, a.path, b.path)
    const text = fs.readFileSync(a.absPath, 'utf8')
    expect(text).not.toContain('## Links')
    expect(text.match(/^## /gm)?.length).toBe(1)
    expect(text).toContain('[[notes/')
  })

  it('拒绝笔记本外面的路径', async () => {
    expect(() => zk.absPathOf(cfg, '../../etc/passwd')).toThrow(/不在笔记本里/)
  })

  it('统计', async () => {
    const stats = await zk.notebookStats(cfg)
    expect(stats.notes).toBeGreaterThanOrEqual(3)
    expect(stats.tags).toBeGreaterThanOrEqual(1)
    expect(stats.brokenLinks).toBe(0)
  })
})

describe('frontmatter', () => {
  test('只改指定标量，其余行原样保留', () => {
    const src = '---\ntype: concept\ntitle: 带: 冒号 的标题\ntags: []\nstatus: active\n---\n\n# 标题\n\n正文\n'
    const out = fm.setFrontmatter(src, { status: 'superseded' })
    expect(out).toContain('title: 带: 冒号 的标题')
    expect(out).toContain('tags: []')
    expect(out).toContain('status: superseded')
    expect(out.match(/^status:/gm)?.length).toBe(1)
    // 就地替换：字段仍在原来的行号上（顺序不动 → diff 只有那一行）
    expect(out.split('\n')[4]).toBe('status: superseded')
    expect(out.endsWith('# 标题\n\n正文\n')).toBe(true)
  })

  test('缺字段就追加；没有 frontmatter 就建一块（正文保持原样）', () => {
    const out = fm.setFrontmatter('# 无头笔记\n', { status: 'superseded', 'superseded-by': '[[notes/b]]' })
    expect(out.startsWith('---\n')).toBe(true)
    expect(out).toContain('superseded-by: [[notes/b]]')
    expect(out.endsWith('\n\n# 无头笔记\n')).toBe(true)
    expect(fm.parseFrontmatter(out).fields.status).toBe('superseded')
  })

  test('值为 undefined = 删掉该字段', () => {
    const out = fm.setFrontmatter('---\nstatus: superseded\nsuperseded-by: [[x]]\n---\n正文', { 'superseded-by': undefined })
    expect(out).not.toContain('superseded-by')
    expect(out).toContain('status: superseded')
  })

  test('没有 frontmatter 时 parse 返回原文，不吞行', () => {
    const p = fm.parseFrontmatter('# 标题\n\nstatus: 不是 frontmatter\n')
    expect(p.fields).toEqual({})
    expect(p.body).toBe('# 标题\n\nstatus: 不是 frontmatter\n')
  })
})

describe('结构化检索与废弃', () => {
  const dir = path.join(home, 'nb-m2')
  const m2 = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const note = (title: string, dirName: string, body: string) => zk.createNote(m2, { title, dir: dirName, content: body })

  it('撞名：第二次明确报错，第一篇内容一字不改', async () => {
    await notebookLib.ensureNotebook(m2)
    const first = await note('命名冲突', 'notes/concepts', '第一次的正文')
    await expect(note('命名冲突', 'notes/concepts', '第二次的正文')).rejects.toThrow(/同名笔记已存在/)
    const text = fs.readFileSync(first.absPath, 'utf8')
    expect(text).toContain('第一次的正文')
    expect(text).not.toContain('第二次的正文')
  })

  it('zk_search 的 type / status 过滤在 JS 层生效', async () => {
    const concept = await note('过滤概念', 'notes/concepts', '概念正文')
    const source = await note('过滤来源', 'notes/sources', '来源正文')
    const onlyConcept = await zk.searchNotes(m2, { type: ['concept'], limit: 50 })
    expect(onlyConcept.map((n) => n.path)).toContain(concept.path)
    expect(onlyConcept.every((n) => n.type === 'concept')).toBe(true)
    expect(onlyConcept.map((n) => n.path)).not.toContain(source.path)
    expect(onlyConcept[0].status).toBe('active')
    expect(onlyConcept[0].metadata.type).toBe('concept')
    const active = await zk.searchNotes(m2, { status: ['active'], limit: 50 })
    expect(active.length).toBeGreaterThan(0)
    const superseded = await zk.searchNotes(m2, { status: ['superseded'], limit: 50 })
    expect(superseded.length).toBe(0)
  })

  it('supersede 预演不改任何文件；执行后归档、重写入链、断链不增加', async () => {
    const oldNote = await note('旧结论', 'notes/concepts', '这是要被推翻的结论。')
    const newNote = await note('新结论', 'notes/concepts', '这是替代它的结论。')
    const source = await note('引用旧结论的来源', 'notes/sources', '来源正文')
    await zk.linkNotes(m2, source.path, oldNote.path)
    await zk.linkNotes(m2, newNote.path, oldNote.path)

    const brokenBefore = (await zk.searchNotes(m2, { brokenLinks: true, limit: 50 })).length
    expect(fs.readFileSync(source.absPath, 'utf8')).toContain('[[notes/concepts/')

    // ── 预演 ──
    const reason = '实测新值覆盖旧值'
    const dry = await zk.supersedeNote(m2, { path: oldNote.path, by: newNote.path, reason })
    expect(dry.dryRun).toBe(true)
    expect(dry.performed).toBe(false)
    expect(dry.archivePath).toBe(`archive/${oldNote.path}`)
    expect(dry.rewrittenLinks.map((r) => r.path).sort()).toEqual([newNote.path, source.path].sort())
    expect(fs.existsSync(oldNote.absPath)).toBe(true)
    expect(fs.readFileSync(oldNote.absPath, 'utf8')).toContain('status: active')
    expect(fs.readFileSync(oldNote.absPath, 'utf8')).not.toContain('supersede-reason')
    expect(dry.reason).toBe(reason)
    expect(fs.readFileSync(source.absPath, 'utf8')).toContain('[[notes/concepts/')

    // ── 执行 ──
    const done = await zk.supersedeNote(m2, { path: oldNote.path, by: newNote.path, reason, dryRun: false })
    expect(done.performed).toBe(true)
    expect(fs.existsSync(oldNote.absPath)).toBe(false)
    const archivedAbs = path.join(dir, done.archivePath)
    expect(done.archivePath.startsWith('archive/notes/concepts/')).toBe(true)
    const archived = fs.readFileSync(archivedAbs, 'utf8')
    expect(archived).toContain('status: superseded')
    expect(archived).toContain('superseded-by: [[')
    expect(done.reason).toBe(reason)
    expect(archived).toContain(`supersede-reason: "${reason}"`)
    expect(archived).toContain('这是要被推翻的结论。')
    expect(fs.readFileSync(newNote.absPath, 'utf8')).toContain('[[archive/notes/concepts/')
    expect(fs.readFileSync(source.absPath, 'utf8')).toContain('[[archive/notes/concepts/')

    // 断链数量不增加（入链在同一次调用里被重写）
    expect((await zk.searchNotes(m2, { brokenLinks: true, limit: 50 })).length).toBe(brokenBefore)

    // 默认查询看不到；include_archived 能看到
    const active = await zk.searchNotes(m2, { status: ['active'], limit: 50 })
    expect(active.map((n) => n.path)).not.toContain(oldNote.path)
    const withArchive = await zk.searchNotes(m2, { status: ['superseded'], includeArchived: true, limit: 50 })
    expect(withArchive.map((n) => n.path)).toContain(done.archivePath)

    // 重放幂等
    const replay = await zk.supersedeNote(m2, { path: done.archivePath, by: newNote.path, dryRun: false })
    expect(replay.alreadySuperseded).toBe(true)
    expect(replay.performed).toBe(false)
    expect(replay.reason).toBe(reason)
  })

  it('supersede-reason：单行、带冒号/引号也能安全落盘并读回', async () => {
    await notebookLib.ensureNotebook(m2)
    const a = await note('待废冒号甲', 'notes/concepts', '甲')
    const b = await note('替代冒号甲', 'notes/concepts', '乙')
    const reason = '旧值：\n已被 "新数据" 推翻'
    const r = await zk.supersedeNote(m2, { path: a.path, by: b.path, reason, dryRun: false })
    expect(r.reason).toBe('旧值： 已被 "新数据" 推翻')

    const text = fs.readFileSync(path.join(dir, r.archivePath), 'utf8')
    expect(text).toContain('supersede-reason: "旧值： 已被 \\"新数据\\" 推翻"')
    // 双引号标量走 JSON：读回来是原字符，不是带反斜杠的字面量
    expect(fm.parseFrontmatter(text).fields['supersede-reason']).toBe('旧值： 已被 "新数据" 推翻')

    const again = await zk.supersedeNote(m2, { path: r.archivePath, dryRun: false })
    expect(again.alreadySuperseded).toBe(true)
    expect(again.reason).toBe('旧值： 已被 "新数据" 推翻')
  })

  it('归档同名：能带出废弃原因（供 zk_new 提醒）', async () => {
    await notebookLib.ensureNotebook(m2)
    const oldNote = await note('同名旧结论甲', 'notes/concepts', '旧')
    const newNote = await note('同名新结论甲', 'notes/concepts', '新')
    await zk.supersedeNote(m2, { path: oldNote.path, by: newNote.path, reason: '数据源错了', dryRun: false })

    // 复用标题建新笔记：同一次全库扫描里就把归档那份的废弃原因带出来（不额外跑一次 zk）
    const reused = await zk.createNote(m2, { title: '同名旧结论甲', dir: 'notes/concepts', content: '又提一遍' })
    expect(reused.archived).toHaveLength(1)
    expect(reused.archived[0].path).toBe(`archive/${oldNote.path}`)
    expect(reused.archived[0].reason).toBe('数据源错了')
    expect((await zk.createNote(m2, { title: '没有这个标题', dir: 'notes/concepts', content: 'x' })).archived).toEqual([])
  })

  it('supersede 拒绝：替代者不存在 / 自己也是废弃的 / 目标不存在', async () => {
    const a = await note('待废弃甲', 'notes/concepts', '甲')
    const b = await note('待废弃乙', 'notes/concepts', '乙')
    await expect(zk.supersedeNote(m2, { path: a.path, by: '根本没有这篇' })).rejects.toThrow(/找不到替代笔记/)
    await expect(zk.supersedeNote(m2, { path: 'notes/concepts/不存在.md' })).rejects.toThrow(/笔记不存在/)
    await zk.supersedeNote(m2, { path: b.path, dryRun: false })
    await expect(zk.supersedeNote(m2, { path: a.path, by: `archive/${b.path}` })).rejects.toThrow(/归档/)
  })

  it('meta 文件不允许被 zk_supersede / zk_new / zk_link 触碰', async () => {
    await notebookLib.ensureNotebook(m2)
    const memoryPath = path.join(dir, 'MEMORY.md')
    fs.writeFileSync(memoryPath, '# 记忆\n\nMETA-GUARD\n')

    await expect(zk.supersedeNote(m2, { path: 'MEMORY.md', dryRun: false })).rejects.toThrow(/meta/)
    expect(fs.existsSync(memoryPath)).toBe(true)
    expect(fs.readFileSync(memoryPath, 'utf8')).toContain('META-GUARD')

    await expect(zk.createNote(m2, { title: '注入内容', name: 'MEMORY', dir: '.', content: 'x' })).rejects.toThrow(/meta/)
    expect(fs.readFileSync(memoryPath, 'utf8')).toContain('META-GUARD')

    const linked = await note('链接 meta 的笔记', 'notes/concepts', '正文')
    await expect(zk.linkNotes(m2, linked.path, 'MEMORY.md')).rejects.toThrow(/meta/)
    await expect(zk.linkNotes(m2, 'MEMORY.md', linked.path)).rejects.toThrow(/meta/)
  })

  it('meta 文件与 raw 不进检索；归档默认不进、include_archived 才进', async () => {
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), '## 记忆\n\nM2-META-TOKEN\n')
    fs.writeFileSync(path.join(dir, 'raw', 'clip.md'), '# 素材\n\nM2-RAW-TOKEN\n')
    await zk.indexNotebook(m2)
    expect((await zk.searchNotes(m2, { query: 'M2-META-TOKEN' })).length).toBe(0)
    expect((await zk.searchNotes(m2, { query: 'M2-RAW-TOKEN' })).length).toBe(0)
    const archivedVisible = await zk.searchNotes(m2, { includeArchived: true, limit: 50 })
    expect(archivedVisible.some((n) => n.path.startsWith('archive/'))).toBe(true)
    const archivedHidden = await zk.searchNotes(m2, { limit: 50 })
    expect(archivedHidden.some((n) => n.path.startsWith('archive/'))).toBe(false)
  })
})

describe('改名不断链', () => {
  const dir = path.join(home, 'nb-m7')
  const m7 = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const note = (title: string, dirName: string, body: string) => zk.createNote(m7, { title, dir: dirName, content: body })

  it('预演不改文件；执行后搬走文件，并把入链 / 别名 / 锚点 / Markdown 链接 / meta 一起改到位', async () => {
    await notebookLib.ensureNotebook(m7)
    const target = await note('改名目标', 'notes/concepts', '被引用的正文')
    const neighbor = await note('改名目标的邻居', 'notes/concepts', '邻居正文')
    const stem = path.basename(target.path, '.md')
    const neighborStem = path.basename(neighbor.path, '.md')

    // 它自己的链接：wiki 按文件名解析（换目录不受影响），Markdown 才是相对路径
    await zk.appendToNote(m7, target.path, `见 [[${neighborStem}]] 和 [邻居](../concepts/${neighborStem}.md)`)

    // 三种入链写法：根相对、带别名、带锚点；外加一条 Markdown 链接
    const rootSource = await note('根相对来源', 'notes/sources', `正文 [[${target.path.replace(/\.md$/, '')}]]`)
    const siblingSource = await note('同目录来源', 'notes/concepts', `正文 [[${stem}]]`)
    fs.appendFileSync(rootSource.absPath, `\n[[${target.path.replace(/\.md$/, '')}|别名]] [[${target.path.replace(/\.md$/, '')}#小节]]\n\n[x](../concepts/${stem}.md)\n`)
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), `## 记忆\n\n- 结论见 [[${target.path.replace(/\.md$/, '')}]]\n`)
    // 归档里的笔记也链向活笔记：不在 lint / 默认图里，但同样会断
    const oldSource = await note('归档里的来源', 'notes/concepts', `旧来源 [[${target.path.replace(/\.md$/, '')}]]`)
    await zk.supersedeNote(m7, { path: oldSource.path, dryRun: false })
    const archivedSourcePath = `archive/${oldSource.path}`

    const brokenBefore = (await zk.searchNotes(m7, { brokenLinks: true, limit: 50 })).length
    const newRel = 'notes/patterns/deep/改名之后.md'

    // ── 预演 ──
    const dry = await zk.renameNote(m7, { path: target.path, to: newRel })
    expect(dry.dryRun).toBe(true)
    expect(dry.performed).toBe(false)
    expect(dry.newPath).toBe(newRel)
    expect(dry.rewrittenLinks.map((r) => r.path).sort()).toEqual([rootSource.path, siblingSource.path, 'MEMORY.md', archivedSourcePath].sort())
    expect(dry.missingLinks).toEqual([])
    expect(dry.selfRewritten).toBe(1)
    expect(fs.existsSync(target.absPath)).toBe(true)
    expect(fs.existsSync(path.join(dir, newRel))).toBe(false)
    expect(fs.readFileSync(rootSource.absPath, 'utf8')).toContain(stem)

    // ── 执行 ──
    const done = await zk.renameNote(m7, { path: target.path, to: newRel, dryRun: false })
    expect(done.performed).toBe(true)
    expect(fs.existsSync(target.absPath)).toBe(false)
    expect(fs.readFileSync(path.join(dir, newRel), 'utf8')).toContain('被引用的正文')
    const newStem = newRel.replace(/\.md$/, '')

    const rootText = fs.readFileSync(rootSource.absPath, 'utf8')
    expect(rootText).toContain(`[[${newStem}]]`)
    expect(rootText).toContain(`[[${newStem}|别名]]`)
    expect(rootText).toContain(`[[${newStem}#小节]]`)
    expect(rootText).toContain('[x](../patterns/deep/改名之后.md)')
    expect(rootText).not.toContain(stem)

    // 只写文件名的 [[…]] 入链（zk 按全局文件名解析）：改名后要改成能解析的根路径写法
    expect(fs.readFileSync(siblingSource.absPath, 'utf8')).toContain('[[notes/patterns/deep/改名之后]]')
    // meta 文件不在 zk graph 里，也要跟着改
    expect(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')).toContain(`[[${newStem}]]`)
    expect(fs.readFileSync(path.join(dir, archivedSourcePath), 'utf8')).toContain(`[[${newStem}]]`)
    // 它自己正文：wiki 链接不动（按文件名解析），Markdown 相对链接按新目录重算
    const selfText = fs.readFileSync(path.join(dir, newRel), 'utf8')
    expect(selfText).toContain(`[[${neighborStem}]]`)
    expect(selfText).toContain(`[邻居](../../concepts/${neighborStem}.md)`)

    // 断链数不增加，新路径能被检索到
    expect((await zk.searchNotes(m7, { brokenLinks: true, limit: 50 })).length).toBe(brokenBefore)
    expect((await zk.searchNotes(m7, { paths: ['notes/patterns'], limit: 10 })).map((n) => n.path)).toContain(newRel)

    // 重放：原路径已经不存在
    await expect(zk.renameNote(m7, { path: target.path, to: 'notes/patterns/再来一次.md' })).rejects.toThrow(/笔记不存在/)
  })

  it('拒绝：目标占位 / 换成 meta / 日记 / raw / 归档 / 换格式', async () => {
    await notebookLib.ensureNotebook(m7)
    const a = await note('拒绝改名甲', 'notes/concepts', '甲')
    const b = await note('拒绝改名乙', 'notes/concepts', '乙')
    await expect(zk.renameNote(m7, { path: a.path, to: b.path })).rejects.toThrow(/占用/)
    await expect(zk.renameNote(m7, { path: a.path, to: 'MEMORY.md' })).rejects.toThrow(/meta/)
    await expect(zk.renameNote(m7, { path: a.path, to: 'notes/concepts/换成.txt' })).rejects.toThrow(/格式/)

    const daily = await zk.ensureDailyNote(m7)
    await expect(zk.renameNote(m7, { path: daily.path, to: 'journal/改名日记.md' })).rejects.toThrow(/日记/)

    fs.mkdirSync(path.join(dir, 'raw'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'raw', '素材.md'), '# 素材\n\n原文\n')
    await expect(zk.renameNote(m7, { path: 'raw/素材.md', to: 'notes/素材.md' })).rejects.toThrow(/只读/)

    const archived = await note('归档里的旧结论', 'notes/concepts', '旧')
    await zk.supersedeNote(m7, { path: archived.path, dryRun: false })
    await expect(zk.renameNote(m7, { path: `archive/${archived.path}`, to: 'notes/挪回来.md' })).rejects.toThrow(/归档/)
    // meta 文件本身也不许改名
    await expect(zk.renameNote(m7, { path: 'MEMORY.md', to: 'MEMO.md' })).rejects.toThrow(/meta/)
  })
})

describe('巡检与做梦', () => {
  const dir = path.join(home, 'nb-m3')
  const m3 = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const note = (title: string, dirName: string, body: string) =>
    zk.createNote(m3, { title, dir: dirName, content: body })

  it('lint：断链 / 孤儿 / 无标签 / 单向链接 / 陈旧 / 重名各自命中', async () => {
    await notebookLib.ensureNotebook(m3)
    const orphan = await note('孤岛概念', 'notes/concepts', '没人链我，我也没标签。')
    const cited = await note('被引用概念', 'notes/concepts', '有入链的正文 #cited')
    const source = await note('引用来源', 'notes/sources', '来源正文 #src')
    await zk.linkNotes(m3, source.path, cited.path)
    const broken = await note('断链概念', 'notes/concepts', '见 [[notes/nope]] #broken')
    const dupA = await note('同名标题', 'notes/concepts', '甲 #dup')
    const dupB = await note('同名标题', 'notes/patterns', '乙 #dup')
    const stale = await note('陈旧概念', 'notes/concepts', '很久没动 #stale')
    const dailyCited = await note('日记提过概念', 'notes/concepts', '只在日记里出现 #cited')
    const old = new Date(Date.now() - 120 * 86_400_000)
    fs.utimesSync(stale.absPath, old, old)
    const daily = await zk.ensureDailyNote(m3)
    // 日记 → 笔记是正常引用方向：被日记提过、但没回链日记，不该算「没接上」
    await zk.linkNotes(m3, daily.path, dailyCited.path)
    // 反过来（笔记 → 日记）也一样：日记不该被要求回链每篇被提到的笔记
    await zk.linkNotes(m3, cited.path, daily.path)
    await zk.indexNotebook(m3)

    const lint = await lintLib.lintNotebook(m3, { staleDays: 90, includeProvenance: true })
    expect(lint.notes).toBe(9)
    expect(lint.truncated).toBe(false)
    expect(lint.orphans.items.map((i) => i.path)).toContain(orphan.path)
    expect(lint.brokenLinks.items.map((i) => i.path)).toEqual([broken.path])
    expect(lint.tagless.items.map((i) => i.path)).toContain(orphan.path)
    // 笔记 → 笔记的单向链接照报；日记来源的不报（否则日记提过的每篇都常年挂在这里）
    expect(lint.oneWayLinks.items.map((i) => i.path)).toContain(cited.path)
    expect(lint.oneWayLinks.items.map((i) => i.path)).not.toContain(dailyCited.path)
    expect(lint.oneWayLinks.items.map((i) => i.path)).not.toContain(daily.path)
    // items 是目标 X，from 才是没回链的来源 S；zk_link 写进 ## Links，算 links 不算正文
    expect(lint.oneWayLinks.total).toBe(1)
    expect(lint.oneWayLinks.edges).toBe(1)
    expect(lint.oneWayLinks.bodyOnly).toBe(0)
    expect(lint.oneWayLinks.linksOnly).toBe(false)
    expect(lint.oneWayLinks.edgesTruncated).toBe(false)
    const citedItem = lint.oneWayLinks.items.find((i) => i.path === cited.path)
    expect(citedItem?.from).toEqual([source.path])
    expect(citedItem?.where).toBe('links')
    expect(lint.stale.items.map((i) => i.path)).toEqual([stale.path])
    expect(lint.stale.items[0].modified).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(lint.duplicateTitles.total).toBe(1)
    expect(lint.duplicateTitles.items[0].paths.sort()).toEqual([dupA.path, dupB.path].sort())
    // total 是命中数，items 只截前 50 —— 这里两类都要自洽
    // 日记天然无入链、无标签：不进这两类，否则真问题会被淹掉（断链仍照报）
    expect(lint.orphans.items.map((i) => i.path)).not.toContain(daily.path)
    expect(lint.tagless.items.map((i) => i.path)).not.toContain(daily.path)
    expect(lint.orphans.total).toBeGreaterThanOrEqual(lint.orphans.items.length)
    expect(lint.brokenLinks.total).toBe(1)
    // 没启用记忆层的库：不报这一项（files = 0），别给老 vault 添噪音
    expect(lint.memoryLinks).toEqual({
      files: 0, links: 0, total: 0, unlinked: 0, undated: 0,
      outOfOrder: 0, newestAt: 0, oldestTies: 0, oldestDate: '',
      retired: 0, retiredBroken: 0,
      stale: { total: 0, staleDays: 90, items: [] }, items: [],
    })
  })

  it('lint：单向链接带 from，并区分正文与 Links 小节', async () => {
    const oneWayDir = path.join(home, 'nb-oneway')
    const cfgOneWay = store.normalizeConfig({ notebook: oneWayDir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgOneWay)
    const note2 = (title: string, dirName: string, body: string) =>
      zk.createNote(cfgOneWay, { title, dir: dirName, content: body })
    const stem = (p: string): string => path.basename(p, '.md')

    const bodyTarget = await note2('正文目标', 'notes/concepts', '被正文引用。')
    const linksTarget = await note2('链接目标', 'notes/concepts', '被 Links 引用。')
    const afterTarget = await note2('小节后的目标', 'notes/concepts', '被小节后的正文引用。')
    const bodySource = await note2('正文来源', 'notes/sources',
      `第一段中文，先垫一点字节。\n\n见 [[${stem(bodyTarget.path)}]]。`)
    const linksSource = await note2('链接来源', 'notes/sources',
      `## 链接\n\n- [[${stem(linksTarget.path)}]]\n\n## 其他\n\n再看 [[${stem(afterTarget.path)}]]。`)
    await zk.indexNotebook(cfgOneWay)

    const lint = await lintLib.lintNotebook(cfgOneWay, { includeProvenance: true })
    const byTarget = new Map(lint.oneWayLinks.items.map((i) => [i.path, i]))
    expect(byTarget.get(bodyTarget.path)?.where).toBe('body')
    expect(byTarget.get(bodyTarget.path)?.from).toEqual([bodySource.path])
    expect(byTarget.get(linksTarget.path)?.where).toBe('links')
    expect(byTarget.get(linksTarget.path)?.from).toEqual([linksSource.path])
    // 小节结束后的正文不算 Links
    expect(byTarget.get(afterTarget.path)?.where).toBe('body')
    expect(lint.oneWayLinks.total).toBe(3)
    expect(lint.oneWayLinks.edges).toBe(3)
    expect(lint.oneWayLinks.bodyOnly).toBe(2)
  })

  it('graphEdges：边数触到 --limit 时置 truncated（缺回链边会误报单向）', async () => {
    const trDir = path.join(home, 'nb-edges-trunc')
    const cfgTr = store.normalizeConfig({ notebook: trDir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgTr)
    const a = await zk.createNote(cfgTr, { title: '边甲', dir: 'notes/concepts', content: '甲。' })
    const b = await zk.createNote(cfgTr, { title: '边乙', dir: 'notes/concepts', content: '乙。' })
    const c = await zk.createNote(cfgTr, { title: '边丙', dir: 'notes/sources', content: '丙。' })
    await zk.linkNotes(cfgTr, c.path, a.path)
    await zk.linkNotes(cfgTr, c.path, b.path)
    await zk.indexNotebook(cfgTr)

    const full = await zk.graphEdges(cfgTr)
    expect(full.edges.length).toBe(2)
    expect(full.truncated).toBe(false)
    expect(full.completeness).toBe('complete')
    // --limit 数的是笔记（1 来源 + 2 目标 = 3），不是边；limit=2 时只载入 2 篇、丢一条边
    const cut = await zk.graphEdges(cfgTr, undefined, { limit: 2 })
    expect(cut.edges.length).toBe(1)
    expect(cut.truncated).toBe(true)
    expect(cut.completeness).toBe('partial')

    // 链接稀疏时不能靠「边里出现过的笔记数」：两端的笔记可能一篇都没载入 → 0 条边、0 个节点
    const sparseDir = path.join(home, 'nb-edges-sparse')
    const cfgSparse = store.normalizeConfig({ notebook: sparseDir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgSparse)
    for (let i = 0; i < 5; i++)
      await zk.createNote(cfgSparse, { title: `孤篇${i}`, dir: 'notes/x', content: `没有链接 ${i}` })
    await zk.indexNotebook(cfgSparse)
    const sparseCut = await zk.graphEdges(cfgSparse, undefined, { limit: 3 })
    expect(sparseCut.edges.length).toBe(0)
    expect(sparseCut.truncated).toBe(true)
  })

  it('lint：links_only 只列 Links 小节，正文引用只计数', async () => {
    const linksOnlyDir = path.join(home, 'nb-links-only')
    const cfgLinksOnly = store.normalizeConfig({ notebook: linksOnlyDir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgLinksOnly)
    const note3 = (title: string, dirName: string, body: string) =>
      zk.createNote(cfgLinksOnly, { title, dir: dirName, content: body })
    const stem = (p: string): string => path.basename(p, '.md')

    const bodyOnlyTarget = await note3('正文目标', 'notes/concepts', '正文。')
    const linksTarget = await note3('链接目标', 'notes/concepts', '链接。')
    const mixedTarget = await note3('混合目标', 'notes/concepts', '混合。')
    const bodySource = await note3('正文来源', 'notes/sources',
      `见 [[${stem(bodyOnlyTarget.path)}]] 和 [[${stem(mixedTarget.path)}]]。`)
    const linksSource = await note3('链接来源', 'notes/sources',
      `## Links\n\n- [[${stem(linksTarget.path)}]]\n- [[${stem(mixedTarget.path)}]]\n`)
    await zk.indexNotebook(cfgLinksOnly)

    const all = await lintLib.lintNotebook(cfgLinksOnly, { includeProvenance: true })
    expect(all.oneWayLinks.linksOnly).toBe(false)
    expect(all.oneWayLinks.total).toBe(3)
    expect(all.oneWayLinks.edges).toBe(4)
    expect(all.oneWayLinks.bodyOnly).toBe(2)
    expect(all.oneWayLinks.items.find((i) => i.path === bodyOnlyTarget.path)?.from).toEqual([bodySource.path])

    const only = await lintLib.lintNotebook(cfgLinksOnly, { linksOnly: true, includeProvenance: true })
    expect(only.oneWayLinks.linksOnly).toBe(true)
    expect(only.oneWayLinks.total).toBe(2)
    expect(only.oneWayLinks.edges).toBe(2)
    expect(only.oneWayLinks.bodyOnly).toBe(2)
    const items = new Map(only.oneWayLinks.items.map((i) => [i.path, i]))
    expect(items.get(linksTarget.path)?.from).toEqual([linksSource.path])
    expect(items.get(mixedTarget.path)?.from).toEqual([linksSource.path])
    expect(items.get(mixedTarget.path)?.where).toBe('links')
    expect(items.has(bodyOnlyTarget.path)).toBe(false)
  })

  it('lint：frontmatter 写坏的那篇单列一类（zk 只写 stderr，它不在索引里）', async () => {
    const badDir = path.join(home, 'nb-broken')
    const bad = store.normalizeConfig({ notebook: badDir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(bad)
    fs.mkdirSync(path.join(badDir, 'notes', 'concepts'), { recursive: true })
    // YAML 里 # 不是 tag 前缀：未加引号时整块 frontmatter 解析失败，那篇被 zk 跳过
    fs.writeFileSync(path.join(badDir, 'notes', 'concepts', 'bad-tags.md'), '---\ntitle: 坏标签\ntags: [#你好世界]\n---\n正文 #你好世界\n')
    // 归档里的坏文件不进索引查询，报出来只会淹掉真问题
    fs.mkdirSync(path.join(badDir, 'archive'), { recursive: true })
    fs.writeFileSync(path.join(badDir, 'archive', 'old.md'), '---\ntitle: 旧\ntags: [#旧]\n---\n旧\n')

    const lint = await lintLib.lintNotebook(bad)
    expect(lint.notes).toBe(0) // 索引里一篇都没有：写坏的那篇被 zk 跳过了
    expect(lint.parseErrors.total).toBe(1)
    expect(lint.parseErrors.items[0].path).toBe('notes/concepts/bad-tags.md')
    expect(lint.parseErrors.items[0].reason).toContain('yaml')
  })

  it('lint / dream 只读：一个字节都不改', async () => {
    const snapshot = (): Map<string, string> => {
      const out = new Map<string, string>()
      const walk = (d: string): void => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const abs = path.join(d, entry.name)
          if (entry.isDirectory()) {
            if (entry.name === '.zk') continue
            walk(abs)
            continue
          }
          out.set(abs, fs.readFileSync(abs, 'utf8') + '|' + fs.statSync(abs).mtimeMs)
        }
      }
      walk(dir)
      return out
    }
    const before = snapshot()
    await lintLib.lintNotebook(m3)
    await dreamLib.dreamNotebook(m3)
    const after = snapshot()
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort())
    for (const [abs, fingerprint] of before) expect(after.get(abs)).toBe(fingerprint)
  })

  it('dream：候选 / 机械拒绝 / daily 未完成 / 被引用排行', async () => {
    await notebookLib.ensureNotebook(m3)
    const candidate = await note('可晋升概念', 'notes/concepts', '有标签的正文 #keep')
    const source = await note('候选入链来源', 'notes/sources', '来源正文 #src')
    await zk.linkNotes(m3, source.path, candidate.path)
    const tagless = await note('无标签笔记', 'notes/concepts', '正文一句标签都没有')
    const informal = await zk.createNote(m3, {
      title: '口头传闻',
      dir: 'notes/concepts',
      content: '听说的 #rumor',
      authority: 'informal',
    })
    const daily = await zk.ensureDailyNote(m3)
    fs.writeFileSync(
      daily.absPath,
      '# 今天\n\n## Events\n\n- 开会\n\n## Loose ends\n\n- [ ] 补实验数据\n- [x] 已完成的事\n- 回邮件\n',
      'utf8',
    )

    const dream = await dreamLib.dreamNotebook(m3, { days: 7 })
    const candidates = dream.newNotes.map((n) => n.path)
    expect(candidates).toContain(candidate.path)
    const hit = dream.newNotes.find((n) => n.path === candidate.path)
    expect(hit?.lead).toContain('有标签的正文')
    expect(hit?.cited).toBe(1)
    expect(hit?.citedBy).toContain(source.path)
    expect(dream.rejected.map((r) => r.path)).toContain(informal.path)
    expect(dream.rejected.find((r) => r.path === informal.path)?.reason).toMatch(/informal/)
    expect(dream.rejected.map((r) => r.path)).toContain(tagless.path)
    expect(dream.rejected.find((r) => r.path === tagless.path)?.reason).toMatch(/无标签/)
    expect(dream.counts.window).toBeGreaterThan(0)
    expect(dream.truncated).toBe(false)
    expect(dream.topCited.length).toBeGreaterThan(0)
    expect(dream.topCited[0].cited).toBeGreaterThanOrEqual(1)

    const loose = dream.dailyLooseEnds.find((d) => d.path === daily.path)
    expect(loose?.items).toEqual(['补实验数据', '回邮件'])

    // 窗口：把所有笔记都甩到 30 天前之后，窗口应当为空
    const later = await dreamLib.dreamNotebook(m3, { days: 1, now: new Date(Date.now() + 30 * 86_400_000) })
    expect(later.counts.window).toBe(0)
    expect(later.newNotes).toEqual([])
    expect(later.dailyLooseEnds).toEqual([])
  })

  test('looseEndsOf：认 Loose ends / 未完成 / 待办，跳过 [x]', () => {
    const src = '# 日记\n\n## Events\n\n- 开会\n\n## Loose ends\n\n- [ ] 补数据\n- [x] 做完了\n- 回邮件\n\n## 其他\n\n不该收\n'
    expect(dreamLib.looseEndsOf(src)).toEqual(['补数据', '回邮件'])
    expect(dreamLib.looseEndsOf('## 未完成\n\n1. 甲\n')).toEqual(['1. 甲'])
    expect(dreamLib.looseEndsOf('# 没有小节\n正文')).toEqual([])
  })

  test('lastDreamDate：只认整齐的一行；daysSinceDream 按日历天算', () => {
    expect(dreamLib.lastDreamDate('# 梦\n\n上次做梦：2026-10-22\n')).toBe('2026-10-22')
    expect(dreamLib.lastDreamDate('- **上次做梦**：2026-10-22')).toBe('2026-10-22')
    expect(dreamLib.lastDreamDate('上次做梦是在 2026-10-22 那天')).toBeNull()
    expect(dreamLib.lastDreamDate('# 梦\n\n没有标记\n')).toBeNull()

    const lateNight = new Date(2026, 9, 29, 23, 30)
    expect(dreamLib.daysSinceDream('2026-10-22', lateNight)).toBe(7)
    expect(dreamLib.daysSinceDream('2026-10-29', lateNight)).toBe(0)
    expect(dreamLib.daysSinceDream('2026-1-1', lateNight)).toBeNull()
  })

  test('透传参数：会破坏不变量的 flag 被丢掉，查询条件保留', () => {
    const args = zk.sanitizeListArgs([
      '--notebook-dir', '/x', '-x', 'raw', '--exclude=/y', '-f', 'json',
      '--limit', '5', '-m', '词', '-t', 'a', '-W', '/z', '-q', '--json', '--', 'pos',
    ])
    expect(args).toEqual(['--limit', '5', '-m', '词', '-t', 'a', 'pos'])
  })

  it('zk-kit query：用户传 -x 也绕不过统一排除', async () => {
    fs.writeFileSync(path.join(dir, 'raw', 'secret.md'), '# 素材\n\nQUERY-RAW-TOKEN\n')
    await zk.indexNotebook(m3)
    expect((await zk.queryNotes(m3, ['-x', 'notes', '-m', 'QUERY-RAW-TOKEN'])).length).toBe(0)
    const one = await zk.queryNotes(m3, ['-t', 'keep', '--limit', '1', '-s', 'title'])
    expect(one.length).toBe(1)
    expect(one[0].tags).toContain('keep')
  })

  it('query 透传：中文 0 命中退回 -M re', async () => {
    const hits = await zk.queryNotes(m3, ['-m', '被引用'])
    expect(hits.map((n) => n.title)).toContain('被引用概念')
  })

  it('200 条笔记上 lint 在 3 秒内返回', async () => {
    const big = path.join(home, 'nb-200')
    const cfg200 = store.normalizeConfig({ notebook: big, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfg200)
    const concepts = path.join(big, 'notes', 'concepts')
    for (let i = 0; i < 200; i++) {
      const link = i > 0 ? '[[notes/concepts/n' + (i - 1) + ']]' : ''
      fs.writeFileSync(
        path.join(concepts, 'n' + i + '.md'),
        '---\ntype: concept\ntitle: 批量 ' + i + '\nstatus: active\ntags: []\n---\n\n# 批量 ' + i + '\n\n正文 ' + i + ' #t' + (i % 10) + ' ' + link + '\n',
        'utf8',
      )
    }
    await zk.indexNotebook(cfg200)
    const started = Date.now()
    const result = await lintLib.lintNotebook(cfg200)
    const elapsed = Date.now() - started
    expect(result.notes).toBe(200)
    expect(elapsed).toBeLessThan(3000)
  })
})

describe('dream 读 MEMORY（已晋升 / 窗口 / 积压）', () => {
  const dir = path.join(home, 'nb-dream-promoted')
  const cfgP = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const note = (title: string, dirName: string, body: string) =>
    zk.createNote(cfgP, { title, dir: dirName, content: body })

  it('已晋升的不再进候选（链接 / 标题两条路径），窗口跟着 DREAMS.md', async () => {
    await notebookLib.ensureNotebook(cfgP)
    const byLink = await note('已链接的结论条目', 'notes/concepts', '正文 #keep')
    const byTitle = await note('记忆瓶颈在写入路径', 'notes/concepts', '正文 #keep')
    const shortTitle = await note('RAG', 'notes/concepts', '正文 #keep')
    const oldish = await note('漏做一次的概念', 'notes/concepts', '正文 #keep')

    fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
      '# 记忆',
      '',
      `- 结论一：见 [[${byLink.path}]]`,
      '- 记忆瓶颈在写入路径 —— 这条只有文字，没有链接。',
      '- RAG 也是纯文字。',
      '',
    ].join('\n'))

    // 没有 DREAMS.md：窗口仍是 7 天（旧行为），但已经知道 MEMORY 里有什么
    const first = await dreamLib.dreamNotebook(cfgP)
    expect(first.windowDays).toBe(7)
    expect(first.counts.promoted).toBe(2)
    expect(first.alreadyPromoted.map((n) => n.path)).toEqual(expect.arrayContaining([byLink.path, byTitle.path]))
    expect(first.alreadyPromoted.find((n) => n.path === byLink.path)?.promotedBy).toBe('link')
    expect(first.alreadyPromoted.find((n) => n.path === byTitle.path)?.promotedBy).toBe('title')
    expect(first.alreadyPromoted.every((n) => n.promoted)).toBe(true)
    // 已晋升的从候选里移出；短标题（< 6 字）不做包含匹配，仍在候选里
    expect(first.newNotes.map((n) => n.path)).not.toContain(byLink.path)
    expect(first.newNotes.map((n) => n.path)).not.toContain(byTitle.path)
    expect(first.newNotes.map((n) => n.path)).toContain(shortTitle.path)

    // DREAMS.md 写 10 天前：默认窗口 = 10 天
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000)
    const stamp = `${tenDaysAgo.getFullYear()}-${String(tenDaysAgo.getMonth() + 1).padStart(2, '0')}-${String(tenDaysAgo.getDate()).padStart(2, '0')}`
    fs.writeFileSync(path.join(dir, 'DREAMS.md'), `# 梦\n\n上次做梦：${stamp}\n`)
    const tens = await dreamLib.dreamNotebook(cfgP)
    expect(tens.windowDays).toBe(10)
    // 显式 --days 仍然优先
    expect((await dreamLib.dreamNotebook(cfgP, { days: 3 })).windowDays).toBe(3)

    // 窗口外仍未晋升的进 backlog：漏做一次不会永久掉队
    const later = await dreamLib.dreamNotebook(cfgP, { days: 10, now: new Date(Date.now() + 40 * 86_400_000) })
    expect(later.counts.window).toBe(0)
    expect(later.counts.backlog).toBeGreaterThan(0)
    expect(later.backlog.map((n) => n.path)).toContain(oldish.path)
    expect(later.backlog.map((n) => n.path)).not.toContain(byLink.path)
  })
})

describe('记忆层体检', () => {
  const dir = path.join(home, 'nb-memlint')
  const memCfg = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const note = (title: string, dirName: string, body: string) =>
    zk.createNote(memCfg, { title, dir: dirName, content: body })

  it('MEMORY 链接：旧路径搬进 archive 报 superseded，显式 archive 引用不算', async () => {
    await notebookLib.ensureNotebook(memCfg)
    const live = await note('活着的结论', 'notes/concepts', '活 #ok')
    const old = await note('已废弃的结论', 'notes/concepts', '旧 #old')
    const next = await note('替代结论', 'notes/concepts', '新 #new')
    const done = await zk.supersedeNote(memCfg, { path: old.path, by: next.path, dryRun: false })

    fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
      '# 记忆',
      '',
      `- 活：[[${live.path}]]`,
      `- 按标题：[[${live.title}]]`,
      `- 漂移：[[${old.path}]]`,
      `- 有意引用：[[${done.archivePath}]]`,
      '- 不存在的：[[notes/concepts/根本没有]]',
      '- 没附来源的一条',
      '',
    ].join('\n'))
    fs.writeFileSync(path.join(dir, 'USER.md'), '# 偏好\n\n- 说话短一点 [[notes/concepts/也没有]]\n- 别啰嗦\n')

    const lint = await lintLib.lintNotebook(memCfg)
    expect(lint.memoryLinks.files).toBe(2)
    expect(lint.memoryLinks.links).toBe(6)
    expect(lint.memoryLinks.total).toBe(3) // 旧路径漂移 + MEMORY 的不存在 + USER 的不存在
    expect(lint.memoryLinks.items.map((i) => i.link)).toContain(old.path)
    expect(lint.memoryLinks.items.map((i) => i.link)).toContain('notes/concepts/根本没有')
    expect(lint.memoryLinks.items.map((i) => i.link)).toContain('notes/concepts/也没有')
    expect(lint.memoryLinks.items.find((i) => i.link === old.path)?.reason).toBe('superseded')
    expect(lint.memoryLinks.items.find((i) => i.link === old.path)?.path).toBe(done.archivePath)
    expect(lint.memoryLinks.items.some((i) => i.link === live.path)).toBe(false)
    expect(lint.memoryLinks.items.some((i) => i.link === done.archivePath)).toBe(false)
    // 只数 MEMORY 里那条「没附来源」的列表项；USER 的偏好条目不计
    expect(lint.memoryLinks.unlinked).toBe(1)
  })

  it('空链接 [[   ]] 不算失效：解析器对空目标返回 missing，lint 不该照单全收', async () => {
    await notebookLib.ensureNotebook(memCfg)
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
      '# 记忆',
      '',
      '- 空目标：[[   ]]',
      '- 真的不存在：[[notes/concepts/也没有]]',
      '',
    ].join('\n'))
    fs.writeFileSync(path.join(dir, 'USER.md'), '# 偏好\n\n- 说话短一点\n')

    const lint = await lintLib.lintNotebook(memCfg)
    expect(lint.memoryLinks.items.some((i) => i.link === '')).toBe(false)
    expect(lint.memoryLinks.items.map((i) => i.link)).toEqual(['notes/concepts/也没有'])
    expect(lint.memoryLinks.total).toBe(1)
  })
})

describe('daily', () => {
  it('ensureDailyNote 幂等 + 追加带时间的小节', async () => {
    const first = await zk.ensureDailyNote(cfg)
    expect(first.created).toBe(true)
    expect(first.path.startsWith('journal/')).toBe(true)
    expect(first.path).toMatch(/\d{4}-\d{2}-\d{2}\.md$/)

    const second = await zk.ensureDailyNote(cfg)
    expect(second.created).toBe(false)
    expect(second.path).toBe(first.path)

    const r = zk.appendDaily(cfg, first.path, '今天把 zk 接进了 DSH。', new Date(2026, 9, 29, 10, 32))
    expect(r.path).toBe(first.path)
    const content = fs.readFileSync(first.absPath, 'utf8')
    expect(content).toContain('## 10:32')
    expect(content).toContain('今天把 zk 接进了 DSH。')
  })

  it('layered 日记：记录写进 Events、Loose ends 保持原样', async () => {
    const layered = store.normalizeConfig({
      notebook: path.join(home, 'nb-daily-layered'),
      zkPath: zkBin,
      structure: 'layered',
    })
    await notebookLib.ensureNotebook(layered)
    const daily = await zk.ensureDailyNote(layered)
    fs.writeFileSync(daily.absPath, [
      '# 2026-10-31',
      '',
      '## Events',
      '',
      '### 08:00',
      '',
      '- 晨会',
      '',
      '## Observations',
      '',
      '## Loose ends',
      '',
      '- [ ] 补实验数据',
      '- 回邮件',
      '',
    ].join('\n'), 'utf8')

    zk.appendDaily(layered, daily.path, '摄入：读了一篇关于分层记忆的笔记。', new Date(2026, 9, 31, 9, 15))
    const content = fs.readFileSync(daily.absPath, 'utf8')
    // 条目在 Events 里、标题降一级，否则同级 `##` 会把 Events 截断
    expect(content).toContain('### 09:15')
    expect(content).not.toMatch(/^## 09:15$/m)
    const events = content.indexOf('## Events')
    const entry = content.indexOf('摄入：读了一篇')
    const observations = content.indexOf('## Observations')
    const loose = content.indexOf('## Loose ends')
    expect(events).toBeLessThan(entry)
    expect(entry).toBeLessThan(observations)
    expect(observations).toBeLessThan(loose)
    // 原有条目和 loose ends 都不被挪动
    expect(content).toContain('### 08:00')
    expect(content).toContain('- [ ] 补实验数据')
    expect(content).toContain('- 回邮件')
  })

  it('指定日期', async () => {
    const other = await zk.ensureDailyNote(cfg, { date: '2026-01-02' })
    expect(other.path).toBe('journal/2026-01-02.md')
  })

  it('type: daily 按 dailyDir 命中日记（不依赖 frontmatter）', async () => {
    const d = await zk.ensureDailyNote(cfg)
    const hits = await zk.searchNotes(cfg, { type: ['daily'], limit: 50 })
    expect(hits.map((n) => n.path)).toContain(d.path)
    expect(hits.every((n) => n.path.startsWith('journal/'))).toBe(true)
  })
})

describe('tools', () => {
  it('18 个工具，参数校验拒绝坏输入', () => {
    const defs = toolsFeature.buildTools()
    expect(defs.map((d) => d.name)).toEqual([
      'zk_search', 'zk_query', 'zk_recall', 'zk_walk', 'zk_new', 'zk_batch', 'zk_daily', 'zk_append', 'zk_link', 'zk_supersede',
      'zk_rename',
      'zk_context', 'zk_memory_write', 'zk_memory_report', 'zk_lint', 'zk_dream', 'zk_stats', 'zk_use',
    ])
    const zkNew = defs.find((d) => d.name === 'zk_new')!
    expect(toolLib.validateArgs(zkNew.parameters, { body: 'x' }).some((i) => i.includes('title'))).toBe(true)
    expect(toolLib.validateArgs(defs[0].parameters, { limit: 'many' }).length).toBe(1)
    const query = defs.find((d) => d.name === 'zk_query')!
    expect(toolLib.validateArgs(query.parameters, { type: 'nonsense' }).length).toBe(1)
    // type 取值只有一份真相：工具枚举跟只读视图的下拉共用 NOTE_TYPE_VALUES，别再抄一份
    for (const name of ['zk_query', 'zk_recall']) {
      const props = defs.find((d) => d.name === name)!.parameters.properties as Record<string, { enum?: string[] }>
      expect(props.type?.enum).toEqual([...notebookLib.NOTE_TYPE_VALUES])
    }
    const zkNewType = (zkNew.parameters.properties as Record<string, { enum?: string[] }>).type
    expect(zkNewType?.enum).toEqual([...notebookLib.NOTE_KINDS])
    const supersede = defs.find((d) => d.name === 'zk_supersede')!
    expect(toolLib.validateArgs(supersede.parameters, { by: 'x' }).some((i) => i.includes('path'))).toBe(true)
  })

  it('zk_dream 的 days 文案与行为一致：不传就按 DREAMS.md 算窗口，别写「默认 7」', () => {
    const dream = toolsFeature.buildTools().find((d) => d.name === 'zk_dream')!
    const props = dream.parameters.properties as Record<string, { description?: string }>
    expect(props.days?.description ?? '').toContain('DREAMS.md')
    expect(props.days?.description ?? '').not.toContain('默认 7')
    expect(dream.description).toContain('DREAMS.md')
  })

  it('zk_new：layered 不给 dir 就按 type 落位；不在 group 里的落点一律拒绝', async () => {
    const layeredDir = path.join(home, 'newdir-layered')
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, work: { path: layeredDir, structure: 'layered' } },
      active: 'work',
      notesDir: 'notes',
      dailyDir: 'journal',
      defaultTags: ['default'],
    })
    try {
      const newTool = toolsFeature.buildTools(() => layeredDir).find((d) => d.name === 'zk_new')!
      const made = await newTool.execute(
        { title: '按类型落位', type: 'source', body: '正文' },
        { signal: AbortSignal.timeout(30_000) },
      ) as Record<string, unknown>
      expect(String(made.path).startsWith('notes/sources/')).toBe(true)
      const raw = fs.readFileSync(path.join(layeredDir, String(made.path)), 'utf8')
      expect(raw).toContain('type: source')
      expect(raw).toContain('## Key claims')
      // 没有 dir 也没有 type：notes/ 根不属于任何 group，直接拒绝而不是静默建出无模板笔记
      await expect(newTool.execute(
        { title: '没有落点', body: '正文' },
        { signal: AbortSignal.timeout(30_000) },
      )).rejects.toThrow(/要给 dir/)
      // 显式给了 dir 也要在 group 里：agent 最容易顺手写 dir: 'notes'，放过去就又是无模板笔记
      await expect(newTool.execute(
        { title: '显式根目录', dir: 'notes', body: '正文' },
        { signal: AbortSignal.timeout(30_000) },
      )).rejects.toThrow(/不在任何 group/)
      await expect(newTool.execute(
        { title: '写错的目录', dir: 'notes/concept', type: 'concept', body: '正文' },
        { signal: AbortSignal.timeout(30_000) },
      )).rejects.toThrow(/不在任何 group/)
      // group 下的子目录照常放行（zk 按路径前缀归组）
      const nested = await newTool.execute(
        { title: '子目录落位', dir: 'notes/concepts/papers/', body: '正文' },
        { signal: AbortSignal.timeout(30_000) },
      ) as Record<string, unknown>
      expect(String(nested.path).startsWith('notes/concepts/papers/')).toBe(true)
      expect(fs.readFileSync(path.join(layeredDir, String(nested.path)), 'utf8')).toContain('## Summary')
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })

  it('zk_new 的输出能无损 JSON（没有 undefined 字段）', async () => {
    const newTool = toolsFeature.buildTools().find((d) => d.name === 'zk_new')!
    const plain = await newTool.execute(
      { title: '输出无告警', body: '正文' },
      { signal: AbortSignal.timeout(30_000) },
    ) as Record<string, unknown>
    // 没给 summary 就没有告警：这个键不能以 undefined 出现在输出里
    expect(Object.hasOwn(plain, 'summaryWarning')).toBe(false)
    expect(lossyPaths(plain)).toEqual([])

    const warned = await newTool.execute(
      { title: '输出有告警', summary: '参数摘要', body: '## Summary\n\n正文摘要' },
      { signal: AbortSignal.timeout(30_000) },
    ) as Record<string, unknown>
    expect(typeof warned.summaryWarning).toBe('string')
    expect(lossyPaths(warned)).toEqual([])
  })

  it('zk_new links：目标不存在只警告，正文里不出现任何别的 [[…]]（真机事故回归）', async () => {
    const newTool = toolsFeature.buildTools().find((d) => d.name === 'zk_new')!
    const value = await newTool.execute(
      { title: '错链工具回归', body: '正文', links: ['notes/concepts/转发等于转嫁理解成本'] },
      { signal: AbortSignal.timeout(30_000) },
    ) as Record<string, unknown>
    // 笔记照建：链接失败只降级成告警
    expect(fs.existsSync(String(value.absPath))).toBe(true)
    expect(value.links).toEqual([])
    expect((value.warnings as string[]).join('\n')).toContain('找不到要链接的笔记')
    expect(fs.readFileSync(String(value.absPath), 'utf8')).not.toContain('[[')
  })

  it('zk_use：不带参数只列；没有会话 id 时拒绝切换', async () => {
    const defs = toolsFeature.buildTools()
    const use = defs.find((d) => d.name === 'zk_use')!
    const listed = await use.execute({}, { signal: AbortSignal.timeout(10_000) }) as Record<string, unknown>
    expect(listed.changed).toBe(false)
    expect(String(listed.notebook)).toBe(store.config().active)
    expect(Array.isArray(listed.notebooks)).toBe(true)
    // 裸调用没有 agent.id：切不了会话，但要说清楚该用什么替代，而不是静默失败
    await expect(use.execute({ notebook: 'default' }, { signal: AbortSignal.timeout(10_000) }))
      .rejects.toThrow(/会话 id/)
    await expect(use.execute({ notebook: '没有这本' }, { signal: AbortSignal.timeout(10_000), agent: { id: 'sess-use' } }))
      .rejects.toThrow(/没有这个笔记本/)
  })

  it('zk_context：列出已配置笔记本（名字 / 路径 / 结构 / 当前）', async () => {
    const work = path.join(home, 'ctx-work')
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, work: { path: work, structure: 'layered' } },
      active: 'default',
    })
    try {
      fs.writeFileSync(path.join(notebook, 'PERSONA.md'), personaTpl.PERSONA_TEMPLATE)
      const defs = toolsFeature.buildTools()
      const ctxTool = defs.find((d) => d.name === 'zk_context')!
      const value = await ctxTool.execute({}, { signal: AbortSignal.timeout(10_000) }) as {
        notebook: string
        persona: { present: boolean; contentWords: number; overWords: number }
        notebooks: Array<{ name: string; path: string; structure: string; active: boolean }>
      }
      expect(value.notebook).toBe('default')
      expect(value.notebooks).toEqual([
        { name: 'default', path: notebook, structure: 'flat', active: true },
        { name: 'work', path: work, structure: 'layered', active: false },
      ])
      // 人格字段必须真的出现在 zk_context 里（schema 与 render 各走一遍）
      expect(value.persona.present).toBe(true)
      expect(value.persona.contentWords).toBeGreaterThan(0)
      expect(value.persona.overWords).toBe(0)
      const blocks = ctxTool.output.render({}, value)
      expect(blocks[0].text).toContain(`笔记本「default」（flat）→ ${notebook}`)
      expect(blocks[0].text).toContain('另有：work（layered）')
      expect(blocks[0].text).toContain('正文（含标题）')
    } finally {
      fs.rmSync(path.join(notebook, 'PERSONA.md'), { force: true })
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })

  it('注册后能真的执行（zk_new → zk_search → zk_stats）', async () => {
    const defs = toolsFeature.buildTools()
    const registry = new Map(defs.map((d) => [d.name, d]))
    const call = async (name: string, args: unknown) => {
      const d = registry.get(name)
      if (!d) throw new Error('missing ' + name)
      const value = await d.execute(args, { signal: AbortSignal.timeout(30_000) })
      const blocks = d.output.render(args, value)
      expect(blocks[0].type).toBe('text')
      expect(blocks[0].text.length).toBeGreaterThan(0)
      return value as Record<string, unknown>
    }

    const created = await call('zk_new', { title: '工具层笔记', body: '通过工具注册创建的。', tags: ['tool'] })
    expect(String(created.path)).toContain('notes/')
    expect((created.tags as string[])).toContain('default')
    expect(String(created.absPath)).toBe(path.join(String(created.notebook), String(created.path)))
    expect(fs.existsSync(String(created.absPath))).toBe(true)

    const found = await call('zk_search', { query: '工具层', tags: ['tool'] })
    expect(found.count).toBe(1)
    const hit = (found.notes as Array<{ absPath: string }>)[0]
    expect(hit.absPath).toBe(String(created.absPath))
    expect(fs.existsSync(hit.absPath)).toBe(true)

    await call('zk_append', { path: created.path, text: '又来一条', heading: '后续' })
    const daily = await call('zk_daily', { entry: '工具层日记' })
    expect(fs.existsSync(String(daily.absPath))).toBe(true)
    await call('zk_link', { from: created.path, to: '目标 B' })
    const queried = await call('zk_query', { tags: ['tool'], status: 'active' })
    expect(Number(queried.count)).toBe(1)
    expect(fs.existsSync((queried.notes as Array<{ absPath: string }>)[0].absPath)).toBe(true)
    const preview = await call('zk_supersede', { path: String(created.path) })
    expect(preview.dryRun).toBe(true)
    expect(preview.performed).toBe(false)
    const ctxPayload = await call('zk_context', {})
    expect(typeof ctxPayload.text).toBe('string')
    const lint = await call('zk_lint', {})
    expect(Number(lint.notes)).toBeGreaterThan(3)
    expect(typeof (lint.orphans as Record<string, unknown>).total).toBe('number')
    const dream = await call('zk_dream', { days: 7 })
    expect(Array.isArray(dream.newNotes)).toBe(true)
    expect(Array.isArray(dream.rejected)).toBe(true)
    const stats = await call('zk_stats', {})
    expect(Number(stats.notes)).toBeGreaterThan(3)
  })

  it('输出 key 不超出 output schema：zk_lint / zk_context / zk_dream', async () => {
    const defs = toolsFeature.buildTools()
    for (const name of ['zk_lint', 'zk_context', 'zk_dream']) {
      const tool = defs.find((d) => d.name === name)!
      const value = await tool.execute({}, { signal: AbortSignal.timeout(30_000) })
      expect(undeclaredKeys(value, tool.output.schema)).toEqual([])
    }
  })

  it('zk_query 单独传 include_archived 也能查回 superseded 归档', async () => {
    const defs = toolsFeature.buildTools()
    const registry = new Map(defs.map((d) => [d.name, d]))
    const call = async (name: string, args: unknown) => {
      const d = registry.get(name)
      if (!d) throw new Error('missing ' + name)
      return await d.execute(args, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
    }

    const old = await call('zk_new', { title: '归档查询旧结论', body: '旧正文' })
    const next = await call('zk_new', { title: '归档查询新结论', body: '新正文' })
    await call('zk_supersede', { path: old.path, by: next.path, dry_run: false })

    const found = await call('zk_query', { include_archived: true, limit: 50 })
    const paths = (found.notes as Array<{ path: string }>).map((n) => n.path)
    expect(paths).toContain(`archive/${String(old.path)}`)
    expect(paths).toContain(String(next.path))
  })

  it('zk_new：summary 落进 ## Summary；正文自己写了就告警不覆盖', async () => {
    const newTool = toolsFeature.buildTools().find((d) => d.name === 'zk_new')!
    const made = await newTool.execute(
      { title: '工具摘要', summary: '工具写的摘要', body: '正文' },
      { signal: AbortSignal.timeout(30_000) },
    ) as Record<string, unknown>
    expect(made.summaryApplied).toBe(true)
    const raw = fs.readFileSync(path.join(String(made.notebook), String(made.path)), 'utf8')
    expect(raw).toContain('## Summary\n\n工具写的摘要')

    const kept = await newTool.execute(
      { title: '工具摘要冲突', summary: '参数摘要', body: '## Summary\n\n正文摘要' },
      { signal: AbortSignal.timeout(30_000) },
    ) as Record<string, unknown>
    expect(kept.summaryApplied).toBe(false)
    expect(newTool.output.render({ summary: '参数摘要' }, kept)[0].text).toContain('summary 没写进去')
  })

  it('zk_new：归档同名会提醒并带出原因，但不拦', async () => {
    const defs = toolsFeature.buildTools()
    const registry = new Map(defs.map((d) => [d.name, d]))
    const call = async (name: string, args: unknown) => {
      const d = registry.get(name)
      if (!d) throw new Error('missing ' + name)
      return await d.execute(args, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
    }

    const old = await call('zk_new', { title: '工具归档同名旧' })
    const next = await call('zk_new', { title: '工具归档同名新' })
    const sup = await call('zk_supersede', { path: old.path, by: next.path, reason: '旧口径作废', dry_run: false })
    expect(sup.reason).toBe('旧口径作废')
    expect(registry.get('zk_supersede')!.output.render({}, sup)[0].text).toContain('已记录废弃原因：旧口径作废')

    const again = await call('zk_new', { title: '工具归档同名旧' })
    const archived = again.archived as Array<{ path: string; reason: string }>
    expect(archived).toHaveLength(1)
    expect(archived[0].reason).toBe('旧口径作废')
    expect(registry.get('zk_new')!.output.render({}, again)[0].text).toContain('归档里有同名旧结论')
  })
})

describe('zk_batch', () => {
  const batch = () => toolsFeature.buildTools().find((d) => d.name === 'zk_batch')!
  // 信号每次调用现开一个：describe 级别共享一个的话，前面所有测试跑完它就过期了（全套要跑好几分钟）
  const call = async (args: Record<string, unknown>) => await batch().execute(args, { signal: AbortSignal.timeout(60_000) }) as Record<string, unknown>
  type Item = { index: number; op: string; status: string; path: string; message: string; warnings: string[] }
  const itemsOf = (value: Record<string, unknown>) => value.items as Item[]
  const render = (value: Record<string, unknown>) => batch().output.render({}, value)[0].text
  const commit = async (ops: Array<Record<string, unknown>>) => {
    const plan = await call({ ops })
    return call({ ops, dry_run: false, expect_stamp: plan.stamp })
  }
  beforeEach(async () => { await notebookLib.ensureNotebook(cfg) })

  it('未初始化时预演不建库；已初始化时预演不补模板', async () => {
    const fresh = path.join(home, 'batch-uninitialized')
    const ops = [{ op: 'new', title: '不创建' }]
    store.writeConfig({ notebooks: { ...cfg.notebooks, fresh: { path: fresh, structure: 'flat' } }, active: 'fresh' })
    try {
      await expect(call({ ops })).rejects.toThrow(/先初始化/)
      expect(fs.existsSync(fresh)).toBe(false)
    } finally { store.writeConfig({ notebooks: cfg.notebooks, active: cfg.active }) }
    const template = path.join(notebook, '.zk', 'templates', 'daily.md')
    const previous = fs.readFileSync(template)
    fs.unlinkSync(template)
    try {
      await call({ ops })
      expect(fs.existsSync(template)).toBe(false)
    } finally { fs.writeFileSync(template, previous) }
  })

  it('落盘必须提供当前计划的戳；不能换操作后复用', async () => {
    const ops = [{ op: 'new', title: '批确认' }]
    const plan = await call({ ops })
    for (const expect_stamp of [undefined, '']) {
      await expect(call({ ops, dry_run: false, ...(expect_stamp === undefined ? {} : { expect_stamp }) })).rejects.toThrow(/expect_stamp/)
    }
    await expect(call({ ops: [{ ...ops[0], body: '未预演的内容' }], dry_run: false, expect_stamp: plan.stamp })).rejects.toThrow(/重跑|预演/)
    expect(await zk.searchNotes(cfg, { query: '批确认' })).toHaveLength(0)
  })

  it('opsRef：预演把 ops 存成句柄，落盘不用重发整包，用完即删', async () => {
    const ops = [{ op: 'new', title: '批句柄甲', name: 'batch-ref-1', body: '正文' }]
    const plan = await call({ ops })
    const ref = String(plan.opsRef)
    expect(ref.length).toBeGreaterThan(0)
    expect(fs.existsSync(ref)).toBe(true)
    expect(render(plan)).toContain(ref)
    const done = await call({ ops_ref: ref, dry_run: false, expect_stamp: plan.stamp })
    expect(itemsOf(done).map((item) => item.status)).toEqual(['ok'])
    // 一次预演只能兑一次：落盘后计划文件删掉，免得旧计划被反复引用
    expect(fs.existsSync(ref)).toBe(false)
  })

  it('opsRef：文件被改过 → 戳不匹配，整批拒绝且不落盘', async () => {
    const ops = [{ op: 'new', title: '批句柄改', name: 'batch-ref-2', body: '原正文' }]
    const plan = await call({ ops })
    const ref = String(plan.opsRef)
    const payload = JSON.parse(fs.readFileSync(ref, 'utf8'))
    payload.ops[0].body = '被换掉的正文'
    fs.writeFileSync(ref, JSON.stringify(payload))
    await expect(call({ ops_ref: ref, dry_run: false, expect_stamp: plan.stamp }))
      .rejects.toThrow(/预演之后变过/)
    // 整批在写之前就拒了：文件根本没建出来
    expect(fs.existsSync(path.join(notebook, 'notes', 'batch-ref-2.md'))).toBe(false)
  })

  it('opsRef：只接受预演发出的路径；文件没了就说清楚，不猜', async () => {
    const outside = path.join(home, 'not-a-plan.json')
    fs.writeFileSync(outside, JSON.stringify({ v: 1, notebook, ops: [{ op: 'new', title: '不该被读' }] }))
    await expect(call({ ops_ref: outside, dry_run: false, expect_stamp: 'deadbeef' }))
      .rejects.toThrow(/不是预演返回的路径/)
    // 没被当成 ops 读进来
    expect(fs.existsSync(outside)).toBe(true)

    const plan = await call({ ops: [{ op: 'new', title: '批句柄丢' }] })
    const ref = String(plan.opsRef)
    fs.rmSync(ref)
    await expect(call({ ops_ref: ref, dry_run: false, expect_stamp: plan.stamp }))
      .rejects.toThrow(/计划文件不在了/)
  })

  it('ops 与 ops_ref 只能给一个；计划文件绑定笔记本', async () => {
    await expect(call({ ops: [{ op: 'new', title: 'x' }], ops_ref: '/tmp/x.json' }))
      .rejects.toThrow(/只能给一个/)
    // 句柄在 A 库的目录里，但内容标的是 B 库：readPlan 不认
    const other = path.join(home, 'another-notebook')
    const ref = batchPlanLib.writePlan(other, [{ op: 'new', title: 'x' }])
    expect(ref.length).toBeGreaterThan(0)
    const payload = JSON.parse(fs.readFileSync(ref, 'utf8'))
    payload.notebook = path.resolve(notebook)
    fs.writeFileSync(ref, JSON.stringify(payload))
    expect(() => batchPlanLib.readPlan(other, ref)).toThrow(/另一个笔记本/)
    fs.rmSync(ref, { force: true })
  })

  it('笔记解析不全时不签发新戳，也拒绝带旧戳落盘', async () => {
    const ops = [{ op: 'new', title: '批不完整扫描' }]
    const plan = await call({ ops })
    const broken = path.join(notebook, 'notes', 'batch-malformed.md')
    fs.writeFileSync(broken, '---\ntags: [missing bracket\n---\n# Broken\n')
    try {
      await expect(call({ ops })).rejects.toThrow(/扫描不完整/)
      // 重新制造一次解析告警，避免索引重用上一轮的结果。
      fs.appendFileSync(broken, '\nchanged\n')
      await expect(call({ ops, dry_run: false, expect_stamp: plan.stamp })).rejects.toThrow(/扫描不完整/)
    } finally { fs.unlinkSync(broken) }
  })

  it('篇数和修改时间不变的改名也会让旧戳失效', async () => {
    const made = itemsOf(await commit([{ op: 'new', title: '批改名戳', name: 'batch-rename-stamp' }]))[0]!
    const ops = [{ op: 'new', title: '批改名戳计划' }]
    const plan = await call({ ops })
    const old = path.join(notebook, made.path)
    const renamed = old.replace(/\.md$/, '-renamed.md')
    fs.renameSync(old, renamed)
    try {
      await expect(call({ ops, dry_run: false, expect_stamp: plan.stamp })).rejects.toThrow(/预演之后变过/)
    } finally { fs.renameSync(renamed, old) }
  })

  it('默认 dry_run：只出计划不改笔记，stamp 能带回落盘那一步', async () => {
    const titleA = '批预演甲'
    const titleB = '批预演乙'
    const plan = await call({ ops: [{ op: 'new', title: titleA, body: '正文甲' }, { op: 'new', title: titleB, body: '正文乙' }] })
    expect(plan.dryRun).toBe(true)
    expect(plan.counts).toMatchObject({ total: 2, ready: 2, blocked: 0, skipped: 0, ok: 0, failed: 0 })
    expect(itemsOf(plan).every((item) => item.status === 'ready')).toBe(true)
    expect(typeof plan.stamp).toBe('string')
    expect(lossyPaths(plan)).toEqual([])
    // 预演没碰磁盘：库里还是搜不到
    const hits = await zk.searchNotes(cfg, { query: titleA, limit: 5 })
    expect(hits).toHaveLength(0)
    expect(render(plan)).toContain('没改笔记')

    const done = await call({
      dry_run: false,
      expect_stamp: plan.stamp,
      ops: [{ op: 'new', title: titleA, body: '正文甲' }, { op: 'new', title: titleB, body: '正文乙' }],
    })
    expect(done.dryRun).toBe(false)
    expect(itemsOf(done).map((item) => item.status)).toEqual(['ok', 'ok'])
    for (const item of itemsOf(done)) expect(fs.existsSync(path.join(notebook, item.path))).toBe(true)
  })

  it('预演之后库变过就整批拒绝（expect_stamp 不匹配）', async () => {
    const plan = await call({ ops: [{ op: 'new', title: '批戳甲', body: '正文' }] })
    // 模拟「预演之后有人建了一篇」：stamp 自然变
    await commit([{ op: 'new', title: '批戳中间插一条', body: '正文' }])
    await expect(call({
      dry_run: false,
      expect_stamp: plan.stamp,
      ops: [{ op: 'new', title: '批戳甲', body: '正文' }],
    })).rejects.toThrow(/预演之后变过/)
  })

  it('闸门：正文第一行自己起 ## 标题就硬拒，且不落盘', async () => {
    const plan = await call({
      ops: [
        { op: 'new', title: '批空槽甲', body: '## 一句话\n\n正文写在这里' },
        { op: 'new', title: '批空槽乙', body: '正文先写，后面再起小节\n\n## 补充\n\n更多' },
      ],
    })
    const [blocked, passed] = itemsOf(plan)
    expect(blocked!.status).toBe('blocked')
    expect(blocked!.message).toContain('模板的内容槽')
    // 不是第一行的小节不算错位（sections.ts 的判据同样只看内容槽空不空）
    expect(passed!.status).toBe('ready')

    const done = await commit([{ op: 'new', title: '批空槽甲', body: '## 一句话\n\n正文写在这里' }])
    expect(itemsOf(done)[0]!.status).toBe('blocked')
    expect(await zk.searchNotes(cfg, { query: '批空槽甲', limit: 5 })).toHaveLength(0)
  })

  it('闸门放行条与 sections.ts 对齐：正文第一行是模板自己的槽不算错位', async () => {
    const body = '## Content\n\n正文\n\n## Links\n\n- 无'
    expect(sectionsLib.emptyTemplateSlots(body)).toHaveLength(0)
    const plan = await call({ ops: [{ op: 'new', title: '批槽放行', body }] })
    expect(itemsOf(plan)[0]!.status).toBe('ready')
    const done = await call({ dry_run: false, expect_stamp: plan.stamp, ops: [{ op: 'new', title: '批槽放行', body }] })
    const made = itemsOf(done)[0]!
    expect(made.status).toBe('ok')
    // 后置复核也不该再报空槽
    expect(made.warnings.some((warning) => warning.includes('模板小节仍空着'))).toBe(false)
  })

  it('闸门：正文以 ## Summary 开头、后面另起小节也算错位（真实失败形状，layered）', async () => {
    const layeredDir = path.join(home, 'batch-layered-slots')
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, gate: { path: layeredDir, structure: 'layered' } },
      active: 'gate',
      notesDir: 'notes',
      dailyDir: 'journal',
      defaultTags: ['default'],
    })
    try {
      const tool = toolsFeature.buildTools(() => layeredDir).find((d) => d.name === 'zk_batch')!
      const run = async (args: Record<string, unknown>) => await tool.execute(args, { signal: AbortSignal.timeout(60_000) }) as Record<string, unknown>
      await notebookLib.ensureNotebook(store.config(layeredDir))
      // 真机事故里的 5 条正文全是这个形状：预演 ready、落盘后才由后置复核报空槽
      const broken = {
        op: 'new', title: '批中性首行', type: 'source',
        body: '## Summary\n\n摘要。\n\n## 证据\n\n- 一条证据\n\n## 边界\n\n- 一条边界',
      }
      // 只重复模板自己的小节、没有额外的 h2：sections.ts 不报，闸门也不该拦
      const fine = {
        op: 'new', title: '批槽内小节', type: 'source',
        body: '## Summary\n\n摘要。\n\n## Key claims\n\n- 一条\n\n## Quotes\n\n> 一句',
      }
      const plan = await run({ ops: [broken, fine] })
      expect(itemsOf(plan).map((item) => item.status)).toEqual(['blocked', 'ready'])
      expect(itemsOf(plan)[0]!.message).toContain('Key claims')
      expect(itemsOf(plan)[0]!.message).toContain('Quotes')
      // 拦下的那条不带戳也落不了盘；放行的那条照建，且后置复核不再报空槽
      const done = await run({ ops: [broken, fine], dry_run: false, expect_stamp: plan.stamp })
      expect(itemsOf(done).map((item) => item.status)).toEqual(['blocked', 'ok'])
      expect(itemsOf(done)[1]!.warnings.some((warning) => warning.includes('模板小节仍空着'))).toBe(false)
      expect(await zk.searchNotes(store.config(layeredDir), { query: '批中性首行', limit: 5 })).toHaveLength(0)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })

  it('标签闸门：只差大小写硬拒，互为包含只警告', async () => {
    await commit([{ op: 'new', title: '批标签样板', body: '正文', tags: ['BatchTagCase', '记忆'] }])
    const plan = await call({
      ops: [
        { op: 'new', title: '批标签甲', body: '正文', tags: ['batchtagcase'] },
        { op: 'new', title: '批标签乙', body: '正文', tags: ['AI记忆'] },
      ],
    })
    const [blocked, warned] = itemsOf(plan)
    expect(blocked!.status).toBe('blocked')
    expect(blocked!.message).toContain('只差大小写')
    expect(blocked!.message).toContain('#BatchTagCase')
    // #AI记忆 ⊃ #记忆：可能有歧义，只警告
    expect(warned!.status).toBe('ready')
    expect(warned!.warnings.join()).toContain('标签近义（不拦）')
  })

  it('批内同标题只跳那一条；库里已有的同标题在预演就拦下', async () => {
    const plan = await call({
      ops: [
        { op: 'new', title: '批重标题', body: '正文一' },
        { op: 'new', title: '批重标题', body: '正文二' },
      ],
    })
    expect(itemsOf(plan).map((item) => item.status)).toEqual(['ready', 'skipped'])
    expect(itemsOf(plan)[1]!.message).toContain('第 1 条同标题')

    await commit([{ op: 'new', title: '批库重标题', body: '正文' }])
    const again = await call({ ops: [{ op: 'new', title: '批库重标题', body: '正文' }] })
    // 预演就报，不用等落盘才失败
    expect(itemsOf(again)[0]!.status).toBe('blocked')
    expect(itemsOf(again)[0]!.message).toContain('同名笔记已存在')
  })

  it('单条失败不拖垮整批：坏条 blocked，好条照建', async () => {
    const done = await commit([
      { op: 'append', path: 'notes/根本没有这篇.md', text: 'x' },
      { op: 'new', title: '批容错甲', body: '正文' },
      { op: 'append' },
      { op: 'new', title: '批容错乙', body: '正文' },
    ])
    expect(itemsOf(done).map((item) => item.status)).toEqual(['blocked', 'ok', 'blocked', 'ok'])
    // op 枚举不认识的取值在参数校验就被拒（整次调用报错，不会走到这里）
    await expect(call({ ops: [{ op: 'nope' }] })).rejects.toThrow(/只能是/)
  })

  it('link：目标不存在就失败，不退化成「检索 top1」（真机错链回归）', async () => {
    const made = itemsOf(await commit([{ op: 'new', title: '批错链来源' }]))[0]!
    const done = await commit([{ op: 'link', from: made.path, to: 'notes/concepts/转发等于转嫁理解成本' }])
    expect(itemsOf(done)[0]!.status).toBe('failed')
    expect(itemsOf(done)[0]!.message).toContain('找不到要链接的笔记')
    expect(fs.readFileSync(path.join(notebook, made.path), 'utf8')).not.toContain('[[')
  })

  it('预演跟踪新建路径：后续追加、加链与撞名都与执行一致', async () => {
    const ops = [
      { op: 'new', title: '批路径甲', name: 'batch-flow-a.md', body: '正文' },
      { op: 'append', path: './notes/batch-flow-a.md', text: '批内追加' },
      { op: 'new', title: '批路径乙', name: 'batch-flow-b', body: '正文' },
      { op: 'link', from: 'notes/batch-flow-a.md', to: 'notes/batch-flow-b.md' },
      { op: 'new', title: '批路径撞名', name: 'batch-flow-a' },
      { op: 'link', from: 'notes/batch-flow-a.md', to: 'Not an explicit path' },
    ]
    const plan = await call({ ops })
    expect(itemsOf(plan).map((item) => item.status)).toEqual(['ready', 'ready', 'ready', 'ready', 'blocked', 'unverified'])
    expect(itemsOf(plan)[0]!.path).toBe('notes/batch-flow-a.md')
    expect(fs.existsSync(path.join(notebook, 'notes/batch-flow-a.md'))).toBe(false)
    const done = await call({ ops, dry_run: false, expect_stamp: plan.stamp })
    expect(itemsOf(done).slice(0, 5).map((item) => item.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'blocked'])
    const appended = fs.readFileSync(path.join(notebook, 'notes/batch-flow-a.md'), 'utf8')
    expect(appended).toContain('批内追加')
    expect(appended).toContain('[[notes/batch-flow-b]]')
  })

  it('append / link / daily 在同一批里按顺序生效', async () => {
    const plan = await call({
      ops: [
        { op: 'new', title: '批流水甲', body: '正文' },
        { op: 'daily', entry: '今天做了一件小事' },
      ],
    })
    const items = itemsOf(plan)
    expect(items[0]!.status).toBe('ready')
    expect(items[1]!.status).toBe('unverified')

    const done = await commit([
      { op: 'new', title: '批流水乙', body: '正文' },
      { op: 'daily', entry: '流水记录一条' },
      { op: 'link', from: '批流水乙（待补路径）', to: '批流水乙' },
    ])
    expect(itemsOf(done)[0]!.status).toBe('ok')
    expect(itemsOf(done)[1]!.status).toBe('ok')
    // link 的 from 写错 → 单条 blocked，不影响前面两条
    expect(itemsOf(done)[2]!.status).toBe('blocked')
  })

  it('layered：同标题不同目录允许，同目录硬拒（与 createNote 的 dupCheck 同口径）', async () => {
    const layeredDir = path.join(home, 'batch-layered')
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, work: { path: layeredDir, structure: 'layered' } },
      active: 'work',
      notesDir: 'notes',
      dailyDir: 'journal',
      defaultTags: ['default'],
    })
    try {
      const tool = toolsFeature.buildTools(() => layeredDir).find((d) => d.name === 'zk_batch')!
      const run = async (args: Record<string, unknown>) => await tool.execute(args, { signal: AbortSignal.timeout(60_000) }) as Record<string, unknown>
      await notebookLib.ensureNotebook(store.config(layeredDir))
      const commitLayered = async (ops: Array<Record<string, unknown>>) => {
        const plan = await run({ ops })
        return run({ ops, dry_run: false, expect_stamp: plan.stamp })
      }
      const first = await commitLayered([{ op: 'new', title: '批分层甲', type: 'source', body: '正文' }])
      expect(itemsOf(first)[0]!.status).toBe('ok')
      expect(itemsOf(first)[0]!.path.startsWith('notes/sources/')).toBe(true)
      // 同目录同标题：预演就拦下来
      const same = await run({ ops: [{ op: 'new', title: '批分层甲', type: 'source', body: '正文' }] })
      expect(itemsOf(same)[0]!.status).toBe('blocked')
      // 不同目录同标题：layered 允许（createNote 只查同目录），这里不能把 flat 的口径套上去
      const other = await commitLayered([{ op: 'new', title: '批分层甲', type: 'concept', body: '正文' }])
      expect(itemsOf(other)[0]!.status).toBe('ok')
      expect(itemsOf(other)[0]!.path.startsWith('notes/concepts/')).toBe(true)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })

  it('输出能无损 JSON，且 op 枚举与参数校验共用一份 schema', async () => {
    const value = await call({ ops: [] }).catch((err: Error) => err)
    expect(value).toBeInstanceOf(Error)
    expect(String((value as Error).message)).toContain('ops 不能为空')
    // 提示要指向「原样重发 ops」，而不是把人推回单条工具（真机事故里就是这么放弃批量的）
    expect(String((value as Error).message)).toContain('原样再发')
    const barstamp = await call({ ops: [], expect_stamp: 'deadbeef' }).catch((err: Error) => err)
    expect(String((barstamp as Error).message)).toContain('不做跨调用缓存')
    const one = await call({ ops: [{ op: 'append' }] })
    expect(lossyPaths(one)).toEqual([])
    expect(itemsOf(one)[0]!.status).toBe('blocked')
    expect(toolLib.validateArgs(batch().parameters, { ops: [{ op: 'nope' }] }).length).toBe(1)
  })
})

describe('alias config', () => {
  test('只认 [alias] 段：上方注释进说明、注释掉的别名不算、非法工具名跳过', () => {
    const text = [
      '[note]',
      'filename = "{{id}}"',
      '',
      '[alias]',
      '# 随机抽一篇笔记',
      'lucky = "zk list --quiet --format full --sort random --limit 1"',
      '',
      '# 按参数列路径',
      "pick = 'zk list --quiet --format {{path}} $@'",
      '',
      'inline = "zk list --quiet $@" # 行尾说明',
      '',
      '#lucky2 = "ignored"',
      '',
      'bad name = "x"',
      // 首字符是 `-`：`zk -h` 会被当 flag，注册成工具执行的根本不是这个别名
      '"-h" = "不是别名"',
      'multi = """',
      'zk list --quiet',
      '"""',
      '',
      '[[alias]]',
      'fromArray = "不是命令表"',
      '',
      '[group."daily"]',
      'paths = ["journal"]',
      '',
      '[alias.foo]',
      'lucky = "不是命令表"',
    ].join('\n')
    const aliases = aliasLib.parseAliases(text)
    expect(aliases.map((a) => a.name)).toEqual(['lucky', 'pick', 'inline', 'multi'])
    expect(aliases[0]).toEqual({
      name: 'lucky',
      command: 'zk list --quiet --format full --sort random --limit 1',
      description: '随机抽一篇笔记',
    })
    expect(aliases[1].command).toBe('zk list --quiet --format {{path}} $@')
    expect(aliases[1].description).toBe('按参数列路径')
    expect(aliases[2].description).toBe('行尾说明')
    expect(aliases[3].command).toBe('zk list --quiet')
  })

  test('坏 TOML 不抛：解析不了的别名跳过，后面的照常读', () => {
    const aliases = aliasLib.parseAliases([
      '[alias]',
      'broken = "unterminated',
      'ok = "zk list $@"',
    ].join('\n'))
    expect(aliases.map((a) => a.name)).toEqual(['ok'])
  })
})

describe('alias tools', () => {
  it('把 [alias] 注册成 zk_<名>：执行 zk <名>，args 传给 $@', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-alias-'))
    try {
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default',
        zkPath: zkBin,
        notesDir: 'notes',
        dailyDir: 'journal',
        defaultTags: [],
        aliasTools: true,
      })
      const c = store.config()
      await notebookLib.ensureNotebook(c)
      const made = await zk.createNote(c, { title: 'Alias Note', content: 'alias body' })
      const file = path.join(dir, '.zk', 'config.toml')
      const before = fs.readFileSync(file, 'utf8')
      expect(before).toContain('[alias]')
      fs.writeFileSync(file, before.replace('[alias]\n', [
        '[alias]',
        '# 随机抽一篇笔记',
        'lucky = "zk list --quiet --format full --sort random --limit 1"',
        '',
        '# 按参数列路径',
        'pick = "zk list --quiet --format {{path}} $@"',
        '',
        '# 和内置 zk_search 撞名：跳过，不能覆盖内置工具',
        'search = "zk list $@"',
        '',
      ].join('\n')), 'utf8')

      const defs = toolsFeature.buildTools(() => dir)
      const names = defs.map((d) => d.name)
      expect(names).toContain('zk_lucky')
      expect(names).toContain('zk_pick')
      expect(names.filter((name) => name === 'zk_search')).toHaveLength(1)

      const lucky = defs.find((d) => d.name === 'zk_lucky')!
      expect(lucky.description).toContain('随机抽一篇笔记')
      const out = await lucky.execute({}, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(String(out.output)).toContain('Alias Note')
      expect(String(out.output)).toContain(made.path)
      expect(out.truncated).toBe(false)

      const pick = defs.find((d) => d.name === 'zk_pick')!
      const picked = await pick.execute(
        { args: ['--match', 'Alias'] },
        { signal: AbortSignal.timeout(30_000) },
      ) as Record<string, unknown>
      expect(String(picked.output).trim()).toBe(made.path)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'], aliasTools: false })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('开关默认关：[alias] 里有条目也不注册成工具，内置工具仍是 18 个', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-alias-off-'))
    try {
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default',
        zkPath: zkBin,
        notesDir: 'notes',
        dailyDir: 'journal',
        aliasTools: false,
      })
      await notebookLib.ensureNotebook(store.config())
      const file = path.join(dir, '.zk', 'config.toml')
      const body = fs.readFileSync(file, 'utf8').replace('[alias]\n', [
        '[alias]',
        '# 注册开关关着时，这条不许变成 zk_lucky',
        'lucky = "zk list --quiet --format full --sort random --limit 1"',
        '',
      ].join('\n'))
      fs.writeFileSync(file, body, 'utf8')
      // 别名确实写在 config.toml 里：下面的断言不是因为「没有别名」而通过
      expect(aliasLib.aliasesIn(dir).map((a) => a.name)).toEqual(['lucky'])

      const defs = toolsFeature.buildTools(() => dir)
      expect(defs.map((d) => d.name)).not.toContain('zk_lucky')
      expect(defs).toHaveLength(18)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'], aliasTools: false })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('开关只认 true / "true"：缺省与拼错的值都不打开', () => {
    const nb = path.join(home, 'nb-alias-switch')
    expect(store.normalizeConfig({ notebook: nb }).aliasTools).toBe(false)
    expect(store.normalizeConfig({ notebook: nb, aliasTools: true }).aliasTools).toBe(true)
    // 设置页与 zk-kit config set 传的都是字符串
    expect(store.normalizeConfig({ notebook: nb, aliasTools: 'true' }).aliasTools).toBe(true)
    for (const bad of [1, '1', 'yes', 'TRUE', 'True', 'false', 0, '', null, new Date(0)]) {
      expect(store.normalizeConfig({ notebook: nb, aliasTools: bad }).aliasTools).toBe(false)
    }
  })

  it('别名工具是全局的：当前笔记本没有这个别名时明确报错，而不是跑到别的库', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-alias-missing-'))
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-alias-other-'))
    try {
      store.writeConfig({
        notebooks: {
          default: { path: dir, structure: 'flat' },
          other: { path: other, structure: 'flat' },
        },
        active: 'default',
        zkPath: zkBin,
        notesDir: 'notes',
        dailyDir: 'journal',
        aliasTools: true,
      })
      const c = store.config()
      await notebookLib.ensureNotebook(c)
      const file = path.join(dir, '.zk', 'config.toml')
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('[alias]\n', '[alias]\nlucky = "zk list $@"\n'), 'utf8')
      const defs = toolsFeature.buildTools(() => dir)
      const lucky = defs.find((d) => d.name === 'zk_lucky')!
      // 本会话固定到另一本没有别名的库：工具还在，但执行要按当前笔记本核对
      session.pinSession('missing-alias-session', 'other', dir)
      await expect(lucky.execute({}, { signal: AbortSignal.timeout(30_000), agent: { id: 'missing-alias-session' } }))
        .rejects.toThrow(/当前笔记本没有别名/)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'], aliasTools: false })
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(other, { recursive: true, force: true })
    }
  })
  it('运行中关掉开关：已注册的别名工具立刻拒绝执行，不用等重载', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-alias-revoke-'))
    try {
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default',
        zkPath: zkBin,
        notesDir: 'notes',
        dailyDir: 'journal',
        aliasTools: true,
      })
      const c = store.config()
      await notebookLib.ensureNotebook(c)
      const file = path.join(dir, '.zk', 'config.toml')
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('[alias]\n', '[alias]\nlucky = "zk list $@"\n'), 'utf8')
      const lucky = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_lucky')!

      // 注册之后才关：工具还在列表里，但执行必须被拦下（清单要重载才变，权限不能等）
      store.writeConfig({ ...store.config(), aliasTools: false })
      await expect(lucky.execute({}, { signal: AbortSignal.timeout(30_000) }))
        .rejects.toThrow(/别名工具已停用/)
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'], aliasTools: false })
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('结构设置与记忆预算', () => {
  const m4dir = path.join(home, 'nb-m4')
  const m4 = store.normalizeConfig({ notebook: m4dir, zkPath: zkBin, structure: 'layered' })
  const agentsFile = path.join(m4dir, 'AGENTS.md')

  it('layered 初始化写 AGENTS.md：含关键约定，已有内容绝不覆盖', async () => {
    const first = await notebookLib.ensureNotebook(m4)
    expect(first.agentsWritten).toBe(true)
    const body = fs.readFileSync(agentsFile, 'utf8')
    // 工作约定：写之前查重、MEMORY 条目格式与每周节奏
    expect(body).toContain('zk_walk 一跳')
    expect(body).toContain('MEMORY.md')
    expect(body).toContain('WORKFLOW.md')
    // v12：检索策略交给工具接口自洽，模板不再教「检索词归宿 / 中文查正文或 tags」
    expect(body).not.toContain('## 检索词')
    expect(body).not.toContain('值得检索')
    expect(body).not.toContain('中文查正文或 tags')
    expect(body).not.toContain('中文查正文已并用子串检索')
    // 截断从底部往前丢：模板必须说清新条目写在哪，否则 agent 继续往下追加，最新的结论先没
    expect(body).toContain('新条目写顶部')

    fs.writeFileSync(agentsFile, '# 我自己写的\n\n不覆盖我。\n')
    const again = await notebookLib.ensureNotebook(m4)
    expect(again.agentsWritten).toBe(false)
    expect(fs.readFileSync(agentsFile, 'utf8')).toBe('# 我自己写的\n\n不覆盖我。\n')
  })

  it('AGENTS 模板守预算：≤ 190 词（它不参与截断，多 10 词 MEMORY 就少 10 词）', () => {
    expect(memory.countWords(notebookLib.AGENTS_TEMPLATE)).toBeLessThanOrEqual(190)
  })

  it('structureStatus 只报告：缺目录 / 缺 AGENTS.md 时 ready=false，不自己补', () => {
    fs.rmSync(path.join(m4dir, 'raw'), { recursive: true, force: true })
    fs.rmSync(agentsFile, { force: true })
    const st = notebookLib.structureStatus(m4)
    expect(st.mode).toBe('layered')
    expect(st.ready).toBe(false)
    expect(st.missing).toEqual(['raw'])
    expect(st.agents.required).toBe(true)
    expect(st.agents.present).toBe(false)
    // 只报告 = 检查本身不建目录
    expect(fs.existsSync(path.join(m4dir, 'raw'))).toBe(false)

    // flat 不要求 AGENTS.md
    const flat = notebookLib.structureStatus(store.normalizeConfig({ notebook: m4dir, structure: 'flat' }))
    expect(flat.mode).toBe('flat')
    expect(flat.agents.required).toBe(false)
  })

  it('按配置补建：缺什么补什么，补完 ready', async () => {
    const r = await notebookLib.ensureNotebook(m4)
    expect(r.dirsCreated).toEqual(['raw'])
    expect(r.agentsWritten).toBe(true)
    const st = notebookLib.structureStatus(m4)
    expect(st.ready).toBe(true)
    expect(st.agents.present).toBe(true)
  })

  it('layered 初始化写 WORKFLOW.md：改前清单与三分类，已有内容不覆盖', async () => {
    const wf = path.join(m4dir, 'WORKFLOW.md')
    fs.rmSync(wf, { force: true })
    const first = await notebookLib.ensureNotebook(m4)
    expect(first.workflowWritten).toBe(true)
    const body = fs.readFileSync(wf, 'utf8')
    expect(body).toContain('temporal update')
    expect(body).toContain('context variant')
    expect(body).toContain('contradiction')
    expect(body).toContain('动笔前必须出清单')
    // 不注入省预算，但要和 meta 同口径排除出检索，也不能被 zk_append 当流水账追加
    expect(zk.excludedNames(m4)).toContain(wf)
    expect(() => zk.appendToNote(m4, 'WORKFLOW.md', '追加')).toThrow(/meta/)

    fs.writeFileSync(wf, '# 我自己的流程\n')
    const again = await notebookLib.ensureNotebook(m4)
    expect(again.workflowWritten).toBe(false)
    expect(fs.readFileSync(wf, 'utf8')).toBe('# 我自己的流程\n')
  })

  it('raw/ 只读：zk_new / zk_append / zk_link / zk_supersede 都拒绝', async () => {
    const rawDir = path.join(m4dir, 'raw')
    fs.mkdirSync(rawDir, { recursive: true })
    await expect(zk.createNote(m4, { title: '不该写进 raw', dir: 'raw', content: 'x' })).rejects.toThrow(/raw/)
    expect(fs.readdirSync(rawDir)).toEqual([])

    const paper = path.join(rawDir, 'paper.md')
    fs.writeFileSync(paper, '# 原文\n\n一段原文。\n')
    expect(() => zk.appendToNote(m4, 'raw/paper.md', '追加')).toThrow(/raw/)

    const note = await zk.createNote(m4, { title: '要链原文的笔记', dir: 'notes/concepts', content: '正文' })
    await expect(zk.linkNotes(m4, 'raw/paper.md', note.path)).rejects.toThrow(/raw/)
    await expect(zk.supersedeNote(m4, { path: 'raw/paper.md', dryRun: false })).rejects.toThrow(/raw/)
    // 一个字都没动
    expect(fs.readFileSync(paper, 'utf8')).toBe('# 原文\n\n一段原文。\n')
  })

  it('设置写入后立刻生效：structure / memoryBudgetWords', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      store.writeConfig({ structure: 'layered', memoryBudgetWords: 180 })
      const next = store.config()
      expect(next.structure).toBe('layered')
      expect(next.memoryBudgetWords).toBe(180)
      // archiveDir 的非空变更另有专门用例（旧归档目录里有文件就拒绝改）
      expect(next.archiveDir).toBe('archive')
      // 预算真的进注入：180 词上限
      expect(memory.buildMemoryPayload(next).budget).toBe(180)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  it('zk_append 拒写 meta 文件', async () => {
    fs.writeFileSync(path.join(m4dir, 'MEMORY.md'), '# 记忆\n\n一条。\n')
    expect(() => zk.appendToNote(m4, 'AGENTS.md', '追加')).toThrow(/meta/)
    expect(() => zk.appendToNote(m4, 'MEMORY.md', '追加')).toThrow(/meta/)
    expect(() => zk.appendToNote(m4, 'DREAMS.md', '追加')).toThrow(/笔记不存在|meta/)
    const created = await zk.createNote(m4, { title: '可追加的普通笔记', dir: 'notes/concepts', content: '正文' })
    expect(zk.appendToNote(m4, created.path, '追加一段').appendedChars).toBe(4)
    // 子目录里的同名文件是普通笔记，不算 meta
    const nested = await zk.createNote(m4, { title: 'notes 下的 AGENTS', dir: 'notes/concepts', content: '正文' })
    expect(() => zk.appendToNote(m4, nested.path, '可以')).not.toThrow()
  })

  it('zk_stats 报 archived / superseded', async () => {
    const target = await zk.createNote(m4, { title: '会被废弃的结论', dir: 'notes/concepts', content: '旧结论' })
    const r = await zk.supersedeNote(m4, { path: target.path, dryRun: false })
    expect(r.performed).toBe(true)
    const stats = await zk.notebookStats(m4)
    expect(stats.archived).toBe(1)
    expect(stats.superseded).toBe(1)
    const defs = toolsFeature.buildTools()
    const statTool = defs.find((d) => d.name === 'zk_stats')!
    const line = statTool.output.render({}, { ...stats, notebook: m4dir })[0].text
    expect(line).toContain('归档 1')
    expect(line).toContain('superseded 1')
  })

  it('supersede 之后索引当场刷新：并发的 zk_stats 读到同一份结果', async () => {
    // 索引脏的时候，多个 zk 进程会各扫各的：同一次统计里「归档」和「活跃」对不上。
    // supersede 自己补索引之后，并发的两次统计必须完全一致。
    const dir = path.join(home, 'nb-stats-race')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const target = await zk.createNote(c, { title: '并发统计的结论', dir: 'notes/concepts', content: '旧结论' })
    await zk.supersedeNote(c, { path: target.path, dryRun: false })

    const [a, b] = await Promise.all([zk.notebookStats(c), zk.notebookStats(c)])
    expect(a.archived).toBe(1)
    expect(b.archived).toBe(1)
    expect(a.notes).toBe(b.notes)
    expect(a.superseded).toBe(1)

    // 搬走之后旧路径不该再被索引出来（哪怕只有一瞬间的「既不算归档也不算活跃」）
    const all = await zk.allNotes(c, { includeArchived: true })
    expect(all.some((n) => n.path === target.path)).toBe(false)
    expect(all.some((n) => n.path.startsWith(`${c.archiveDir}/`))).toBe(true)
  })
})

describe('cli: zk-kit config', () => {
  const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 30_000 })

  it('config get 读一个键；未知键报错并列出合法键', async () => {
    const paths = await import('../src/config/paths.ts')
    const got = run('config', 'get', 'structure')
    expect(got.status).toBe(0)
    expect((got.stdout ?? '').trim()).toBe(store.config().structure)
    expect(paths.CFG_FILE.length).toBeGreaterThan(0)

    const bad = run('config', 'get', 'nonsense')
    expect(bad.status).not.toBe(0)
    expect(bad.stderr ?? '').toContain('没有配置项 nonsense')
    expect(bad.stderr ?? '').toContain('structure')
  })

  it('install 拒绝非法版本号：不会拼出奇怪的 URL / 缓存路径', () => {
    const bad = run('install', '../evil')
    expect(bad.status).not.toBe(0)
    expect(bad.stderr ?? '').toContain('版本号不合法')
  })

  it('config set 只落盘：切到 layered 不建任何目录', async () => {
    const paths = await import('../src/config/paths.ts')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-cli-'))
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      store.writeConfig({ notebooks: { default: { path: dir, structure: 'flat' } }, zkPath: zkBin, structure: 'flat' })
      const r = run('config', 'set', 'structure=layered')
      expect(r.status).toBe(0)
      expect((r.stdout ?? '').trim()).toBe('structure = layered')
      expect(store.config().structure).toBe('layered')
      // 无缝切换的前提：改配置不碰磁盘，目录要等 zk-kit init
      expect(fs.existsSync(path.join(dir, 'raw'))).toBe(false)
      expect(fs.existsSync(path.join(dir, 'notes'))).toBe(false)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('归一化改了值要回显：structure=xyz 落盘成 flat 并告警', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      const r = run('config', 'set', 'structure=xyz')
      expect(r.status).toBe(0)
      expect(r.stderr ?? '').toContain('归一化')
      expect(r.stderr ?? '').toContain('"xyz" → 实际 "flat"')
      expect(store.config().structure).toBe('flat')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })

  it('config set notebook / notebooks 被拦下并指路（派生键不接受单键赋值）', async () => {
    const nb = run('config', 'set', 'notebook=/x')
    expect(nb.status).not.toBe(0)
    expect(nb.stderr ?? '').toContain('派生值')
    expect(nb.stderr ?? '').toContain('zk-kit notebooks')
    const nbs = run('config', 'set', 'notebooks=x')
    expect(nbs.status).not.toBe(0)
    expect(nbs.stderr ?? '').toContain('整体映射')
  })
})

describe('cli: zk-kit new', () => {
  const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 30_000 })

  it('layered 下按 --type 落位；dir 和 type 都没有、或 dir 不在 group 里就报错', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const dir = path.join(home, 'cli-layered')
    try {
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'layered' } },
        active: 'default',
        notesDir: 'notes',
        dailyDir: 'journal',
        defaultTags: [],
      })
      expect(run('init').status).toBe(0)
      const made = run('new', '--title', 'CLI 类型落位', '--type', 'source', '--body', '正文')
      expect(made.status).toBe(0)
      expect(made.stdout ?? '').toContain('notes/sources/')

      const bad = run('new', '--title', 'CLI 没有落点')
      expect(bad.status).not.toBe(0)
      expect(bad.stderr ?? '').toContain('要给 dir')

      const offGroup = run('new', '--title', 'CLI 显式根目录', '--dir', 'notes', '--body', '正文')
      expect(offGroup.status).not.toBe(0)
      expect(offGroup.stderr ?? '').toContain('不在任何 group')
      // 被拒的调用不留文件：notes/ 根上一个 .md 都不该有
      expect(fs.readdirSync(path.join(dir, 'notes')).filter((f) => f.endsWith('.md'))).toEqual([])

      const wrong = run('new', '--title', 'CLI 类型写错', '--type', 'nonsense')
      expect(wrong.status).not.toBe(0)
      expect(wrong.stderr ?? '').toContain('--type 只能是')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })
})

describe('cli: zk-kit notebooks', () => {
  const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 30_000 })

  test('add → use → list → remove，全程不炸且状态对得上（use 自动建好）', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const work = path.join(home, 'nb-work')
    try {
      const added = run('notebooks', 'add', 'work', work)
      expect(added.status).toBe(0)
      expect((added.stdout ?? '')).toContain(work)
      // add 不切换：当前还是 default；结构跟当前笔记本一致
      expect(store.config().active).toBe('default')
      expect(store.config().notebooks.work).toEqual({ path: work, structure: 'flat' })

      // 切换即就绪：use 顺手把目标笔记本建好，不用再跑 init
      const used = run('notebooks', 'use', 'work')
      expect(used.status).toBe(0)
      expect((used.stdout ?? '')).toContain('默认笔记本 → work')
      expect((used.stdout ?? '')).toContain('已自动建好')
      expect(store.config().notebook).toBe(work)
      expect(fs.existsSync(path.join(work, '.zk', 'config.toml'))).toBe(true)

      const listed = run('notebooks')
      expect(listed.status).toBe(0)
      expect(listed.stdout ?? '').toContain('* work')
      expect(listed.stdout ?? '').toContain('default')
      expect(listed.stdout ?? '').toContain('[flat]')

      const removed = run('notebooks', 'remove', 'work')
      expect(removed.status).toBe(0)
      expect(removed.stdout ?? '').toContain('磁盘目录与笔记保留')
      // 删掉的是当前那个 → 自动切回剩下的（剩下的本来就就绪，不再建一遍）
      expect(store.config().active).toBe('default')
      expect(store.config().notebooks).toEqual({ default: { path: notebook, structure: 'flat' } })
      // 只删配置：磁盘上的目录与笔记一个字不动
      expect(fs.existsSync(path.join(work, '.zk', 'config.toml'))).toBe(true)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(work, { recursive: true, force: true })
    }
  })

  test('结构跟着笔记本走：use 切到谁，config structure 就是谁的', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const work = path.join(home, 'nb-work-structure')
    try {
      run('notebooks', 'add', 'work', work)
      run('notebooks', 'use', 'work')
      const set = run('config', 'set', 'structure=layered')
      expect(set.status).toBe(0)
      expect(store.config().structure).toBe('layered')
      expect(store.config().notebooks.work.structure).toBe('layered')
      // 切回去：default 还是 flat，work 的 layered 不受影响
      run('notebooks', 'use', 'default')
      expect(store.config().structure).toBe('flat')
      expect(store.config().notebooks.work.structure).toBe('layered')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(work, { recursive: true, force: true })
    }
  })

  test('坏输入：非法名字 / 不存在 / 删最后一个', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    try {
      const bad = run('notebooks', 'add', 'bad!', '/x')
      expect(bad.status).not.toBe(0)
      expect(bad.stderr ?? '').toContain('名字不合法')

      const missing = run('notebooks', 'use', 'nope')
      expect(missing.status).not.toBe(0)
      expect(missing.stderr ?? '').toContain('没有这个笔记本')

      const last = run('notebooks', 'remove', 'default')
      expect(last.status).not.toBe(0)
      expect(last.stderr ?? '').toContain('至少要留一个笔记本')
      expect(store.config().notebooks).toEqual({ default: { path: notebook, structure: 'flat' } })
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
    }
  })
})

describe('install source', () => {
  // 装完要说清「刚才信任了谁」：换了镜像时不写出来，用户不知道二进制从哪来
  test('默认从 github.com 下，换了镜像就点名', () => {
    expect(installLib.sourceLabel(null)).toBe('github.com')
    expect(installLib.sourceLabel('https://ghproxy.example.com/https://github.com')).toContain('自定义镜像')
  })
})

interface FakeRes {
  statusCode: number
  headers: Record<string, string | number>
  body: string
  setHeader(name: string, value: string | number): void
  end(chunk?: unknown): void
}

function makeRes(): FakeRes {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

function makeReq(url: string, opts: { method?: string; host?: string; remote?: string } = {}): Record<string, unknown> {
  return {
    method: opts.method ?? 'GET',
    url,
    headers: { host: opts.host ?? '127.0.0.1:1234' },
    socket: { remoteAddress: opts.remote ?? '127.0.0.1' },
  }
}

describe('设置页', () => {
  test('设置页渲染：group 提示、按钮常驻、bool 字段走复选框', async () => {
    const globals = globalThis as Record<string, unknown>
    const previous = { window: globals.window, document: globals.document }
    const states: unknown[] = []
    let stateIndex = 0
    let Section: (() => unknown) | undefined
    const react = {
      createElement: (tag: string, props?: Record<string, unknown> | null, ...children: unknown[]) => ({ tag, props, children }),
      useState: (init: unknown) => [states[stateIndex++] ?? init, () => {}],
      useCallback: (fn: unknown) => fn,
      useEffect: () => {},
    }
    globals.window = {
      __ModuleLoader__: {
        load(spec: { factory: (require: (name: string) => unknown) => { Section: () => unknown } }) {
          const exported = spec.factory((name) => {
            if (name === 'react') return react
            throw new Error(` unexpected require: ${name}`)
          })
          Section = exported.Section
        },
      },
    }
    globals.document = {
      getElementById: () => null,
      createElement: () => ({}),
      head: { appendChild: () => {} },
    }

    try {
      await import('../src/features/settings/client.ts')
      expect(Section).toBeTruthy()
      const cfg = store.config()
      const render = (actualPaths: string[] | null, notebookExists = true, override: Partial<typeof cfg> = {}): string => {
        const current = { ...cfg, ...override }
        const snap = {
          ok: true,
          config: current,
          zk: { found: true, version: '0.15.7', source: 'managed' },
          notebook: { path: cfg.notebook, exists: notebookExists },
          structure: {
            mode: 'flat', dirs: [], missing: [], extra: [], ready: true,
            agents: { path: '', required: false, present: true },
            groupsOk: false,
            groups: [{ name: 'daily', expectedPaths: ['journal'], actualPaths, pathsOk: false, present: true }],
            groupWarnings: ['group "daily" paths 解析不了'],
          },
          memory: null,
          counts: null,
          countsError: null,
        }
        states.splice(0, states.length, current, '', JSON.stringify(current), snap, '', '', '', '', '', '', '')
        stateIndex = 0
        return JSON.stringify(Section!())
      }

      const manual = render(null)
      expect(manual).toContain('手动编辑 .zk/config.toml')
      expect(manual).not.toContain('跑 zk-kit groups --fix')
      expect(render(['old'])).toContain('跑 zk-kit groups --fix')
      // 自检在笔记本没初始化时也会说「点「写入人格模板」」：按钮必须始终在操作区，
      // 不能只在 notebook.exists 时出现，否则提示指向一个不存在的可点项。
      expect(manual).toContain('写入人格模板')
      expect(render(null, false)).toContain('写入人格模板')

      // bool 字段（aliasTools）必须是复选框，且状态里存的是真布尔：
      // 走文本控件会被拼成 "false" 字符串，保存时归一化当成没启用 —— 勾了却存不进。
      // 客户端模块的 factory 只在 import 时跑一次，换文件 import 拿不到第二个 Section，所以在这里验。
      expect(manual).toContain('把 [alias] 注册成工具')
      expect(manual).toContain('"type":"checkbox"')
      expect(manual).toContain('"checked":false')
      expect(manual).toContain('已关闭')
      const aliasOn = render(null, true, { aliasTools: true })
      expect(aliasOn).toContain('"checked":true')
      expect(aliasOn).toContain('已开启')

      // 配置读取失败时也要有可点的重试，而不是只剩一行红字
      states.splice(0, states.length, null, '', '', null, '', '读取失败', '', '', '', '', '')
      stateIndex = 0
      expect(JSON.stringify(Section!())).toContain('重试')
    } finally {
      globals.window = previous.window
      globals.document = previous.document
    }
  })

  test('自检：其他 group 损坏或共用路径都不能整体通过', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'settings-selftest-notebook')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    settingsFeature.registerSettings({ route: (p, h) => routes.set(p, h), isTrusted: () => true })
    const call = async (): Promise<{ ok: boolean; items: Array<{ name: string; ok: boolean; detail: string }> }> => {
      const res = makeRes()
      await routes.get('/dsh-zdiary-kit/api/selftest')!(makeReq('/dsh-zdiary-kit/api/selftest') as never, res as never)
      return JSON.parse(res.body)
    }
    const groupItem = (result: { items: Array<{ name: string; ok: boolean }> }) =>
      result.items.find((item) => item.name.startsWith('日记 group'))!

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'layered' } }, active: 'default', zkPath: zkBin })
      await notebookLib.ensureNotebook(store.config())
      const fresh = await call()
      expect(fresh.ok).toBe(true)
      const file = path.join(nb, '.zk', 'config.toml')
      const original = fs.readFileSync(file, 'utf8')
      fs.writeFileSync(file, original.replace('paths = ["notes/concepts"]', 'paths = ["notes/wrong"]'))
      const broken = await call()
      expect(groupItem(broken).ok).toBe(false)
      expect(broken.ok).toBe(false)

      fs.writeFileSync(file, original.replace('paths = ["notes/concepts"]', 'paths = ["journal"]'))
      const overlap = await call()
      expect(groupItem(overlap).ok).toBe(false)
      expect(overlap.ok).toBe(false)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })

  test('/persona：建库前也能点（按钮不依赖 notebook.exists），回包提示先初始化', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'settings-persona-preinit')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    settingsFeature.registerSettings({ route: (p, h) => routes.set(p, h), isTrusted: () => true })
    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'flat' } }, active: 'default', zkPath: zkBin })
      // 先看自检：人格缺失 + 库未初始化时，提示必须同时指出「写入人格模板」与「初始化 / 补建」
      const sres = makeRes()
      await routes.get('/dsh-zdiary-kit/api/selftest')!(
        makeReq('/dsh-zdiary-kit/api/selftest') as never, sres as never,
      )
      const selftest = JSON.parse(sres.body) as { items: Array<{ name: string; ok: boolean; detail: string }> }
      const personaItem = selftest.items.find((item) => item.name === '角色人格')!
      expect(personaItem.ok).toBe(true)
      expect(personaItem.detail).toContain('写入人格模板')
      expect(personaItem.detail).toContain('初始化 / 补建')

      const res = makeRes()
      await routes.get('/dsh-zdiary-kit/api/persona')!(
        makeReq('/dsh-zdiary-kit/api/persona', { method: 'POST' }) as never, res as never,
      )
      const d = JSON.parse(res.body) as {
        ok: boolean
        result: { personaWritten: boolean }
        warn: string | null
        notebook: { exists: boolean }
      }
      expect(d.ok).toBe(true)
      expect(d.result).toEqual({ personaWritten: true })
      // 人格文件写了不等于库建好了：必须把下一步说出来
      expect(d.notebook.exists).toBe(false)
      expect(d.warn).toContain('初始化')
      expect(fs.existsSync(path.join(nb, 'PERSONA.md'))).toBe(true)

      // 第二次点击：已存在（false），warn 不能再说「已写入」
      const again = makeRes()
      await routes.get('/dsh-zdiary-kit/api/persona')!(
        makeReq('/dsh-zdiary-kit/api/persona', { method: 'POST' }) as never, again as never,
      )
      const d2 = JSON.parse(again.body) as {
        result: { personaWritten: boolean }
        warn: string | null
      }
      expect(d2.result).toEqual({ personaWritten: false })
      expect(d2.warn).toContain('初始化')
      expect(d2.warn).not.toContain('已写入')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })
})

describe('只读视图', () => {
  test('渲染层：文本转义、代码块里的标记不生效、危险链接不放行', () => {
    expect(readonlyHtml.esc('<a href="x">&')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;')
    const out = readonlyHtml.renderMarkdown('**粗体** 与 `**不是粗体**`\n\n<script>alert(1)</script>\n\n[坏链接](javascript:alert(1))')
    expect(out).toContain('<strong>粗体</strong>')
    expect(out).toContain('<code>**不是粗体**</code>')
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(out).not.toContain('<script>')
    expect(out).not.toContain('javascript:alert(1)')
    expect(out).toContain('坏链接')
    const link = readonlyHtml.renderMarkdown('[查询](https://example.test/?a=1&b=2)')
    expect(link).toContain('href="https://example.test/?a=1&amp;b=2"')
    expect(link).not.toContain('&amp;amp;')
    // 协议相对链接（//host、\\host）不是站内，不能渲染成 <a>
    expect(readonlyHtml.renderMarkdown('[外站](//evil.example/x)')).not.toContain('<a')
    expect(readonlyHtml.renderMarkdown('[外站](\\\\evil.example/x)')).not.toContain('<a')
    expect(readonlyHtml.renderMarkdown('## 小节\n\n# 正文 H1', { skipFirstH1: true })).toContain('<h1>正文 H1</h1>')
  })

  test('路由：GET 可看、写方法 405、非回环 403、JSON 不吐路径', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-notebook')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (pathname: string, req: Record<string, unknown>): Promise<FakeRes> => {
      const handler = routes.get(pathname)
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(req as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      await notebookLib.ensureNotebook(store.config())
      const first = await zk.createNote(store.config(), { title: '只读样例一', content: '正文 <script>alert(1)</script> 与 **粗体**' })
      await zk.createNote(store.config(), { title: '只读样例二', content: '第二篇' })

      const view = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view'))
      expect(view.statusCode).toBe(200)
      expect(String(view.headers['content-type'])).toContain('text/html')
      expect(String(view.headers['content-security-policy'])).toContain("frame-ancestors 'none'")
      expect(view.body).toContain('只读样例一')
      expect(view.body).not.toContain('<script>')

      const page = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=' + encodeURIComponent(first.path)))
      expect(page.statusCode).toBe(200)
      expect(page.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(page.body).toContain('<strong>粗体</strong>')

      const api = await call('/dsh-zdiary-kit/api/notes', makeReq('/dsh-zdiary-kit/api/notes?limit=5'))
      expect(api.statusCode).toBe(200)
      const payload = JSON.parse(api.body) as { ok: boolean; notes: Array<Record<string, unknown>> }
      expect(payload.ok).toBe(true)
      expect(payload.notes.length).toBeGreaterThanOrEqual(2)
      expect(payload.notes[0]?.absPath).toBeUndefined()
      expect(JSON.stringify(payload)).not.toContain(nb)

      const one = await call('/dsh-zdiary-kit/api/note', makeReq('/dsh-zdiary-kit/api/note?path=' + encodeURIComponent(first.path)))
      expect(one.statusCode).toBe(200)
      expect(JSON.parse(one.body).note.content).toContain('<script>alert(1)</script>')

      const traversal = await call('/dsh-zdiary-kit/api/note', makeReq('/dsh-zdiary-kit/api/note?path=' + encodeURIComponent('../../etc/passwd')))
      expect(traversal.statusCode).toBe(400)

      const internal = await call('/dsh-zdiary-kit/api/note', makeReq('/dsh-zdiary-kit/api/note?path=' + encodeURIComponent('.zk/config.toml')))
      expect(internal.statusCode).toBe(400)

      const post = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view', { method: 'POST' }))
      expect(post.statusCode).toBe(405)
      expect(String(post.headers.allow)).toContain('GET')

      const remote = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view', { host: 'evil.example:1234' }))
      expect(remote.statusCode).toBe(403)

      // Host 看起来是回环、但对端是远程：这才是 isLoopback 比设置页更严的那条主张
      const remotePeer = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view', { host: '127.0.0.1:1234', remote: '192.168.1.9' }))
      expect(remotePeer.statusCode).toBe(403)

      // 畸形 Host 不能让 new URL 在路由外抛错（那会变成兜底的 500 JSON）
      const badHost = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view', { host: '127.0.0.1:80,evil.example' }))
      expect(badHost.statusCode).toBe(400)

      const feed = await call('/dsh-zdiary-kit/feed.xml', makeReq('/dsh-zdiary-kit/feed.xml'))
      expect(feed.statusCode).toBe(200)
      expect(String(feed.headers['content-type'])).toContain('rss+xml')
      expect(feed.body).toContain('<rss version="2.0">')
      expect(feed.body).toContain('只读样例一')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })

  test('详情页反链 / 标签 / 搜索 / HEAD；没初始化时 503 而不是空 200', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-notebook-2')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (pathname: string, req: Record<string, unknown>): Promise<FakeRes> => {
      const handler = routes.get(pathname)
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(req as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      await notebookLib.ensureNotebook(store.config())
      // 直接落盘 + index：这样 [[双链]] 和行内 #标签 都进了 zk 的索引（不走 zk new 的模板）
      fs.mkdirSync(path.join(nb, 'notes'), { recursive: true })
      fs.writeFileSync(path.join(nb, 'notes/target.md'), '# 反链目标\n\n被指向的一篇 #样板\n')
      fs.writeFileSync(path.join(nb, 'notes/source.md'), '# 反链来源\n\n指向 [[notes/target]]\n')
      fs.writeFileSync(path.join(nb, 'notes/material.txt'), '纯文本材料\n')
      await zk.indexNotebook(store.config())

      const target = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=notes%2Ftarget.md'))
      expect(target.statusCode).toBe(200)
      expect(target.body).toContain('<h2>反链</h2>')
      expect(target.body).toContain('反链来源')

      const source = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=notes%2Fsource.md'))
      expect(source.statusCode).toBe(200)
      expect(source.body).toContain('notes%2Ftarget.md')

      // txt / org 不在只读视图里：zk 不索引它们，放进来就是「能直连、搜不到」的假入口
      const txt = await call('/dsh-zdiary-kit/api/note', makeReq('/dsh-zdiary-kit/api/note?path=notes%2Fmaterial.txt'))
      expect(txt.statusCode).toBe(400)
      expect(JSON.parse(txt.body).error).toContain('.md')

      const tags = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=tags'))
      expect(tags.statusCode).toBe(200)
      expect(tags.body).toContain('样板')

      const tag = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=tag&tag=' + encodeURIComponent('样板')))
      expect(tag.statusCode).toBe(200)
      expect(tag.body).toContain('反链目标')

      const search = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?q=' + encodeURIComponent('反链目标')))
      expect(search.statusCode).toBe(200)
      expect(search.body).toContain('反链目标')

      const head = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view', { method: 'HEAD' }))
      expect(head.statusCode).toBe(200)
      expect(String(head.headers['content-security-policy'])).toContain("frame-ancestors 'none'")

      // 换到没初始化过的目录：页面给提示，机器接口给 503（不是 200 的空列表 / 空频道）
      store.writeConfig({ notebooks: { default: { path: path.join(home, 'readonly-empty'), structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      const coldView = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view'))
      expect(coldView.statusCode).toBe(200)
      expect(coldView.body).toContain('笔记本还没初始化')
      const coldApi = await call('/dsh-zdiary-kit/api/notes', makeReq('/dsh-zdiary-kit/api/notes'))
      expect(coldApi.statusCode).toBe(503)
      expect(JSON.parse(coldApi.body).ok).toBe(false)
      const coldFeed = await call('/dsh-zdiary-kit/feed.xml', makeReq('/dsh-zdiary-kit/feed.xml'))
      expect(coldFeed.statusCode).toBe(503)
      expect(coldFeed.body).not.toContain('<rss')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
      fs.rmSync(path.join(home, 'readonly-empty'), { recursive: true, force: true })
    }
  })

  test('结构可读：type / status 徽标、标签页过滤、归档旧结论可见、详情页出链', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-notebook-3')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (pathname: string, req: Record<string, unknown>): Promise<FakeRes> => {
      const handler = routes.get(pathname)
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(req as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'layered' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      const cfg = store.config()
      await notebookLib.ensureNotebook(cfg)
      // 真起 zk 建一篇来源 + 一篇结论：supersede 把来源搬进 archive/，结论链向它
      const source = await zk.createNote(cfg, { title: '旧来源', content: '旧来源正文 #样板', dir: 'notes/sources', type: 'source' })
      const concept = await zk.createNote(cfg, { title: '新结论', content: '新结论正文 [[旧来源]] #样板', dir: 'notes/concepts', type: 'concept' })
      await zk.linkNotes(cfg, concept.path, source.path)
      await zk.supersedeNote(cfg, { path: source.path, by: concept.path, reason: '有新结论', dryRun: false })
      const archivedRel = 'archive/notes/sources/' + path.basename(source.path)
      // 固定 mtime 再重建索引：created 是日期粒度（两篇同一天就恒等），拿它断言「排序生效」恒真；
      // modified 才是 --sort 真正吃的键。让归档那篇更新，看它会不会被排到前面。
      const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second))
      fs.utimesSync(path.join(nb, concept.path), at(10), at(10))
      fs.utimesSync(path.join(nb, archivedRel), at(20), at(20))
      await zk.indexNotebook(cfg)

      // scanNotes：归档默认被排除口径吞掉；includeArchived 才回得来（与 zk_search 的 include_archived 同一口径）
      const plain = await zk.scanNotes(cfg, {})
      expect(plain.notes.map((n) => n.path)).not.toContain(archivedRel)
      const withArchive = await zk.scanNotes(cfg, { includeArchived: true })
      expect(withArchive.notes.map((n) => n.path)).toContain(archivedRel)
      expect(withArchive.notes.find((n) => n.path === archivedRel)?.status).toBe('superseded')

      // scanNotes：sort 交给 zk（SORT_TERMS 里的值），modified-desc 确实把最新的排前面 ——
      // 归档那篇 mtime 更新，就该排在活结论前面（默认序里它是后面的）。
      const sorted = await zk.scanNotes(cfg, { sort: 'modified-desc', includeArchived: true })
      expect(sorted.notes.map((n) => n.path)).toEqual([archivedRel, concept.path])

      const view = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view'))
      expect(view.statusCode).toBe(200)
      // 首页连归档一起扫：旧结论重新可见，且带 superseded 徽标
      expect(view.body).toContain('已归档（superseded）')
      expect(view.body).toContain('badge superseded')
      expect(view.body).toContain('旧来源')
      // 归档不混进「最近更新」：活结论在前，归档在自己的小节里
      const recent = view.body.slice(view.body.indexOf('<h2>最近更新</h2>'), view.body.indexOf('<h2>已归档'))
      expect(recent).toContain('新结论')
      expect(recent).not.toContain('旧来源')
      expect(recent).toContain('class="type"')
      expect(recent).toContain('concept')

      // 标签页 / 标签过滤：纯 GET 查询串，无 JS
      const byStatus = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=tags&status=superseded'))
      expect(byStatus.body).toContain('旧来源')
      expect(byStatus.body).not.toContain('新结论')
      const byType = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=tags&type=concept'))
      expect(byType.body).toContain('新结论')
      expect(byType.body).not.toContain('旧来源')
      // type 下拉只列真实存在的类型（NOTE_KINDS + daily），别放 meeting / person / topic 这种查了恒空的选项
      const typeSelect = byType.body.match(/<select name="type"[\s\S]*?<\/select>/)?.[0] ?? ''
      expect(typeSelect).toBeTruthy()
      expect([...typeSelect.matchAll(/value="([^"]*)"/g)].map((m) => m[1]).filter(Boolean).sort())
        .toEqual(['concept', 'daily', 'entity', 'pattern', 'source'])

      // 标签页列出归档旧结论（includeArchived：agent 查得回，人也看得见）
      const tag = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=tag&tag=' + encodeURIComponent('样板')))
      expect(tag.body).toContain('旧来源')
      expect(tag.body).toContain('badge superseded')

      // 详情页：出链一节（反链一直有，出链原来只在 zk_walk 里）
      const conceptPage = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=' + encodeURIComponent(concept.path)))
      expect(conceptPage.statusCode).toBe(200)
      expect(conceptPage.body).toContain('<h2>出链</h2>')
      expect(conceptPage.body).toContain(encodeURIComponent(archivedRel))
      expect(conceptPage.body).toContain('badge superseded')

      // 归档页：能打开、指出被谁取代、反链不因归档消失
      const archivedPage = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=' + encodeURIComponent(archivedRel)))
      expect(archivedPage.statusCode).toBe(200)
      expect(archivedPage.body).toContain('取代')
      expect(archivedPage.body).toContain('新结论')

      // RSS 与首页「最近更新」同一份口径：归档旧结论不进 feed
      const feed = await call('/dsh-zdiary-kit/feed.xml', makeReq('/dsh-zdiary-kit/feed.xml'))
      expect(feed.statusCode).toBe(200)
      expect(feed.body).toContain('新结论')
      expect(feed.body).not.toContain('旧来源')

      // api/notes 的 type / status 与页面同一份口径：带过滤条件时连归档一起查，默认列表仍不含归档
      const apiArchived = await call('/dsh-zdiary-kit/api/notes', makeReq('/dsh-zdiary-kit/api/notes?status=superseded'))
      const apiArchivedJson = JSON.parse(apiArchived.body) as { count: number; notes: { path: string }[] }
      expect(apiArchivedJson.notes.map((n) => n.path)).toEqual([archivedRel])
      const apiDefault = await call('/dsh-zdiary-kit/api/notes', makeReq('/dsh-zdiary-kit/api/notes'))
      expect((JSON.parse(apiDefault.body) as { notes: { path: string }[] }).notes.map((n) => n.path)).not.toContain(archivedRel)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })
})

describe('0.8.x：记忆与笔记本加固', () => {
  const fresh = (name: string, structure: 'flat' | 'layered' = 'flat') =>
    store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure })

  it('MEMORY 条目的日期 / 退役 / 退役后失效都各自计数', async () => {
    const cfg = fresh('nb-p13')
    await notebookLib.ensureNotebook(cfg)
    const live = await zk.createNote(cfg, { title: '活结论', content: '正文 #x' })
    await zk.indexNotebook(cfg)
    fs.writeFileSync(path.join(cfg.notebook, 'MEMORY.md'), [
      '# 记忆',
      '',
      `- 活结论（2026-01-01）[[${live.path}]]`,
      '- 没日期也没来源的条目',
      '- [superseded 2026-02-01] 旧结论 → [[notes/已经不存在.md]]',
      '',
    ].join('\n'))

    const lint = await lintLib.lintNotebook(cfg)
    expect(lint.memoryLinks.files).toBe(1)
    expect(lint.memoryLinks.undated).toBe(1)
    expect(lint.memoryLinks.unlinked).toBe(1)
    expect(lint.memoryLinks.retired).toBe(1)
    expect(lint.memoryLinks.retiredBroken).toBe(1)
    // 退役行指向的目标也会在「失效链接」里报一次：两句话意思不同，不合并
    expect(lint.memoryLinks.total).toBe(1)
    expect(lintLib.formatMemoryLinks(lint.memoryLinks)).toContain('1 条已退役，其中 1 条的新结论不是活笔记')
  })

  it('模板带版本标记，并写清日期与退役格式', () => {
    for (const body of [notebookLib.AGENTS_TEMPLATE, notebookLib.AGENTS_TEMPLATE_FLAT]) {
      expect(body.startsWith('<!-- zdiary-template: v')).toBe(true)
      expect(body).toContain('YYYY-MM-DD')
      expect(body).toContain('[superseded')
      // v5：写了来源链接，还得说清「要真的去读它」，否则模型只把它当脚注
      expect(body).toContain('先 read 核对来源')
    }
    expect(notebookLib.WORKFLOW_TEMPLATE.startsWith('<!-- zdiary-workflow: v')).toBe(true)
  })

  it('flat 默认不写 AGENTS；显式 withAgents 写精简版且不覆盖', async () => {
    const cfg = fresh('nb-p16')
    const first = await notebookLib.ensureNotebook(cfg)
    expect(first.agentsWritten).toBe(false)
    expect(fs.existsSync(path.join(cfg.notebook, 'AGENTS.md'))).toBe(false)

    const written = await notebookLib.ensureNotebook(cfg, undefined, { withAgents: true })
    expect(written.agentsWritten).toBe(true)
    const body = fs.readFileSync(path.join(cfg.notebook, 'AGENTS.md'), 'utf8')
    expect(body).toContain('<!-- zdiary-template')
    // flat 模板不许出现分层结构的路径与 WORKFLOW.md
    expect(body).not.toContain('notes/sources')
    expect(body).not.toContain('WORKFLOW.md')
    expect(memory.countWords(notebookLib.AGENTS_TEMPLATE_FLAT)).toBeLessThanOrEqual(90)

    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), '# 我自己写的\n')
    const again = await notebookLib.ensureNotebook(cfg, undefined, { withAgents: true })
    expect(again.agentsWritten).toBe(false)
    expect(fs.readFileSync(path.join(cfg.notebook, 'AGENTS.md'), 'utf8')).toBe('# 我自己写的\n')
  })

  it('flat 有分层目录时报 extra；archive 不算漂移；layered 不报', async () => {
    const dir = path.join(home, 'nb-p17')
    fs.mkdirSync(path.join(dir, 'notes/concepts'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'archive'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'journal'), { recursive: true })
    const flat = store.normalizeConfig({ notebook: dir, structure: 'flat' })
    const st = notebookLib.structureStatus(flat)
    expect(st.ready).toBe(true)
    expect(st.extra).toEqual(['notes/concepts'])
    expect(st.extra).not.toContain('archive')

    // 只有 archive 的 flat 库（跑过一次 supersede）：不是漂移，不能误报
    const onlyArchive = path.join(home, 'nb-p17-archive')
    fs.mkdirSync(path.join(onlyArchive, 'archive'), { recursive: true })
    fs.mkdirSync(path.join(onlyArchive, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(onlyArchive, 'journal'), { recursive: true })
    expect(notebookLib.structureStatus(store.normalizeConfig({ notebook: onlyArchive, structure: 'flat' })).extra).toEqual([])

    // layered 的分层目录本来就在配置里，不算多余
    expect(notebookLib.structureStatus(store.normalizeConfig({ notebook: dir, structure: 'layered' })).extra).toEqual([])
  })

  test('空模板小节：兼容 CRLF、缩进和 HTML 块注释，保留行号', () => {
    const scan = sectionsLib.emptyTemplateSlots
    const note = [
      '---', 'title: 示例', '---', '', '   ## Content ###',
      '<!-- 占位', '```md', '## 注释里的假标题', '-->', '', '  ## 自定义', '正文',
    ].join('\r\n')
    expect(scan(note)).toEqual([{ heading: 'Content', line: 5 }])
    expect(scan('## Content\n\n## 自定义\n<!-- 还没有正文 -->')).toEqual([])
    expect(scan('## Content\n\n<!--\n## 假标题\n正文示例\n-->')).toEqual([])
    expect(scan('## Content\n<!-- 占位 -->正文\n## 自定义\n正文')).toEqual([])
    expect(scan('## Content\n```md\n<!--\n## 假标题\n```\n## 自定义\n正文')).toEqual([])
    expect(scan('## Content\n\n## 自定义\n```md\n<!-- 示例 -->\n```')).toEqual([{ heading: 'Content', line: 1 }])
    expect(scan('## Content\n\n    ## 四空格不是标题\n    正文')).toEqual([])
  })

  it('扫描跳过了文件时，即使没有发现空模板小节也在摘要提示', async () => {
    const cfg = fresh('nb-empty-sections-skipped', 'layered')
    await notebookLib.ensureNotebook(cfg)
    const baseline = await lintLib.lintNotebook(cfg)
    const note = { path: 'notes/concepts/large.md', title: '大文件' } as Parameters<typeof lintLib.emptySectionStatus>[1][number]
    const abs = path.join(cfg.notebook, note.path)
    fs.writeFileSync(abs, 'x'.repeat(lintLib.EMPTY_SECTION_MAX_BYTES + 1))
    const emptySections = lintLib.emptySectionStatus(cfg, [note], () => false)
    expect(emptySections).toEqual({ scanned: 0, skipped: 1, notes: 0, total: 0, truncated: false, items: [] })
    expect(lintLib.formatLintExtras({ ...baseline, emptySections }).join('\n')).toContain('空模板小节扫描不完整：1 篇没读')
    expect(lintLib.formatLintExtras(baseline).join('\n')).not.toContain('空模板小节扫描不完整')
  })

  it('P1：空模板小节单列一桶；日记版式的空节与正常笔记不报', async () => {
    const cfg = fresh('nb-empty-sections', 'layered')
    await notebookLib.ensureNotebook(cfg)
    const shell = await zk.createNote(cfg, { title: '空壳概念', dir: 'notes/concepts', content: '## 一句话\n\n正文 #x' })
    await zk.createNote(cfg, { title: '正常概念', dir: 'notes/concepts', content: '正文 #x' })
    const source = await zk.createNote(cfg, {
      title: '空壳来源',
      dir: 'notes/sources',
      type: 'source',
      content: '## 核心做法\n\n做法 #x',
    })
    await zk.ensureDailyNote(cfg)
    await zk.indexNotebook(cfg)

    const lint = await lintLib.lintNotebook(cfg)
    // 概念 1 处 + 来源 2 处；日记的 Observations / Loose ends 空着是版式，不进这一桶
    expect(lint.emptySections.total).toBe(3)
    expect(lint.emptySections.notes).toBe(2)
    expect(lint.emptySections.skipped).toBe(0)
    const byPath = new Map(lint.emptySections.items.map((i) => [i.path, i.empty.map((e) => e.heading)]))
    expect(byPath.get(shell.path)).toEqual(['Content'])
    expect(byPath.get(source.path)).toEqual(['Key claims', 'Quotes'])
    expect(lint.emptySections.items.some((i) => i.path.startsWith('journal/'))).toBe(false)
    expect(lintLib.formatLintExtras(lint).join('\n')).toContain('空模板小节')

    // 围栏代码里的 `## 示例` 不是标题；小节里只装一个代码块也不是「空」—— 两种都不能误报
    const fenced = path.join(cfg.notebook, 'notes/concepts/fenced.md')
    fs.writeFileSync(fenced, '---\ntype: concept\ntitle: 围栏\n---\n\n# 围栏\n\n## Content\n\n```md\n## 示例\n```\n\n## 我的理解\n\n真内容\n')
    await zk.indexNotebook(cfg)
    const again = await lintLib.lintNotebook(cfg)
    expect(again.emptySections.items.some((i) => i.path === 'notes/concepts/fenced.md')).toBe(false)
    expect(again.emptySections.total).toBe(3)
  })

  it('frontmatter 缺 type / status / authority 单列一桶，日记跳过；flat 不查', async () => {
    const cfg = fresh('nb-p213', 'layered')
    await notebookLib.ensureNotebook(cfg)
    fs.writeFileSync(path.join(cfg.notebook, 'notes/concepts/partial.md'), '---\ntype: concept\ntitle: 部分\n---\n\n正文 #x\n')
    fs.writeFileSync(path.join(cfg.notebook, 'notes/concepts/full.md'), '---\ntype: concept\ntitle: 完整\nstatus: active\nauthority: expert\n---\n\n正文 #y\n')
    await zk.ensureDailyNote(cfg)
    await zk.indexNotebook(cfg)

    const lint = await lintLib.lintNotebook(cfg)
    expect(lint.incomplete.total).toBe(1)
    expect(lint.incomplete.truncated).toBe(false)
    expect(lint.incomplete.items[0]?.path).toBe('notes/concepts/partial.md')
    expect(lint.incomplete.items[0]?.missing.sort()).toEqual(['authority', 'status'])
    expect(lint.incomplete.byField).toEqual({ type: 0, status: 1, authority: 1 })

    // flat 的笔记本来就不写这三个字段：整库标红没有信息量
    const flat = fresh('nb-p213-flat')
    await notebookLib.ensureNotebook(flat)
    await zk.createNote(flat, { title: 'flat 笔记', content: '正文 #z' })
    await zk.indexNotebook(flat)
    expect((await lintLib.lintNotebook(flat)).incomplete.total).toBe(0)
  })

  test('大小写变体与单例；标签不足 30 个不报', () => {
    const rec = (tags: string[]) => ({ tags } as unknown as Parameters<typeof lintLib.tagHygiene>[0][number])
    const few = lintLib.tagHygiene([rec(['Agent']), rec(['agent'])])
    expect(few.reported).toBe(false)

    const many = [
      rec(['Agent']), rec(['Agent']), rec(['Agent']), rec(['agent']), rec(['agent']),
      ...Array.from({ length: 28 }, (_v, i) => rec([`tag-${i}`])),
    ]
    const tags = lintLib.tagHygiene(many)
    expect(tags.reported).toBe(true)
    expect(tags.total).toBe(30)
    expect(tags.caseVariants.total).toBe(1)
    expect(tags.caseVariants.items[0]?.variants).toEqual(['Agent', 'agent'])
    expect(tags.caseVariants.items[0]?.total).toBe(5)
    expect(tags.singletons.total).toBe(28)
  })

  it('无标记 / 旧版本都算旧模板，当前版本不算；旧模板结果直接带新版全文', async () => {
    const cfg = fresh('nb-p215', 'layered')
    await notebookLib.ensureNotebook(cfg)
    // layered 初始化会写 AGENTS.md；先删掉，验证「没有文件」不是旧模板
    fs.rmSync(path.join(cfg.notebook, 'AGENTS.md'))
    const noAgents = lintLib.templateStatus(cfg)
    expect(noAgents).toMatchObject({ present: false, version: 0, current: agentsTpl.TEMPLATE_VERSION, stale: false })
    // WORKFLOW.md 单独核对（独立标记）：layered 初始化会写这一页，当前版本不该报旧
    expect(noAgents.workflow.present).toBe(true)
    expect(noAgents.workflow.version).toBe(agentsTpl.WORKFLOW_VERSION)
    expect(noAgents.workflow.stale).toBe(false)

    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), '# 手写规则\n')
    const old = lintLib.templateStatus(cfg)
    expect(old.present).toBe(true)
    expect(old.version).toBe(0)
    expect(old.stale).toBe(true)
    // 插件装进 DSH 后 docs 在包内、agent 读不到：新版全文必须跟着结果走，不能只给相对路径
    expect(old.currentText).toBe(notebookLib.AGENTS_TEMPLATE)
    const extras = lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfg)) }).join('\n')
    expect(extras).toContain('新版模板全文')
    expect(extras).toContain(`<!-- zdiary-template: v${agentsTpl.TEMPLATE_VERSION} -->`)
    expect(extras).not.toContain('docs/features/memory.md')

    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), '<!-- zdiary-template: v99 -->\n\n# 未来版本\n')
    // 插件比库旧：仍然报（不然升过插件又降级的人永远看不见），但不能把当前版本的模板递过去
    // —— agent 会照着合并、把标记改成当前版本，等于把规则回退
    const future = lintLib.templateStatus(cfg)
    expect(future.stale).toBe(true)
    expect(future.currentText).toBeUndefined()
    const futureExtras = lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfg)) }).join('\n')
    expect(futureExtras).toContain('模板版本比插件新')
    expect(futureExtras).not.toContain('新版模板全文')
    expect(futureExtras).not.toContain('--- 新版模板开始 ---')

    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), notebookLib.AGENTS_TEMPLATE)
    const now = lintLib.templateStatus(cfg)
    expect(now.version).toBe(now.current)
    expect(now.stale).toBe(false)
    expect(now.currentText).toBeUndefined()

    // 只把首行数字改成当前版本、正文还留着 v3 的句子：版本号对了不算合并完
    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'),
      `<!-- zdiary-template: v${agentsTpl.TEMPLATE_VERSION} -->\n\n# 知识库工作约定\n\n` +
      'MEMORY.md 每条：结论（YYYY-MM-DD）[[来源路径]]，先 zk_read 核对来源。\n\n' +
      '> zdiary 生成；DSH 不会自动加载，插件每轮注入。\n')
    const faked = lintLib.templateStatus(cfg)
    expect(faked.stale).toBe(true)
    expect(faked.mismatch).toBe(true)
    expect(faked.mismatchDetail).toContain('DSH 不会自动加载')
    expect(faked.currentText).toBe(notebookLib.AGENTS_TEMPLATE)
    const fakedExtras = lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfg)) }).join('\n')
    expect(fakedExtras).toContain('疑似只改了版本号')
    expect(fakedExtras).toContain('DSH 不会自动加载')
    expect(fakedExtras).toContain('--- 新版模板开始 ---')

    // 哨兵的另一半：数字改成当前版本、正文却缺了只有当前版本才有的那句
    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'),
      `<!-- zdiary-template: v${agentsTpl.TEMPLATE_VERSION} -->\n\n# 知识库工作约定\n\n` +
      'MEMORY.md 每条：结论（YYYY-MM-DD）[[来源路径]]；退役写 - [superseded]。\n')
    const missing = lintLib.templateStatus(cfg)
    expect(missing.mismatch).toBe(true)
    expect(missing.mismatchDetail).toContain('先 read 核对来源')

    // flat 库拿 flat 模板：不能把 raw/ archive/ WORKFLOW.md 这些它没有的路径塞回去
    const flat = fresh('nb-p215-flat')
    await notebookLib.ensureNotebook(flat)
    fs.writeFileSync(path.join(flat.notebook, 'AGENTS.md'), '# 手写规则\n')
    const flatOld = lintLib.templateStatus(flat)
    expect(flatOld.currentText).toBe(notebookLib.AGENTS_TEMPLATE_FLAT)
    expect(flatOld.currentText).not.toContain('raw/')
  })

  it('只读视图记忆页显示四份文件与预算；meta 仍不能按路径打开', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-memory')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (pathname: string, req: Record<string, unknown>): Promise<FakeRes> => {
      const handler = routes.get(pathname)
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(req as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      await notebookLib.ensureNotebook(store.config())
      await zk.createNote(store.config(), { title: '记忆双链目标', content: '目标' })
      fs.writeFileSync(path.join(nb, 'MEMORY.md'), '# 记忆\n\n- 双链 [[记忆双链目标]]\n\n<script>alert(1)</script>\n')
      // 模板首行是 `<!-- zdiary-template: vN -->`：记忆页要按注释处理，不能当正文显示出来
      fs.writeFileSync(path.join(nb, 'AGENTS.md'), notebookLib.AGENTS_TEMPLATE)

      const page = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      expect(page.statusCode).toBe(200)
      // 记忆页分人格 / 用户 / 工作约定 / 记忆 / 周审 + 载荷预览，不再只有四份文件名
      for (const name of ['人格', '用户', '工作约定', '记忆', '周审', '载荷预览']) expect(page.body).toContain(name)
      expect(page.body).toContain('PERSONA.md')
      expect(page.body).toContain('记忆双链目标</a>')
      expect(page.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      expect(page.body).not.toContain('<script>')
      expect(page.body).toContain('还没写')
      expect(page.body).toContain('词（AGENTS')
      // 版本标记整行不渲染；模板正文照常显示（H1 由 skipFirstH1 让位给页面标题之外的小节）
      expect(page.body).toContain('zk_supersede')
      // 载荷预览里会原样出现（转义后）；页面正文不能把它当正文渲染成裸标记
      expect(page.body).not.toContain('<!-- zdiary-template')

      // 格式债摆在用量下面 —— 没日期要说，没来源的 0 也列出来（好和别的库对比）
      expect(page.body).toContain('格式：1/1 条没日期 · 0 条没来源')

      // 全干净就不写这一行（不能出现空的「格式：」）
      fs.writeFileSync(path.join(nb, 'MEMORY.md'), '# 记忆\n\n- 2026-11-05 双链 [[记忆双链目标]]\n')
      const clean = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      expect(clean.body).not.toContain('格式：')

      // 模板版本只读首行标记（不跑 lint）：旧版要报出来
      fs.writeFileSync(path.join(nb, 'AGENTS.md'), '<!-- zdiary-template: v5 -->\n\n# 旧约定\n')
      const old = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      expect(old.body).toContain('格式：AGENTS 模板 v5（当前 v' + agentsTpl.TEMPLATE_VERSION + '）')

      // v3.3 修订：格式债只有一个口径 —— 退役条目不算，`[[   ]]` 不算来源。
      // 同一份 MEMORY 在记忆页 / 注入载荷 / zk_lint 三处必须给出同一对数字。
      fs.writeFileSync(path.join(nb, 'MEMORY.md'), [
        '# 记忆', '',
        '- 活条目：没日期也没来源',
        '- [superseded 2026-01-01] 退役条目 → [[记忆双链目标]]',
        '- 空目标也不算来源：[[   ]]（2026-11-05）',
        '',
      ].join('\n'))
      fs.writeFileSync(path.join(nb, 'AGENTS.md'), notebookLib.AGENTS_TEMPLATE)
      const debtPage = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      // 活条目 2 条：1 条没日期；两条都没有有效来源（退役那条不计；`[[   ]]` 空目标也不算来源）
      expect(debtPage.body).toContain('格式：1/2 条没日期 · 2 条没来源')
      const payload = memory.buildMemoryPayload(store.config())
      expect(payload.formatDebt).toEqual({ total: 2, undated: 1, unlinked: 2 })
      const bucket = lintLib.memoryLinkIssues(store.config(), [])
      expect(bucket.undated).toBe(payload.formatDebt.undated)
      expect(bucket.unlinked).toBe(payload.formatDebt.unlinked)

      // 位置债：工作约定那两句话的机械核对，四处（注入 / 记忆页 / lint / zk_context）同一个数，只报告不改文件
      fs.writeFileSync(path.join(nb, 'MEMORY.md'), [
        '# 记忆', '',
        '- **旧一。**（2026-11-01）[[记忆双链目标]]',
        '- **旧二。**（2026-11-01）[[记忆双链目标]]',
        '- **新条目追加在末尾。**（2026-11-15）[[记忆双链目标]]',
        '',
      ].join('\n'))
      const orderPage = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      expect(orderPage.body).toContain('位置（工作约定核对）：1 条新条目没写顶部（最新在第 3 条） · 2 条并列最旧（2026-11-01，按位置决胜）')
      const orderPayload = memory.buildMemoryPayload(store.config())
      expect(orderPayload.orderDebt).toEqual({ outOfOrder: 1, newestAt: 3, oldestTies: 2, oldestDate: '2026-11-01' })
      const orderBucket = lintLib.memoryLinkIssues(store.config(), [])
      expect(orderBucket.outOfOrder).toBe(orderPayload.orderDebt.outOfOrder)
      expect(orderBucket.oldestTies).toBe(orderPayload.orderDebt.oldestTies)
      expect(lintLib.formatMemoryLinks(orderBucket)).toContain('1 条新条目没写顶部（最新在第 3 条）')
      const ctxOut = await toolsFeature.buildTools(() => nb).find((d) => d.name === 'zk_context')!
        .execute({}, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(ctxOut.orderDebt).toEqual(orderPayload.orderDebt)

      const meta = await call('/dsh-zdiary-kit/api/note', makeReq('/dsh-zdiary-kit/api/note?path=MEMORY.md'))
      expect(meta.statusCode).toBe(400)
      const metaPage = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=MEMORY.md'))
      expect(metaPage.statusCode).toBe(400)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })

  it('zk-kit init --with-agents 写模板，第二次不覆盖', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const dir = path.join(home, 'cli-with-agents')
    const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 30_000 })
    try {
      store.writeConfig({ notebooks: { default: { path: dir, structure: 'flat' } }, active: 'default', notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      expect(run('init').status).toBe(0)
      expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false)

      const first = run('init', '--with-agents')
      expect(first.status).toBe(0)
      expect(first.stdout ?? '').toContain('AGENTS.md：已写入')
      expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true)

      const body = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), body + '\n我加的一行\n')
      const second = run('init', '--with-agents')
      expect(second.stdout ?? '').toContain('AGENTS.md：已存在')
      expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toContain('我加的一行')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('0.8.2：检索 / 标签提示 / 相似标题 / 分布 / 使用信号', () => {
  const fresh = (name: string, structure: 'flat' | 'layered' = 'flat') =>
    store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure })

  it('中文查询 FTS + 子串合并；纯 ASCII 仍是单策略', async () => {
    const cfg = fresh('nb-p27')
    await notebookLib.ensureNotebook(cfg)
    // 只有第一篇的「记忆系统」是独立词元（FTS 命中）；另两篇是更长的连续词元（FTS 漏）
    const exact = await zk.createNote(cfg, { title: '系统甲', content: '记忆系统 #m' })
    const longer1 = await zk.createNote(cfg, { title: '系统乙', content: '记忆系统很好 #m' })
    const longer2 = await zk.createNote(cfg, { title: '系统丙', content: '记忆系统实践 #m' })
    await zk.indexNotebook(cfg)

    const r = await zk.searchNotesDetailed(cfg, { query: '记忆系统', limit: 10 })
    expect(r.notes.map((n) => n.path).sort()).toEqual([exact.path, longer1.path, longer2.path].sort())
    expect(r.matchStrategy).toBe('mixed')

    // FTS 已占满 limit：正则补的那条会被 slice 掉，不能还报 mixed（否则界面谎称「补上了」）
    const full = await zk.searchNotesDetailed(cfg, { query: '记忆系统', limit: 1 })
    expect(full.notes.map((n) => n.path)).toEqual([exact.path])
    expect(full.matchStrategy).toBe('fts')

    const ascii = await zk.searchNotesDetailed(cfg, { query: 'xyzzynotfound', limit: 10 })
    expect(ascii.notes).toEqual([])
    expect(ascii.matchStrategy).toBe('regex')
  })

  test('中文没标签才提示，标签 / 正文 hashtag / 英文都不提示', () => {
    expect(zk.taglessCjkWarning('中文标题', '正文', [])).toContain('tags')
    expect(zk.taglessCjkWarning('中文标题', '正文', ['已有'])).toBeNull()
    expect(zk.taglessCjkWarning('中文标题', '正文 #已有', [])).toBeNull()
    expect(zk.taglessCjkWarning('English title', 'english body', [])).toBeNull()
  })

  it('相似标题单独报；全等归 duplicateTitles；短标题不报', async () => {
    const cfg = fresh('nb-p210', 'layered')
    await notebookLib.ensureNotebook(cfg)
    const a = await zk.createNote(cfg, { title: '记忆系统的瓶颈在写路径', dir: 'notes/concepts', content: '正文 #x' })
    const b = await zk.createNote(cfg, { title: '记忆系统的瓶颈是写路径', dir: 'notes/concepts', content: '正文 #x' })
    await zk.createNote(cfg, { title: 'RAG', dir: 'notes/concepts', content: '正文 #x' })
    await zk.createNote(cfg, { title: 'RAG 2', dir: 'notes/concepts', content: '正文 #x' })
    await zk.indexNotebook(cfg)

    const lint = await lintLib.lintNotebook(cfg)
    expect(lint.duplicateTitles.total).toBe(0)
    expect(lint.similarTitles.total).toBe(1)
    expect(lint.similarTitles.items[0].paths.sort()).toEqual([a.path, b.path].sort())
    expect(lint.similarTitles.items[0].score).toBeGreaterThanOrEqual(0.6)
    expect(lintLib.formatLintExtras(lint).join('\n')).toContain('疑似重复标题')

    // 日记标题就是日期（0.86 的相似度）：不排除的话一年日记能吐出上千组误报
    for (const day of ['2026-10-01', '2026-10-02', '2026-10-03']) await zk.ensureDailyNote(cfg, { date: day })
    // 非日记目录里的纯数字标题（按日期 / 编号命名）同样不算疑似重复
    await zk.createNote(cfg, { title: '2026-10-01', dir: 'notes/concepts', content: '正文 #x' })
    await zk.createNote(cfg, { title: '2026-10-02', dir: 'notes/concepts', content: '正文 #x' })
    await zk.indexNotebook(cfg)

    const withDailies = await lintLib.lintNotebook(cfg)
    expect(withDailies.similarTitles.total).toBe(1)
    expect(withDailies.similarTitles.items[0].paths.sort()).toEqual([a.path, b.path].sort())
  })

  it('stats 给目录 / 标签分布；非日记 150 篇且没有 INDEX.md 才提示', async () => {
    const cfg = fresh('nb-p211', 'flat')
    await notebookLib.ensureNotebook(cfg)
    await zk.createNote(cfg, { title: '甲', content: '正文 #one #two' })
    await zk.createNote(cfg, { title: '乙', content: '正文 #one' })
    await zk.ensureDailyNote(cfg)
    await zk.indexNotebook(cfg)

    const stats = await zk.notebookStats(cfg)
    expect(stats.byDir).toEqual([
      { dir: 'notes', count: 2 },
      { dir: 'journal', count: 1 },
    ])
    expect(stats.byTag[0]).toEqual({ tag: 'one', count: 2 })
    expect(stats.byTag.map((t) => t.tag)).toContain('two')

    const big = fresh('nb-p211-big')
    await notebookLib.ensureNotebook(big)
    const notesDir = path.join(big.notebook, big.notesDir)
    for (let i = 0; i < 150; i++) fs.writeFileSync(path.join(notesDir, `bulk-${i}.md`), `# 批量 ${i}\n\n#t${i % 5}\n`)
    await zk.indexNotebook(big)
    expect((await lintLib.lintNotebook(big)).indexHint).toBe(true)
    fs.writeFileSync(path.join(big.notebook, 'INDEX.md'), '# 索引\n')
    expect((await lintLib.lintNotebook(big)).indexHint).toBe(false)

    // 日记按天自动增长：160 篇日记 + 2 篇真笔记不该冒出「该建总索引」
    const dailyHeavy = fresh('nb-p211-daily')
    await notebookLib.ensureNotebook(dailyHeavy)
    const journalDir = path.join(dailyHeavy.notebook, dailyHeavy.dailyDir)
    fs.mkdirSync(journalDir, { recursive: true })
    const day0 = Date.parse('2026-01-01')
    for (let i = 0; i < 160; i++) {
      const day = new Date(day0 + i * 86_400_000).toISOString().slice(0, 10)
      fs.writeFileSync(path.join(journalDir, `${day}.md`), `# ${day}\n\n内容 #d\n`)
    }
    await zk.createNote(dailyHeavy, { title: '真笔记甲', content: '正文 #x' })
    await zk.createNote(dailyHeavy, { title: '真笔记乙', content: '正文 #x' })
    await zk.indexNotebook(dailyHeavy)
    const dailyHeavyLint = await lintLib.lintNotebook(dailyHeavy)
    expect(dailyHeavyLint.notes).toBe(162)
    expect(dailyHeavyLint.indexHint).toBe(false)
  })

  it('topCited 先按日记提及天数排，入链数只作次序', async () => {
    const cfg = fresh('nb-p212', 'layered')
    await notebookLib.ensureNotebook(cfg)
    const conceptCited = await zk.createNote(cfg, { title: '被概念反复引用', dir: 'notes/concepts', content: '正文 #x' })
    const dailyUsed = await zk.createNote(cfg, { title: '日记里反复用到', dir: 'notes/concepts', content: '正文 #x' })
    for (let i = 0; i < 3; i++) {
      const source = await zk.createNote(cfg, { title: `概念来源 ${i}`, dir: 'notes/sources', content: '正文 #x' })
      await zk.linkNotes(cfg, source.path, conceptCited.path)
    }
    for (const day of ['2026-10-01', '2026-10-05', '2026-10-09', '2026-10-20']) {
      const daily = await zk.ensureDailyNote(cfg, { date: day })
      await zk.linkNotes(cfg, daily.path, dailyUsed.path)
    }
    await zk.indexNotebook(cfg)

    const dream = await dreamLib.dreamNotebook(cfg, { days: 365 })
    const top = dream.topCited.map((x) => x.path)
    expect(top.indexOf(dailyUsed.path)).toBeLessThan(top.indexOf(conceptCited.path))
    const used = dream.topCited.find((x) => x.path === dailyUsed.path)
    expect(used?.cited).toBe(4)
    expect(used?.dailyMentions).toBe(4)
    expect(used?.daysMentioned).toBe(4)
    expect(used?.lastMentioned).toBe('2026-10-20')
    const concept = dream.topCited.find((x) => x.path === conceptCited.path)
    expect(concept?.dailyMentions).toBe(0)
    // 候选上也带同样的字段（视图一致）
    expect(dream.newNotes.find((n) => n.path === dailyUsed.path)?.daysMentioned).toBe(4)
  })
})

describe('角色人格（人格壳与可观测）', () => {
  const fresh = (name: string, structure: 'flat' | 'layered' = 'flat') =>
    store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure })

  test('人格读取：无文件 = 未启用、payload 与 0.9 一致；有文件时人格段在最前', () => {
    const cfg = fresh('nb-m1-persona')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), '# 规则\n')
    fs.writeFileSync(path.join(cfg.notebook, 'MEMORY.md'), '# 记忆\n\n- 一条结论\n')
    const plain = memory.buildMemoryPayload(cfg)
    expect(plain.persona.present).toBe(false)
    expect(plain.persona.words).toBe(0)
    expect(plain.persona.contentWords).toBe(0)
    expect(plain.persona.overWords).toBe(0)
    expect(plain.text).not.toContain('PERSONA.md')
    expect(plain.totalWords).toBe(memory.countWords(plain.text))
    expect(plain.overheadWords).toBe(plain.totalWords - plain.words - plain.persona.contentWords)

    fs.writeFileSync(path.join(cfg.notebook, 'PERSONA.md'), '<!-- zdiary-persona: v2 -->\n\n# 角色\n\n- name: 小z\n- role: 助手\n- updated: 2026-11-02\n')
    const withPersona = memory.buildMemoryPayload(cfg)
    expect(withPersona.persona.present).toBe(true)
    expect(withPersona.persona.files.filter((f) => f.present).length).toBe(1)
    // 预算只看正文（含文件标题），告警行单列；overWords 是所有展示的唯一来源
    expect(withPersona.persona.contentWords).toBeGreaterThan(0)
    expect(withPersona.persona.noticeWords).toBe(withPersona.persona.words - withPersona.persona.contentWords)
    expect(withPersona.persona.overWords).toBe(Math.max(0, withPersona.persona.contentWords - withPersona.persona.budget))
    const personaAt = withPersona.text.indexOf('## PERSONA.md')
    const agentsAt = withPersona.text.indexOf('## AGENTS.md')
    expect(personaAt).toBeGreaterThan(-1)
    expect(personaAt).toBeLessThan(agentsAt)
    // 人格不参与记忆预算：记忆段的 words 与无人格时一致
    expect(withPersona.words).toBe(plain.words)
  })

  test('人格上限：超了只告警不截断', () => {
    const cfg = fresh('nb-m1-budget')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    const longPersona = '<!-- zdiary-persona: v2 -->\n\n# 角色人格\n\n- name: 小z\n\n' +
      Array.from({ length: 40 }, (_, i) => `- 一条非常长的角色设定条目编号${i}\n`).join('')
    fs.writeFileSync(path.join(cfg.notebook, 'PERSONA.md'), longPersona)
    fs.writeFileSync(path.join(cfg.notebook, 'AGENTS.md'), '# 规则\n')
    const c = store.normalizeConfig({ notebook: cfg.notebook, zkPath: zkBin, personaBudgetWords: 50 })
    const p = memory.buildMemoryPayload(c)
    expect(p.persona.present).toBe(true)
    expect(p.persona.overBudget).toBe(true)
    expect(p.persona.overWords).toBe(p.persona.contentWords - p.persona.budget)
    expect(p.persona.overWords).toBeGreaterThan(0)
    expect(p.text).toContain('人格不截断')
    // 注入提示里的「已用 / 超出」必须和 overWords 同源，不能把告警行自己算进去
    expect(p.text).toContain(`已用 ${p.persona.contentWords}，超出 ${p.persona.overWords} 词`)
    // 文件没被截：人格词数还是全文（trim 后）
    expect(p.persona.files[0]?.words).toBe(memory.countWords(longPersona.trim()))
    expect(memory.countWords(p.text)).toBe(p.totalWords)

    // dream 的余量只按记忆侧算：人格段整段（含它的告警）不该占记忆预算
    const u = memory.memoryUsage(c)
    expect(u.personaWords).toBe(p.persona.words)
    expect(u.headroom).toBe(c.memoryBudgetWords - (p.totalWords - p.persona.words))
  })

  test('退役/截断分解：formatFileShares 不再把退役写成「原 X」', () => {
    const cfg = fresh('nb-m1-retired')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    fs.writeFileSync(path.join(cfg.notebook, 'MEMORY.md'), [
      '# 记忆',
      '',
      '- 活条目一',
      '- [superseded 2026-01-01] 旧结论 → [[notes/x.md]]',
    ].join('\n'))
    const p = memory.buildMemoryPayload(cfg)
    expect(p.retiredWords).toBeGreaterThan(0)
    expect(p.truncatedWords).toBe(0)
    const share = memory.formatFileShares(p.files, p.tocWords)
    expect(share).toContain('退役')
    // 「原 X」只反映截断：没截断时不该有
    expect(share).not.toContain('（原')
    expect(p.files.find((f) => f.name === 'MEMORY.md')?.retiredWords).toBeGreaterThan(0)
  })

  test('写入守卫：PERSONA.md 进 META_NAMES，zk_append 拒绝', () => {
    const cfg = fresh('nb-m1-guard')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    expect(metaLib.META_NAMES).toContain('PERSONA.md')
    expect(metaLib.isMetaPath('PERSONA.md')).toBe(true)
    expect(metaLib.isMetaPath('notes/PERSONA.md')).toBe(false)
    fs.writeFileSync(path.join(cfg.notebook, 'PERSONA.md'), '# 人写的角色\n')
    expect(() => zk.appendToNote(cfg, 'PERSONA.md', 'agent 想追加')).toThrow(/meta 文件/)
    expect(fs.readFileSync(path.join(cfg.notebook, 'PERSONA.md'), 'utf8')).toBe('# 人写的角色\n')
  })

  test('lint：persona 桶报 missing / placeholder；旧版标记报 old', () => {
    const cfg = fresh('nb-m1-lint')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    const missing = lintLib.personaStatus(cfg)
    expect(missing.total).toBe(1)
    expect(missing.items.map((i) => i.kind)).toEqual(['missing'])
    // 缺 PERSONA.md = 未启用：lint 不再永久打一条 ⚠️；有旧版 / 占位符才提醒
    expect(lintLib.formatLintExtras({
      incomplete: { total: 0, truncated: false, byField: { type: 0, status: 0, authority: 0 }, items: [] },
      tags: { total: 0, reported: false, caseVariants: { total: 0, items: [] }, singletons: { total: 0, items: [] } },
      template: {
        present: false, version: 0, current: agentsTpl.TEMPLATE_VERSION, stale: false,
        workflow: { present: false, version: 0, current: agentsTpl.WORKFLOW_VERSION, stale: false },
      },
      persona: missing,
      similarTitles: { total: 0, truncated: false, items: [] },
      timeline: { scanned: 0, notes: 0, total: 0, items: [] },
      indexHint: false,
    }).some((line) => line.includes('人格'))).toBe(false)
    fs.writeFileSync(path.join(cfg.notebook, 'PERSONA.md'), personaTpl.PERSONA_TEMPLATE)
    const st = lintLib.personaStatus(cfg)
    expect(st.items.map((i) => `${i.file}:${i.kind}`)).toEqual(['PERSONA.md:placeholder'])
    const empty = lintLib.formatLintExtras({
      incomplete: { total: 0, truncated: false, byField: { type: 0, status: 0, authority: 0 }, items: [] },
      tags: { total: 0, reported: false, caseVariants: { total: 0, items: [] }, singletons: { total: 0, items: [] } },
      template: {
        present: false, version: 0, current: agentsTpl.TEMPLATE_VERSION, stale: false,
        workflow: { present: false, version: 0, current: agentsTpl.WORKFLOW_VERSION, stale: false },
      },
      persona: { total: 0, items: [] },
      similarTitles: { total: 0, truncated: false, items: [] },
      timeline: { scanned: 0, notes: 0, total: 0, items: [] },
      indexHint: false,
    })
    expect(empty).toEqual([])
    expect(lintLib.formatLintExtras({
      incomplete: { total: 0, truncated: false, byField: { type: 0, status: 0, authority: 0 }, items: [] },
      tags: { total: 0, reported: false, caseVariants: { total: 0, items: [] }, singletons: { total: 0, items: [] } },
      template: {
        present: false, version: 0, current: agentsTpl.TEMPLATE_VERSION, stale: false,
        workflow: { present: false, version: 0, current: agentsTpl.WORKFLOW_VERSION, stale: false },
      },
      persona: st,
      similarTitles: { total: 0, truncated: false, items: [] },
      timeline: { scanned: 0, notes: 0, total: 0, items: [] },
      indexHint: false,
    }).some((line) => line.includes('人格'))).toBe(true)
  })

  test('lint：人格版本按方向报告；只改首行数字会被正文哨兵发现', () => {
    const cfg = fresh('nb-m1-persona-direction')
    fs.mkdirSync(cfg.notebook, { recursive: true })
    const write = (name: 'PERSONA.md', body: string) =>
      fs.writeFileSync(path.join(cfg.notebook, name), body)
    const extras = (c: ReturnType<typeof lintLib.personaStatus>): string =>
      lintLib.formatLintExtras({
        incomplete: { total: 0, truncated: false, byField: { type: 0, status: 0, authority: 0 }, items: [] },
        tags: { total: 0, reported: false, caseVariants: { total: 0, items: [] }, singletons: { total: 0, items: [] } },
        template: {
          present: false, version: 0, current: agentsTpl.TEMPLATE_VERSION, stale: false,
          workflow: { present: false, version: 0, current: agentsTpl.WORKFLOW_VERSION, stale: false },
        },
        persona: c,
        similarTitles: { total: 0, truncated: false, items: [] },
        timeline: { scanned: 0, notes: 0, total: 0, items: [] },
        indexHint: false,
      }).join('\n')

    // 标记比插件新：是 newer，不是 old；文案不能让 agent 改文件去配插件
    write('PERSONA.md', `<!-- zdiary-persona: v${personaTpl.PERSONA_TEMPLATE_VERSION + 1} -->\n\n# 未来人格\n`)
    const newer = lintLib.personaStatus(cfg)
    expect(newer.items.map((i) => `${i.file}:${i.kind}`)).toEqual(['PERSONA.md:newer'])
    expect(newer.items[0]?.detail).toContain('比插件新')
    const newerText = extras(newer)
    expect(newerText).toContain('别改文件里的版本号')
    expect(newerText).not.toContain('是旧版')

    // 标记是当前版本、正文还留着 v3 删掉的「口头禅」：mismatch，不是 old
    write('PERSONA.md', `<!-- zdiary-persona: v${personaTpl.PERSONA_TEMPLATE_VERSION} -->\n\n# 角色人格\n\n## 口头禅\n\n- 待填\n`)
    const mismatch = lintLib.personaStatus(cfg)
    expect(mismatch.items.map((i) => `${i.file}:${i.kind}`)).toEqual(['PERSONA.md:mismatch'])
    expect(mismatch.items[0]?.detail).toContain('仍含旧版已移除的内容')
    expect(extras(mismatch)).toContain('疑似只改了版本号')

  })

  test('模板：版本标记后紧跟 frontmatter，现有解析器可直接读', () => {
    // 升版本必须补正文哨兵，否则「只改首行数字」的检查会静默失效
    expect(agentsTpl.TEMPLATE_SENTINELS[agentsTpl.TEMPLATE_VERSION]).toBeDefined()
    expect(personaTpl.PERSONA_TEMPLATE_SENTINELS['PERSONA.md'][personaTpl.PERSONA_TEMPLATE_VERSION]).toBeDefined()
    // 口头禅会让模型逐轮复读；v3 起只留「语气与边界」和负向的「禁用表达」
    expect(personaTpl.PERSONA_TEMPLATE).not.toContain('## 口头禅')
    expect(personaTpl.PERSONA_TEMPLATE).toContain('## 禁用表达')
    const persona = fm.parseFrontmatter(personaTpl.stripPersonaMarker(personaTpl.PERSONA_TEMPLATE)).fields
    expect(persona).toMatchObject({ name: '{{name}}', role: '{{role}}', updated: '{{updated}}' })
  })

  test('config：人格上限默认值与夹紧', () => {
    const d = store.normalizeConfig({})
    expect(d.personaBudgetWords).toBe(240)
    const c = store.normalizeConfig({ personaBudgetWords: 99_999 })
    expect(c.personaBudgetWords).toBe(800)
  })

  it('ensureNotebook withPersona：opt-in 写入一次，第二次不覆盖；flat 默认不写', async () => {
    const cfg = fresh('nb-m1-with-persona')
    const first = await notebookLib.ensureNotebook(cfg)
    expect(first.personaWritten).toBe(false)
    expect(fs.existsSync(path.join(cfg.notebook, 'PERSONA.md'))).toBe(false)

    const withC = await notebookLib.ensureNotebook(cfg, undefined, { withPersona: true })
    expect(withC.personaWritten).toBe(true)
    expect(fs.readFileSync(path.join(cfg.notebook, 'PERSONA.md'), 'utf8')).toContain(`<!-- zdiary-persona: v${personaTpl.PERSONA_TEMPLATE_VERSION} -->`)

    fs.writeFileSync(path.join(cfg.notebook, 'PERSONA.md'), '# 我自己写的\n')
    const again = await notebookLib.ensureNotebook(cfg, undefined, { withPersona: true })
    expect(again.personaWritten).toBe(false)
    expect(fs.readFileSync(path.join(cfg.notebook, 'PERSONA.md'), 'utf8')).toBe('# 我自己写的\n')
  })

  it('writePersonaTemplate：建库前也能先写，随后 ensureNotebook 接管且不覆盖', async () => {
    const cfg = fresh('nb-m1-persona-preinit')
    try {
      expect(fs.existsSync(cfg.notebook)).toBe(false)
      const first = notebookLib.writePersonaTemplate(cfg)
      expect(first).toEqual({ personaWritten: true })
      // 只建目录 + 人格文件，不假装已经初始化
      expect(fs.existsSync(path.join(cfg.notebook, '.zk'))).toBe(false)
      const persona = fs.readFileSync(path.join(cfg.notebook, 'PERSONA.md'), 'utf8')
      expect(persona).toContain(`<!-- zdiary-persona: v${personaTpl.PERSONA_TEMPLATE_VERSION} -->`)

      const second = notebookLib.writePersonaTemplate(cfg)
      expect(second).toEqual({ personaWritten: false })

      // 关键链路：先定人格、再建库。zk init 要能在已有目录（且里面有人格文件）上幂等接管，
      // 人格文件一个字都不能被覆盖。
      const ensured = await notebookLib.ensureNotebook(cfg)
      expect(ensured.initialized).toBe(true)
      expect(ensured.personaWritten).toBe(false)
      expect(zk.hasNotebook(cfg)).toBe(true)
      expect(fs.readFileSync(path.join(cfg.notebook, 'PERSONA.md'), 'utf8')).toBe(persona)
    } finally {
      fs.rmSync(cfg.notebook, { recursive: true, force: true })
    }
  })

  it('记忆页：退役行有徽标与删除线；PERSONA 不能按路径打开；载荷预览同源', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-m1')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (pathname: string, req: Record<string, unknown>): Promise<FakeRes> => {
      const handler = routes.get(pathname)
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(req as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'flat' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      await notebookLib.ensureNotebook(store.config())
      fs.writeFileSync(path.join(nb, 'MEMORY.md'), [
        '# 记忆',
        '',
        '- 活条目',
        '- [superseded 2026-01-01] 旧结论 → [[notes/x.md]]',
      ].join('\n'))
      fs.writeFileSync(path.join(nb, 'PERSONA.md'), personaTpl.PERSONA_TEMPLATE.replace('{{name}}', '小z'))

      const page = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=memory'))
      expect(page.statusCode).toBe(200)
      // 退役行：删除线 + 徽标，且不再和活条目一样渲染
      expect(page.body).toContain('class="retired"')
      // 徽标要同时带 retired class，`.badge.retired` 才真的生效（否则只剩删除线在撑视觉）
      expect(page.body).toContain('class="badge retired">retired</span>')
      expect(page.body).toContain('<s>')
      // 载荷预览与 payload 同源（转义后的 <system-reminder>）
      expect(page.body).toContain('载荷预览')
      expect(page.body).toContain('&lt;system-reminder&gt;')
      // 版本标记 / frontmatter 不显示成正文，改成一行字段
      expect(page.body).toContain('name: 小z')

      const persona = await call('/dsh-zdiary-kit/view', makeReq('/dsh-zdiary-kit/view?p=note&path=PERSONA.md'))
      expect(persona.statusCode).toBe(400)
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })
})

describe('v3.1: 时间轴 / archive / dream 日期', () => {
  const fresh = (name: string, structure: 'flat' | 'layered' = 'layered') =>
    store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure, notesDir: 'notes', dailyDir: 'journal' })

  test('时间轴：layered 参考样本 12 处；flat / 围栏 / frontmatter / 同分钟各按口径', () => {
    const body = [
      '## Events',
      '',
      '### 11:46',
      '### 12:49',
      '### 12:45（写点什么）',
      '正文',
      '### 12:50',
      '### 12:50（写点什么）',
      '正文',
      '### 13:00',
      '### 12:57（写点什么）',
      '正文',
      '### 13:04',
      '### 13:04（写点什么）',
      '正文',
      '### 13:13',
      '正文',
      '### 13:44',
      '正文',
      '',
      '## 11:5x（bad）',
      '## 12:30（x）',
      '## 12:36（y）',
      '## Observations',
      '## Loose ends（z）',
      '## 12:47（x）',
      '## 13:39（y）',
    ].join('\n')
    const issues = timelineLib.timelineIssues(body, 'auto')
    expect(timelineLib.timelineCounts(issues)).toEqual({ empty: 5, order: 2, format: 1, placement: 4 })
    expect(timelineLib.timelineSummary(issues)).toBe('时间轴：12 处（空块 5 · 倒序 2 · 格式 1 · 位置 4）')

    // flat：## HH:MM 合法；### 报位置；顺序跨全文
    expect(timelineLib.timelineIssues('## 09:05\n正文\n## 10:00\n正文', 'flat')).toEqual([])
    expect(timelineLib.timelineIssues('### 09:05\n正文', 'flat').map((i) => i.kind)).toEqual(['placement'])
    expect(timelineLib.timelineIssues('## 10:00\n甲\n## Notes\n### 子标题\n乙\n## 09:00\n丙', 'flat').map((i) => i.kind)).toEqual(['order'])

    // 围栏 / frontmatter 里的时间不参与；同分钟相邻且都有正文不报
    expect(timelineLib.timelineIssues('## Events\n```md\n## 12:00\n### 13:00\n```\n### 09:00\n正文', 'auto')).toEqual([])
    expect(timelineLib.timelineIssues('---\ntime: 12:00\n---\n## Events\n### 09:00\n正文', 'auto')).toEqual([])
    expect(timelineLib.timelineIssues('## Events\n### 09:05\n甲\n### 09:05\n乙', 'layered')).toEqual([])

    // 格式错不参与排序；24:00 / 12:60 / 9:5 / 无括号说明都算格式错
    expect(timelineLib.timelineIssues('## 24:00\n甲\n## 12:60\n乙\n## 9:5\n丙\n## 12:45 标题\n丁', 'flat'))
      .toHaveLength(4)
    // 空 ## Events 不算错
    expect(timelineLib.timelineIssues('## Events\n\n## Observations\n正文', 'auto')).toEqual([])
    // ATX 收尾井号是装饰；`## Events` 大小写不敏感（与 appendDaily 找小节同口径）
    expect(timelineLib.timelineIssues('## Events\n### 12:00 ##\n正文', 'auto')).toEqual([])
    expect(timelineLib.timelineIssues('## EVENTS\n### 12:00\n正文', 'auto')).toEqual([])
  })

  test('timelineStatus：按文件名日期只扫最近 90 天，递归子目录，坏文件与超大文件计入 skipped', () => {
    const cfg = fresh('nb-v31-window', 'flat')
    const dir = path.join(cfg.notebook, 'journal')
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, '2026-11-01.md'), '## 09:00\n')
    fs.writeFileSync(path.join(dir, '2026-10-31.md'), '## 09:00\n正文')
    fs.writeFileSync(path.join(dir, 'sub', '2026-11-02.md'), '## 10:00\n')
    fs.writeFileSync(path.join(dir, '2026-01-01.md'), '## 09:00\n')
    // 超过 2 MiB 的日记不读盘：不静默跳过，计入 skipped
    fs.writeFileSync(path.join(dir, '2026-11-03.md'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x78))
    const bucket = lintLib.timelineStatus(cfg, new Date('2026-11-04T12:00:00'))
    expect(bucket.scanned).toBe(3)
    expect(bucket.skipped).toBe(1)
    expect(bucket.notes).toBe(2)
    expect(bucket.total).toBe(2)
    // counts 与 total 同源：分类相加恒等于 total
    expect(bucket.counts).toEqual({ empty: 2, order: 0, format: 0, placement: 0 })
    expect(bucket.items.map((i) => i.path)).toEqual(['journal/2026-11-01.md', 'journal/sub/2026-11-02.md'])
    expect(lintLib.formatTimeline(bucket)).toContain('时间轴：2 处（2 篇；扫描 3 篇；跳过 1 篇）')
    expect(lintLib.formatTimeline({ scanned: 1, skipped: 0, notes: 0, total: 0, counts: { empty: 0, order: 0, format: 0, placement: 0 }, items: [] })).toBe('')
  })

  it('lint：timeline 桶进 LintResult，只报窗口内日记', async () => {
    const cfg = fresh('nb-v31-lint')
    await notebookLib.ensureNotebook(cfg)
    const daily = await zk.ensureDailyNote(cfg)
    fs.writeFileSync(daily.absPath, [
      '# ' + path.basename(daily.path, '.md'),
      '',
      '## Events',
      '',
      '### 09:00',
      '### 09:10',
      '正文',
      '',
      '## Observations',
      '正文',
    ].join('\n'))
    fs.writeFileSync(path.join(cfg.notebook, 'journal', '2026-01-02.md'), '## 09:00\n')
    await zk.indexNotebook(cfg)
    const lint = await lintLib.lintNotebook(cfg)
    expect(lint.timeline.scanned).toBe(1)
    expect(lint.timeline.notes).toBe(1)
    expect(lint.timeline.total).toBe(1)
    expect(lint.timeline.items[0]?.issues[0]?.kind).toBe('empty')
    expect(lintLib.formatLintExtras(lint).join('\n')).toContain('✗ 时间轴：1 处')
  })

  it('archive：新建拒绝，supersede 仍能归档', async () => {
    const cfg = fresh('nb-v31-archive', 'flat')
    await notebookLib.ensureNotebook(cfg)
    await expect(zk.createNote(cfg, { title: '归档违规', dir: 'archive' })).rejects.toThrow(/archive/)
    await expect(zk.createNote(cfg, { title: '归档违规子目录', dir: 'archive/sub' })).rejects.toThrow(/archive/)
    expect(() => notebookLib.newNoteDir(cfg, { dir: 'archive' })).toThrow(/archive/)

    const old = await zk.createNote(cfg, { title: '将被废弃', content: '旧结论' })
    const next = await zk.createNote(cfg, { title: '新结论', content: '新结论' })
    const done = await zk.supersedeNote(cfg, { path: old.path, by: next.path, dryRun: false })
    expect(done.performed).toBe(true)
    expect(done.archivePath.startsWith('archive/')).toBe(true)
    expect(fs.existsSync(path.join(cfg.notebook, done.archivePath))).toBe(true)
  })

  it('dream：补写旧日记按文件名日期进窗口 / Loose ends 日期', async () => {
    const cfg = fresh('nb-v31-dream', 'flat')
    await notebookLib.ensureNotebook(cfg)
    const recent = await zk.ensureDailyNote(cfg, { date: '2026-10-30' })
    fs.writeFileSync(recent.absPath, '# 2026-10-30\n\n## Loose ends\n\n- 补写的待办\n')
    const old = await zk.ensureDailyNote(cfg, { date: '2026-09-01' })
    fs.writeFileSync(old.absPath, '# 2026-09-01\n\n## Loose ends\n\n- 更旧的待办\n')

    const dream = await dreamLib.dreamNotebook(cfg, { days: 7, now: new Date('2026-11-04T12:00:00') })
    expect(dream.counts.window).toBe(1)
    expect(dream.dailyLooseEnds.map((i) => i.date)).toEqual(['2026-10-30'])
    expect(dream.dailyLooseEnds[0]?.items).toEqual(['补写的待办'])
  })

  test('noteDate：日记看文件名 / 其他看 metadata.date / 非法回 created', () => {
    const cfg = fresh('nb-v31-notedate', 'flat')
    const rec = (rel: string, created: string, metadata: Record<string, unknown> = {}) => ({
      title: '', path: rel, absPath: '', link: '', tags: [], created, modified: '',
      lead: '', snippet: '', words: 0, metadata, status: '', type: '', authority: '',
    })
    const created = '2026-11-04T10:00:00.000Z'
    expect(dreamLib.noteDate(cfg, rec('journal/2026-10-01.md', created))).toBe('2026-10-01')
    expect(dreamLib.noteDate(cfg, rec('notes/a.md', created, { date: '2026-09-15' }))).toBe('2026-09-15')
    expect(dreamLib.noteDate(cfg, rec('notes/a.md', created, { date: '2026-02-30' })))
      .toBe(zk.localDate(created))
    expect(dreamLib.noteDate(cfg, rec('notes/a.md', created))).toBe(zk.localDate(created))
  })

  it('只读视图：日记页顶部有时间轴提示，正文与普通笔记不受影响', async () => {
    const paths = await import('../src/config/paths.ts')
    const before = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const nb = path.join(home, 'readonly-v31')
    const routes = new Map<string, (req: never, res: never) => unknown>()
    readonlyFeature.registerReadOnly({ route: (p, h) => routes.set(p, h) })
    const call = async (query: string): Promise<FakeRes> => {
      const handler = routes.get('/dsh-zdiary-kit/view')
      expect(handler).toBeTruthy()
      const res = makeRes()
      await handler!(makeReq('/dsh-zdiary-kit/view' + query) as never, res as never)
      return res
    }

    try {
      store.writeConfig({ notebooks: { default: { path: nb, structure: 'layered' } }, zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: [] })
      await notebookLib.ensureNotebook(store.config())
      fs.mkdirSync(path.join(nb, 'journal'), { recursive: true })
      fs.writeFileSync(path.join(nb, 'journal', '2026-11-04.md'), [
        '# 2026-11-04',
        '',
        '## Events',
        '',
        '### 09:00',
        '### 09:10',
        '正文',
        // 标题里的 HTML 必须被转义：明细列表与正文都不得把 </details> / <script> 放进来
        '### 09:20</details><script>alert(1)</script>',
        '正文',
        '',
        '## Observations',
        '正文',
      ].join('\n'))
      fs.writeFileSync(path.join(nb, 'notes', 'plain.md'), '# 普通笔记\n\n正文\n')
      await zk.indexNotebook(store.config())

      const daily = await call('?p=note&path=' + encodeURIComponent('journal/2026-11-04.md'))
      expect(daily.statusCode).toBe(200)
      expect(daily.body).toContain('class="notice"')
      expect(daily.body).toContain('时间轴：2 处（空块 1 · 格式 1）')
      expect(daily.body).toContain('<details><summary>明细</summary>')
      expect(daily.body).toContain('<h3>09:00</h3>')
      // 转义：标题里的 </details> / <script> 不能变成真标签
      expect(daily.body).toContain('&lt;/details&gt;&lt;script&gt;')
      expect(daily.body).not.toContain('<script>')

      const plain = await call('?p=note&path=' + encodeURIComponent('notes/plain.md'))
      expect(plain.statusCode).toBe(200)
      expect(plain.body).not.toContain('时间轴：')
      expect(plain.body).not.toContain('<details>')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, before)
      fs.rmSync(nb, { recursive: true, force: true })
    }
  })
})
describe('v3.3：写路径相似提醒', () => {
  const fresh = (name: string) =>
    store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure: 'layered' })

  it('同目录相似标题只提示不阻断；精确同名仍报错；不同目录不比；分数与 lint 一致', async () => {
    const cfg = fresh('nb-m2-similar')
    await notebookLib.ensureNotebook(cfg)
    try {
      const base = await zk.createNote(cfg, { title: '记忆系统的召回质量', dir: 'notes/concepts', content: '正文 #x' })
      const near = await zk.createNote(cfg, { title: '记忆系统的召回质量评估', dir: 'notes/concepts', content: '正文 #x' })

      // 笔记照常建成，只是多一条提示
      expect(fs.existsSync(near.absPath)).toBe(true)
      expect(near.similar.map((s) => s.path)).toContain(base.path)
      expect(near.similar[0].score).toBeGreaterThanOrEqual(0.6)

      // 不同目录不比较（不同目录同名本来就允许）
      const other = await zk.createNote(cfg, { title: '记忆系统的召回质量评估', dir: 'notes/sources', content: '正文 #x' })
      expect(other.similar).toHaveLength(0)

      // 精确同名仍然是写入前的硬错误，不因为有了 similar 就放行
      await expect(zk.createNote(cfg, { title: '记忆系统的召回质量', dir: 'notes/concepts', content: '又一遍' }))
        .rejects.toThrow(/同名笔记已存在/)

      // 同一份实现：写路径的分数与周审 lint 的分组分数逐条一致
      await zk.indexNotebook(cfg)
      const lint = await lintLib.lintNotebook(cfg)
      const group = lint.similarTitles.items.find((g) => g.paths.includes(base.path) && g.paths.includes(near.path))
      expect(group?.score).toBe(near.similar[0].score)
    } finally {
      fs.rmSync(cfg.notebook, { recursive: true, force: true })
    }
  })

  it('候选集与 similarTitles 同口径：没有 frontmatter 标题的旧笔记用文件名参与比较', () => {
    const notes = [
      { title: '', path: 'notes/concepts/记忆系统的召回质量.md' },
      { title: '', path: 'notes/concepts/无关的笔记.md' },
      { title: '记忆系统的召回质量评估', path: 'notes/concepts/别的文件.md' },
    ]
    const hits = similarLib.similarCandidates(notes, '记忆系统的召回质量评估', 'notes/concepts')
    // 文件名当标题：与被比较的标题只差前缀，应该命中；完全相同的那条不重复报
    expect(hits.map((h) => h.path)).toEqual(['notes/concepts/记忆系统的召回质量.md'])
    expect(hits[0].title).toBe('记忆系统的召回质量')
    expect(hits[0].score).toBeGreaterThanOrEqual(0.6)
    // 目录不同不比
    expect(similarLib.similarCandidates(notes, '记忆系统的召回质量评估', 'notes/sources')).toHaveLength(0)
  })
})


describe('索引状态与冷启动', () => {
  const journalOf = (nb: string): string => path.join(nb, '.zk', 'notebook.db-journal')

  const fresh = async (name: string, notes: number) => {
    const cfg = store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure: 'flat' })
    await notebookLib.ensureNotebook(cfg)
    for (let i = 0; i < notes; i += 1) {
      fs.writeFileSync(path.join(cfg.notebook, cfg.notesDir, 'note-' + i + '.md'), '# note ' + i + '\n\nbody ' + i + '\n')
    }
    return cfg
  }

  /** 假 zk：只回 --version、记 argv、按需慢建库；其它命令一律成功且什么都不做 */
  const stubZk = (dir: string, opts: { sleepSec?: number; fail?: string } = {}) => {
    const nb = path.join(dir, 'nb')
    fs.mkdirSync(path.join(nb, '.zk'), { recursive: true })
    fs.writeFileSync(path.join(nb, '.zk', 'config.toml'), '')
    fs.mkdirSync(path.join(nb, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(nb, 'notes', 'seed.md'), '# seed\n')
    const log = path.join(dir, 'stub.log')
    const bin = path.join(dir, 'zk-stub.sh')
    const lines = [
      '#!/bin/sh',
      'nb=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$a" = "--version" ]; then echo "zk 0.15.7"; exit 0; fi',
      '  if [ "$prev" = "--notebook-dir" ]; then nb="$a"; fi',
      '  prev="$a"',
      'done',
      'echo "$*" >> ' + JSON.stringify(log),
      'case "$*" in',
      '  *" index "*)',
      opts.sleepSec ? '    sleep ' + opts.sleepSec : '    :',
      ...(opts.fail
        ? ['    echo ' + JSON.stringify(opts.fail) + ' >&2', '    exit 1']
        : ['    if [ -n "$nb" ]; then : > "$nb/.zk/notebook.db"; fi', '    exit 0']),
      '    ;;',
      'esac',
      'exit 0',
      '',
    ]
    fs.writeFileSync(bin, lines.join('\n'))
    fs.chmodSync(bin, 0o755)
    const cfg = store.normalizeConfig({ notebook: nb, zkPath: bin, structure: 'flat' })
    return { cfg, log, nb }
  }

  const calls = (log: string): string[] => {
    try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
  }

  const withPolicy = async (patch: { waitMs?: number; autoBuildMaxNotes?: number }, fn: () => Promise<void>): Promise<void> => {
    const before = { waitMs: zk.indexPolicy.waitMs, autoBuildMaxNotes: zk.indexPolicy.autoBuildMaxNotes }
    Object.assign(zk.indexPolicy, patch)
    try { await fn() } finally { Object.assign(zk.indexPolicy, before) }
  }

  it('indexStateOf：没有 db 是 missing，事务日志还在是 interrupted', async () => {
    const cfg = await fresh('nb-m50-state', 2)
    const db = path.join(cfg.notebook, '.zk', 'notebook.db')
    try {
      // init 会把空库建出来（顺带索引已有笔记），所以 ready 是正常的
      expect(zk.indexStateOf(cfg)).toBe('ready')
      fs.rmSync(db)
      expect(zk.indexStateOf(cfg)).toBe('missing')
      await zk.indexNotebook(cfg)
      expect(zk.indexStateOf(cfg)).toBe('ready')
      fs.writeFileSync(journalOf(cfg.notebook), '')
      expect(zk.indexStateOf(cfg)).toBe('interrupted')
    } finally {
      fs.rmSync(cfg.notebook, { recursive: true, force: true })
    }
  })

  it('小库：半库时下一次读自己补完，不多起一个 index 进程', async () => {
    const cfg = await fresh('nb-m50-small', 3)
    try {
      await zk.indexNotebook(cfg)
      fs.writeFileSync(journalOf(cfg.notebook), 'x')
      await zk.resolveZk(cfg) // 预热 zk 定位，别把 --version 算进子进程数
      execLib.execStats.calls = 0
      execLib.execStats.bytes = 0

      const notes = await zk.allNotes(cfg)
      expect(notes).toHaveLength(3)
      expect(fs.existsSync(journalOf(cfg.notebook))).toBe(false)
      expect(execLib.execStats.calls).toBe(1)
    } finally {
      fs.rmSync(cfg.notebook, { recursive: true, force: true })
    }
  })

  it('大库：等不到就报「索引在建」，不再起一条会被杀的读命令', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m50-big-'))
    try {
      const { cfg, log } = stubZk(dir, { sleepSec: 0.6 })
      await withPolicy({ autoBuildMaxNotes: 0, waitMs: 100 }, async () => {
        const err = await zk.allNotes(cfg).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(zk.ZkError)
        expect((err as { code?: string }).code).toBe('index-building')
        expect(String((err as Error).message)).toContain('索引还没建好')
      })
      const log1 = calls(log)
      expect(log1).toHaveLength(1) // 只有那次 index；没有任何 list 被起起来
      expect(log1[0]).toContain('index')

      // 后台建完之后，下一次调用能正常返回（后台任务没有被取消）
      await new Promise((r) => setTimeout(r, 900))
      expect(zk.indexStateOf(cfg)).toBe('ready')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('建索引失败：报出原因，冷却期内不重启进程', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m50-fail-'))
    try {
      const { cfg, log } = stubZk(dir, { fail: 'boom: index failed' })
      await withPolicy({ autoBuildMaxNotes: 0, waitMs: 500 }, async () => {
        const first = await zk.allNotes(cfg).catch((e: unknown) => e)
        expect((first as { code?: string }).code).toBe('index-failed')
        expect(String((first as Error).message)).toContain('boom: index failed')

        const second = await zk.allNotes(cfg).catch((e: unknown) => e)
        expect((second as { code?: string }).code).toBe('index-failed')
      })
      expect(calls(log)).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('显式重建与后台建库 single-flight：不并发第二个 zk index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-m50-sf-'))
    try {
      const { cfg, log } = stubZk(dir, { sleepSec: 0.5 })
      await withPolicy({ autoBuildMaxNotes: 0, waitMs: 50 }, async () => {
        await zk.allNotes(cfg).catch(() => null) // 触发后台建库，等不到
        await zk.indexNotebook(cfg) // 应该等同一个进程，而不是再起一个
      })
      expect(calls(log).filter((line) => line.includes('index'))).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('按篇反查（不建全图）', () => {
  it('backlinksOf / outlinksOf：目标不存在时回空而不是全库；limit 触顶报 truncated', async () => {
    const dir = path.join(home, 'nb-links')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const a = await zk.createNote(c, { title: '甲', dir: 'notes/concepts', content: '甲正文' })
    const b = await zk.createNote(c, { title: '乙', dir: 'notes/concepts', content: '乙正文' })
    const d = await zk.createNote(c, { title: '丙', dir: 'notes/concepts', content: '丙正文' })
    await zk.linkNotes(c, a.path, b.path)
    await zk.linkNotes(c, d.path, b.path)
    await zk.linkNotes(c, b.path, a.path)
    await zk.indexNotebook(c)

    const back = await zk.backlinksOf(c, b.path)
    expect(back.notes.map((n) => n.path).sort()).toEqual([a.path, d.path].sort())
    expect(back.truncated).toBe(false)

    const out = await zk.outlinksOf(c, a.path)
    expect(out.notes.map((n) => n.path)).toEqual([b.path])

    // zk 0.15.7：不存在的目标会把过滤条件当没写，返回全库 —— 必须由我们挡住
    const missing = await zk.backlinksOf(c, 'notes/concepts/没有这篇.md')
    expect(missing.notes).toEqual([])
    expect(missing.truncated).toBe(false)

    const limited = await zk.backlinksOf(c, b.path, { limit: 1 })
    expect(limited.notes).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })

  it('lint 大库路径（graphBudget=0）：from / where / total 与小库全图逐条一致', async () => {
    const dir = path.join(home, 'nb-oneway-q')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const note = (title: string, dirName: string, body: string) =>
      zk.createNote(c, { title, dir: dirName, content: body })
    const stem = (p: string): string => path.basename(p, '.md')

    const bodyTarget = await note('正文目标', 'notes/concepts', '被正文引用。')
    const linksTarget = await note('链接目标', 'notes/concepts', '被 Links 引用。')
    const afterTarget = await note('小节后的目标', 'notes/concepts', '被小节后的正文引用。')
    const mutual = await note('互通目标', 'notes/concepts', '互链。')
    const mutualSource = await note('互通来源', 'notes/sources', '互链。')
    const bodySource = await note('正文来源', 'notes/sources',
      `第一段中文，先垫一点字节。\n\n见 [[${stem(bodyTarget.path)}]]。`)
    const linksSource = await note('链接来源', 'notes/sources',
      `## 链接\n\n- [[${stem(linksTarget.path)}]]\n\n## 其他\n\n再看 [[${stem(afterTarget.path)}]]。`)
    await zk.linkNotes(c, mutualSource.path, mutual.path)
    await zk.linkNotes(c, mutual.path, mutualSource.path)
    await zk.indexNotebook(c)

    const graph = await lintLib.lintNotebook(c, { includeProvenance: true })
    const queried = await lintLib.lintNotebook(c, { graphBudget: 0, includeProvenance: true })
    const byConfig = await lintLib.lintNotebook({ ...c, graphBudgetNotes: 0 }, { includeProvenance: true })
    const shape = (r: typeof graph) => r.oneWayLinks.items.map((i) => ({ path: i.path, from: i.from, where: i.where }))
    expect(shape(queried)).toEqual(shape(graph))
    // 配置里的上限也生效（opts.graphBudget 只是测试覆盖）
    expect(shape(byConfig)).toEqual(shape(graph))
    expect(queried.oneWayLinks.total).toBe(graph.oneWayLinks.total)
    expect(queried.oneWayLinks.edges).toBe(graph.oneWayLinks.edges)
    expect(queried.oneWayLinks.bodyOnly).toBe(graph.oneWayLinks.bodyOnly)
    expect(queried.oneWayLinks.edgesTruncated).toBe(false)
    // 互链不算单向：目标与来源都不该出现
    expect(queried.oneWayLinks.items.map((i) => i.path)).not.toContain(mutual.path)
    expect(queried.oneWayLinks.total).toBe(3)
  })

  it('dream 大库路径（graphBudget=0）：显式报 graphSkipped，材料照常给', async () => {
    const dir = path.join(home, 'nb-dream-big')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const a = await zk.createNote(c, { title: '被引笔记', dir: 'notes/concepts', content: '#cited' })
    const b = await zk.createNote(c, { title: '引用笔记', dir: 'notes/sources', content: '#src' })
    await zk.linkNotes(c, b.path, a.path)
    await zk.indexNotebook(c)

    const full = await dreamLib.dreamNotebook(c, { graphBudget: 100 })
    expect(full.graphSkipped).toBe(false)
    expect(full.graphBudget).toBe(100)

    const skipped = await dreamLib.dreamNotebook(c, { graphBudget: 0 })
    expect(skipped.graphSkipped).toBe(true)
    expect(skipped.graphBudget).toBe(0)

    // 配置里的上限也生效；显式 opts 仍可覆盖（测试用）
    const byConfig = await dreamLib.dreamNotebook({ ...c, graphBudgetNotes: 0 })
    expect(byConfig.graphSkipped).toBe(true)
    expect(byConfig.graphBudget).toBe(0)
    const overridden = await dreamLib.dreamNotebook({ ...c, graphBudgetNotes: 0 }, { graphBudget: 100 })
    expect(overridden.graphSkipped).toBe(false)
    expect(overridden.graphBudget).toBe(100)
    // 入链统计没了：cited 归零、topCited 为空；窗口与候选不受影响
    expect(skipped.topCited).toEqual([])
    expect(skipped.newNotes.every((n) => n.cited === 0)).toBe(true)
    expect(skipped.counts.window).toBe(full.counts.window)
  })
})

describe('静默天花板三态化', () => {
  it('status 过滤 > 200 命中：取足再过滤，不漏结果', async () => {
    const dir = path.join(home, 'nb-ceiling-filter')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'flat' })
    await notebookLib.ensureNotebook(c)
    const notesDir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(notesDir, { recursive: true })
    const write = (name: string, status: string, title: string): void => {
      fs.writeFileSync(path.join(notesDir, name + '.md'),
        `---\ntitle: "${title}"\nstatus: ${status}\ntype: concept\n---\n\n# ${title}\n\nbody\n`, 'utf8')
    }
    // 250 篇 superseded 全排在前面（title-asc），旧的 fetchLimit=200 会一条 active 都找不到
    for (let i = 0; i < 250; i += 1) write('a-old-' + i, 'superseded', 'a-old-' + i)
    for (let i = 0; i < 50; i += 1) write('z-new-' + i, 'active', 'z-new-' + i)
    await zk.indexNotebook(c)

    const active = await zk.searchNotesDetailed(c, { status: ['active'], type: ['concept'], limit: 50, sort: 'title-asc' })
    expect(active.notes).toHaveLength(50)
    expect(active.notes.every((n) => n.status === 'active')).toBe(true)
    expect(active.scanned).toBe(300)
    expect(active.completeness).toBe('complete')
    expect(active.hasMore).toBe(false)

    // 正常 limit 截断也要说清楚：300 篇命中只要 200 篇
    const limited = await zk.searchNotesDetailed(c, { limit: 200, sort: 'title-asc' })
    expect(limited.notes).toHaveLength(200)
    expect(limited.completeness).toBe('partial')
    expect(limited.hasMore).toBe(true)
    expect(limited.scanned).toBe(201) // limit + 1：只检查到「还有第 201 条」为止
  })

  it('scanNotes：limit + 1 区分「正好 N 篇」与「还有更多」', async () => {
    const dir = path.join(home, 'nb-ceiling-scan')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'flat' })
    await notebookLib.ensureNotebook(c)
    const notesDir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(notesDir, { recursive: true })
    for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(notesDir, 'note-' + i + '.md'), '# note ' + i + '\n')
    await zk.indexNotebook(c)

    const cut = await zk.scanNotes(c, { limit: 3 })
    expect(cut.notes).toHaveLength(3)
    expect(cut.scanned).toBe(3)
    expect(cut.completeness).toBe('partial')

    const full = await zk.scanNotes(c, { limit: 5 })
    expect(full.notes).toHaveLength(5)
    expect(full.completeness).toBe('complete')
  })

  test('similarTitles：超过 300 篇的组报 droppedGroups，不再只给一个布尔', () => {
    const notes: zk.NoteRecord[] = Array.from({ length: 301 }, (_, i) => ({
      title: `相似标题第${i}号`,
      path: `notes/similar-${i}.md`,
      absPath: `/tmp/notes/similar-${i}.md`,
      link: `[[notes/similar-${i}]]`,
      tags: [],
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-01T00:00:00Z',
      lead: '',
      snippet: '',
      words: 1,
      metadata: {},
      status: 'active',
      type: 'concept',
      authority: 'expert',
    }))
    const bucket = lintLib.similarTitles(notes, false)
    expect(bucket.droppedGroups).toBe(1)
    expect(bucket.truncated).toBe(true)
    expect(bucket.completeness).toBe('partial')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// R6 写后可读
// ─────────────────────────────────────────────────────────────────────────────
describe('R6: 写后可读', () => {
  const fresh = async (name: string) => {
    const c = store.normalizeConfig({ notebook: path.join(home, name), zkPath: zkBin, structure: 'flat' })
    await notebookLib.ensureNotebook(c)
    return c
  }

  /**
   * 假 zk：预置一份「完整」的 db（indexStateOf=ready），只记 argv、按需慢建库 / 建库失败。
   * 与冷建用的 stub 不同：那里故意不给 db 来测冷建；R6 的 flush 只在完整 db 上跑。
   */
  const stubZk = (dir: string, opts: { sleepSec?: number; fail?: string } = {}) => {
    const nb = path.join(dir, 'nb')
    fs.mkdirSync(path.join(nb, '.zk'), { recursive: true })
    fs.writeFileSync(path.join(nb, '.zk', 'config.toml'), '')
    fs.writeFileSync(path.join(nb, '.zk', 'notebook.db'), '')
    fs.mkdirSync(path.join(nb, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(nb, 'notes', 'seed.md'), '# seed\n')
    const log = path.join(dir, 'stub.log')
    const bin = path.join(dir, 'zk-stub.sh')
    const lines = [
      '#!/bin/sh',
      'nb=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$a" = "--version" ]; then echo "zk 0.15.7"; exit 0; fi',
      '  if [ "$prev" = "--notebook-dir" ]; then nb="$a"; fi',
      '  prev="$a"',
      'done',
      'echo "$*" >> ' + JSON.stringify(log),
      'case "$*" in',
      '  *" index "*)',
      opts.sleepSec ? '    sleep ' + opts.sleepSec : '    :',
      ...(opts.fail
        ? ['    echo ' + JSON.stringify(opts.fail) + ' >&2', '    exit 1']
        : ['    if [ -n "$nb" ]; then : > "$nb/.zk/notebook.db"; fi', '    exit 0']),
      '    ;;',
      'esac',
      'exit 0',
      '',
    ]
    fs.writeFileSync(bin, lines.join('\n'))
    fs.chmodSync(bin, 0o755)
    const c = store.normalizeConfig({ notebook: nb, zkPath: bin, structure: 'flat' })
    return { c, log, nb }
  }

  const calls = (log: string): string[] => {
    try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
  }
  const indexCalls = (log: string): number => calls(log).filter((line) => line.includes(' index ')).length

  const withPolicy = async (
    patch: { waitMs?: number; lockWaitMs?: number; autoBuildMaxNotes?: number },
    fn: () => Promise<void>,
  ): Promise<void> => {
    const before = {
      waitMs: zk.indexPolicy.waitMs,
      lockWaitMs: zk.indexPolicy.lockWaitMs,
      autoBuildMaxNotes: zk.indexPolicy.autoBuildMaxNotes,
    }
    Object.assign(zk.indexPolicy, patch)
    try { await fn() } finally { Object.assign(zk.indexPolicy, before) }
  }

  it('append → search：刚追加的正文立刻能搜到', async () => {
    const c = await fresh('nb-r6-append')
    try {
      const note = await zk.createNote(c, { title: 'R6 追加源', content: '初始正文' })
      // 先读一次把 createNote 之前的脏状态清干净，确保下面这条断言只针对 append
      await zk.searchNotes(c, { query: '不存在的词', limit: 5 })
      zk.appendToNote(c, note.path, '写后可读独有词甲乙丙')
      const hits = await zk.searchNotes(c, { query: '写后可读独有词甲乙丙', limit: 10 })
      expect(hits.map((n) => n.path)).toContain(note.path)
      expect(zk.indexDirtyState(c).generation).toBe(zk.indexDirtyState(c).indexedGeneration)
    } finally {
      fs.rmSync(c.notebook, { recursive: true, force: true })
    }
  })

  it('link → lint：新入链不再把目标报成孤儿', async () => {
    const c = await fresh('nb-r6-link')
    try {
      const a = await zk.createNote(c, { title: 'R6 链接来源', content: '来源正文' })
      const b = await zk.createNote(c, { title: 'R6 链接目标', content: '目标正文' })
      const before = await lintLib.lintNotebook(c)
      expect(before.orphans.items.some((i) => i.path === b.path)).toBe(true)
      await zk.linkNotes(c, a.path, b.path)
      const after = await lintLib.lintNotebook(c)
      expect(after.orphans.items.some((i) => i.path === b.path)).toBe(false)
    } finally {
      fs.rmSync(c.notebook, { recursive: true, force: true })
    }
  })

  it('new + summary → search：回填的摘要立刻能搜到', async () => {
    const c = await fresh('nb-r6-summary')
    try {
      const made = await zk.createNote(c, { title: 'R6 摘要笔记', content: '正文', summary: '摘要独有词丁戊己' })
      const hits = await zk.searchNotes(c, { query: '摘要独有词丁戊己', limit: 10 })
      expect(hits.map((n) => n.path)).toContain(made.path)
    } finally {
      fs.rmSync(c.notebook, { recursive: true, force: true })
    }
  })

  it('连续两次 append 中间不读：下一次检索只起一次 zk index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-twice-'))
    try {
      const { c, log } = stubZk(dir)
      zk.appendToNote(c, 'notes/seed.md', '第一次追加')
      zk.appendToNote(c, 'notes/seed.md', '第二次追加')
      expect(zk.indexDirtyState(c).generation).toBe(2)
      expect(indexCalls(log)).toBe(0)
      await zk.allNotes(c)
      expect(indexCalls(log)).toBe(1)
      const s = zk.indexDirtyState(c)
      expect(s.generation).toBe(s.indexedGeneration)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('索引失败：append 照常落盘，dirty 保留并在下一次读重试', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-fail-'))
    try {
      const { c, log, nb } = stubZk(dir, { fail: 'boom: index failed' })
      zk.appendToNote(c, 'notes/seed.md', '失败也要落盘')
      expect(fs.readFileSync(path.join(nb, 'notes', 'seed.md'), 'utf8')).toContain('失败也要落盘')
      await zk.allNotes(c) // flush 内部吞掉失败，读不报错
      expect(indexCalls(log)).toBe(1)
      const first = zk.indexDirtyState(c)
      expect(first.generation).toBeGreaterThan(first.indexedGeneration)
      await zk.allNotes(c)
      expect(indexCalls(log)).toBe(2) // 标记还在 → 下一次继续重试
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('半库（interrupted）优先给 ensureIndexReady：flush 不建索引、也不读半库', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-half-'))
    try {
      const { c, log, nb } = stubZk(dir, { sleepSec: 0.6 })
      zk.appendToNote(c, 'notes/seed.md', '半库时的写入')
      fs.writeFileSync(path.join(nb, '.zk', 'notebook.db-journal'), 'x')
      await withPolicy({ autoBuildMaxNotes: 0, waitMs: 100 }, async () => {
        const err = await zk.allNotes(c).catch((e: unknown) => e)
        expect((err as { code?: string }).code).toBe('index-building')
      })
      expect(indexCalls(log)).toBe(1) // 只有 ensureIndexReady 的后台建库，flush 一次都没起
      expect(calls(log).some((line) => line.includes(' list '))).toBe(false)
      const s = zk.indexDirtyState(c)
      expect(s.generation).toBeGreaterThan(s.indexedGeneration) // dirty 留到 db 完整后再补
      await new Promise((r) => setTimeout(r, 900)) // 让后台建库收尾，别把进程留给下一个用例
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('别的进程持锁时：不再起第二个 zk index，stale 回退且 dirty 保留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-lock-'))
    try {
      const { c, log, nb } = stubZk(dir)
      zk.appendToNote(c, 'notes/seed.md', '并发时的写入')
      // 伪造一个「活着」的持锁进程（pid 就是当前进程，不会被判 stale）
      fs.writeFileSync(
        path.join(nb, '.zk', 'dsh-index.lock'),
        JSON.stringify({ token: 'other-process', pid: process.pid, at: Date.now() }),
      )
      await withPolicy({ waitMs: 120 }, async () => {
        const warning = await zk.flushIndexIfDirty(c)
        expect(warning).toContain('完整但可能过期')
      })
      expect(indexCalls(log)).toBe(0)
      const s = zk.indexDirtyState(c)
      expect(s.generation).toBeGreaterThan(s.indexedGeneration)
      fs.rmSync(path.join(nb, '.zk', 'dsh-index.lock'), { force: true })
      await zk.allNotes(c) // 锁放开后正常补上
      expect(indexCalls(log)).toBe(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('外部在插件之外新增文件：doctor 用的 indexLagHint 报「索引可能落后」', async () => {
    const c = await fresh('nb-r6-doctor')
    try {
      await zk.indexNotebook(c)
      expect(zk.indexLagHint(c)).toBeNull()
      fs.writeFileSync(path.join(c.notebook, c.notesDir, 'external.md'), '# 外部编辑\n')
      // 把 db mtime 拨早，模拟「索引建好之后才有人改文件」
      const db = path.join(c.notebook, '.zk', 'notebook.db')
      const old = new Date(Date.now() - 10_000)
      fs.utimesSync(db, old, old)
      expect(zk.indexLagHint(c)).toContain('新增 / 删除 / 改名')
    } finally {
      fs.rmSync(c.notebook, { recursive: true, force: true })
    }
  })

  it('半成品锁（刚建好、token 还没写完）不当 stale：不并发起第二个 zk index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-lock-race-'))
    try {
      const { c, log, nb } = stubZk(dir)
      // openSync('wx') 成功、writeFileSync 还没跑到的窗口：空文件
      fs.writeFileSync(path.join(nb, '.zk', 'dsh-index.lock'), '')
      zk.appendToNote(c, 'notes/seed.md', '锁窗口里的写入')
      await withPolicy({ lockWaitMs: 60 }, async () => {
        const warning = await zk.flushIndexIfDirty(c)
        expect(warning).toContain('完整但可能过期')
      })
      // 没把别人的锁当垃圾清掉，也就没起第二个 zk index
      expect(indexCalls(log)).toBe(0)
      expect(fs.existsSync(path.join(nb, '.zk', 'dsh-index.lock'))).toBe(true)
      expect(zk.indexDirtyState(c).generation).toBeGreaterThan(zk.indexDirtyState(c).indexedGeneration)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('超过宽限期的半成品锁会被清掉并接替（崩掉的进程不永久堵索引）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-lock-stale-'))
    try {
      const { c, log, nb } = stubZk(dir)
      const lock = path.join(nb, '.zk', 'dsh-index.lock')
      fs.writeFileSync(lock, '')
      const old = new Date(Date.now() - 60_000)
      fs.utimesSync(lock, old, old)
      zk.appendToNote(c, 'notes/seed.md', '宽限期之后的写入')
      await withPolicy({ lockWaitMs: 60 }, async () => { await zk.allNotes(c) })
      expect(indexCalls(log)).toBe(1)
      expect(fs.existsSync(lock)).toBe(false)
      const s = zk.indexDirtyState(c)
      expect(s.generation).toBe(s.indexedGeneration)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('显式重建遇到别的进程持锁：等不到就报 index-building，不并发起第二个 index', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-lock-rebuild-'))
    try {
      const { c, log, nb } = stubZk(dir)
      fs.writeFileSync(
        path.join(nb, '.zk', 'dsh-index.lock'),
        JSON.stringify({ token: 'other-process', pid: process.pid, at: Date.now() }),
      )
      let err: unknown = null
      await withPolicy({ lockWaitMs: 60 }, async () => {
        try { await zk.indexNotebook(c) } catch (e) { err = e }
      })
      expect(err instanceof zk.ZkError).toBe(true)
      expect((err as zk.ZkError).code).toBe('index-building')
      expect(indexCalls(log)).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('indexLagHint：还有写入没进索引时点名次数（补不上 / 冷却中的残留）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-r6-lag-'))
    try {
      const { c } = stubZk(dir)
      zk.markIndexDirty(c)
      expect(zk.indexLagHint(c)).toContain('1 次写入没进索引')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})


// ─────────────────────────────────────────────────────────────────────────────
// R1 / R2 剩余 / R3 / R7
// ─────────────────────────────────────────────────────────────────────────────
describe('R1 / R2 / R3 / R7：检索召回质量', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }

  /** 每个用例独占一本笔记本，别把笔记撒进共享库影响别的用例计数 */
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }

  const write = (c: ReturnType<typeof store.config>, file: string, date: string, body: string): void => {
    const dir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file),
      `---\ndate: ${date}\ntitle: "${file.replace(/\.md$/, '')}"\ntype: concept\nstatus: active\n---\n\n${body}\n`, 'utf8')
  }

  it('R1：有 query 默认按 FTS 相关性；显式 sort 不被改写，无 query 仍 created-desc', async () => {
    const { c, dir } = await setup('nb-r1-sort')
    try {
      // 旧笔记命中 5 次、新笔记 1 次：BM25 与 created- 给出的顺序相反
      write(c, 'old.md', '2020-01-01', '# 旧高相关\n\n独有词 独有词 独有词 独有词 独有词\n')
      write(c, 'new.md', '2025-01-01', '# 新低相关\n\n独有词\n')
      await zk.indexNotebook(c)

      const byDate = await zk.searchNotesDetailed(c, { query: '独有词', sort: 'created-desc', limit: 10 })
      expect(byDate.notes[0]!.path).toContain('new.md')
      const byRelevance = await zk.searchNotesDetailed(c, { query: '独有词', limit: 10 })
      expect(byRelevance.notes[0]!.path).toContain('old.md')
      const explicit = await zk.searchNotesDetailed(c, { query: '独有词', sort: 'relevance', limit: 10 })
      expect(explicit.notes[0]!.path).toContain('old.md')
      const noQuery = await zk.searchNotesDetailed(c, { sort: 'created-desc', limit: 10 })
      expect(noQuery.notes[0]!.path).toContain('new.md')

      // 工具层默认 relevance（不再硬塞 created-desc）
      const search = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_search')!
      const out = await search.execute({ query: '独有词' }, { signal: AbortSignal.timeout(30_000) }) as {
        notes: Array<{ path: string }>
      }
      expect(out.notes[0]!.path).toContain('old.md')
    } finally {
      restore()
    }
  })

  it('sort：created-asc 与 created-desc 必须方向相反（zk 的 - 后缀是钉死降序，升序要 created+）', async () => {
    const { c, dir } = await setup('nb-sort-direction')
    try {
      write(c, 'old.md', '2020-01-01', '# 旧\n\n内容\n')
      write(c, 'mid.md', '2022-06-15', '# 中\n\n内容\n')
      write(c, 'new.md', '2025-01-01', '# 新\n\n内容\n')
      await zk.indexNotebook(c)

      const stamps = (r: { notes: Array<{ created: string }> }) => r.notes.map((n) => n.created)
      const desc = await zk.searchNotesDetailed(c, { sort: 'created-desc', limit: 10 })
      const asc = await zk.searchNotesDetailed(c, { sort: 'created-asc', limit: 10 })
      expect(desc.notes).toHaveLength(3)
      expect(asc.notes).toHaveLength(3)
      // 老 bug：zk 里 `created` 与 `created-` 都是降序，created-asc 曾与 created-desc 同序
      expect(stamps(asc)).toEqual([...stamps(desc)].reverse())
      for (let i = 1; i < asc.notes.length; i += 1) {
        expect(String(stamps(asc)[i - 1]) <= String(stamps(asc)[i])).toBe(true)
      }

      // 工具层同吃这份修正：zk_query 两个显式方向给出相反顺序
      const query = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_query')!
      const env = { signal: AbortSignal.timeout(30_000) }
      const viaToolAsc = await query.execute({ sort: 'created-asc', limit: 10 }, env) as { notes: Array<{ created: string }> }
      const viaToolDesc = await query.execute({ sort: 'created-desc', limit: 10 }, env) as { notes: Array<{ created: string }> }
      expect(viaToolAsc.notes).toHaveLength(3)
      expect(stamps(viaToolAsc)).toEqual([...stamps(viaToolDesc)].reverse())
    } finally {
      restore()
    }
  })

  it('R2：snippet 定位深处命中；total 只在 complete 时给；words 透出且不越 schema', async () => {
    const { c, dir } = await setup('nb-r2-snippet')
    try {
      const filler = '甲'.repeat(300)
      write(c, 'deep.md', '2024-01-01', `# 深命中\n\n${filler}\n\n这里才有庚辛壬癸独有词。\n`)
      write(c, 'short.md', '2024-01-02', '# 短命中\n\n庚辛壬癸独有词 就在开头\n')
      await zk.indexNotebook(c)

      const all = await zk.searchNotesDetailed(c, { query: '庚辛壬癸独有词', limit: 10 })
      expect(all.notes).toHaveLength(2)
      expect(all.total).toBe(2)
      const deep = all.notes.find((n) => n.path.includes('deep.md'))!
      expect(deep.lead).not.toContain('庚辛壬癸')
      expect(deep.snippet).toContain('庚辛壬癸')

      // 触顶时拿不到精确总数，不能拿 count 冒充
      const limited = await zk.searchNotesDetailed(c, { query: '庚辛壬癸独有词', limit: 1 })
      expect(limited.hasMore).toBe(true)
      expect(limited.total).toBeUndefined()

      const defs = toolsFeature.buildTools(() => dir)
      const search = defs.find((d) => d.name === 'zk_search')!
      const out = await search.execute({ query: '庚辛壬癸独有词' }, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(out.total).toBe(2)
      const notes = out.notes as Array<Record<string, unknown>>
      expect(notes.every((n) => typeof n.words === 'number')).toBe(true)
      expect(notes.some((n) => String(n.snippet ?? '').includes('庚辛壬癸'))).toBe(true)
      expect(undeclaredKeys(out, search.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      expect(search.output.render({ query: '庚辛壬癸独有词' }, out)[0].text).toContain('庚辛壬癸')

      // zk_query 走精简字段格式（有 status 过滤），snippet 也要接出来
      const query = defs.find((d) => d.name === 'zk_query')!
      const qout = await query.execute({ query: '庚辛壬癸独有词' }, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      const qnotes = qout.notes as Array<Record<string, unknown>>
      expect(qnotes.some((n) => String(n.snippet ?? '').includes('庚辛壬癸'))).toBe(true)
      expect(undeclaredKeys(qout, query.output.schema)).toEqual([])
      expect(lossyPaths(qout)).toEqual([])
    } finally {
      restore()
    }
  })

  it('R3：中文多词切词 + 覆盖度排序；正则元字符不报错；纯 ASCII 仍单进程', async () => {
    const { c, dir } = await setup('nb-r3-multiterm')
    try {
      write(c, 'both.md', '2024-01-03', '# 两词都有\n\n记忆系统的召回怎么设计\n\n记忆 召回 两个词都出现\n')
      write(c, 'one.md', '2024-01-04', '# 只有记忆\n\n记忆系统的其它内容\n')
      write(c, 'ascii.md', '2024-01-05', '# ASCII\n\nASCIITOKEN 在这里\n')
      await zk.indexNotebook(c)

      expect(zk.splitCjkQuery('记忆 召回')).toEqual(['记忆', '召回'])
      expect(zk.splitCjkQuery('记忆、召回')).toEqual(['记忆', '召回'])
      expect(zk.splitCjkQuery('记忆系统的召回')).toEqual([]) // 单词 CJK 走原策略
      expect(zk.splitCjkQuery('记忆 召回 预算 截断 第五个')).toEqual([]) // >4 退回整串
      expect(zk.splitCjkQuery('foo bar')).toEqual([]) // 纯 ASCII 走原策略
      expect(zk.cjkAlternation(['记忆', '召回'])).toBe('(?:记忆|召回)')

      const r = await zk.searchNotesDetailed(c, { query: '记忆 召回', limit: 10 })
      const paths = r.notes.map((n) => n.path)
      expect(paths.some((p) => p.includes('both.md'))).toBe(true)
      expect(paths.some((p) => p.includes('one.md'))).toBe(true)
      expect(paths[0]).toContain('both.md') // 覆盖 2 词排在覆盖 1 词之前

      // 精简格式路径（zk_query 带 status 过滤）也要能跑多词 alternation + {{snippets}}
      const queryTool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_query')!
      const qout = await queryTool.execute({ query: '记忆 召回' }, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect((qout.notes as unknown[]).length).toBeGreaterThan(0)
      expect(undeclaredKeys(qout, queryTool.output.schema)).toEqual([])

      await expect(zk.searchNotesDetailed(c, { query: '.*', limit: 5 })).resolves.toBeDefined()

      await zk.resolveZk(c) // 预热 zk 定位，别把 --version 算进子进程数
      execLib.execStats.calls = 0
      await zk.searchNotesDetailed(c, { query: 'ASCIITOKEN', limit: 5 })
      expect(execLib.execStats.calls).toBe(1)
    } finally {
      restore()
    }
  })

  it('R7：中文 0 命中说清「为什么空」；ASCII 0 命中文案不变；不改 notes / count', async () => {
    const { c, dir } = await setup('nb-r7-zero')
    try {
      write(c, 'seed.md', '2024-01-01', '# 种子\n\n普通内容\n')
      await zk.indexNotebook(c)
      const defs = toolsFeature.buildTools(() => dir)
      const registry = new Map(defs.map((d) => [d.name, d]))
      const zero = (name: string) => ({
        notebook: c.notebook, count: 0, completeness: 'complete', hasMore: false, scanned: 0,
        notes: [], ...(name === 'zk_search' ? { matchStrategy: 'fts' } : {}),
      })
      const renderZero = (name: string, query: string): string =>
        registry.get(name)!.output.render({ query }, zero(name))[0].text

      expect(renderZero('zk_search', '不存在的中文词')).toContain('换更短的词')
      expect(renderZero('zk_search', '不存在的中文词')).toContain('tags 查')
      expect(renderZero('zk_query', '不存在的中文词')).toContain('tags 参数')
      const ascii = renderZero('zk_search', 'zzznotfound')
      expect(ascii).not.toContain('换更短的词')
      expect(ascii).not.toContain('tags')

      const search = registry.get('zk_search')!
      const out = await search.execute({ query: '不存在的中文词' }, { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(out.count).toBe(0)
      expect(out.notes).toEqual([])
      expect(search.output.render({ query: '不存在的中文词' }, out)[0].text).toContain('换更短的词')
    } finally {
      restore()
    }
  })
})

describe('R4：召回装配层', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const write = (c: ReturnType<typeof store.config>, file: string, date: string, body: string): void => {
    const dir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file),
      `---\ndate: ${date}\ntitle: "${file.replace(/\.md$/, '')}"\ntype: concept\nstatus: active\n---\n\n${body}\n`, 'utf8')
  }

  it('装配：used <= budget、每个 included 都带 path/absPath、整条丢弃不切半句；0 命中不编造', async () => {
    const { c, dir } = await setup('nb-r4-assemble')
    try {
      write(c, 'a.md', '2024-01-01', '# 记忆甲\n\n这是一段关于记忆系统的正文，内容写得长一些以便占满预算。\n')
      write(c, 'b.md', '2024-01-02', '# 记忆乙\n\n另一段关于记忆系统的正文，也写得长一点用来占预算。\n')
      write(c, 'c.md', '2024-01-03', '# 记忆丙\n\n第三段关于记忆系统的正文，同样写得长一点用来占预算。\n')
      await zk.indexNotebook(c)

      const tool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_recall')!
      const env = { signal: AbortSignal.timeout(30_000) }
      const out = await tool.execute({ query: '记忆', budget: 500, limit: 10 }, env) as Record<string, unknown>
      expect(undeclaredKeys(out, tool.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      expect(Number(out.used)).toBeLessThanOrEqual(Number(out.budget))
      const notes = out.notes as Array<Record<string, unknown>>
      const included = notes.filter((n) => n.included)
      expect(included.length).toBeGreaterThan(0)
      expect(included.every((n) => typeof n.path === 'string' && n.path &&
        typeof n.absPath === 'string' && n.absPath)).toBe(true)
      for (const n of included) expect(String(out.text)).toContain(String(n.absPath))
      expect(tool.output.render({ query: '记忆', budget: 500 }, out)[0].text).toContain('召回装配')

      // 预算收紧：放不下的整条丢弃，被挡下的笔记的 absPath 不该出现在装配文本里（不许切半句）
      const tight = await tool.execute({ query: '记忆', budget: 18, limit: 10 }, env) as Record<string, unknown>
      expect(Number(tight.used)).toBeLessThanOrEqual(18)
      const tightNotes = tight.notes as Array<Record<string, unknown>>
      expect(tightNotes.some((n) => !n.included && n.reason === 'over-budget')).toBe(true)
      for (const n of tightNotes.filter((n) => !n.included)) {
        expect(String(tight.text)).not.toContain(String(n.absPath))
      }

      // 0 命中：空 text / 空 notes / used = 0，不编造
      const zero = await tool.execute({ query: '完全不存在的中文词xyz', limit: 10 }, env) as Record<string, unknown>
      expect(zero.text).toBe('')
      expect(zero.notes).toEqual([])
      expect(zero.used).toBe(0)
      expect(tool.output.render({ query: '完全不存在的中文词xyz' }, zero)[0].text).toContain('没有匹配的笔记')
    } finally {
      restore()
    }
  })

  it('fit=degrade：detail 放不下先降 line 档（按词截 40 词），used <= budget、degraded 明说', async () => {
    const { c, dir } = await setup('nb-r4-degrade')
    try {
      // 四条同 type（单组 → round-robin 保持检索顺序）；每条 `## Summary` 240 个 CJK 字 = 120 词，
      // detail 条目 ≈130 词：三条后 used≈390，丁的 detail 放不进剩余 ≈110 词，line 档（≈50 词）放得下
      const sent = '记忆系统正文' // 6 个 CJK 字 = 3 词
      write(c, '记忆甲.md', '2024-01-01', `# 记忆甲\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, '记忆乙.md', '2024-01-02', `# 记忆乙\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, '记忆丙.md', '2024-01-03', `# 记忆丙\n\n## Summary\n\n${sent.repeat(40)}\n`)
      // 丁：前 80 字（=40 词）是 line 档该留的部分，后面是截断后不该出现的哨兵句
      const dHead = '记忆系统正文甲乙丙丁'.repeat(8)
      const dTail = '结尾哨兵句'.repeat(32)
      write(c, '记忆丁.md', '2024-01-04', `# 记忆丁\n\n## Summary\n\n${dHead + dTail}\n`)
      await zk.indexNotebook(c)

      const tool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_recall')!
      const env = { signal: AbortSignal.timeout(30_000) }
      const out = await tool.execute({ sort: 'created-asc', budget: 500, limit: 10, fit: 'degrade' }, env) as Record<string, unknown>
      expect(Number(out.used)).toBeLessThanOrEqual(Number(out.budget))
      expect(Number(out.used)).toBe(memory.countWords(String(out.text)))
      expect(out.degraded).toBe(1)
      const notes = out.notes as Array<Record<string, unknown>>
      const byPath = (p: string) => notes.find((n) => n.path === p)!
      // detail 放不下的那条以 line 档在场；装得下的仍是 detail
      expect(byPath('notes/记忆丁.md').resolution).toBe('line')
      expect(byPath('notes/记忆丁.md').included).toBe(true)
      for (const p of ['notes/记忆甲.md', 'notes/记忆乙.md', 'notes/记忆丙.md']) expect(byPath(p).resolution).toBe('detail')
      // resolution 只给 reason='included' 的条目
      for (const n of notes) if (n.reason !== 'included') expect('resolution' in n).toBe(false)
      // 索引行格式：· 标题 — detail 前 40 词 · absPath；按词截断，哨兵句不出现
      const dAbs = path.join(dir, 'notes', '记忆丁.md')
      expect(String(out.text)).toContain(`· 记忆丁 — ${dHead} · ${dAbs}`)
      expect(String(out.text)).not.toContain('结尾哨兵句')
      // render 文末明说降级并指回 read —— 降级是显式状态，不是静默截断
      const rendered = tool.output.render({ sort: 'created-asc', budget: 500, fit: 'degrade' }, out)[0]!.text
      expect(rendered).toContain('resolution=line')
      expect(rendered).toContain('read')
    } finally {
      restore()
    }
  })

  it('fit 缺省（whole）：text 与旧算法逐字节一致，结果无 resolution / degraded 键', async () => {
    const { c, dir } = await setup('nb-r4-whole')
    try {
      const sent = '记忆系统正文'
      write(c, 'a.md', '2024-01-01', `# 记忆甲\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, 'b.md', '2024-01-02', `# 记忆乙\n\n## Summary\n\n${sent.repeat(40)}\n`)
      await zk.indexNotebook(c)

      const tool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_recall')!
      const env = { signal: AbortSignal.timeout(30_000) }
      const out = await tool.execute({ sort: 'created-asc', budget: 500, limit: 10 }, env) as Record<string, unknown>

      // 手算旧算法期望串：单组 → 检索顺序即装配顺序，整条试算、放不下整条丢弃
      const recs = (await zk.searchNotesDetailed(c, { sort: 'created-asc', limit: 10, status: ['active'] })).notes
      let expected = ''
      let index = 0
      for (const n of recs) {
        const badges = [n.type, ...n.tags.map((t) => '#' + t)].filter(Boolean)
        const meta = [n.absPath || n.path, `全文 ${n.words} 词`, ...badges].filter(Boolean).join(' · ')
        const detail = n.summary || (n.snippet && n.snippet !== n.lead ? n.snippet : (n.lead ?? ''))
        const entry = `## ${index + 1}. ${n.title || n.path}\n${meta}${detail ? '\n\n' + detail : ''}`
        const candidate = expected ? expected + '\n\n' + entry : entry
        if (memory.countWords(candidate) > 500) break
        expected = candidate
        index += 1
      }
      expect(String(out.text)).toBe(expected)
      // 缺省不得出现 degrade 模式的新键（无损 JSON 与旧输出一致）
      expect('degraded' in out).toBe(false)
      for (const n of out.notes as Array<Record<string, unknown>>) expect('resolution' in n).toBe(false)
      expect(lossyPaths(out)).toEqual([])
      expect(undeclaredKeys(out, tool.output.schema)).toEqual([])
    } finally {
      restore()
    }
  })

  it('fit=degrade：输出无损 —— undeclaredKeys 为空数组，undefined 不混进 JSON', async () => {
    const { c, dir } = await setup('nb-r4-degrade-schema')
    try {
      const sent = '记忆系统正文'
      write(c, 'a.md', '2024-01-01', `# 记忆甲\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, 'b.md', '2024-01-02', `# 记忆乙\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, 'c.md', '2024-01-03', `# 记忆丙\n\n## Summary\n\n${sent.repeat(40)}\n`)
      write(c, 'd.md', '2024-01-04', `# 记忆丁\n\n## Summary\n\n${'记忆系统正文甲乙丙丁'.repeat(8)}${'结尾哨兵句'.repeat(32)}\n`)
      await zk.indexNotebook(c)

      const tool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_recall')!
      const env = { signal: AbortSignal.timeout(30_000) }
      const out = await tool.execute({ sort: 'created-asc', budget: 500, limit: 10, fit: 'degrade' }, env) as Record<string, unknown>
      expect(undeclaredKeys(out, tool.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      // whole 同样无损：新字段是可选的，缺省不出现也不报未声明
      const whole = await tool.execute({ sort: 'created-asc', budget: 500, limit: 10 }, env) as Record<string, unknown>
      expect(undeclaredKeys(whole, tool.output.schema)).toEqual([])
      expect(lossyPaths(whole)).toEqual([])
    } finally {
      restore()
    }
  })

  it('不读全文 / 不新增 zk 进程；budget 夹紧；used 与 countWords(text) 一致', async () => {
    const { c } = await setup('nb-r4-cost')
    try {
      write(c, 'a.md', '2024-01-01', '# 记忆甲\n\n记忆系统的正文\n')
      await zk.indexNotebook(c)
      await zk.resolveZk(c) // 预热 zk 定位，别把 --version 算进子进程数

      execLib.execStats.calls = 0
      const r = await recallLib.assembleRecall(c, { query: '记忆', limit: 10 })
      const recallCalls = execLib.execStats.calls
      execLib.execStats.calls = 0
      await zk.searchNotesDetailed(c, { query: '记忆', limit: 10, sort: 'relevance' })
      expect(recallCalls).toBe(execLib.execStats.calls)
      expect(r.used).toBe(memory.countWords(r.text))
      expect(r.used).toBeLessThanOrEqual(r.budget)
      expect(r.notes.every((n) => n.title && n.path && n.absPath)).toBe(true)

      expect((await recallLib.assembleRecall(c, { query: '记忆', budget: -5 })).budget).toBe(1)
      expect((await recallLib.assembleRecall(c, { query: '记忆', budget: 99_999 })).budget)
        .toBe(recallLib.MAX_RECALL_BUDGET)
    } finally {
      restore()
    }
  })

  it('CLI zk-kit recall 与工具同口径', async () => {
    const { c } = await setup('nb-r4-cli')
    try {
      write(c, 'a.md', '2024-01-01', '# 记忆甲\n\n记忆系统的正文\n')
      await zk.indexNotebook(c)
      const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
      const run = spawnSync(process.execPath, [cli, 'recall', '记忆', '--budget', '60', '--json'],
        { env: process.env, encoding: 'utf8', timeout: 30_000 })
      expect(run.status).toBe(0)
      const out = JSON.parse(String(run.stdout)) as Record<string, unknown>
      expect(Number(out.used)).toBeLessThanOrEqual(Number(out.budget))
      expect((out.notes as unknown[]).length).toBeGreaterThan(0)
      expect(typeof out.text).toBe('string')
    } finally {
      restore()
    }
  })
})

describe('写 MEMORY 前的容量可见', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string, memoryBody: string, budgetWords = 500) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false, memoryBudgetWords: budgetWords,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), memoryBody, 'utf8')
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const tool = (dir: string, name: string) =>
    toolsFeature.buildTools(() => dir).find((d) => d.name === name)!

  it('容量是 payload 的投影；extra_words / proposed_entry 预估截断并预告会丢谁；不写文件', async () => {
    const body = [
      '# 记忆', '',
      '- 2026-01-01 最早的结论 [[notes/a]]',
      '- 2026-02-02 中间的结论 [[notes/b]]',
      '- 2026-03-03 最新的结论 [[notes/c]]',
      '',
    ].join('\n')
    // 小预算让「再加 30 词」必然触发截断（参考库 headroom 为负的同一情形）
    const { c, dir } = await setup('nb-g1-capacity', body, 60)
    try {
      const env = { signal: AbortSignal.timeout(30_000) }
      const ctx = tool(dir, 'zk_context')
      const before = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')
      const out = await ctx.execute({ extra_words: 30 }, env) as Record<string, unknown>
      const payload = memory.buildMemoryPayload(c)
      const usage = memory.memoryUsage(c)
      expect(out.words).toBe(payload.words)
      expect(out.totalWords).toBe(payload.totalWords)
      expect(out.budget).toBe(c.memoryBudgetWords)
      expect(out.headroom).toBe(usage.headroom)
      expect(out.extraWords).toBe(30)
      expect(out.wouldTruncate).toBe(30 > usage.headroom)
      expect(undeclaredKeys(out, ctx.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])

      const drops = out.dropCandidates as Array<Record<string, unknown>>
      expect(drops.length).toBeGreaterThan(0)
      expect(drops[0].reason).toBe('oldest') // 日期最旧的先丢
      expect(drops.every((d) => typeof d.title === 'string' && typeof d.words === 'number')).toBe(true)
      expect(ctx.output.render({ extra_words: 30 }, out)[0].text).toContain('容量：')

      // proposed_entry 自己折算词数（不另起工具、不写文件）
      const proposed = await ctx.execute({ proposed_entry: '这是一条准备写进长期记忆的新结论' }, env) as Record<string, unknown>
      expect(Number(proposed.extraWords)).toBe(memory.countWords('这是一条准备写进长期记忆的新结论'))
      expect(typeof proposed.suggestion).toBe('string')
      expect(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')).toBe(before)
    } finally {
      restore()
    }
  })

  it('8 条同日标 same-date、suggestion 明说按位置决胜；format 与 lint / dream 计数一致', async () => {
    const lines = ['# 记忆', '']
    for (let i = 0; i < 8; i += 1) lines.push(`- 2026-11-01 同日结论 ${i} [[notes/n${i}]]`)
    lines.push('- 2026-12-01 更新的结论 [[notes/newer]]')
    lines.push('- 没日期也没来源的结论')
    lines.push('- [superseded 2026-11-01] 旧结论 → [[notes/old]]')
    lines.push('')
    const { c, dir } = await setup('nb-g4-samedate', lines.join('\n'))
    try {
      const env = { signal: AbortSignal.timeout(30_000) }
      const ctx = tool(dir, 'zk_context')
      const out = await ctx.execute({}, env) as Record<string, unknown>
      expect(out.sameDateCount).toBe(8)
      const drops = out.dropCandidates as Array<Record<string, unknown>>
      expect(drops.some((d) => d.reason === 'same-date')).toBe(true)
      expect(String(out.suggestion)).toContain('按位置决胜')
      expect(ctx.output.render({}, out)[0].text).toContain('8 条同日，按位置决胜')
      expect(out.format).toEqual(['undated', 'unlinked', 'retired'])
      expect(out.retiredEntries).toBe(1)

      // 同一份 MEMORY：zk_dream.memory 与 zk_lint.memoryLinks 的格式债计数必须对得上
      const lint = await tool(dir, 'zk_lint').execute({}, env) as Record<string, unknown>
      const dream = await tool(dir, 'zk_dream').execute({ days: 7 }, env) as Record<string, unknown>
      const links = lint.memoryLinks as Record<string, unknown>
      const dm = dream.memory as Record<string, unknown>
      expect(dm.undated).toBe(links.undated)
      expect(dm.unlinked).toBe(links.unlinked)
      expect(dm.retired).toBe(links.retired)
      expect(dm.undated).toBe(1)
      expect(dm.unlinked).toBeGreaterThanOrEqual(1)
      expect(dm.retired).toBe(1)
      expect(undeclaredKeys(dream, tool(dir, 'zk_dream').output.schema)).toEqual([])
    } finally {
      restore()
    }
  })

  it('模板 v12：两份 AGENTS 都把 zk_walk 一跳写进查重那一步，且都守住词数预算', () => {
    expect(agentsTpl.TEMPLATE_VERSION).toBe(12)
    expect(agentsTpl.TEMPLATE_SENTINELS[agentsTpl.TEMPLATE_VERSION]).toBeDefined()
    expect(agentsTpl.TEMPLATE_SENTINELS[agentsTpl.TEMPLATE_VERSION]!.required).toContain('zk_walk')
    expect(notebookLib.AGENTS_TEMPLATE).toContain('改 MEMORY 前看 zk_context')
    expect(notebookLib.AGENTS_TEMPLATE).toContain('zk_walk 一跳')
    expect(notebookLib.AGENTS_TEMPLATE_FLAT).toContain('zk_walk 一跳')
    expect(notebookLib.WORKFLOW_TEMPLATE).toContain('dropCandidates')
    expect(memory.countWords(notebookLib.AGENTS_TEMPLATE)).toBeLessThanOrEqual(190)
    expect(memory.countWords(notebookLib.AGENTS_TEMPLATE_FLAT)).toBeLessThanOrEqual(90)
  })
})

describe('稳定 ID', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const tool = (dir: string, name: string) =>
    toolsFeature.buildTools(() => dir).find((d) => d.name === name)!
  const idOf = (abs: string): string => fm.parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.id ?? ''
  /** 除 .zk 索引外的全部文件内容，用来证明 lint / dream 只读、不回填 */
  const snapshot = (root: string): string => {
    const out: string[] = []
    const walk = (p: string): void => {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        if (e.name === '.zk') continue
        const abs = path.join(p, e.name)
        if (e.isDirectory()) walk(abs)
        else out.push(`${path.relative(root, abs)}\u0000${fs.readFileSync(abs, 'utf8')}`)
      }
    }
    walk(root)
    return out.sort().join('\n')
  }

  it('newNoteId 是短随机串；zk_new 新建写 id，老笔记与日记不回填；三条读取路径都能拿到', async () => {
    const { c, dir } = await setup('nb-stable-id-write')
    try {
      expect(zk.newNoteId()).toMatch(/^[0-9a-f]{10}$/)
      expect(zk.newNoteId()).not.toBe(zk.newNoteId())

      // 老笔记：手动写一份没有 frontmatter 的，插件不回填
      const legacy = '# 老结论\n\n老正文\n'
      const legacyAbs = path.join(dir, 'notes', 'legacy.md')
      fs.writeFileSync(legacyAbs, legacy, 'utf8')
      // 日记不是 zk_new，按日期命名、路径天然稳定，不写 id
      const daily = await zk.ensureDailyNote(c)

      const a = await zk.createNote(c, { title: '稳定 ID 甲', content: '甲' })
      const b = await zk.createNote(c, { title: '稳定 ID 乙', content: '乙' })
      const idA = idOf(a.absPath)
      const idB = idOf(b.absPath)
      expect(idA).toMatch(/^[0-9a-f]{10}$/)
      expect(idB).toMatch(/^[0-9a-f]{10}$/)
      expect(idA).not.toBe(idB)
      expect(fs.readFileSync(legacyAbs, 'utf8')).toBe(legacy)
      expect(fm.parseFrontmatter(fs.readFileSync(daily.absPath, 'utf8')).fields.id ?? '').toBe('')

      // JSON 检索（toRecord）、精简全量扫描（parseLeanList）、按路径读盘（noteFromDisk）三条路径都有 id
      const [hit] = await zk.searchNotes(c, { query: '稳定 ID 甲' })
      expect(hit?.id).toBe(idA)
      const scan = await zk.scanNotes(c, {})
      expect(scan.notes.find((n) => n.path === a.path)?.id).toBe(idA)
      expect((await zk.readNote(c, a.path)).id).toBe(idA)
    } finally {
      restore()
    }
  })

  it('身份键 id 优先、改名不变；缺 id 退回 path；[[id]] 改名后仍落到同一篇', async () => {
    expect(wikilinkLib.noteKey({ id: 'abc123', path: 'notes/a.md' })).toBe('id:abc123')
    expect(wikilinkLib.noteKey({ id: 'abc123', path: 'notes/b.md' })).toBe('id:abc123')
    expect(wikilinkLib.noteKey({ path: 'notes/a.md' })).toBe('path:notes/a.md')
    expect(wikilinkLib.noteKey({ path: 'notes/b.md' })).toBe('path:notes/b.md')

    const { c, dir } = await setup('nb-stable-id-key')
    try {
      // byId 记的是「当前路径」：改名之后 [[id]] 仍解析到新路径
      const index = wikilinkLib.wikiIndex([{ title: '甲', path: 'notes/b.md', id: 'abc123' }])
      expect(wikilinkLib.resolveWikiTarget(c, 'abc123', index).path).toBe('notes/b.md')
      // 老库没有 id：byId 为空，标题式解析仍按原口径（不需要文件真实存在）
      const legacyIndex = wikilinkLib.wikiIndex([{ title: '甲', path: 'notes/a.md' }])
      expect(wikilinkLib.resolveWikiTarget(c, '甲', legacyIndex).path).toBe('notes/a.md')

      // 集成：MEMORY 写 [[<id>]]，rename 之后 dream 仍把它当同一篇（不重复晋升）
      const a = await zk.createNote(c, { title: '会改名的结论', content: '正文' })
      const id = idOf(a.absPath)
      const memoryBody = `# 记忆\n\n- 2026-11-07 结论 [[${id}]]\n`
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), memoryBody, 'utf8')
      await zk.renameNote(c, { path: a.path, to: 'notes/renamed.md', dryRun: false })
      expect(fs.existsSync(path.join(dir, 'notes', 'renamed.md'))).toBe(true)
      // rename 会尝试重写 meta 里的入链；[[id]] 不是路径写法，改完仍应是 id 链接
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), memoryBody, 'utf8')
      const dream = await dreamLib.dreamNotebook(c, { days: 365 })
      expect(dream.alreadyPromoted.map((n) => n.path)).toContain('notes/renamed.md')
    } finally {
      restore()
    }
  })

  it('missingId 只读计数：新笔记不算、老笔记算、日记不算；调用前后文件逐字节不变', async () => {
    const { c, dir } = await setup('nb-stable-id-count')
    try {
      await zk.createNote(c, { title: '新笔记一', content: '一' })
      await zk.createNote(c, { title: '新笔记二', content: '二' })
      fs.writeFileSync(path.join(dir, 'notes', 'old.md'), '# 老笔记\n\n老正文\n', 'utf8')
      await zk.ensureDailyNote(c)
      await zk.indexNotebook(c)
      const before = snapshot(dir)

      const lint = await lintLib.lintNotebook(c)
      const dream = await dreamLib.dreamNotebook(c, { days: 365 })
      expect(lint.missingId).toBe(1)
      expect(dream.missingId).toBe(1)

      const env = { signal: AbortSignal.timeout(30_000) }
      const lintOut = await tool(dir, 'zk_lint').execute({}, env) as Record<string, unknown>
      const dreamOut = await tool(dir, 'zk_dream').execute({ days: 365 }, env) as Record<string, unknown>
      expect(lintOut.missingId).toBe(1)
      expect(dreamOut.missingId).toBe(1)
      expect(undeclaredKeys(lintOut, tool(dir, 'zk_lint').output.schema)).toEqual([])
      expect(undeclaredKeys(dreamOut, tool(dir, 'zk_dream').output.schema)).toEqual([])
      expect(tool(dir, 'zk_lint').output.render({}, lintOut)[0].text).toContain('稳定 ID')
      expect(tool(dir, 'zk_dream').output.render({}, dreamOut)[0].text).toContain('稳定 ID')

      // 只读：一次巡检 / 做梦 / 两次工具调用都不写任何笔记或 meta 文件
      expect(snapshot(dir)).toBe(before)
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// R8 / R9-v1 / R10
// ─────────────────────────────────────────────────────────────────────────────
describe('R8 / R9-v1 / R10：入口 + 一跳', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const tool = (dir: string, name: string) =>
    toolsFeature.buildTools(() => dir).find((d) => d.name === name)!
  const idOf = (abs: string): string => fm.parseFrontmatter(fs.readFileSync(abs, 'utf8')).fields.id ?? ''
  const seedOf = (p: string): string => p.replace(/\.md$/, '')

  it('R8：路径 / 标题 / id 种子结果一致；按篇反查不建全图（路径 2 进程、标题 3）；归档默认不出现', async () => {
    const { c, dir } = await setup('nb-r8-walk')
    try {
      const seed = await zk.createNote(c, { title: '种子笔记', content: '种子正文' })
      const out = await zk.createNote(c, { title: '出链目标', content: '出链正文' })
      const back1 = await zk.createNote(c, { title: '入链一', content: '入链正文' })
      const back2 = await zk.createNote(c, { title: '入链二', content: '入链正文' })
      await zk.linkNotes(c, seed.path, out.path)
      await zk.linkNotes(c, back1.path, seed.path)
      await zk.linkNotes(c, back2.path, seed.path)

      // 归档笔记也链向种子：默认排除，includeArchived 才出现（与 excludedNames 同口径）
      const archived = path.join(dir, c.archiveDir, 'old-seed.md')
      fs.mkdirSync(path.dirname(archived), { recursive: true })
      fs.writeFileSync(archived, `---\ntitle: 旧种子\nstatus: superseded\n---\n\n[[${seedOf(seed.path)}]]\n`, 'utf8')
      await zk.indexNotebook(c)

      // oracle：全图在该篇上的边（1k 以下的小库，只用来对账，不作生产依赖）
      const graph = await zk.graphEdges(c)
      const inOracle = graph.edges.filter((e) => e.targetPath === seed.path).map((e) => e.sourcePath).sort()
      const outOracle = graph.edges.filter((e) => e.sourcePath === seed.path).map((e) => e.targetPath).sort()

      const byPath = await zk.walkFrom(c, { seed: seed.path })
      const rel = (relation: 'in' | 'out') => byPath.notes.filter((n) => n.relation === relation).map((n) => n.path).sort()
      expect(rel('in')).toEqual(inOracle)
      expect(rel('out')).toEqual(outOracle)
      expect(rel('in')).toContain(back1.path)
      expect(rel('in')).toContain(back2.path)
      expect(rel('out')).toEqual([out.path])
      expect(byPath.completeness).toBe('complete')
      expect(byPath.truncated).toBe(false)
      // 种子自身不会出现在邻居里
      expect(byPath.notes.every((n) => n.path !== seed.path)).toBe(true)

      // 标题 / [[标题]] / [[id]] / 绝对路径 → 同一批邻居
      const pathsOf = (r: Awaited<ReturnType<typeof zk.walkFrom>>) => r.notes.map((n) => n.path).sort()
      expect(pathsOf(await zk.walkFrom(c, { seed: '种子笔记' }))).toEqual(pathsOf(byPath))
      expect(pathsOf(await zk.walkFrom(c, { seed: '[[种子笔记]]' }))).toEqual(pathsOf(byPath))
      expect(pathsOf(await zk.walkFrom(c, { seed: seed.absPath }))).toEqual(pathsOf(byPath))
      const id = idOf(seed.absPath)
      expect(id).toMatch(/^[0-9a-f]{10}$/)
      expect(pathsOf(await zk.walkFrom(c, { seed: `[[${id}]]` }))).toEqual(pathsOf(byPath))

      // 不存在 / 不精确命中 → 空，不退化成「返回全库」
      expect((await zk.walkFrom(c, { seed: 'no/such/note.md' })).seed).toBeNull()
      expect((await zk.walkFrom(c, { seed: '不存在的标题' })).seed).toBeNull()
      // `-M exact` 是按词精确、不是整串相等：前缀相同的另一篇不能被当成本种子
      expect((await zk.walkFrom(c, { seed: '种子' })).seed).toBeNull()

      // 归档默认不出现；include_archived 才回来
      expect(pathsOf(byPath)).not.toContain(path.relative(dir, archived).split(path.sep).join('/'))
      const withArchived = await zk.walkFrom(c, { seed: seed.path, direction: 'in', includeArchived: true })
      expect(withArchived.notes.map((n) => n.path)).toContain(path.relative(dir, archived).split(path.sep).join('/'))

      // limit 触顶 = partial，明说「邻居没列全」
      const capped = await zk.walkFrom(c, { seed: seed.path, direction: 'in', limit: 1 })
      expect(capped.notes).toHaveLength(1)
      expect(capped.truncated).toBe(true)
      expect(capped.completeness).toBe('partial')

      // 成本：路径种子 2 个子进程；标题 / id 种子多一次 `-M exact` 解析（3 个）
      await zk.resolveZk(c)
      execLib.execStats.calls = 0
      await zk.walkFrom(c, { seed: seed.path, direction: 'both' })
      expect(execLib.execStats.calls).toBe(2)
      execLib.execStats.calls = 0
      await zk.walkFrom(c, { seed: '种子笔记', direction: 'both' })
      expect(execLib.execStats.calls).toBe(3)
      execLib.execStats.calls = 0
      await zk.walkFrom(c, { seed: `[[${id}]]`, direction: 'out' })
      expect(execLib.execStats.calls).toBe(2)

      // 工具层：schema / lossy / render / 种子缺失时不出现 seed 键
      const env = { signal: AbortSignal.timeout(30_000) }
      const walk = tool(dir, 'zk_walk')
      expect(walk.parameters.required).toEqual(['path'])
      const wout = await walk.execute({ path: seed.path }, env) as Record<string, unknown>
      expect(wout.count).toBe(3) // 2 条入链 + 1 条出链（归档默认不在内，种子自身不计）
      expect(undeclaredKeys(wout, walk.output.schema)).toEqual([])
      expect(lossyPaths(wout)).toEqual([])
      expect(walk.output.render({ path: seed.path }, wout)[0].text).toContain('1 跳邻居')
      const gone = await walk.execute({ path: 'not/here.md' }, env) as Record<string, unknown>
      expect('seed' in gone).toBe(false)
      expect(gone.count).toBe(0)
      expect(walk.output.render({ path: 'not/here.md' }, gone)[0].text).toContain('没找到种子笔记')
      expect(undeclaredKeys(gone, walk.output.schema)).toEqual([])
    } finally {
      restore()
    }
  })

  it('R8 补：CLI zk-kit walk 与工具同口径（路径 / 标题种子、--json、非法方向、种子不存在）', async () => {
    const { c } = await setup('nb-r8-cli')
    try {
      const seed = await zk.createNote(c, { title: 'CLI 种子', content: '种子正文' })
      const out = await zk.createNote(c, { title: 'CLI 出链', content: '出链正文' })
      const back = await zk.createNote(c, { title: 'CLI 入链', content: '入链正文' })
      // 出链那一行带可辨认的字：CLI 要能把它（而不是只有标题）打出来
      fs.appendFileSync(seed.absPath, '\n## 相关小节\n\n- 见 [[' + seedOf(out.path) + ']] 的算法\n', 'utf8')
      await zk.linkNotes(c, back.path, seed.path)
      await zk.indexNotebook(c)

      const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 60_000 })

      const both = run('walk', seed.path, '--direction', 'both', '--limit', '5')
      expect(both.status).toBe(0)
      expect(both.stdout).toContain('1 跳邻居')
      expect(both.stdout).toContain(out.path)
      expect(both.stdout).toContain(back.path)
      expect(both.stdout).toContain('的算法')
      expect(both.stdout).toContain('〔相关小节〕')
      expect(both.stdout).toContain('←')

      // 标题种子：多一次 `-M exact` 解析，结果一致
      const byTitle = run('walk', 'CLI 种子', '--direction', 'in')
      expect(byTitle.status).toBe(0)
      expect(byTitle.stdout).toContain(back.path)

      const asJson = run('walk', seed.path, '--direction', 'out', '--json')
      expect(asJson.status).toBe(0)
      const parsed = JSON.parse(String(asJson.stdout)) as Record<string, unknown>
      expect((parsed.seed as { path: string }).path).toBe(seed.path)
      const notes = parsed.notes as Array<{ relation: string; linkLine?: string; path: string }>
      expect(notes.map((n) => n.relation)).toEqual(['out'])
      expect(notes[0]?.path).toBe(out.path)
      expect(notes[0]?.linkLine).toContain('的算法')

      const bad = run('walk', seed.path, '--direction', 'sideways')
      expect(bad.status).not.toBe(0)
      expect(String(bad.stderr)).toContain('方向只能是')

      const missing = run('walk', '不存在的标题')
      expect(missing.status).toBe(0)
      expect(missing.stdout).toContain('没找到种子笔记')
      expect(missing.stdout).toContain('不精确匹配时不猜')
    } finally {
      restore()
    }
  })

  it('R9-v1：MEMORY 活条目 → 本次结果集入口；search / query / recall 同口径；退役与归档不误报', async () => {
    const { c, dir } = await setup('nb-r9-entry')
    try {
      const a = await zk.createNote(c, { title: '记忆甲', content: '唯甲词 召回关键词' })
      const b = await zk.createNote(c, { title: '记忆乙', content: '唯乙词 召回关键词' })
      // 归档里的旧结论：显式 archive/ 链接是「有意引用旧结论」，不是活入口
      const archived = path.join(dir, c.archiveDir, 'old.md')
      fs.mkdirSync(path.dirname(archived), { recursive: true })
      fs.writeFileSync(archived, '---\ntitle: 旧结论\nstatus: superseded\n---\n\n旧正文\n', 'utf8')
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# MEMORY', '',
        `- 2026-01-01 甲已晋升 [[${seedOf(a.path)}]]`,
        `- 2026-02-02 乙也已晋升 [[${seedOf(b.path)}]]`,
        `- 2026-03-03 指向归档的有意引用 [[${c.archiveDir}/old]]`,
        `- [superseded 2026-04-04] 旧结论 → [[${seedOf(a.path)}]]`,
        '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)

      const env = { signal: AbortSignal.timeout(30_000) }
      const search = tool(dir, 'zk_search')
      const both = await search.execute({ query: '召回关键词', limit: 10 }, env) as Record<string, unknown>
      const points = both.entryPoints as Array<{ entry: string; title: string; path: string; absPath: string }>
      expect(points.map((p) => p.path).sort()).toEqual([a.path, b.path].sort())
      expect(points.every((p) => !p.entry.includes('superseded'))).toBe(true)
      expect(points.every((p) => !p.entry.includes('archive/'))).toBe(true)
      expect(points.every((p) => fs.existsSync(p.absPath))).toBe(true)
      expect(undeclaredKeys(both, search.output.schema)).toEqual([])
      expect(lossyPaths(both)).toEqual([])
      expect(search.output.render({ query: '召回关键词' }, both)[0].text).toContain('已晋升结论的入口')

      // 只命中甲时只剩甲那条
      const only = await search.execute({ query: '唯甲词', limit: 10 }, env) as Record<string, unknown>
      expect((only.entryPoints as Array<{ path: string }>).map((p) => p.path)).toEqual([a.path])

      // zk_query / zk_recall 与 zk_search 共用同一份计算
      const query = tool(dir, 'zk_query')
      const qout = await query.execute({ query: '唯甲词' }, env) as Record<string, unknown>
      expect((qout.entryPoints as Array<{ path: string }>).map((p) => p.path)).toEqual([a.path])
      expect(undeclaredKeys(qout, query.output.schema)).toEqual([])
      expect(query.output.render({ query: '唯甲词' }, qout)[0].text).toContain('已晋升结论的入口')

      const recallTool = tool(dir, 'zk_recall')
      const rout = await recallTool.execute({ query: '唯甲词', budget: 300 }, env) as Record<string, unknown>
      expect((rout.entryPoints as Array<{ path: string }>).map((p) => p.path)).toEqual([a.path])
      expect(undeclaredKeys(rout, recallTool.output.schema)).toEqual([])
      expect(recallTool.output.render({ query: '唯甲词' }, rout)[0].text).toContain('已晋升结论的入口')

      // 零子进程：入口计算本身不碰 zk
      await zk.resolveZk(c)
      execLib.execStats.calls = 0
      const direct = entryPointsLib.entryPointsOf(c, [
        { title: a.title, path: a.path, absPath: a.absPath, id: idOf(a.absPath) },
      ])
      expect(direct.points.map((p) => p.path)).toEqual([a.path])
      expect(direct.truncated).toBe(false)
      expect(execLib.execStats.calls).toBe(0)

      // 入口上限 5 条：多出来的不静默丢，输出 entryPointsTruncated + render 明说
      const many = await zk.createNote(c, { title: '第六篇', content: '唯甲词 召回关键词' })
      const manyMore = await zk.createNote(c, { title: '第五篇', content: '唯甲词 召回关键词' })
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# MEMORY', '',
        ...[a, b, many, manyMore].map((n, i) => `- 2026-01-0${i + 1} 结论 ${i} [[${seedOf(n.path)}]]`),
        ...[0, 1, 2, 3].map((i) => `- 2026-02-0${i + 1} 再一条 ${i} [[${seedOf(a.path)}]]`),
        '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)
      const capped = await search.execute({ query: '唯甲词', limit: 10 }, env) as Record<string, unknown>
      expect((capped.entryPoints as unknown[]).length).toBe(entryPointsLib.MAX_ENTRY_POINTS)
      expect(capped.entryPointsTruncated).toBe(true)
      expect(undeclaredKeys(capped, search.output.schema)).toEqual([])
      expect(search.output.render({ query: '唯甲词' }, capped)[0].text).toContain('还有更多入口没列')

      // 没有 MEMORY.md 的老库：整个键不出现（输出与改动前一致）
      const bare = await setup('nb-r9-bare')
      const bareOut = await tool(bare.dir, 'zk_search').execute({ query: '召回关键词' }, env) as Record<string, unknown>
      expect('entryPoints' in bareOut).toBe(false)
      expect(undeclaredKeys(bareOut, tool(bare.dir, 'zk_search').output.schema)).toEqual([])
    } finally {
      restore()
    }
  })

  test('R12：模板删检索词一节与两处行内中文口径，词数 157 / 82（不提高预算）', () => {
    expect(agentsTpl.TEMPLATE_VERSION).toBe(12)
    expect(memory.countWords(agentsTpl.AGENTS_TEMPLATE)).toBe(157)
    expect(memory.countWords(agentsTpl.AGENTS_TEMPLATE_FLAT)).toBe(82)
    expect(agentsTpl.AGENTS_TEMPLATE).toContain('1. zk_query / zk_search 查重，zk_walk 一跳。')
    expect(agentsTpl.AGENTS_TEMPLATE_FLAT).toContain('1. zk_search 查重，zk_walk 一跳。')
    expect(agentsTpl.AGENTS_TEMPLATE).not.toContain('## 检索词')
    const forbidden = agentsTpl.TEMPLATE_SENTINELS[12]!.forbidden!
    expect(forbidden).toContain('值得检索')
    expect(forbidden).toContain('中文查正文已并用子串检索')
    expect(forbidden).toContain('中文查正文或 tags')
    expect(forbidden).toContain('全文索引不切中文')
    expect(forbidden).toContain('FTS 不切中文')
  })

  it('R12：只把首行数字改成 v12、正文没加 zk_walk 的老库被报「标记与内容不符」', async () => {
    const { c, dir } = await setup('nb-r12-sentinel-walk')
    try {
      const faked = notebookLib.AGENTS_TEMPLATE.replace('，zk_walk 一跳', '')
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), faked, 'utf8')
      const st = lintLib.templateStatus(c)
      expect(st.version).toBe(12)
      expect(st.mismatch).toBe(true)
      expect(st.mismatchDetail).toContain('zk_walk')

      fs.writeFileSync(path.join(dir, 'AGENTS.md'), notebookLib.AGENTS_TEMPLATE, 'utf8')
      const clean = lintLib.templateStatus(c)
      expect(clean.version).toBe(12)
      expect(clean.stale).toBe(false)
    } finally {
      restore()
    }
  })

  it('R12：标记升到 v12、正文仍留「检索词」旧节的库被报「标记与内容不符」', async () => {
    const { c, dir } = await setup('nb-r12-sentinel')
    try {
      // v12 是删文本：旧库把旧节留在正文、只改了首行数字，哨兵靠 forbidden 抓出来
      const faked = notebookLib.AGENTS_TEMPLATE.replace(
        '## 写之前',
        '## 检索词\n\n值得检索 → tags 或正文；不值得 → 不写。\n中文查正文已并用子串检索；tags 用于组织与中文查重。\n\n## 写之前',
      )
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), faked, 'utf8')
      const st = lintLib.templateStatus(c)
      expect(st.version).toBe(12)
      expect(st.mismatch).toBe(true)
      expect(st.mismatchDetail).toContain('仍含旧版已移除的内容')
      expect(st.mismatchDetail).toContain('值得检索')
      expect(st.mismatchDetail).toContain('中文查正文已并用子串检索')
    } finally {
      restore()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2026-11-07 复核后补的三处：边的语义 / 入口不再是注解 / 死胡同可见
// ─────────────────────────────────────────────────────────────────────────────
describe('边的语义、入口不再是注解、死胡同可见', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const tool = (dir: string, name: string) =>
    toolsFeature.buildTools(() => dir).find((d) => d.name === name)!
  const stem = (p: string): string => p.replace(/\.md$/, '')

  test('linkContextOf：只认真链接，不认代码块与纯文本提及', () => {
    const md = [
      '# 标题',
      '',
      '## 甲',
      '```',
      `[[notes/x]]`,
      '```',
      '提到了 notes/x 但没有链接',
      '## 乙',
      `- 见 [[notes/x|别名]] 因为预算按词算`,
    ].join('\n')
    const hit = edgeContext.linkContextOf(md, { title: 'X', path: 'notes/x.md' }, 'seed.md')
    expect(hit?.section).toBe('乙')
    expect(hit?.line).toContain('因为预算按词算')
    // Markdown 行内链接也认，且 ../ 按源文件位置解析
    const rel = edgeContext.linkContextOf('## 丙\n见 [x](../notes/x.md) 的说明', { title: 'X', path: 'notes/x.md' }, 'notes/sub/seed.md')
    expect(rel?.section).toBe('丙')
    // 找不到就不编
    expect(edgeContext.linkContextOf('## 丁\n没有链接', { title: 'X', path: 'notes/x.md' }, 'seed.md')).toBeNull()
  })

  it('R8 补：每条邻居带「那条边所在的小节 + 那一行」，两条出链不再长得一样（0 个额外子进程）', async () => {
    const { c, dir } = await setup('nb-ctx')
    try {
      const seed = await zk.createNote(c, { title: '种子', content: '种子正文' })
      const b = await zk.createNote(c, { title: '出链乙', content: '乙正文' })
      const d = await zk.createNote(c, { title: '出链丁', content: '丁正文' })
      const back = await zk.createNote(c, { title: '入链丙', content: '丙正文' })
      fs.writeFileSync(seed.absPath, [
        '---', 'title: 种子', '---', '',
        '## 甲小节', '',
        `- 先看 [[${stem(b.path)}]]：预算怎么算`, '',
        '## 乙小节', '',
        `- 再看 [[${stem(d.path)}]]：归档怎么查`, '',
      ].join('\n'), 'utf8')
      await zk.linkNotes(c, back.path, seed.path)
      await zk.indexNotebook(c)

      const r = await zk.walkFrom(c, { seed: seed.path })
      const byPath = new Map(r.notes.map((n) => [n.path, n]))
      expect(byPath.get(b.path)?.section).toBe('甲小节')
      expect(byPath.get(b.path)?.linkLine).toContain('预算怎么算')
      expect(byPath.get(d.path)?.section).toBe('乙小节')
      // 关键回归：原来两条出链的 lead 相同（都是邻居首段），等于只给了标题
      expect(byPath.get(b.path)?.linkLine).not.toBe(byPath.get(d.path)?.linkLine)
      // 入链的「那一行」写在邻居里，指向种子
      expect(byPath.get(back.path)?.relation).toBe('in')
      expect(byPath.get(back.path)?.linkLine).toContain(stem(seed.path))

      // 字节来自已有的 rawContent / 一次本地读：子进程数一点没涨
      await zk.resolveZk(c)
      execLib.execStats.calls = 0
      await zk.walkFrom(c, { seed: seed.path, direction: 'both' })
      expect(execLib.execStats.calls).toBe(2)

      const env = { signal: AbortSignal.timeout(30_000) }
      const walk = tool(dir, 'zk_walk')
      const out = await walk.execute({ path: seed.path }, env) as Record<string, unknown>
      expect(undeclaredKeys(out, walk.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      const rendered = walk.output.render({ path: seed.path }, out)[0].text
      expect(rendered).toContain('〔甲小节〕')
      expect(rendered).toContain('预算怎么算')
    } finally {
      restore()
    }
  })

  it('R9 补：MEMORY 条目命中查询 → 来源不在结果集里也是入口（via=query）；raw / 归档不当入口', async () => {
    const { c, dir } = await setup('nb-entry-query')
    try {
      const promoted = await zk.createNote(c, { title: '已晋升结论的来源', content: '正文里没有那个词' })
      const plain = await zk.createNote(c, { title: '普通命中', content: '查询词在这里' })
      fs.mkdirSync(path.join(dir, 'raw'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'raw', 'scratch.md'), '---\ntitle: 草稿\n---\n\n草稿正文\n', 'utf8')
      fs.mkdirSync(path.join(dir, c.archiveDir), { recursive: true })
      fs.writeFileSync(path.join(dir, c.archiveDir, 'old.md'), '---\ntitle: 旧结论\nstatus: superseded\n---\n\n旧正文\n', 'utf8')
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# MEMORY', '',
        `- 2026-01-01 关于查询词的结论 [[${stem(promoted.path)}]]`,
        '- 2026-01-02 关于查询词的标题式入口 [[标题式入口]]',
        '- 2026-01-03 原始素材不算入口 [[raw/scratch]]',
        `- 2026-01-04 旧结论也不算 [[${c.archiveDir}/old]]`,
        '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)

      const env = { signal: AbortSignal.timeout(30_000) }
      const search = tool(dir, 'zk_search')
      const out = await search.execute({ query: '查询词', limit: 10 }, env) as Record<string, unknown>
      expect((out.notes as Array<{ path: string }>).map((n) => n.path)).toEqual([plain.path])
      const points = out.entryPoints as Array<{
        entry: string; title: string; path: string; via: string; absPath: string; resolved: boolean
      }>
      // 路径式来源：本地读盘就能落地；标题式且不在结果集里：只给入口名（不为补一次路径再起进程）
      expect(points.map((p) => [p.path, p.via, p.resolved])).toEqual([
        [promoted.path, 'query', true],
        ['', 'query', false],
      ])
      expect(points[1]!.title).toBe('标题式入口')
      expect(fs.existsSync(points[0]!.absPath)).toBe(true)
      expect(search.output.render({ query: '查询词' }, out)[0].text).toContain('zk_walk 走进去')
      expect(undeclaredKeys(out, search.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      expect(search.output.render({ query: '查询词' }, out)[0].text).toContain('来源不必在本批结果里')

      // 零子进程：来源解析只读盘 / 只读 MEMORY
      await zk.resolveZk(c)
      execLib.execStats.calls = 0
      const direct = entryPointsLib.entryPointsOf(c, [{ title: plain.title, path: plain.path, absPath: plain.absPath, id: '' }], { query: '查询词' })
      expect(direct.points.map((p) => [p.path, p.resolved])).toEqual([[promoted.path, true], ['', false]])
      expect(execLib.execStats.calls).toBe(0)

      // 0 命中也不影响入口：查询词只出现在 MEMORY 里时，仍然给入口（这正是「索引」该干的事）
      const noHits = await search.execute({ query: '关于查询词', limit: 10 }, env) as Record<string, unknown>
      expect(noHits.count).toBe(0)
      expect((noHits.entryPoints as Array<{ via: string }>).map((p) => p.via)).toEqual(['query', 'query'])
      expect(search.output.render({ query: '关于查询词' }, noHits)[0].text)
        .toContain('MEMORY 里与查询相关的入口')

      // 没有 query 时只剩「结果集注解」语义（老行为不变）
      const noQuery = entryPointsLib.entryPointsOf(c, [{ title: plain.title, path: plain.path, absPath: plain.absPath, id: '' }])
      expect(noQuery.points).toEqual([])
    } finally {
      restore()
    }
  })

  it('R9 补：召回的入口状态走结构化字段 —— 正文含同名字符串不误判，预算放不下时仍列出', async () => {
    const { c, dir } = await setup('nb-recall-entry-state')
    try {
      const source = await zk.createNote(c, { title: '入口指向的来源', content: '正文没有那个词' })
      // 正文里故意写上 render 曾用来嗅探的字符串：它不能冒充「入口块已经在正文里」
      await zk.createNote(c, { title: '正文含标记', content: '查询词 入口（MEMORY 命中）' })
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# MEMORY', '',
        `- 2026-01-01 关于查询词的结论甲 → [[${stem(source.path)}]]`,
        '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)

      const env = { signal: AbortSignal.timeout(30_000) }
      const recall = tool(dir, 'zk_recall')
      const loose = await recall.execute({ query: '查询词', budget: 500, limit: 5 }, env) as Record<string, unknown>
      expect(loose.entryPointsInText).toBe(true)
      const blockWords = memory.countWords(String(loose.text).split('\n\n')[0]!)
      // 已经写进正文的入口，不在正文外重复一遍
      const renderedLoose = recall.output.render({ query: '查询词', budget: 500 }, loose)[0]!.text
      expect(renderedLoose.split('结论甲').length - 1).toBe(1)
      expect(undeclaredKeys(loose, recall.output.schema)).toEqual([])
      expect(lossyPaths(loose)).toEqual([])

      // 预算刚好不够放入口块：块被挤出去，而正文里那篇笔记带着「嗅探字符串」
      const tightBudget = blockWords - 1
      const tight = await recall.execute({ query: '查询词', budget: tightBudget, limit: 5 }, env) as Record<string, unknown>
      expect(tight.entryPointsInText).toBe(false)
      expect((tight.notes as Array<{ included: boolean }>).some((n) => n.included)).toBe(true)
      expect(String(tight.text)).toContain('入口（MEMORY 命中）')
      // 关键回归：正文里有这串字 ≠ 入口块在正文里 —— 入口行必须补回来，且只出现一次
      const renderedTight = recall.output.render({ query: '查询词', budget: tightBudget }, tight)[0]!.text
      expect(renderedTight).toContain('结论甲')
      expect(renderedTight.split('结论甲').length - 1).toBe(1)
      expect(undeclaredKeys(tight, recall.output.schema)).toEqual([])
      expect(lossyPaths(tight)).toEqual([])
    } finally {
      restore()
    }
  })

  it('CLI zk-kit recall：入口放不进预算时照样列出来，也不把「装不下」说成「没有匹配」', async () => {
    const { c, dir } = await setup('nb-recall-cli-entry')
    try {
      const source = await zk.createNote(c, { title: 'CLI 入口来源', content: '正文没有那个词' })
      await zk.createNote(c, { title: 'CLI 命中', content: '查询词的正文 '.repeat(40) })
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# MEMORY', '',
        `- 2026-01-01 关于查询词的结论 → [[${stem(source.path)}]]`,
        '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)

      const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 60_000 })

      // 小预算：命中 1 篇但装不下，入口块也放不进正文
      const tight = run('recall', '查询词', '--budget', '2', '--limit', '5')
      expect(tight.status).toBe(0)
      expect(tight.stdout).toContain('放不进')
      expect(tight.stdout).not.toContain('没有匹配的笔记')
      expect(tight.stdout).toContain('MEMORY 里与查询相关的入口')
      expect(tight.stdout).toContain(source.path)

      // 大预算：入口已经写进正文，不重复列
      const loose = run('recall', '查询词', '--budget', '500', '--limit', '5')
      expect(loose.status).toBe(0)
      expect(loose.stdout).toContain('入口（MEMORY 命中）')
      // 正文里已有一份；正文外不再补一份（入口行只出现一次）
      expect(loose.stdout.split('关于查询词的结论').length - 1).toBe(1)
    } finally {
      restore()
    }
  })

  it('死胡同：归档里的同名旧结论在检索结果里可见，带原因与替代结论；include_archived 不重复报', async () => {
    const { c, dir } = await setup('nb-counter')
    try {
      const live = await zk.createNote(c, { title: '记忆预算的算法', content: '现行结论正文' })
      fs.mkdirSync(path.join(dir, c.archiveDir), { recursive: true })
      fs.writeFileSync(path.join(dir, c.archiveDir, 'old-budget.md'), [
        '---', 'title: 记忆预算的算法（旧版）', 'status: superseded',
        'supersede-reason: 记忆预算改成按词算', `superseded-by: "[[${stem(live.path)}]]"`,
        '---', '', '旧正文', '',
      ].join('\n'), 'utf8')
      // 只在归档里出现过的另一条旧结论：用来测「0 命中 ≠ 从来没有」
      fs.writeFileSync(path.join(dir, c.archiveDir, 'old-formula.md'), [
        '---', 'title: 预算公式的旧写法', 'status: superseded',
        'supersede-reason: 公式换成词数口径', '---', '', '更旧的正文', '',
      ].join('\n'), 'utf8')
      await zk.indexNotebook(c)

      const env = { signal: AbortSignal.timeout(30_000) }
      const search = tool(dir, 'zk_search')
      const out = await search.execute({ query: '现行结论', limit: 10 }, env) as Record<string, unknown>
      const counters = out.counterEntries as Array<Record<string, unknown>>
      expect(counters).toHaveLength(1)
      expect(String(counters[0]!.reason)).toContain('按词算')
      expect(String(counters[0]!.supersededBy)).toContain(stem(live.path))
      expect(String(counters[0]!.path)).toBe(`${c.archiveDir}/old-budget.md`)
      expect(undeclaredKeys(out, search.output.schema)).toEqual([])
      expect(lossyPaths(out)).toEqual([])
      expect(search.output.render({ query: '现行结论' }, out)[0].text).toContain('归档里有同名旧结论')

      // 零子进程：探针只读归档文件
      await zk.resolveZk(c)
      execLib.execStats.calls = 0
      const probe = archiveProbe.archivedCounterparts(c, [{ title: live.title, path: live.path }])
      expect(probe.entries).toHaveLength(1)
      expect(execLib.execStats.calls).toBe(0)

      // 0 命中但归档里有：说清「没有」不等于「从来没有」
      const zero = await search.execute({ query: '预算公式的旧写法', limit: 10 }, env) as Record<string, unknown>
      expect(zero.count).toBe(0)
      const zeroCounters = zero.counterEntries as Array<Record<string, unknown>>
      expect(zeroCounters).toHaveLength(1)
      expect(String(zeroCounters[0]!.reason)).toContain('词数口径')
      expect(search.output.render({ query: '预算公式的旧写法' }, zero)[0].text).toContain('没有活笔记命中')

      // 显式 include_archived 时归档已经在结果里，不再重复提醒
      const query = tool(dir, 'zk_query')
      const withArch = await query.execute({ query: '现行结论', include_archived: true }, env) as Record<string, unknown>
      expect('counterEntries' in withArch).toBe(false)
      expect(undeclaredKeys(withArch, query.output.schema)).toEqual([])

      // 没有归档的库：一个字都不多
      const bare = await setup('nb-counter-bare')
      const bareOut = await tool(bare.dir, 'zk_search').execute({ query: '现行结论' }, env) as Record<string, unknown>
      expect('counterEntries' in bareOut).toBe(false)
    } finally {
      restore()
    }
  })

  it('本地聚合计数：zk_stats 能看到入口 / 一跳被用了没有；只存计数，不存查询词', async () => {
    const { c, dir } = await setup('nb-usage')
    try {
      const a = await zk.createNote(c, { title: '计数甲', content: '计数正文' })
      const b = await zk.createNote(c, { title: '计数乙', content: '计数正文' })
      await zk.linkNotes(c, a.path, b.path)
      await zk.indexNotebook(c)

      const env = { signal: AbortSignal.timeout(30_000) }
      await tool(dir, 'zk_walk').execute({ path: a.path }, env)
      await tool(dir, 'zk_search').execute({ query: '计数' }, env)

      const statsTool = tool(dir, 'zk_stats')
      const stats = await statsTool.execute({}, env) as Record<string, unknown>
      const usage = stats.usage as Record<string, number | string>
      expect(usage.walk).toBe(1)
      expect(usage.search).toBe(1)
      expect(usage.recall).toBe(0)
      expect(String(usage.since)).toMatch(/^\d{4}-\d{2}-\d{2}T/)
      expect(undeclaredKeys(stats, statsTool.output.schema)).toEqual([])
      expect(lossyPaths(stats)).toEqual([])
      expect(statsTool.output.render({}, stats)[0].text).toContain('入口 / 一跳：walk 1 次')

      // 隐私：文件里只有键与数字，没有查询词 / 路径
      const raw = fs.readFileSync(path.join(dir, '.zk', 'dsh-usage.json'), 'utf8')
      expect(raw).not.toContain('计数')
      expect(raw).not.toContain(a.path)
      expect(JSON.parse(raw).counts).toEqual({ walk: 1, search: 1 })

      // 计数读不到 / 写不进去都不该影响工具：把文件弄坏，下一次照样能检索
      fs.writeFileSync(path.join(dir, '.zk', 'dsh-usage.json'), '{坏掉的', 'utf8')
      expect(usageLib.readUsage(c).counts).toEqual({})
      const stillWorks = await tool(dir, 'zk_search').execute({ query: '计数' }, env) as Record<string, unknown>
      expect(Number(stillWorks.count)).toBe(2)
    } finally {
      restore()
    }
  })
})

describe('围栏代码块：全项目统一口径', () => {
  test('fenceMarker / fenceMask：认 ``` 与 ~~~、长度与闭合都要对，块里带 info 的 ```js 不闭合', () => {
    expect(fenceLib.fenceMarker('```ts')).toEqual({ char: '`', len: 3, info: 'ts' })
    expect(fenceLib.fenceMarker('~~~~ python')).toEqual({ char: '~', len: 4, info: 'python' })
    expect(fenceLib.fenceMarker('    ```')).toBeNull() // 4 空格缩进不是围栏
    expect(fenceLib.fenceMarker('普通文本 `x`')).toBeNull()
    const lines = ['正文', '```js', 'const x = 1', '```js', '```', '收尾']
    expect(fenceLib.fenceMask(lines)).toEqual([false, true, true, true, true, false])
    expect(fenceLib.withoutFences(lines.join('\n'))).toBe('正文\n收尾')
  })

  test('只读视图：~~~ 与 4 反引号也渲染成代码块，块内标记不生效', () => {
    const tilde = readonlyHtml.renderMarkdown('前\n\n~~~\n[[x]] **y**\n~~~\n\n后')
    expect(tilde).toContain('<pre><code>[[x]] **y**</code></pre>')
    expect(tilde).not.toContain('wikilink')
    expect(tilde).not.toContain('<strong>')
    expect(tilde).toContain('<p>后</p>')

    // 4 反引号用来包住含 ``` 的代码：语言标记按围栏长度取，块里的 ``` 不提前闭合
    const quad = readonlyHtml.renderMarkdown('````js\n```\nconst x = [[n]]\n````\n尾巴')
    expect(quad).toContain('<pre><code class="language-js">```\nconst x = [[n]]</code></pre>')
    expect(quad).toContain('<p>尾巴</p>')
    expect(quad).not.toContain('<strong>')

    // 不同字符的围栏不能互相闭合
    const mixed = readonlyHtml.renderMarkdown('~~~\n```\n~~~\n尾')
    expect(mixed).toContain('<pre><code>```</code></pre>')
    expect(mixed).toContain('<p>尾</p>')
  })

  test('时间轴 / 双链上下文 / 记忆切分：~~~ 围栏同样遮住', () => {
    expect(timelineLib.timelineIssues('## Events\n~~~\n## 12:00\n### 13:00\n~~~\n### 09:00\n正文', 'auto')).toEqual([])

    const md = ['## 甲', '~~~', '[[notes/x]]', '~~~', '## 乙', '- 见 [[notes/x]] 因为预算按词算'].join('\n')
    expect(edgeContext.linkContextOf(md, { title: 'X', path: 'notes/x.md' }, 'seed.md')?.section).toBe('乙')

    const entries = memoryFormat.splitMemoryEntries('# 记忆\n\n- 真条目\n~~~\n- 代码里的假条目 [[notes/x]]\n~~~\n- 另一条真条目\n')
    expect(entries).toHaveLength(2)
    const debt = memoryFormat.memoryFormatDebt('# 记忆\n\n- 有来源 [[notes/a]]\n- 没来源\n~~~\n[[notes/b]] 是示例\n~~~\n')
    expect(debt.total).toBe(2)
    expect(debt.unlinked).toBe(1) // 示例链接不算「有来源」
    const stripped = memoryFormat.stripRetiredEntries('# 记忆\n\n~~~\n- [superseded 2026-01-01] 示例\n~~~\n- 活条目\n')
    expect(stripped.count).toBe(0) // 围栏里的退役标记是示例，不删
    expect(stripped.body).toContain('- [superseded 2026-01-01] 示例')
  })

  test('记忆层体检：代码块里的 [[…]] 不算来源链接', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-fence-lint-'))
    try {
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# 记忆', '', '- 真的缺失 [[notes/a]]', '~~~', '- 示例 [[notes/b]]', '~~~', '',
      ].join('\n'))
      const c = store.normalizeConfig({ notebook: dir })
      const bucket = lintLib.memoryLinkIssues(c, [])
      expect(bucket.links).toBe(1)
      expect(bucket.items.map((i) => i.link)).toEqual(['notes/a'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('检索入口：代码块里的 [[…]] 不产生入口', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-fence-entry-'))
    try {
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
        '# 记忆', '', '- 真入口 [[notes/a]]', '~~~', '- 示例 [[notes/b]]', '~~~', '',
      ].join('\n'))
      const c = store.normalizeConfig({ notebook: dir })
      const entries = entryPointsLib.liveMemoryEntries(c)
      expect(entries).toHaveLength(1)
      expect(entries[0]?.targets).toEqual(['notes/a'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('dream：代码块里的 [[…]] 不算已晋升、也不触发退役候选', async () => {
    const dir = path.join(home, 'nb-fence-dream')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const a = await zk.createNote(c, { title: '围栏测试结论', dir: 'notes/concepts', content: '正文 #fence' })
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), [
      '# 记忆', '',
      `- 结论（2026-01-01）[[${a.path}]]`,
      '~~~', '- 示例 [[notes/根本没有]]', '~~~', '',
    ].join('\n'))
    const dream = await dreamLib.dreamNotebook(c, { days: 7 })
    expect(dream.alreadyPromoted.map((n) => n.path)).toContain(a.path) // 真链接照旧算已晋升
    expect(dream.retireCandidates.map((r) => r.entry).some((e) => e.includes('根本没有'))).toBe(false)
  })

  it('改名重写链接：代码块里的示例链接不动', async () => {
    const dir = path.join(home, 'nb-fence-rename')
    const c = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(c)
    const target = await zk.createNote(c, { title: '围栏改名目标', dir: 'notes/concepts', content: '目标正文' })
    const stem = path.basename(target.path, '.md')
    const source = await zk.createNote(c, { title: '围栏引用来源', dir: 'notes/concepts', content: '来源正文' })
    fs.appendFileSync(source.absPath, `\n见 [[${stem}]]\n\n~~~\n示例 [[${stem}]] 不该被重写\n~~~\n`)
    const done = await zk.renameNote(c, { path: target.path, to: 'notes/patterns/围栏改名之后.md', dryRun: false })
    expect(done.performed).toBe(true)
    const text = fs.readFileSync(source.absPath, 'utf8')
    expect(text).toContain('[[notes/patterns/围栏改名之后]]')
    expect(text).toContain(`示例 [[${stem}]] 不该被重写`)
  })
})

describe('zk_memory_write', () => {
  const dir = path.join(home, 'nb-memory-write')
  const memFile = path.join(dir, 'MEMORY.md')
  const userFile = path.join(dir, 'USER.md')
  const dreamsFile = path.join(dir, 'DREAMS.md')
  const sourcePath = 'notes/来源笔记.md'
  const entry = '- **先量后改。** 2026-11-12（来源：[[来源笔记]]）'
  const memBody = '# MEMORY\n\n## 结论\n\n- **旧结论。** 2026-10-01（来源：[[来源笔记]]）\n'
  const index = () => wikilinkLib.wikiIndex([{ title: '来源笔记', path: sourcePath }])
  const c = (budget = 300) => store.normalizeConfig({ notebook: dir, archiveDir: 'archive', memoryBudgetWords: budget })
  const call = (over: Partial<Parameters<typeof memoryWriteLib.writeMemory>[1]> = {}) =>
    memoryWriteLib.writeMemory(c(), {
      target: 'MEMORY', action: 'add', entry, dryRun: true, index: index(), indexComplete: true, ...over,
    })

  beforeEach(() => {
    fs.mkdirSync(path.join(dir, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(dir, sourcePath), '# 来源笔记\n\n正文\n', 'utf8')
    fs.writeFileSync(memFile, memBody, 'utf8')
    for (const f of [userFile, dreamsFile]) { try { fs.rmSync(f) } catch { /* 不存在 */ } }
  })

  it('默认预演：机械门都过，但一个文件都不动', () => {
    const r = call()
    expect(r.accepted).toBe(true)
    expect(r.performed).toBe(false)
    expect(r.source).toBe(sourcePath)
    expect(r.diff).toContain('先量后改')
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
    expect(fs.existsSync(dreamsFile)).toBe(false)
  })

  it('格式硬门：没日期 / 没来源 / 不是列表项都拒，且不写盘', () => {
    const bad = [
      '- 没有日期也没有来源',
      '- 2026-11-12 没有来源',
      '一句话不是列表项 2026-11-12（来源：[[来源笔记]]）',
    ]
    const codes = ['missing-date', 'missing-source', 'invalid-entry']
    for (let i = 0; i < bad.length; i++) {
      const r = call({ entry: bad[i] })
      expect(r.accepted).toBe(false)
      expect(r.rejection).toBe(codes[i])
      expect(r.performed).toBe(false)
    }
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
  })

  it('[[来源]] 不是活笔记时拒绝；索引没扫全只放路径式来源过', () => {
    const missing = call({ entry: '- **结论。** 2026-11-12（来源：[[根本没有]]）' })
    expect(missing.rejection).toBe('source-not-live')

    const titleOnly = call({ indexComplete: false })
    expect(titleOnly.rejection).toBe('index-incomplete')

    const pathStyle = call({
      entry: `- **结论。** 2026-11-12（来源：[[${sourcePath}]]）`,
      indexComplete: false,
    })
    expect(pathStyle.accepted).toBe(true)
    expect(pathStyle.source).toBe(sourcePath)
  })

  it('超预算返回结构化错误 + dropCandidates，不静默截断', () => {
    const long = '- ' + '很长的新结论 '.repeat(20) + '2026-11-12（来源：[[来源笔记]]）'
    const r = memoryWriteLib.writeMemory(c(20), {
      target: 'MEMORY', action: 'add', entry: long, dryRun: true, index: index(), indexComplete: true,
    })
    expect(r.rejection).toBe('over-budget')
    expect(r.wouldTruncate).toBe(true)
    expect(r.needToFree).toBeGreaterThan(0)
    expect(r.dropCandidates.length).toBeGreaterThan(0)
    expect(r.performed).toBe(false)
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
  })

  it('真写：追加到末尾、pre-image 与 diff 进 DREAMS.md', () => {
    const r = call({ dryRun: false })
    expect(r.performed).toBe(true)
    expect(r.afterWords).toBeGreaterThan(r.beforeWords)
    expect(fs.readFileSync(memFile, 'utf8')).toContain('先量后改')
    const dreams = fs.readFileSync(dreamsFile, 'utf8')
    expect(dreams).toContain('pre-image')
    expect(dreams).toContain(r.diff)
    expect(dreams).toContain('旧结论')
  })

  it('并发：expect_stamp 不符放弃，带对的 stamp 才写', () => {
    const preview = call()
    expect(call({ dryRun: false, expectStamp: 'bogus' }).rejection).toBe('stale-stamp')
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
    const ok = call({ dryRun: false, expectStamp: preview.stamp })
    expect(ok.performed).toBe(true)
  })

  it('retire 不做容量门；add 收退役标记被拒', () => {
    const retire = '- [superseded 2026-11-12] 旧结论 → [[来源笔记]]'
    const low = memoryWriteLib.writeMemory(c(1), {
      target: 'MEMORY', action: 'retire', entry: retire, dryRun: true, index: index(), indexComplete: true,
    })
    expect(low.accepted).toBe(true)
    expect(low.extraWords).toBe(0)
    expect(call({ action: 'add', entry: retire }).rejection).toBe('invalid-add')
    expect(call({ action: 'retire', entry }).rejection).toBe('invalid-retire')
  })

  it('USER.md 也能写；target 落在正确的文件上', () => {
    const r = call({ target: 'USER', dryRun: false })
    expect(r.performed).toBe(true)
    expect(r.target).toBe('USER.md')
    expect(fs.readFileSync(userFile, 'utf8')).toContain('先量后改')
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
  })

  it('工具注册：zk_memory_write，参数枚举拒坏输入', () => {
    const defs = toolsFeature.buildTools()
    const tool = defs.find((d) => d.name === 'zk_memory_write')!
    expect(tool).toBeTruthy()
    expect(toolLib.validateArgs(tool.parameters, { entry, target: 'AGENTS' }).length).toBe(1)
    expect(toolLib.validateArgs(tool.parameters, { entry, action: 'replace' }).length).toBe(1)
    const rendered = tool.output.render({ entry }, call() as unknown as Record<string, unknown>)
    expect(rendered.map((b) => b.text).join('\n')).toContain('预演通过')
  })

  it('非法 target / action 给结构化拒绝，不抛也不写盘', () => {
    const badTarget = call({ target: 'AGENTS' as never })
    expect(badTarget.rejection).toBe('invalid-target')
    expect(badTarget.performed).toBe(false)
    expect(badTarget.target).toBe('MEMORY.md') // 兜底，不让输出 schema 拿到脏值
    const badAction = call({ action: 'replace' as never })
    expect(badAction.rejection).toBe('invalid-action')
    expect(badAction.action).toBe('add')
    expect(badAction.performed).toBe(false)
    expect(fs.readFileSync(memFile, 'utf8')).toBe(memBody)
  })

  it('真写时笔记本目录不存在 → 结构化拒绝，不裸抛 ENOENT、也不顺手建库', () => {
    const missingDir = path.join(home, 'nb-memory-write-missing')
    fs.rmSync(missingDir, { recursive: true, force: true })
    const cfg = store.normalizeConfig({ notebook: missingDir, archiveDir: 'archive', memoryBudgetWords: 300 })
    const r = memoryWriteLib.writeMemory(cfg, {
      target: 'MEMORY', action: 'add', entry, dryRun: false, index: index(), indexComplete: true,
    })
    expect(r.rejection).toBe('no-notebook')
    expect(r.performed).toBe(false)
    expect(fs.existsSync(missingDir)).toBe(false)
  })

  it('DREAMS.md 审计行不被 [[来源]] 里的换行注入', () => {
    // WIKI_LINK 的 [^\]|#]+ 允许换行；造一个「标题式来源含换行但仍解析到活笔记」的索引，
    // 让真写走到 appendDreams，验证审计流不会多出一行调用方给的 Markdown。
    const injected = '来源笔记\n  - 伪装行'
    const idx = wikilinkLib.wikiIndex([{ title: injected, path: sourcePath }])
    const r = memoryWriteLib.writeMemory(c(), {
      target: 'MEMORY', action: 'add', dryRun: false, indexComplete: true, index: idx,
      entry: `- **注入测试。** 2026-11-12（来源：[[${injected}]]）`,
    })
    expect(r.performed).toBe(true)
    const dreams = fs.readFileSync(dreamsFile, 'utf8')
    expect(dreams).toContain('伪装行') // 信息仍在，只是不能另起一行
    expect(dreams).not.toMatch(/^\s*- 伪装行/m)
  })
})

describe('`## Summary` 读回成字段', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const write = (c: ReturnType<typeof store.config>, file: string, body: string): void => {
    const dir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file), body, 'utf8')
  }
  const head = '---\ntitle: 有摘要的笔记\nstatus: active\ntype: concept\n---\n\n'
  const withSummary = head + '# 有摘要的笔记\n\n## Summary\n\n这是给它的一句话摘要。\n\n## Content\n\n独有关键词 记忆预算。\n'
  const noSummary = head.replace('有摘要的笔记', '老笔记没有摘要') + '# 老笔记没有摘要\n\n独有关键词 记忆预算。\n'

  test('summarizeContent：frontmatter 优先 / ## Summary 首段 / 中文标题 / 无则空串 / 代码块不算 / ≤240 字', () => {
    expect(zk.summarizeContent('---\nsummary: 元信息摘要\n---\n\n# T\n\n## Summary\n\n不该用这节。\n')).toBe('元信息摘要')
    expect(zk.summarizeContent('# T\n\n## Summary\n\n一句话。\n第二句。\n\n## Content\n\n正文。\n')).toBe('一句话。 第二句。')
    expect(zk.summarizeContent('# T\n\n## 摘要\n\n中文标题也认。\n')).toBe('中文标题也认。')
    expect(zk.summarizeContent('# T\n\n只有正文。\n')).toBe('')
    expect(zk.summarizeContent('# T\n\n```\n## Summary\n\n代码块里的假节。\n```\n')).toBe('')
    expect(zk.summarizeContent('# T\n\n## Summary\n\n' + '很'.repeat(300) + '\n').length).toBe(240)
  })

  it('检索结果带非空 summary；无 Summary 的老笔记为空串且其余字段不变；lead 仍是 H1', async () => {
    const { c } = await setup('nb-156-summary')
    try {
      write(c, 'with-summary.md', withSummary)
      write(c, 'no-summary.md', noSummary)
      await zk.indexNotebook(c)
      const r = await zk.searchNotesDetailed(c, { query: '独有关键词', limit: 10 })
      const a = r.notes.find((n) => n.path.includes('with-summary.md'))
      const b = r.notes.find((n) => n.path.includes('no-summary.md'))
      expect(a?.summary).toBe('这是给它的一句话摘要。')
      expect(b?.summary).toBe('')
      expect(a?.lead).toContain('有摘要的笔记')
      expect(b?.lead).toContain('老笔记没有摘要')
      expect(a?.title).toBeTruthy()
      expect(a?.words).toBeGreaterThan(0)
    } finally {
      restore()
    }
  })

  it('attachSummaries 跳过已带 summary 的行（不重复读盘）', async () => {
    const { c } = await setup('nb-156-attach')
    try {
      write(c, 'a.md', withSummary)
      await zk.indexNotebook(c)
      const r = await zk.searchNotesDetailed(c, { query: '独有关键词', limit: 10 })
      const first = r.notes[0]!
      expect(first.summary).toBe('这是给它的一句话摘要。')
      // 改盘上的摘要：若 attachSummaries 重复读盘就会拿到「摘要 B」
      write(c, 'a.md', withSummary.replace('这是给它的一句话摘要。', '摘要 B。'))
      const again = zk.attachSummaries(c, [first])
      expect(again[0]!.summary).toBe('这是给它的一句话摘要。')
    } finally {
      restore()
    }
  })

  it('三工具 notes[].summary 进 schema；zk_recall 的装配文本用摘要而不是只有标题', async () => {
    const { c, dir } = await setup('nb-156-tools')
    try {
      write(c, 'a.md', withSummary)
      await zk.indexNotebook(c)
      const env = { signal: AbortSignal.timeout(30_000) }
      const defs = toolsFeature.buildTools(() => dir)
      for (const name of ['zk_search', 'zk_query', 'zk_recall'] as const) {
        const tool = defs.find((d) => d.name === name)!
        const out = await tool.execute({ query: '独有关键词' }, env) as Record<string, unknown>
        expect(undeclaredKeys(out, tool.output.schema)).toEqual([])
        const notes = out.notes as Array<Record<string, unknown>>
        expect(notes[0]!.summary).toBe('这是给它的一句话摘要。')
      }
      const r = await recallLib.assembleRecall(c, { query: '独有关键词', budget: 500 })
      expect(r.text).toContain('这是给它的一句话摘要。')
      expect(r.notes[0]!.summary).toBe('这是给它的一句话摘要。')
      expect(r.notes[0]!.included).toBe(true)
    } finally {
      restore()
    }
  })
})

describe('召回信号 sidecar', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false, recallSignal: false,
  }
  const setup = async (name: string, recallSignal = false) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false, recallSignal,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const write = (c: ReturnType<typeof store.config>, file: string, body: string): void => {
    const dir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file), body, 'utf8')
  }
  const note = (title: string, date: string, body = '独有关键词 记忆预算。\n') =>
    `---\ntitle: ${title}\ndate: ${date}\ntype: concept\nstatus: active\n---\n\n# ${title}\n\n${body}`
  const writeSignal = (c: ReturnType<typeof store.config>, byPath: Record<string, unknown>): void => {
    const dir = path.join(c.notebook, '.zk')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'dsh-recall.json'),
      JSON.stringify({ version: 1, since: '2026-11-01T00:00:00.000Z', byPath }), 'utf8')
  }

  it('默认关：bumpRecall 零写入，readRecallSignal 返回空信号', async () => {
    const { c, dir } = await setup('nb-152-off')
    try {
      recallSignalLib.bumpRecall(c, [{ path: 'notes/a.md', title: '甲' }], 'search')
      expect(fs.existsSync(path.join(dir, '.zk', 'dsh-recall.json'))).toBe(false)
      expect(recallSignalLib.hasRecallSignal(recallSignalLib.readRecallSignal(c))).toBe(false)
    } finally { restore() }
  })

  it('打开后落盘：不含查询词 / 正文，按 path 去重，日期与 queryKinds 累积', async () => {
    const { c, dir } = await setup('nb-152-write', true)
    try {
      recallSignalLib.bumpRecall(c, [
        { path: 'notes/a.md', title: '甲' }, { path: 'notes/a.md', title: '甲' },
      ], 'search')
      recallSignalLib.bumpRecall(c, [{ path: 'notes/a.md', title: '甲' }], 'query')
      const raw = fs.readFileSync(path.join(dir, '.zk', 'dsh-recall.json'), 'utf8')
      expect(raw).not.toContain('独有关键词')
      expect(raw).not.toContain('这是正文')
      const s = recallSignalLib.readRecallSignal(c)
      expect(s.byPath['notes/a.md']?.count).toBe(2)
      expect([...(s.byPath['notes/a.md']?.queryKinds ?? [])].sort()).toEqual(['query', 'search'])
      expect(s.byPath['notes/a.md']?.days.length).toBe(1)
      expect(s.byPath['notes/a.md']?.title).toBe('甲')
    } finally { restore() }
  })

  it('sidecar 坏了静默降级为空信号，不抛错', async () => {
    const { c, dir } = await setup('nb-152-broken', true)
    try {
      fs.mkdirSync(path.join(dir, '.zk'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.zk', 'dsh-recall.json'), '{ broken', 'utf8')
      expect(recallSignalLib.hasRecallSignal(recallSignalLib.readRecallSignal(c))).toBe(false)
      expect(() => recallSignalLib.bumpRecall(c, [{ path: 'notes/a.md' }], 'search')).not.toThrow()
    } finally { restore() }
  })

  it('默认关 / 开关打开但空 sidecar：zk_dream 不出现任何 15.2 新键', async () => {
    const { c, dir } = await setup('nb-152-baseline')
    try {
      write(c, 'a.md', note('甲', '2026-11-01'))
      await zk.indexNotebook(c)
      const now = new Date('2026-11-12T00:00:00Z')
      const off = await dreamLib.dreamNotebook(c, { now })
      expect('auditSamples' in off).toBe(false)
      expect(off.topCited.every((x) => !('recallDays' in x))).toBe(true)
      // 打开开关但不写 sidecar：仍是空信号，输出结构逐字节不变
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
        defaultTags: [], aliasTools: false, recallSignal: true,
      })
      const on = await dreamLib.dreamNotebook(store.config(), { now })
      expect('auditSamples' in on).toBe(false)
      expect(on.topCited.every((x) => !('recallDays' in x))).toBe(true)
      expect(JSON.stringify(on)).toBe(JSON.stringify(off))
    } finally { restore() }
  })

  it('信号生效：召回过的笔记进 topCited、其 MEMORY 条目受退役保护、出现审计抽样', async () => {
    const { c } = await setup('nb-152-signal', true)
    try {
      const now = new Date('2026-11-12T00:00:00Z')
      write(c, 'a.md', note('甲', '2020-01-01'))
      write(c, 'b.md', note('乙', '2020-01-01', '独有关键词 记忆预算。\n\n参见 [[a]]\n'))
      fs.writeFileSync(path.join(c.notebook, 'MEMORY.md'),
        '# 记忆\n\n- 2026-01-01 旧结论甲 [[甲]]\n- 2026-01-01 旧结论乙 [[乙]]\n')
      await zk.indexNotebook(c)
      const before = await dreamLib.dreamNotebook(c, { now })
      expect(before.retireCandidates.length).toBeGreaterThanOrEqual(1)
      writeSignal(c, {
        'notes/a.md': { count: 5, last: '2026-11-11', days: ['2026-11-10', '2026-11-11'], queryKinds: ['search', 'recall'], title: '甲' },
      })
      const after = await dreamLib.dreamNotebook(c, { now })
      expect(after.auditSamples).toBeDefined()
      expect(after.topCited.some((x) => x.path.includes('a.md') && x.recallDays === 2 && x.recallKinds === 2)).toBe(true)
      expect(after.retireCandidates.some((r) => r.entry.includes('[[甲]]'))).toBe(false)
    } finally { restore() }
  })

  it('同日 MEMORY 条目按最后召回时间决胜；无信号仍是「按位置决胜」', async () => {
    const { c } = await setup('nb-152-tie', true)
    try {
      fs.writeFileSync(path.join(c.notebook, 'MEMORY.md'),
        '# 记忆\n\n- 2026-01-01 甲结论 [[甲]]\n- 2026-01-01 乙结论 [[乙]]\n')
      expect(memory.memoryCapacity(c).suggestion).toContain('按位置决胜')
      writeSignal(c, {
        'notes/a.md': { count: 1, last: '2026-02-01', days: ['2026-02-01'], queryKinds: ['search'], title: '甲' },
        'notes/b.md': { count: 1, last: '2026-11-11', days: ['2026-11-11'], queryKinds: ['search'], title: '乙' },
      })
      const after = memory.memoryCapacity(c)
      expect(after.suggestion).toContain('按最后召回时间决胜')
      expect(after.dropCandidates[0]?.title).toContain('甲结论')
    } finally { restore() }
  })

  it('M4 对账：信号开启时 dropCandidates 与实际丢弃顺序逐条一致（旧召回先丢）', async () => {
    const { c } = await setup('nb-152-m4-reconcile', true)
    try {
      const long = '这一条结论的正文足够长，用来把预算撑爆。'.repeat(6)
      // 四条同日、最后召回时间各不相同的长条目：预告（dropCandidates）与实际截断
      // 必须丢同一条 —— 这是 M4 之前两套决胜并存时对不上账的地方。
      // 条目加长是为了让预算真的截得动（headroom 只剩 40 词时 6 词的条目丢一条也不够）。
      fs.writeFileSync(path.join(c.notebook, 'MEMORY.md'),
        '# 记忆\n\n'
        + `- 2026-01-01 甲结论 [[甲]] ${long}\n`
        + `- 2026-01-01 乙结论 [[乙]] ${long}\n`
        + `- 2026-01-01 丙结论 [[丙]] ${long}\n`
        + `- 2026-01-01 丁结论 [[丁]] ${long}\n`)
      // 甲 11-01 最先丢，乙 11-02，丙 11-03，丁 11-11（最近召回，最后才丢）
      writeSignal(c, {
        'notes/a.md': { count: 1, last: '2026-11-01', days: ['2026-11-01'], queryKinds: ['search'], title: '甲' },
        'notes/b.md': { count: 1, last: '2026-11-02', days: ['2026-11-02'], queryKinds: ['search'], title: '乙' },
        'notes/c.md': { count: 1, last: '2026-11-03', days: ['2026-11-03'], queryKinds: ['search'], title: '丙' },
        'notes/d.md': { count: 1, last: '2026-11-11', days: ['2026-11-11'], queryKinds: ['search'], title: '丁' },
      })
      const capacity = memory.memoryCapacity(c)
      expect(capacity.suggestion).toContain('按最后召回时间决胜')
      const predicted = capacity.dropCandidates.map((d) => d.title)
      expect(predicted[0]).toContain('甲结论')
      expect(predicted[1]).toContain('乙结论')
      expect(predicted[2]).toContain('丙结论')
      expect(predicted[3]).toContain('丁结论')

      // 实际丢弃：截断一直丢到装得下为止，留下的永远是预告顺序的**后缀**。
      // 把预算压到「最多放一条」，丢的必须是预告里的前三条（甲 / 乙 / 丙），
      // 留下最后召回最近的丁 —— 按位置决胜留下的会是排最前的甲，正好反过来。
      // MEMORY.md 本身不动：纯读，落盘内容一个字不变。
      const onDisk = fs.readFileSync(path.join(c.notebook, 'MEMORY.md'), 'utf8')
      // 被丢的条目本来就会以标题形式进「未注入的段落」目录，所以「谁还在正文里」
      // 只能对注入正文判 —— 对整段 text 判 not.toContain 等于要求目录也一起消失。
      const bodyOf = (text: string): string => text.split('## 未注入的段落')[0] ?? text
      const budget1 = capacity.dropCandidates[0]!.words + capacity.dropCandidates[1]!.words + 1
      const truncated = memory.buildMemoryPayload({ ...c, memoryBudgetWords: budget1 })
      expect(truncated.truncatedWords).toBeGreaterThan(0)
      const kept = bodyOf(truncated.text)
      expect(kept).not.toContain('甲结论')
      expect(kept).not.toContain('乙结论')
      expect(kept).not.toContain('丙结论')
      expect(kept).toContain('丁结论')
      expect(onDisk).toContain('甲结论')

      // 再松一档（多放两条）：丢的是甲乙，留下丙丁 —— 与预告的前两位对上。
      const roomier = memory.buildMemoryPayload({ ...c, memoryBudgetWords: budget1 + capacity.dropCandidates[2]!.words + 1 })
      expect(roomier.truncatedWords).toBeGreaterThan(0)
      const keptLater = bodyOf(roomier.text)
      expect(keptLater).not.toContain('甲结论')
      expect(keptLater).not.toContain('乙结论')
      expect(keptLater).toContain('丙结论')
      expect(keptLater).toContain('丁结论')
    } finally { restore() }
  })

  it('默认关 / 打开开关但空 sidecar：注入载荷与 zk_context 的 suggestion 逐字节一致', async () => {
    const { c, dir } = await setup('nb-152-byte')
    try {
      fs.writeFileSync(path.join(c.notebook, 'MEMORY.md'),
        '# 记忆\n\n- 2026-01-01 甲结论 [[甲]]\n- 2026-01-01 乙结论 [[乙]]\n')
      const payloadBefore = memory.buildMemoryPayload(c)
      const suggestionBefore = memory.memoryCapacity(c).suggestion
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
        defaultTags: [], aliasTools: false, recallSignal: true,
      })
      const on = store.config()
      expect(JSON.stringify(memory.buildMemoryPayload(on))).toBe(JSON.stringify(payloadBefore))
      expect(memory.memoryCapacity(on).suggestion).toBe(suggestionBefore)
    } finally { restore() }
  })

  it('稳态缓存：2k 篇 sidecar 下 lastRecallOf 结果确定、重复调用一致，空信号仍为空', async () => {
    const { c } = await setup('nb-152-cache', true)
    try {
      const byPath: Record<string, unknown> = {}
      for (let i = 0; i < 2000; i++) {
        byPath[`notes/n${i}.md`] = {
          count: 1, last: `2026-11-${String((i % 12) + 1).padStart(2, '0')}`,
          days: ['2026-11-10'], queryKinds: ['search'], title: `笔记 ${i}`,
        }
      }
      writeSignal(c, byPath)
      const s = recallSignalLib.readRecallSignal(c)
      expect(recallSignalLib.hasRecallSignal(s)).toBe(true)
      const entry = '- 2026-11-12 结论（来源：[[notes/n0.md]]）'
      const first = recallSignalLib.lastRecallOf(s, entry)
      expect(first).toBe('2026-11-01')
      // lookup / 结果缓存命中后不能改变结果（排序比较器会反复调同一个 entry）
      for (let i = 0; i < 50; i++) expect(recallSignalLib.lastRecallOf(s, entry)).toBe(first)
      // 标题式来源靠 lookup 里的 title 键关联
      expect(recallSignalLib.lastRecallOf(s, '- 2026-11-12（来源：[[笔记 5]]）')).toBe('2026-11-06')
      // 空信号：hasRecallSignal 与 lastRecallOf 都保持老口径
      const off = store.normalizeConfig({ notebook: path.join(home, 'nb-152-cache-off'), recallSignal: false })
      const emptySignal = recallSignalLib.readRecallSignal(off)
      expect(recallSignalLib.hasRecallSignal(emptySignal)).toBe(false)
      expect(recallSignalLib.lastRecallOf(emptySignal, entry)).toBe('')
    } finally { restore() }
  })
})

describe('依据回对（evidence）：把真值地址摆到结论旁边', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false, recallSignal: false,
  }
  const setup = async (name: string) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false, recallSignal: false,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const put = (c: ReturnType<typeof store.config>, rel: string, body: string): void => {
    const abs = path.join(c.notebook, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, body, 'utf8')
  }
  const note = (title: string, body: string): string =>
    `---\ntitle: ${title}\ndate: 2026-11-13\ntype: concept\nstatus: active\n---\n\n# ${title}\n\n${body}`

  // 纯解析，不需要 zk：围栏 / frontmatter / 别名小节 / 有界截断都在这一层锁住
  test('noteEvidenceOf：只认出处小节，frontmatter 与围栏代码块都不算', () => {
    const content = [
      '---', 'title: 甲', 'date: 2026-11-13', '---', '', '# 甲', '',
      '## Summary', '这是压缩后的判断，不是出处。', '',
      '## 出处',
      '- 原文：https://example.com/a （2026-11-06）',
      '- [[notes/sources/原始材料]]——第 7 页的图',
      '- 「月见山在我后面」这句是当时的原话', '',
      '```', '- 围栏里的假出处：https://example.com/fake [[notes/假]]', '```', '',
      '## Links', '- [[notes/别的小节]]',
    ].join('\n')
    const ev = evidenceLib.noteEvidenceOf(content)
    expect(ev.urls).toEqual(['https://example.com/a'])
    expect(ev.links).toContain('notes/sources/原始材料')
    expect(ev.quotes.some((q) => q.includes('月见山在我后面'))).toBe(true)
    expect(ev.quotes.some((q) => q.includes('fake'))).toBe(false)
    expect(ev.quotes.some((q) => q.includes('压缩后的判断'))).toBe(false)
    expect(ev.links.some((l) => l.includes('别的小节'))).toBe(false)
  })

  test('noteEvidenceOf：紧贴的左括号不吞进 URL', () => {
    const content = [
      '## 出处',
      '- https://example.com/a（2026-11-07）',
      '- https://example.com/b【2026】',
      '- 另一处：https://example.com/c（补充说明）',
    ].join('\n')
    const ev = evidenceLib.noteEvidenceOf(content)
    expect(ev.urls).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
    ])
  })

  test('noteEvidenceOf：无出处小节返回空；Quotes / References 别名同样认；三项都有界', () => {
    expect(evidenceLib.noteEvidenceOf('# 甲\n\n正文一段。')).toEqual({ quotes: [], urls: [], links: [] })
    const many = [
      '## Quotes',
      ...Array.from({ length: 20 }, (_, i) => `- 引文 ${i} https://e.com/${i} [[notes/s${i}]]`),
      '## References',
      '- 另一处 https://e.com/ref',
    ].join('\n')
    const ev = evidenceLib.noteEvidenceOf(many)
    expect(ev.quotes.length).toBe(evidenceLib.MAX_EVIDENCE_QUOTES)
    expect(ev.urls.length).toBe(evidenceLib.MAX_EVIDENCE_URLS)
    expect(ev.links.length).toBe(evidenceLib.MAX_EVIDENCE_LINKS)
  })

  it('dream：结论 → 来源 → 出处的出处（两跳）、raw/ 原话、缺口显式记账', async () => {
    const { c } = await setup('nb-evidence-chain')
    try {
      put(c, 'notes/concepts/甲.md', note('结论甲', [
        '## Summary', '压缩后的判断。', '',
        '## 出处',
        '- 原文：https://example.com/source-a （2026-11-06）',
        '- [[notes/sources/原始材料]]——第 7 页的图', '',
        '## Links', '- [[notes/concepts/乙]]',
      ].join('\n')))
      put(c, 'notes/sources/原始材料.md', note('原始材料', [
        '## Summary', '来源笔记。', '',
        '## 出处',
        '- 原文：https://example.com/original',
        '- 「月见山在我后面」这句是当时的原话',
      ].join('\n')))
      put(c, 'notes/concepts/乙.md', note('结论乙', [
        '## Summary', '没有出处小节的结论。', '',
        '## Links', '- [[notes/concepts/甲]]',
      ].join('\n')))
      put(c, 'raw/原始记录.md', '# 原始记录\n\n## Quotes\n- 当时的原话：月见山在我后面\n')
      put(c, 'MEMORY.md', [
        '# 记忆', '',
        '- **结论甲。**（2026-11-13）[[notes/concepts/甲]]',
        '- **结论乙。**（2026-11-13）[[notes/concepts/乙]]',
        '- **结论丙。**（2026-11-13）[[notes/不存在]]',
        '- **结论丁（原始记录）。**（2026-11-13）[[raw/原始记录]]',
        '- [superseded 2026-01-01] 旧结论 → [[notes/concepts/甲]]', '',
      ].join('\n'))
      await zk.indexNotebook(c)

      const before = ['MEMORY.md', 'notes/concepts/甲.md', 'notes/concepts/乙.md',
        'notes/sources/原始材料.md', 'raw/原始记录.md']
        .map((rel) => fs.readFileSync(path.join(c.notebook, rel), 'utf8'))
      const dream = await dreamLib.dreamNotebook(c, { days: 365 })

      expect(dream.evidence).toBeDefined()
      const e = dream.evidence!
      // 退役行不算活条目
      expect(e.total).toBe(4)
      // 结论乙（来源无出处）+ 结论丙（来源解析不到）= 两条缺口
      expect(e.unverified).toBe(2)
      expect(e.entries).toHaveLength(4)

      const a = e.entries.find((x) => x.entry.includes('结论甲'))!
      expect(a.unverified).toBe(false)
      expect(a.date).toBe('2026-11-13')
      // 第一跳：概念笔记自己的出处（URL）；第二跳：出处里的 [[链接]] → 来源笔记的 URL
      expect(a.sources.map((s) => s.hop)).toEqual([1, 2])
      expect(a.sources[0]?.path).toBe('notes/concepts/甲.md')
      expect(a.sources[0]?.urls).toContain('https://example.com/source-a')
      expect(a.sources[1]?.path).toBe('notes/sources/原始材料.md')
      expect(a.sources[1]?.urls).toContain('https://example.com/original')
      expect(a.sources[1]?.quotes.some((q) => q.includes('月见山在我后面'))).toBe(true)

      const b = e.entries.find((x) => x.entry.includes('结论乙'))!
      expect(b.unverified).toBe(true)
      const c3 = e.entries.find((x) => x.entry.includes('结论丙'))!
      expect(c3.unverified).toBe(true)
      expect(c3.sources).toHaveLength(0)

      // raw/ 不进索引，但路径式来源照样读得到 —— 这正是「拿原话回来对」的材料
      const d = e.entries.find((x) => x.entry.includes('结论丁'))!
      expect(d.unverified).toBe(false)
      expect(d.sources[0]?.path).toBe('raw/原始记录.md')
      expect(d.sources[0]?.quotes.some((q) => q.includes('月见山在我后面'))).toBe(true)

      // 全程只读：一个字节都不改
      const after = ['MEMORY.md', 'notes/concepts/甲.md', 'notes/concepts/乙.md',
        'notes/sources/原始材料.md', 'raw/原始记录.md']
        .map((rel) => fs.readFileSync(path.join(c.notebook, rel), 'utf8'))
      expect(after).toEqual(before)
    } finally { restore() }
  })

  it('dream：没有 MEMORY.md / 全是退役行时 evidence 整键不出现（老库逐字节不变）', async () => {
    const { c } = await setup('nb-evidence-absent')
    try {
      put(c, 'notes/a.md', note('甲', '正文'))
      await zk.indexNotebook(c)
      const none = await dreamLib.dreamNotebook(c, { days: 365 })
      expect('evidence' in none).toBe(false)

      put(c, 'MEMORY.md', '# 记忆\n\n- [superseded 2026-01-01] 旧结论 → [[notes/a]]\n')
      const retired = await dreamLib.dreamNotebook(c, { days: 365 })
      expect('evidence' in retired).toBe(false)
    } finally { restore() }
  })

  it('zk_dream 的 output schema 声明了 evidence（宿主按无损 JSON 校验，多一个键就是 invalid output）', () => {
    const def = toolsFeature.buildTools().find((d) => d.name === 'zk_dream')!
    const props = (def.output.schema as { properties?: Record<string, unknown> }).properties ?? {}
    expect('evidence' in props).toBe(true)
  })

  it('evidence 不进注入：MEMORY 载荷文本里没有依据材料的任何字', async () => {
    const { c } = await setup('nb-evidence-injection')
    try {
      put(c, 'notes/concepts/甲.md', note('结论甲', '## 出处\n- 原文：https://example.com/a\n'))
      put(c, 'AGENTS.md', '# 规则\n先查重再写。\n')
      put(c, 'MEMORY.md', '# 记忆\n\n- 结论甲（2026-11-13）[[notes/concepts/甲]]\n')
      await zk.indexNotebook(c)
      const payload = memory.buildMemoryPayload(c)
      expect(payload.text).not.toContain('https://example.com/a')
      expect(payload.text).not.toContain('依据回对')
      const dream = await dreamLib.dreamNotebook(c, { days: 365 })
      expect(dream.evidence?.entries[0]?.sources[0]?.urls).toContain('https://example.com/a')
    } finally { restore() }
  })

  it('dream：第一跳来源吃满时仍给第二跳留一跳（真值在出处的下一跳）', async () => {
    const { c } = await setup('nb-evidence-hop2-budget')
    try {
      for (let i = 1; i <= evidenceLib.MAX_EVIDENCE_SOURCES; i++) {
        put(c, `notes/c${i}.md`, note(`来源${i}`, [
          '## 出处',
          i === 1
            ? '- [[notes/sources/原始材料]]——第 7 页'
            : `- 原文：https://example.com/c${i}`,
        ].join('\n')))
      }
      put(c, 'notes/sources/原始材料.md', note('原始材料', [
        '## 出处', '- 「月见山在我后面」这句是当时的原话',
      ].join('\n')))
      put(c, 'MEMORY.md', [
        '# 记忆', '',
        '- **多来源结论。**（2026-11-13）[[notes/c1]] [[notes/c2]] [[notes/c3]] [[notes/c4]]', '',
      ].join('\n'))
      await zk.indexNotebook(c)
      const dream = await dreamLib.dreamNotebook(c, { days: 365 })
      const x = dream.evidence!.entries[0]!
      expect(x.unverified).toBe(false)
      expect(x.sources).toHaveLength(evidenceLib.MAX_EVIDENCE_SOURCES)
      expect(x.sources.some((s) => s.hop === 2 && s.path === 'notes/sources/原始材料.md')).toBe(true)
    } finally { restore() }
  })
})

describe('位置债：给「新条目写顶部 / 超预算按日期丢最旧」补机械可见性', () => {
  const dated = (date: string, title: string): string => `- **${title}。**（${date}）[[notes/x]]`
  const build = (files: Record<string, string>, budget = 300) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdiary-order-'))
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body)
    try {
      return memory.buildMemoryPayload(store.normalizeConfig({ notebook: dir, memoryBudgetWords: budget }))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  test('memoryOrderDebt：新→旧有序时零违例，最新在第 1 条', () => {
    const body = ['# 记忆', '',
      dated('2026-11-15', '甲'), dated('2026-11-04', '乙'), dated('2026-11-01', '丙'),
      ''].join('\n')
    expect(memoryFormat.memoryOrderDebt(body)).toEqual({
      outOfOrder: 0, newestAt: 1, oldestTies: 1, oldestDate: '2026-11-01',
    })
  })

  test('memoryOrderDebt：最新追加在末尾（现行库的真实形状）+ 最旧同日并列', () => {
    const body = ['# 记忆', '',
      dated('2026-11-04', '乙'), dated('2026-11-01', '丙'), dated('2026-11-01', '丁'),
      dated('2026-11-15', '甲'), // 最新却排最后
      ''].join('\n')
    expect(memoryFormat.memoryOrderDebt(body)).toEqual({
      outOfOrder: 1, newestAt: 4, oldestTies: 2, oldestDate: '2026-11-01',
    })
  })

  test('memoryOrderDebt：退役行不算、没日期不参与排序、围栏里的示例不算条目', () => {
    const body = ['# 记忆', '',
      '- 没日期的旧条目 [[notes/x]]',
      dated('2026-11-01', '丙'),
      '- [superseded 2026-10-01] 旧结论 → [[notes/y]]',
      '~~~',
      dated('2099-01-01', '围栏里的假条目'),
      '~~~',
      dated('2026-11-15', '甲'),
      ''].join('\n')
    const debt = memoryFormat.memoryOrderDebt(body)
    expect(debt.outOfOrder).toBe(1)
    // 位置按「活条目」数：没日期(1)、丙(2)、甲(3)；退役行整条剔除，围栏里的假条目跟着退役行走
    expect(debt.newestAt).toBe(3)
    expect(debt.oldestDate).toBe('2026-11-01')
    expect(debt.oldestTies).toBe(1)
  })

  test('memoryOrderDebt：一条带日期的活条目都没有时全零', () => {
    const debt = memoryFormat.memoryOrderDebt('# 记忆\n\n- 没日期\n- [superseded 2026-01-01] 旧结论 → [[notes/y]]\n')
    expect(debt).toEqual({ outOfOrder: 0, newestAt: 0, oldestTies: 0, oldestDate: '' })
  })

  // 接近上限才回显用量（P1）：位置债跟在格式债后面，整条量过词数，放不下就一句都不加。
  const padded = (budget: number) => {
    const pad = '这是一条用来把用量推到接近上限但仍有余量的记忆条目内容。'.repeat(10)
    const body = ['# MEMORY', '', '## 结论', '',
      '- **旧一。**（2026-11-01）[[notes/a]]',
      '- **旧二。**（2026-11-01）[[notes/a]]',
      '- **新条目追加在末尾。**（2026-11-15）[[notes/b]]',
      '', '- ' + pad, ''].join('\n')
    return build({ 'MEMORY.md': body }, budget)
  }

  test('注入提示：接近上限时带上「新条目没写顶部 / 并列最旧」，且仍不超预算', () => {
    const p = padded(200)
    expect(p.truncatedWords).toBe(0)
    expect(p.words).toBeLessThanOrEqual(200)
    expect(p.text).toContain('记忆已用')
    expect(p.text).toContain('1 条新条目没写顶部')
    expect(p.text).toContain('2 条并列最旧')
    expect(p.orderDebt).toEqual({ outOfOrder: 1, newestAt: 3, oldestTies: 2, oldestDate: '2026-11-01' })
  })

  test('注入提示：位置债放不下就整条不加，不许只剩半句', () => {
    const p = padded(180)
    expect(p.text).toContain('记忆已用')
    expect(p.text).not.toContain('新条目没写顶部')
    expect(p.text).not.toContain('并列最旧')
  })
})

describe('标签落点：frontmatter 一份真相（P0）', () => {
  it('layered：tags 写进 frontmatter 的 tags 格，正文不再追加 hashtag 行，zk 照样按标签查得到', async () => {
    const dir = path.join(home, 'nb-tags-layered')
    const cfgT = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgT)
    const created = await zk.createNote(cfgT, {
      title: '标签落点',
      dir: 'notes/concepts',
      content: '正文里一个字都没写标签。',
      tags: ['落点', 'C++'],
    })
    const raw = fs.readFileSync(created.absPath, 'utf8')
    // 模板那一格被真正填上：以前永远是 `tags: []`，得靠人再补一次
    expect(raw).toContain('tags: [落点, C++]')
    // 正文里没有第二条真相
    expect(raw).not.toContain('#落点')
    expect(raw).not.toContain('#C++')
    // id 与标签在同一次收尾里写入
    expect(raw).toMatch(/^id: [0-9a-f]{10}$/m)

    await zk.indexNotebook(cfgT)
    for (const tag of ['落点', 'C++']) {
      const hits = await zk.searchNotes(cfgT, { tags: [tag], limit: 10 })
      expect(hits.map((n) => n.path)).toContain(created.path)
    }
  })

  it('flat：没有 frontmatter tags 格 → 仍追加正文 hashtag 行（zk 只认正文）', async () => {
    const dir = path.join(home, 'nb-tags-flat')
    const cfgF = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'flat' })
    await notebookLib.ensureNotebook(cfgF)
    const created = await zk.createNote(cfgF, { title: '平坦标签', content: '正文。', tags: ['平坦'] })
    const raw = fs.readFileSync(created.absPath, 'utf8')
    expect(raw).toContain('#平坦')
    expect(raw).not.toContain('tags: [')

    await zk.indexNotebook(cfgF)
    const hits = await zk.searchNotes(cfgF, { tags: ['平坦'], limit: 10 })
    expect(hits.map((n) => n.path)).toContain(created.path)
  })

  it('正文里用户自己写的标签行不动：只撤插件追加的那一行，不重复追加', async () => {
    const dir = path.join(home, 'nb-tags-dedupe')
    const cfgD = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgD)
    const created = await zk.createNote(cfgD, {
      title: '自带标签',
      dir: 'notes/concepts',
      content: '写正文时顺手写了 #来源。',
      tags: ['来源', '补充'],
    })
    const raw = fs.readFileSync(created.absPath, 'utf8')
    // 用户写的那一行只出现一次（withTags 不会把它再追加一遍）
    expect(raw.match(/#来源/g)?.length).toBe(1)
    // 两个标签都进了 frontmatter；没有第二份 `#来源 #补充` 行
    expect(raw).toContain('tags: [来源, 补充]')
    expect(raw).not.toContain('#来源 #补充')
  })

  it('近义标签：大小写变体与包含关系给候选；全新标签不打扰', async () => {
    const dir = path.join(home, 'nb-tags-hints')
    const cfgH = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgH)
    const make = (title: string, tags: string[]) =>
      zk.createNote(cfgH, { title, dir: 'notes/concepts', content: '正文。', tags })
    await make('先有甲', ['记忆'])
    await make('先有乙', ['记忆'])
    await make('先有丙', ['agent'])
    await make('先有丁', ['agent'])

    // 包含关系：记忆 ⊂ 记忆库
    const contained = await make('后来的包含', ['记忆库'])
    expect(contained.tagHints).toEqual([{ input: '记忆库', tag: '记忆', count: 2, kind: 'similar' }])
    // 大小写变体优先报
    const cased = await make('后来的大小写', ['Agent'])
    expect(cased.tagHints).toEqual([{ input: 'Agent', tag: 'agent', count: 2, kind: 'case' }])
    // 全新主题：不打扰（新标签本身是正常写作）
    const fresh = await make('后来的全新', ['量子退火'])
    expect(fresh.tagHints).toEqual([])
    // 同形的不报自己：再写一次同一个标签，没有任何候选
    const same = await make('后来的同形', ['量子退火'])
    expect(same.tagHints).toEqual([])
  })

  it('zk_new 工具：输出带 tagHints，且不超出 output schema', async () => {
    const dir = path.join(home, 'nb-tags-tool')
    store.writeConfig({
      notebooks: { default: { path: notebook, structure: 'flat' }, tags: { path: dir, structure: 'layered' } },
      active: 'tags',
    })
    try {
      await notebookLib.ensureNotebook(store.config())
      const tool = toolsFeature.buildTools(() => dir).find((d) => d.name === 'zk_new')!
      const first = await tool.execute({ title: '工具先有', type: 'concept', body: '正文', tags: ['界面'] },
        { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(undeclaredKeys(first, tool.output.schema)).toEqual([])
      const second = await tool.execute({ title: '工具后来', type: 'concept', body: '正文', tags: ['界面层'] },
        { signal: AbortSignal.timeout(30_000) }) as Record<string, unknown>
      expect(undeclaredKeys(second, tool.output.schema)).toEqual([])
      const hints = second.tagHints as Array<{ input: string; tag: string; kind: string }>
      expect(hints.map((h) => `${h.input}→${h.tag}:${h.kind}`)).toEqual(['界面层→界面:similar'])
      // render 里点名该怎么处理，而不是只给一个数字
      const text = tool.output.render({}, second)[0].text
      expect(text).toContain('标签近义')
      expect(text).toContain('#界面层 ≈ #界面')
    } finally {
      store.writeConfig({ notebooks: { default: { path: notebook, structure: 'flat' } }, active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal', defaultTags: ['default'] })
    }
  })
})

describe('单向链接：出处链只计数（P1）', () => {
  it('concept↔source 默认不列，只给计数与 byType；include_provenance 才列；one_way_max 截断点名', async () => {
    const dir = path.join(home, 'nb-oneway-prov')
    const cfgP = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgP)
    const note = (title: string, dirName: string) =>
      zk.createNote(cfgP, { title, dir: dirName, content: '正文。' })

    // 出处链：来源 → 结论（这类边按惯例有向，两次裁决都不补回链）
    const c1 = await note('出处甲', 'notes/concepts')
    const c2 = await note('出处乙', 'notes/concepts')
    const s1 = await note('来源甲', 'notes/sources')
    const s2 = await note('来源乙', 'notes/sources')
    await zk.linkNotes(cfgP, s1.path, c1.path)
    await zk.linkNotes(cfgP, s2.path, c2.path)
    // 同类边：概念 → 概念（hub 入口），这类仍然要人看
    const hub = await note('入口概念', 'notes/concepts')
    const leaf1 = await note('子结论甲', 'notes/concepts')
    const leaf2 = await note('子结论乙', 'notes/concepts')
    await zk.linkNotes(cfgP, hub.path, leaf1.path)
    await zk.linkNotes(cfgP, hub.path, leaf2.path)
    await zk.indexNotebook(cfgP)

    const lint = await lintLib.lintNotebook(cfgP)
    expect(lint.oneWayLinks.includeProvenance).toBe(false)
    expect(lint.oneWayLinks.total).toBe(2)
    expect(lint.oneWayLinks.edges).toBe(2)
    expect(lint.oneWayLinks.provenance).toEqual({ targets: 2, edges: 2 })
    expect(lint.oneWayLinks.items.map((i) => i.path).sort()).toEqual([leaf1.path, leaf2.path].sort())
    expect(lint.oneWayLinks.itemsTruncated).toBe(false)
    // byType 按边数降序，包含两类
    expect(lint.oneWayLinks.byType).toEqual([
      { from: 'concept', to: 'concept', edges: 2 },
      { from: 'source', to: 'concept', edges: 2 },
    ])
    // 文案里说明「出处链只计数」，顺手给出开关
    const line = lintLib.formatOneWay(lint.oneWayLinks)
    expect(line).toContain('出处链 2 篇 / 2 条只计数')
    expect(line).toContain('include_provenance')

    const all = await lintLib.lintNotebook(cfgP, { includeProvenance: true })
    expect(all.oneWayLinks.includeProvenance).toBe(true)
    expect(all.oneWayLinks.total).toBe(4)
    expect(all.oneWayLinks.provenance).toEqual({ targets: 2, edges: 2 })

    const capped = await lintLib.lintNotebook(cfgP, { oneWayMax: 1 })
    expect(capped.oneWayLinks.total).toBe(2)
    expect(capped.oneWayLinks.items.length).toBe(1)
    expect(capped.oneWayLinks.itemsTruncated).toBe(true)
    expect(lintLib.formatOneWay(capped.oneWayLinks)).toContain('加 one_way_max / --max 看全')
  })
})

describe('模板版本：WORKFLOW.md 独立核对（P1）', () => {
  it('当前版本不报；旧共用标记 / 无标记 / 只改数字都报，并给出新版全文', async () => {
    const dir = path.join(home, 'nb-wf-version')
    const cfgW = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgW)
    const wfFile = path.join(dir, 'WORKFLOW.md')

    const current = lintLib.workflowStatus(cfgW)
    expect(current.present).toBe(true)
    expect(current.version).toBe(agentsTpl.WORKFLOW_VERSION)
    expect(current.stale).toBe(false)
    expect(current.currentText).toBeUndefined()

    // v12 及更早：与 AGENTS 共用标记，只升 AGENTS 的人不会想到动这里
    fs.writeFileSync(wfFile, '<!-- zdiary-template: v12 -->\n\n# 改笔记的工作流（按需读）\n\n旧正文。\n')
    const legacy = lintLib.workflowStatus(cfgW)
    expect(legacy.stale).toBe(true)
    expect(legacy.version).toBe(0)
    expect(legacy.legacyMark).toBe(true)
    expect(legacy.currentText).toBe(notebookLib.WORKFLOW_TEMPLATE)
    const extras = lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfgW)) }).join('\n')
    expect(extras).toContain('WORKFLOW.md')
    expect(extras).toContain('zdiary-workflow')
    expect(extras).toContain('--- 新版 WORKFLOW 模板开始 ---')

    // 只把首行换成新版号、正文还是旧的：哨兵抓出来
    fs.writeFileSync(wfFile, `<!-- zdiary-workflow: v${agentsTpl.WORKFLOW_VERSION} -->\n\n# 我的工作流\n`)
    const mismatch = lintLib.workflowStatus(cfgW)
    expect(mismatch.stale).toBe(true)
    expect(mismatch.detail).toContain('zk_memory_write')

    // 版本比插件新：不给旧模板，免得把规则改回去
    fs.writeFileSync(wfFile, '<!-- zdiary-workflow: v99 -->\n\n# 未来工作流\n')
    const future = lintLib.workflowStatus(cfgW)
    expect(future.stale).toBe(true)
    expect(future.version).toBe(99)
    expect(future.currentText).toBeUndefined()

    // flat 库初始化就不写这一页：缺文件 = 未启用，不报
    const flat = store.normalizeConfig({ notebook: path.join(home, 'nb-wf-flat'), zkPath: zkBin, structure: 'flat' })
    expect(lintLib.workflowStatus(flat)).toEqual({
      present: false, version: 0, current: agentsTpl.WORKFLOW_VERSION, stale: false,
    })
  })
})

describe('INDEX.md 规模行漂移（P1）', () => {
  const writeIndex = (dir: string, body: string) => fs.writeFileSync(path.join(dir, 'INDEX.md'), body)

  it('没有 INDEX.md 不报；篇数差 > max(5, 10%) 或日期 > 14 天才报，不生成、不改写', async () => {
    const dir = path.join(home, 'nb-index-drift')
    const cfgI = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
    await notebookLib.ensureNotebook(cfgI)
    for (const title of ['索引甲', '索引乙']) {
      await zk.createNote(cfgI, { title, dir: 'notes/concepts', content: '正文。' })
    }
    await zk.indexNotebook(cfgI)

    expect(lintLib.indexStatus(cfgI, [], new Date()).present).toBe(false)

    const today = zk.localDate(new Date().toISOString())
    writeIndex(dir, `# INDEX\n\n> 规模：2 篇非日记（2 概念）。最后更新 ${today}。\n`)
    const fresh = lintLib.indexStatus(cfgI, [{}, {}] as never, new Date())
    expect(fresh).toEqual({ present: true, claimedNotes: 2, claimedDate: today, actualNotes: 2, ageDays: 0, drifted: false })
    expect(lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfgI)) }).join('\n')).not.toContain('INDEX.md 规模行')

    // 篇数落后：真库的形态（自称 150、实际 231）
    writeIndex(dir, `# INDEX\n\n> 规模：40 篇非日记（40 概念）。最后更新 ${today}。\n`)
    const drifted = lintLib.indexStatus(cfgI, [{}, {}] as never, new Date())
    expect(drifted.drifted).toBe(true)
    const extras = lintLib.formatLintExtras({ ...(await lintLib.lintNotebook(cfgI)) }).join('\n')
    expect(extras).toContain('INDEX.md 规模行过期')
    expect(extras).toContain('实际 2 篇')
    expect(extras).toContain('别让入口表变成第二份会过期的真相')

    // 日期过期（篇数对得上也报）
    writeIndex(dir, '# INDEX\n\n> 规模：2 篇非日记（2 概念）。最后更新 2020-01-01。\n')
    const old = lintLib.indexStatus(cfgI, [{}, {}] as never, new Date())
    expect(old.claimedNotes).toBe(2)
    expect(old.drifted).toBe(true)
    expect(old.ageDays).toBeGreaterThan(14)
    // 只读：文件一个字没动
    expect(fs.readFileSync(path.join(dir, 'INDEX.md'), 'utf8')).toContain('2020-01-01')
  })
})

describe('正文重复标签：lint 看得见，zk-kit tidy 收得掉', () => {
  const dir = path.join(home, 'nb-bodytags')
  const cfgT = store.normalizeConfig({ notebook: dir, zkPath: zkBin, structure: 'layered' })
  const cli = path.resolve(import.meta.dir, '..', 'src', 'cli.ts')

  /** 把 createNote 建出来的笔记改成「旧版」形状：frontmatter 有 tags，正文还留着一行 #tag */
  const legacy = (abs: string, tags: string[], bodyLine: string): void => {
    const text = fs.readFileSync(abs, 'utf8')
    let next = fm.setFrontmatter(text, { tags: fm.formatFlowList(tags) })
    next = next.replace(/\n## Links\s*$/, `\n${bodyLine}\n\n## Links\n`)
    fs.writeFileSync(abs, next)
  }

  test('findTagParagraphs：整行 hashtag 才算，围栏 / 句子里的不动，首行不碰', () => {
    const md = [
      '---', 'tags: [a, b]', '---', '',
      '# 标题', '',
      '正文里 #a 不是标签段。', '',
      '#a #b', '',
      '```', '#a #b', '```', '',
      '#b', '',
    ].join('\n')
    const found = bodyTagsLib.findTagParagraphs(md)
    expect(found.map((p) => p.tags)).toEqual([['a', 'b'], ['b']])
    const out = bodyTagsLib.stripTagParagraphs(md, found)
    expect(out).not.toContain('\n#a #b\n\n```') // 段落删了，围栏里那份还在
    expect(out).toContain('```\n#a #b\n```')
    expect(out).toContain('正文里 #a 不是标签段。')
  })

  test('tagCleanup：子集才 removable；漂移与没有 tags 格都不动', () => {
    const subset = '---\ntags: [甲, 乙]\n---\n\n# 标题\n\n正文。\n\n#甲 #乙\n'
    expect(bodyTagsLib.tagCleanup(subset)?.removable).toBe(true)
    const drift = '---\ntags: [甲]\n---\n\n# 标题\n\n正文。\n\n#甲 #旧词\n'
    const d = bodyTagsLib.tagCleanup(drift)
    expect(d?.removable).toBe(false)
    expect(d?.drift).toEqual(['旧词'])
    // flat：没有 tags 格 —— 正文标签是唯一索引来源，不看也不报
    expect(bodyTagsLib.tagCleanup('# 标题\n\n正文。\n\n#甲\n')).toBeNull()
    // 块式列表：形状不认识，一个字不碰
    expect(bodyTagsLib.tagCleanup('---\ntags:\n  - 甲\n---\n\n# 标题\n\n#甲\n')).toBeNull()
  })

  it('tidy：默认预演不改文件；--fix 只删标签段；再跑幂等；有效标签不变', async () => {
    await notebookLib.ensureNotebook(cfgT)
    const dup = await zk.createNote(cfgT, { title: '正文重复标签', dir: 'notes/concepts', content: '正文一段。' })
    legacy(dup.absPath, ['甲', '乙'], '#甲 #乙')
    const drift = await zk.createNote(cfgT, { title: '正文标签漂移', dir: 'notes/concepts', content: '正文。' })
    legacy(drift.absPath, ['甲'], '#甲 #旧词')
    // flat 形状（没有 frontmatter tags）：正文标签要留着
    const flatAbs = path.join(dir, 'notes', 'concepts', 'flat-无tags格.md')
    fs.writeFileSync(flatAbs, '# flat\n\n正文。\n\n#甲\n')
    await zk.indexNotebook(cfgT)

    const before = fs.readFileSync(dup.absPath, 'utf8')
    const tagsBefore = (await zk.allNotes(cfgT)).find((n) => n.path === dup.path)?.tags ?? []
    expect(tagsBefore.sort()).toEqual(['乙', '甲'].sort())

    const lintBefore = await lintLib.lintNotebook(cfgT, {})
    expect(lintBefore.bodyTags.notes).toBe(1)
    expect(lintBefore.bodyTags.paragraphs).toBe(1)
    expect(lintBefore.bodyTags.driftNotes).toBe(1)

    const dry = await tidyLib.tidyTags(cfgT, { dryRun: true })
    expect(dry.notes).toBe(1)
    expect(dry.changed).toBe(0)
    expect(dry.drift.map((i) => i.path)).toEqual([drift.path])
    expect(fs.readFileSync(dup.absPath, 'utf8')).toBe(before) // 预演没落盘

    const fixed = await tidyLib.tidyTags(cfgT, { dryRun: false })
    expect(fixed.changed).toBe(1)
    const after = fs.readFileSync(dup.absPath, 'utf8')
    expect(after).not.toContain('#甲 #乙')
    expect(after).toContain('正文一段。')
    expect(after).toMatch(/## Links/)
    expect(fm.parseFrontmatter(after).fields.tags).toBe('[甲, 乙]')
    // 漂移那篇一个字没动；flat 那篇也没动
    expect(fs.readFileSync(drift.absPath, 'utf8')).toContain('#甲 #旧词')
    expect(fs.readFileSync(flatAbs, 'utf8')).toContain('#甲')
    // 有效标签不变（zk 取并集，删正文行不该改变任何标签）
    expect((await zk.allNotes(cfgT)).find((n) => n.path === dup.path)?.tags.sort()).toEqual(tagsBefore.sort())

    const again = await tidyLib.tidyTags(cfgT, { dryRun: true })
    expect(again.notes).toBe(0)
  })

  it('cli：默认预演、--fix 落盘', async () => {
    const paths = await import('../src/config/paths.ts')
    const saved = fs.readFileSync(paths.CFG_FILE, 'utf8')
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { env: process.env, encoding: 'utf8', timeout: 30_000 })
    const dir2 = path.join(home, 'cli-tidy')
    try {
      store.writeConfig({ notebooks: { default: { path: dir2, structure: 'layered' } }, active: 'default', defaultTags: [] })
      expect(run('init').status).toBe(0)
      expect(run('new', '--title', 'CLI 标签测试', '--type', 'concept', '--body', '正文').status).toBe(0)
      const concepts = path.join(dir2, 'notes', 'concepts')
      const abs = path.join(concepts, fs.readdirSync(concepts).find((f) => f.endsWith('.md')) as string)
      legacy(abs, ['甲'], '#甲')
      expect(run('tidy').stdout).toContain('预演')
      expect(fs.readFileSync(abs, 'utf8')).toContain('#甲')
      expect(run('tidy', '--fix').status).toBe(0)
      expect(fs.readFileSync(abs, 'utf8')).not.toContain('\n#甲\n')
      expect(run('tidy').stdout).toContain('没有需要收')
    } finally {
      fs.writeFileSync(paths.CFG_FILE, saved)
    }
  })
})

describe('zk_memory_report：MEMORY 条目与检索命中观测', () => {
  const originalConfig = {
    notebooks: { default: { path: notebook, structure: 'flat' as const } },
    active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
    defaultTags: ['default'], aliasTools: false, recallSignal: false,
  }
  const setup = async (name: string, recallSignal = false) => {
    const dir = path.join(home, name)
    store.writeConfig({
      notebooks: { default: { path: dir, structure: 'flat' } },
      active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
      defaultTags: [], aliasTools: false, recallSignal,
    })
    const c = store.config()
    await notebookLib.ensureNotebook(c)
    return { c, dir }
  }
  const restore = (): void => { store.writeConfig(originalConfig) }
  const write = (c: ReturnType<typeof store.config>, file: string, body: string): void => {
    const dir = path.join(c.notebook, c.notesDir)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, file), body, 'utf8')
  }
  const note = (title: string, date: string, body = '独有关键词 记忆预算。\n') =>
    `---\ntitle: ${title}\ndate: ${date}\ntype: concept\nstatus: active\n---\n\n# ${title}\n\n${body}`
  const writeSignal = (c: ReturnType<typeof store.config>, byPath: Record<string, unknown>): void => {
    const dir = path.join(c.notebook, '.zk')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'dsh-recall.json'),
      JSON.stringify({ version: 1, since: '2026-11-01T00:00:00.000Z', byPath }), 'utf8')
  }
  const tool = (dir: string, name: string) =>
    toolsFeature.buildTools(() => dir).find((d) => d.name === name)!
  /** 相对今天推 YYYY-MM-DD（本地日历天；daysAgo = 0 就是今天） */
  const day = (daysAgo: number): string => {
    const d = new Date()
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo)
    return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
  }

  /**
   * 夹具：五条活条目 + 一条退役行。
   *   · 热点（今天被命中，路径式来源）→ hot；
   *   · 温（15 天前被命中，标题式来源）→ warm；
   *   · 冷（60 天前被命中，标题式来源）→ cold；
   *   · 从未（2020 年、无召回记录、标题式来源）→ never；
   *   · 年轻（5 天前、无召回记录）→ 不归任何 band（太新，不能说「从未被用」）。
   */
  const buildFixture = async (name: string, recallSignal: boolean) => {
    const { c, dir } = await setup(name, recallSignal)
    write(c, 'hot.md', note('甲', '2020-01-01', '热点独有标记 记忆预算。\n'))
    write(c, 'warm.md', note('乙', '2020-01-01', '温独有标记 记忆预算。\n'))
    write(c, 'cold.md', note('丙', '2020-01-01', '冷独有标记 记忆预算。\n'))
    write(c, 'never.md', note('丁', '2020-01-01', '从未独有标记 记忆预算。\n'))
    write(c, 'young.md', note('戊', day(5), '年轻独有标记 记忆预算。\n'))
    fs.writeFileSync(path.join(c.notebook, 'MEMORY.md'), [
      '# 记忆', '',
      `- ${day(0)} 热点结论 [[notes/hot.md]]`,
      `- ${day(15)} 温结论 [[乙]]`,
      `- ${day(60)} 冷结论 [[丙]]`,
      `- 2020-01-01 从未结论 [[丁]]`,
      `- ${day(5)} 年轻结论 [[notes/young.md]]`,
      '- [superseded 2026-01-01] 退役旧结论 → [[notes/old.md]]',
      '',
    ].join('\n'), 'utf8')
    return { c, dir }
  }
  /** 每个用例现建信号：全量跑时前面的用例可能耗时几十秒，describe 级的 AbortSignal.timeout 会提前到账 */
  const env = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(30_000) })

  it('a. 信号开：band / lastRecall / recallDays 与 sidecar 一致，hot/warm/cold/never 各至少一条', async () => {
    const { c, dir } = await buildFixture('nb-report-a', true)
    try {
      // 先真跑 zk_search / zk_recall 造信号（sidecar 由插件自己写：今天、search + recall 两类）
      const searched = await tool(dir, 'zk_search').execute({ query: '热点独有标记' }, env()) as Record<string, unknown>
      expect(Number(searched.count)).toBe(1)
      const recalled = await tool(dir, 'zk_recall').execute({ query: '热点独有标记', budget: 200 }, env()) as Record<string, unknown>
      expect((recalled.notes as unknown[]).length).toBeGreaterThanOrEqual(1)
      // 再补上温 / 冷两条历史记录（日期相对今天推算，band 判据纯机械可核）
      writeSignal(c, {
        'notes/hot.md': { count: 2, last: day(0), days: [day(0)], queryKinds: ['search', 'recall'], title: '甲' },
        'notes/warm.md': { count: 1, last: day(15), days: [day(15)], queryKinds: ['search'], title: '乙' },
        'notes/cold.md': { count: 1, last: day(60), days: [day(60)], queryKinds: ['query'], title: '丙' },
      })
      const report = await memoryReportLib.memoryReport(c)
      expect(report.signalActive).toBe(true)
      const byEntry = (needle: string) => report.entries.find((e) => e.entry.includes(needle))!
      const hot = byEntry('热点结论')
      expect(hot.band).toBe('hot')
      expect(hot.lastRecall).toBe(day(0))
      expect(hot.recallDays).toBe(1)
      expect(hot.recallKinds).toBe(2)
      expect(hot.entry).toBe(`${day(0)} 热点结论 [[notes/hot.md]]`)
      expect(hot.words).toBe(memory.countWords(`- ${day(0)} 热点结论 [[notes/hot.md]]`))
      expect(hot.sources).toEqual([{ target: 'notes/hot.md', status: 'live' }])
      const warm = byEntry('温结论')
      expect(warm.band).toBe('warm')
      expect(warm.lastRecall).toBe(day(15))
      // 标题式来源需要一次有上限的 zk 扫描。
      expect(warm.sources).toEqual([{ target: '乙', status: 'live' }])
      const cold = byEntry('冷结论')
      expect(cold.band).toBe('cold')
      expect(cold.lastRecall).toBe(day(60))
      const neverR = byEntry('从未结论')
      expect(neverR.band).toBe('never')
      expect('lastRecall' in neverR).toBe(false)
      expect(neverR.sources).toEqual([{ target: '丁', status: 'live' }])
      // 年轻无召回：band 键不出现（太新），lastRecall 也不出现（无记录不编造）
      const young = byEntry('年轻结论')
      expect('band' in young).toBe(false)
      expect('lastRecall' in young).toBe(false)
      expect(young.ageDays).toBe(5)
      // 退役行不算活条目：total 只数 5 条
      expect(report.counts).toEqual({ total: 5, hot: 1, warm: 1, cold: 1, never: 1 })
      // render 用「未观测到命中」而不是「从未被用」；也不再把命中说成使用 / 阅读
      const rendered = tool(dir, 'zk_memory_report').output.render({}, { notebook: c.notebook, ...report })
      expect(rendered[0]!.text).toContain('[未观测到命中]')
      expect(rendered[0]!.text).toContain('最后命中')
      expect(rendered[0]!.text).toContain('不代表条目被使用或阅读')
      // 只报告不执行：磁盘上的 MEMORY.md 一个字没变
      expect(fs.readFileSync(path.join(c.notebook, 'MEMORY.md'), 'utf8')).toContain('热点结论')
    } finally { restore() }
  })

  it('a2. limit 钳 1–200、band 过滤只动 entries，counts 对全部活条目统计', async () => {
    const { c } = await buildFixture('nb-report-a2', true)
    try {
      writeSignal(c, {
        'notes/hot.md': { count: 1, last: day(0), days: [day(0)], queryKinds: ['search'], title: '甲' },
      })
      const clamped = await memoryReportLib.memoryReport(c, { limit: 0 })
      expect(clamped.entries.length).toBe(1)
      expect(clamped.counts.total).toBe(5)
      const wide = await memoryReportLib.memoryReport(c, { limit: 500 })
      expect(wide.entries.length).toBe(5)
      const hotOnly = await memoryReportLib.memoryReport(c, { band: 'hot' })
      expect(hotOnly.entries.length).toBe(1)
      expect(hotOnly.entries[0]!.band).toBe('hot')
      expect(hotOnly.counts.total).toBe(5)
      expect(hotOnly.counts).toEqual(wide.counts)
    } finally { restore() }
  })

  it('b. 信号关（或开着但空 sidecar）：整个输出无 band / lastRecall / recallDays / recallKinds 键', async () => {
    const { c, dir } = await buildFixture('nb-report-b', false)
    try {
      const off = await tool(dir, 'zk_memory_report').execute({}, env()) as Record<string, unknown>
      expect(off.signalActive).toBe(false)
      expect(JSON.stringify(off)).not.toContain('"band"')
      expect(JSON.stringify(off)).not.toContain('"lastRecall"')
      expect(JSON.stringify(off)).not.toContain('"recallDays"')
      expect(JSON.stringify(off)).not.toContain('"recallKinds"')
      expect(off.counts).toEqual({ total: 5, hot: 0, warm: 0, cold: 0, never: 0 })
      // 开关打开但没 sidecar：同样是空信号，输出结构不变
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
        defaultTags: [], aliasTools: false, recallSignal: true,
      })
      const emptySignal = await tool(dir, 'zk_memory_report').execute({ band: 'never' }, env()) as Record<string, unknown>
      expect(emptySignal.signalActive).toBe(false)
      expect(JSON.stringify(emptySignal)).toBe(JSON.stringify(off))
    } finally { restore() }
  })

  it('c. 路径、标题、ID 同样识别 superseded；dream 保留显式归档引用的语义', async () => {
    const { c, dir } = await setup('nb-report-c')
    try {
      const title = 'Former source title'
      const id = 'stable-former-id'
      const former = 'notes/former.md'
      const explicit = `${c.archiveDir}/history.md`
      const targets = [former, title, id, explicit]
      write(c, 'former.md', note(title, day(0)).replace('status: active', `status: superseded\nid: ${id}`))
      fs.mkdirSync(path.join(dir, c.archiveDir), { recursive: true })
      fs.writeFileSync(path.join(dir, explicit), '# History\n')
      const memoryFile = path.join(dir, 'MEMORY.md')
      const body = targets.map((target) => `- ${day(0)} [[${target}]]\n`).join('')
      fs.writeFileSync(memoryFile, body)
      await zk.indexNotebook(c)

      const reported = await tool(dir, 'zk_memory_report').execute({}, env()) as { entries: Array<{ sources: unknown[] }> }
      expect(reported.entries.flatMap((entry) => entry.sources)).toEqual(
        targets.map((target) => ({ target, status: 'archived' })),
      )
      expect(fs.readFileSync(memoryFile, 'utf8')).toBe(body)

      const dreamed = await dreamLib.dreamNotebook(c, { graphBudget: 0 }, env().signal)
      // 显式 archive/ 是有意引用旧结论，不进退役候选；路径 / 标题 / ID 都算来源已废弃。
      expect(dreamed.retireCandidates.map((entry) => [entry.entry, entry.reason]).sort()).toEqual(
        targets.slice(0, 3).map((target) => [`${day(0)} [[${target}]]`, 'source-superseded']).sort(),
      )
      const linted = lintLib.memoryLinkIssues(c, (await zk.scanNotes(c)).notes, { completeness: 'complete' })
      expect(linted.items.map(({ link, reason }) => [link, reason])).toEqual(
        targets.slice(0, 3).map((target) => [target, 'superseded']),
      )
    } finally { restore() }
  })

  it('d. 直接路径 0 个子进程（报告库函数与工具执行都不启动 zk）', async () => {
    const { c, dir } = await setup('nb-report-d')
    try {
      write(c, 'live.md', note('Live source', day(0)))
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), `- ${day(0)} [[notes/live.md]]\n`)
      const before = execLib.execStats.calls
      const report = await memoryReportLib.memoryReport(c)
      expect(report.entries[0]?.sources).toEqual([{ target: 'notes/live.md', status: 'live' }])
      await tool(dir, 'zk_memory_report').execute({}, env())
      expect(execLib.execStats.calls).toBe(before)
    } finally { restore() }
  })

  it('d2. 不完整扫描不报断链、不触发退役；完整扫描能确认缺失', async () => {
    const { c, dir } = await setup('nb-report-d2')
    try {
      const target = 'Unresolved source title'
      write(c, 'live.md', note('Live source title', day(0)))
      write(c, 'other.md', note('Other source title', day(0)))
      fs.writeFileSync(path.join(dir, 'MEMORY.md'), `- ${day(0)} [[${target}]] [[Live source title]]\n`)

      const complete = await memoryReportLib.memoryReport(c)
      expect(complete.entries[0]?.sources[0]).toEqual({ target, status: 'missing' })

      // 触顶扫描（2 篇笔记、上限 1）：未命中的目标只能是 unknown，不能报断链。
      const partial = await memoryReportLib.memoryReport(c, { scanLimit: 1 })
      expect(partial.entries[0]?.sources[0]).toEqual({ target, status: 'unknown' })
      expect(['live', 'unknown']).toContain(partial.entries[0]?.sources[1]?.status)

      // 解析失败的扫描：真实 zk 输出后追加一条坏记录 → completeness unknown。
      const wrapper = path.join(dir, 'zk-malformed')
      fs.writeFileSync(wrapper, `#!/bin/sh\ncase " $* " in\n  *" list "*) out=$(${JSON.stringify(zkBin)} "$@") || exit $?; printf '%s\\036bad-record\\n' "$out" ;;\n  *) exec ${JSON.stringify(zkBin)} "$@" ;;\nesac\n`, { mode: 0o700 })
      const wrapped = { ...c, zkPath: wrapper }
      const unknownReport = await memoryReportLib.memoryReport(wrapped)
      expect(unknownReport.entries[0]?.sources[0]).toEqual({ target, status: 'unknown' })
      const dreamed = await dreamLib.dreamNotebook(wrapped, { graphBudget: 0 }, env().signal)
      expect(dreamed.completeness).toBe('unknown')
      expect(dreamed.retireCandidates).toEqual([])

      // 共享退役规则：partial 时未确认来源不被当成 source-missing。
      const retireLib = await import('../src/lib/retire.ts')
      const advice = retireLib.retireCandidatesOf(
        c, [], new Date(), { version: 1, since: '', byPath: {} }, 'partial',
      )
      expect(advice).toEqual([])
    } finally { restore() }
  })

  it('e. 无 MEMORY.md / 空 notebook 不崩，entries 空数组', async () => {
    const { c, dir } = await setup('nb-report-e')
    try {
      const report = await memoryReportLib.memoryReport(c)
      expect(report.entries).toEqual([])
      expect(report.counts).toEqual({ total: 0, hot: 0, warm: 0, cold: 0, never: 0 })
      const out = await tool(dir, 'zk_memory_report').execute({}, env()) as Record<string, unknown>
      expect(out.entries).toEqual([])
      // render 也要能渲染空报告
      const blocks = tool(dir, 'zk_memory_report').output.render({}, out)
      expect(blocks[0]!.text).toContain('没有活条目可报告')
    } finally { restore() }
  })

  it('f. 输出无损：undeclaredKeys 与 lossyPaths 均为空（信号开 / 关各跑一遍）', async () => {
    const { c, dir } = await buildFixture('nb-report-f', true)
    try {
      writeSignal(c, {
        'notes/hot.md': { count: 1, last: day(0), days: [day(0)], queryKinds: ['search'], title: '甲' },
      })
      const reportTool = tool(dir, 'zk_memory_report')
      const on = await reportTool.execute({ band: 'all', limit: 2 }, env()) as Record<string, unknown>
      // 收窄后的契约：只有计数 / 条目 / 观测开关；不存在淘汰预告与退役候选。
      const keys = ['counts', 'entries', 'notebook', 'signalActive']
      expect(Object.keys(reportTool.output.schema.properties ?? {}).sort()).toEqual(keys)
      expect((reportTool.output.schema.required as string[]).slice().sort()).toEqual(keys)
      expect(Object.keys(on).sort()).toEqual(keys)
      expect(undeclaredKeys(on, reportTool.output.schema)).toEqual([])
      expect(lossyPaths(on)).toEqual([])
      // 条件出现的键真的只在条件成立时出现（limit 2 也能看到 band 与 lastRecall）
      expect((on.entries as Array<Record<string, unknown>>).some((e) => 'band' in e)).toBe(true)
      store.writeConfig({
        notebooks: { default: { path: dir, structure: 'flat' } },
        active: 'default', zkPath: zkBin, notesDir: 'notes', dailyDir: 'journal',
        defaultTags: [], aliasTools: false, recallSignal: false,
      })
      const off = await tool(dir, 'zk_memory_report').execute({}, env()) as Record<string, unknown>
      expect(undeclaredKeys(off, reportTool.output.schema)).toEqual([])
      expect(lossyPaths(off)).toEqual([])
      // render：观测关闭且有条目时只说真话 —— 提一句不分档 / 不报命中日期
      const blocks = reportTool.output.render({}, off)
      expect(blocks[0]!.text).toContain('命中观测已关闭或数据不可用')
      expect(blocks[0]!.text).not.toContain('未观测到命中')
      expect(blocks[0]!.text).toContain('报告')
    } finally { restore() }
  })
})
