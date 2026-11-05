# dsh-memory

> **状态：进行中**｜开始：2026-11-05 16:49:32｜最近更新：2026-11-05 17:15
> 一句话：本地记忆库插件。把每轮对话切成 episode，存「摘要 + 原文」两级，BM25 + 向量混合检索，按 α 系数淘汰。
> 本实例从 `archive\dsh-memory\dsh-memory_2026-11-05_16-30-56\` 复制后改回依赖 `@deepseek-ai/dsh-tools`（`defineTool`）与 `@deepseek-ai/schemastery`（`Config`），peer 声明 + 本地测试依赖已就位；**未安装到任何 profile**。

## 先看哪

| 想知道 | 打开 |
|---|---|
| 现在什么状态、怎么验、还差什么 | [STATUS.md](STATUS.md) |
| 怎么用：四个工具、安装、排错、依赖与测试环境 | [OPERATIONS.md](OPERATIONS.md) |
| 为什么这么设计（10 条取舍） | `records\dsh-memory_2026-11-05_16-30-56\notes\DECISIONS.md` |
| 凭什么说它能用 | `records\dsh-memory_2026-11-05_16-49-32\evidence\tests.txt`（74 条） |
| 为什么用 peer 而不是 dependencies | `records\dsh-memory_2026-11-05_16-49-32\notes\peer-dependencies.md` |

> 本实例的记录在 `records\dsh-memory_2026-11-05_16-49-32\`，下文写的 `records\` 都指它；上一实例（归档快照）的记录在 `records\dsh-memory_2026-11-05_16-30-56\`。

## 三个位置的关系

| 位置 | 是什么 |
|---|---|
| 本目录 | **工作副本**：16:30:56 快照 + peer 依赖 + `defineTool` / `Config`。没有安装到任何 profile |
| `archive\dsh-memory\dsh-memory_2026-11-05_16-30-56\` | **已归档快照**，零 harness 依赖的那一版，未改动 |
| `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory` | **运行版**，`desktop` profile 的活动插件，本副本未触碰 |
| `C:\Users\13456\.dsh\engram\engram.db` | 记忆数据，与代码副本无关 |

## 怎么跑

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd <本目录>
& $node $pnpm install --store-dir ..\..\..\scratch\pnpm-store   # 重建测试依赖（node_modules 已在，可跳过）
& $node test\rank.test.mjs                                       # 单文件；9 个文件逐个跑
```

> 别用 `node --test test\`：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM），证据是逐文件执行得到的。

## 目录

```
├── README.md          本文件：项目卡
├── STATUS.md          当前状态
├── OPERATIONS.md      操作手册（含 3.5 依赖与测试环境）
├── index.js           入口：apply + export Config
├── src\               13 个模块（新增 schema.js：Config 定义，默认值复用 DEFAULTS）
├── test\              9 个测试文件，74 条用例
├── package.json       peerDependencies + 测试用 devDependencies
├── pnpm-lock.yaml     测试依赖锁
├── node_modules\      仅测试用（Host 不安装，运行时走 peer 映射）
└── locale\ icon.svg cordis.patch.yml
```

证据、决策记录都在 `records\dsh-memory_2026-11-05_16-49-32\`，不放在项目目录里。