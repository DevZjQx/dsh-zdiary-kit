# memory（长期约定与记忆注入）

**Purpose.** 让 agent 每轮都带着「工作约定 + 用户偏好 + 长期记忆」开始，不用先去翻文件；
注入有硬预算，截断多少必须可观测 —— 否则模型看到的是残缺记忆却不知道残缺。

**Owns.**
- `lib/meta.ts`：meta 文件唯一清单 —— 注入 3 份 `MEMORY_META_FILES`；人格 1 份 `PERSONA_META_FILES`（`PERSONA.md`）；
  排除 7 份 `META_NAMES`（含人格 `PERSONA.md`）；memory、zk、readonly、settings 共用
- `lib/memory.ts`：读 `<vault>/AGENTS.md` / `USER.md` / `MEMORY.md` → 词数 → 机械截断 → `<system-reminder>` 框；
  另读 `DREAMS.md` 的「上次做梦」一行（不进正文、不计预算）；
  `memoryUsage(cfg)` 是同一份载荷的投影（内容词 / 总词 / 预算 / 余量），给 dream 与后续页面用
- `lib/memory-format.ts`：条目的唯一切分口径 —— `splitMemoryEntries` / `isRetiredEntry` / `entryDate` /
  `stripRetiredEntries` / `daysSinceDate` / `memoryFormatDebt`（日期与来源缺口的机械计数）/
  `memoryOrderDebt`（位置债：新条目没写顶部 / 最旧日期并列）；
  memory、dream、lint 共用，禁止各写一套
- `lib/entry-points.ts`：MEMORY 当检索入口 —— `liveMemoryEntries` / `entryPointsOf`（`via: query` 的来源可以不在结果集里），
  把「命中笔记 ← 已在 MEMORY 的哪条结论」接出来；索引只用本次结果笔记建、路径式来源直接读盘，零子进程（见下）
- `lib/evidence.ts`：结论的「可回对依据」唯一解析口径 —— 从笔记 `## 出处` / `## Quotes` / `## References` 等小节
  机械抽出原话行 / http(s) 地址 / `[[链接]]`，跳过 frontmatter 与围栏，有界截断；`zk_dream.evidence` 与 CLI 共用
- `lib/dream.ts`：`lastDreamDate` / `daysSinceDream`（只认整齐的一行，按本地日历天算）；`dreamNotebook` 用它算默认窗口；
  `evidenceOfMemory` 把 MEMORY 结论 → 来源笔记 → 出处原话并排回显（条件出现、绝不进注入，见下）
- `lib/wikilink.ts`：`[[链接]]` 的解析口径（路径 → `.md` → `archive/` → 活笔记标题），lint 与 dream 共用一份
- `lib/persona-template.ts`：`PERSONA_TEMPLATE` 与独立版本标记（`<!-- zdiary-persona: vN -->`，
  不复用 `zdiary-template` —— AGENTS 改版不该让人格文件误报旧版）；只走 opt-in 写入，已存在不覆盖
- `lib/agents-template.ts`：`AGENTS.md` 模板两份 —— layered 用完整版（157 词），flat 用精简版
  （82 词，不出现 `raw` / `archive` / `WORKFLOW.md`）；两份首行都是 `<!-- zdiary-template: vN -->`。
  layered 初始化自动写，flat 只有 `ensureNotebook(cfg, signal, { withAgents: true })` / `zk-kit init --with-agents` /
  设置页「写入 AGENTS.md 模板」才写；已存在一律不覆盖。
  `WORKFLOW.md` 模板（改已有笔记的清单确认 + 三分类；不注入、不计预算，AGENTS 只留一行指针）
- `app/plugin.ts`：`ctx.inject(['systemPrompt'])` → 注册两段：`zdiary:notebook`（order 5190，一行当前笔记本名字 / 结构 / 路径 + 其余已配置库名，每步跟随会话 pin；**不进记忆预算**）、`zdiary:memory`（order 5200，`interpolate: false` —— 记忆是文件原文，
  `{{…}}` 一律原样保留：插值会让未注册变量在装配时抛错、`{{model}}` 这类被静默改写），`text` 是函数，每个 step 重新求值（按文件指纹 + 预算 + 日期缓存，变了才重读重算）；
  装配上下文带 `agent.id` 时按**会话工作区 + 该会话固定的笔记本**解析（`config/session`，和 `zk_*` 工具同口径）；
  别的会话切了默认值不会把已开的会话换库，裸装配才退回进程工作区 + 全局默认
- `zk_context` 工具：同一份 payload（含 `ratio` 用量），给「宿主没有 `systemPrompt`」和「人想核对被截断了什么」用；
  另返回 `notebooks`（名字 / 路径 / 结构 / 当前），没有提示注入时模型也能发现已配置的库
- `zk_memory_report` 工具：只读报告 MEMORY 现行条目的日期、词数、来源状态、计数与检索命中观测。
  `never` 表示条目超过 30 天且未观测到命中；观测关闭或数据不可用时不分档。命中只表示检索结果包含来源，
  不代表条目被使用或阅读。直接路径无需 zk，其他来源至多做一次有上限的扫描；细节见 [工具文档](zk-tools.md)。
- 设置页「记忆」：注入预算、人格上限；「目录与 group」：归档目录。
  快照里带 `memory.words/budget/truncatedWords/retiredWords/persona` 状态行；自检多一项「角色人格」

**Does not own.** MEMORY.md 写什么（agent 按 AGENTS.md 直接改文件，git diff 可审）；
哪些记忆该晋升（语义判断是 agent 的活，插件只做机械截断）；`MEMORY.md` 的写入路径 ——
它由人和 agent 直接编辑，`zk_append` / `zk_link` / `zk_supersede` 都会拒绝（追加会把记忆变成流水账，也丢掉「谁改的」这条审计线；后者还会把文件搬进 archive/）。
唯一的工具写入入口是 `zk_memory_write`：`add` / `retire` 仍追加并记录 DREAMS.md 审计；`verify` / `correct` 复用 core 的复核、纠错机制。语义判断仍由人裁决，插件不自动判真、不自动纠错。

### 复核与纠错

1. 用 `zk_memory_report` 或 `zk_dream` 得到完整 `claimId`；后者还给出来源、证据可达状态与上次裁决。可达性不等于结论正确。
2. 人核对证据后，用 `zk_memory_write` 的 `action: verify, claim_id, verdict` 预演；确认后传 `dry_run: false`。裁决可为 `pending`、`supported`、`contradicted`、`insufficient`；历史保存在 `.zk/memory-verifications.json`，也可用 `zk-kit verify --history --json` 查看。
3. 若需纠错，使用 `action: correct, claim_id, entry` 预演，查看直接来源和完全匹配的规则影响范围。新条目需带日期及可直接解析的活来源路径。确认后带 `expect_stamp` 和 `dry_run: false` 执行；保留原条目为退役历史，再检查 Recall 是否仍显示旧结论。影响范围并非全库语义审计，相关笔记仍需人工复核。

CLI 也支持 `zk-kit verify <claim-id> --verdict <verdict>` 和 `zk-kit correct <claim-id> --replacement '<条目>'`（默认预演，`--confirm` 才写）。

**技能优先时的操作顺序。** [技能优先](zk-tools.md#技能优先) 不改用户模板或记忆注入。先用 `skill` 加载 `zdiary`，再按指引用 `zdiary_open` 选档。周审用只读 `zk_lint` → `zk_dream` 收集材料，交给人裁决。确认要写记忆后：核对本会话固定的笔记本、预算与来源原文，仅用 `zk_memory_write` 预演，确认后带预演的 `expect_stamp` 写入。不支持的改写应交给人处理。

**人格层。** `PERSONA.md` 与 `MEMORY.md` 同级：根目录 meta，人类所有，
`zk_append` / `zk_new` / `zk_link` / `zk_supersede` 一律拒绝写入或搬移。
**缺文件 = 未启用，不报错**（payload 不多一个词，0.9 的库逐字一致）；`doctor` 给一条 `·`（不算装坏），
`zk_lint` 的 `persona` 桶给 missing / old / placeholder 三项数据；渲染时缺文件（未启用）不占行，
旧版或占位符才提醒 —— 默认库不该每次 lint 都多一条永久 ⚠️。
写入入口只有 opt-in：`zk-kit init --with-persona`、设置页「写入人格模板」、
`ensureNotebook(cfg, signal, { withPersona: true })` —— flat 与 layered 都不会自动多一个文件。
**注入顺序**：人格段永远在记忆段之前、**不参与记忆预算的截断**（超了只告警，点名 `personaBudgetWords`）。
新上限：`personaBudgetWords`（默认 240，范围 50–800）。
记忆载荷的缓存键包含真正影响它的大小项。

`truncatedWords` 在顶层、`retiredWords` 在 `files[]` 里分开报：`原 X` 从此只反映截断，退役单列一项。
人格段再拆 `contentWords`（正文，含文件标题，上限只看它）/ `noticeWords`（告警行）/ `words`（整段注入量）/ `overWords`；
`memoryUsage` 的 `headroom` 只按记忆侧算（`totalWords - personaWords`），dream 不再把人格误叫成「提示」。
`PERSONA.md` 首行版本标记后**紧跟 frontmatter**；解析前先 `stripPersonaMarker()`，再复用现有解析器。
**多 agent 边界**：当前只做「一本笔记本一份」；多个 agent 共库时它们会共用同一份 `PERSONA.md`，
所以在 per-agent 人格落地前先别在多 agent 共库里启用 —— 否则 A 的人格会串到 B。
为什么不分层不行：人设与事实混在 `MEMORY.md` 时，「我是谁」会跟「事实」一起被按日期丢、被预算截；
而 `AGENTS.md` 已是硬规则且永不截断，再往里塞 persona 只会挤掉 MEMORY。

`PERSONA_META_FILES` 只含 `PERSONA.md`；人格上限、注入顺序、版本哨兵都只服务这一份。
需要「别自动发布 / 别花钱」这类边界时，写进 `AGENTS.md`（工作约定）或 `PERSONA.md`（角色边界）。

**记忆层与事实层的一致性。** `MEMORY.md` 每条结论后附 `[[来源路径]]`（写进 AGENTS 模板；
`zk_memory_write` 的 `entry` 示例同口径，用路径式而非 `[[笔记标题]]`）；
`zk_lint` 的 `memoryLinks` 只做机械核对：先按稳定 id 查（`[[<id>]]` → 该笔记当前路径），
未命中再走原路径 → 加 `.md` → `archive/` 下同名 → 活笔记标题 / 文件名，
旧路径在 `archive/` 下找到同名（或活文件带 `status: superseded`）报 `superseded`，都找不到报 `missing`；
活 MEMORY 条目里显式写 `archive/` 的链接也报来源废弃；条目以外的历史引用不算漂移。另数 MEMORY.md 里有多少活条目没附链接（USER 不计；
`[[   ]]` 这种空目标不算来源）。`unlinked` / `undated` 与注入提示、记忆页共用 `memoryFormatDebt()`，
同一份 MEMORY 不会在三处给出三个数。
另有三项，都只报告：`undated`（条目首行没有 `YYYY-MM-DD`，退役行不计）、`retired`（`- [superseded …]` 条目数）、
`retiredBroken`（退役行的 `→ [[新结论]]` 解析不到活笔记）。注入会省略退役条目（notice 说明省略了几条），
但文件不删、不改。已确认来源路径废弃的活条目也会从注入、Recall 入口和容量淘汰预告中排除（`blockedEntries` / `files[].blockedWords`）；源文件变动会使缓存失效。标题或 ID 的不确定匹配不触发注入拦截；错误或未知来源仍由 lint / dream 报告。

**MEMORY 不只当注入载荷。** 宿主支持注入时 MEMORY 正文每轮都在系统提示里，
缺的不是「可见」，是「可导航」。
`zk_search` / `zk_query` / `zk_recall` 因此多一个可选 `entryPoints`，两种来源分开标 `via`：
- `via: 'result'`：条目指向**本次命中**的笔记 → 那条结论首行 + 路径（3.9.0 原语义，是注解）；
- `via: 'query'`：**条目本身命中检索词** → 来源不必在结果集里。这是索引该有的方向：关键词 → 卡号，
  而那张卡可以不含这个词。路径式 `[[notes/x]]` 直接读盘落地（`resolved: true`，0 子进程）；
  标题 / id 式且不在本批结果里时 `resolved: false`，只给入口名，渲染成「用 `zk_walk` 走进去」——
  不为补一次路径再起一个 zk 进程。
口径集中在 `lib/entry-points.ts`：条目切分 / 退役判断复用 `splitMemoryEntries` / `isRetiredEntry`，
`[[链接]]` 解析复用 `WIKI_LINK` / `resolveWikiTarget`（与 lint / dream 同一份）；退役行不计、显式 `archive/` 链接
不算活入口（旧结论归死胡同探针）。索引只用本次结果笔记建，所以**不扫库**；没有 MEMORY.md 或解析失败时整个键不出现，
老库输出与改动前一致。查询比对是机械的（空格分词 + CJK 二元组），最多 5 条，只做字符串比较 ——
「哪条更相关」仍是 agent 的活。
为什么要有：`zk_supersede` 只重写 `zk graph` 里的入链，meta 文件被 `excludedNames` 排除在图外 ——
链接不会跟着搬，`--broken-links` 也看不见。语义重复仍留给 agent，插件不碰。
稳定 ID 让来源链接可以选择不绑路径：写成 `[[<id>]]`（从笔记 frontmatter 读）时，改名后仍落到同一篇；
老笔记没有 id、链接也没写 id 时解析顺序与以前逐字一致。插件不把已有的 `[[来源路径]]` 自动改写成 id ——
回填属于写路径，单独一轮。

**Depends on.** `config/store`（`memoryBudgetWords` / `personaBudgetWords`，每次现读 —— 设置页保存后下一次工具调用就生效）、
`lib/meta`、`lib/persona-template`、`node:fs`；宿主的 `systemPrompt` 服务（可选，没有就只留 `zk_context`）。

**Public surface.** `buildMemoryPayload(cfg)`、`memoryUsage(cfg)`、`countWords(text)`、`formatFileShares(files, tocWords)`、`META_FILES`（别名 `MEMORY_META_FILES`）、
`PERSONA_META_FILES`、`PERSONA_TEMPLATE`、`stripPersonaMarker`、
`AGENTS_TEMPLATE` / `AGENTS_TEMPLATE_FLAT`、`TEMPLATE_VERSION` / `TEMPLATE_MARK`、`WORKFLOW_TEMPLATE`、
`WORKFLOW_VERSION` / `WORKFLOW_MARK` / `workflowVersionOf`。
笔记本侧：`writeAgentsTemplate(cfg)` / `writePersonaTemplate(cfg)`（缺才写，返回是否写入）与
`ensureNotebook(cfg, signal, { withAgents, withPersona })`。
`WORKFLOW.md` 不进 `META_FILES`（不注入），只在 `META_NAMES` 里（排除出检索、`zk_append` 拒写）。

**Rejected.** 只在会话开始时注入一次 —— 拒绝：改完 MEMORY.md 要等下一次会话才生效，还得自己实现「这条已经注入过」的去重。
用 `systemPrompt.context()` 而不是 `section()` —— 拒绝：`context()` 会被 `suppressRuntimeContext` 连带关掉，
多一个开关就多一种「记忆静默消失」。
依赖 DSH 自动加载 vault 根目录的 `AGENTS.md` —— 拒绝：不成立，
内置加载器只认「项目根 → cwd」链与用户级两份，vault 不在 cwd 祖先链上时完全读不到。

**Exceptions.** 中文按 2 字 1 词计（空白切分在中文上严重低估，预算会变成装饰）；
`AGENTS.md` 模板自己也得守这条预算：初版 310 词时 `bun run docs` 里的 `zk-kit doctor` 直接报
`✗ 记忆：310/300 词` —— 模板吃掉整个预算，MEMORY.md 就永远被截光。
现在 layered 实测 157 词、flat 82 词（单测锁 ≤190 / ≤90）；数字与版本标记都在 `src/lib/agents-template.ts`，
改模板时以那里的实测与单测为准，不要在这里另记一份。
`AGENTS.md` 是硬规则，单独超预算也不截断，只回显告警；文件内容里的 `</system-reminder>` 会被转义，
截断目录里的段落标题同样转义 —— 不许提前闭合插件自己的框；任何一份文件读不到都当作不存在，笔记本没建好时返回空载荷而不是报错。

**截断要归因。** 只说「已截断 83 词」等于没说：看的人（和模型）不知道是 AGENTS 太长，最容易把排查方向
带到「注入没挂载」上。所以「确实截断了、且总载荷没超预算」时额外点名
`AGENTS.md 占 120/200 词且不参与截断，留给 USER / MEMORY 的只有 80 词`；
没截断时一个字都不加（不为诊断污染每步的载荷），AGENTS 自己超预算时也不加（「预算不足」那条已经点了名）。
最终仍超预算时，点名**谁已经没法再丢**：`预算不足：内容 126 词，超出 50 词；MEMORY.md 126 词（已无更多可丢的段落）`
—— 只说「AGENTS 不截断」会把 MEMORY 的条目形状问题藏在后面（归因错误就是这样漏掉的）。
这条只写在 `buildMemoryPayload` 一处 —— 注入、`zk_context`、设置页、`doctor` 读的都是同一份载荷。

**接近上限就回显用量。** 增长是连续的、反馈是离散的：等到第一次截断才说话，正好是最坏的时刻（此时只能丢条目）。
所以未截断且 `words / budget ≥ 0.8` 时，在 notice 里加一行 `记忆已用 246/300 词（82%）`（数字已含这行提示本身）。
这一行**算进** `words`（否则数字是假的），加之前先检查「加上后仍 ≤ 预算」，放不下就整条不加 ——
宁可不说，也不让提醒本身把预算吃满。与「已截断」「预算不足」互斥，三者只会出现一个。
`zk_context` 另返回 `ratio`（两位小数，> 1 表示超预算），给模型和测试一个机器可读的用量。

**写 MEMORY 之前先看余量。** 不新增 `zk_memory_check`：容量就是 `zk_context` 的增量字段。
`words` / `totalWords` / `budget` 是 payload 的投影，`headroom` 与 `memoryUsage` 同口径（可为负）；
给 `proposed_entry` 或 `extra_words` 折算出 `extraWords` 并判 `wouldTruncate`，`dropCandidates` 预告「下一条会丢谁」
（首行摘要 / 日期 / 词数 / `reason`），顺序与 `oldestIndex` 一致：有日期按最旧、同日按位置靠后（召回信号生效时按最后召回，见下）、没日期退回尾部。
`format` 列 `undated` / `unlinked` / `retired`，取同一份 `memoryFormatDebt` / 退役计数。
同日 tie：`oldestIndex` 与 `dropCandidates` 共用一套次级键 —— 召回信号（15.2）开启且有条目带最后召回时间时，同日按「越久没被召回越先丢」，
两边 `suggestion` 明说是哪一套；否则仍按位置决胜，`fellBack` 不置位 ——
于是 `sameDateCount` 把并列条数摆出来、候选 `reason: same-date`，`suggestion` 明说「N 条同日，按位置决胜」，不假装有使用频率。
`zk_dream.memory` 与 `zk_lint.memoryLinks` 的 `undated` / `unlinked` / `retired` 也取同一份计数，周审入口直接看到格式债。
**可见性收敛在 `zk_context`，不改注入 notice**：注入载荷逐字节稳定，AGENTS 只留一句指针。全程纯读：不跑 zk、不写文件。
两份模板只在词数放得下时加指针（仍守 ≤190 / ≤90）。

**格式债摆到眼前，不代劳。** 「按日期丢最旧」要求条目带 `YYYY-MM-DD`，可参考库里 9 条结论
**全部没有日期** —— 淘汰只能退回按位置丢，而这件事原先只有人主动跑 `zk_lint` 才看得见。
`lib/memory-format.ts` 的 `memoryFormatDebt()` 机械数一遍（活条目总数 / 没日期 / 没 `[[来源]]`，退役条目不算；
`[[   ]]` 这种空目标不算来源），**这是唯一口径**：注入提示、记忆页、`zk_lint` 的 `memoryLinks.unlinked` / `undated`
都取它，同一份 MEMORY 不会在三处给出三个数。
注入在「记忆已用」或「已截断」那一行后面追加 `MEMORY 9 条没日期 · 3 条没来源`；
格式债**整条量过词数**，放不下就一句都不加（不许只剩半句），已经要说「只能按位置丢」时跳过没日期那半句，避免同一个数报两遍。
记忆页在用量下面单列一行 `格式：9/9 条没日期 · 0 条没来源 · AGENTS 模板 vN（当前 vM）`，
两个数直接取载荷里的 `formatDebt` / `templateVersion`（与注入同一份计算，不重读文件、不跑 lint；
模板版本只读首行标记）；没有 AGENTS.md 时 `templateVersion` 也是 0，靠 `files[].present` 区分「没模板」与「旧模板」，
不报模板这一项；三处都干净就不写这一行。两个字段也出现在 `zk_context` 的输出里（只读、不计词数）。
**只报告，不补日期、不猜来源** —— 那仍是人和 agent 的语义判断，插件只负责让缺口在每轮注入与周审入口里都可见。

**位置债摆到眼前（工作约定的机械可见性）。** `AGENTS.md` 里「新条目写顶部；超预算按日期丢最旧的一条」是纯 prose 约定：
写工具 `zk_memory_write` 固定往末尾追加（与「写顶部」相反），注入截断按日期丢的是**注入副本**、不是磁盘条目，
最旧日期一并列还由位置决胜 —— 三处都没有任何东西把违例摆出来，等于没有约束力。
`lib/memory-format.ts` 的 `memoryOrderDebt()` 机械数四样（退役行不算、没日期不参与排序、围栏示例不算条目）：
`outOfOrder`（日期新于其上方所有带日期条目的活条目数，>0 就是有新条目没写顶部）、`newestAt`（最新那条排第几）、
`oldestTies` / `oldestDate`（最旧那一档有几条并列 —— 「按日期丢最旧」不唯一时，实际由位置决胜）。
**这是唯一口径**：`buildMemoryPayload` 的 `orderDebt`、`zk_context`、`zk_lint.memoryLinks`、记忆页都取它，
同一份 MEMORY 不许给出四个数；`memoryCapacity.sameDateCount` 也改为读它，不再自己数一遍。
出口沿用格式债的形状：注入在「记忆已用 / 已截断」那一行后面追加 `N 条新条目没写顶部 · N 条并列最旧`，
**与格式债共用同一句、整条量过词数**，放不下就一句都不加（不许剩半句）；记忆页单列一行
`位置（工作约定核对）：1 条新条目没写顶部（最新在第 3 条） · 8 条并列最旧（2026-11-01，按位置决胜）`；
`zk_lint` 摘要行加同样两句；`zk_context.orderDebt` 给机器可读的四元组。
**只报告、不搬条目、不猜谁该留、不改 `formatDebt` 形状**（`additionalProperties: false` + 逐字节稳定是硬约束，
所以新字段走独立的 `orderDebt`）。不新增工具、不跑 zk 子进程、位置债本项不动 `oldestIndex` 的淘汰行为（同日的召回信号决胜见上文）：
按日期截断之后，位置本来就不再是截断正确性的前提，这里补的是「约定有没有被守」的可见性，不是把旧规则重新变成前提。

**三级切分。** 只按 `##` 小节切时，「`# 记忆` + 要点列表」这种最常见的形状一个小节都切不出来，
丢弃循环一次都不进，预算于是完全不生效（真机实测 880 / 449 / 895 词，`truncatedWords` 都是 0）。
现在按顺序降级：`##` 小节 → 顶层列表项（至少两条，缩进续行归上一条）→ 空行段落（首段作为 head）；
三级都跳过 ```` ``` ```` 围栏里的行 —— 代码块里的 `- ` 或空行不该被当成可丢弃的条目。
`head` 永远保留；MEMORY 的丢弃对象按**日期**选（见下），USER 与无日期条目仍从尾部往前丢。

**单节再降一层。** 只按 `##` 切还有个更隐蔽的形状：整篇只有一个 `## 结论`、结论全是列表 —
切出来正好一节，循环「只剩一节就不丢」，整篇照样绕过预算（参考库 12 条 444 词、15 条 525/500、
18 条 610/500 都是这个形状）。现在单节会把小节标题并进 `head`（永不丢），正文再按顶层列表项切一层，
**≥ 2 条才降级**（只有一条时没有可丢的粒度，仍交给「预算不足」点名）。截断循环每轮重判形态：
多节先丢整节；只剩一节且可降级就冻结标题、按条目继续丢 —— 否则多节文件丢到只剩一节也会停住。
`firstSection()` 的兜底随之变成「标题 + 第一条」，不然它对单节文件仍等于整篇，等于没裁。

**截断留目录，不静默消失。** 丢掉的段会合成一份紧凑目录（`MEMORY.md：§标题、§标题`），
标题取首行（去掉 `##` 或列表符号）、压到 40 字，最多 5 个；目录自己也算预算（载荷里的 `tocWords`，
`min(40, 20%)`：默认 500 词预算时封顶 40 词），
放不下时按标题数递减，一段都列不出就退化成一句用 `read` 读 `<笔记本>/MEMORY.md` 的指引。需要哪段由 agent
按当前任务决定 —— 装配层拿不到 query，插件也不猜相关性，只保证「被丢掉的东西仍然可发现」。
逐文件 `files[].originalWords` + `formatFileShares()` 让 `doctor` / 设置页能说清预算被谁吃掉。

**周节奏靠注入提醒，不装定时器。** 插件不跑 cron，但模型自己算「过了几天」不可靠，
所以把日期算术机械化：`DREAMS.md` 里写一行 `上次做梦：YYYY-MM-DD`，`buildMemoryPayload` 每步读它，
到期（≥ 7 天）才在载荷末尾加一句「该 zk_lint → zk_dream → 写 DREAMS.md 并更新这一行」。
四种静默/降级：没有 `DREAMS.md` 就说「从未整理过」（**冷启动**：否则这套节奏对从没跑过 `zk_dream` 的库
永远不生效）；有文件没日期行只说「无法判断」（不猜日期）；日期不合法同样只说明；
**整段提醒只在根目录有 `AGENTS.md` 时出现** —— 没采用这套工作约定的库不该每步被催。
这一行**不计入预算**、不参与截断，也不写进 `files` —— 它不是被注入的记忆，是给模型的一个机械提醒。
`zk_dream` 的日期口径与注入同源：日记按文件名、其他笔记按 frontmatter `date`、都没有才退回 `created` ——
补写旧日记（`zk_daily --date`）不会再把旧内容算成窗口内的新增，Loose ends 的日期也不会显示今天。

**条目生命周期。** 只增不减的记忆一定撞上限，撞上之后由三级切分按位置丢弃 —— 那不可审计。
所以 `AGENTS.md` 约定每条写 `结论（YYYY-MM-DD）[[来源路径]]`，退役写 `- [superseded YYYY-MM-DD] 旧结论 → [[新结论]]`，
行留在原处：`zk_lint` 数 `undated` / `retired` / `retiredBroken`，但**不删、不改**。

**截断按日期。** MEMORY 超预算时选**能解析出 `YYYY-MM-DD` 且日期最旧**的一条丢；同日期按文件位置靠后的先丢
（召回信号开启时改按最后召回时间，与 `dropCandidates` 预告 / `zk_context` 的 `suggestion` 同一套）；
一条都解析不出（老库）才退回从尾部往前丢。日期真校验：`2026-99-99` 不算，按「无日期」处理。
目录仍按原文件位置重建，不按丢弃顺序。这样「新结论写顶部」就不再是截断正确性的前提。
退到尾部丢且 MEMORY 里有没日期的条目时，notice 明说「MEMORY 有 N 条没日期，只能按位置丢」—— 不改模板，先说清代价。

**退役条目不过注入。** `lib/memory-format.ts` 是唯一切分口径（`splitMemoryEntries` / `isRetiredEntry` /
`entryDate` / `stripRetiredEntries`），memory / dream / lint 共用。注入前整条删除退役条目，notice 加一行
`已省略 N 条退役条目（见 MEMORY.md）`，这一行**计入预算**；`truncatedWords` 不算省略，只算被预算挤掉的正文。
磁盘、git、记忆页仍是原文 —— 「注入 = 原文去掉退役条目」。
dream 的判重分两步（顺序不能反）：`[[链接]]` 匹配用**原文**（退役行的 `→ [[新结论]]` 是合法的已晋升指针），
标题包含匹配用 strip 之后的正文（退役行里的旧标题不该再算已晋升，否则归档后复用同一标题永远进不了候选）。

**用量与退役材料。** `memoryUsage(cfg)` 只是 `buildMemoryPayload` 的投影：`words` 与 `payload.words` 同源
（含「记忆已用」提示行），`totalWords = countWords(payload.text)`（人格 / 框 / 做梦提醒 / notice 都在里面），
`personaWords` 是整段人格注入量，`headroom = budget - (totalWords - personaWords)` **可以为负**
（人格未启用时退化为：人格是独立层，不占记忆预算）。`zk_dream` 的结果因此多两栏：`memory`（上面五个数）与
`retireCandidates`（有日期且 > 90 天 → `stale`；`[[来源]]` 指向归档 / 不存在 → `source-superseded` / `source-missing`，
显式写 `archive/` 的链接是有意引用、不算来源断了 —— 与 lint 同口径；无日期无链接的不算候选）。只给材料，不自动退役、不写 MEMORY。

**flat 也能有约定。** `flat` 是默认结构，但自动写 `AGENTS.md` 会破坏「升级不多一个文件」的约定，
于是默认安装既没有约定、也没有周提醒（提醒只在根目录有 AGENTS 时出现）。改成 opt-in：
`zk-kit init --with-agents`、设置页「写入 AGENTS.md 模板」、`ensureNotebook(..., { withAgents: true })`；
`doctor` 在「有 MEMORY.md 但没有 AGENTS.md」时给一条 ⚠️（不是错误、不翻退出码）。
精简版只保留 flat 下成立的四条规则，路径里不出现 `raw/` / `archive/` / `WORKFLOW.md`。

**模板版本。** 模板是行为约定，每轮注入；老库的 `AGENTS.md` 停在旧版本时，agent 会一直按旧规则写。
但模板允许用户改，不能自动覆盖 —— 两份 AGENTS 模板首行写死 `<!-- zdiary-template: vN -->`，`zk_lint` 读它：
无标记按 v0 算；低于当前模板提示「旧版模板」，高于当前模板提示「模板版本比插件新」，都只报告、不改文件。
提示里**直接带上当前结构对应的新版模板全文**（`template.currentText`），不再让 agent 去找 `docs/features/memory.md`：
插件装进 DSH 后文档躺在 profile 的 `node_modules` 里，工作区外的读取可能被策略拦掉，给路径等于让它多搜几次。
反过来，标记**高于** `TEMPLATE_VERSION` 时（用户升过更新的插件又降级 / 手写了更大的号）照样报，但不给 `currentText`：
那是插件该升级，递旧模板等于让 agent 把规则改回去。
标记**等于** `TEMPLATE_VERSION` 时再查正文哨兵（`TEMPLATE_SENTINELS`，如「宿主不会自动加载」）：
还留着旧句 = 只把首行数字改成了 vN，报「标记与内容不符」并把当前模板全文给出。哨兵只查当前版本；
用户合法改模板被误报也只是提示，不覆盖。
标记固定 4 词、不带日期（带日期实测 6 词，白花 2 词）；改模板时 `TEMPLATE_VERSION + 1`。

`WORKFLOW.md` 不注入，但同样有版本：它用独立标记 `<!-- zdiary-workflow: vN -->` 与 `WORKFLOW_VERSION`，
`zk_lint` 的 `template.workflow` 单独核对（缺文件不报 —— flat 不写这一页）。
为什么要独立：v12 及更早两页共用一个号，升 AGENTS 时没人会想到还要改 WORKFLOW —— 真库里它就这样停在 v11，
而 lint 只读 AGENTS.md，「谁也没报」比报错更难查。`legacyMark` 点名旧共用标记，`detail` 是正文哨兵不符的原因。

**依据回对不进注入。** MEMORY 每条结论附 `[[来源]]`，`zk_lint` 核对的是「链接还指向活笔记吗」，
从来不是「结论跟原文对不对」。笔记是有损压缩的判断，真值常在笔记之外（本库 `## 出处` 里的外部 URL、`raw/` 里的原始材料），
而写入时模型看不到后面会发生什么，所以判断可能一开始就错。`zk_dream.evidence` 因此把每条现行结论与
`[[来源]]` 笔记、以及那些笔记出处小节里的原话 / 地址并排回显（两跳封顶、零 zk 进程；第一跳给第二跳预留名额），并用 `unverified`
数出「没有可回对原话」的结论 —— 缺口要记账，但**不判断结论对错**，裁决写进 `DREAMS.md` 由人做。
这些材料**绝不进注入**：MEMORY 已 455/500、含开销 497/500、余量 3，多一个词就会开丢；`DREAMS.md` 本来就
「从不注入上下文，也不进检索」，是它们的落点。同理不改 `memoryFormatDebt()` 的形状（`formatDebt` 在注入载荷里，
加字段会打破逐字节稳定）——`unverified` 与它共用 `splitMemoryEntries` / `isRetiredEntry` / `entryDate` 口径，
但只报在周审里。`evidence` 条件出现：没有活 MEMORY 条目时整键不出现，老库 `zk_dream` 输出逐字节不变。
