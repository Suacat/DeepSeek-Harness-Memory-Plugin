# OPERATIONS v1 → v2 修订清单（草稿）

> 性质：**修订草稿**，不是定稿。等 D1 / D2（见 [`2026-12-14-偏离核验与更新需求.md`](2026-12-14-偏离核验与更新需求.md)）修完之后，再按本表合并成 `OPERATIONS.md` v2。
> 覆盖范围：只含 A 类（追认 / 变更）与 C 类（文档修订）。**不含 D 类**——D 类要改的是行为，不是文档。
> 基线与证据同主文档：基线是运行版目录里的 `OPERATIONS.md` 1.0.0（569 行），证据是 2026-12-14 的实测。

---

## 0. 怎么用这张表

每行一个修订点：`原文位置 | 原文写的 | 改为 | 依据`。A 编号与 C 编号对应主文档 §2 / §3。
凡标 **[待A3]** 的，要等 `max_tokens` / `context_pressure` 触发器删掉、`pressureRatio` 作废之后才能定稿。

---

## 1. 页首与 §1 操作清单

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| 页首状态行 | 「代码位于 `C:\Users\13456\Desktop\deepseek-harness\dsh-memory`」 | 代码实际在 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`（profile 的 junction 指向它） | 实测 |
| 页首依赖行 | 「依赖：无（只用 Node 内置 `node:sqlite` / `node:fs`）」 | 运行时另有两条 peer：`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`，版本范围必须覆盖当前运行时 | A 类 |
| §1 工具表标题 | 「模型可见的工具共 4 个」 | 「共 5 个」，并补 `memory_note` 一行 | A1 |
| §1 自动写入表 | `turn/end` 1 条；`idle_1h`；`context_pressure`；`max_tokens`；`session_end` | 三条写入入口（`turn/end` / `turn/start` 缓冲非空 / `session/disposed`），一次写**整段缓冲**；会话销毁不建 episode | A2 |
| §1 自动写入表下半 | （无） | 补一行「自动创建 episode 的触发器：无」；**[待A3]** `context_pressure` / `max_tokens` 删除后，episode 唯一来源是 `memory_save` | A3 |
| §1 末尾注 | 「α 淘汰只处理保护期之外…候选排序 `hits ASC, at ASC, id ASC`」 | 保留；补一句「`n` 与 `recentEvictions[].entries` 都按**本次写入前**的条目数计」 | A4 |

## 2. §2 工具详解

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §2.1 参数表 | 6 个参数（`action` / `outcome` / `title` / `steps` / `note` / `tags` / `detail`） | 补 `conclusion`（可选，≤200 字，写「产出了什么」，没传/空串 → `NULL`） | A6 |
| §2.1 返回表 | 「`ok` 恒为 `true`；失败会抛错而不是返回 false」 | `ok:false` + `code` 是合法返回：`NO_CONTEXT` / `EPISODE_WRITE_FAILED`；子代理另有 `skipped:true, reason:'subagent'` | A11 |
| §2.2 返回表 `total` | 「本次返回的卡片数（被 `limit` 截断后）」 | 预算截断**前**的候选数；预算截断时可能大于 `items.length` | C3 |
| §2.2 返回表 `hits` | 「该条在本进程激活时的累计召回/打开次数」 | 保留，并补「只有真正返回给模型的卡片才加；被预算截断的不加」 | C3 |
| §2.4 字段表 | 13 个字段，无 `resume` / `recentErrors` / `errorCounts` | 补三项，并写明**只算本次激活、重载清零**，历史查 `log\events-*.jsonl` | §5 新增三字段 |
| §2.4 字段表 `gapMinutes` | 返回里有 `gapMinutes` | **删除**（配置项已废弃） | A7 |
| §2 新增一节 | （无） | 补「2.5 `memory_note`」：`action`（read / write / append）、`text`；子代理只能读；错误码 `MEMORY_BLOCK_TOO_LONG` / `READ_ONLY_SESSION` / `TEXT_REQUIRED` / `BAD_ACTION` / `NO_BOT_DIR` | A1 |

## 3. §3 安装与升级

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §3.1 包结构 | 只有 `index.js` / `src/*.js` / `locale` / `icon.svg` / `test` | 补 `client.js`（浏览器配置卡片）；`package.json` 的 `dsh` 段另有 `client.platform` 与 `client.inject` | A8 |
| §3.1 `package.json` 片段 | 两条 peer | 补 `@deepseek-ai/dsh-error` 等实际运行时 peer（以 `package.json` 为准） | 实测 |
| §3.4 升级 | 「改代码后…再 `set_plugin false → true`」 | 保留；补「配置在激活时读取，配置页保存不改变已运行实例」 | 实测 |
| §3.5 版本规则 | 「peer 版本必须**等于**运行时版本」 | 改为「peer 是**下界**，必须覆盖当前运行时；精确 pin 会在运行时每次升级时失效」 | A 类 |

## 4. §4 数据与文件

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §4 目录清单 | `engram.db` / `journal\*.md` / `log\maintenance.jsonl` / `log\plugin.log` | 补 `memory.md`（数据目录根，记忆区）、`log\events-YYYY-MM-DD.jsonl`（按天轮转，保留 14 天） | C4 / A9 |
| §4 三张表 DDL | v1：`trigger` 五值 CHECK；`memories` 有 `conclusion`；`episodes` 无 `conclusion` | v3 实测 DDL：`trigger` 三值（**[待A3]** 收窄为单值 `explicit_save`）、`episodes.conclusion TEXT` 存在、`memories` 无 `conclusion`；补 `PRAGMA user_version = 3` 与版本守卫（老库抛错、不改文件） | A5 |
| §4 索引清单 | 8 个 | 与实测一致，保留 | — |
| §4 快照注 | 2026-11-04 的 36 / 10 / 26 | 改成「以 `memory_stats` 与实时查询为准」，或换一份 2026-12-14 的实测快照 | 实测 |

## 5. §5 配置

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §5 配置表 | 13 项，含 `gapMinutes`，`dataDir` 默认 `~/.dsh/engram` | **[待A3]** 14 项：删 `gapMinutes`、删 `pressureRatio`；加 `filterSystemInjection` / `memoryBlockMaxChars` / `memoryBlockPath`；`dataDir` 默认空串，按 `DSH_HOME` → `~/.dsh` → `engram` 解析 | A7 |
| §5 配置表末 | （无） | 补一句「未知键静默忽略，旧配置里保留已废弃的键不报错」 | A7 |
| §5 注（表单） | 「Settings/Plugin Manager 可以渲染配置表单并做类型校验」 | Host 自动表单已关闭（`auto: false`），改由插件自带 `client.js` 在 Plugins 页渲染；`Config` 仍是字段定义与默认值的唯一来源 | A8 |

## 6. §6 已验证的行为

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §6「α 只在重算时更新」 | 「第二次写入后 α 数值未变，`callsSinceAvg=1`」 | 结论保留，口径补全：「每次写都累加 `calls_since_avg` 与新增字节，**α 本身只在重算门槛处或 L 变更时更新**」 | C6 |
| §6「空闲计时器 / 会话销毁」相关行 | 「空闲满 gap 分钟结段」「会话销毁 → `session_end`」 | **删除**；换成「保底写入：`turn/start` 缓冲非空与会话销毁都只落 memory，不建 episode」 | A2 / A3 |
| §6 表 | （无结论相关行） | 补「`memory_save` 传 `conclusion` → `episodes.conclusion` 有值；不传 → `NULL`」 | A6 |
| §6 表 | （无记忆区相关行） | **[待D1]** D1 修完后再加「记忆区内容进入系统提示、改文件即生效」 | D1 |

## 7. §7 限制与排错

| 位置 | 原文写的 | 改为 | 依据 |
|---|---|---|---|
| §7 已知限制 | （无记忆区相关条目） | 补「记忆区超限按码点截断；子代理只读」 | A1 |
| §7 已知限制 | （无日志相关条目） | 补「`recentErrors` / `errorCounts` / `resume` 只算本次激活，重载清零」 | §5 新增三字段 |
| §7 排错表 | 「改配置后行为没变」等 | 保留；补「数字对不上时以 `recentEvictions` 的 `n / eligible / planned / entries` 四项一起看」 | A4 |

---

## 8. 定稿前置条件

1. **D1** 落地（记忆区真正注入），§6 / §7 的两行 **[待D1]** 才能写成已实现；
2. **A3** 落地（删两个触发器、作废 `pressureRatio`），所有 **[待A3]** 才能定稿；
3. D2 落地（三处虚假记录改掉）之后，本节之外不再保留「已完成」的旧说法；
4. 定稿时同步更新页首版本号与「当前状态」行。
