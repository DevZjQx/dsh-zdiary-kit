# dsh-zdiary-kit 4.0.0

给 [DSH](https://github.com/deepseek-ai/deepseek-harness) 增加知识库和日记本。插件通过 [zk](https://github.com/zk-org/zk) 检索和写入 Markdown 笔记，提供 agent 工具、记忆注入、设置页和本机只读视图。

## 装

```bash
dsh plugin --profile web add "link:/path/to/dsh-zdiary-kit"
```

请替换成仓库的实际路径。仓库附带 `dist/`，安装后重启 DSH 以加载插件。从源码修改后运行 `bun install && bun run build`。

## 第一次用

1. 打开 DSH「设置 → 知识库（zk）」，点 **安装内置 zk**。已有可用的系统 `zk` 时可直接使用，也可在设置页填写「zk 路径」并保存。
2. 点 **初始化 / 补建**，或在会话里说「用 zk 帮我记一条……」，让 `zk_new`、`zk_daily` 或 `zk_search` 首次调用时自动准备笔记本。
3. 点 **自检**，查看 zk、笔记本、日记模板、group、结构、记忆、人格和索引状态。

## 设置页里有什么

| 要做什么 | 如何操作 |
|---|---|
| 改笔记本位置 | 编辑该笔记本的「路径」并保存。空路径用工作区的 `zdiary/`，相对路径从工作区解析，跨工作区共用请填绝对路径。 |
| 选结构 | 在该笔记本行选 `flat`（默认）或 `layered`，保存后点 **初始化 / 补建**。补建时保留已有笔记和模板。 |
| 改共享目录与 group | 在「目录与 group」编辑并保存。笔记、日记、归档目录与日记 group 默认是 `notes`、`journal`、`archive`、`daily`。出现 group 差异时先跑 `zk-kit groups` 查看。确认后可用 `zk-kit groups --fix` 修复核心生成的组。 |
| 启用工作约定或人格 | 用 **写入 AGENTS.md 模板**（flat 库缺文件时可见）或 **写入人格模板**。已有文件会保留。 |
| 调整预算 | 「记忆」设注入预算（默认 500 词）与人格上限（默认 240 词）。「工具」设全图统计上限（默认 2000 篇，0 为禁用）。 |

字段编辑后点 **保存** 才会生效。页面打开期间 CLI 或另一个会话改过配置时，页面会载入最新值，请核对后重新保存。设置页和只读视图按插件进程工作区解析路径，agent 工具按会话工作区解析。字段和接口见 [设置页](docs/features/settings.md)。

## 多个笔记本

用设置页新增、删除笔记本或切换「当前笔记本」，保存后生效。新增和改路径只写配置，切换到另一笔记本时会尝试补建目标库。删除只移除配置条目，保留磁盘文件。

设置页或 CLI 切换的是**新会话的默认笔记本**。会话首次使用笔记本时会固定当时的选择，后续工具和记忆注入跟随该会话。要换库，在该会话里说「切到 work 库」（`zk_use`）。已固定的笔记本被移除时，会话回到当前默认库。

## 日常操作

- **查找和阅读**。用 `zk_search` 查全文、标签和日期，用 `zk_query` 按类型、状态或目录过滤。拿到 `absPath` 后用 DSH 原生 `read` 读全文，宿主需挂载文件工具。用 `zk_walk` 查看一跳出链和反链。
- **写笔记和日记**。先 `zk_search` 查重，再用 `zk_new` 新建笔记、`zk_append` 续写、`zk_link` 加双链。用 `zk_daily` 记录当天事项。分层库新建普通笔记时要选类型或提供有效的 group 目录。正文自己写了 `## Summary` 之类的模板小节也没关系，建完会并进模板槽；返回里的 `id` / `sections` 够核对形状，不必再读一遍。
- **PTC（run_code）里**。工具是程序里的 typed stub：只读用 `Promise.all` 并发，写用普通 `for` 循环（写调用本身串行）；`zk_new` 传 `on_conflict: "skip"` 撞名不中断，`zk_link` 默认 `ok:false` 软失败、要失败即停传 `strict: true`。每轮是新进程，别指望上一轮的变量。
- **管理记忆**。宿主支持注入时，笔记本的 `AGENTS.md`、`USER.md` 和 `MEMORY.md` 随每步系统提示载入。可选的 `PERSONA.md` 单独注入，超出人格上限会告警，正文仍完整保留。用 `zk_context` 看注入内容和余量，用 `zk_memory_report` / `zk_dream` 核对来源及裁决，再用 `zk_memory_write` 预演追加、退役或复核，经确认后执行。修改现有条目时直接编辑 `MEMORY.md`。记忆条目格式和整理流程见 [记忆注入](docs/features/memory.md)。

「工具」中的**技能优先**默认关闭。开启并保存后重载插件或重启 DSH，先用 `skill` 加载 `zdiary`，再按指引用 `zdiary_open` 选档（`read` → `write` → `read_write` → `all`，写笔记直接开 `write`）。恢复会话时先重载技能，即可继续使用已保存的档位。详见 [技能优先](docs/features/zk-tools.md#技能优先)。

自定义 `[alias]` 工具默认关闭。在设置页开启并重载插件后，笔记本别名会注册成 `zk_<名>`。别名由 zk 执行，可运行 shell 命令，没有内置工具的路径与写入守卫，请只启用可信别名。参数与边界见 [agent 工具](docs/features/zk-tools.md)。

## 只读视图（人看的）

在设置页底部点 **只读视图**，或访问 DSH 同一端口下的 `/dsh-zdiary-kit/view`。页面可看最近更新、日记、归档、标签和记忆，也提供 RSS 与 JSON。视图只接受回环访问，使用设置页所见的默认笔记本。路由和限制见 [只读视图](docs/features/readonly.md)。

## 命令行（人也能用）

包声明的命令是 `zk-kit`。若未加入 PATH，可用 `node <插件目录>/dist/cli.js`，从源码可用 `bun src/cli.ts`。CLI 与设置页共享配置，CLI 按 `$DSH_WORKSPACE` 或当前目录解析相对路径。

```bash
zk-kit init
zk-kit notebooks
zk-kit new --title '示例笔记' --body '正文' --tags demo --type concept
zk-kit search --tags demo --limit 5
zk-kit daily --entry '记一条日记'
zk-kit groups
zk-kit doctor
```

`zk-kit --help` 列出更多子命令。核心库文档的 **CLI 指南**涵盖独立安装、zk 查找顺序、配置默认值和多笔记本命令。**笔记本指南**涵盖 flat / layered 布局、模板、group 修复和索引维护。两个指南可从 [zk-kit-core README](https://github.com/DevZjQx/zk-kit-core) 进入。

## 权限

默认笔记本在会话工作区的 `zdiary/`，通常保持 `workspace-write` 即可。笔记本位于工作区外时，原生文件工具受 DSH 文件策略限制，插件自己的 `zk_*` 工具仍可访问已配置的库。配置、会话记录和内置 zk 默认存放于 `~/.dsh/zdiary/`。插件首次调用建库与设置页操作的区别见 [笔记本自举](docs/features/provisioning.md)。

## 排错

| 症状 | 操作 |
|---|---|
| 工具列表里没有 `zk_*` | 确认插件已启用、宿主提供工具服务。开启技能优先时先加载 `zdiary` 并选档。查看 DSH 日志中的 `[zdiary]`。 |
| 找不到 zk 或安装失败 | 检查「zk 路径」，或再试「安装内置 zk」。内置安装需要系统 `tar`，自定义下载镜像和查找顺序见核心库 CLI 指南。 |
| 不是 zk 笔记本，或分层目录缺失 | 核对当前笔记本的路径与结构，然后点 **初始化 / 补建**。 |
| 设置页 404 / 503 | 404 时核对 `cordis.patch.yml` 的 `name:` 和安装的包名。503 时检查宿主的 `connection` 服务。 |
| 改了笔记但搜不到 | 外部编辑已有正文后点 **重建索引**。如果插件报告后台正在建索引，等一会儿再试。仍找不到时核对笔记本和 `.zk/config.toml` 的排除规则。 |
| 切库后会话仍指向旧库 | 在那个会话用 `zk_use`，设置页的「当前笔记本」只切换默认值。 |
| 自检报告记忆超预算 | 在设置页查看用量，按需精简记忆或调整注入预算。 |

## 开发

插件在 `package.json` 中按标签锁定 `zk-kit-core`，构建时将核心运行文件复制到 `dist/zk-kit-core/`。笔记操作、记忆解析、来源解析、证据追踪及复核共用核心实现；DSH 保留中文模板、注入预算、工具与界面适配。更新核心依赖时先在核心仓库构建并推送含 `dist/` 的标签，再更新插件的核心依赖标签，运行 `bun install` 和 `bun run check`。

- `bun run typecheck`、`bun run build` 和 `bun run test` 核对源码与构建。测试需要真实 zk，跳过集成测试会判失败。可用 `ZK_BIN=/path/to/zk bun run check` 指定二进制。
- `bun run smoke` 验证构建后的工具和路由，并运行 `bun run docs`。后者在临时笔记本执行 README 和 `docs/features/` 中整块的 `zk-kit` 示例。
- 发布提交后运行 `bun run check:dist` 确认 `dist/` 跟随源码。源码有未提交改动时，此检查会跳过。
- 大库夹具、成本实测和复跑方法见 [成本基线](docs/bench-baseline.md)。

## 卸载

```bash
dsh plugin --profile web remove dsh-zdiary-kit
```

需清理配置与内置 zk 时可另行删除默认的 `~/.dsh/zdiary/`。先确认没有其它插件实例或 CLI 在共用这份配置。笔记本保留在各自的配置路径。

## License

MIT
