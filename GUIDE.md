# dsh-memory

> **阶段：进行中（未安装到任何 profile）**｜开始：2026-11-05 16:49:32｜最近更新：2026-11-05 22:50
> 一句话：本地记忆库插件。把每轮对话切成 episode，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰。
> 本实例从 `archive\dsh-memory\dsh-memory_2026-11-05_16-30-56\` 复制后改回依赖 `@deepseek-ai/dsh-tools`（`defineTool`）与 `@deepseek-ai/schemastery`（`Config`），peer 声明 + 本地测试依赖已就位；**未安装到任何 profile**。

## 现在能做什么

源码已真实使用 `defineTool` 与 `Config`；9 个测试文件 74 条全绿；浏览器配置页已加；Host 上还没验证过。

## 先看哪

| 想知道 | 打开 |
|---|---|
| 想系统了解：四个工具、安装、配置、排错、依赖与测试环境 | [README.md](README.md) |
| 为什么这么设计（10 条取舍） | `records\dsh-memory_2026-11-05_16-30-56\notes\DECISIONS.md` |
| 凭什么说它能用 | `records\dsh-memory_2026-11-05_16-49-32\evidence\tests.txt`（74 条） |
| 为什么用 peer 而不是 dependencies | `records\dsh-memory_2026-11-05_16-49-32\notes\peer-dependencies.md` |
| 配置页怎么做、怎么验证的 | `records\dsh-memory_2026-11-05_16-49-32\notes\config-page.md` |

> 本实例的记录在 `records\dsh-memory_2026-11-05_16-49-32\`，下文写的 `records\` 都指它；上一实例（归档快照）的记录在 `records\dsh-memory_2026-11-05_16-30-56\`。

## 怎么跑

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store   # 重建测试依赖（node_modules 已在，可跳过）
& $node test\rank.test.mjs                                     # 单文件；9 个文件逐个跑
```

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），证据是逐文件执行得到的。

## 还差什么

1. **配置页未验证**：`client.js` 还没在真实页面上跑过；命名空间 id、卡片是否出现、保存是否被接受都要装上去看。
2. **保存后要重载才生效**：插件在激活时快照配置，`form.mutate` 只更新 Host 的引用，不改变已运行实例的行为；需要 `set_plugin false → true` 或重启。
3. **Host 未验证**：按决定这次不装 profile，所以 `peer` 映射是否真的命中运行时那一份，只有静态依据，没有实测。
4. **版本耦合未定策略**：peer 写死 `0.2.1-rc.5`，DSH 升级后会被兼容性预检拦下，需要改这里或改用 `engines.dsh`。
5. **工具行为有变化**：`defineTool` 会先校验参数（缺必填直接报 `INVALID_ARGS`），参数对象也不再封闭（没有 `additionalProperties: false`）。模型侧体验需要装上去才能观察。

## 已做

- 从 `archive\dsh-memory\dsh-memory_2026-11-05_16-30-56\` 复制 30 个文件（代码 + 测试 + 文档）。
- `package.json` 加 `peerDependencies`：`@deepseek-ai/dsh-tools` `0.2.1-rc.5`、`@deepseek-ai/schemastery` `3.18.5`。
- `src\tools.js` 四个工具改 `defineTool`：参数换 DSL（`required: true` 写在字段上），`output.schema` 用 `{ type: 'json' }`。
- `src\schema.js` 新增 `Config`，13 个字段默认值直接引用 `src\config.js` 的 `DEFAULTS`；`index.js` 重新导出。
- 本地测试装 19 个 `devDependencies`（`dsh-tools` 的静态导入闭包），`pnpm-lock.yaml` 入库。
- `client.js` 按内置插件写法重做：11 个运行期字段改 `.volatile()`，页面经 `ctx.configForms.whileServed` 注册到 `plugins.item`。
- 9 个测试文件 74 条全绿，证据见 `records\…\evidence\tests.txt`。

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
4. 若以后装进 profile：`plugin_manager { action: "list_plugins" }` 中 `@local/dsh-memory` 为 enabled 且无 failed，日志出现 `[dsh-memory] ready`。

## 风险 / 已知问题

- **peer 只在 linked 目录生效**：以 `link:` 装进 profile 时，`@deepseek-ai/*` 靠 `peerDependencies` 映射到运行时那份；改成 registry 安装则走 profile 层拦截，两条路径行为不同。
- **不要加 `dependencies`**：会落一份物理副本，`autoInstallPeers: false` 下缺 peer，反而更糟。
- **devDependencies 只是测试环境**：Host 不安装它们；误以为会被打包会得出错误结论。
- **副本与运行版分离**：本目录改动不影响 `Documents\deepseek-harness-plugins\dsh-memory`，也不影响正在使用的记忆库。
- **Config 默认值与 DEFAULTS 双源**：靠 `test/modules.test.mjs` 防漂移，改字段要两处一起看（schema 引用 DEFAULTS，数值只有一处）。

## 三个位置

| 位置 | 是什么 |
|---|---|
| 本目录 | **工作副本**，没有安装到任何 profile |
| `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory` | **运行版**，`desktop` profile 的活动插件，本副本未触碰 |
| `C:\Users\13456\.dsh\engram\engram.db` | 记忆数据，与代码副本无关 |

## 目录

```
├── GUIDE.md           本文件：速览卡 + 状态
├── README.md          了解项目：四个工具、安装、排错、依赖与测试环境
├── index.js           入口：apply + export Config
├── src\               13 个模块（schema.js：Config 定义，默认值复用 DEFAULTS）
├── test\              9 个测试文件，74 条用例
├── package.json       peerDependencies + 测试用 devDependencies
├── pnpm-lock.yaml     测试依赖锁
├── node_modules\      仅测试用（Host 不安装，运行时走 peer 映射）
└── locale\ icon.svg cordis.patch.yml
```

证据、决策记录都在 `records\dsh-memory_2026-11-05_16-49-32\`，不放在项目目录里。
