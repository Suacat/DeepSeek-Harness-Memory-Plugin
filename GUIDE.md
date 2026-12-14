# dsh-memory

> **状态**：已安装于 `desktop` profile；浏览器配置页已验证；单测 **18 文件 236 条**（2026-12-14 逐文件实测全绿）。**代码全部就绪**：五个工具可用（`memory_save` / `memory_recall` / `memory_open` / `memory_stats` / `memory_note`）；episode 唯一来源是 `memory_save`，没有自动触发器；库结构 `user_version = 4`，`Store` 会拒绝老库；结构化文件日志 + 错误码 + 按天轮转；采集默认全存、只识别子代理来源并统一标题；子代理看不到 `memory_save`、只能读记忆区；记忆区由 `tool:memory-block` 段每步注入。**运行版与运行库尚待同步/迁移**，见下方「还差什么」。
> 一句话：本地记忆库插件。把每段对话落成 memory，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰；另有一块人可手改的记忆区 `memory.md`。
> `desktop` profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；本目录 `projects\dsh-memory` 是工作副本，不是 profile 直接加载的那个。

## 是什么

五个模型可见工具：`memory_save`（记一条任务，**唯一会建 episode 的入口**）/ `memory_recall`（先回摘要）/ `memory_open`（按 id 取原文）/ `memory_stats`（只读排查）/ `memory_note`（读写记忆区）。回合结束时自动落一条 memory，`turn/start` 缓冲非空与会话销毁时也会强制落盘（**中断/重载保底**，见 [IMPLEMENTATION 二](docs/IMPLEMENTATION.md)）；保底写入只落 memory，**不建 episode**。**没有删除或修改接口**。

## 先看哪

| 想知道 | 打开 |
|---|---|
| 怎么用：五个工具的参数/返回、安装、配置、排错、依赖与测试环境 | [README.md](README.md) |
| 代码实现细节：数据模型、采集、检索、淘汰、系统提示与记忆区、日志、迁移与版本守卫、测试基线、已知限制 | [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) |
| 当前项目状态与工作区约定 | [WORKSPACE.md](../../WORKSPACE.md) |

## 怎么跑

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store    # 按需重建测试依赖；当前已有 node_modules 与 pnpm-lock.yaml
& $node test\rank.test.mjs                                    # 单文件；16 个文件逐个跑
```

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），236 条是逐文件跑出来的。`package.json` 里的 `scripts.test` 就是 `node --test test/`，在本机不可用。

## 现在到哪一步

- 插件已装进 `desktop` profile，五个工具可用，配置页已验证。
- 源码真实使用 `defineTool` 与 `Config`；18 个测试文件 236 条（block 17 / capture-source 12 / capture 26 / db-schema 15 / db 10 / empty-episode 10 / evict 15 / log 16 / migrate-v3 6 / migrate-v4 8 / modules 10 / note-tool 25 / rank 6 / search 15 / source 8 / summarize 14 / tools 17 / vector 6，2026-12-14 逐文件实测）。
- **采集**：三条结段入口（`turn/end` 主路径，`turn/start` 缓冲非空与会话销毁两条保底），一次写整段缓冲；`memory_save` 是 episode 的唯一来源，没有任何自动触发器。没有可归属内容时返回 `NO_CONTEXT` 并记 `EPISODE_EMPTY`，不建空壳 episode。
- **采集**：默认全存，没有任何过滤——每条 `user/message` 都落成 memory。唯一的判定是「是不是子代理发来的」（`agent-message` / `form: 'relay'` → `子代理：<标签>（第 n 轮）`；`subagent-settled` → `子代理通知：<summary>`），命中的回合标题统一成 `子代理：<来源标签>（第 n 轮）`，`user_text` 仍是原文逐字；标题总长硬限 40 字。判定只读 `source`，不读正文。子代理**会话**（`origin === 'subagent'`）在 `includeSubagents=false` 时仍不进库。
- **子代理**：`memory_save` 被 `agent.ctx.tools.restrict` 藏掉、工具内再早退一层；`memory_note` 保持可见但 `write` / `append` 被 `guard` 与工具内判定两层拒掉，报 `READ_ONLY_SESSION`。
- **结论**：只由模型在 `memory_save` 时通过 `conclusion` 参数直传，存 `episodes.conclusion`，不传就是 `NULL`；程序零抽取、零汇总，`memories` 没有结论列。`summary` 是纯过程描述（用户原话 + 流程 + 结果），用户原话重新进检索。
- **记忆区**：文件在 `<dataDir>/memory.md`（可用 `memoryBlockPath` 改），注入由 `src/tools.js` 的 `registerBlockSection()` 注册独立的系统提示段 `tool:memory-block`；该段 `text` 是回调，每次组装都现读文件并 `clampBlock`，外部编辑器改完下一步就生效、没有缓存。这条由 `test/note-tool.test.mjs` 用真 `SystemPrompt.assemble()` 守着。
- **日志**：结构化文件日志 `log/events-YYYY-MM-DD.jsonl`、错误码表、按天轮转 + 14 天保留，`memory_stats` 的 `recentErrors` / `errorCounts` 可直接排查。
- **库结构与迁移**：schema `user_version = 4`，`scripts/migrate-v2.mjs`（v1 → v2）、`scripts/migrate-v3.mjs`（v2 → v3）与 `scripts/migrate-v4.mjs`（v3 → v4，`summary` 改名 `user_text`）都已写好并在副本上验过 dry-run / 正式迁移 / 幂等 / 中断回滚；`Store` 构造函数会拒绝老库而不是把版本号静默改写。
- 当前状态以 [WORKSPACE.md](../../WORKSPACE.md) 的项目索引为准。

## 还差什么

1. **保存后要重载才生效**：插件在激活时读一次配置，配置页保存（`client.js` 的 `controller.form.mutate`）只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。验证：改 `recallLimit` 后保存，不重载时 `memory_stats.recallTokenBudget` 仍是旧值，重载后变成新值。
2. **peer 对齐要跟 DSH 升级一起看**：本工作副本与运行版的 `dsh-tools` peer 都是 `>=0.2.2-rc.1`；当前运行时是 `0.3.0-rc.1`，peer 范围覆盖得住；DSH 再升级时两处一起看，避免新运行时超出 peer 范围。验证：升级后 `list_plugins` 里该条目没有 failed。
3. **副本不会自动同步**：本目录改动不影响运行版；要更新运行版时，显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 并重载插件。验证：`Get-FileHash` 比对两处 `index.js` 一致，再重载。
4. **工作副本与运行版可能不一致**：运行版是工作区外文件，同步与否以实测为准；需要确认时对比两处 `src\`、`index.js` 的文件哈希，不要假定一致。验证：哈希一致，或把差异列出来。
5. **运行版可能落后于工作副本**：工作副本改了代码、运行版没同步时，运行中的插件仍是旧行为；按本节第 3 项同步后重载。验证：重载后宿主日志的 `ready` 横幅与 `memory_stats` 字段与工作副本一致。
6. **`memory_note` 用 `guard` + 工具内判定，不用 `restrict`**：`restrict` 按工具名整条屏蔽，会让子代理连 `read` 也没有，表达不了「能读不能写」（`src/note-tool.js` 头部注释写明了这一点）。保持现状。验证：子代理调 `write` 得 `READ_ONLY_SESSION`、调 `read` 正常。
7. **打包集合没有按官方推荐集合核对**：`package.json` 的 `files` 是自己的白名单，含 `package.json` 是 npm 强制。要不要严格对齐官方推荐，尚未决定；先核一次实际打包内容。验证：`npm pack --dry-run` 的文件清单与预期一致。
8. **真实 Host 上只验过激活与配置页，没验过资源释放**：`ctx.on` / `ctx.tools.register` 随插件卸载回收，`Capture` 的状态由 `index.js` 的 `ctx.effect` 手动清；禁用再启用插件后有没有残留状态、方案段有没有重复注册，都没实测。验证：`set_plugin false → true` 后 `memory_stats.entries` 只反映库里的行，系统提示里 `tool:memory-block` 只出现一次。
9. **日志拿不到「按请求串链路」**：没有 `requestId`，只能按 `session_id` 后 6 位短标签串会话。验证：同一请求的多条记录能按 `session_id` + `ts` 排成一串，但区分不了同一会话里并发交错的两条请求。
10. **日志降级通道没在真实 Host 上验过**：`createLogger` 的 `fallback` 注入有单测，但把 `<dataDir>/log` 写坏后 `ctx.logger` 那一路的限频降级没实测。验证：把 `log` 目录设成只读，触发一次日志写入，看宿主控制台出现降级消息且记忆写入不受影响。
11. **加载顺序没在真实 Host 上验过**：单元测试用的是装配出来的 Context，`inject = ['tools', 'systemPrompt']` 之外的加载顺序只按官方文档写。验证：冷启动 Host，`list_plugins` 里该条目无 failed、`ready` 横幅出现。
12. **运行库待迁移到 v4**：代码已经是 `user_version = 4` 的形状，但运行库迁移到几版只能实测（动手前先跑 `PRAGMA user_version` 与 `PRAGMA table_info(memories)`）。真库停在旧版时插件会拒绝打开并提示跑脚本，这是设计如此、不是坏库。验证：实测 `user_version = 4` 且 `memories` 有 `user_text` 列、无 `summary` 列。
13. **真库迁移要先停插件、先 dry-run**：三个脚本都支持 `--dry-run` 与备份（`migrate-v4` 默认就是 dry-run，写库要 `--apply`），但都不该在 Host 运行中对着真库跑。验证：迁移输出 `post-check.ok`，`episode_memory` 行数前后一致。

## 日志

- **有没有**：有。**结构化文件日志** `log\events-YYYY-MM-DD.jsonl`（一行一个 JSON）+ 原有 `log\maintenance.jsonl`、`log\plugin.log`、`journal\`。`console.*` 已全部清零（`grep "console\." src/ index.js client.js` = 0 命中）；控制台那一路改走 Host 的 `ctx.logger`。实现见 `src/log.js`，注入点在 `index.js` 的 `createLogger(...)`。
- **落盘位置与轮转**：`<dataDir>\log\`——`events-YYYY-MM-DD.jsonl` **按本地日期建新文件**（每次写入前比日期，`src/log.js` 的 `fileFor()`），插件激活时 `prune()` 删除**超过 14 天**的 `events-*.jsonl`（同目录的 `maintenance.jsonl` / `plugin.log` 不受影响）。`journal\YYYY-MM-DD[-N].md` 另有 `journalMaxBytes` 分片阈值（`src/journal.js:21-29`）。`maintenance.jsonl` 与 `plugin.log` 仍是只追加、不轮转。
- **级别与关键字段**：三档 `error`（功能坏了）/ `warn`（可自愈）/ `info`（关键动作），**同一个文件里用 `level` 字段区分**（理由见 [IMPLEMENTATION 六](docs/IMPLEMENTATION.md)：按天已经够切分，再按级别拆文件会把「同一时刻的前因后果」拆散）。每行固定带 `ts`（UTC ISO）、`pid`、`version`、`level`、`event`、`code`、`step`、`session_id`（后 6 位短标签）、`turn`、`project`、`message`、`impact`、`action`、`error`；`capacity_changed` 带 `from`/`to`/`alpha_before`/`alpha_after`，`reindexed` 带 `rows`/`dims`/`durationMs`，`evict_run` 带 `n`/`eligible`/`planned`/`deleted`。
- **脱敏**：`session_id` 只写**后 6 位**（`sessionTag()`）；**不写记忆正文与用户原文**；`plugin.log` 只写 4 个数值配置，不写数据路径（`index.js`）。改日志字段时不要把 `content` / 用户输入拼进去。
- **怎么查**：① `Get-Content "$env:DSH_HOME\engram\log\events-$(Get-Date -Format yyyy-MM-dd).jsonl" \| Select-String '"level":"error"' \| Select-Object -Last 5` 看最近错误（含 impact / action）；② `ConvertFrom-Json` 后 `Group-Object code` 按错误码统计；③ 用 `memory_stats` 的 `recentErrors` / `errorCounts` 不开文件先判断。按请求串链路仍做不到（无 `requestId`），但能按 `session_id` 短标签串会话。
- **日志写不进去怎么办**：降级到 `ctx.logger.error`，**60 秒最多一条**，绝不让一次记忆写入因为记日志失败而失败（`FALLBACK_THROTTLE_MS`）。字段、分级与保留期按 WORKSPACE.md「日志标准（第 21 条细则）」；剩下的缺口是 `requestId` 级别的链路追踪。

## 怎么验

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
cd projects\dsh-memory
& $node -e "import('./index.js').then(m=>console.log(typeof m.Config))"          # 期望 function
& $node -e "import('@deepseek-ai/dsh-tools').then(m=>console.log(typeof m.defineTool))"  # 期望 function
& $node test\modules.test.mjs
```

> 18 个测试文件逐个跑，退出码都应为 0，合计 236 条（`capture.test.mjs` 的 stderr 里出现 `disk full` 是故意模拟）。**别用 `node --test`**（沙箱下 EPERM）。

清单：

1. `plugin_manager { action: "list_plugins" }` 里 `@local/dsh-memory`（entry `include:dsh-memory`）为 enabled 且无 failed。
2. 宿主日志出现 `[dsh-memory] ready · db=… · entries=…`（`index.js:206-210`）。
3. `memory_stats` 的 `capacity` / `recallTokenBudget` / `journalMaxBytes` / `dbPath` 与预期一致。

## 风险 / 已知问题

- **peer 只在 linked 目录生效**：以 `link:` 装进 profile 时，`@deepseek-ai/*` 靠 `peerDependencies` 映射到运行时那份；改 registry 安装就走 profile 层拦截，两条路径行为不同。
- **不要加 `dependencies`**：会落一份物理副本，`autoInstallPeers: false` 下缺 peer，反而更糟。
- **devDependencies 只是测试环境**：20 个包，Host 不安装它们；误以为会被打包会得出错误结论。运行时只看 3 条 peer（`dsh-tools` / `schemastery` / `dsh-error`）。
- **副本与运行版分离**：本目录改动不影响 `Documents\deepseek-harness-plugins\dsh-memory`，也不影响正在使用的记忆库。
- **Config 默认值与 DEFAULTS 双源**：靠 `test/modules.test.mjs` 防漂移，改字段要两处一起看（schema 引用 DEFAULTS，数值只有一处）。
- **工具参数校验的行为与早期不同**：`defineTool` 会先校验参数，缺必填直接抛参数错误（错误文案由 `@deepseek-ai/dsh-tools` 决定，本仓库看到的是含 `invalid arguments` 的报错，见 `test/tools.test.mjs`）；参数对象也不封闭（没有 `additionalProperties: false`）。
- **`memory_open` 读到的不一定是完整原文**：capture 时工具结果按 400/800 规则截断（`src/summarize.js:126-129`），整体再受 `detailMaxChars`（默认 24000）截断。当前没有完整工具输出的读取入口。详见 [IMPLEMENTATION 二](docs/IMPLEMENTATION.md)。
- **保护期内库可超容量**：全部条目都在 `evictGraceDays`（默认 7 天）内时本次不淘汰，`memory_stats.evictableEntries` 为 0 属正常。

## 三个位置

| 位置 | 是什么 |
|---|---|
| 本目录 `projects\dsh-memory` | **工作副本**，有独立 git 仓库；不是 profile 直接加载的目录 |
| `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory` | **运行版**，`desktop` profile 的 `@local/dsh-memory` junction 指向它；无 git 历史，改动要手动覆盖；**工作区外文件，代理不改写** |
| 数据目录 | 由 `DSH_HOME` 决定：设了就是 `%DSH_HOME%\engram`，没设就是 `~\.dsh\engram`（`src/config.js:60-63`、`index.js:70`）。本机 `DSH_HOME` 即 `C:\Users\13456\.dsh`，所以是 `C:\Users\13456\.dsh\engram`，内含 `engram.db`、`memory.md`、`journal\`、`log\`。数据与代码副本无关。 |

## 目录

```
├── GUIDE.md            本文件：速览卡 + 状态 + 待办
├── README.md           设计源：五个工具、安装、配置、排错、依赖与测试环境
├── docs\
│   ├── IMPLEMENTATION.md           代码现状：数据模型、采集、检索、淘汰、系统提示与记忆区、日志、迁移、测试基线、已知限制
│   └── 官方未覆盖点-源码结论.md    官方文档没写、按 DSH 源码核定的四点
├── index.js            入口：apply + export Config
├── client.js           浏览器配置卡片（Plugins 页，11 个 volatile 字段）
├── src\                17 个模块（schema.js：Config 定义；config.js：DEFAULTS 与夹紧；db.js：SQLite 与版本守卫；
│                       evict.js：α 淘汰写入门；search.js / rank.js / vector.js：混合检索；
│                       log.js：结构化日志、错误码表、按天轮转；journal.js：原文归档；
│                       source.js：识别子代理来源；summarize.js：规则摘要与转录；
│                       capture.js：事件缓冲、结段、episode；ids.js：id 生成；
│                       block.js：记忆区读写（码点计数、原子写、截断）；note-tool.js：memory_note；
│                       prompt.js：系统提示词文本；tools.js：五个工具注册与三段系统提示）
├── test\               18 个测试文件，236 条用例（逐文件跑）
├── scripts\
│   ├── migrate-v2.mjs  迁移脚本（v1 → v2，改 trigger CHECK + 加 episodes.conclusion，支持 --dry-run）
│   ├── migrate-v3.mjs  迁移脚本（v2 → v3，重建 memories 去 conclusion 列 + 清空 episodes.conclusion）
│   └── migrate-v4.mjs  迁移脚本（v3 → v4，summary 改名 user_text，默认 dry-run、--apply 才写）
├── package.json        3 条 peerDependencies + 20 个测试用 devDependencies
├── cordis.patch.yml    插件注入声明（只有 insert 一行）
├── locale\             en.json、zh.json
├── icon.svg            插件图标
├── .gitignore          忽略 node_modules、tmp 等
└── tmp\                临时文件（不进 git）
```

证据与决策记录放在 `records\dsh-memory\`，不放在项目目录。