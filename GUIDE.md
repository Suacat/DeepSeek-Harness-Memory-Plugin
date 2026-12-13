# dsh-memory

> **状态**：已安装于 `desktop` profile；浏览器配置页已验证；单测 **10 文件 80 条**（2026-12-13 逐文件实测全绿）。**C 组已落地**（去掉 `idle_1h` / `session_end` 自动总结、`gapMinutes` 废弃、库结构升到 v2）；**运行版尚未同步本次代码**，运行库也还没迁移。
> 一句话：本地记忆库插件。把每轮对话切成 episode，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰。
> `desktop` profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；本目录 `projects\dsh-memory` 是工作副本，不是 profile 直接加载的那个。

## 是什么

四个模型可见工具：`memory_save`（记一条任务）/ `memory_recall`（先回摘要）/ `memory_open`（按 id 取原文）/ `memory_stats`（只读排查）。每个回合结束自动落一条 memory（`turn/start` 缓冲非空与会话销毁时也会强制落盘，是**中断/重载保底**，见 [IMPLEMENTATION §II2](docs/IMPLEMENTATION.md)）。episode 只剩三个来源：`explicit_save`（`memory_save`）、`context_pressure`、`max_tokens`——`idle_1h` 与 `session_end` 已在 C 组移除。**没有删除或修改接口**。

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

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），80 条是逐文件跑出来的。`package.json` 里的 `scripts.test` 就是 `node --test test/`，在本机不可用。

## 现在到哪一步

- 插件已装进 `desktop` profile，四个工具可用，配置页已验证。
- 源码真实使用 `defineTool` 与 `Config`；10 个测试文件 80 条（capture 15 / db 10 / evict 15 / modules 5 / rank 6 / search 7 / summarize 6 / tools 3 / vector 6 / db-schema 7）。
- **C 组已完成**：`idle_1h` / `session_end` 两个机器触发连同空闲计时器全部删除，`memory_save` 成为唯一显式来源；`gapMinutes` 从配置、配置页、`memory_stats` 全量移除；空库结构升到 `user_version=2`（三值 CHECK），迁移脚本 `scripts/migrate-v2.mjs` 已写好但**未对任何库执行**。
- 当前状态以 [WORKSPACE.md](../../WORKSPACE.md) 的项目索引为准。

## 还差什么

1. **保存后要重载才生效**：插件在激活时读一次配置，配置页保存（`client.js` 的 `controller.form.mutate`）只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。
2. **peer 对齐要跟 DSH 升级一起看**：本工作副本与运行版的 `dsh-tools` peer 都是 `>=0.2.2-rc.1`；当前运行时是 `0.3.0-rc.1`，peer 范围覆盖得住；DSH 再升级时两处一起看，避免新运行时超出 peer 范围。
3. **副本不会自动同步**：本目录改动不影响运行版；要更新运行版时，显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 并重载插件。
4. **运行版与运行库都还没跟上**：代码只在工作副本；运行库仍是 v1 结构（五值 CHECK），要等代码同步 + 停插件后跑 `scripts/migrate-v2.mjs`。
5. **其余组未开工**：K（日志系统）、J（子代理/空 episode）、A（采集过滤）、B（摘要抽结论）、D1（去重）、L（记忆区）都还是需求，见 [2026-12-13-记忆质量更新需求.md](2026-12-13-记忆质量更新需求.md)。

## 日志

- **有没有**：有，但**不是统一日志系统**。三个落盘文件（`journal/`、`log/maintenance.jsonl`、`log/plugin.log`）+ 8 处 `[dsh-memory]` 开头的 `console` 输出。落盘代码见 `index.js:28`（journal）、`index.js:33`（maintenance.jsonl）、`index.js:78-87`（plugin.log）、`src/journal.js:36`；console 共 8 处（`index.js:70/74/101/109/115`、`src/capture.js:400`、`src/evict.js:39`、`src/search.js:75`）。
- **落盘位置与轮转**：都在数据目录下——`journal\YYYY-MM-DD[-N].md` 有分片阈值 `journalMaxBytes`（默认 1 MiB，`src/journal.js:21-32`，单次追加可略超）；`log\maintenance.jsonl`（`src/evict.js:140-146`）与 `log\plugin.log`（`index.js:83-97`）都是**只追加、不轮转、无大小上限**。
- **级别与关键字段**：没有级别概念。`maintenance.jsonl` 是结构化 JSONL，每次 α 淘汰一行：`ts`、`alpha`、`gAvg`、`cutoff`、`n`、`eligible`、`planned`、`deleted`、`entries`（`src/evict.js:101-111`；字段语义见 [IMPLEMENTATION §IV4](docs/IMPLEMENTATION.md)）。`plugin.log` 每次激活一行：ISO 时间 + `config={capacity,budget,journalMax,dims}` + `resume scanned=N` + 当次 `resumeLog` 全量（`index.js:78-87`；`gap` 与 `idle-closed` 已随 C1/C6 删除）。console 是纯文本前缀，**没有 `requestId` / `sessionId` 等 trace 字段**。
- **脱敏**：插件不做脱敏。`plugin.log` 只写 4 个数值配置，不写数据路径、不写记忆正文（`index.js:79-84`）；改 console 输出时不要把密钥或用户原文拼进去，记忆正文尤其不能打。
- **怎么查**：① `Select-String -Path "$env:DSH_HOME\engram\log\maintenance.jsonl" -Pattern '"planned":[1-9]'` 看真正删过东西的那几次；② `Get-Content "$env:DSH_HOME\engram\log\plugin.log" -Tail 20` 看激活与 resume 诊断；③ 在宿主控制台搜 `[dsh-memory]` 看运行期错误。按请求或会话串链路做不到（缺 trace 字段）。
- **为什么只有这些（已交付 / 冻结）**：本工作副本只是运行版镜像，插件已安装并稳定运行。按 [WORKSPACE.md](../../WORKSPACE.md)「日志标准（第 21 条细则）」的「已交付 / 冻结」例外**不改造**——加结构化日志要同时改运行版并重载，收益低于牵动现役插件的风险；**再开发时**按标准补（JSONL 落盘、requestId / 会话字段、级别、脱敏、轮转）。

## 怎么验

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
cd projects\dsh-memory
& $node -e "import('./index.js').then(m=>console.log(typeof m.Config))"          # 期望 function
& $node -e "import('@deepseek-ai/dsh-tools').then(m=>console.log(typeof m.defineTool))"  # 期望 function
# 10 个测试文件逐个跑，退出码都应 0（capture.test.mjs 的 stderr 里 disk full 是故意模拟）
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
- **devDependencies 只是测试环境**：19 个包（与运行版一致），Host 不安装它们；误以为会被打包会得出错误结论。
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
├── src\                13 个模块（schema.js：Config 定义；config.js：DEFAULTS 与夹紧；
│                       prompt.js：注入的 tool:memory 提示词；tools.js：四个工具注册）
├── test\               10 个测试文件，80 条用例（db-schema.test.mjs 覆盖 v2 结构）
├── scripts\
│   └── migrate-v2.mjs  一次性迁移脚本（v1 → v2，人工确认后执行，支持 --dry-run）
├── package.json        peerDependencies + 19 个测试用 devDependencies
├── cordis.patch.yml    插件注入声明（只有 insert 一行）
├── locale\             en.json、zh.json
├── icon.svg            插件图标
├── .gitignore          忽略 node_modules、tmp 等
└── tmp\                临时文件（不进 git）：audit\ 本轮盘点与核对、archive-docs-2026-12-13\ 整理前的 GUIDE/README 原件
```

证据与决策记录放在 `records\dsh-memory\`，不放在项目目录。
