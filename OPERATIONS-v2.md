# dsh-memory 操作手册（v2）

> 版本：2.0.0 · 当前状态：**已安装于 `desktop` profile**（entry `include:dsh-memory`；代码位于 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`）
> 数据目录：`C:\Users\13456\.dsh\engram\` · 数据库：`engram.db`（SQLite，WAL，`user_version=3`）· 记忆区：`memory.md`
> 依赖：Node 内置 `node:sqlite` / `node:fs`；另有 3 条 peer：`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-error`（`>=0.2.2-rc.1`）与 `@deepseek-ai/schemastery`（`3.18.5`）。不联网，无删除接口。
> 本文以 2026-12-14 的**代码实测**为准：代码取工作副本 `projects\dsh-memory`，运行库与日志取 `C:\Users\13456\.dsh\engram`。文档与代码不一致时以代码为准。

---

## 1. 操作清单

模型可见的工具共 **5 个**，全部注册在 Host 全局层：

| 工具 | 作用 | 写库 | 会触发 α 淘汰 | 幂等 |
|---|---|---|---|---|
| `memory_save` | 记录刚完成的任务（成功或失败），**episode 的唯一来源** | ✅ 写 1 条 `episodes` | ✅ 走写入门 | 否（每调用一次一条） |
| `memory_recall` | 检索记忆，**先返回摘要**（episodes），不够再补 memories | ✅ 只更新 `hits`/`last_hit_at` | ❌ | — |
| `memory_open` | 按 id 取回原文 | ✅ 只更新 `hits` | ❌ | — |
| `memory_stats` | 只读查看容量、计数器、淘汰状态、恢复与错误 | ❌ | ❌ | — |
| `memory_note` | 读写**记忆区** `memory.md`（read / write / append） | ❌（写的是文件，不是库） | ❌ | `read` 幂等；`write` 整体覆盖 |

> `memory_note` 是新增的第 5 个工具（`src\note-tool.js`），子代理只读。详见 §2.5。

### 1.1 自动写入：三条入口，一次写**整段缓冲**

除 `memory_save` 外，插件还会自己往库里写 `memories`。**一次写入不等于一个回合**：写入时把当时缓冲里的全部事件一次性落成**一条** memory。

| 入口 | 触发时机 | 写入 | 代码位置 |
|---|---|---|---|
| `turn/end` | 回合正常结束 | 1 条 `memories`（整段缓冲：原文 + 规则摘要） | `src\capture.js` `observe()` → `finalize(session, state, false)` |
| `turn/start`（缓冲非空） | 新回合开始，但上一回合没等到 `turn/end` | 同上，强制落盘（`forced=true`） | `src\capture.js` `observe()` 首行分支 |
| `session/disposed` | 会话被销毁 | 同上，落完即删状态；**不建 episode** | `src\capture.js` `dispose()` |

**粒度说明**：缓冲按会话累积 `session/event`，上限 4000 条（超出丢最旧的）。正常路径下一个 `turn/end` 对应一条 memory；但 `turn/start` 保底与 `session/disposed` 保底也会写 memory，所以「一次写入」可能覆盖不足一个回合，也可能覆盖多个回合（若中间缺 `turn/end`）。子代理会话在 `includeSubagents=false` 时整条链路跳过。

### 1.2 自动创建 episode 的触发器：**没有**

| 触发器 | 状态 |
|---|---|
| `explicit_save`（`memory_save`） | ✅ **唯一来源** |
| `idle_1h` / `session_end` | ❌ 已删除（空闲计时器随之删除） |
| `max_tokens` / `context_pressure` | ❌ 已删除（`closeEpisode()` 一并删除，`pressureRatio` 配置作废） |

> 也就是说：**不调 `memory_save` 就不会长 episode**。`turn/end`、`turn/start` 保底、`session/disposed` 三处只落 memory，不建 episode。历史上写进库的 `trigger` 旧值不动。

### 1.3 系统提示：三段

插件注册三段 system 段，`order` 都取自 `getSectionOrder('TOOL_REPORT')`，`interpolate: false`：

| 段名 | 内容 | 何时更新 |
|---|---|---|
| `tool:memory` | 记忆工具的用法说明（何时 save / recall / open） | 固定文本 |
| `tool:memory-note` | 记忆区的用法说明（read / write / append、子代理只读） | 固定文本 |
| `tool:memory-block` | **记忆区本体**：`text` 是回调，每次组装系统提示都现读 `<dataDir>\memory.md`（可用 `memoryBlockPath` 改） | 每步现读，**不缓存**：外部编辑器改完，下一步就生效 |

- `tool:memory-block` 的读取失败（文件不存在除外）按空串处理并记 `BLOCK_READ_FAILED`；超过 `memoryBlockMaxChars` 时按**码点**截断并附一句「原有 N 字，上限 M 字」。
- 文件不存在 → 段为空串，不报错（记忆区本来就可以没写过）。
- 子代理会话会额外注册一段 `tool:memory-note-subagent` 的权限说明（只是提示，不负责拦截）。

### 1.4 子代理拦截

| 工具 | 拦截方式 | 层数 |
|---|---|---|
| `memory_save` | `agent.ctx.tools.restrict({ deny: ['memory_save'] })`，子代理**看不到**这个工具 | 宿主注册表一层（藏掉）；`saveExplicit()` 里 `skipsSubagent()` 早退为兜底 |
| `memory_note` | 工具**保持可见**（read 仍要能用），`write` / `append` 被两层拦：① `agent.ctx.tools.guard()` 在执行前拒绝；② 工具内 `refuseSubagentWrite()` 兜底（Host 不提供 `guard()` 时仍是只读） | 两层，同一答案 `READ_ONLY_SESSION` |

- `restrict` 按**工具名**生效，用它 deny `memory_note` 会把 `read` 也一起拿走，所以记忆区改用动作级拦截。
- 拦截与 `includeSubagents` 无关：那个开关只管**子代理的回合要不要被采集**，从不是「子代理能否写」。
- 两层都没挂上时记 `SUBAGENT_RESTRICT_SKIPPED`，此时只剩工具内早退这一层。

**没有删除/修改接口**：工具面没有 `memory_delete` / `memory_update` / `memory_clear`；`memory_note` 改的是记忆区文件，不是库。

> α 淘汰（写入门）只处理 `evictGraceDays`（默认 7 天）**之外**的条目：保护期内的 episode/memory 既不回收原文，也不删行。候选排序 `hits ASC, at ASC, id ASC`。详见 §4/§7。
>
> **N 的口径**：淘汰条数 `n = floor(α × N)`，`N` 与 `recentEvictions[].entries` 取的是**本次写入前**的条目数（先算 `n`，再落这条新行）；`planned = min(n, eligible)`，`eligible` 只统计 `at <= now - evictGraceDays × 86400000` 的行。

---

## 2. 操作详解

### 2.1 `memory_save`

**用途**：把一个已完成的任务记进记忆库。成功、失败都要调用，一个任务一条。这是**唯一会创建 episode** 的入口。

**参数**

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `action` | string | ✅ | 一句话说清「做了什么」，含关键对象/文件/命令。会变成召回卡片的第一句 |
| `outcome` | `success` \| `failure` \| `partial` | ✅ | 结果 |
| `title` | string | | 标题（≤60 字）；缺省取 `action` 前 40 字 |
| `steps` | string[] | | 操作流程，按发生顺序；没有操作就不传 |
| `note` | string | | 结果补充：失败原因、遗留问题、下一步 |
| `conclusion` | string | | **产出了什么**（≤200 字）：提交号、路径、跑通的命令、失败原因。写结果不写过程（过程在 `steps`）。**没传 / 空串 / 纯空白 → `NULL`** |
| `tags` | string[] | | 标签，如工具名/子系统名 |
| `detail` | string | | 需要原样保留的长内容（关键报错、命令输出、决策理由）；不传则用本回合对话原文 |

> `conclusion` 只落在 `episodes.conclusion`；`memories` 表**没有**这一列（schema v3 已删），memory 的 `summary` 是纯过程描述。

**返回**

| 字段 | 说明 |
|---|---|
| `ok` | `true` = 写成功；`false` = 没写成（见下表）。**`ok:false` 是合法返回值，不是只有抛错这一种失败** |
| `code` | `ok:false` 时出现：`NO_CONTEXT` / `EPISODE_WRITE_FAILED` |
| `message` | `ok:false` 时的人话说明 |
| `skipped` | 子代理时为 `true`，本次不写库 |
| `reason` | `skipped=true` 时为 `subagent` |
| `episodeId` | 新建的 episode id（`ep_` 前缀）；`ok:false` 或 `skipped` 时为 `null` |
| `memoryIds` | 本次**同时关联**的已落盘记忆 id 列表。本回合自己的记忆要等回合结束才写入，所以通常是 `[]` |
| `store.entries` / `store.bytes` / `store.capacity` | 当前条目数 / 占用字节 / 容量 L |

**失败返回的三种情形**

| `code` | 含义 |
|---|---|
| `NO_CONTEXT` | 会话里既没有已落盘的 memory、也没有进行中的回合 → 无可归属内容，拒绝建空壳 episode（同时记 `EPISODE_EMPTY`） |
| `EPISODE_WRITE_FAILED` | episode 写库失败（磁盘满、锁、权限）→ 记日志，并原样报给模型 |
| `skipped:true` + `reason:'subagent'` | 子代理调了（正常情况下列表里看不到这个工具） |

**行为**

1. 把本会话中尚未被任何 episode 覆盖的 `memories` 归拢为本段的「范围」；若一条都没有，就用**当前进行中的回合缓冲**（本回合还没落盘）；两者都没有 → `NO_CONTEXT`；
2. **先**把这些原文（加本回合缓冲原文）按时间戳追加进 `journal/YYYY-MM-DD.md`；
3. 写 1 条 `episodes`（`trigger='explicit_save'`，`conclusion` 取参数、空的存 `NULL`），并建立 `episode_memory` 关联；
4. 若传了 `detail`，它会追加到**本回合**那条 memory 的原文末尾（标记「补充说明（memory_save）」）；
5. 本回合结束时，那条 memory 会自动关联到本回合内创建的所有 episode；
6. 子代理绕过注册表调进来时，直接返回 `{ok:true, skipped:true, reason:"subagent"}`，不执行 1–5。

**真实调用（2026-11-04，请求里补了 v2 新增的 `conclusion`）**

```jsonc
// 请求
{"action":"实现并安装 dsh-memory 本地记忆库插件（SQLite 单文件 + 摘要/原文两级 + 向量检索 + α 淘汰）",
 "title":"实现 dsh-memory 插件",
 "steps":["阅读 engram 源码与 DSH 服务契约","实测 Host 运行时 node:sqlite 与 FTS5","编写 12 个模块与 38 条单元测试","跑通 node --test 全绿","安装插件并解决 @deepseek-ai 包解析失败","重新激活并验证四个工具可用"],
 "outcome":"success",
 "note":"工具已注册，数据目录 C:\\Users\\13456\\.dsh\\engram，容量 1 GiB",
 "conclusion":"插件 1.0.0 落地：4 个工具可用，数据目录 C:\\Users\\13456\\.dsh\\engram",
 "tags":["dsh-plugin","sqlite","memory"]}

// 返回
{"ok":true,"episodeId":"ep_0mw1trqg1dce3989a9c","memoryIds":[],
 "store":{"entries":1,"bytes":1075,"capacity":1073741824}}
```

---

### 2.2 `memory_recall`

**用途**：找记忆。**先搜「总结触发」条目（episodes），再用「原文+摘要」条目（memories）补足**；只回摘要，要原文再用 `memory_open`。

**参数**

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `query` | string | ✅ | 自然语言或关键词 |
| `limit` | integer | | 返回条数 1–20，默认 5 |
| `project` | string | | 项目名；缺省取当前工作目录的目录名 |
| `since` | string | | 只看该时间之后（ISO 8601 或 epoch 毫秒） |
| `until` | string | | 只看该时间之前 |
| `scope` | `project` \| `all` | | 默认 `project`（本项目 + 全局），`all` 搜全部 |

**返回**

| 字段 | 说明 |
|---|---|
| `items[]` | 卡片数组，episodes 在前、memories 在后 |
| `items[].id` | `ep_…` 或 `mem_…`，可直接喂给 `memory_open` |
| `items[].source` | `episode` / `memory` |
| `items[].time` | 结束时间（epoch ms） |
| `items[].title` / `action` / `flow[]` / `outcome` | 卡片四要素。episode 的 `conclusion` 参与检索打分，但**不**单独出卡片字段 |
| `items[].project` | 项目名，全局记忆为 `null` |
| `items[].hits` | 该条在**本进程激活时**的累计召回/打开次数；之后的自增只落库、不回写卡片（见 §7） |
| `items[].memoryIds` | 仅 `source=memory` 时出现 |
| `total` | **预算截断前**的候选数（= episode 命中数 + 补足的 memory 数）。预算截断时 `total > items.length` |
| `hint` | 提示语：无结果 / 被 token 预算截断（会写出「已返回 X/Y 条」）/ 可继续 open |

**行为**

- 打分 = `RRF(BM25, 余弦)` × 时间衰减；词法走 JS 侧 BM25（含中文二元组），向量是 384 维本地哈希向量（int8）。检索文本 = `title + action/summary + conclusion（仅 episode）+ flow + tags + project`，**不含原文**。
- 在 `limit` 名额内先填 episodes；被已返回 episode 覆盖的 memories 不重复出现。
- 单次总预算 `recallTokenBudget`（默认 5200 token），超出截断并在 `hint` 说明。
- **`hits` 只给真正返回给模型的卡片加**：`memory_recall` 先按预算裁卡片，只对保留下来的 id 自增；被预算截断掉的不加。`memory_open` 对每个返回的 memory 加。上限 2147483647。卡片里的 `hits` 取自内存索引的**激活时快照**，不随后续召回更新（淘汰排序读库里的真实计数，所以排序不受影响）。

**真实调用（2026-11-04）**

```jsonc
// 请求
{"query":"本地记忆库插件 SQLite","limit":5}

// 返回
{"items":[{"id":"ep_0mw1trqg1dce3989a9c","source":"episode","time":1793779113877,
  "title":"实现 dsh-memory 插件",
  "action":"实现并安装 dsh-memory 本地记忆库插件（SQLite 单文件 + 摘要/原文两级 + 向量检索 + α 淘汰）",
  "flow":["阅读 engram 源码与 DSH 服务契约","实测 Host 运行时 node:sqlite 与 FTS5","编写 12 个模块与 38 条单元测试","跑通 node --test 全绿","安装插件并解决 @deepseek-ai 包解析失败","重新激活并验证四个工具可用"],
  "outcome":"success","project":"deepseek-harness","hits":1}],
 "total":1,"hint":"摘要不足时用 memory_open 取原文。"}
```

---

### 2.3 `memory_open`

**用途**：按 id 取原文。传 episode id 会自动展开成它覆盖的所有 memory。

**参数**

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `ids` | string[] | ✅ | `memory_recall` 返回的 id；`ep_` 会展开 |
| `maxChars` | integer | | 每条上限，默认 8000（下限 200），超出截断并标注 |

**返回**

| 字段 | 说明 |
|---|---|
| `items[].id` | memory id |
| `items[].title` / `time` / `summary` | 摘要信息 |
| `items[].body` | 带时间戳的原文（每段 `## YYYY-MM-DD HH:mm:ss 用户/助手/工具`） |
| `items[].truncated` | 是否被 `maxChars` 截断 |
| `items[].detailState` | `full` / `trimmed`（原文已被空间策略回收）/ `never` |
| `missing[]` | 查不到的 id |

**行为**：返回的 memory 会 `hits += 1`；`detailState='trimmed'` 时只有摘要、没有原文，属正常淘汰结果。

---
### 2.4 `memory_stats`

**用途**：只读查看容量、淘汰状态、恢复诊断与最近错误，排查用。

**参数**：无（`{}`）。

**返回**

| 字段 | 说明 | 生命周期 |
|---|---|---|
| `entries` / `episodes` / `memories` | 总条目数及分表条目数 | 库内持久 |
| `bytes` / `capacity` | 已用字节（含 `content_bytes`）/ 配置的 L | 持久 / 配置 |
| `capacityAtRecompute` | 缓存 α 时使用的 L；与 `capacity` 不一致说明 α 还没按新 L 重算 | 持久（`meta`） |
| `recallTokenBudget` / `journalMaxBytes` / `embedDims` | 本代进程实际生效的配置（**不再返回 `gapMinutes`**，该配置项已废弃） | 配置 |
| `alpha` | **缓存的** α（`g_avg / L`），只在重算时刻或 L 变更时变化 | 持久（`meta`） |
| `gAvg` | 缓存的平均新增字节数 | 持久（`meta`） |
| `callsSinceAvg` | 距下次重算还差多少（已累计的调用数） | 持久（`meta`） |
| `nextRecomputeIn` | = `max(0, max(1, ceil(entries/2)) - callsSinceAvg)` | 计算值 |
| `nextEvictCount` | 本次写入计划处理的条数 = `floor(alpha × entries)` | 计算值 |
| `evictGraceDays` | 当前生效的淘汰保护期（天） | 配置 |
| `evictableEntries` | 可进入淘汰队列的条目数（`at <= now - evictGraceDays`） | 库 |
| `protectedEntries` | 保护期内的条目数 = `entries - evictableEntries` | 计算值 |
| `nextEvictCandidates` | 本次真正可能处理的条数 = `min(nextEvictCount, evictableEntries)` | 计算值 |
| `recentEvictions[]` | **本次插件激活内**最近 5 次淘汰审计，每条含 `ts / alpha / gAvg / cutoff / n / eligible / planned / deleted / entries` | **只算本次激活，重载清零**；历史在 `log\maintenance.jsonl` |
| `resume[]` | 激活时扫描活会话的**恢复诊断**，内存里最多 20 条，本字段取最后 3 条（每条形如 `{tag, reason, events?, attached?}`，`reason` 为 `ok` / `no-open-turn` / `no-turn-start` / `subagent` / `snapshot-threw` 等） | **只算本次激活，重载清零**；不落盘。同批诊断也写进 `log\plugin.log` 的 `resume scanned=…` 行 |
| `recentErrors[]` | 结构化日志的**错误环**最后 5 条；只有 `error()` / `warn()` 入环（`info()` 不进），每条形如 `{ts, code, event, step, impact, action, level}` | **只算本次激活，重载清零**；历史查 `log\events-YYYY-MM-DD.jsonl` |
| `errorCounts` | 同一入口维护的计数，键为 `code`（无 `code` 时用 `event`） | **只算本次激活，重载清零** |
| `dbPath` | 数据库绝对路径 | 配置 |

- 入环的调用点主要有 `BLOCK_READ_FAILED`、`EPISODE_REATTACH_FAILED`、`MEMORY_PENDING`（两处）、`MEMORY_WRITE_FAILED`、`EPISODE_EMPTY`、`JOURNAL_APPEND_FAILED`、`EPISODE_WRITE_FAILED`，以及 `SUBAGENT_RESTRICT_SKIPPED` / `SUBAGENT_NOTICE_SKIPPED`。正常动作（`evict_run`、`filtered_turn`、`plugin_ready`、`capacity_changed`、`reindexed`）走 `info()`，**不会**出现在 `recentErrors` 里。
- 这三个字段都是**进程内状态**：`memory_stats` 给的是「这次激活以来发生了什么」，不是历史总账。

**实测样本（2026-12-14 只读查询运行库）**

```jsonc
{"entries":1044,"episodes":268,"memories":776,
 "capacity":5242880,"capacityAtRecompute":5242880,
 "alpha":0.0019174985335788006,"gAvg":10053.214711729623,
 "callsSinceAvg":97,"embedDims":384,
 "dbPath":"C:\\Users\\13456\\.dsh\\engram\\engram.db"}
// resume / recentErrors / errorCounts 是进程内字段，不落盘，以当前进程返回为准
```

> 库里的数字随使用持续变化，上面的数值只是口径样本；实际以 `memory_stats` 返回为准。

---

### 2.5 `memory_note`

**用途**：读写**记忆区** `memory.md`——一份人手工维护的短 Markdown，每次请求都经 `tool:memory-block` 段进入系统提示。放「少量必须每步都记住」的事实（偏好、约定、环境坑），**不**放任务过程（那走 `memory_save`）。

**参数**

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `action` | `read` \| `write` \| `append` | ✅ | `read` 读；`write` 整份替换；`append` 追加到末尾（与已有内容之间空一行） |
| `text` | string | | `write` / `append` 的内容；`read` 不传。**`write` 传空串 = 清空并删除文件** |

**返回**

| 字段 | 说明 |
|---|---|
| `ok` | 成功为 `true`；业务失败返回 `false` + `code`（不抛错） |
| `action` / `content` / `chars` / `maxChars` / `truncated` / `originalChars` / `file` | `read` 的返回；超限时 `content` 是截断后的内容 |
| `chars` / `maxChars` / `cleared` / `file` | `write`（含 `append`）的返回；`cleared=true` 表示文件已被删除 |

**错误码**

| `code` | 触发条件 |
|---|---|
| `BAD_ACTION` | `action` 不是 read / write / append |
| `READ_ONLY_SESSION` | 子代理调 `write` / `append`（注册表守卫与工具内各拦一次） |
| `TEXT_REQUIRED` | `write` / `append` 没给 `text`（null） |
| `MEMORY_BLOCK_TOO_LONG` | 写入后字数超 `memoryBlockMaxChars`（按码点计）；**内容不写入**，返回里的 `action` 给「精简或分次 append」的建议 |
| `NO_BOT_DIR` | 解析不出数据目录（`dataDir` 为空）时记忆区不可用 |

**行为**

- 路径解析：`memoryBlockPath` 非空就按它 resolve，否则 `<dataDir>\memory.md`。
- 写入是**原子替换**：先写同目录临时文件再 `rename`，读者不会看到写了一半的文件。
- 字数按 **Unicode 码点**计（一个 emoji 算 1 个字），和「上限 10000 字」的直觉一致。
- 文件改动**不需要**重载：`tool:memory-block` 每步现读。
- 身份判定在文件解析之前：子代理即使数据目录配置错了，收到的也是 `READ_ONLY_SESSION` 而不是 `NO_BOT_DIR`。

---

## 3. 插件是怎么安装的

### 3.1 包的结构

实际安装目录（本机）：`C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`；
profile 的 `node_modules\@local\dsh-memory` 是指向它的 **junction**。

```
<实际安装目录>\
  package.json          name=@local/dsh-memory, type=module, dsh.bundle.patch + dsh.client
  cordis.patch.yml      - insert: [{ id: dsh-memory, name: '@local/dsh-memory' }]
  index.js              apply(ctx, config)
  client.js             浏览器配置卡片（Plugins 页）
  src\*.js              17 个模块（含 block.js / filter.js / log.js / note-tool.js / prompt.js / schema.js）
  locale\{en,zh}.json   Plugin Manager 里显示的名称与描述
  icon.svg              图标
```

`package.json` 关键字段：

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
    "@deepseek-ai/schemastery": "3.18.5",
    "@deepseek-ai/dsh-error": ">=0.2.2-rc.1"
  }
}
```

- `dsh.client` 段是**浏览器半边**的声明：`platform: web` + `inject` 三个客户端服务。没有它，`client.js` 不会进 Plugins 页。
- 运行版目录里**没有** `test\`、`scripts\`、`docs\`：测试与迁移脚本只在工作副本 `projects\dsh-memory` 里。`package.json` 的 `scripts.test`（`node --test test/`）在运行版不可用。
- 工作副本：`src` 17 个模块、`test` 16 个文件（211 条用例），逐文件跑；本机沙箱禁止测试运行器 spawn 子进程，**别用 `node --test test\`**。

### 3.2 第一次安装（失败）

```
plugin_manager { action: "install_bundle", target: "C:\\Users\\13456\\Desktop\\deepseek-harness\\dsh-memory" }
```

返回：

```jsonc
{"stage":"enable","target":"@local/dsh-memory","enabled":true,"changed":true,
 "application":"failed",
 "packageResult":{"exitCode":0,"output":"+ @local/dsh-memory 1.0.0 <- ..\\..\\..\\Desktop\\deepseek-harness\\dsh-memory\n…"},
 "bundle":"@local/dsh-memory","version":"1.0.0",
 "error":{"code":"operation-error",
   "diagnostic":"dsh: warning: 1 entry did not activate\ndsh-memory (@local/dsh-memory): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-tools' imported from C:\\Users\\13456\\Desktop\\deepseek-harness\\dsh-memory\\index.js"}}
```

原因：插件的解析路径里没有 `@deepseek-ai/dsh-tools`（以及后来的 `dsh-error` / `schemastery`）。
修复：改成**零 harness 依赖**——用 `ctx.tools.register({...})` 注册纯对象定义（`parameters` 直接写 JSON Schema），配置默认值改在 `src/config.js` 里处理。

> 这一段只记录当时发生了什么。现在已改回 peer 依赖 + 真实 `import`（`defineTool` / `Schema`），做法见 3.5。

### 3.3 重新激活

同一路径再 `install_bundle` 会返回 `already-installed`，因此用行级别开关重新加载：

```jsonc
// 1) 先找到 entry id
plugin_manager { action: "list_plugins", offset: 190, limit: 10 }
→ {"entryId":"include:dsh-memory","moduleName":"@local/dsh-memory","enabled":true,"fiberPhase":null,"patchId":"dsh-memory"}

// 2) 关
plugin_manager { action: "set_plugin", target: "include:dsh-memory", enabled: false }
→ {"stage":"enable","target":"include:dsh-memory","enabled":false,"changed":true,"application":"applied","warnings":[]}

// 3) 开（此时 apply() 执行成功）
plugin_manager { action: "set_plugin", target: "include:dsh-memory", enabled: true }
→ {"stage":"enable","target":"include:dsh-memory","enabled":true,"changed":true,"application":"applied","warnings":[]}
```

激活成功的旁证：进程里出现 `C:\Users\13456\.dsh\engram\engram.db`（含 `-wal`/`-shm`）、`memory.md`、`journal\`、`log\`，事件日志里有 `plugin_ready`。

### 3.4 后续升级 / 卸载

- **改代码后**：改 junction 目标目录（本机 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`），再 `set_plugin false` → `set_plugin true`；不要重复 `install_bundle`。
- **重装**：`remove_bundle { target: "@local/dsh-memory" }` → 再 `install_bundle { target: <绝对路径> }`。
- **配置来源**：
  1. `src/config.js` 的 `DEFAULTS` 是唯一默认值来源（`src/schema.js` 的 `Config` 引用它，不另写数字）；
  2. 插件 `cordis.patch.yml` 的 insert 行不写 `config`；
  3. 本机需要覆盖时，在 `C:\Users\13456\.dsh\profiles\desktop\cordis.patch.yml` 增加 `dsh-memory` 行（本机只写了 `capacityBytes: 5242880`），`config` 是整体替换、不深合并；
  4. Plugins 页的配置卡片（`client.js`）写的是同一份 Host 设置。
- **改配置后**：重启 Harness，或 `set_plugin false → true`。**配置卡片保存不改变已运行实例**：保存只更新 Host 的设置引用，插件在激活时读一次；要重载后才生效。
- **卸载**：`remove_bundle`；数据目录不会自动删除，需要手工删 `~/.dsh/engram`。

### 3.5 依赖与测试环境

运行时依赖是三条 **peer**：

```json
"peerDependencies": {
  "@deepseek-ai/dsh-tools": ">=0.2.2-rc.1",
  "@deepseek-ai/schemastery": "3.18.5",
  "@deepseek-ai/dsh-error": ">=0.2.2-rc.1"
}
```

- **peer 是下界，不是等号**：`>=0.2.2-rc.1` 覆盖当前运行时 `0.3.0-rc.1`；精确 pin（早期写法 `0.2.1-rc.5`）会在运行时每次升级时失效。DSH 升级后要确认新版本仍落在下界之上。
- 插件以 `link:` 装进外部目录时，DSH 的 linked-root 解析只把 **`peerDependencies` 里列出的名字** 映射到运行时安装的那一份；写成 `dependencies` 会落一份物理副本，反而不走映射。
- `devDependencies` 那批包只为本地单测（测试要真实 `import` `dsh-tools`，它的静态导入还需要 cordis、dsh-llm、dsh-scope 等）。**Host 不会安装它们**，运行时导入仍走 peer 映射。
- 重建测试依赖（在工作副本里跑）：

```powershell
$node = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\13456\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"
cd projects\dsh-memory
& $node $pnpm install --store-dir ..\..\scratch\pnpm-store
```

> `pnpm` 默认把 store 写到工作区外，会被沙箱拒绝；本机固定在 `scratch\pnpm-store`。`pnpm add` 时要显式带 `--store-dir`。

---

## 4. 数据与文件

```
C:\Users\13456\.dsh\engram\          ← dataDir（DSH_HOME + \engram）
  engram.db             18.4 MB  全部结构化数据（episodes / memories / episode_memory / meta）
  memory.md             1.4 KB   记忆区（人手工维护，经 tool:memory-block 段每步注入）
  journal\YYYY-MM-DD[-N].md     总结前导出的带时间戳原文（人类可读，超过 journalMaxBytes 分片）
  log\events-YYYY-MM-DD.jsonl   结构化事件日志（一行一 JSON，按本地日期分文件，保留 14 天）
  log\maintenance.jsonl         每次 α 淘汰的审计（n / entries / eligible / planned / deleted）
  log\plugin.log                每次激活的数值配置与 resume 诊断
```

> 以上为 2026-12-14 的实测快照；运行期间还会出现 `engram.db-wal` / `engram.db-shm`。

### 4.1 日志文件（三种，各管一段）

| 文件 | 谁写 | 内容 | 保留 |
|---|---|---|---|
| `log\events-YYYY-MM-DD.jsonl` | `src/log.js` | 三档 `level`（`error` / `warn` / `info`）同文件，每行带 `ts / pid / version / level / event / code / step / session_id(后 6 位) / turn / project / message / impact / action / error` | 激活时 `prune()` 删**超过 14 天**的；同目录另两个文件不动 |
| `log\maintenance.jsonl` | `src/evict.js` | 只追加、不轮转：每次写入的淘汰审计 | 永久 |
| `log\plugin.log` | `index.js` | 只追加、不轮转：每次激活写一行 4 个数值配置（`capacity` / `budget` / `journalMax` / `dims`）+ `resume scanned=N` + resume 诊断数组 | 永久 |

- 错误码表集中在 `src/log.js` 的 `ERROR_CODES`，每条固定带「是什么 / 影响什么 / 怎么办」三段；未登记的码照写，并标 `unknown_code: true`。
- 日志文件写不进去时降级到 Host 日志，**60 秒最多一条**，绝不因为记日志失败而让一次记忆写入失败。
- **不写记忆正文与用户原文**；`session_id` 只留后 6 位。

### 4.2 三张业务表 + 一张计数器表

| 表 | 一行代表 | 关键字段 |
|---|---|---|
| `episodes` | 一次「总结触发」（现在只剩 `memory_save`） | `trigger`、`action/flow/outcome`、`conclusion`、`memory_count`、`hits`、`bytes` |
| `memories` | **一段缓冲 + 它的摘要** | `session_id`+`turn`（唯一）、`summary`、`content`、`content_state`、`content_bytes`、`hits` |
| `episode_memory` | 多对多关联 | `episode_id`、`memory_id` |
| `meta` | 全局计数 | `g_avg`、`alpha`、`capacity_bytes`、`calls_since_avg`、`bytes_added_since_avg`、`embed_dims` |

### 4.3 完整 DDL（schema v3，`sqlite_master` 实测）

```sql
PRAGMA user_version = 3;      -- 迁移版本（本 build 写入的版本）
PRAGMA journal_mode = wal;    -- WAL，读写不互斥
PRAGMA synchronous  = NORMAL;
PRAGMA foreign_keys = ON;     -- 级联删除生效
PRAGMA busy_timeout = 5000;

CREATE TABLE episodes (
  id            TEXT PRIMARY KEY,          -- ep_<base36(ms)><hex>
  created_at    INTEGER NOT NULL,          -- 总结发生时刻 ms
  trigger       TEXT NOT NULL CHECK (trigger IN ('explicit_save','context_pressure','max_tokens')),
  trigger_note  TEXT,                      -- 人类可读说明
  session_id    TEXT,
  project       TEXT,                      -- 工作目录名，召回时用于过滤
  cwd           TEXT,
  ts_start      INTEGER NOT NULL,          -- 覆盖的对话起点
  ts_end        INTEGER NOT NULL,
  title         TEXT NOT NULL,
  action        TEXT NOT NULL,             -- 「做了什么」
  flow          TEXT,                      -- JSON string[]，操作流程
  outcome       TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
  outcome_note  TEXT,
  tags          TEXT,                      -- JSON string[]
  memory_count  INTEGER NOT NULL DEFAULT 0,-- 关联的 memories 条数（冗余缓存）
  hits          INTEGER NOT NULL DEFAULT 0,-- 被召回的次数；淘汰第一排序键
  last_hit_at   INTEGER,
  conclusion    TEXT,                      -- 模型经 memory_save 直传；空/不传 = NULL
  bytes         INTEGER NOT NULL,          -- 本行占用
  vec           BLOB,                      -- int8[384]，本地哈希向量
  vec_scale     REAL
);

CREATE TABLE memories (
  id            TEXT PRIMARY KEY,          -- mem_<base36(ms)><hex>
  session_id    TEXT NOT NULL,
  turn          INTEGER,                   -- 模型回合号
  project       TEXT,
  cwd           TEXT,
  ts_start      INTEGER NOT NULL,
  ts_end        INTEGER NOT NULL,
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL,             -- 纯过程描述（用户原话 + 流程 + 结果）
  flow          TEXT,                      -- JSON string[]
  outcome       TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
  outcome_note  TEXT,
  tags          TEXT,
  content       TEXT,                      -- 带时间戳原文；NULL = 已被回收
  content_state TEXT NOT NULL DEFAULT 'full' CHECK (content_state IN ('full','trimmed','never')),
  trimmed_at    INTEGER,
  hits          INTEGER NOT NULL DEFAULT 0,
  last_hit_at   INTEGER,
  bytes         INTEGER NOT NULL,          -- 摘要+向量部分
  content_bytes INTEGER NOT NULL DEFAULT 0,-- 原文部分（单独计费，回收时归零）
  vec           BLOB,
  vec_scale     REAL
  -- 注意：v3 已删除 memories.conclusion，memory 不带结论
);

CREATE TABLE episode_memory (
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  memory_id  TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  linked_at  INTEGER NOT NULL,
  PRIMARY KEY (episode_id, memory_id)
);

CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
```

- **`trigger` 的 CHECK 仍是三值**，不是单值：老库里的历史行（`context_pressure` / `max_tokens`）要保持可读，收窄 CHECK 就得改表；A3 之后代码**不再产生**这两种值——运行库实测 268 条 episode 全是 `explicit_save`。
- **`episodes.conclusion` 有，`memories.conclusion` 没有**：结论只属于 episode（`memory_save` 直传），memory 只描述过程。

**索引（8 个，与实测一致）**

```sql
CREATE UNIQUE INDEX idx_mem_turn    ON memories(session_id, turn) WHERE turn IS NOT NULL;  -- 回写去重
CREATE INDEX idx_mem_hits    ON memories(hits, ts_end);        -- 淘汰排序
CREATE INDEX idx_mem_project ON memories(project, ts_end DESC);-- 按项目召回
CREATE INDEX idx_mem_time    ON memories(ts_end DESC);
CREATE INDEX idx_ep_hits     ON episodes(hits, created_at);    -- 淘汰排序
CREATE INDEX idx_ep_created  ON episodes(created_at DESC);
CREATE INDEX idx_ep_project  ON episodes(project, created_at DESC);
CREATE INDEX idx_em_memory   ON episode_memory(memory_id);     -- 反查引用数（级联判定）
```

### 4.4 版本守卫（老库直接报错，不改文件）

`Store` 构造函数打开库后读 `PRAGMA user_version`，分四种情形：

| 读到的版本 | 行为 |
|---|---|
| `= 3`（本 build 的 `SCHEMA_VERSION`） | 正常打开 |
| `0`（刚新建的空文件） | 写入 `PRAGMA user_version = 3` |
| `< 3` | **抛错**：`this database is schema vN, but this build needs v3. Run node scripts/migrate-v3.mjs --db <path> first … The file was not modified.` |
| `> 3` | **抛错**：库比 build 新，要求升级插件；同样不改文件 |

- 绝不静默改写版本号：`CREATE TABLE IF NOT EXISTS` 不会动老库结构，此时强行盖版本号会把文件标错。
- 迁移脚本 `scripts/migrate-v2.mjs` / `migrate-v3.mjs` 只在工作副本里，不在运行版目录；脚本先备份、支持 `--dry-run`。

**设计要点**

- `memories.bytes` 与 `content_bytes` 分开：回收原文只清 `content` 并把 `content_bytes=0`，摘要和向量不动，所以「详细记忆被删、摘要还在」是一次 UPDATE 而不是删行。
- `content_state` 三态：`full`（有原文）/ `trimmed`（已回收）/ `never`（从未写入）。
- 淘汰排序为 `hits ASC, at ASC, id ASC`（`at`：episode 用 `created_at`，memory 用 `ts_end`）；两张表各建一个复合索引，删除时先查 `candidates()`（UNION ALL）再按类型执行。
- 淘汰只处理 `evictGraceDays`（默认 7 天）之外的条目：`at <= now - evictGraceDays × 86400000`。保护期内既不回收原文也不删行；`evictGraceDays=0` 恢复旧行为。
- `episode_memory` 双侧 `ON DELETE CASCADE`；删 episode 时还需判断受影响的 memory 是否已无任何引用，归零才回收原文。
- `idx_mem_turn` 是部分唯一索引（`WHERE turn IS NOT NULL`），既保证一个回合只落一条，又允许 `turn` 为空的手工记录。

### 4.5 真实数据快照（2026-12-14 只读查询）

```
entries = 1044   episodes = 268   memories = 776
episodes.trigger: explicit_save = 268（其余两种值 0 条）
memories 列：无 conclusion
meta: g_avg = 10053.214711729623
      alpha = 0.0019174985335788006
      capacity_bytes = 5242880
      calls_since_avg = 97
      bytes_added_since_avg = 902307
      embed_dims = 384
```

> 行、关联和 meta 会随使用持续变化；具体值以 `memory_stats` 和实时 SQL 查询为准。`capacity_bytes` 只有 5 MiB，是本机 profile 覆盖了 `capacityBytes: 5242880`，不是默认的 1 GiB。

---

## 5. 配置

配置分三层：

1. `src/config.js` 的 `DEFAULTS` 是**唯一默认值来源**（`src/schema.js` 的 `Config` 引用它，不重复写数字）；
2. 插件 `cordis.patch.yml` 的 insert 行不写 `config`；
3. 本机需要覆盖时，在 `C:\Users\13456\.dsh\profiles\desktop\cordis.patch.yml` 增加 `- id: dsh-memory` 行，或用 Plugins 页的配置卡片。

共 **14 项**：

| 键 | 默认 | 说明 | 生效时机 |
|---|---|---|---|
| `enabled` | `true` | 总开关 | 激活时 |
| `dataDir` | `""`（空串） | 数据目录。空串时按 `DSH_HOME` → `~/.dsh` → `engram` 解析：设了 `DSH_HOME` 就是 `$DSH_HOME\engram`，否则 `%USERPROFILE%\.dsh\engram` | 激活时 |
| `capacityBytes` | `1073741824` | **L**，1 GiB（下限 1024） | 热更新 |
| `evictGraceDays` | `7` | 淘汰保护期（天），上限 3650；`0` = 关闭保护（旧行为） | 热更新 |
| `embedDims` | `384` | 向量维度（下限 32）；变更后启动时自动全量重编码 | 热更新 |
| `recallLimit` | `5` | 默认返回条数（下限 1） | 热更新 |
| `recallTokenBudget` | `5200` | 单次召回 token 预算（下限 200） | 热更新 |
| `detailMaxChars` | `24000` | 单条原文上限（下限 1000） | 热更新 |
| `journalMaxBytes` | `1048576` | journal 分片阈值，1 MiB（下限 65536，不计入 L） | 热更新 |
| `includeSubagents` | `false` | 是否采集子代理**回合**；false 时自动采集跳过子代理（不影响 `memory_save` 对子代理的隐藏，那是硬规则） | 热更新 |
| `filterSystemInjection` | `true` | 六类机器注入回合整回合不入库（见 §6） | 热更新 |
| `memoryBlockMaxChars` | `10000` | 记忆区字数上限（按码点）；`0` = 不限；超限的 `write` 直接拒绝，读时按上限截断 | 热更新 |
| `memoryBlockPath` | `""` | 记忆区文件路径；空串 = `<dataDir>\memory.md` | 热更新（每次读现算） |
| `recencyBoost` | `0.15` | 时间衰减权重，范围 0–1 | 热更新 |

**已废弃的键**：`gapMinutes`（空闲计时器随 `idle_1h` 一起删除）、`pressureRatio`（只为 `context_pressure` 存在，随触发器一起作废）。**未知键静默忽略，旧配置里保留已废弃的键也不报错**。

profile 覆盖示例（`config` 整体替换、不深合并，必须重述全部要保留的键）：

```yaml
- id: dsh-memory
  config:
    capacityBytes: 5242880
    evictGraceDays: 7
    recallTokenBudget: 5200
    journalMaxBytes: 1048576
    memoryBlockMaxChars: 10000
```

> `capacityBytes` 变化时，插件激活阶段会用缓存的 `g_avg` 立即重算 `alpha`，并写入 `meta.capacity_bytes`；`memory_stats.capacityAtRecompute` 可用于确认。

### 5.1 配置表单由插件自己渲染

- Host 的**自动表单已关闭**：`index.js` 激活时 `settings.configure({ auto: false })`，Settings 里不会自动出现 dsh-memory 的表单。
- 改由插件自带的 **`client.js`** 在 Plugins 页渲染一张卡片（`dsh.client.platform = web`，注入 `dsh-client-locale` / `dsh-client-ui-settings` / `dsh-client-ui-plugin-manager`）。
- 卡片上的字段 = `Config` 里声明为 `volatile()` 的 11 个：`capacityBytes` / `evictGraceDays` / `embedDims` / `recallLimit` / `recallTokenBudget` / `detailMaxChars` / `journalMaxBytes` / `includeSubagents` / `filterSystemInjection` / `memoryBlockMaxChars` / `recencyBoost`。
- **不在卡片上**的 3 个：`enabled`、`dataDir`、`memoryBlockPath`（激活期字段或路径类，要改就走 profile 的 `cordis.patch.yml`）。
- 保存只改 Host 的设置引用，**不改变已运行实例**；重载（`set_plugin false → true` 或重启）后才生效。
- `Config`（schemastery）仍是字段定义与默认值的唯一来源；`test/modules.test.mjs` 有一条用例校验 `Config` 默认值与 `DEFAULTS` 不漂移。

---

## 6. 已验证的行为

| 行为 | 证据 |
|---|---|
| 首写规则 `g_avg = 第一条大小` | 首写后 `g_avg=1075`、`α=1075/1073741824`、`calls=0` |
| **α 只在重算门槛处或 L 变更时更新** | 每次写入都累加 `calls_since_avg` 与新增字节（`bytes_added_since_avg`）；只有 `calls >= max(1, ceil(N/2))` 或 `capacityBytes` 变了才重算 `g_avg` 与 `α`。所以第二次写入后 `α` 数值**未变**、`callsSinceAvg=1`，这是「没到门槛」而不是「没累加」。 |
| L 变更时立即重算 α | 重载后 `memory_stats.capacity` 与 `capacityAtRecompute` 一致，`alpha = gAvg / capacity` |
| N 取写入前条目数 | 两次写入的审计 `n=0`；入口 `nextEvictCount=0`；`recentEvictions[].entries` 与当时的 `n` 同口径 |
| 7 天保护期 | 候选只含 `at <= now - evictGraceDays×86400000` 的条目；保护期内的记忆既不回收原文也不删行；`evictGraceDays=0` 回到旧行为（单测覆盖） |
| 淘汰排序 | `hits ASC, at ASC, id ASC`：hits 少的先淘汰，同 hits 时更久远的先淘汰（单测覆盖） |
| 回合结束自动落 memories | 回合结束后出现带 `turn` 的 memory，并自动关联本回合内创建的 episode |
| **保底写入只落 memory、不建 episode** | `turn/start` 缓冲非空与 `session/disposed` 都只调 `finalize()`（写 memory）；代码里已无 `closeEpisode()`，运行库 268 条 episode 全是 `explicit_save` |
| 整段缓冲一次写入 | `turn/end` 到达时把整个缓冲写**一条** memory；`turn/start` 时缓冲非空则先强制落上一段（单测覆盖） |
| episodes.memory_count 随级联更新 | 淘汰删掉 memory 行后，`refreshMemoryCount()` 重算受影响的 episode（单测覆盖） |
| 模型会主动调用 `memory_save` | 产生了 `explicit_save` episode（标题「取 session.v4.txt 后半段…」） |
| **`conclusion` 有值 / 为 NULL 两条路径** | 传 `conclusion` → `episodes.conclusion` 存值并参与检索（`search.textOf`）；不传 / 空串 / 纯空白 → `NULL`（`normalizeConclusion()` + 单测覆盖） |
| **`memory_save` 失败返回 `ok:false`** | 会话里无已落盘 memory 且无进行中回合时返回 `{ok:false, code:'NO_CONTEXT'}`，并记 `EPISODE_EMPTY`；写库失败返回 `EPISODE_WRITE_FAILED`（单测覆盖） |
| **记忆区内容进入系统提示、改文件即生效** | `tool:memory-block` 段的 `text` 是回调，每次 `assemble()` 现读 `memory.md`；`test/note-tool.test.mjs` 用真 `SystemPrompt.assemble()` 断言「写文件 → 组装 → 提示里含该内容」 |
| 记忆区超限截断 | 按码点截断并附「原有 N 字，上限 M 字」；`write` 超限直接 `MEMORY_BLOCK_TOO_LONG` 不落盘（单测覆盖） |
| journal 先于摘要 | `journal/YYYY-MM-DD.md` 中每个 episode 的内容都在其落库前写入 |
| episodes 优先召回 | `memory_recall` 先返回 `ep_…`，hits 自增 |
| **`hits` 只给返回的卡片加** | `memory_recall` 只对预算保留的 id 调 `bumpHits`；`total` 是截断前候选数（单测覆盖） |
| 原文带时间戳 | memory 原文每段形如 `## 2026-11-04 15:58:13 用户/助手/工具` |
| 索引不缓存原文 | `Search.rebuild()` 用 `indexMemories()` 投影，`memories` Map 中 `content` 为 `undefined` |
| 子代理不写库 | `agent/created` 里对子代理 `tools.restrict({deny:['memory_save']})`；工具内 `skipsSubagent()` 兜底返回 `ok:true, skipped:true` |
| 子代理只能读记忆区 | 注册表 `tools.guard()` + 工具内 `refuseSubagentWrite()` 两层都返回 `READ_ONLY_SESSION`（单测覆盖） |
| 六类机器注入整回合不入库 | 实测命中 167/167、误伤 0/602；`filterSystemInjection` 默认开（单测覆盖） |
| 写失败可补写 | `turn/end` 写入失败重试一次，仍失败进 `state.pending`，后续事件或 `dispose` 自动重试 |

---

## 7. 限制与排错

**已知限制**

- **不调 `memory_save` 就没有 episode**：episode 唯一来源是显式保存，自动链路只产 memory。想要可检索的「任务摘要」，必须让模型（或人）调一次 `memory_save`。
- **一次写入是「一段缓冲」而不是「一个回合」**：`turn/start` 保底与 `session/disposed` 保底会把未结束的回合也落成 memory，所以段落边界与回合边界不总是重合。
- 只检索摘要字段，不做原文全文检索（FTS5 的 trigram 对 2 字中文失效，未接入）。
- 哈希向量无语义泛化力，陌义改写靠 BM25 兜底。
- 每条 `hits` 达到 2147483647 后不再增长（不回绕），此时它在淘汰序列里永远排最后。
- **保护期内可能超过 L**：全部条目都在 `evictGraceDays`（默认 7 天）内时 `planned=0`，本次不淘汰，库可暂时超过 `capacityBytes`；出保后按 `floor(α×N)` 逐次消化，不会一次性清空。把 `capacityBytes` 调得很小（本机 5 MiB）时这个窗口很明显，可把 `evictGraceDays` 设为 0 或调小。
- `embedDims` 变更后会在下次启动时全量重编码；库大时首次切换维度会延长激活时间，日志会打 `reindexed`（带 `rows` / `dims` / `durationMs`）。
- `memory_recall` 卡片里的 `hits` 是**插件激活时**的快照，不会随后续召回/打开增长；真实计数在库里的 `hits` 列（淘汰排序用它），`memory_stats` 不展示单条 `hits`。
- **`recentEvictions` / `resume` / `recentErrors` / `errorCounts` 只算本次激活，重载清零**；历史分别看 `log\maintenance.jsonl`、`log\plugin.log`、`log\events-*.jsonl`。
- **记忆区超限按码点截断，且子代理只读**：超过 `memoryBlockMaxChars` 先截断（附说明），`memory_note` 的 `write` 直接拒绝；子代理只能 `read`，写入一律 `READ_ONLY_SESSION`。记忆区是人手工维护的短笔记，长内容用 `memory_save` 的 `detail`。
- **重载会切开当前回合**：插件不持久化「本回合未写完的缓冲」，重载后靠 `Capture.resume()` 从 `snapshotEvents()` 重放到最后一个 `turn/end`，并回填本回合已创建的 `explicit_save` episode。`resume` 的诊断（`no-open-turn` / `no-turn-start` / `subagent` …）能说明有没有接上。
- **pending 队列只在内存**：写入失败时记忆会进入 `state.pending` 并在后续事件/关闭时重试；插件卸载时仍未写成的 pending 会丢失，日志会打 `MEMORY_PENDING` 的 `remaining` 数量。
- **老库打不开是设计行为**：schema 版本不一致直接抛错（§4.4），不会静默改写版本号。

**排错**

| 现象 | 原因 / 处理 |
|---|---|
| 工具不出现 | `plugin_manager list_plugins` 看 `include:dsh-memory` 的 `fiberPhase`；`null` 表示没激活，`set_plugin` 关开一次 |
| `ERR_MODULE_NOT_FOUND` | 先看 `package.json` 的 `peerDependencies` 是否列了该包、版本下界是否覆盖当前运行时；不要改成 `dependencies`（会走物理副本，且缺 peer） |
| 启动报「this database is schema vN, but this build needs v3」 | 库比 build 老：停插件，用工作副本的 `scripts/migrate-v3.mjs`（先 `--dry-run`）迁移；报「newer than this build」则是库比插件新，升级插件而不是改库 |
| 召回为空 | 换关键词、放宽 `since/until`、或 `scope:"all"`；库为空时先 `memory_save` |
| 原文显示 `trimmed` | 空间策略已回收原文，摘要仍在 |
| 数字对不上 | 把 `recentEvictions[]` 的 `n / eligible / planned / entries` 四项**一起**看：`n` 是按写入前条目数算的计划值、`planned` 是实际处理的、`entries` 是写入前总数、`eligible` 是扣掉保护期后的可淘汰数——`planned < n` 就是保护期的原因；再对照 `log\maintenance.jsonl` 同一条审计 |
| 最近写入的记忆没被淘汰 | 正常：`evictGraceDays`（默认 7 天）内的条目不进入候选；看 `memory_stats.evictableEntries` 是否为 0 |
| 改配置后行为没变 | 配置在激活时读取；`set_plugin false → true` 或重启，再用 `memory_stats` 核对配置字段。配置卡片保存不等于生效 |
| 记忆区改了没进提示 | ① 是否注册了 `tool:memory-block` 段（插件为最新版）；② `memoryBlockPath` / `dataDir` 指向的文件是不是你改的那个；③ 看 `log\events-*.jsonl` 有没有 `BLOCK_READ_FAILED`（读失败按空串处理） |
| `memory_note` 返回 `MEMORY_BLOCK_TOO_LONG` | 内容超过 `memoryBlockMaxChars`（默认 10000 字），精简或分次 `append`；`0` 表示不限 |
| `memory_note` 返回 `READ_ONLY_SESSION` | 当前会话是子代理，只能读；要记的内容写进给主代理的答复 |
| `memory_save` 返回 `NO_CONTEXT` | 会话里既没有已落盘 memory 也没有进行中的回合；确认这轮确实跑过（有事件）再调 |
| 想查最近出了什么错 | 先看 `memory_stats` 的 `recentErrors` / `errorCounts`（本次激活），再翻 `log\events-YYYY-MM-DD.jsonl` 按 `code` 分组 |
| 向量召回变差 | 检查 `memory_stats.embedDims` 与 `meta.embed_dims`；维度变更后启动日志应有 `reindexed` |

---

## 8. 版本沿革

| 版本 | 主要变化 |
|---|---|
| 1.0.0 | 4 个工具；`turn/end` 每回合一条 memory；5 种 episode 触发器（`idle_1h` / `context_pressure` / `max_tokens` / `session_end` / `explicit_save`）；schema v1，13 项配置（含 `gapMinutes` / `pressureRatio`） |
| 2.0.0（本文） | 5 个工具（+`memory_note`）；采集改为三条入口、整段缓冲一条 memory；episode 唯一来源 `explicit_save`；schema v3（`episodes.conclusion`、`memories` 无 `conclusion`、版本守卫）；14 项配置；三段系统提示（记忆区真正注入）；`memory_stats` 加 `resume` / `recentErrors` / `errorCounts`；结构化日志 `events-*.jsonl`；子代理两层拦截；`memory_save` 的 `ok:false` 返回契约；插件自带配置卡片 |

