# dsh-memory

> **⚠ 有偏移待复核（2026-12-12）**：本文件与当前代码/运行版可能存在偏移；下次修改本文件时，先整体核对 GUIDE/README/代码/运行版，再改内容。本次只做标记，未做分析。

> **状态：已安装；74 条测试全绿；浏览器配置页已验证**｜开始：2026-11-05 16:49:32｜最近核对：2026-12-12（核对文档与 package 状态）
> 一句话：本地记忆库插件。把每轮对话切成 episode，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰。
> `desktop` profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；本目录 `projects\dsh-memory` 是工作副本，不是 profile 直接加载的目录。本轮未重测插件。

## 现在能做什么

源码已真实使用 `defineTool` 与 `Config`；9 个测试文件 74 条全绿；浏览器配置页已验证。当前状态以 [WORKSPACE.md](../../WORKSPACE.md) 的项目索引为准，本轮只同步文档，没有重新运行测试或验证配置页。

## 设计如此（不是问题）

- **memory_open 返回已存储的 transcript，不是绝对原文**：memory_open 本身默认 `maxChars=8000`（最小 200、可调）；工具结果在 capture 时由 `summarize.js` 截断：≤800 字符保留前 400 + 其余；>800 字符只留头 400 + 尾 400（中间省略）。这里的 800 是 capture 阈值，不是 memory_open 的 8000 上限；长工具输出从 memory_open 只能看到这两段。journal 是插件内部日记/归档，不是读取入口，不要用它补全文；当前没有完整工具输出的读取入口。capture 的 400/800 预算按设计保留，不是 memory_open 的限制。
- **memory_recall 的 limit 是两类合计**：episodes 先占名额，剩余给 memories，合计不超过 limit；不是两类各 limit 条。
- **memory_save 首写不淘汰**：`g_avg` 为空时只写 g_avg/alpha 并返回 `n=0`，淘汰从第二次写入开始；这是容量策略初始化。

## 先看哪

| 想知道 | 打开 |
|---|---|
| 想系统了解：四个工具、安装、配置、排错、依赖与测试环境 | [README.md](README.md) |
| 当前项目状态与工作区约定 | [WORKSPACE.md](../../WORKSPACE.md) |
| 运行版与工作副本是否一致、记录偏差清单 | [2026-12-09 运行版与记录核对](../../records/dsh-memory/evidence/2026-12-09-运行版与记录核对.txt) |
| README 与源码、配置、运行目录的核对依据 | [2026-11-25 文档与代码核对](../../records/dsh-memory/evidence/2026-11-25-文档与代码核对.txt) |
| 为什么改成单副本、项目内 git | [2026-11-05 git 迁移记录](../../records/dsh-memory/notes/2026-11-05-git-migration.md) |

> 早期带时间戳的 `records\dsh-memory_2026-*` 目录及其中的 `tests.txt`、`DECISIONS.md` 等文件已不在工作区，不再作为链接目标。74 条全绿与配置页已验证的当前事实以 `WORKSPACE.md` 为准；现存核对报告只提供源码与历史实机旁证。

## 怎么跑

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store   # 按需重建测试依赖；当前已有 node_modules 与 pnpm-lock.yaml
& $node test\rank.test.mjs                                     # 单文件；9 个文件逐个跑
```

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），既有 74 条全绿结果是逐文件执行得到的。本轮没有执行以上命令。

## 还差什么

1. **保存后要重载才生效**：插件在激活时快照配置，`form.mutate` 只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。
2. **peer 对齐要跟 DSH 升级一起看**：运行时 `0.2.2-rc.5`，运行版与工作副本的 `dsh-tools` peer 已对齐为 `>=0.2.2-rc.1`；DSH 升级时两处一起看，避免新运行时超出 peer 范围。
3. **副本不会自动同步**：本目录改动不影响运行版；需要更新运行版时，应显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 并重载插件。

## 已做

- `package.json` 加 `peerDependencies`：本工作副本声明 `@deepseek-ai/dsh-tools` `>=0.2.2-rc.1`、`@deepseek-ai/schemastery` `3.18.5`。
- `src\tools.js` 四个工具改 `defineTool`：参数换 DSL（`required: true` 写在字段上），`output.schema` 用 `{ type: 'json' }`。
- `src\schema.js` 新增 `Config`，13 个字段默认值直接引用 `src\config.js` 的 `DEFAULTS`；`index.js` 重新导出。
- 本地测试声明 20 个 `devDependencies`（`dsh-tools` 的静态导入闭包）；当前目录已有 `pnpm-lock.yaml` 与 `node_modules`，可直接逐文件跑测试。
- `client.js` 按内置插件写法实现：11 个运行期字段使用 `.volatile()`，页面经 `ctx.configForms.whileServed` 注册到 `plugins.item`；配置页已验证。
- 9 个测试文件 74 条全绿；当前状态见 `WORKSPACE.md`，本轮未重测。

## 日志

- 有没有：**没有独立日志文件**。插件只在少数关键路径走 `console`（`capture.js` 写入失败打 `[dsh-memory]` error、`evict.js` 淘汰 / 重建、`search.js` 重建索引），由宿主（DSH）的日志 / 控制台承载；输出是文本，**没有 `requestId` / `sessionId` 等 trace 字段**，也没有结构化级别。
- 落盘位置 / 轮转：无（插件自身不落盘、不轮转）；实际去向以宿主日志为准。
- 级别 / 关键字段：无结构化级别与字段，只有拼好的文本行。
- 脱敏：插件自身不做脱敏；改 `console` 输出时不要把密钥、用户原文拼进去（记忆条目正文尤其不能打）。
- 怎么查：在宿主日志 / 控制台里搜 `[dsh-memory]`；要按请求或会话串链路做不到（缺 trace 字段）。
- 状态与理由（**已交付 / 冻结**）：本工作副本只是运行版镜像，项目已安装并稳定运行（74 条测试全绿、配置页已验证）。按 [WORKSPACE.md](../../WORKSPACE.md)「日志标准（第 21 条细则）」的「已交付 / 冻结」例外：**不改造**——加结构化日志要同时改运行版（`Documents\deepseek-harness-plugins\dsh-memory`）并重载插件，收益低于牵动现役插件的风险；**再开发时**按标准补（JSONL 落盘、requestId / 会话字段、级别、脱敏、轮转）。

## 怎么验

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store
& $node test\modules.test.mjs
# 9 个文件逐个跑，别用 node --test（沙箱下 EPERM）
```

清单：

1. `& $node -e "import('./index.js').then(m=>console.log(typeof m.Config))"` 输出 `function`。
2. `& $node -e "import('@deepseek-ai/dsh-tools').then(m=>console.log(typeof m.defineTool))"` 输出 `function`。
3. 9 个测试文件退出码都是 0（`capture.test.mjs` 的 stderr 里 `disk full` 是故意模拟）。
4. 安装或重载后，在 `plugin_manager { action: "list_plugins" }` 中检查 `@local/dsh-memory` 为 enabled 且无 failed，并确认日志出现 `[dsh-memory] ready`。

## 风险 / 已知问题

- **peer 只在 linked 目录生效**：以 `link:` 装进 profile 时，`@deepseek-ai/*` 靠 `peerDependencies` 映射到运行时那份；改成 registry 安装则走 profile 层拦截，两条路径行为不同。
- **不要加 `dependencies`**：会落一份物理副本，`autoInstallPeers: false` 下缺 peer，反而更糟。
- **devDependencies 只是测试环境**：Host 不安装它们；误以为会被打包会得出错误结论。
- **副本与运行版分离**：本目录改动不影响 `Documents\deepseek-harness-plugins\dsh-memory`，也不影响正在使用的记忆库。
- **Config 默认值与 DEFAULTS 双源**：靠 `test/modules.test.mjs` 防漂移，改字段要两处一起看（schema 引用 DEFAULTS，数值只有一处）。
- **工具行为有变化**：`defineTool` 会先校验参数（缺必填直接报 `INVALID_ARGS`），参数对象也不再封闭（没有 `additionalProperties: false`）；与早期纯对象注册方式的行为差异仍需在使用中注意。
- **project 过滤口径（待复核）**：`search.js` 的条件是 `project && row.project && row.project !== project`，`project=null` 的全局记忆会被保留；旧描述「会漏掉全局记忆」与代码不符，待复核后定稿，不再当已知 bug。
- **子代理 memory_save 会写空 summary（真实问题，非设计）**：DSH 工具层仍暴露 memory_save；includeSubagents=false 时子代理会话不进采集，调用后落空 summary；工作区规则已禁止，但工具层未剔除；54 条历史未清理；后续异常再开任务。


## 三个位置

| 位置 | 是什么 |
|---|---|
| 本目录 | **工作副本**，不是 profile 直接加载的目录 |
| `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory` | **运行版**，`desktop` profile 指向它，与本工作副本分离 |
| `C:\Users\13456\.dsh\engram\engram.db` | 记忆数据，与代码副本无关 |

## 目录

```
├── GUIDE.md           本文件：速览卡 + 状态
├── README.md          了解项目：四个工具、安装、排错、依赖与测试环境
├── index.js           入口：apply + export Config
├── client.js          浏览器配置卡片
├── src\               13 个模块（schema.js：Config 定义，默认值复用 DEFAULTS；prompt.js：注入的 tool:memory 提示词；tools.js：四个工具注册）
├── test\              9 个测试文件，74 条用例
├── package.json       peerDependencies + 测试用 devDependencies
├── cordis.patch.yml   插件注入声明
├── locale\            en.json、zh.json
├── icon.svg           插件图标
└── .gitignore         忽略 node_modules、tmp 等本地文件
```

证据与决策记录放在 `records\dsh-memory\`，不放在项目目录；现存文件为上面链接的核对报告与 git 迁移记录。
