# dsh-memory · 了解这个项目

> 速览与当前状态看 [GUIDE.md](GUIDE.md)。本文件是完整那份：五个工具的用法、记忆区、安装、配置、排错、依赖与测试环境、实现要求。
> 机制细节（数据模型、DDL、采集、检索、淘汰、journal 与日志的文件格式）看 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)。
>
> 版本：1.0.0 · 已安装于 `desktop` profile；单测 **17 文件 219 条**（2026-12-14 逐文件实测全绿）。profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`，本目录 `projects\dsh-memory` 是工作副本。
> 数据目录：由 `DSH_HOME` 解析为 `%DSH_HOME%\engram`，未设时为 `~/.dsh/engram`（§4.1）；数据库 `engram.db`（SQLite，WAL）。
> 依赖：无第三方普通运行时依赖，但有 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 两个 peer，必须与当前运行时版本对齐（`>=0.2.2-rc.1`，见 §5）。持久化只用 Node 内置 `node:sqlite` / `node:fs` / `node:crypto`，不联网，无删除接口。

---

## 1. 操作清单

模型可见的工具共 4 个，全部注册在 Host 全局层（`src/tools.js:31/126/187/229`，由 `index.js:120` 的 `registerTools()` 统一挂载）：

| 工具 | 作用 | 写库 | 会触发 α 淘汰 | 幂等 |
|---|---|---|---|---|
| `memory_save` | 记录刚完成的任务（成功或失败） | ✅ 写 1 条 `episodes` | ✅ 走写入门 | 否（每调用一次一条） |
| `memory_recall` | 检索记忆，**先返回摘要**（episodes），不够再补 memories | ✅ 只更新被返回卡片的 `hits` / `last_hit_at` | ❌ | — |
| `memory_open` | 按 id 取回原文 | ✅ 只更新 `hits` / `last_hit_at` | ❌ | — |
| `memory_stats` | 只读查看容量、计数器、淘汰状态 | ❌ | ❌ | — |

除模型显式调用外，还有**自动写入**（不需要模型调用，`src/capture.js`）：

| 触发 | 写入 | 代码 |
|---|---|---|
| 回合结束（`turn/end`） | 1 条 `memories`（原文 + 规则摘要） | `src/capture.js:124-126` |
| 回合开始且缓冲区非空（`turn/start`）——**中断/重载保底** | 同上 | `src/capture.js:116` |
| 会话销毁（`session/disposed`）——**中断/重载保底** | 先补写进行中的回合，再结段 | `src/capture.js:149` |
| 上下文占用 ≥ `pressureRatio`（默认 0.8） | 1 条 `episodes`，`trigger=context_pressure` | `src/capture.js:122-129` |
| 回合以 `max-tokens` 结束 | 1 条 `episodes`，`trigger=max_tokens` | `src/capture.js:120-122` |

**episode 只有两个自动来源（`context_pressure` / `max_tokens`）加一个显式来源（`explicit_save`）。**
`idle_1h`（空闲 1 小时自动总结）与 `session_end`（会话销毁自动结段）已在 C 组移除，不再生成；库里已有的历史行不动（见 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md) §II3 与迁移脚本 `scripts/migrate-v2.mjs`）。

> **「中断/重载保底」是正式设计，不是 bug。** 结段（把缓冲里的回合落成 memory）有三条入口：正常路径是 `turn/end`；另外两条是保底——`turn/start` 到达时若缓冲非空（说明上一回合没收到 `turn/end`：中断、崩溃、进程被杀），以及 `session/disposed`。这样「半截回合」也能落盘，重载后不会凭空丢一段。
>
> **设计对照**（原文见项目最初的 `OPERATIONS.md` §1「自动写入」表）：原文只写了「每个回合结束（`turn/end`）1 条 memories」一条入口 → **设计追认**：`turn/start` 与 `dispose` 同样是正式入口，定位为「中断/重载保底」。

**没有删除/修改接口**：工具面没有 `memory_delete` / `memory_update` / `memory_clear`。

> α 淘汰（写入门）只处理 `evictGraceDays`（默认 7 天）**之外**的条目：保护期内的 episode/memory 既不回收原文，也不删行。候选排序 `hits ASC, at ASC, id ASC`。首次写入只做初始化、不淘汰任何东西。详见 [IMPLEMENTATION §IV](docs/IMPLEMENTATION.md)。

### 子代理：两层限制（J1）

子代理**不许写记忆**，用两层拦住：

| 层 | 在哪 | 效果 |
|---|---|---|
| ① 工具不可见 | `index.js` 的 `agent/created` 监听里，对 `origin === 'subagent'` 的 agent 调 `agent.ctx.tools.restrict({ deny: ['memory_save'] })` | 子代理的模型**根本看不到** `memory_save`，连尝试的机会都没有 |
| ② 工具内早退 | `src/tools.js:77-87` 的 `capture.skipsSubagent(session)` 分支 | 即便层①没挂上（宿主旧版本、或拿不到 `agent.ctx`），调用也会被挡下并返回 `{ok:true, skipped:true, reason:'subagent'}` |

**`restrict` 必须用 `agent.ctx`**：挂在插件全局 `ctx` 上会直接抛「a context-global restriction would mask every agent」——那是异常不是警告。层②是兜底，层①挂了会在日志里记 `subagent_tools_restricted`，没挂会记 `SUBAGENT_RESTRICT_SKIPPED`（降级不抛错）。

> 这里**不看** `includeSubagents`：那个开关管的是「子代理的回合要不要被采集」，不是「子代理能不能建 episode」。详见 [IMPLEMENTATION §IX](docs/IMPLEMENTATION.md)。

---

## 2. 工具参考

### 2.1 `memory_save`

**用途**：把一个已完成的任务记进记忆库。成功、失败都要调用，一个任务一条。

**参数**

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `action` | string | ✅ | 一句话说清「做了什么」，含关键对象/文件/命令。会变成召回卡片的第一句 |
| `outcome` | `success` \| `failure` \| `partial` | ✅ | 结果 |
| `title` | string | | 标题（≤60 字）；缺省取 `action` 前 40 字，再空则「未命名任务」 |
| `steps` | string[] | | 操作流程，按发生顺序；空串与非字符串会被过滤 |
| `note` | string | | 结果补充：失败原因、遗留问题、下一步 |
| `tags` | string[] | | 标签，如工具名/子系统名；空串与非字符串会被过滤 |
| `detail` | string | | 需要原样保留的长内容（关键报错、命令输出、决策理由）；不传则用本回合对话原文 |

参数定义：`src/tools.js:36-72`。

**返回**

| 字段 | 说明 |
|---|---|
| `ok` | 恒为 `true`；失败会抛错而不是返回 false |
| `skipped` | **只在跳过时出现**：子代理且 `includeSubagents=false` 时为 `true` |
| `reason` | 同上的 `skipped` 伴生字段，值为 `subagent` |
| `episodeId` | 新建的「总结触发」行 id（`ep_` 前缀）；跳过或没内容时为 `null` |
| `memoryIds` | 本次**同时关联**的已落盘记忆 id 列表。本回合自己的记忆要等回合结束才写入，所以通常是 `[]` |
| `store.entries` / `store.bytes` / `store.capacity` | 当前条目数 / 占用字节 / 容量 L |
| `code` | **只在没写成时出现**：`NO_CONTEXT`（会话里没有可归属的已落盘记录，也没有进行中的回合）或 `EPISODE_WRITE_FAILED`（写库失败，详情见日志）。此时 `ok:false`，不抛错 |
| `message` | 与 `code` 配套的人话说明 |

返回结构：`src/tools.js:117-122`（正常）、`:79-86`（跳过）。

**行为**

1. 把本会话中尚未被任何 episode 覆盖的 `memories` 归拢为本段的「范围」（`src/capture.js:393`）；
2. **先**把这些原文按时间戳追加进 `journal/YYYY-MM-DD.md`，再建 episode（`:398` 早于 `:400`）；
3. 写 1 条 `episodes`（`trigger='explicit_save'`），并建立 `episode_memory` 关联；
4. 若传了 `detail`，它会追加到**本回合**那条 memory 的原文末尾（标记 `## 补充说明（memory_save）`，`:262`）；
5. 本回合结束时，那条 memory 会自动关联到本回合内创建的所有 episode（`:305`、`:321-325`）；
6. 子代理且 `includeSubagents=false` 时直接返回 `{ok:true, skipped:true, reason:"subagent"}`，**不写任何行**，不执行 1–5（`src/tools.js:77-87`）。

> **没有内容就不建 episode（J2/J3）**：`saveExplicit()` 在「没有可归属的已落盘记忆」**并且**「缓冲里也没有进行中的回合」时拒绝，返回 `reason: 'NO_CONTEXT'`；工具层据此返回 `{ok:false, code:'NO_CONTEXT'}`，并记一条 `EPISODE_EMPTY` 告警。
> 只看「有没有成员」，**不看原文是否还在**——原文被空间策略回收（`content_state='trimmed'`）的 memory 仍然算成员，摘要还在就有价值。
> 另外：**进行中的回合不算空**。当前回合要等 `turn/end` 才落盘、再回挂到本回合的 episode，所以在回合中途 `memory_save` 时 `memoryIds` 是 `[]`，但 episode 会正常创建。

---

### 2.2 `memory_recall`

**用途**：找记忆。先搜「总结触发」条目（episodes），再用「原文+摘要」条目（memories）补足；只回摘要，要原文再用 `memory_open`。

**参数**（`src/tools.js:131-151`）

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `query` | string | ✅ | 自然语言或关键词 |
| `limit` | integer | | 返回条数 **1–20**，默认取 `recallLimit`（5）。超出范围被夹紧，不报错 |
| `project` | string | | 项目名；缺省取当前会话工作目录的目录名 |
| `since` | string | | 只看该时间之后（ISO 8601 或纯数字 epoch 毫秒） |
| `until` | string | | 只看该时间之前 |
| `scope` | `project` \| `all` | | 默认 `project`（本项目 + 全局），`all` 搜全部 |

**返回**

| 字段 | 说明 |
|---|---|
| `items[]` | 卡片数组，episodes 在前、memories 在后 |
| `items[].id` | `ep_…` 或 `mem_…`，可直接喂给 `memory_open` |
| `items[].source` | `episode` / `memory` |
| `items[].time` | 结束时间（epoch ms） |
| `items[].title` / `action` / `flow[]` / `outcome` | 摘要四要素 |
| `items[].project` | 项目名，全局记忆为 `null` |
| `items[].hits` | 该条在索引载入时（激活后新写入的行则为写入时）的累计召回/打开次数；之后的自增只落库、不回写卡片。**只计返回给模型的那些**：被 token 预算截断掉的不加 |
| `items[].memoryIds` | 仅 `source=memory` 时出现 |
| `total` | `limit` 截断后、预算截断前的候选数；预算截断时可能大于 `items.length` |
| `hint` | 提示语：无结果 / 被 token 预算截断 / 可继续 open |

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §2.2）：
> - `items[].hits`：原文只写「累计召回/打开次数」，未说明截断的算不算 → **设计补全**：明确「只计返回给模型的」。
> - `total`：原文写「本次返回的卡片数（被 `limit` 截断后）」→ **设计更正**：那是候选数而不是返回数；预算截断时 `total > items.length`。

字段定义：`src/tools.js:271-285`；`total` 与 `hint`：`:174-183`。

**行为**

- 打分 = `RRF(BM25, 余弦)` × 时间衰减。词法走 JS 侧 BM25（自实现中文二元组/三元组，未用 SQLite FTS5 trigram），向量是 384 维本地哈希向量（int8）。公式与参数见 [IMPLEMENTATION §III](docs/IMPLEMENTATION.md)。
- `limit` 是**两类合计**：episodes 先占名额，剩余给 memories；被已返回 episode 覆盖的 memories 不重复出现（`src/search.js:167-182`）。
- `project` 过滤**会保留** `project IS NULL` 的全局记忆（`src/search.js:122`）。
- 单次总预算 `recallTokenBudget`（默认 5200 token，按 CJK 每字 1、其它每 4 字符 1 估算，不是 BPE 计数），超出截断并在 `hint` 说明；**至少保留 1 条**，因此单条可能超过预算（`src/rank.js:97-106`）。
- **只有真正返回的卡片**才 `hits += 1`（落盘，上限 2147483647）；被 token 预算截断掉的不计（`src/tools.js:170-172`）。卡片里的 `hits` 取自内存索引的载入时快照，不随后续召回更新（淘汰排序读库里的真实计数，所以排序不受影响）。

---

### 2.3 `memory_open`

**用途**：按 id 取原文。传 episode id 会自动展开成它覆盖的所有 memory。

**参数**（`src/tools.js:191-198`）

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `ids` | string[] | ✅ | `memory_recall` 返回的 id；`ep_` 会展开。非字符串元素被静默跳过 |
| `maxChars` | integer | | 每条上限，默认 8000；最小 200（更小的值被抬到 200），非数字按 8000 |

**返回**（`src/tools.js:287-300`）

| 字段 | 说明 |
|---|---|
| `items[].id` | memory id |
| `items[].kind` | 恒为 `memory` |
| `items[].title` / `time` / `summary` | 摘要信息 |
| `items[].body` | 带时间戳的原文。段落标签有五种：`用户` / `助手` / `工具 <name>` / `结果` / `结果（失败）`，形如 `## 2026-11-04 15:58:13 用户`（`src/summarize.js:109-136`） |
| `items[].truncated` | 是否被 `maxChars` 截断（截断后末尾追加「…（截断，共 N 字符）」） |
| `items[].detailState` | `full` / `trimmed`（原文已被空间策略回收）/ `never` |
| `missing[]` | 查不到的 id（`ep_` 不存在、或 memory id 不存在） |

**行为**：返回的 memory 会 `hits += 1` 并更新 `last_hit_at`（`src/tools.js:224` → `src/db.js:338-344`）；`detailState='trimmed'` 时只有摘要、没有原文，属正常淘汰结果。

> `body` 里的工具结果在 **capture 时**已按 400/800 字符规则截断（`src/summarize.js:126-128`），所以长工具输出从这里只能看到头尾两段。当前没有完整工具输出的读取入口。

---

### 2.4 `memory_stats`

**用途**：只读查看容量与淘汰状态，排查用。

**参数**：无（`{}`）。

**返回**（`src/tools.js:243-266`）

| 字段 | 说明 |
|---|---|
| `entries` / `episodes` / `memories` | 总条目数（= episodes + memories）及分表条目数 |
| `bytes` / `capacity` | 已用字节（含 memory 原文部分）/ 配置的 L |
| `capacityAtRecompute` | 缓存 α 时使用的 L；与 `capacity` 不一致说明 α 还没按新 L 重算 |
| `recallTokenBudget` / `journalMaxBytes` / `embedDims` | 本代进程实际生效的配置 |
| `alpha` | **缓存的** α（`g_avg / L`），只在重算时刻或 L 变更时变化 |
| `gAvg` | 缓存的平均新增字节数 |
| `callsSinceAvg` | 距下次重算还差多少（已累计的调用数） |
| `nextRecomputeIn` | = `max(0, max(1, ceil(entries/2)) - callsSinceAvg)` |
| `nextEvictCount` | 本次写入计划处理的条数 = `floor(alpha × entries)` |
| `evictGraceDays` | 当前生效的淘汰保护期（天） |
| `evictableEntries` | 可进入淘汰队列的条目数（`at <= now - evictGraceDays`） |
| `protectedEntries` | 保护期内的条目数 = `entries - evictableEntries` |
| `nextEvictCandidates` | 本次真正可能处理的条数 = `min(nextEvictCount, evictableEntries)` |
| `recentEvictions[]` | 本次插件激活内最近 5 次淘汰审计，每条含 `ts/alpha/gAvg/cutoff/n/eligible/planned/deleted/entries` |
| `resume[]` | 最近 3 条会话恢复诊断（全量在 `log/plugin.log`） |
| `recentErrors[]` | **本次激活最近 5 条**错误/告警，每条含 `ts/code/event/step/impact/action/level`；只看这一项就知道坏在哪、影响什么、怎么办（§8） |
| `errorCounts` | 本次激活按 `code` 聚合的计数，如 `{"MEMORY_WRITE_FAILED": 2}`；历史全量查 `log/events-*.jsonl` |
| `dbPath` | 数据库绝对路径 |

---

## 3. 安装与升级

### 3.1 包的结构

实际安装目录（本机）：`C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；profile 的 `node_modules\@local\dsh-memory` 是指向它的 junction。本文所在目录 `projects\dsh-memory` 是**工作副本**，与运行版分离且互不影响。

```
<实际安装目录>\
  package.json          name=@local/dsh-memory, type=module, dsh.bundle.patch, dsh.client
  cordis.patch.yml      - insert: [{ id: dsh-memory, name: '@local/dsh-memory' }]
  index.js              apply(ctx, config)
  client.js             浏览器配置卡片（Plugins 页，11 个 volatile 字段）
  src/*.js              13 个模块（含 schema.js、prompt.js）
  locale/{en,zh}.json   Plugin Manager 里显示的名称与描述
  icon.svg              图标
  scripts/migrate-v2.mjs  一次性迁移脚本（v1 → v2，人工确认后执行）
  src/log.js            结构化文件日志（K 组：错误码表、按天轮转、14 天保留）
  test/*.test.mjs       17 个测试文件、219 条用例（只用于本地测试，Host 不加载）
```

包内**不装** `docs\`、`GUIDE.md`、`README.md`、`tmp\`——它们是工作副本的开发文档。本工作副本的 `package.json` 关键字段：

```json
{
  "name": "@local/dsh-memory",
  "type": "module",
  "main": "index.js",
  "exports": { ".": "./index.js", "./client": "./client.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-settings",
        "@deepseek-ai/dsh-client-ui-plugin-manager"
      ]
    }
  },
  "peerDependencies": {
    "@deepseek-ai/dsh-tools": ">=0.2.2-rc.1",
    "@deepseek-ai/schemastery": "3.18.5"
  }
}
```

### 3.2 安装

1. 以 `link:` 方式装进 profile：`plugin_manager { action: "install_bundle", target: "<插件的绝对路径>" }`。
2. 装好后实际代码在 `Documents\deepseek-harness-plugins\dsh-memory`，profile 只留一个 junction。
3. 首次激活后若工具不出现，看 §6 第一行。

> 历史坑（已不适用，留一句备查）：早期版本直接 `import '@deepseek-ai/dsh-tools'` 而没声明 peer，会以 `ERR_MODULE_NOT_FOUND` 失败；现在 `peerDependencies` 已声明，走 linked-root 映射。

### 3.3 升级、重载与卸载

- **改代码后**：只改 `projects\dsh-memory` 不会影响运行版。确认改动后把它显式同步到 `Documents\deepseek-harness-plugins\dsh-memory`（覆盖，不是 commit），再 `set_plugin { target: "include:dsh-memory", enabled: false }` → `true`。
- **重载**：同一路径再 `install_bundle` 会返回 `already-installed`，用上面的行级开关重载即可；`apply()` 每次重载都会重建索引、重算 α、跑 resume（不再有空闲重算，见 §1）。
- **改配置后**：同样需要重载或重启，再用 `memory_stats` 核对 `capacity`、`recallTokenBudget`、`journalMaxBytes`。
- **卸载**：`remove_bundle { target: "@local/dsh-memory" }`；数据目录不会自动删除，需要手工删 `engram` 目录。

#### 数据库结构版本与迁移

`src/db.js` 的 `SCHEMA_VERSION` 当前为 **2**：`episodes.trigger` 的 CHECK 只有三值（`explicit_save` / `context_pressure` / `max_tokens`），空库从零建出来就是新结构。

**v2 还包含 H4 的 `conclusion` 列**：`episodes` 与 `memories` 两表都有 `conclusion TEXT`（可空）。v2 从未上线，所以这一列直接并入 v2，没有再升到 v3。

v1 旧库（五值 CHECK，含 `idle_1h` / `session_end`）需要跑一次重建脚本。**先在副本上验，再对真库执行**：

```powershell
# 1) 只校验不写：报告条数、旧 trigger 分布、备份将落到哪
& $node scripts\migrate-v2.mjs --db tmp\db\engram.db --dry-run
# 2) 确认无误后对副本真跑（会先在 <dir>\backup\ 下留一份备份）
& $node scripts\migrate-v2.mjs --db tmp\db\engram.db
```

**两张表走两条路径**：

| 表 | 做法 | 原因 |
|---|---|---|
| `episodes` | **重建**（12 步） | SQLite 改不了已有 CHECK；顺带加 `conclusion` |
| `memories` | **`ALTER TABLE ADD COLUMN`** | 没有 CHECK 要改，只加一列；不做多余的整表重建，少一次出错机会 |

旧 `idle_1h` / `session_end` 行**不删**，改映射成 `explicit_save`，原值写进 `trigger_note`（`（旧自动结段：idle_1h）…`）以便溯源——迁移后会逐类核对带标记的行数必须等于迁移前的条数，对不上就判失败。

带事务、迁移前后校验、可重复执行（已迁移则跳过）。**运行库请先停插件再执行**，回滚方式是用 `<dir>\backup\` 下的备份整体覆盖。

### 3.4 配置来源

1. `src/config.js` 的 `DEFAULTS` 是**唯一默认值来源**；
2. 插件自己的 `cordis.patch.yml` 的 insert 行**不写** `config`；
3. 需要覆盖时，在 `C:\Users\13456\.dsh\profiles\desktop\cordis.patch.yml` 增加 `dsh-memory` 行，`config` 是**整体替换、不深合并**，必须重述全部要保留的键。

```yaml
- id: dsh-memory
  config:
    capacityBytes: 1073741824
    evictGraceDays: 7
    recallTokenBudget: 5200
    journalMaxBytes: 1048576
```

---

## 4. 配置

### 4.1 数据目录

`dataDir` 默认空串，解析顺序：设了 `DSH_HOME` → `%DSH_HOME%\engram`；没设 → `~/.dsh/engram`（`src/config.js:58-60`、`index.js:23`）。本机 `DSH_HOME` 即 `C:\Users\13456\.dsh`，数据在 `C:\Users\13456\.dsh\engram\`：`engram.db`（+ 运行期 `-wal`/`-shm`）、`journal\YYYY-MM-DD[-N].md`（内部归档，不是读取接口）、`log\maintenance.jsonl`（淘汰审计，一行一条 JSON）、`log\plugin.log`（每次激活一行）。后两个只追加、不轮转。

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §5 配置表）：原文把 `dataDir` 的默认值直接写成 `~/.dsh/engram` → 已过时。真实默认是**空串**，由 `defaultDataDir()` 现算：优先 `DSH_HOME`，其次 `~/.dsh`，再拼 `engram`。本机两者结果相同，但设了 `DSH_HOME` 的机器上路径会变。

表结构（四张表 + 8 个索引 + 4 条 PRAGMA + 6 个 meta 键）见 [IMPLEMENTATION §I](docs/IMPLEMENTATION.md)。

### 4.2 配置项（15 个）

| 键 | 默认 | 取值范围（超出被夹紧，不报错） | 说明 |
|---|---|---|---|
| `enabled` | `true` | 布尔 | 总开关；`false` 时 `apply()` 直接返回，不注册任何东西 |
| `dataDir` | `''` | 字符串 | 空串按 §4.1 解析（`DSH_HOME/engram`） |
| `capacityBytes` | `1073741824` | ≥ 1024 | **L**，默认 1 GiB |
| `evictGraceDays` | `7` | 0 – 3650 | 淘汰保护期（天）；`0` = 关闭保护 |
| `pressureRatio` | `0.8` | 0.05 – 1 | 上下文占用多少触发结段；依赖 Host 的 `tokenMeter`，取不到就不触发 |
| `embedDims` | `384` | ≥ 32 | 向量维度；变更后激活时全量重编码 |
| `recallLimit` | `5` | ≥ 1 | `memory_recall` 的默认条数（仍受工具侧 20 上限约束） |
| `recallTokenBudget` | `5200` | ≥ 200 | 单次召回 token 预算 |
| `detailMaxChars` | `24000` | ≥ 1000 | 单条 memory 原文上限（字符），超出按头 60% / 尾 40% 保留 |
| `journalMaxBytes` | `1048576` | ≥ 65536 | journal 分片切换阈值（不计入 L）；单次追加可让分片略超 |
| `includeSubagents` | `false` | 布尔 | 是否记录子代理会话；`false` 时自动采集与 `memory_save` 都跳过子代理 |
| `filterSystemInjection` | `true` | 布尔 | 是否过滤整回合都是机器注入的回合（见 §9）；`false` 恢复旧行为（全收） |
| `memoryBlockMaxChars` | `10000` | 数字 | 记忆区的字数上限（按码点算）；`0` 表示不限制（见 §11） |
| `memoryBlockPath` | `''` | 字符串 | 记忆区文件路径；空串表示 `<dataDir>/memory.md`。非 volatile，改后需重载 |
| `recencyBoost` | `0.15` | 0 – 1 | 时间衰减权重 |

默认值原文 `src/config.js:6-20`，夹紧规则 `src/config.js:44-54`，字段定义与 volatile 标记 `src/schema.js:11-60`。

> **`gapMinutes` 已废弃（需求 C6）**：它只服务于已删除的 `idle_1h` 自动总结，因此从 `DEFAULTS`、`Config`、配置页字段与 `memory_stats` 返回里一并删除。
> 旧 profile 的 `cordis.patch.yml` 里仍写着 `gapMinutes: 60` 也**不会报错**——`resolveConfig()` 只取认识的键，未知键静默忽略；`Config` 也不再声明它。建议顺手删掉那一行。

### 4.3 配置页与生效时机

- `src/schema.js` 导出 `Config`（schemastery），提供字段定义、默认值与 `.volatile()` 标记；12 个运行期字段是 volatile，`enabled`、`dataDir`、`memoryBlockPath` 不是（路径要在加载期解析，改它需要重载）。
- **表单由插件自带的 `client.js` 渲染，不靠 Settings 自动生成**：`index.js:52-60` 显式调用了 `settings.configure({ auto: false })`，Host 不会为这个条目合成设置表单；配置卡片由 `client.js` 在 Plugins 页自己注册（`ctx.configForms.whileServed` → `ctx.slots.inject('plugins.item')`，`client.js:339-343`），字段清单在 `client.js` 的 `FIELDS`（12 项，与 volatile 字段一一对应）。`Config` 的 `.volatile()` 是这套机制的前提——Host 只为 volatile 字段提供在线可写的引用。
- `enabled` 与 `dataDir` **在界面上调不了**，只能改 profile 的 `cordis.patch.yml`。
- 保存的值**在插件重载后生效**（配置在 `apply()` 时读一次）。
- 默认值仍来自 `src/config.js` 的 `DEFAULTS`，`test/modules.test.mjs:38-44` 有一条用例校验两者不漂移。

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §5 注）：原文写「插件从 `src/schema.js` 导出 `Config`（schemastery），**Settings/Plugin Manager 可以渲染配置表单并做类型校验**」→ **设计变更**：现改为插件自带配置卡片（`client.js`）+ `settings.configure({ auto: false })` 关掉 Host 自动合成表单。`Config` 仍是字段定义与默认值的唯一来源（`DEFAULTS` 不漂移由单测守住），但渲染责任已经移到插件自己。

---

## 5. 依赖与测试环境

运行时依赖有三条 **peer**：

```json
"peerDependencies": {
  "@deepseek-ai/dsh-tools": ">=0.2.2-rc.1",
  "@deepseek-ai/schemastery": "3.18.5",
  "@deepseek-ai/dsh-error": ">=0.2.2-rc.1"
}
```

> `@deepseek-ai/dsh-error` 是 K 组之后才成为**运行时**依赖的：日志用它做错误分类（`HarnessError` 的 `code`），所以从 `devDependencies` 移到了 `peerDependencies`。在 K 组之前它确实没人用。

- 插件以 `link:` 装进外部目录时，DSH 的 linked-root 解析只把 **`peerDependencies` 里列出的名字**映射到运行时安装的那一份；写成 `dependencies` 会落一份物理副本，反而不走映射。
- **版本规则**：peer 必须覆盖当前运行时。当前运行时为 `0.3.0-rc.1`，本工作副本与运行版的 `dsh-tools` peer 都是 `>=0.2.2-rc.1`，够用；DSH 再升级后两处（运行版、工作副本）一起看，避免新运行时超出 peer 范围。

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §3.5）：原文写 peer 为 `"@deepseek-ai/dsh-tools": "0.2.1-rc.5"`，且「peer 版本必须**等于**运行时版本，否则兼容性预检会拒绝加载」→ 已过时，现规则是「peer 是**下界**，必须**覆盖**当前运行时」（`>=0.2.2-rc.1` 覆盖 `0.3.0-rc.1`）。别再照抄精确 pin：精确 pin 会在运行时每次升级时失效。
- `devDependencies` 共 **20 个**包（含上面三个 peer 的本地副本），只为本地单测：测试要真实 `import` `dsh-tools`，而它的静态导入还需要 cordis、dsh-llm、dsh-scope 等。**Host 不会安装它们**，运行时导入仍走 peer 映射。
- 当前工作副本已有 `node_modules` 与 `pnpm-lock.yaml`（后者不进 git），可直接逐文件跑测试；需要重建依赖时：

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store --config.auto-install-peers=true
```

> `pnpm` 默认把 store 写到工作区外，会被沙箱拒绝；这里显式使用工作区内的 `scratch\pnpm-store`。`pnpm add` 时也要显式带 `--store-dir`。

### 5.1 跑测试

9 个文件逐个跑（`& $node test\capture.test.mjs` … `& $node test\vector.test.mjs`），退出码都应为 0。**不要用 `node --test test/`**：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM）。`package.json` 里的 `scripts.test` 正是 `node --test test/`，在本机不可用。

用例分布（合计 219）：capture 15 / db 10 / evict 15 / modules 5 / rank 6 / search 16 / summarize 11 / tools 6 / vector 6 / db-schema 11 / log 16 / empty-episode 10 / filter 16 / conclude 25 / block 17 / note-tool 23 / episode-conclusion 11。`capture.test.mjs` 的 stderr 里出现 `disk full` 是**故意模拟**写失败，属正常。

---

## 6. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 工具不出现 | `plugin_manager { action: "list_plugins" }` 看 `include:dsh-memory` 的 `fiberPhase`；`null` 表示没激活，`set_plugin` 关开一次 |
| `ERR_MODULE_NOT_FOUND` / 兼容性预检拒绝 | 看 `package.json` 的 `peerDependencies` 是否列了该包、版本范围是否覆盖当前运行时；**不要**改成 `dependencies` |
| 召回为空 | 换关键词、放宽 `since`/`until`、或 `scope:"all"`；库为空时先 `memory_save`。注意无关查询会被余弦 0.12 兜底阈值判成空（[IMPLEMENTATION §III5](docs/IMPLEMENTATION.md)） |
| 原文显示 `trimmed` | 空间策略已回收原文，摘要仍在（`memory_open` 的 `detailState`） |
| 原文看起来不完整 | 工具结果在 capture 时已按 400/800 规则截断，属设计；当前没有完整输出的读取入口 |
| 数字对不上 | 用 `memory_stats` 看 `capacity` / `capacityAtRecompute` / `alpha` / `gAvg` / `nextEvictCount` / `evictableEntries` / `protectedEntries` / `nextEvictCandidates`，再对照 `log/maintenance.jsonl`（每行含 `cutoff` / `eligible` / `planned`） |
| 最近写入的记忆没被淘汰 | 正常：`evictGraceDays`（默认 7 天）内的条目不进候选；看 `memory_stats.evictableEntries` 是否为 0 |
| 库体积超过 `capacityBytes` | 正常：保护期内的条目不能淘汰，全部在保护期内时本次 `planned=0`。可调小 `evictGraceDays` |
| 改配置后行为没变 | 配置在激活时读取；`set_plugin false → true` 或重启，再用 `memory_stats` 核对 |
| 配置页没有表单 | 该条目必须声明 volatile 字段才会出现表单（[IMPLEMENTATION §VI3](docs/IMPLEMENTATION.md)）；`enabled`/`dataDir` 不在页面上 |
| 向量召回变差 | 检查 `memory_stats.embedDims` 与库内 `meta.embed_dims`；维度变更后激活日志应有 `reindexed N rows` |
| 子代理写不进记忆 | 设计如此：`includeSubagents=false` 时子代理的 `memory_save` 返回 `skipped:true`，不写库。重载后任务被切成两段也属同类：`resume()` 通常能接上上次的回合，但重载瞬间恰有事件提交时那一小段可能缺失 |
| 改了 `capacityBytes`，`nextEvictCount` 还是 0 | 看 `memory_stats.capacity` 与 `capacityAtRecompute` 是否都等于新值。都对上还是 0，就是条目数不够：`nextEvictCount = floor(alpha × entries)`，要到 `1/alpha` 条才删第一条（5 MiB 约 848 条、9 MiB 约 1526 条） |
| 审计记录里的 `entries` 跟库里总数差一两条 | 口径：审计写的是**本次写入前**的总数（[IMPLEMENTATION §IV4](docs/IMPLEMENTATION.md)） |

---

## 7. 实现要求（改这个插件必须守的）

1. **配置双源**：加字段要同时改 `src/config.js` 的 `DEFAULTS` 与 `src/schema.js` 的 `Config`，`test/modules.test.mjs:38-44` 会拦住漂移。
2. **volatile 与配置页同步**：能被在线调的字段加 `.volatile()`，同时在 `client.js:20-32` 的 `FIELDS` 里加一项，否则界面上调不到。
3. **表单不由 Host 生成**：`index.js:52-60` 已关自动合成，改配置页只改 `client.js`。
4. **不要加 `dependencies`**：peer 之外再加依赖会落物理副本、缺映射，反而加载不了。
5. **运行版是仓库外覆盖**：改完要显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 再重载；那里没有 git 历史，只改工作副本也不影响正在使用的记忆库。
6. **`src/schema.js:7-9` 的注释已过时**（说 Host 会渲染 volatile 表单），改那个文件时顺手改注释。其余实现约束见 [IMPLEMENTATION §VI3](docs/IMPLEMENTATION.md)。

> 证据看 `records\dsh-memory\evidence\`（含 2026-12-09 代码对齐与测试重跑），决策与迁移看 `records\dsh-memory\notes\`，工作区约定与项目索引看 [WORKSPACE.md](../../WORKSPACE.md)。

---

## 8. 日志

插件有两路日志：**结构化文件日志**（自己落盘，给排查用）＋ **Host 的 `ctx.logger`**（降到宿主控制台，作兜底通道）。

### 8.1 落盘位置与轮转

| 项 | 取值 |
|---|---|
| 目录 | `<dataDir>/log`（不新增目录，与 `maintenance.jsonl`、`plugin.log` 同处） |
| 文件 | `events-YYYY-MM-DD.jsonl`，**按本地日期分文件**，一行一个 JSON 对象 |
| 轮转 | 每次写入前比较日期，跨天自动换到新文件 |
| 保留 | 插件激活时扫描同前缀文件，删除 **超过 14 天** 的；`maintenance.jsonl` / `plugin.log` 不受影响 |
| 写失败 | 降级到 `ctx.logger.error`，**60 秒内最多一条**；日志写不进去绝不影响记忆写入 |

`dataDir` 按 §4.1 解析，所以本机就是 `C:\Users\13456\.dsh\engram\log\`；开发测试时把 `dataDir` 指到项目 `tmp\` 下即可，**不会碰到运行库的日志**。

### 8.2 级别

| 级别 | 含义 | 例子 |
|---|---|---|
| `error` | 用户能感知的功能坏了 | 写 memory 两次都失败、建 episode 失败 |
| `warn` | 可自愈，稍后会补上 | journal 写失败、pending 队列还有没写成功的 |
| `info` | 正常的关键动作 | 插件激活、容量变更、淘汰执行、向量重编码 |

> **为什么级别不各自分文件**：需求里「级别决定落哪」和「按天轮转」互相冲突。按天已经足够切分，再按级别拆文件会让「排查某一时刻发生了什么」必须跨几个文件按时间拼；所以统一写 `events-YYYY-MM-DD.jsonl`，**用 `level` 字段过滤**。取舍写在 [IMPLEMENTATION §VIII.2](docs/IMPLEMENTATION.md)。

### 8.3 字段

每行固定带：`ts`（UTC ISO）、`pid`、`version`、`level`、`event`、`code`、`step`、`session_id`（会话后 6 位短标签，**不写全 id**）、`turn`、`project`、`message`、`impact`、`action`、`error`；`info` 记录再按类型追加数值字段。

错误码 `ERROR_CODES` 集中维护在 `src/log.js`，每个码都配了固定的「是什么 / 影响什么 / 怎么办」；新增码必须同时补说明，测试会遍历断言。

### 8.4 怎么查

```powershell
$log = "$env:DSH_HOME\engram\log"
# ① 最近 5 条错误的完整上下文（含 impact / action）
Get-Content "$log\events-$(Get-Date -Format yyyy-MM-dd).jsonl" | Select-String '"level":"error"' | Select-Object -Last 5
# ② 按错误码统计今天各发生了几次
(Get-Content "$log\events-$(Get-Date -Format yyyy-MM-dd).jsonl" | ConvertFrom-Json | Where-Object level -eq 'error') |
  Group-Object code | Sort-Object Count -Descending | Select-Object Name, Count
# ③ 追一个会话：按 session_id 短标签把它的全部记录串起来
Get-Content "$log\events-*.jsonl" | Select-String '"session_id":"abcdef"'
```

更快的入口是 `memory_stats` 的 `recentErrors`（本次激活最近 5 条）与 `errorCounts`（按码计数）——不用打开文件就能判断要不要深查。

---

## 9. 采集过滤（A 组）

DSH 会把若干种机器生成的文本当成普通 `user/message` 送进对话（子代理完成通知、每步时间采样、checkpoint 摘要、plan 模式切换、goal 轮次、定时提醒批次）。这些回合被当成记忆写进去就只是噪声——实测 741 条里 167 条（22.5%）。

### 9.1 六类前缀（从真实库提取，不是拍脑袋写的）

前缀取自 `tmp\db\engram.db` 的实测快照（769 memories，2026-12-13）：先把噪声按首行聚类，再逐类确认「这就是它每一行的首行」。

| # | 前缀（**区分大小写，匹配首行开头**） | 类别 | 命中条数 |
|---|---|---|---|
| 1 | `Background subagent` | 子代理完成/停摆通知 | 132 |
| 2 | `Time sampled while preparing turn` | 每步时间采样注入 | 8 |
| 3 | `This is an automatically generated checkpoint` | checkpoint 摘要 | 8 |
| 4 | `The user switched this session` | plan 模式切换（进入 **和** 退出两种措辞都覆盖） | 9 |
| 5 | `<goal_round>` | goal 轮次注入 | 6 |
| 6 | `[SCHEDULE REMINDER BATCH]` | 定时提醒批次 | 4 |
| | | **合计** | **167** |

### 9.2 什么情况才跳过

**整回合**的每条 `user/message` 都是注入才跳过；只要有一条是真话，整个回合照常落库（保住上下文）。另外两条保护：

- **`source.kind` 必须不是别的来源**：`plugin` / `system-prompt` / `ptc-mode` / `test` 这些来源的消息即使文本长得一样，也不算用户说的。
- **带非文本内容块的**（图片、文件）一律当真话，不跳过。
- 前缀只认**首行开头**：用户在正文里引用「Background subagent …」不会被误伤。

跳过的回合**不进 memory、不进 episode**，但日志里有一条 `filtered_turn`（info），带 `rule`/`label`/`turn`/`user_messages`。缓冲照常推进，下一回合不受影响。

### 9.3 怎么关

配置项 `filterSystemInjection`（默认 `true`；配置页叫「过滤系统注入」）。设成 `false` 就恢复旧行为——机器注入回合也照常入库：

```yaml
- id: dsh-memory
  config:
    filterSystemInjection: false
```

改完要 `set_plugin false → true` 重载（§4.3）。

### 9.4 实测效果

用真实库快照回放（`tmp\a-verify\` 副本）：167 条噪声**全部命中**（167/167），602 条真实回合**误伤 0**。详见 [IMPLEMENTATION §X](docs/IMPLEMENTATION.md)。

---

## 10. 摘要怎么生成（B 组）

一条 memory 的 `summary` 不是「用户原话截 100 字」，而是**先说这回合产出了什么**。

### 10.1 结论的五级证据

按强弱依次取；同一级里能取到的都填进去：

| 级 | 证据 | 渲染成 |
|---|---|---|
| 1 | 工具结果里的 `[master 1b7aab3] subject` | `提交 1b7aab3（master）：subject` |
| 2 | 工具结果 / 助手话里的「提交 <hash>」 | `提交 5f48a15：…` |
| 3 | 写文件工具（`write` / `edit` / `apply_patch`）的路径 | `改 …/src/a.js 等 3 个文件` |
| 4 | 失败命令（`[exit code: 1]` 等五种写法都认） | `失败：[exit code: 1] <首行原因>` |
| 5 | 以上都没有 → 最后一条助手消息的首句 | 那句话本身（≤80 字） |

### 10.2 summary 的形状

```
结论：<五级证据之一，≤200 字>；流程：<若干步>；结果：<成功/失败/部分完成>
```

- `结论：` 前缀恒在（H1），整行连同前缀不超过 200 字，超了在末尾加 `…`（H3）。
- 剩余约 100 字留给 `；流程：…；结果：…`，总长仍是原来的 300 字上限（B5）。
- 一个回合完全没有工具调用时保持原样：`<用户原话 100 字>；流程：…；结果：…`，不会硬造一个「结论：无」（B6）。

### 10.3 为什么第 2 级要看助手自己的话

真实会话里 agent 常把 `git commit` 放在 `run_code` 里跑，工具返回的是程序自己的输出，未必带 `[branch hash]`；而它在收尾那句里几乎总会写「提交 `abc1234`」。实测这个形态在库里出现 121 次（带反引号）+ 77 次（不带）。

### 10.4 参与检索（H2）

`summary` 本来就被 `search.js` 的 `textOf()` 拼进索引文本，所以结论里的提交号、路径直接可检索——用提交号或文件名当查询词就能召回对应条目。不需要额外改索引。

### 10.5 实测（H1）

抽 20 条有工具产出的真实回合：结论非空 19/20，含提交号/路径/失败原因 16/20。剩下 4 条是助手确实没提提交号也没提路径（其中 1 条整回合没有任何工具产出）。扩充到 40 条时是 23/40。详见 [IMPLEMENTATION §XI](docs/IMPLEMENTATION.md)。

---

## 11. 记忆区（L 组）

记忆区是一份**由人手工维护的 Markdown 文件**，每次请求都会作为系统提示的一段出现在模型面前。它不是数据库里的东西——你随手编辑它，下一步就生效。

### 11.1 在哪、怎么改

| 项 | 值 |
|---|---|
| 默认位置 | `<dataDir>/memory.md`（`dataDir` 默认 `~/.dsh/engram`） |
| 自定义 | 配置项 `memoryBlockPath`（非 volatile，改后需 `set_plugin false → true` 重载） |
| 字数上限 | 配置项 `memoryBlockMaxChars`，默认 `10000`；`0` 表示不限 |
| 计数方式 | **按码点**，一个 emoji 算 1 个字 |

用任何编辑器改这个文件都可以，不用重启、不用重载——下一步组装系统提示时就是新内容。

### 11.2 用工具改

不想开编辑器就让模型改，用 `memory_note`：

| action | 行为 |
|---|---|
| `read` | 返回 `{ok, content, chars, maxChars, truncated, originalChars, file}` |
| `write` | 整份替换；`text` 传**空字符串**就清空，同时把文件删掉 |
| `append` | 追加到末尾，自动补一个空行；原内容会先 trim |

写超上限**不会抛错**，返回 `{ok:false, code:'MEMORY_BLOCK_TOO_LONG', chars, maxChars}`，文件保持原样。`read` 遇到超限文件会截断并带上说明：「…（记忆区已按上限截断，原有 N 字，上限 M 字）」。

### 11.3 子代理只能读

子代理（`session.header.origin === 'subagent'`）调 `read` 正常；调 `write` / `append` 返回 `{ok:false, code:'READ_ONLY_SESSION'}`，文件一个字节都不动。

要记的内容请写进给主代理的答复里，由主代理写。

> **为什么这层不用 `restrict`**：`tools.restrict({deny})` 是**按工具名**屏蔽的。J 组把 `memory_save` 对子代理整个藏掉，因为「子代理不该保存记忆」是全禁；记忆区是**半禁**（能读不能写），屏蔽 `memory_note` 会连 `read` 一起没掉。所以这一层放在工具内部按身份判断。详见 [IMPLEMENTATION §XIII](docs/IMPLEMENTATION.md)。

### 11.4 写入是原子的

写入先落到同目录的临时文件，再 `rename` 覆盖目标——读的一方不会看到写了一半的内容。写失败时临时文件会被清掉，原来的记忆区保持不变。

### 11.5 和 `memory_save` 的分工

| 想记的 | 用哪个 |
|---|---|
| 一次任务做了什么、什么结果 | `memory_save`（进库，可检索、会被淘汰） |
| 长期要人随时改的偏好、约定、环境坑 | `memory_note`（记忆区，人可编辑、不会被淘汰） |

---

## 12. 结论存在哪（H4）

每条 memory / episode 都有一个独立的 `conclusion` 列，存这一回合「产出了什么」——提交号、改动的路径、失败原因，或助手那句收尾话。

### 12.1 和 summary 是什么关系

| | `conclusion` 列 | `summary` 列 |
|---|---|---|
| 内容 | 完整结论，≤200 字 | 一行提要：`本回合：<结论开头>；流程：…；结果：…` |
| 用途 | 结构化的结论，将来可按它筛选/展示 | 列表里给人看的一行 |
| 长度 | 200 | 300（总长不变） |

**summary 里不再有完整结论**，只保留开头一截作提要。这样同一段文字不会在两处各存一份。

### 12.2 为什么不让 summary 带完整结论

两处都存会让检索**把同一段话索引两次**：词法分数和向量权重都会翻倍，把「结论恰好匹配」的条目不公平地顶上去。在真实文本上量过，重复率约 **32%**。

### 12.3 老数据怎么办

H4 之前写入的行（以及更早版本拼出来的 summary）summary 可能以 `结论：` 开头、整段结论都在 summary 里。这类行 `conclusion` 为 `NULL`，**检索时直接吃 summary 里的文本**。

`search.js` 的 `textOf()` 会自动判断：summary 以 `结论：` 开头或已经包含结论原文时，**不再**把 `conclusion` 列拼进索引。所以老的、新的两种数据都不会重复索引，也不需要回填。

### 12.4 迁移

`conclusion` 列由 `scripts/migrate-v2.mjs` 一次性加到老库上（见 §4.3）。**脚本已就绪但尚未执行**，运行库目前仍是 v1 结构。

### 12.5 episode 的结论从哪来（H1b）

**memory 的结论来自它自己那一回合**（提交号 / 路径 / 失败原因 / 助手收尾话）。

**episode 的结论来自它的成员 memory**：把成员的非空结论去重后、按时间顺序用 `；` 连起来，超过 200 字按 H3 截断。

| 情况 | `episodes.conclusion` |
|---|---|
| 成员里有结论 | 汇总值，例如 `提交 aaa1111：feat: 一；提交 bbb2222：fix: 二` |
| 成员都没结论（纯聊天回合） | **`NULL`** |

**成员都没结论时留 `NULL`，不回退到 `action`。** `action` 是「这一段讲了什么」的人话描述，长度和形态都跟结论不同；塞进 `conclusion` 会让检索把两种性质不同的文本混在一起算分。

> **中途保存也正确。** 模型常在回合结束前就 `memory_save`，那一刻成员还都没落盘，episode 以 `NULL` 出生。等 `turn/end` 把 memory 写进去并回挂到该 episode 时，结论会被**重新汇总并刷新**——包括内存索引里的那份。所以不必担心「先保存的 episode 永远没有结论」。

**已有 episode 不回填**：H1b 之前建的 episode 保持 `NULL`，不写迁移脚本。
