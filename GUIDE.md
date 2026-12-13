# dsh-memory

> **状态**：已安装于 `desktop` profile；浏览器配置页已验证；单测 **16 文件 211 条**（2026-12-14 逐文件实测全绿）。**十组全部落地**（C：去掉 `idle_1h` / `session_end`、`gapMinutes` 废弃、库结构升 v2；K：结构化文件日志、错误码、按天轮转、`memory_stats` 排查入口；J：子代理两层限制、空 episode 不建、`NO_CONTEXT`；A：六类系统注入回合不再入库；B：摘要改为抽结论，H1~H3 随之落地；D1：核实现有 `recall()` 已满足去重，只补回归测试；L：记忆区 `memory.md` + `memory_note` 工具 + `tool:memory-block` 系统段（该段代码 2026-12-14 才补上，见下方 L 组条目）；H4~H7：两表加 `conclusion` 列、检索接入、迁移脚本补齐；H1b：episode 结论由成员 memory 汇总）。**C/K/J/A/B 已上线生效**；H1b 修复待同步到运行版。**迁移脚本已就绪但一次都没执行过**，运行库仍是 v1。
> 一句话：本地记忆库插件。把每轮对话切成 episode，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰。
> `desktop` profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；本目录 `projects\dsh-memory` 是工作副本，不是 profile 直接加载的那个。

## 是什么

四个模型可见工具：`memory_save`（记一条任务）/ `memory_recall`（先回摘要）/ `memory_open`（按 id 取原文）/ `memory_stats`（只读排查）。每个回合结束自动落一条 memory（`turn/start` 缓冲非空与会话销毁时也会强制落盘，是**中断/重载保底**，见 [IMPLEMENTATION §II2](docs/IMPLEMENTATION.md)）。episode 的唯一来源是 `explicit_save`（`memory_save`），**没有任何自动触发器**——`idle_1h` / `session_end` 已在 C 组移除，`context_pressure` / `max_tokens` 在 A3 移除（保底写入只落 memory，不建 episode）。**没有删除或修改接口**。

## 先看哪

| 想知道 | 打开 |
|---|---|
| 怎么用：四个工具的参数/返回、安装、配置、排错、依赖与测试环境 | [README.md](README.md) |
| 代码实现细节：数据模型、采集、检索、淘汰、journal 与日志的文件格式 | [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) |
| 记忆区新功能要做到什么（尚未实现） | [2026-12-13-记忆区插件需求清单.md](2026-12-13-记忆区插件需求清单.md) |
| 当前项目状态与工作区约定 | [WORKSPACE.md](../../WORKSPACE.md) |

## 怎么跑

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store    # 按需重建测试依赖；当前已有 node_modules 与 pnpm-lock.yaml
& $node test\rank.test.mjs                                    # 单文件；9 个文件逐个跑
```

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），211 条是逐文件跑出来的。`package.json` 里的 `scripts.test` 就是 `node --test test/`，在本机不可用。

## 现在到哪一步

- 插件已装进 `desktop` profile，四个工具可用，配置页已验证。
- 源码真实使用 `defineTool` 与 `Config`；16 个测试文件 211 条（block 17 / capture 23 / db-schema 15 / db 10 / empty-episode 10 / evict 15 / filter 16 / log 16 / migrate-v3 6 / modules 8 / note-tool 25 / rank 6 / search 15 / summarize 11 / tools 12 / vector 6，2026-12-14 逐文件实测）。
- **C 组已完成**：`idle_1h` / `session_end` 两个机器触发连同空闲计时器全部删除，`memory_save` 成为唯一显式来源；`gapMinutes` 从配置、配置页、`memory_stats` 全量移除；空库结构升到 `user_version=2`（三值 CHECK），迁移脚本 `scripts/migrate-v2.mjs` 已写好但**未对任何库执行**。
- **J 组已完成**：子代理两层拦住写入（`agent/created` 里 `agent.ctx.tools.restrict({deny:['memory_save']})` + 工具内早退）；没有任何可归属内容时不再建空 episode，改返回 `NO_CONTEXT` 并记 `EPISODE_EMPTY`。
- **A 组已完成**：六类机器注入（子代理通知 / 时间采样 / checkpoint / plan 切换 / goal_round / 定时提醒）整回合不再入库，实测命中 167/167、误伤 0/602；开关 `filterSystemInjection` 默认开，配置页可关。
- **B 组已完成**：摘要改为「结论：<提交号 / 路径 / 失败原因>；流程…；结果…」，不再用用户原话截断；H1~H3 随之落地（前缀恒在、≤200 字、参与检索）。真实抽 20 条有工具产出的回合：结论非空 19/20，含提交号/路径/失败 16/20。
- **D1 已完成（未改逻辑）**：核实 `recall()` 本来就「只对已返回的 episode 去重、先收集再过滤、多 episode 共享成员只跳一次」，三个边界都满足；本组只加了 5 条回归用例。另记录一个观察：真实库上 episode 阶段常占满 `limit`，memory 阶段很少执行（详见 IMPLEMENTATION §XII.4，未改，超出 D1 范围）。
- **L 组已完成**：记忆区文件在 `<dataDir>/memory.md`（可用 `memoryBlockPath` 改）、`memory_note` 工具（read/write/append，空串清空即删文件）、子代理只能读。**注入方式**：由 `src/tools.js` 的 `registerBlockSection()` 注册一个独立的系统提示段 `tool:memory-block`，它的 `text` 是回调，每次组装系统提示都现读该文件并 `clampBlock`，所以外部编辑器改完下一步就生效、没有缓存。**说明（2026-12-14 纠正）**：这个注入段原先只在文档里写着、代码里并不存在（三处文档都写成已完成），是主代理补上的；在此之前 `memory.md` 根本不会进模型视野，只有 `memory_note` 读写文件。「每步现读」现在由 `test/note-tool.test.mjs` 用真 `SystemPrompt.assemble()` 验证，不再靠文档自述。**纠正了方案 §9.3**：`getSectionOrder()` 传自造槽位名会返回 `undefined`，而 `section()` 要求 order 是有限值——照方案写会让插件起不来，改用已登记的 `TOOL_REPORT`。
- **H4~H7 已完成**：`episodes.conclusion` 独立列；迁移脚本 `migrate-v2.mjs` 已就绪并在副本上验过 dry-run / 正式迁移 / 幂等 / 中断回滚。**一次都没对真库执行过。**
- **2026-12-14 改向（N1~N7）**：程序抽结论整个删除（`src/conclude.js` 已删），**结论改由模型通过 `memory_save` 的 `conclusion` 参数直传**，只存 `episodes.conclusion`；`memories.conclusion` 列删除、schema 升 **v3**；`summary` 回到纯过程描述（用户原话 + 流程 + 结果），用户原话重新进检索。新增 `scripts/migrate-v3.mjs`，`Store` 构造函数现在会**拒绝**老库而不是把版本号静默改写。
- 当前状态以 [WORKSPACE.md](../../WORKSPACE.md) 的项目索引为准。

## 还差什么

1. **保存后要重载才生效**：插件在激活时读一次配置，配置页保存（`client.js` 的 `controller.form.mutate`）只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。
2. **peer 对齐要跟 DSH 升级一起看**：本工作副本与运行版的 `dsh-tools` peer 都是 `>=0.2.2-rc.1`；当前运行时是 `0.3.0-rc.1`，peer 范围覆盖得住；DSH 再升级时两处一起看，避免新运行时超出 peer 范围。
3. **副本不会自动同步**：本目录改动不影响运行版；要更新运行版时，显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 并重载插件。
4. **运行版与运行库都还没跟上**：代码只在工作副本；运行库仍是 v1 结构（五值 CHECK），要等代码同步 + 停插件后跑 `scripts/migrate-v2.mjs`。
5. **下一步是迁移，不是写代码**：代码全部就绪，但运行库还是 v1。执行前要先停插件、在副本上 dry-run、再对真库跑，详见 [README §4.3](README.md)。

## 日志

- **有没有**：有。**结构化文件日志** `log\events-YYYY-MM-DD.jsonl`（一行一个 JSON）+ 原有 `log\maintenance.jsonl`、`log\plugin.log`、`journal\`。`console.*` 已全部清零（`grep "console\." src/ index.js client.js` = 0 命中）；控制台那一路改走 Host 的 `ctx.logger`。实现见 `src/log.js`，注入点在 `index.js` 的 `createLogger(...)`。
- **落盘位置与轮转**：`<dataDir>\log\`——`events-YYYY-MM-DD.jsonl` **按本地日期建新文件**（每次写入前比日期，`src/log.js` 的 `fileFor()`），插件激活时 `prune()` 删除**超过 14 天**的 `events-*.jsonl`（同目录的 `maintenance.jsonl` / `plugin.log` 不受影响）。`journal\YYYY-MM-DD[-N].md` 另有 `journalMaxBytes` 分片阈值（`src/journal.js:21-32`）。`maintenance.jsonl` 与 `plugin.log` 仍是只追加、不轮转。
- **级别与关键字段**：三档 `error`（功能坏了）/ `warn`（可自愈）/ `info`（关键动作），**同一个文件里用 `level` 字段区分**（理由见 [IMPLEMENTATION §VIII.2](docs/IMPLEMENTATION.md)：按天已经够切分，再按级别拆文件会把「同一时刻的前因后果」拆散）。每行固定带 `ts`（UTC ISO）、`pid`、`version`、`level`、`event`、`code`、`step`、`session_id`（后 6 位短标签）、`turn`、`project`、`message`、`impact`、`action`、`error`；`capacity_changed` 带 `from`/`to`/`alpha_before`/`alpha_after`，`reindexed` 带 `rows`/`dims`/`durationMs`，`evict_run` 带 `n`/`eligible`/`planned`/`deleted`。
- **脱敏**：`session_id` 只写**后 6 位**（`sessionTag()`）；**不写记忆正文与用户原文**；`plugin.log` 只写 4 个数值配置，不写数据路径（`index.js`）。改日志字段时不要把 `content` / 用户输入拼进去。
- **怎么查**：① `Get-Content "$env:DSH_HOME\engram\log\events-$(Get-Date -Format yyyy-MM-dd).jsonl" \| Select-String '"level":"error"' \| Select-Object -Last 5` 看最近错误（含 impact / action）；② `ConvertFrom-Json` 后 `Group-Object code` 按错误码统计；③ 用 `memory_stats` 的 `recentErrors` / `errorCounts` 不开文件先判断。按请求串链路仍做不到（无 `requestId`），但能按 `session_id` 短标签串会话。
- **日志写不进去怎么办**：降级到 `ctx.logger.error`，**60 秒最多一条**，绝不让一次记忆写入因为记日志失败而失败（`FALLBACK_THROTTLE_MS`）。这条不再是「已交付 / 冻结」，按 [WORKSPACE.md](../../WORKSPACE.md) 第 21 条细则补齐；剩下的缺口是 `requestId` 级别的链路追踪。

## 怎么验

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
cd projects\dsh-memory
& $node -e "import('./index.js').then(m=>console.log(typeof m.Config))"          # 期望 function
& $node -e "import('@deepseek-ai/dsh-tools').then(m=>console.log(typeof m.defineTool))"  # 期望 function
# 16 个测试文件逐个跑，退出码都应 0（capture.test.mjs 的 stderr 里 disk full 是故意模拟）
# 别用 node --test（沙箱下 EPERM）
& $node test\modules.test.mjs
```

清单：

1. `plugin_manager { action: "list_plugins" }` 里 `@local/dsh-memory`（entry `include:dsh-memory`）为 enabled 且无 failed。
2. 宿主日志出现 `[dsh-memory] ready · db=… · entries=…`（`index.js:122-127`）。
3. `memory_stats` 的 `capacity` / `recallTokenBudget` / `journalMaxBytes` / `dbPath` 与预期一致。

## 风险 / 已知问题

- **peer 只在 linked 目录生效**：以 `link:` 装进 profile 时，`@deepseek-ai/*` 靠 `peerDependencies` 映射到运行时那份；改 registry 安装就走 profile 层拦截，两条路径行为不同。
- **不要加 `dependencies`**：会落一份物理副本，`autoInstallPeers: false` 下缺 peer，反而更糟。
- **devDependencies 只是测试环境**：20 个包，Host 不安装它们；误以为会被打包会得出错误结论。运行时只看 3 条 peer（`dsh-tools` / `schemastery` / `dsh-error`）。
- **副本与运行版分离**：本目录改动不影响 `Documents\deepseek-harness-plugins\dsh-memory`，也不影响正在使用的记忆库。
- **Config 默认值与 DEFAULTS 双源**：靠 `test/modules.test.mjs` 防漂移，改字段要两处一起看（schema 引用 DEFAULTS，数值只有一处）。
- **工具参数校验的行为与早期不同**：`defineTool` 会先校验参数，缺必填直接抛参数错误（错误文案由 `@deepseek-ai/dsh-tools` 决定，本仓库看到的是含 `invalid arguments` 的报错，见 `test/tools.test.mjs:112`）；参数对象也不封闭（没有 `additionalProperties: false`）。与早期纯对象注册方式的差异仍需在使用中注意。
- **`memory_open` 读到的不一定是完整原文**：capture 时工具结果按 400/800 规则截断（`src/summarize.js:126-128`），整体再受 `detailMaxChars`（默认 24000）截断。当前没有完整工具输出的读取入口。详见 [IMPLEMENTATION §II4](docs/IMPLEMENTATION.md)。
- **保护期内库可超容量**：全部条目都在 `evictGraceDays`（默认 7 天）内时本次不淘汰，`memory_stats.evictableEntries` 为 0 属正常。

## 三个位置

| 位置 | 是什么 |
|---|---|
| 本目录 `projects\dsh-memory` | **工作副本**，有独立 git 仓库；不是 profile 直接加载的目录 |
| `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory` | **运行版**，`desktop` profile 的 `@local/dsh-memory` junction 指向它；无 git 历史，改动要手动覆盖 |
| 数据目录 | 由 `DSH_HOME` 决定：设了就是 `%DSH_HOME%\engram`，没设就是 `~\.dsh\engram`（`src/config.js:58-60`、`index.js:23`）。本机 `DSH_HOME` 即 `C:\Users\13456\.dsh`，所以是 `C:\Users\13456\.dsh\engram`，内含 `engram.db` 与 `journal\`、`log\`。数据与代码副本无关。 |

## 目录

```
├── GUIDE.md            本文件：速览卡 + 状态
├── README.md           了解项目：四个工具、安装、配置、排错、依赖与测试环境
├── docs\
│   └── IMPLEMENTATION.md  实现与行为契约：数据模型、采集、检索、淘汰、journal 与日志
├── 2026-12-13-记忆区插件需求清单.md   记忆区新功能需求（尚未实现）
├── 2026-12-13-记忆质量更新需求.md     记忆库质量问题修正需求（尚未实现）
├── index.js            入口：apply + export Config
├── client.js           浏览器配置卡片（Plugins 页，11 个 volatile 字段）
├── src\                18 个模块（schema.js：Config 定义；config.js：DEFAULTS 与夹紧；
│                       log.js：结构化日志、错误码表、按天轮转；
│                       filter.js：六类系统注入前缀与整回合判定；
│                       conclude.js：从工具结果抽结论（提交/路径/失败/助手话）；
│                       block.js：记忆区读写（码点计数、原子写、截断）；note-tool.js：memory_note；
│                       prompt.js：两段系统提示词；tools.js：五个工具注册）
├── test\               16 个测试文件，211 条用例（db-schema v3、log K、empty-episode J、filter A、search D1、block/note-tool L、migrate-v3）
├── scripts\
│   ├── migrate-v2.mjs  迁移脚本（v1 → v2，人工确认后执行，支持 --dry-run）
│   └── migrate-v3.mjs  迁移脚本（v2 → v3，删 memories.conclusion）
├── package.json        3 条 peerDependencies + 20 个测试用 devDependencies
├── cordis.patch.yml    插件注入声明（只有 insert 一行）
├── locale\             en.json、zh.json
├── icon.svg            插件图标
├── .gitignore          忽略 node_modules、tmp 等
└── tmp\                临时文件（不进 git）：audit\ 本轮盘点与核对、archive-docs-2026-12-13\ 整理前的 GUIDE/README 原件；
                          另有 2026-12-14 清理后留下的 *.mjs 验证脚本。原来的各轮验证副本（db\、a-verify\、h-verify\ 等）已删除，
                          指向它们的结论一律当历史记录看，不要照着重跑。
```

证据与决策记录放在 `records\dsh-memory\`，不放在项目目录。
