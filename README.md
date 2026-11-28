# dsh-zdiary-kit 3.18.4

> 给 [DSH](https://github.com/deepseek-ai/deepseek-harness) 装一个**内置 [zk](https://github.com/zk-org/zk) 的知识库 / 日记本**：
> 插件提供一键安装 zk（官方 release；设置页按钮或 `zk-kit install`）、自动建笔记本（zk init + 日记模板 + 日记 group），
> 然后给 agent 一组 `zk_*` 工具 —— 查、写、记日记、连双链，全部走 zk 自己的索引。
>
> 装好 zk 后不用先配环境：agent 第一次调用工具时就把笔记本建好；设置页里再调路径、重建索引、跑自检。

## 文档地图

README（本文）是导览与操作手册。实现口径、输出字段、边界与「为什么这么做」在 `docs/features/`：

| 想了解 | 看 |
|---|---|
| 17 个工具的参数、输出字段、每条守卫的边界 | [docs/features/zk-tools.md](docs/features/zk-tools.md) |
| 记忆注入、预算与截断、`AGENTS.md` 模板 | [docs/features/memory.md](docs/features/memory.md) |
| 内置 zk 安装、笔记本自举、group 收敛 | [docs/features/provisioning.md](docs/features/provisioning.md) |
| 设置页字段与宿主 API | [docs/features/settings.md](docs/features/settings.md) |
| 只读视图的四道门与已知限制 | [docs/features/readonly.md](docs/features/readonly.md) |
| 成本基线（子进程 / 字节 / p50 / p95） | [docs/bench-baseline.md](docs/bench-baseline.md) |

## 它给 agent 什么

**技能优先（默认关闭）**：在「设置 → 知识库（zk）→ 工具」打开并保存，或设置 `zk-kit config set skillFirst=true`，然后重载插件或重启 DSH。先用 `skill` 加载 `zdiary`。加载成功后才会出现 `zdiary_open`；按技能指引选档，内置工具从下一步起开放。会话恢复后先加载技能，再沿用已保存的档位；升级前的工作流选择不迁移。别名和笔记本固定规则不变。详见[技能优先](docs/features/zk-tools.md#技能优先)。

| 工具 | 干什么 |
|---|---|
| `zk_search` | 全文 / 标签 / 日期 / 断链 / 孤立笔记检索，返回标题、路径、标签、摘要与命中片段 `snippet`；中文自动并用子串、多词按覆盖度合并（`matchStrategy` 说明用了 `fts` / `regex` / `mixed`）；有 query 时默认按 FTS 相关性排序，显式 `sort` 才改顺序；`total` 只在结果完整（未截断）时给，触顶看 `hasMore` / `completeness`；带 `entryPoints`（MEMORY 的活条目：`via=query` 是「这条结论跟你的查询有关」，来源可以不在结果集里；`via=result` 是「这条结论指向本批结果」）与 `counterEntries`（归档里同名旧结论：`supersede` 的原因 + 被谁取代 —— 先看它，别把废掉的结论重新提出来） |
| `zk_query` | 结构化检索：按 type / status / 标签 / 目录 / 日期过滤，默认只看 active 且不含归档；`include_archived` 连归档一起查（此时未显式给 status 则不再默认过滤 active，也不再重复报死胡同 —— 归档已经在结果里）；中文多词同样按覆盖度合并、`snippet` 与 `total` 口径同 `zk_search`；`entryPoints` / `counterEntries` 与 `zk_search` 同口径 |
| `zk_recall` | 召回装配：先按 query / 过滤条件检索（与 `zk_search` 同一套检索与排序口径），再按词数预算 `budget`（默认 500）把命中笔记拼成一段可直接读的上下文；每条带标题、路径、`absPath` 与全文词数，放不下就整条丢弃、不切半句，被挡下的原因在 `notes[].reason`；`used` 一定不超过 `budget`（中文 2 字 1 词）；不读全文、不新增 zk 进程、不做重排 / 跨回合去重；`completeness` 沿用检索三态，装配过的 ≠ 全部命中；`entryPoints` / `counterEntries` 与 `zk_search` 共用同一份计算，`via=query` 的入口卡会排在装配正文之前（占同一份预算），放不下就置 `entryPointsInText=false` 并在正文外单列（不静默丢）；`fit: degrade`（缺省 `whole` 与旧版逐字节一致）时 detail 放不下的先降索引行档（`· 标题 — 前 40 词 · absPath`）再试一次，line 也放不下才丢，降级条数与 `notes[].resolution` 用 `degraded` 显式给出 —— 降级是状态，不是静默截断。命令行对应 `zk-kit recall`（`--fit degrade` 同口径） |
| `zk_walk` | 从一篇笔记出发走一跳邻居（只读）：`direction=both` 看反链 + 出链，`in` 只看谁链到它，`out` 只看它链到谁；种子写相对 / 绝对路径或精确标题 / 稳定 id（`[[标题]]` / `[[id]]` 也认），不精确命中就返回空、不会退回全库；按篇反查、不建全图（路径种子 2 个子进程），`limit` 硬顶 200，触顶 `completeness=partial`（邻居没列全，不代表没有）；每条邻居带 `section` / `linkLine`（那条边所在的小节与那一行 —— 没有它，同一篇种子的出链只有一串标题），只回标题 / 路径 / `absPath` / 摘要 / 那一行，全文仍用原生 read，**0 个额外子进程**。命令行对应 `zk-kit walk` |
| `zk_new` | 新建原子笔记（zk 生成文件名、套模板、写索引），可带摘要、标签与双链；`summary` 填进模板的 `## Summary`（正文里已写了这一节就不动，返回 `summaryApplied: false`）；`name` 可直接指定短文件名（不给则按标题生成，中文标题得到拼音长名）；layered 下不给 `dir` 就按 `type` 落位（source → notes/sources），两者都没有、或给的 `dir` 不在任何 group 里都直接报错；`tags` 落点只有一份：模板有 frontmatter `tags` 格就并进那一格（zk 同样索引它），没有这一格（flat / 自定义模板）才追加正文 `#tag` 行 —— 以前无论模板长什么样都写正文，`tags: []` 永远空着要人再补；`tagHints` 给出只差大小写或互为包含的已有标签（`界面层 ≈ 界面（12 篇）`），只提示、不阻断、不自动改；flat 下按标题查重，重复直接报错；归档里有同名旧结论只警告并带出废弃原因；type / authority 只有 layered 模板会写进 frontmatter；`raw/`、`archive/` 与根目录 meta 文件一律拒写（写进去会被排除出索引 / 被当成人写的工作面；归档只放 `zk_supersede` 搬进去的旧结论）；同目录里有「改一两个字」的相似标题时在 `similar` 里提示（带分数，只提示、不阻断）；中文笔记没有任何标签时在 `tagWarning` 里提示（只提示，不阻断）；正文第一行就是 `##` 时，模板的内容槽会被挤成空壳，`emptyTemplateSections` 点名（只提示，不改正文） |
| `zk_append` | 往已有笔记末尾续写（自动补空行，可先起二级标题）；根目录 meta 文件拒写 |
| `zk_daily` | 打开/创建某天的日记，并追加一条带时间的记录（layered 模板写进 `## Events` 的 `### HH:MM`，flat 追加到文件末尾的 `## HH:MM`） |
| `zk_link` | 在两篇笔记间加 `[[…]]` 双链（已存在不重复加；目标不存在会给出候选；链接追加到文末，已有 Links/链接 小节则不重复起标题）；meta 文件不作为来源或目标 |
| `zk_supersede` | 废弃过时结论：标 `superseded` + 写 `reason` + 搬进 `archive/` + 重写能精确匹配的 `[[旧路径]]` 入链（其它写法列进 `missingLinks`）；默认只预演；meta 文件不能废弃 |
| `zk_rename` | 改名 / 换目录并修断链：入链（`[[…]]` 与 Markdown 链接，保留 `#锚点` 与 `\|别名`）按实际解析结果改到新路径，根目录 meta 里的 `[[来源]]` 一起改，被搬走那篇自己的相对 Markdown 链接按新位置重算；默认只预演 |
| `zk_context` | 读知识库根目录的 `AGENTS.md` / `USER.md` / `MEMORY.md`（按注入预算截断）与角色人格 `PERSONA.md`（单独成段、不截断），并列出已配置的笔记本（名字 / 路径 / 结构 / 当前）；宿主支持注入时这些内容每轮已自动带进系统提示。改 MEMORY 前用它看余量：`headroom` / `wouldTruncate` / `dropCandidates` 说明「再加一条会丢谁」，给 `proposed_entry` 或 `extra_words` 就能预估；同日条目默认按位置决胜（`sameDateCount`），开了召回信号则按最后召回时间（与实际截断同一套），都不假装有使用频率；`orderDebt` 报「新条目没写顶部 / 最旧日期并列」的位置债（工作约定的机械核对，只报告不改条目） |
| `zk_memory_write` | 往 `MEMORY.md` / `USER.md` 末尾追加一条结论的**第一个 meta 写工具**；默认 `dry_run: true` 只预演、不动盘，`dry_run: false` 才真写（可带 `expect_stamp` 挡并发改动）。插件只做机械门：条目须是带 `YYYY-MM-DD` 与 `[[来源]]` 的顶层列表项、`[[来源]]` 要解析到活笔记、`add` 不能让注入载荷超预算（超了返回 `over-budget` + `dropCandidates`，**不静默截断**）；`action: retire` 追加 `- [superseded …]` 标记（退役条目不进注入，不做容量门）。不改一个字、不合并 / 替换、不自动补日期 / 来源、不提议退役哪条；每次真实写入把 pre-image 摘要与一行 diff 追加到 `DREAMS.md` 供周审复核。改已有条目仍用原生 edit；`WORKFLOW.md` 里写了「改 MEMORY 先预演」 |
| `zk_memory_report` | 只读 MEMORY 报告：现行条目的日期、词数、来源状态和 search/query/recall 的观测命中；`counts` 对全部现行条目统计，不受 `limit` / `band` 影响。`never` 表示条目超过 30 天且未观测到命中；观测关闭或数据不可用时不分组。命中只表示检索结果包含来源，不代表条目被使用或阅读。直接路径无需 zk；需要解析其他链接时最多做一次有上限的扫描，未能确认的来源标为未知。淘汰与退役仍看 `zk_context` / `zk_dream`。 |
| `zk_lint` | 体检：解析失败 / 断链 / 孤儿 / 无标签 / 单向链接 / 陈旧 / 重名标题 / 疑似重复标题 / 记忆链接失效 · 位置债（新条目没写顶部 / 最旧日期并列，只报告不搬条目） / frontmatter 缺字段 / 标签卫生 / 正文重复标签（整段只有 `#tag`、frontmatter `tags` 已覆盖：两处真相，只报告；`zk-kit tidy --fix` 收掉） / 模板版本 / 人格（缺失·旧版·比插件新·标记与内容不符·未填占位符）/ 日记时间轴（最近 90 天的空块·倒序·格式·位置）/ 空模板小节（`Content` / `Key claims` / `Quotes` 空着、正文写在了别的 `##` 下；日记不查），每类最多 50 条（单向链接的清单上限单独可调 `one_way_max` / CLI `--max`，1–500）；单向链接分出**出处链**（concept ↔ source 的跨类型边）：默认只给 `provenance` 计数与 `byType` 分布、不逐条列（那类边按惯例有向，补成互指清单只会把复核预算税掉），`include_provenance: true` 才列；`INDEX.md` 存在时核对它的「规模：N 篇非日记 / 最后更新」是否还跟得上实时数（只报告，不生成、不改写），非日记笔记到 150 篇且没有 `INDEX.md` 时提示一句；另给 `missingId`（缺稳定 id 的非日记笔记数，只提示不回填）；只报告不改写 |
| `zk_dream` | 晋升材料：窗口新增（机械筛掉 `informal` 与无标签，带正文摘要与入链来源）、已在 MEMORY 的、窗口外积压、daily 未完成项、被引最多（先按「被日记提到几天」排）；带 `missingId`（缺稳定 id 的非日记笔记数）；`evidence` 把每条现行 MEMORY 结论与来源笔记的出处原话 / 外部地址并排回显（两跳封顶、零 zk 进程、绝不进注入），`unverified` 数出「没有可回对原话」的结论 —— 只给材料，不判断结论对错；只报告 |
| `zk_stats` | 笔记数 / 标签数 / 断链 / 孤立 / 归档（superseded），顶层目录与前 10 个标签的实时分布；外加 `usage`：本地聚合计数（`walk` / `recall` / `entryPoints` / `counterEntries` 各用了几次，自某天起）—— 用来看「入口 + 一跳」这条路到底有没有被用上。只存计数，不记查询词、不记路径 |
| `zk_use` | 切换**本会话**用的笔记本（只影响这个会话，不改全局默认）；不带参数就列出现有的与当前固定的 |
| `zk_<别名>` | 笔记本 `.zk/config.toml` 的 `[alias]` 里定义的自定义命令（例如 `lucky = "zk list --quiet --format full --sort random --limit 1"`）注册成工具：调用等于 `zk <别名> [args]`，`args` 追加到命令里的 `$@`；输出按原样返回。紧邻别名上方的注释（或行尾注释）作为工具说明；改完 config.toml 要重载插件才会出现新工具。**默认关闭**，见下 |

别名工具在插件加载时读取各笔记本 `.zk/config.toml` 的 `[alias]` 段，把每个**未注释**的别名注册成 `zk_<别名>`（与内置 `zk_*` 撞名的别名会跳过）：
执行交给 `zk <别名>`，`$@`、管道与 `$SHELL` 语义都由 zk 处理，插件不拼 shell；交互式命令（如 `edit`）不适合工具调用。
工具名用 `zk_` 前缀而不是 `zk.`：DSH 的 function-name 契约只接受 `[A-Za-z0-9_-]`，点号会被 provider 拒绝。
别名是 config.toml 里的 shell 命令 —— 注册成工具就等于让 agent 能执行它，只保留自己信得过的别名。
它也不受内置 `zk_*` 的守卫约束：没有 meta 拒写、没有路径校验，`args` 里传 `--notebook-dir` 可以操作当前笔记本以外的库。
**默认不注册**（`aliasTools` 默认 false，关着时不读 config.toml）：在设置页「工具」组勾选，或 `zk-kit config set aliasTools=true`，再重载插件；
值只认 `true`（拼错的值会被归一化成 false 并在 `config set` 时回显）。

读全文不再包一层工具：`zk_search` / `zk_query` 的每条笔记、`zk_new` / `zk_daily` 的返回都带 `absPath`，直接传给 DSH 原生 `read` 即可；相对笔记本的 `path` 仍然保留，给双链和 `zk_*` 参数用。前提是宿主挂载了 DSH 的 fs 工具（默认 web profile 有）；精简 / headless 宿主没挂 `read` 时，读笔记要另配文件工具。

写笔记前 agent 会先 `zk_search` 查重；flat 笔记本的 `zk_new` 还会按标题再查一次，重复直接报错。
layered 笔记本的文件名是标题的 slug：英文标题自然得到英文文件名，短不短看标题本身；中文标题会变成很长的拼音名，要短名就在 `zk_new` 时传 `name`；老笔记不自动改名，**手工 `mv` 会断入链**，要改名用 `zk_rename`（默认预演，会重写引用）。
layered 下每篇笔记都要落在 group 里：`zk_new` 不给 `dir` 就按 `type` 选目录（source → notes/sources），没给 `type` 会直接报错；显式给的 `dir` 也要在某个 group 下（`notes/sources` 及其子目录，写 `notes/concept` 这种错字一样拦）—— `notes/` 根不属于任何 group，建在那里的笔记不套模板（没有 frontmatter，文件名是随机 id），所以这条路径一律不放过。
**稳定 ID**：`zk_new` 新建的笔记在 frontmatter 里写一个 10 位十六进制 `id`（主键不绑检索地址；flat 的笔记原本没有 frontmatter，会补一个只含 `id` 的最小块，正文形状不变）。老笔记、日记一律不回填；日记按日期命名、路径天然稳定，没有 id 也不计入缺口。身份判断先看 `id`、缺失才退回 `path`，所以 `MEMORY.md` / `USER.md` 的来源写 `[[<id>]]` 时，笔记改名后仍指向同一篇。`zk_lint` / `zk_dream` 报 `missingId`（缺 id 的非日记笔记数），只提示不改写；批量回填属于写路径，另开一轮。相似标题仍只是 warning，不升级为去重方案。
双链用相对路径（zk 的 `link-format = "wiki"` 认这个），所以 `--broken-links` 不会因为「按标题链接」而误报。

**多会话**：每个会话第一次调工具时，会把当时配置里的默认笔记本**固定**下来（落在 `~/.dsh/zdiary/sessions/`，
一个会话一份）。之后别的会话或设置页 / `zk-kit notebooks use` 切库，都不会把这个会话带到另一个库里 ——
记忆注入也跟着这个会话固定的那本走。要跟着换，就在**那个会话里**说「切到 X 库」（agent 调 `zk_use`）。
每轮系统提示里还会带一行当前笔记本（名字 / 路径 / 结构）和其余已配置库 —— 模型不用先调工具就知道自己在哪本、还能切到哪本。
设置页保存时带文件指纹，别处刚改过配置会 409 并要求确认，不会拿旧表单把别人的 `active` 覆盖回去。
路径找不到时，`zk_append` 还会顺手查别的笔记本里有没有同名笔记，并告诉你它在哪一本。

**长期记忆**：笔记本根目录放 `AGENTS.md`（工作约定）、`USER.md`（偏好）、`MEMORY.md`（精炼记忆），
插件会在每个 step 把它们注入系统提示（预算默认 500 词，设置页「记忆 → 注入预算」可改；
超了先丢 MEMORY 里**日期最旧**的一条（都没写日期才退回从尾部往前丢），
按 `##` 小节 → 顶层列表项 → 空行段落 三级降级切分（`# 记忆` + 要点列表这种最常见的写法也算数），
丢掉的条目 / 段落留一份目录（标题）—— 需要时用原生 `read` 读 `<笔记本>/MEMORY.md` 取回；
同日期按文件里靠后的先丢（开召回信号时改按最后召回时间，与 `zk_context` 预告同一套），所以带日期的条目不会因为写在底部就先被删；
同时明确告诉你截了多少、谁已经没法再丢）。用到预算 80% 以上时还会回显一行「记忆已用 246/300 词（82%）」
（数字已含这行提示本身）—— 先合并或退役旧条目，别等第一次截断。
笔记本提示是单独的一段，不占这 500 词预算。
DSH 自带的 AGENTS.md 加载只看「项目根 → 当前目录」链，**不会**读笔记本根目录，所以别指望宿主帮你加载 —— 是插件自己读、自己注入。
记忆条目的格式约定在 `AGENTS.md` 里：每条写 `结论（YYYY-MM-DD）[[来源路径]]`；退役写成
`- [superseded YYYY-MM-DD] 旧结论 → [[新结论]]`，行留在原处。注入时会**省略退役条目**（并回显省略了几条），
但文件本身不动 —— git 与记忆页仍看得到「这里曾经有过什么」。
`flat` 结构默认**不写** `AGENTS.md`（从 0.1.0 升级过来的库一个文件都不多）；要约定与周提醒就显式
`zk-kit init --with-agents`，或在设置页点「写入 AGENTS.md 模板」—— 已存在的文件绝不覆盖。
模板首行有 `<!-- zdiary-template: vN -->` 版本标记：老库的 `AGENTS.md` 是旧版时 `zk_lint` 只提示，不自动改；标记比插件新时提示升级插件；标记等于当前版本但正文还留着旧句时按「标记与内容不符」报（只改数字不算合并）。`WORKFLOW.md` 另有自己的 `<!-- zdiary-workflow: vN -->` 标记，`zk_lint` 的 `template.workflow` 单独核对（旧共用标记、只改号、比插件新都各有说法）。

**角色人格**：根目录还可以放 `PERSONA.md`（名字 / 身份 / 语气 / 边界）。它与 `MEMORY.md` 同级：人和 agent 直接编辑，`zk_append` / `zk_new` 一律拒写，
**缺文件 = 未启用**（旧库行为一个词不变）。它单独成段、永远在记忆段之前注入，**不参与记忆预算的截断**：
超了只告警（`zk_context` / `doctor` / 记忆页都会点名），不会静默丢掉半份人设。
两个上限可以分开调（设置页「记忆」组）：记忆 500 · 人格 240。
人格超了只在**人看的界面**点名（`zk_context` 回复、`doctor`、记忆页、设置页），不写进系统提示，也不自动截断；没有人格的库不多一个词。
写入是 opt-in：`zk-kit init --with-persona` 或设置页「写入人格模板」，已存在的文件绝不覆盖。
设置页的按钮不依赖 zk 初始化：笔记本还没建好时也能先写人格文件（只建根目录与文件，不碰 `.zk`），
写完会提醒你仍需要点「初始化 / 补建」建库。
**边界**：当前只做「一本笔记本一份」人格；多个 agent 共用一个库时先别启用，等 per-agent 人格落地 ——
否则 A 的人格会串到 B。

模板首行有版本标记：已有文件不会被覆盖，`zk_lint` 会把它报成旧版、并把新版全文附在报告里 —— 自己挑要哪几条搬过去。
两种模板**各有各的版本号**：`AGENTS.md` 是 `<!-- zdiary-template: vN -->`，`WORKFLOW.md` 是 `<!-- zdiary-workflow: vN -->`
（v12 及更早两页共用一个号，只升 AGENTS 的人不会想到动 WORKFLOW —— 真库里就这样静默落后过一版）。
`WORKFLOW.md` 缺文件不报（flat 初始化就不写这一页）；旧共用标记、只改版本号、比插件新，各有各的说法。

维护用 `zk_lint`（结构体检 + 记忆链接核对）和 `zk_dream`（晋升候选 / 拒绝原因 / 未完成项）：两个工具都**只读**；
写 `MEMORY.md` / `DREAMS.md` 由 agent 按 `AGENTS.md` 自己决定（`zk_memory_write` 是唯一例外：按机械门往 `MEMORY.md`
末尾追加一条结论，并自动往 `DREAMS.md` 追加改前摘要与 diff）—— 机械活留在插件，语义判断留在可审计的地方。
`zk_dream` 会先读一遍 `MEMORY.md`：已经晋升过的（`[[链接]]` 命中，或条目里直接写了标题）移出候选、单列「已在 MEMORY」，
不会每周原样重复（退役行里的旧标题不算已晋升，但退役行里的 `→ [[新结论]]` 仍算）；
窗口外仍未晋升的进 `backlog`，漏做一次不会永久掉队；不传 `days` 时窗口 = 距 `DREAMS.md`
「上次做梦」的天数（没有就 7 天）。被引排行先按「被日记提到几天」（`daysMentioned`）排，入链数只作并列次序 ——
日记是这个插件里唯一按时间记录真实工作的层，空信号只说明日记里没写过，不等于没被用过。
`zk_dream` 还会回一行**记忆余量**（内容词 + 提示 = 总量，余量按总量算，可以为负）和「可考虑退役」的条目
（来源已归档 / 不存在、或超过 90 天没复核）—— 只给材料，不写任何文件。
带上 `evidence` 后，每条现行结论会与它的 `[[来源]]` 笔记、以及那些笔记「出处 / 引文」小节里的原话和外部地址并排列出
（第二跳只走出处里的 `[[链接]]`，两跳封顶；`raw/` 不进索引但路径式来源照样读得到）。`unverified` 数出
「没有可回对原话」的结论 —— 笔记是有损压缩的判断，真值常在笔记之外，拿原话回来对才看得见错判断；
插件只把材料摆出来，结论对不对仍由人写进 `DREAMS.md` 裁决，材料绝不进每轮注入。
库超过全图统计上限时不再建全图统计入链（默认 2000 篇，设置页「工具 → 全图统计上限」可调；
0 = 永不建全图）：结果带 `graphSkipped: true` 与生效的 `graphBudget`，
被引数与 `topCited` 为空 —— 那是「没算」，不是「没人引」。
`zk_lint` 会核对 `MEMORY.md` / `USER.md` 里的 `[[来源路径]]` 是否还指向活笔记 ——
`zk_supersede` 只重写笔记之间的入链，meta 文件不在图里，链接不会跟着搬，`--broken-links` 也看不见。
来源也可以写 `[[<稳定 id>]]`（见上）：链接解析先按 id 落到那篇笔记的当前路径，改名后不会漂。
改名同理：`zk_rename` 会把入链（按篇反查 `--link-to`，不再建全图）和根目录 meta 的 `[[来源]]` 一起改到新路径，被搬走那篇自己的相对 Markdown 链接也按新位置重算 —— 手工 `mv` 会一次断掉这三处。
插件不跑定时任务：`DREAMS.md` 开头写一行 `上次做梦：YYYY-MM-DD`，注入里就会按 7 天节奏提醒该整理
（没做过就提示先跑一次；没有 `AGENTS.md` 的库不提醒）。

## 装

```bash
# 1) 装插件（本地目录 / 发布后的包名都行；仓库带 dist，装的时候不编译）
dsh plugin --profile web add "link:/path/to/dsh-zdiary-kit"
# 发布后：dsh plugin --profile web add dsh-zdiary-kit

# 2) 重启一次 DSH（bundle 层要重启才组装）
```

> 从源码跑：`bun install && bun run build`（只在你改过源码时才需要）。

重启后三处可见：

- **工具**：会话里直接问「用 zk 帮我记一条：……」，模型就能看到 `zk_*` 工具；
- **设置页**：DSH「设置 → 知识库（zk）」；
- **只读视图**：`http://127.0.0.1:<DSH 端口>/dsh-zdiary-kit/view`（设置页底部「只读视图」直达）。

> 不想让插件装 zk 也行：系统里有 `zk`（`brew install zk` / `go install github.com/zk-org/zk@latest`）
> 就直接用；也可以把路径填进设置页的「zk 路径」。

## 第一次用

装好 zk 的前提下，什么都不用点：

1. agent 第一次调 `zk_new` / `zk_daily` / `zk_search`，插件先 `ensureNotebook`——
   建目录 → `zk init` → 写 `.zk/templates/daily.md` → 往 `config.toml` 补 `[group."daily"]`；
2. 如果本机没有 zk，工具会明确告诉你「找不到 zk 可执行文件」，此时去设置页点
   **安装内置 zk**（从 GitHub 官方 release 下 `zk-v<版本>-<平台>.tar.gz`，解到 `~/.dsh/zdiary/bin`，
   装完真跑一次 `zk --version` 才算成功）。装完会回显下载源：设了 `ZK_DOWNLOAD_BASE` 就明确标成
   「自定义镜像」并给出实际 URL —— 上游 release 不带校验和，至少让你知道刚才信任了谁；
3. 点 **自检** 看八项：zk、笔记本、日记模板、日记 group、结构、长期记忆、角色人格、索引。
   zk / 索引会真起进程，笔记本 / 模板 / group / 结构直接读磁盘与配置，长期记忆会重算一遍载荷。

## 设置页里有什么

| 分组 | 字段 | 说明 |
|---|---|---|
| 笔记本 | 当前笔记本（下拉） | 切换 = 改**新会话的默认值**（`active`）；每个会话首次使用时固定一本，跑着的会话不跟着变 —— 要跟过去用 `zk_use`。切换保存后自动建好目标笔记本（幂等，不动已有笔记） |
| 笔记本 | 每个笔记本一行：路径 + 结构 | 路径空 = `<会话工作区>/zdiary`（在工作区内，agent 能直接读写）；相对路径按工作区解析；也可以指向任何已有 zk 笔记本。结构（`flat` / `layered`）是**每个笔记本自己的**，行里直接选。**删除只移除配置，磁盘目录与笔记保留** |
| 目录与 group | 笔记子目录 / 日记子目录 | 默认 `notes` / `journal`（全局共用，不按笔记本分开） |
| 目录与 group | 日记 group 名 | 默认 `daily`，初始化时自动补配置 |
| 目录与 group | 归档目录 | `supersede` 后搬到这里（保留原相对路径），默认 `archive` |
| 记忆 | 注入预算（词） | AGENTS + USER + MEMORY 的合计上限，默认 500（中文按 2 字 1 词） |
| 记忆 | 人格上限 | PERSONA.md 240（不截断、超了告警） |
| 写入 | 默认标签 / 单次读取上限 | 新笔记自动带标签；`zk-kit read` 与别名工具的输出上限 |
| 工具 | 全图统计上限（篇） | 库超过这个篇数时不再建全图：`zk_dream` 跳过入链统计，`zk_lint` 的单向链接改按篇反查；默认 2000（0–10000，上限 = 扫描上限），0 = 永不建全图 |
| 工具 | 把 `[alias]` 注册成工具 | 复选框，默认关。打开后 `.zk/config.toml` 的 `[alias]` 变成 `zk_<名>` 工具；**加载时才注册**，勾完保存要重载插件 |
| zk | zk 路径 / 内置版本 | 路径空 = 自动找；版本默认 0.15.7 |

按钮：**保存** · **初始化 / 补建（按钮上带当前笔记本名）** · **重建索引** · **安装内置 zk** · **自检** · **只读视图** · **刷新**；
同一个按钮随状态换字：没建过叫「初始化笔记本 *名*」，缺目录 / 缺 `AGENTS.md` 叫「补建 *名* 的目录」。
分组标题直接标了作用范围：**笔记本**那组是每个笔记本自己的，其余分组都是全局（所有笔记本共用）。
字段是先改在本地、点保存才落盘 —— 不点保存 = 什么都没发生；保存后工具下一次调用就用新值（配置每次现读）。

## 只读视图（人看的）

笔记本不只是 agent 的：浏览器打开 `/dsh-zdiary-kit/view` 就能读，和 DSH 同一个端口，**不另开端口**。
页面是服务端渲染的 Web 1.0 风格：无 JS、无前端构建、可打印、`curl` / `lynx` 也能看。

| 地址 | 内容 |
|---|---|
| `GET /dsh-zdiary-kit/view` | 首页：最近更新、日记、已归档（superseded）、标签；`?q=` 搜索，`?p=note&path=…` 正文 + 出链 + 反链，`?p=tags` / `?p=tag&tag=…` 标签（`type=` / `status=` 纯 GET 过滤），`?p=memory` 四份记忆文件 + 预算 |
| `GET /dsh-zdiary-kit/feed.xml` | 最近 30 篇的 RSS 2.0（与首页「最近更新」同一口径，不含归档） |
| `GET /dsh-zdiary-kit/api/notes?q=&tag=&type=&status=&limit=` | 只读列表（`limit` 1–200，默认 50；带 `type` / `status` 时与页面同口径，连归档一起查） |
| `GET /dsh-zdiary-kit/api/note?path=…` | 单篇正文（笔记本内相对路径） |

**只读是真的只读**：只放行 GET / HEAD（其余 405），不调 `ensureNotebook` / `init` / `index` / `install`，
不返回 zk 路径、配置文件路径与文件系统绝对路径，`.zk/` 和根目录 meta 文件按路径也打不开。
**不要求登录、也不套 DSH 的浏览器 cookie**：`curl` 和 RSS 阅读器直接就能读；代价是它只认回环
（Host 与对端地址都要是 127.0.0.1 / localhost / ::1）。所以 DSH 必须监听回环地址（默认就是）：
绑到局域网 IP 时这个视图在本机也打不开，同时也绝不会暴露到网上。
正文全部转义、不解析原始 HTML；markdown 只渲染标题 / 段落 / 列表 / 引用 / 代码块，链接只放行 http(s)、mailto 与站内路径。
没初始化或 zk 跑不起来时，页面给一句提示，`feed.xml` 与 `api/*` 回 503 —— 不喂 200 的空频道，免得阅读器把「插件坏了」缓存成「没有新笔记」。
列表与详情读出 zk 索引里的结构：每行带 `type` 小字（原始 zk 值，不翻译）与 `status` 徽标（`superseded` 一眼能认出来），标签页按 `type` / `status` 收窄（纯 GET 查询串，无 JS）。
首页连归档一起扫：被 `zk_supersede` 搬进 `archive/` 的旧结论在「已归档（superseded）」一节重新可见（`zk_*` 用 `include_archived` 查得回，人看的页面不再被排除口径吞掉），
「最近更新」「日记」与标签计数仍只算 active，归档那一节只列最近 50 篇。笔记页补上「出链」小节（反链一直有，出链原来只在 `zk_walk` 里），出链与反链都连归档一起看 ——
指向旧结论的边正是「为什么换了结论」的线索。`feed.xml` 与「最近更新」同口径，不推归档。

视图没有会话，只能看**插件进程工作区**解析出的那本笔记本（与设置页一致）；写入仍然只走 agent 的 `zk_*` 与 CLI。
细节见 [docs/features/readonly.md](docs/features/readonly.md)。

## 多个笔记本

配置里可以放好几个笔记本。`active` 是**新会话的默认值**：还没 pin 的会话、以及设置页的计数与自检看它；已经有 pin 的会话看自己那本（下面会讲）：

```json
{
  "notebooks": {
    "default": { "path": "", "structure": "flat" },
    "work": { "path": "~/work/zdiary", "structure": "layered" }
  },
  "active": "work"
}
```

- `notebooks`：名字 → `{path, structure}`。名字只接受字母、数字、`_` 与 `-`（1-32 字符）；路径为空就是 `<会话工作区>/zdiary`，相对路径按工作区解析。老写法（名字 → 裸路径字符串）照常读，结构继承全局缺省。
- **路径与结构都是笔记本自己的属性**：`work` 可以是 layered 而 `default` 还是 flat，互不牵连。
- `active`：**默认**笔记本的名字（新会话用）。每个会话第一次调工具时会把当时的 `active` 固定成自己的 pin
  （`~/.dsh/zdiary/sessions/`），之后改这里不会带动已开的会话；本会话换库在会话里说一声（`zk_use`）。名字不存在、非法时退回 `default`。
- 顶层 `notebook` 与 `structure` 是**派生的**（`notebooks[active]` 解析后的绝对路径 / 该条目的结构），只在内存里、不落盘也不可写；可写的是条目里的 `notebooks[名].structure`（`zk-kit config set structure=…` 改的就是当前笔记本那一条）—— 磁盘上笔记本只有一个真相，就是 `notebooks` + `active`。
  老配置里那个单独的 `notebook` 字段（和全局 `structure`）读进来会**一次性**迁进 `notebooks.default`，之后不再互相覆盖。
- **共享的是全局项**：笔记 / 日记子目录、`daily` group、归档目录、注入预算、全图统计上限 —— 这些不按笔记本分开。
  改子目录 / group 名后要跑 `zk-kit groups --fix` 让 `.zk/config.toml` 跟上；归档目录非空时不允许改（不自动迁移文件）。

```bash
zk-kit notebooks                     # 列出所有笔记本（* 是当前那个；[flat/layered] 是各自的结构）
zk-kit notebooks add work work-zdiary
zk-kit notebooks use work            # 切换并自动建好目标笔记本（幂等）
zk-kit notebooks
zk-kit notebooks remove work         # 从配置移除（只删配置，磁盘目录与笔记保留；至少留一个；删的是当前那个就自动切到剩下的第一个）
zk-kit notebooks
```

设置页里改「当前笔记本」下拉、改路径 / 结构、新增 / 删除，最后点 **保存** 落盘；命令行 `zk-kit notebooks …` 改的是同一份配置。
保存带文件指纹：页面打开期间别处（别的会话 / CLI）改过配置就 409，页面刷新成最新值再让你确认一次，不会拿旧表单覆盖。
删除笔记本只是从配置里移除条目（设置页会先确认）：磁盘上的目录与笔记原样保留，加回同名条目就能继续用。
空 / 相对路径按**会话工作区**解析：设置页显示的是**插件进程工作区**下的解析结果，agent 在别的会话里调用时可能落在它自己的工作区 —— 要固定位置就写绝对路径。
**切换即就绪**：`use`（和设置页保存时切换）会顺手把目标笔记本建好 —— `ensureNotebook` 幂等，缺了才补，不动已有笔记；
改路径 / 新增**不**自动建目录（防手滑把库建到打错的路径上），切过去再建。
新笔记本的结构跟当前那个一致；要改某个笔记本的结构，切到它再 `zk-kit config set structure=layered`（或用设置页那一行的下拉）。

## 笔记本长什么样

```
<notebook>/
├── .zk/
│   ├── config.toml          # zk init 生成；插件只追加缺失的 group，别的一字不动
│   ├── notebook.db          # 索引（SQLite；zk list / tag / graph 都靠它）
│   └── templates/
│       ├── default.md       # zk 自带：# {{title}}

{{content}}
│       └── daily.md         # 插件写：# {{format-date now "%Y-%m-%d"}}

{{content}}
├── notes/                   # 普通笔记（文件名由 zk 生成，如 notes/f2sj.md）
└── journal/2026-10-29.md    # 一天一篇，文件名就是日期
```

追加到 `config.toml` 的只有这一段（已有同名 group 就跳过）：

```toml
[group."daily"]
paths = ["journal"]

[group."daily".note]
filename = '{{format-date now "%Y-%m-%d"}}'
template = "daily.md"
```

### 改了目录 / group 之后

插件**不会自动重写**已有的 `[group.*]`：你改过 `notesDir` / `dailyDir` / `dailyGroup` 后，
`zk-kit init` 只追加缺失的 group，不会把旧 paths 改掉（也不会有两个 group 抢同一路径）。
差异由 `doctor` / `groups` / 设置页报告，确认后用显式修复：

```bash
zk-kit groups           # 默认 dry-run：逐组打印期望 / 实际
zk-kit groups --fix     # 只改 dsh-zdiary-kit 自己写的 group：paths 行或旧组头改名
```

`--fix` 写前备份 `.zk/config.toml.bak`，只改 paths 与组头；自定义的 `template` / `extra` / 注释 / 别的 group 一字不动。
两个 group 要落到**同一条路径**时它拒绝写（整轮不改，并在 `groups` / `doctor` / 设置页里报出来）——
`dailyGroup` 改名且 `dailyDir` 没变时，`--fix` 直接把旧组头改成新名字，不追加第二个日记组。

`archiveDir` 是另一条硬规则：**旧归档目录非空时拒绝改**。插件不迁移归档文件，改了会让废弃笔记重新进入检索、
统计也会把它们算成活跃 —— 先手动迁移，或保持原值。空目录 / 不存在的目录可以改。

### 分层结构（可选）

给某个笔记本选 `layered`：设置页笔记本那一行的结构下拉，或切到它后 `zk-kit config set structure=layered`
（等价于改 `~/.dsh/zdiary/zdiary.config.json` 里**那个条目**的 `structure` —— 结构是每个笔记本自己的），
再点 **初始化 / 补建**（或 `zk-kit init`）会补出：

```
<notebook>/
├── raw/            # 原始材料，只读
├── AGENTS.md       # 工作约定（模板由插件写入；插件每轮注入）
├── WORKFLOW.md     # 改已有笔记的细则：先列清单、三分类（不注入，按需读）
├── notes/
│   ├── sources/
│   ├── concepts/
│   ├── entities/
│   └── patterns/
└── archive/        # superseded 的笔记搬到这里（保留原相对路径）
```

外加 `source.md` / `entry.md` 两套模板与 source / concept / entity / pattern 四个 group
（`entry.md` 三处共用，`type` 与 `authority` 由 `[group.X.extra]` 注入），
以及根目录两份模板：**`AGENTS.md`**（写之前查重 / MEMORY 条目格式与每周整理节奏；检索策略交给工具接口，不写进模板）
与 **`WORKFLOW.md`**（改已有笔记前先列受影响清单等确认，再按 temporal / context variant / contradiction 三分类动手）。
`WORKFLOW.md` 不进每轮注入 —— 它低频但重要，塞进 `AGENTS.md` 会把 500 词预算挤到 MEMORY 没位置。
**只建目录与模板，不搬已有笔记**；已存在的模板与 `AGENTS.md` / `WORKFLOW.md` 一律不覆盖。
`flat` 也可以有工作约定：`zk-kit init --with-agents`（或设置页「写入 AGENTS.md 模板」）写一份精简版
（≤90 词，不出现 `raw` / `archive` / `WORKFLOW.md`），已存在不覆盖；不想要就一个字节都不多。
反过来，配置是 `flat` 但盘上留着 `notes/concepts` 之类的分层目录时，`doctor` / 设置页 / 每轮注入都会提示
「新建笔记会落在 `notes/` 根」—— 只报告，不搬文件、不改配置（`archive/` 不算漂移：跑过一次 supersede 就会自建）。
切回 `flat` 同理：只改配置，已建出来的 `raw/` `archive/` 不会被删 —— 所以切换是「随时可逆」的，代价只是目录留在那里。
`zk-kit config set` 会把被归一化改掉的值回显出来（例如 `structure=xyz` → 实际 `flat`），不会"命令成功但没生效"。
注意：从 flat 升级时旧的 `daily.md` 已存在，因此不会自动换成带 Events / Observations / Loose ends 的 layered 日记模板；
想要三节模板，先备份并删掉 `<notebook>/.zk/templates/daily.md`，再点「初始化 / 补建」。
设置页的结构**以配置为准**：配置是 `layered` 但磁盘缺目录时只显示告警（底部按钮会变成「补建 *名* 的目录」），不自动建、不自动删。`raw/` `archive/`
与根目录的 `AGENTS.md` / `MEMORY.md` / `USER.md` / `DREAMS.md` / `INDEX.md` / `WORKFLOW.md` 不进检索与笔记 / 标签 / 断链 / 孤立统计；
`archive/` 的归档数由 `zk_stats` 单独统计（`archived` / `superseded`）。`-x` 传绝对路径：它是相对 cwd 解析的，传相对名在换工作目录后会静默失效。

## 检索路径：入口、一跳、死胡同

除了全文索引，插件还给了三条「该看哪篇」的路，都是本地读、不新增 zk 进程：

- **入口**：`MEMORY.md` 每条活条目就是一张「概念 → 入口卡」。`zk_search` / `zk_query` / `zk_recall` 的 `entryPoints`
  里 `via=query` 表示这条结论跟你的查询有关 —— 它指向的笔记**可以不在本次结果里**（路径式来源直接落地；
  标题式只给入口名，用 `zk_walk` 跟进去）。
- **一跳**：`zk_walk` 从任意一篇出发看邻居，每条带 `section` / `linkLine`（这条边在哪一节、哪一行）。不做 depth 2 / 递归 / 全图游走。
- **死胡同**：`counterEntries` 把 `archive/` 里同名（或标题高度相似）的旧结论带出来，附废弃原因与被谁取代 ——
  `zk_supersede` 的旧结论默认不进检索，所以 **「库里没有」不等于「从来没出现过」**；0 命中时也会拿查询词比一次。

`zk_stats.usage` 记各工具被调了几次（只存计数，不记查询词、不记路径），落在 `<笔记本>/.zk/dsh-usage.json`。

## 索引与「写后可读」

zk 的索引（`.zk/notebook.db`）是缓存：文件落盘不等于能搜到。插件在写入**落盘之后**记一个 dirty 标记
（`.zk/dsh-index-state.json` 里的 `generation` / `indexedGeneration`），下一次任何读（检索 / `zk_lint` / `zk_dream` / `zk_stats`）
之前先补一次增量 `zk index`，最多等 15 秒：

- 建完 → 这次读到的就是新内容（`zk_append`、`zk_link`、`zk_new` 带 `summary`、改名、归档都覆盖）；
- 建不完 / 失败 / 另一个进程正在建 → 这次读「**完整但可能过期**」的索引，并打一条
  `[zdiary] 索引刷新还没完成…`（同一次写入只打一遍）；dirty 保留，下次读再补；
- 半库不读：db 不完整（missing / interrupted）时 flush 不接手，交给冷建守卫 —— 小库自己补完，
  大库报「索引在建」，绝不退回读半截索引。

插件进程与 `zk-kit` 命令行共用一把跨进程锁，不会同时跑两个 `zk index`（两个并发只会撞 SQLite 写锁）。

**外部编辑**（编辑器 / agent 原生 `Edit`，不经 `zk_*`）插件感知不到：`zk-kit doctor` / `zk_lint` 只按笔记本顶层目录的
mtime 粗判 —— 新增 / 删除 / 改名会提示「索引可能落后」，**改已有笔记的正文不会**（目录 mtime 不变）。
改完正文要让 `zk_search` 搜到，点一次「重建索引」；文件内容本身没有被动过。

## zk 从哪来（优先级）

1. 设置页「zk 路径」（显式指定，最优先）
2. `$ZK_BIN`
3. `PATH` 里的 `zk`
4. 插件内置：`~/.dsh/zdiary/bin/zk`（Windows 为 `zk.exe`）

四级都找不到就报错并给出安装提示。内置安装只信「跑得起来」：
下载 → `tar -xzf`（需要系统 tar，Win10+ 自带）→ `chmod 755` → `zk --version` 通过才算装好。
国内网络可设 `ZK_DOWNLOAD_BASE` 换镜像（默认 `https://github.com`）。

## 命令行（人也能用）

装好插件后命令叫 `zk-kit`（包里声明了 `bin`）；从源码跑就把 `zk-kit` 换成 `bun src/cli.ts`。
下面这一块是**可跑清单**：`bun run docs` 会在临时 vault 上逐条真跑（`bun run smoke` 也会带上），
拼错子命令、漏必填参数、引用不存在的路径都会当场变红。

```bash
zk-kit init                          # 建库 / 补齐目录、模板、group、AGENTS.md（幂等）
zk-kit init --with-agents            # flat 库也写一份精简版 AGENTS.md（已存在不覆盖）
zk-kit init --with-persona           # 写 PERSONA.md 人格模板（缺了才写，已存在不覆盖）
zk-kit persona                       # 人格状态：用量 / 上限 / 体检（只读）
zk-kit groups                        # 对照配置与 .zk/config.toml 的 group（默认 dry-run）
zk-kit groups --fix                  # 只改插件建的 group 的 paths / 组头（写前备份 .zk/config.toml.bak）
zk-kit new --title "示例笔记" --body "正文" --tags demo --type concept
zk-kit search --tags demo --limit 5
zk-kit recall 示例 --budget 200        # 召回装配：按词数预算拼一段可读上下文（只读）
zk-kit daily --entry "今天把 zk-kit 跑了一遍"
zk-kit lint --stale-days 90          # 体检（只读；--links-only / --include-provenance / --max 500）
zk-kit dream --days 7                # 晋升材料（只读）
zk-kit tidy                          # 正文重复标签：预演要收哪些标签段（默认 dry-run，不改文件）
zk-kit tidy --fix                    # 只删「整段只有 #tag 且 frontmatter 已覆盖」的段落；幂等
zk-kit query -- -t demo --limit 5    # 透传 zk list：--notebook-dir / --format / -x 会被替换掉
zk-kit index
zk-kit config get structure          # 看一个配置项（不传键 = 全量）
zk-kit config set structure=layered  # 只落盘配置，不建目录 —— 目录要 zk-kit init 补
zk-kit doctor                        # 自检：zk / 笔记本 / 模板 / group / 结构 / 记忆 / 人格 / 索引
```

按路径用的子命令（`<…>` 要换成真实路径，所以不放进可跑清单）：

| 子命令 | 用法 |
|---|---|
| 读 | `zk-kit read notes/f2sj.md`，或 `zk-kit read --query 搜索词`；`--max-chars` 可调 |
| 续写 | `zk-kit append notes/f2sj.md --text "追一段" --heading 后续` |
| 双链 | `zk-kit link notes/a.md "某篇标题"` |
| 一跳 | `zk-kit walk notes/a.md --direction both --limit 10`（`--limit` 是**每个方向**的上限；种子也可写精确标题 / 稳定 id；按篇反查、不建全图） |
| 指定目录 | `zk-kit new --title 标题 --dir notes/concepts`（layered 下 type 由目录所属 group 决定，目录必须在 group 下）；也可以只给 `--type concept`，目录跟着类型走；两者都没有、或目录不在 group 里都会报错 |
| 指定文件名 | `zk-kit new --title 很长的中文结论标题 --name 短文件名`（只换文件名，标题与正文不动；不给就是拼音 slug） |
| 带摘要 | `zk-kit new --title 标题 --summary "一句话"`（写进模板的 `## Summary`；正文里已写了就不覆盖并告警） |
| 装 zk | `zk-kit install 0.15.7`（下载约 10 MB → `~/.dsh/zdiary/bin`，不在可跑清单里） |

除 `doctor` / `help` / `config set` 外，其余子命令加 `--json` 输出结构化结果。
`config set` 只认白名单键，值会被同一份归一化处理（`structure=xyz` 落盘成 `flat` 并回显），
与设置页共用一套告警口径。区别只有一处：`config set` **只改配置不建目录**；设置页保存时如果把 `active` 切到另一本，会顺手 `ensureNotebook` 建好目标库。`structure` 改的是**当前笔记本**的结构。
派生键不接受单键赋值：`notebook=…`（纯派生）与 `notebooks=…`（整体映射）会直接报错并指路 `zk-kit notebooks …`。
装好插件后也可以直接用 `node <插件目录>/dist/cli.js …`。

## 权限

分两处落盘，会话文件策略对它们的影响不一样：

| 位置 | 里面是什么 | `workspace-write` 下 |
|---|---|---|
| `<工作区>/zdiary`（默认笔记本） | 笔记、日记、AGENTS.md | 在工作区内：agent 直接 `Read` / `Edit` 就行 |
| `~/.dsh/zdiary` | 配置、内置 zk、缓存 | 在工作区外：agent 写会被拒；插件自己在宿主进程里读写，不受影响 |

所以普通用法保持 `workspace-write` 即可，不需要 `danger-full-access`。两点例外：

- **笔记本故意放到工作区外**（多个项目共用一个库）：agent 直接 `Read` / `Edit` 会被拒，报
  `file access denied under workspace-write mode`。要么把那个目录加进 `additionalWritableRoots`
  （只解决写），要么开会话到 `danger-full-access`。就算不放开，`zk_*` 工具照常能用 ——
  它们走插件自己的 `node:fs` 和 `zk` 子进程，不经这层策略。
- **工作区按会话算**：`zk_*` 每次调用都从宿主拿这次会话的 cwd（`exec.agent.id` → `sessions.get(id).header.cwd`），
  默认笔记本就是 `<会话工作区>/zdiary` —— 同一个宿主进程开多个工作区，各看各的，不用重启也不用改配置。
- **注入与工具同口径**：系统提示里的 AGENTS / USER / MEMORY 也按会话工作区解析（装配上下文带 agent 时），
  记忆注入和 `zk_*` 看的永远是同一份；不带 agent 的裸装配（预览之类）才退回进程工作区。
- **显式配置优先**：笔记本写绝对路径就钉死；写相对路径（如 `zdiary`）则按上面那个工作区解析。
- 拿不到会话上下文的调用（设置页、`zk-kit` 命令行）退回**进程工作区**：
  `$DSH_WORKSPACE` → 进程 cwd（每次现读，不是启动时定死）。

## 排错

| 症状 | 真正原因 |
|---|---|
| 工具列表里没有 `zk_*` | 宿主没有 `tools` 服务（或插件没启用）；看 DSH 日志里的 `[zdiary]` 行 |
| 「找不到 zk 可执行文件」 | 没装也没点「安装内置 zk」；或填了错的「zk 路径」 |
| 「这个目录还不是 zk 笔记本」 | 笔记本目录配错了，点「初始化 / 补建」 |
| 设置页 404 | `cordis.patch.yml` 里的 `name:` 与安装后的包名不一致 |
| 设置页 503 | 宿主没有 `connection` 服务，信任栅栏按 fail-closed 拒绝（工具不受影响） |
| 安装 zk 报「解包失败」 | 系统没有 `tar`；手动解包后把 `zk` 放进 `~/.dsh/zdiary/bin` |
| 搜索结果不全 | 先看两点：① 刚写过的内容（`zk_append` / `zk_link` / `zk_new` 带 `summary` / 改名 / 归档）本来会在下一次读之前自动补一次增量索引；补不上或别的进程正在建时，日志里会有 `[zdiary] 索引刷新还没完成…`，dirty 会留到下次读再补。② 真正补不上就点「重建索引」（`zk index`），或确认文件没被 `.zk/config.toml` 的 `exclude` 排除。**外部直接编辑（不经过 `zk_*`）改已有笔记的正文，插件不会感知**：`zk-kit doctor` / `zk_lint` 只按顶层目录 mtime 粗判「索引可能落后」，新增 / 删除 / 改名才触发，改正文不触发 —— 改完正文要能搜到就点一次「重建索引」 |
| 工具报「索引还没建好 / 索引不完整」 | 大库第一次建索引，或上次建到一半被中断：插件在后台跑 `zk index`，最多先等 15 秒就返回，过一会儿重试即可；**不要同时再手动跑 `zk index`**。反复失败就点「重建索引」看完整报错 |
| 自检报「✗ 长期记忆：N/预算 词」 | AGENTS + USER + MEMORY 写太长：先压缩，或在设置页调高「注入预算」（超预算时注入先丢 MEMORY 里日期最旧的条目，一条日期都没有才退回从末尾往前丢） |
| 体检报「记忆链接：N 条失效」 | `MEMORY.md` / `USER.md` 里的 `[[来源]]` 指向的笔记已归档或删除：改成 `archive/` 下的新路径，或改指活笔记；显式写 `archive/` 的链接不算失效 |
| 体检报「N 个条目没写日期 / 已退役」 | 按 `AGENTS.md` 的格式补 `结论（YYYY-MM-DD）[[来源路径]]`；退役行写 `- [superseded …] 旧结论 → [[新结论]]`，行留着不删（注入时会省略退役条目，文件本身不动）。只报告 |
| 体检报「N 条超过 90 天未复核」 | 条目的日期太旧：确认结论还成立就改日期，否则按退役格式写一行 `- [superseded …]`。`zk_dream` 的「可考虑退役」会给同一批材料 |
| 体检报「AGENTS.md 是旧版 / 无版本标记 / 标记与内容不符」 | 模板升级过，老库不会自动覆盖（可能有你自己的改动）：`zk_lint` 的输出里会直接附上新版模板全文，按需合并到自己的 `AGENTS.md`；合并完内容再改首行标记，只把数字改成 vN 会被正文哨兵发现。不合并也能用，只是少新加的约定 |
| 体检报「人格版本比插件新」 | 文件里的标记来自更新版本的插件：插件才是旧的那个，别改文件里的版本号，升级插件后再看 |
| 体检报「疑似重复标题」 | 同目录里有两篇标题只差一两个字（二元组相似度 ≥ 0.6，或短标题被长标题包含）。只报告：确认是同一结论就用 `zk_supersede` 合并，不是就留着 |
| 体检提示「正文重复标签」 | 旧版本 / 手工写入的笔记把 `#tag` 也写进了正文，与 frontmatter `tags` 成了两份真相（zk 取并集：只改 frontmatter 不会让旧标签失效）。先跑 `zk-kit tidy` 看清单（默认预演），确认后 `--fix`：只删「整段只有 hashtag 且 frontmatter 已覆盖」的段落；正文有、frontmatter 没有的标签只报不动（删了会丢、并集复活旧词，人裁） |
| 体检提示「笔记已到 150 篇（不含日记）」 | 检索开始变糊的拐点，但插件不生成 `INDEX.md`（静态索引会过期）。用 `zk_stats` 看目录 / 标签分布决定先读哪里；真要总索引就自己写，提示会消失 |
| 中文搜索只回来几条 | `zk_search` / `zk_query` 对含中文的查询都会 FTS + 子串各跑一次并合并（`matchStrategy: mixed`）：FTS5 不切中文，整串查询只匹配字面量。多词查询（如「记忆 召回」）会自动切成词做 alternation、按覆盖度排序，命中句进 `snippet`。0 命中时会提示换更短的词或按 tags 查 |
| 体检报「frontmatter 缺字段」（layered） | 缺 `type` / `status` / `authority`：索引把缺失落成空串，`authority=informal` 这类机械门对它们静默失效。按模板补上即可；flat 不查这一项 |
| 体检 / 做梦报「稳定 ID：N 篇没有 id」 | 老笔记没有稳定 id 属预期：`zk_new` 新建的笔记会自动写，插件**不批量回填**（回填是写路径，要单独一轮）。想让 `MEMORY.md` 的来源链接在改名后不断，把来源写成 `[[<id>]]`（从笔记 frontmatter 读）。日记按日期命名，不计入 |
| `doctor` 提示「记忆在跑，但缺 AGENTS.md」 | `flat` 默认不写工作约定：跑 `zk-kit init --with-agents`，或设置页点「写入 AGENTS.md 模板」（已存在不覆盖） |
| 提示「盘上有分层目录，但配置是 flat」 | 以前是 layered、后来改成 flat（或手工搬过目录）：新建笔记会落在 `notes/` 根、不套模板。要么把配置改回 layered，要么把这些目录移走；插件只提示，不动文件 |
| `read` / `edit` 笔记本报 `file access denied under workspace-write mode` | 笔记本被指到了工作区外。读也只能走原生 `read`（`zk_read` 已移除）：把笔记本放回工作区（默认 `<工作区>/zdiary` 就是为此选的），或把目录加进 `additionalWritableRoots`，或开会话到 `danger-full-access` |
| 设置页出现「结构是 layered，但缺目录」 | 配置与磁盘不一致（换过机器 / 手动删过目录）：点「补建 *名* 的目录」，别手改配置去将就磁盘 |
| 切了笔记本，笔记数对不上 | 每个笔记本各自一份 `.zk/` 索引与笔记：切换是换库，不是合并；`zk-kit notebooks` 看当前是哪个 |
| 新建时提示「归档里有同名旧结论」 | 允许复用标题，但先 `read` 归档那篇，确认不是同一个错误；插件只警告、不拦 |
| 往 `raw/` 写笔记报「只读」 | `raw/` 被排除出索引，写进去的笔记不会报错、只是永远搜不到；所以 `zk_new` / `zk_append` / `zk_link` / `zk_supersede` / `zk_rename` 直接拒绝。结论写到 `notes/`；原文留在原位，用原生 `read` 读 `raw/xxx.md` 或直接读文件对照 |
| `config set notebook=…` 报「派生值」 | `notebook` 是 `notebooks[active]` 解析后的派生值、不落盘也不可写：改路径用 `zk-kit notebooks add 名 路径`，切换用 `use` |

## 开发

笔记本初始化和 zk 操作由独立维护的 `zk-kit-core` 提供。插件按 GitHub 提交锁定核心。构建时将核心运行文件复制到 `dist/zk-kit-core/`，让 DSH 从插件目录直接加载。

更新核心时，在核心仓库运行 `bun run build`，将 `dist/` 随源码一起提交并推送。回到插件仓库，在 `package.json` 中更新核心依赖的提交 SHA，运行 `bun install` 更新锁文件，再运行 `bun run check`。

- 源码全是 `.ts`；宿主半边用 `tsc` 编到 `dist/`（普通 ESM，DSH 用 Node 加载）；
  浏览器半边 `client.ts` 零 import，`postbuild` 把 tsc 补的 `export {}` 删掉，并检查没有顶层声明
  （DSH 会把多个插件的 `client.js` 拼进同一个 combo 脚本，顶层 `const` / `function` 会撞名导致插件不激活）。
- `bun run typecheck` · `bun run build` · `bun run test`（真起 zk）·
  `bun run smoke`（加载 dist：17 个内置工具各跑一遍 + 12 条路由（设置 8 + 只读 4）都发真实请求（`/install` 只验非法版本，不下载），并检查输出 schema 在 DSH 支持的子集内）·
  `bun run docs`（把 README / docs 里 `zk-kit …` 代码块在临时 vault 上逐条真跑；`smoke` 末尾会带上）·
  `bun run fixture`（生成 1k / 10k 规模夹具；库规模 / 链接密度与各用例的 10k 实测、复跑方法见 `docs/bench-baseline.md`；
  `--links-per-note` 决定链接密度 —— 建索引成本主要花在链接上，产出目录自带 `.zk/config.toml`，进去 `zk index` 即可）·
  `bun run bench`（成本表：逐用例真起 zk，记子进程数 / 回传字节 / 峰值 RSS / p50 / p95 与库的篇数 / 链接数；默认 1k、3 轮；
  全量 10k 实测与复跑方法见 `docs/bench-baseline.md`）
- **耗时差两个数量级**：`bun run test` 约 2 min（真起 zk；机器快慢能差一倍）；`fixture` 百毫秒级；`bench` 默认 1k 约十几秒，
  10k 上光一条 `graph.full` 就是 30 s、冷建索引几分钟。所以 `bench` **不在** `check` / CI 里，跟测试完全分开，不会因为你跑测试而变慢。
- `bun run test` 会先按插件自己的顺序找 zk（配置 → `ZK_BIN` → PATH → `~/.dsh/zdiary/bin`），跑完要求 **skip = 0**：
  集成测试跳过一律按失败处理，否则「全绿」可能是「什么都没跑」。要换 zk 就 `ZK_BIN=/path/to/zk bun run check`。
- `dist/` 随仓库提交：`dsh plugin add github:…` 不会触发安装时构建（pnpm 默认禁止 git 依赖跑构建脚本）。
  所以 `bun run check` 里串了一道 **dist 漂移闸**（`bun run check:dist`）：dist 有未提交改动、而 src 已经干净时报错
  （源码提交了、dist 没跟上）；src 也还脏时跳过 —— 本地改源码时 dist 本来就是脏的，那不是漂移。
  **发版前**：release commit 之后 src 已干净，再单独跑一次 `bun run check:dist`；开发期这道闸一直跳过，
  不能把 `bun run check` 全绿当成「dist 已核对」。
- CI（`.github/workflows/ci.yml`）在 ubuntu 上装 zk 后跑 `check` + `smoke`，和本地两条命令完全一样。
  它兑现的是那两个安全网：测试 **skip = 0**、README 里的命令**真跑** —— 靠人记得跑是不够的。

### 目录

```
src/
├── app/plugin.ts                 # 装配：信任栅栏、工具注册、路由门（唯一组合点）
├── config/                       # paths（唯一路径真相）+ store（默认值/白名单/归一化）+ session（会话级笔记本）
├── lib/
│   ├── zk.ts                     # zk 唯一的调用面：解析二进制、list/new/append/link/daily/graph、路径守卫
│   ├── alias.ts                  # 读 .zk/config.toml 的 [alias]（工具注册用，不执行）
│   ├── frontmatter.ts            # 只改 status / superseded-by 这类标量，其余行原样保留
│   ├── meta.ts                   # meta 文件清单（注入 3 份 / 排除 7 份，一个真相）
│   ├── lint.ts / dream.ts        # 巡检与做梦：只报告，绝不写文件
│   ├── recall.ts                 # 召回装配：按词数预算拼装检索结果（只读）
│   ├── notebook.ts               # 自举：zk init + 日记模板 + group 配置（幂等）
│   ├── install.ts / platform.ts  # 内置 zk：平台映射、下载、解包、验证
│   ├── tool.ts                   # 最小 JSON Schema 构造 + 输入校验（裸注册工具自己兜）
│   ├── lock.ts                   # 跨进程文件锁（写配置时用，O_EXCL + stale 清理）
│   ├── dsh.ts                    # 宿主契约（纯类型，编译后为空）
│   └── exec.ts / http.ts / json-file.ts
├── features/
│   ├── zk-tools/feature.ts       # 17 个内置工具 + [alias] 别名工具
│   ├── settings/                 # 宿主 API + 浏览器 section
│   └── readonly/                 # 只读视图：GET-only 路由 + Web 1.0 渲染（无 JS）
└── cli.ts                        # zk-kit 命令行
```

## 卸载

```bash
dsh plugin --profile web remove dsh-zdiary-kit
rm -rf ~/.dsh/zdiary          # 内置 zk + 配置；笔记本在工作区里（<工作区>/zdiary），要删自己来
```

## License

MIT
