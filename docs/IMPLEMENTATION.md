# dsh-memory 实现与行为契约

> 本文件写「代码实际怎么做」。改代码必须同步改这里。
> 用法（四个工具、安装、配置、排错）看 [README](../README.md)；状态与下一步看 [GUIDE](../GUIDE.md)。
> 最后核对：2026-12-13（改代码后要顺手改这里的行号）。核对方法：逐个文件读源码取行号。
> 已落地：C 组（§VII，schema v2）与 K 组（§VIII，日志系统）。

阅读方式：文中每个事实后面都给 `文件:行`，可直接跳过去看。
凡带 **设计对照** 的段落，是这条设计相对最初那份 `OPERATIONS.md` 的差异说明（原文怎么说 → 现约定），按用户裁定分为四类：**文档过时**（原文写旧了，按代码补全）、**设计补全**（原文没说清，补齐约定，代码不动）、**设计更正**（原文写错了）、**设计变更 / 设计追认**（行为确实改了或被追认为正式设计）。

---

## I. 数据模型

### I1 四张表

| 表 | 一行代表 | 关键约束 |
|---|---|---|
| `episodes` | 一次「总结触发」 | `trigger` 的 CHECK 仍是**三值**（`explicit_save` / `context_pressure` / `max_tokens`，`src/db.js`），但代码只写 `explicit_save`——另外两个值只为历史行保留，不收窄 CHECK、不另开迁移（A3）；`outcome` 三值 CHECK |
| `memories` | 一段原文 + 它的摘要 | `(session_id, turn)` 部分唯一索引；`content_state` 三态 CHECK（`full` / `trimmed` / `never`） |
| `episode_memory` | 多对多关联 | 复合主键 `(episode_id, memory_id)`，双侧 `ON DELETE CASCADE` |
| `meta` | 全局计数器 | `k TEXT PRIMARY KEY, v TEXT NOT NULL`，值按 JSON 存 |

原文：`src/db.js:10-33`（episodes）、`:38-61`（memories）、`:67-72`（episode_memory）、`:75`（meta）。

### I2 索引 8 个

| 索引 | 定义 | 为什么建 |
|---|---|---|
| `idx_ep_created` | `episodes(created_at DESC)` | 按时间列 episode |
| `idx_ep_hits` | `episodes(hits, created_at)` | 淘汰排序第一键 |
| `idx_ep_project` | `episodes(project, created_at DESC)` | 按项目 + 时间召回 |
| `idx_mem_turn` | **唯一** `memories(session_id, turn) WHERE turn IS NOT NULL` | 一个回合只落一条；`turn` 为空的手工记录可重复 |
| `idx_mem_hits` | `memories(hits, ts_end)` | 淘汰排序第一键 |
| `idx_mem_project` | `memories(project, ts_end DESC)` | 按项目 + 时间召回 |
| `idx_mem_time` | `memories(ts_end DESC)` | 按时间列 memory |
| `idx_em_memory` | `episode_memory(memory_id)` | 反查「这条 memory 还挂在几个 episode 上」（级联回收判定） |

原文：`src/db.js:34-36`、`:62-65`、`:73`。共 8 个具名索引。

### I3 PRAGMA 与 meta 键

**连接建立时设 4 条 PRAGMA**（`src/db.js:152-157`），`user_version` 单独一条（`:159-160`）：

```sql
PRAGMA journal_mode = WAL;      -- 读写不互斥；同时出现 engram.db-wal / engram.db-shm
PRAGMA synchronous  = NORMAL;   -- WAL 下的折中
PRAGMA foreign_keys = ON;       -- 级联删除生效
PRAGMA busy_timeout = 5000;     -- 锁等待 5 秒
PRAGMA user_version = 1;        -- 迁移版本，版本 < 1 时才写
```

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §4「完整 DDL」）：原文只列了 3 条（`user_version` / `journal_mode` / `foreign_keys`）→ **文档过时**，按代码补全为 4 条连接级 PRAGMA + `user_version` 单列。补的两条是 `synchronous = NORMAL` 与 `busy_timeout = 5000`；`foreign_keys` 原文写 `= 1`、代码写 `= ON`，是同一件事（SQLite 里等价），不算差异。

关闭时先 `PRAGMA wal_checkpoint(TRUNCATE)`（`src/db.js:165`），失败忽略。

**meta 键 6 个**：

| 键 | 写入点 | 读取点 |
|---|---|---|
| `g_avg` | `src/evict.js:57`、`:71` | `:33`、`:55`、`:104`；`src/tools.js:255` |
| `alpha` | `src/evict.js:38`、`:58`、`:72` | `:62`、`:78`；`src/tools.js:236` |
| `capacity_bytes` | `src/evict.js:37`、`:59`、`:73` | `:35`；`src/tools.js:249` |
| `calls_since_avg` | `src/evict.js:60`、`:74`、`:97` | `:66`；`src/tools.js:237` |
| `bytes_added_since_avg` | `src/evict.js:61`、`:75`、`:98` | `:67` |
| `embed_dims` | `src/search.js:37`、`:74` | `:32` |

值用 `JSON.stringify` 存、`JSON.parse` 读，解析失败回退原文（`src/db.js:190-204`）。

### I4 字节计费

| 字段 | 算法 | 出处 |
|---|---|---|
| `episodes.bytes` | `byteLength(summary) + byteLength(title) + embedDims + 256` | `src/capture.js:355-356` |
| `memories.bytes` | 同上（摘要 + 标题 + 向量 + 256 开销） | `src/capture.js:186-190` |
| `memories.content_bytes` | `byteLength(capped.text)`，回收时归零 | `src/capture.js:177`、`src/db.js:396` |
| 写入时参与 `g_avg` 的量 | `row.addedBytes ?? row.bytes`；memory 的 `addedBytes = bytes + contentBytes` | `src/evict.js:47`、`src/capture.js:297` |
| `memory_stats.bytes` | `SUM(episodes.bytes) + SUM(memories.bytes) + SUM(memories.content_bytes)`（三份分别求和） | `src/db.js:211-214` |
| `entries` | `episodes 行数 + memories 行数` | `src/db.js:215` |

**回收只清原文**：`content=NULL, content_state='trimmed', trimmed_at=?, content_bytes=0`，且只在 `content_state='full'` 时生效（`src/db.js:389-400`）。摘要与向量不动，所以「详细记忆被回收、摘要还在」是一次 UPDATE 而不是删行。

---

## II. 采集（`src/capture.js`）

### II1 事件缓冲

- 每个 session 一个 `state`，`state.events` 最多 `MAX_BUFFER_EVENTS = 4000` 条，超出丢最旧的（`:7`、`:119-121`）。重放时同样截断（`:92`）。
- 同一条 memory 的写保护键是 `sessionId:turn`（`:253`），写过就不再写（`:254-258`）。

### II2 什么事件会「结段」写 memory

结段 = 把缓冲里的回合落成一条 memory。**三条入口**，其中两条是**中断/重载保底**，都是正式设计，不是 bug：

| 触发 | 条件 | 定位 | 出处 |
|---|---|---|---|
| `turn/end` | 正常路径 | 主入口 | `:124-126` → `finalize(session, state, false)` |
| `turn/start` | **缓冲区非空**时强制结段 | **中断/重载保底** | `:116` → `finalize(session, state, true)` |
| `session/disposed` | `dispose()` 先 flush pending 再强制 `finalize` | **中断/重载保底** | `:149`（强制） |

保底要解决的情形：上一回合没收到 `turn/end`（中断、崩溃、进程被杀、插件重载），缓冲里还压着半截对话。若只认 `turn/end`，这段就永远落不了盘。`turn/start` 与 `dispose` 这两条入口保证「已经看到的对话不丢」，代价是上一段可能被提前按当时的 reason 判定 outcome。

`finalize` 里用 `turnOf()` 回退找 turn 号（`:249`、`:346-353`），找不到就整段丢弃（`:250-251`）；同 `sessionId:turn` 已经写过的不重复写（`:253-258`）。

> **设计对照**（原文见项目最初的 `OPERATIONS.md` §1「自动写入」表）：原文只写了「每个回合结束（`turn/end`）1 条 memories」一条入口 → **设计追认**：`turn/start`（缓冲非空）与 `dispose` 同样是正式结段入口，定位为「中断/重载保底」，代码保留不动。

### II3 episode 的唯一来源：`explicit_save`（C1 + A3）

| trigger | 时机 | `trigger_note` | 出处 |
|---|---|---|---|
| `explicit_save` | 模型调用 `memory_save`（**唯一来源**） | 传入的 `note` | `src/tools.js` → `src/capture.js` 的 `saveExplicit()` |

**没有任何自动触发器。** 最初设计的五条（`idle_1h`、`context_pressure`、`max_tokens`、`session_end`、`explicit_save`）现在都收掉了前四条，只留下 `explicit_save`：

- `idle_1h`：原由 `scheduleIdle` / `runIdleCheck` / `checkIdleGap` / `reconcileIdle` 四条路径产生，连同 `Capture.timers` 集合、`disposeAll()` 里的 `clearTimeout`、`state.timer` / `state.lastEventAt` 一并删除，不留死代码（C1/C5）。
- `session_end`：原由 `dispose()` 里 `closeEpisode(..., 'session_end')` 产生，该调用已删（C1）。
- `max_tokens` / `context_pressure`（A3）：原在 `observe()` 的 `turn/end` 分支里，`finalize()` 之后调 `closeEpisode()`。`finalize()` 先把缓冲清空、`closeEpisode()` 只找「还没有 episode 覆盖的 memories」，**本轮刚落的 memory 永远不在候选里**，实际产不出 episode。两条路径连同 `pressureOf` 探针（原注入自 `index.js` 的 Host `tokenMeter`）与只服务于它的 `pressureRatio` 配置一并删除。`turn/end` 现在只调 `finalize()`，落 memory，不碰 episode。

**保底落盘仍保留**（需求 C7 / A3 验收 4）：`turn/start` 缓冲非空与 `session/disposed` 两条入口照旧落 `memories`——`dispose()` 仍调用 `finalize(session, state, true)`，销毁前没等到 `turn/end` 的回合照样落一条 `memories`——但都不建 episode。

**`closeEpisode()` 已删除**（A3）：它的最后一个调用方就是那两个自动触发器。剩下的 `saveExplicit()` 自己写 journal、自己 `mergeEpisode()`，不需要它。

**没有可总结的记忆就不建 episode**：`saveExplicit()` 在 `rows.length === 0 && state.events.length === 0` 时返回 `null` 并报 `NO_CONTEXT`，所以不会有悬空或空壳 episode（C3）。

### II4 摘要与原文

**摘要**（`summarizeTurn`，`src/summarize.js:159-183`）：

- `title` = 用户消息第一行截 40 字；无用户消息则「执行 <首个工具>」或「未命名任务」（`:172-173`）。
- `action` = 用户消息截 100 字 + 「（运行 N 条命令，修改 M 个文件）」（`:167-174`）。
- `flow` = 工具调用压成一步一句，去连续重复，最多 6 步（`:54-75`、`:162`）。
- `outcome` 由 `turn/end` 的 reason 决定：`completed` → success（若有未恢复的工具错误则 partial）；`max-tokens` / `error` → failure；`aborted` → partial（`:77-106`）。
- `summary` 总长截到 300 字（`:176`）；`tags` = 出现过的工具名，最多 6 个（`:178-182`）。
- episode 摘要由 `mergeEpisode` 合并：flow 去重后最多 8 步、outcome 取最差、note 取最后一个失败（`:196-211`）。

**原文**（`renderTranscript`，`src/summarize.js:109-136`）：每段 `## YYYY-MM-DD HH:mm:ss <标签>`，五类标签：

| 标签 | 来源 |
|---|---|
| `用户` | `user/message` 的文本块 |
| `助手` | `assistant/message` 的文本块 |
| `工具 <name>` | `tool/call`，参数截 200 字放引用块 |
| `结果` | `tool/result` 成功 |
| `结果（失败）` | `tool/result` 且 `isError` |

**工具结果的 400/800 预算**（`src/summarize.js:126-128`）：正文 ≤800 字符时保留前 400 + 其余全文；>800 字符时只保留头 400 + 尾 400，中间写成 `…（省略 N 字符）…`。所以 `memory_open` 能读回的「原文」对长工具输出**本身就只有两段**——这是设计，不是 bug。

**原文整体上限**：`capText(text, detailMaxChars)`（默认 24000 字符），超出按 **头 60% / 尾 40%** 保留并插入 `…（省略 N 字符）…`（`src/summarize.js:139-147`，调用点 `src/capture.js:263`）。被截断时 `title` 追加「（已截断）」（`src/capture.js:287`）。

**`detail` 的落点**：`memory_save` 传入的 `detail` 先进 `state.pendingDetail`（`src/capture.js:269-272`），回合结束时拼成 `## 补充说明（memory_save）` 追加到原文末尾（`:175`），然后**一起**受 `detailMaxChars` 截断。`detail` 不进检索索引。

### II5 子代理

判定只有一条：`session?.header?.origin === 'subagent' && !config.includeSubagents`（`:49-51`）。

作用在四处：`observe` 直接返回不采集（`:91`）、`resume` 记 `subagent` 后返回 false（`:67`）、`saveExplicit` 返回 `{episode:null, memoryIds:[], skipped:'subagent'}`（`:283-285`）；`dispose` 清状态不落库（`:118-121`）。

`memory_save` 在工具层更早一步就短路（`src/tools.js:77-87`），返回 `{ok:true, skipped:true, reason:'subagent', episodeId:null, memoryIds:[]}`，**不写任何行**。

> 整理前的 GUIDE 曾写「子代理 memory_save 会写空 summary」——那是旧版本行为；当前代码整条跳过（`src/tools.js:77-87`），不存在空 summary 落库路径。

### II6 重载与重启不切段

**`resume(session)`**（`:58-107`）在 `apply()` 激活时对每个在活会话跑一次（`index.js:67-72`）：

1. 取 `session.snapshotEvents()`，找**最后一个** `turn/end`（`:77-83`）；
2. 之后还有事件且能找到 `turn/start`，才把这段尾部当作「进行中的回合」重放进缓冲（`:84-93`）；
3. 用 `episodesSince(sessionId, startTime)` 把本回合已创建的 `explicit_save` 重新挂到 `state.episodes`（`:95-100`），回合结束时不会一分为二；
4. 缓冲已有事件时不覆盖（`:90`）。

`resumeLog` 保存诊断：`{tag, reason, extra}`，最多 20 条（`:59-65`）。reason 取值：`subagent` / `snapshot-threw` / `no-snapshot` / `empty-snapshot` / `no-open-turn` / `no-turn-start` / `buffer-not-empty` / `ok`。`memory_stats.resume` 只回最后 3 条（`src/tools.js:264`），`log\plugin.log` 存的是**当次全量**（`index.js:92`）。

**空闲相关的一律没了**（C5）：`reconcileIdle()` / `checkIdleGap()` / `scheduleIdle()` / `runIdleCheck()` 与 `state.lastEventAt` 全部删除，`index.js` 激活时也只跑 `resume()`（`index.js:62-74`）。空档不再需要「补结段」——因为不再有按空闲切段的逻辑，半截回合由 II2 的保底入口落盘。

### II7 写失败重试

- 单条 memory 写入内部**重试 2 次**（`:319` 的 `for (attempt < 2)`），失败打 `memory write failed (attempt N/2)`（`:329`）。
- 两次都失败就压进 `state.pending`，之后每个事件、`finalize`、`dispose` 都会尝试 flush（`:113`、`:244`、`:148`）。
- pending 只在内存里；插件卸载时 `disposeAll()` 只 `flushPending`（`:234-239`），仍有失败的才打 `pending memory writes: N`（`:343`）。**进程被杀则整段丢失**。

---

## III. 检索（`src/search.js`、`src/rank.js`、`src/vector.js`）

### III1 索引不含原文

- 建索引用 `indexMemories()` 投影，SQL 里没有 `content` 列（`src/db.js:318-328`）。
- `add()` 写入时把 `content` / `contentBytes` 置 `undefined`，并把新行的 `hits` 归一成 0（`src/search.js:96-98`）。
- 索引文本 = `title` + `action|summary` + `flow` + `tags` + `project`（`src/search.js:78-82`）。

### III2 分词

`tokenize()`（`src/vector.js:24-49`）：

- 拉丁：`/[a-z0-9_./\\-]+/` 取词，长度 <2 丢弃，再按 `._/\-` 与驼峰拆成子词（`:11-21`、`:29-35`）。
- 中文：连续片段先切 **2-gram**、再切 **3-gram**（`:37-46`）。单字片段直接保留。
- 全小写。没有词典、没有第三方分词。

### III3 BM25

`Bm25Index`（`src/rank.js:8-71`），参数 `K1 = 1.2`、`B = 0.75`（`:5-6`）：

```
idf(t)    = ln(1 + (N - df + 0.5) / (df + 0.5))
score(d)  = Σ idf(t) · (f·(K1+1)) / (f + K1·(1 - B + B·|d|/avgdl))
```

排序同分时按 id 字典序（`:68`）。文档集是**内存 Map**，`add`/`remove` 增量维护 `df` 与 `totalLen`（`:22-46`）。

### III4 向量

`embed()`（`src/vector.js:76-91`）：签名特征哈希，落到 `dims` 个桶，符号由哈希高位的奇偶决定，权重按词频与文档频率：

```
weight(t) = (1 + ln tf) · ln(1 + N / (1 + df))
```

然后 L2 归一，量化成 int8 + 每向量一个 `scale`（`:94-107`）。余弦相似度按 int8 反解计算（`:117-131`）。`dims` 默认 384（`src/config.js:13`）。

> 注意：这不是标准 idf，也不是语义向量；没有任何模型、不联网。

### III5 融合与排序

`query()`（`src/search.js:131-164`）：

1. `filter()` 先按 project / since / until 圈定允许集合（`:118-128`）。**project 过滤会保留 `project IS NULL` 的全局行**：条件写作 `if (project && row.project && row.project !== project) continue`（`:122`）。
2. 词法：BM25 取分 >0 的列表；向量：余弦 >0 的列表。
3. **兜底阈值**：`if (lexical.length === 0 && bestCosine < 0.12) return []`（`:151`）——词法一条都没命中且最佳余弦低于 0.12 时直接返回空，避免噪声。
4. `rrf([lexical, vectorList])`，`k = 60`（`src/rank.js:74`）。
5. 时间衰减：`score · (1 + recencyBoost · e^(-ageDays/30))`（`src/search.js:158-160`）——指数衰减，时间常数 30 天，权重 `recencyBoost` 默认 0.15。

### III6 召回流程与 hits 语义

`recall()`（`src/search.js:167-182`）：

1. episodes 先按分数取 `slice(0, limit)`；
2. 把被这些 episode 覆盖的 memory id 收进 `covered`；
3. 剩余名额 `need = limit - episodes.length`，再用 memories 补位、跳过 `covered`。

**`limit` 是两类合计**，不是各 `limit` 条。

**hits 语义**（`src/tools.js:162-172`）：

- `memory_recall` **只给真正返回给模型的卡片** `bumpHits`：先 `withinBudget` 截断，再只对 `keptIds` 里的 id 加（`:170-172`）。
  **设计补全**：原文（`OPERATIONS.md` §2.2）写「返回的每条都会 `hits += 1`」，没有说明被 token 预算截断、实际上没返回的那些算不算。现约定为「**只计返回给模型的**」，与代码一致，代码不动。
- `memory_open` 对自己返回的每个 memory id 全部 bump（`:224`）。
- 自增只写库（`src/db.js:338-344`，同时写 `last_hit_at`），不回写内存索引；卡片里的 `hits` 是索引载入时（激活后新写入的行取写入时）的快照（`src/search.js:96-98`）。淘汰排序读库里的真实计数，所以排序不受影响。

**`total` 语义**（`src/tools.js:166-176`）：`total = cards.length`，即 `limit` 截断后、token 预算截断**前**的候选数。预算截断时 `total > items.length`，`hint` 会写「仅返回 N/M 条」。
**设计更正**：原文（`OPERATIONS.md` §2.2 与 §7）写「`total` 是本次返回的卡片数（被 `limit` 截断后）」，把候选数当成了返回数。现约定为「limit 截断后、预算截断前的候选数；预算截断时可能大于 `items.length`」。

### III7 token 预算

`estimateTokens()`（`src/rank.js:85-94`）：CJK 字符 1 个记 1 token，其余每 4 个字符记 1 token（向上取整）。这是按字符的粗估，不是 BPE 计数。

`withinBudget()`（`:97-106`）：顺序累加，**第一条无条件保留**，之后放不下就 `break`。所以单条卡片可能超过 `recallTokenBudget`（默认 5200）。

`memory_recall` 每张卡片参与预算的文本 = `title + action + flow.join('')`（`src/tools.js:166-168`）。

---

## IV. 淘汰（`src/evict.js`）

### IV1 首写与 α 缓存

- **首写**：`meta.g_avg` 为 `null` 时只做插入 + 写 5 个 meta（`g_avg = 本条大小`、`alpha = clamp01(g_avg / capacityBytes)`、`capacity_bytes`、`calls_since_avg = 0`、`bytes_added_since_avg = 0`），返回 `{n:0, deleted:[], first:true}`。**不淘汰任何东西**（`:55-63`）。
- **重算门槛**：`calls_since_avg >= max(1, ceil(N / 2))` 时才重算，`g_avg = bytes_added_since_avg / calls_since_avg`（`:69-76`）。所以 α 只在门槛处变。
- **容量变化**：`syncCapacity()` 在构造（即激活）时跑，`capacity_bytes` 与当前配置不一致就只用缓存的 `g_avg` 重算 `alpha`，不动 `g_avg`（`:32-43`，构造调用 `:24`）。

### IV2 条数与保护期

```
n       = floor(alpha · N + 1e-9)        // N = entries（episodes + memories 行数）
cutoff  = now - evictGraceDays · 86400000
planned = min(n, eligible)               // eligible = 可入队的行数
```

出处：`n` 见 `:79`；保护期见 `:83-86`；`planned` 见 `:87`。`evictGraceDays = 0` 时 cutoff 就是「现在」，等于关掉保护。

保护期内的行**既不回收原文也不删行**，所以全部条目都在保护期内时 `planned = 0`，库可以暂时超过 `capacityBytes`。

### IV3 两阶段淘汰

- **命中 episode**：删 episode 行（`episode_memory` 靠 CASCADE 连带删），对因此变成「零引用」的 memory **先只回收原文**（`:121-128`）。
- **命中 memory**：先 `trimMemory()`；返回 0（说明原文已被回收或从未写过）才 `deleteMemory()`（`:130-137`）。
- 删 memory 时重算受影响 episode 的 `memory_count` 缓存（`src/db.js:402-411`）。

所以一条记忆的生命周期是：`full` → `trimmed`（摘要还在、原文没了）→ 行删除。

### IV4 审计

每次非首写都产生一条审计记录（`:101-111`），字段：

`ts`、`alpha`、`gAvg`、`cutoff`、`n`、`eligible`、`planned`、`deleted`（被处理行 id 数组）、`entries`。

- 内存里留最近 20 条（`:112-113`），`memory_stats.recentEvictions` 只给最近 5 条（`:148-150`）。
- 同时追加一行 JSON 到 `log/maintenance.jsonl`（`:140-146`），**永久累积、不轮转**。

> **`entries` 是本次写入前的总数**（`src/evict.js:65` 在删除前取 `N`，`:110` 原样写进审计）。所以拿审计连算总量会差这一次删除的条数——字段本身没错，是口径，读审计时按「写入前」理解。

### IV5 一致性前提

「episode 出保时它覆盖的 memory 必然也已出保」——episode 由 memory 触发产生，`created_at` 只会比成员的 `ts_end` 更晚。`turn/start` 强制结段（II2）会让 `created_at` 更晚，方向仍然安全。代码据此在删 episode 时不对流离 memory 额外判断保护期（`:121-127`）。

---

## V. 文件与日志（`src/journal.js`、`index.js`）

### V1 journal

- 位置：`<dataDir>/journal/`（`index.js:28`）。
- 文件名：当天 `YYYY-MM-DD.md`；超阈值依次 `YYYY-MM-DD-2.md`、`-3.md`…（`src/journal.js:21-23`）。日期取**块起点**的本地日期（`:7-11`、`:26`）。
- 分片规则：**写入前**看目标文件当前大小，`>= journalMaxBytes`（默认 1 MiB）就换下一个分片，最多到 `-999`（`:29`）。所以**单次追加可让当前分片略超阈值**——这是阈值不是硬上限。
- 块格式：`## <起> – <止> · session <id> · <project|global> · trigger=<trigger>` + 正文 + `\n\n---\n\n`（`:34-36`）。
- 写入时机：`saveExplicit` **先写 journal 再建 episode**（journal 早于 `createEpisode()`）。
- 正文内容：本段已落盘的 memory 原文；原文已回收时用 `## <title>\n（原文已回收）` 占位；`explicit_save` 额外把当前缓冲的转录接在后面（`src/capture.js:328-343`）。
- journal **不是读取接口**：`src/journal.js` 只有 `append`，没有任何回读代码路径。

### V2 四个落盘文件

| 文件 | 何时写 | 内容 | 轮转 |
|---|---|---|---|
| `<dataDir>/journal/YYYY-MM-DD[-N].md` | 每次建 episode 前 | 带时间戳的原文归档 | 有（按单文件大小换分片） |
| `<dataDir>/log/maintenance.jsonl` | 每次非首写淘汰 | 一行一条 JSON 审计（字段见 IV4） | **无** |
| `<dataDir>/log/plugin.log` | 每次插件激活 | 一行：ISO 时间 + `config={…}` + `resume scanned=N` + `resumeLog` 全量 | **无** |
| `<dataDir>/log/events-YYYY-MM-DD.jsonl` | 每次日志事件（K 组） | 一行一个结构化 JSON，字段见 §VIII | 有（按天轮转 + 14 天保留） |

出处：journal 见 `src/journal.js:36`；`maintenance.jsonl` 见 `index.js` 的 `auditPath`；`plugin.log` 见 `index.js` 的 `appendFileSync(...'plugin.log'...)`；`events-*.jsonl` 见 `src/log.js`。

`plugin.log` 里记录的配置只有 4 个数值：`capacity`、`budget`、`journalMax`、`dims`，不写数据路径、不写记忆正文。

### V3 console 语句（0 处）

**没有了。** K 组把原来 8 处 `console.*` 全部换成结构化日志（`src/log.js`）与 Host 的 `ctx.logger`；
`grep "console\." src/ index.js client.js` 现在为 0 命中。原来那 8 处分别落到：

| 原 console | 现在 |
|---|---|
| resume failed / resume scan failed / capture failed / dispose failed | `logger.error('RECOVERY_FAILED', { step: … })` |
| `ready · db=…` 启动横幅 | 文件一侧 `logger.info('plugin_ready', …)`；控制台一侧 `hostLog.info(...)`（`ctx.logger` 无文件导出器，见 §VIII.3） |
| capture 侧写失败 / pending | `MEMORY_WRITE_FAILED` / `MEMORY_PENDING` / `JOURNAL_APPEND_FAILED` / `EPISODE_WRITE_FAILED` |
| `capacity changed A -> B` | `logger.info('capacity_changed', { from, to, alpha_before, alpha_after })` |
| `reindexed N rows` | `logger.info('reindexed', { rows, dims, durationMs })` |

---

## VI. 契约与覆盖

### VI1 测试文件与用例（16 个文件 / 211 条）

| 文件 | 条数 | 覆盖什么 |
|---|---|---|
| `test/capture.test.mjs` | 20 | 回合落盘、失败标记、save 关联、子代理两态、写失败重试、idle/session_end 已移除（C1/C5）、journal 顺序、dispose 保底落盘但不建 episode（C7）、resume 三态 |
| `test/db.test.mjs` | 10 | 计数与字节、唯一约束、trim、级联、候选过滤与排序、`evictableCount`、hits 上限、meta 往返 |
| `test/evict.test.mjs` | 15 | 首写、α 缓存、`floor(α·N)`、两阶段、episode 级联、容量重算、保护期 5 条、审计字段、grace 0 |
| `test/modules.test.mjs` | 5 | 模块可加载、config 夹紧、Config 与 DEFAULTS 防漂移、volatile 分组、默认数据目录 |
| `test/rank.test.mjs` | 6 | BM25 中文两字、多词排序、allowed 集合、RRF、token 估算、预算至少 1 条 |
| `test/search.test.mjs` | 15 | episodes 优先、memory 补位、limit 名额、project 含全局、索引不含原文、维度变更重编码、无关查询返回空；D1 四条去重边界；H4 结论可检索且不重复索引 |
| `test/summarize.test.mjs` | 11 | 摘要结构、错误 → note、max-tokens/aborted、转录时间戳、capText、mergeEpisode |
| `test/tools.test.mjs` | 12 | stats 保护期字段、非法 grace 回落、缺必填参数被拒、memory_save 的 `conclusion` 参数、三段系统提示（含 D1 的 `tool:memory-block` 每步现读）、子代理 `memory_note` 守卫（拒 write/append、放行 read） |
| `test/vector.test.mjs` | 6 | 中文二元组、标识符拆分、hash 稳定、近义更近、量化保方向、空文本不出 NaN |
| `test/db-schema.test.mjs` | 14 | 空库建表后 `trigger` CHECK 为三值（C2）、`user_version=2`、三值可写两值被拒、四表八索引、PRAGMA、显式保存仍可关联、旧库版本不被回写；H4 两表都有可空 `conclusion`、写入可读回、不写时为 NULL |
| `test/log.test.mjs` | 16 | K1 字段齐全、K2/K9 码表遍历、未知码不丢、K3 短标签、K7 跨日与 14 天清理、K6 降级与 60 秒限频、K8 环形缓冲与计数 |
| `test/empty-episode.test.mjs` | 10 | J2 无内容返回 `NO_CONTEXT` 且不建行、J3 守卫触发 `EPISODE_EMPTY`、进行中回合仍可建、J4 原文被回收仍可建、J1 子代理早退与 `includeSubagents` 边界 |
| `test/filter.test.mjs` | 16 | A1 六类前缀各自命中真实样本、A3 正文提及/其它 source/非文本块不误伤、回合级「一条真话即保留」、A2 开关、过滤后不落库但有 `filtered_turn` |
| `test/block.test.mjs` | 17 | L1 码点计数（emoji 算 1、不劈开代理对）、L1 原子写（无 tmp 残留、失败保留旧内容）、L2 空串删文件、L2 截断带上限说明、路径解析 |
| `test/note-tool.test.mjs` | 25 | L2 read/write/append、空串清空、上限拒绝与边界、L5 子代理只读（读正常、写/追加被拒且文件不变）、参数错误三码、`defineTool` 形状、P3 每步现读；**P1/P3 真服务两条**：真 `SystemPrompt.assemble()` 里含 `<dataDir>/memory.md` 的内容、外部改写后下一步拿到新内容、`clampBlock` 在组装时生效 |
| `test/migrate-v3.test.mjs` | 6 | v2 库迁 v3：**episode_memory 行数前后一致**、逐行比对链接、结论全清、幂等、dry-run 不写、无表跳过、未来版本拒绝、v3 库跑 migrate-v2 退 0 |
| **合计** | **211** | 无 `describe`、无 `skip`、无 `only`（2026-12-14 逐文件实测） |

跑法：**逐文件跑**（`node test\<file>.test.mjs`），不要用 `node --test test/`——本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM）。`package.json:40` 的 `scripts.test` 是 `node --test test/`，在本机沙箱下不可用。

### VI2 测试没覆盖到的行为

- `includeSubagents = true` 时子代理的**自动采集**路径（`observe`）没有用例，只有 `saveExplicit` 两态有（`test/capture.test.mjs:140-168`）。
- `explicit_save` 之外的 trigger 已不存在（A3）；`test/capture.test.mjs` 有两条回归用例钉住「`turn/end` 以 `max-tokens` 结束 / 上下文压力满格都只落 memory、不建 episode」。
- `resumeLog` 的各 reason 分支只有 `ok` / `buffer-not-empty` / `no-open-turn` 间接覆盖。
- `client.js`（配置页）没有任何测试。

### VI3 改代码时要守的

1. **配置双源**：加字段要同时改 `src/config.js` 的 `DEFAULTS` 和 `src/schema.js` 的 `Config`，`test/modules.test.mjs:38-44` 会拦住漂移。
2. **volatile 与配置页同步**：能被在线调的字段在 `Config` 上加 `.volatile()`，同时在 `client.js:20-32` 的 `FIELDS` 里加一项，否则界面上调不到。
3. **表单不是 Host 生成的**：`index.js:52-60` 已 `settings.configure({ auto: false })`，表单完全由 `client.js` 注册（`ctx.configForms.whileServed` → `ctx.slots.inject('plugins.item')`，`client.js:339-343`）。

   **设计对照**（原文见项目最初的 `OPERATIONS.md` §5 注）：原文写「`Config`（schemastery）可以交给 **Settings/Plugin Manager 渲染配置表单**并做类型校验」→ **设计变更**：现由插件自带配置卡片（`client.js`）+ 关闭 Host 自动合成。`Config` 保留为字段定义、默认值与 volatile 标记的来源；渲染责任在插件自己。
4. **`src/schema.js:7-9` 的注释已过时**：注释说「Host 把 volatile 字段暴露给 Plugins 页」，实际表单由 `client.js` 提供。改这个文件时顺手改注释。
5. **peer 只在 linked 目录生效**：`@deepseek-ai/*` 靠 `package.json:35-38` 的 `peerDependencies` 映射到运行时那份；改成 `dependencies` 会落物理副本且缺 peer。
6. **运行版是仓库外覆盖**：改完工作副本要显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 再重载，那里没有 git 历史。
7. **`src/tools.js:25-29` 每次激活都注册 `tool:memory` 系统段**（文本在 `src/prompt.js:3-9`，order 900）。改提示词只需改 `src/prompt.js`。
8. **`src/journal.js:14` 的 `maxBytes` 默认 512 MiB 是死值**：`index.js:28` 总是传 `config.journalMaxBytes`。

---

## VII. 需求编号对照（C 组）

需求编号来自 [`2026-12-13-记忆质量更新需求.md`](../2026-12-13-记忆质量更新需求.md)；当时的做法正文所在的 `2026-12-13-更新方案.md` 已于 2026-12-14 删除（可在 git 历史里找回），以本文记录的行为为准。

| 需求 | 落在哪 | 怎么验 |
|---|---|---|
| C1 去掉 `idle_1h` / `session_end` | `src/capture.js`：`observe()` 不再调 `scheduleIdle`；`dispose()` 不建 episode（原 `closeEpisode(..., 'session_end')` 已删） | `test/capture.test.mjs`「a long gap no longer closes an idle_1h segment」「disposing a session … creates no episode」 |
| C2 `memory_save` 成唯一显式来源 + 空库 CHECK 收窄 | `src/db.js:13-14`（三值）、`:7-14` 的 `SCHEMA_VERSION = 2` | `test/db-schema.test.mjs` 前三条 |
| C3 不出现悬空 | `saveExplicit()` 在既无已落盘 rows、又无在飞缓冲时返回 `null`（`NO_CONTEXT`），不建空壳 episode（A3 删掉 `closeEpisode()` 后判定只剩这一处） | `test/capture.test.mjs`「a session with no pending memories creates no episode」、`test/empty-episode.test.mjs`「no episode source can write a row for a session with nothing to summarise」 |
| C4 历史不动 | 迁移脚本不删行，只映射 trigger 值（见 §VII.1） | 迁移脚本前后条数一致 |
| C5 删死代码 | 删 `scheduleIdle` / `runIdleCheck` / `checkIdleGap` / `reconcileIdle` / `clearTimer`、`Capture.timers`、`state.timer`、`state.lastEventAt`、`disposeAll()` 里的 `clearTimeout`、`index.js` 里三处 idle try/catch | `test/capture.test.mjs`「the idle scheduling machinery is gone from Capture」 |
| C6 `gapMinutes` 全量删 | `src/config.js`（DEFAULTS + 夹紧）、`src/schema.js`（Config 字段）、`client.js`（FIELDS + en/zh 文案）、`index.js`（启动日志 `gap=`）、`src/tools.js`（`memory_stats.gapMinutes`） | `grep gapMinutes src\ index.js client.js` 为 0；`test/modules.test.mjs` 的 Config 防漂移断言仍过 |
| C7 销毁保底仍落盘 | `dispose()` 保留 `finalize(session, state, true)` | `test/capture.test.mjs`「disposing a session still flushes an unfinished turn but creates no episode」 |

### VII.1 迁移脚本 `scripts/migrate-v2.mjs`

一次性脚本，**人工确认后才执行**，不挂在插件激活里。按方案 §11.1 的 12 步重建 `episodes`（SQLite 改不了已有 CHECK）：

| 步骤 | 做什么 |
|---|---|
| 前置 | `integrity_check` 必须 ok，否则拒绝；`user_version` 比脚本新也拒绝 |
| 幂等 | `sqlite_master` 里 `episodes` 已是三值 CHECK 且无旧值 → 报 `already-migrated` 直接退出 |
| 备份 | 复制到 `<db 所在目录>\backup\engram-<YYYYMMDDHHmmss>.db`（含 `-wal`/`-shm`），路径打到 stdout；`--no-backup` 可跳过 |
| 事务 | `PRAGMA foreign_keys=OFF` → `BEGIN` → 建 `episodes_new` → 拷数据 → `DROP` 旧表 → `RENAME` → 重建 3 个索引 → `user_version=2` → `COMMIT` |
| 旧值映射 | `idle_1h` / `session_end` → `explicit_save`，`trigger_note = '（旧自动结段：'||trigger||'）'||COALESCE(trigger_note,'')` |
| 后置校验 | 两表条数一致、10 个抽样 id 一致、`foreign_key_check` 0 violations、`integrity_check` ok、`user_version=2`、旧 trigger 归零；任一不过就报 `verification-failed` 并打印回滚命令 |
| 收尾 | `finally` 里恢复 `PRAGMA foreign_keys = ON` |

`--dry-run` 只跑前置校验与幂等判断，报告条数、旧 trigger 分布、备份路径，**不写任何东西**。

新表结构与 `src/db.js` 的建表语句一致（含 `conclusion TEXT`，为 H 组预留）；`fresh.db` 从零建出来不走迁移，直接就是目标结构。

---

## VIII. 日志系统（K 组，`src/log.js`）

### VIII.1 结构：一个不依赖 `ctx` 的模块

`src/log.js` 只导出工厂 `createLogger({ dir, now, retainDays, fallback })`，**不 import `ctx`、不持有模块级单例**。

| 谁用 | 怎么拿到 logger |
|---|---|
| `index.js` | `createLogger({ dir: join(dataDir,'log'), fallback: hostLog })`，然后**构造时注入**给 `Search` / `Writer` / `Capture` / `registerTools` |
| `test/log.test.mjs` | 直接 `createLogger({ dir: <临时目录>, now: () => 假时间 })` |

**为什么不 import 一个全局单例**：`capture.js` / `evict.js` / `search.js` 都是普通 class，没有 `ctx`；模块级可变状态没有 owner，测试之间会互相污染，也会让「同一个进程里两个插件实例」共享同一份缓冲。所以一律**构造参数注入**，模块内部不保留跨实例状态。

`fallback` 是唯一一处用到 Host 的地方，而且**是传进来的**，不是模块自己去取 `ctx.logger`。

### VIII.2 级别与「级别不单独分文件」的取舍

需求 K4 写「级别**决定落到哪个文件**」，K7 又要求「按天分文件」。两条放在一起会得到 `events-error-2026-12-13.jsonl` 之类的一堆文件，排查「某一时刻发生了什么」要跨文件按时间拼。

**本组的选择**：一个文件 `events-YYYY-MM-DD.jsonl`，**用 `level` 字段区分**。理由：

1. 按天轮转已经把「查某天」变成一次打开；
2. 错误与它前后的 `info`（`capacity_changed`、`evict_run`）**在时间上是同一件事的两面**，拆开就会失去因果顺序；
3. 真要只看错误，`Select-String '"level":"error"'` 或 `memory_stats.errorCounts` 就够。

这是需求内部冲突，按「统一文件 + level 字段」落地，**不算偏离**。

| 级别 | 判定 | 落到 `level` |
|---|---|---|
| `error` | 用户能感知的功能坏了（写 memory 两次都失败、建 episode 失败、恢复失败） | `"error"` |
| `warn` | 可自愈（journal 写失败、pending 还没补完、日志自身写失败） | `"warn"` |
| `info` | 正常关键动作（激活、容量变更、淘汰执行、重编码） | `"info"` |

### VIII.3 双通道与降级

| 通道 | 谁写 | 作用 |
|---|---|---|
| 文件 `events-*.jsonl` | `src/log.js` 的 `appendFileSync` | 排查主体，字段最全 |
| `ctx.logger`（`hostLog`） | `index.js` 把 `ctx.logger('dsh-memory')` 作为 `fallback` 传入 | **只做降级**：文件写不进去时发一条，60 秒限频；外加一条 `ready` 横幅镜像到控制台 |

`ctx.logger` 的官方实现只有 console 导出器，没有文件导出器，所以「控制台那一路」天然存在，「落盘那一路」由插件自己补——这也是为什么降级消息走 `ctx.logger` 而不是再 `console.error`。

写失败路径：`appendFileSync` 抛错 → `degrade()` → 距上次降级不足 `FALLBACK_THROTTLE_MS`（60 秒）就静默丢弃 → 否则 `fallback.error(text)` 并计数。**任何情况下 `write()` 都不向外抛**，调用方（记忆写入）不受影响。

### VIII.4 记录字段（K1）

| 字段 | 说明 |
|---|---|
| `ts` | UTC ISO 时间 |
| `pid` / `version` | 进程号与插件版本（`LOG_VERSION`，与 package.json 对齐） |
| `level` | `error` / `warn` / `info` |
| `event` | 稳定事件名（错误码自带，也可显式覆盖） |
| `code` | 错误码 / 状态码，见 VIII.5 |
| `step` | 出在哪一步，如 `persist.attempt1`、`createEpisode.write` |
| `session_id` | **会话后 6 位**短标签（`sessionTag()`），不写全 id |
| `turn` / `project` | 有则带，没有为 `null` |
| `message` / `impact` / `action` | 人话：是什么 / 影响什么 / 怎么办；错误码表里固定，可被调用方覆盖 |
| `error` | 错误文本（`renderError()`；带 `code` 的错误会写成 `CODE: message`） |
| 其余 | `info` 或 `extra.data` 里的数值字段平铺到顶层（如 `from` / `to` / `alpha_before`） |

**不写**记忆正文与用户原文（K3）：模块里没有任何 `content` 字段的入口。

### VIII.5 错误码表（K2 + K9）

集中在 `src/log.js` 的 `ERROR_CODES`，**只增不减**；新增码必须同时补 `message` / `impact` / `action` / `level` / `event`，`test/log.test.mjs` 会遍历断言。写日志时遇到未登记的码不会丢，而是带 `unknown_code: true` 落盘，并在 `action` 里提示补表。

| code | level | 场景 |
|---|---|---|
| `RECOVERY_FAILED` | error | resume / 事件派发 / dispose 抛错 |
| `EPISODE_REATTACH_FAILED` | error | 重载后挂回 episode 失败 |
| `MEMORY_WRITE_FAILED` | error | 写 memory 单次尝试失败（`data.attempt`） |
| `MEMORY_PENDING` | warn | 两次都失败、进 pending 队列，或 flush 后仍有剩余 |
| `JOURNAL_APPEND_FAILED` | warn | journal 追加失败 |
| `EPISODE_WRITE_FAILED` | error | 建 episode 失败 |
| `BLOCK_READ_FAILED` | warn | 读记忆区失败（L 组上线后启用） |
| `EPISODE_EMPTY` | warn | 没有可归属成员、也没进行中的回合，拒绝建 episode（J2/J3） |
| `SUBAGENT_RESTRICT_SKIPPED` | warn | 子代理的 `tools.restrict` 没挂上，降级到只有工具内早退（J1） |
| `LOG_WRITE_FAILED` | warn | 日志自身写失败（限频） |

状态码 `STATE_CODES`：`capacity_changed` / `reindexed` / `evict_run` / `filtered_turn`。

### VIII.6 关键状态落盘（K5）

| 事件 | 时机 | 字段 | 出处 |
|---|---|---|---|
| `capacity_changed` | `Writer.syncCapacity()` 重算 α | `from`、`to`、`alpha_before`、`alpha_after`、`g_avg` | `src/evict.js` |
| `reindexed` | `Search.reindex()` | `rows`、`dims`、`durationMs` | `src/search.js` |
| `evict_run` | `Writer.write()` 每次 | `n`、`eligible`、`planned`、`deleted`（条数）、`entries`、`alpha`、`kind` | `src/evict.js` |
| `filtered_turn` | A 组过滤命中 | `rule`、`session_id`、`turn` | **本组只留接口**：`logInfo('filtered_turn', …)` 可正常写出，capture 里未接 |

### VIII.7 轮转与保留（K7）

- 文件名 `events-${dayStamp(now)}.jsonl`，`dayStamp()` 用**本地日期**；每次写入前比较日期串，变了就切文件。
- `prune()` 扫描 `dir` 下以 `events-` 开头、`.jsonl` 结尾的文件，`mtimeMs < now - retainDays*86400000` 就删；**同目录的 `maintenance.jsonl` / `plugin.log` 不在前缀内，永不被清理**。
- 激活时调一次 `prune()`，删掉的文件名数量写进 `plugin_ready.pruned`。

### VIII.8 排查入口（K8）

`memory_stats` 增两字段：

- `recentErrors`：本次激活最近 5 条（环形缓冲上限 20），每条只带 `ts/code/event/step/impact/action/level`，**不含 error 原文**以免撑大返回；
- `errorCounts`：本次激活按 `code` / `event` 聚合的计数。

历史全量在 `events-*.jsonl`，README §8.4 给了三条命令。

### VIII.9 K 组需求对照

| 需求 | 落点 | 验证 |
|---|---|---|
| K1 单条自带完整判据 | `ERROR_CODES` + `baseRecord()` + 每类记录的固定字段 | `log.test.mjs`「an error record is one JSON line with all K1 fields」 |
| K2 稳定错误码覆盖所有 catch | 8 个码；`capture.js` 5 处 catch + `index.js` 4 处 + `log.js` 自身降级 | 遍历断言 + 各 catch 已替换 |
| K3 定位字段、不写正文 | `sessionTag()` 只取后 6 位；`pid`/`version`/`turn`/`project` | 「session_id is a six-character tag」 |
| K4 分级 | `error`/`warn`/`info` 三档，见 VIII.2 | 记录里的 `level` |
| K5 关键状态带数值 | 四类事件，见 VIII.6 | `tmp\k-verify*` 实跑（副本已清理） |
| K6 写日志失败不打断 | `write()` 永不抛；降级限频 60 秒 | 「a failing log write degrades…」「logger without a fallback…」 |
| K7 轮转与保留 | 按天切文件 + 14 天 `prune()` | 「crossing a date boundary」「startup pruning」 |
| K8 排查入口 | `memory_stats.recentErrors` / `errorCounts` | 「recentErrors keeps the newest five」 |
| K9 人话文案集中一处 | `ERROR_CODES[code].message/impact/action` | 「every ERROR_CODES entry carries…」 |
| K10 不补记历史 | 第一次写入才创建文件，无回填逻辑 | 无回填代码路径 |

---

## IX. 子代理与空 episode（J 组）

### IX.1 J1 两层限制，以及这一层的实际状态

子代理不许建 episode。两层：

| 层 | 位置 | 机制 |
|---|---|---|
| ① 宿主层藏工具 | `index.js` 的 `restrictSubagentTools()`，由 `ctx.on('agent/created', …)` 调用 | `agent.ctx.tools.restrict({ deny: ['memory_save'] })` |
| ② 工具内早退 | `src/tools.js:77-87` | `capture.skipsSubagent(session)` → `{ok:true, skipped:true, reason:'subagent'}` |

**层①已实现，是否挂上取决于宿主**：

- 触发点：`ctx.on('agent/created', ({ agent }) => …)`，载荷 `{ agent, source, signal? }`（`packages/core/agent/src/runtime-types.ts:291`）。
- 作用域来源：`agent.ctx`（`packages/core/agent/src/runtime-types.ts:203` 的 `readonly ctx: Context`）。
- **必须用 `agent.ctx`**：`restrict()` 内部 `scopeOf(this.ctx)` 取不到作用域就抛 `tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent`（源码 `packages/core/tools/src/index.ts:273-277`；安装包 `node_modules/@deepseek-ai/dsh-tools/lib/index.js:453-468` 同一逻辑）。**那是异常不是警告**，挂在插件全局 `ctx` 上会让 `apply()` 直接失败。
- disposer：`restrict()` 返回 exact disposer（`:295` / `:467`），用 `agent.ctx.effect?.(() => release)` 挂到 **agent 自己的作用域**，随 agent 释放，不会泄漏到下一个会话。
- 降级：`agent.ctx.tools.restrict` 不存在、或调用抛错 → 记 `SUBAGENT_RESTRICT_SKIPPED`（warn）并返回 `false`，**只剩层②**。插件不会因为这一层挂不上而起不来。
- 成功时记 `subagent_tools_restricted`（info），带 `deny` 列表与 `disposed_with_effect`。

**不看的开关**：`includeSubagents` 只决定「子代理的回合要不要被采集」（`src/capture.js:53-55`），**不决定子代理能否建 episode**。所以这里无条件 restrict——`includeSubagents=true` 时子代理是「被采集的只读观察者」，写入仍被两层拦住。

**这个开关在方案里的写法**：方案 §4 写「子代理 `includeSubagents=true` 时不加限制」。按上面这条边界，本实现**没有**照此实现，理由：该开关的既有语义是「采集」，不是「写权限」；让它兼任写开关会得到「开了采集就能写空 episode」的反直觉结果。这是与方案的一处**有意识偏离**，判据是源码 `skipsSubagent()` 的现有用法与需求 J1 的措辞（`origin='subagent' 且 includeSubagents=false` 才要求跳过）。

### IX.2 J2/J3 空 episode 的唯一守卫

**守卫位置**：`saveExplicit()`（`src/capture.js`），**不在** `createEpisode()`。原因见 IX.3。

```js
if (rows.length === 0 && state.events.length === 0) {
  this.logger?.warn('EPISODE_EMPTY', { step: 'saveExplicit', … })
  return { episode: null, memoryIds: [], reason: 'NO_CONTEXT' }
}
```

判定是**两个条件都为空**：

| 情况 | `rows` | `state.events` | 结果 |
|---|---|---|---|
| 全新会话，什么都没发生 | 0 | 0 | **拒绝**，`NO_CONTEXT` |
| 回合进行中（还没 `turn/end`） | 0 | >0 | **建 episode**，回合结束回挂 memory |
| 已有落盘回合 | >0 | 任意 | **建 episode** |

「进行中的回合算内容」是既有契约：README §2.1 明写「本回合自己的记忆要等回合结束才写入，所以 `memoryIds` 通常是 `[]`」。

`createEpisode()` 保持接受任意 `rows`（包括空数组且带 `override`），因为它的唯一调用方 `saveExplicit()` 用的是上面的双条件，已经把「什么都没抓到」拦在前面了。把判断塞进 `createEpisode()` 会破坏「回合进行中也能建 episode」这条既有行为（曾试过，`test/capture.test.mjs` 3 条用例立刻失败）。

### IX.3 入口与构建的关系

```
memory_save（工具）
  └─ capture.saveExplicit()      ← J2/J3 守卫在这里（双条件），也是 episode 的**唯一**入口（A3）
       └─ createEpisode()
```

未来的显式保存入口应复用 `saveExplicit()`，不要直接调 `createEpisode()`。

### IX.4 J4 只看成员，不看原文

判定只看 `rows.length`。成员原文被空间策略回收（`content_state='trimmed'`、`content=null`）仍算成员——摘要还在就有检索价值。用例：`test/empty-episode.test.mjs`「a member whose transcript was recycled still produces an episode」。

### IX.5 J2 的返回码

`NO_CONTEXT` 是**工具返回码**（`{ok:false, code:'NO_CONTEXT', message:'会话里没有可归属的已落盘记录', episodeId:null, memoryIds:[], store}`），**不是日志码**。日志侧对应的是 `EPISODE_EMPTY`（warn）。两者分开是因为：日志码用于路由与统计，返回码用于让模型知道「这次没记上」。

写库真失败时返回 `code: 'EPISODE_WRITE_FAILED'`（日志里也有一条同名 `error`），同样不抛错。

### IX.6 J 组需求对照

| 需求 | 落点 | 验证 |
|---|---|---|
| J1 子代理不写库 | `index.js` `restrictSubagentTools()` + `src/tools.js:77-87` | 「a subagent session is skipped by memory_save」「includeSubagents only governs capture」 |
| J2 空内容不建 | `src/capture.js` `saveExplicit()` 双条件守卫 | 「memory_save on a session with nothing persisted returns NO_CONTEXT」 |
| J3 单点守卫 | 同上（见 IX.3 的调用关系） | 「the explicit-save guard refuses an empty session and logs EPISODE_EMPTY」 |
| J4 有成员原文空仍建 | 只看 `rows.length` | 「a member whose transcript was recycled still produces an episode」 |
| J5 历史不删 | 无迁移、无删除 | 本轮未改任何数据 |

---

## X. 采集过滤（A 组，`src/filter.js`）

### X.1 六类前缀是怎么来的

**不是照需求抄的，是从真实库快照聚类出来的。**

步骤（脚本在 `tmp\a-cluster.mjs` / `tmp\a-prefix.mjs` / `tmp\a-firstline.mjs`；只读副本 `tmp\a-verify\engram.db` 已于 2026-12-14 清理，重跑前需从运行库另做副本）：

1. 取 `tmp\db\engram.db` 的副本（已于 2026-12-14 清理），按 6 个线索词捞出噪声候选（167 条）；
2. 按 `summary` 的前 12 / 20 / 30 字符聚类 → **正好 6 簇**（132 / 9 / 8 / 8 / 6 / 4）；
3. 对每簇取「首行前 24 字符」的众数，确认每簇的首行是稳定的同一个开头；
4. 把线索词换成**真正的首行前缀**。

需求写「6 类」，**实测也是 6 类**，一对一对上了。

| 序 | `id` | 首行前缀（大小写敏感） | 条数 | 真实样本（截断 80 字） |
|---|---|---|---|---|
| 1 | `subagent_notice` | `Background subagent` | 132 | `Background subagent checker-1 finished and will do no further work unless you se…` |
| 2 | `time_sample` | `Time sampled while preparing turn` | 8 | `Time sampled while preparing turn 31, step 1: 2026-12-06T01:06:06+08:00[Asia/Sha…` |
| 3 | `checkpoint` | `This is an automatically generated checkpoint` | 8 | `This is an automatically generated checkpoint condensing an earlier span of the …` |
| 4 | `plan_switch` | `The user switched this session` | 9 | `The user switched this session to plan mode.；流程：run_code const ws = "C:\\Users\\…` |
| 5 | `goal_round` | `<goal_round>` | 6 | `<goal_round> Objective: "来点哲学的问题" Round: 1/256 Continue working toward the objec…` |
| 6 | `schedule_reminder` | `[SCHEDULE REMINDER BATCH]` | 4 | `[SCHEDULE REMINDER BATCH] This is a scheduled message from the user reminders_js…` |

第 4 类原来只写 `The user switched this session to plan`。实测发现 DSH 还发**反方向**的 `The user switched this session back to the default mode.`——退出 plan 模式时同样会注入。所以前缀收窄到两句共有的 `The user switched this session`。

### X.2 A3 的判定条件：`source.kind` 存在，`attachments` 不存在

需求写「① 首行前缀 ② `source.kind === 'user'` 且没有 `attachments` ③ 整回合只有这一条」。查证结果：

| 字段 | 存在性 | 依据 |
|---|---|---|
| `message.source.kind` | **存在**，取值含 `'user'` / `'plugin'` / `'system-prompt'` / `'ptc-mode'` / `'test'` | 源码 `packages/session/`（`catalog.spec.ts:34` `source: { kind: 'user' }`；`catalog.spec.ts:174` `{ kind: 'plugin', plugin: … }`；`:201` `{ kind: 'ptc-mode' }`；`edges.spec.ts:109` `{ kind: 'test' }`）。**源码副本已于 2026-12-14 删除**，行号供追溯 |
| `message.attachments` | **不存在**——`attachments` 是 Attachment *服务*（`readonly attachments?: { saveImage(...) }`），不是消息字段 | 全仓 `packages/**` grep `attachments??:` 只命中服务注入与 `conversation.ts:266` 的一个局部变量 |

**实际判定条件（三条，全部满足才跳过）：**

1. 有文本，且没有非文本内容块（图片/文件 → 视为真实输入）；
2. 首行以六类前缀之一开头（区分大小写）；
3. `source.kind` 缺失（视为 `user`），或等于该类登记的 `sourceKinds`（当前六类都是 `['user']`）。

**第 ③ 条「整回合只有一条 user 消息」改了**：现在用的是「**整回合每一条 user 消息都命中注入**」。比原设计更稳——一个回合里既有时间采样又有真实用户消息时，原设计（只对「唯一一条」生效）会走另一条分支，而按「全部命中才跳过」自然就是「有一条真话就保留」。需求 A3 的用意（不误伤）两边等价，但「全部命中」对多注入的回合也能正确过滤。

`attachments` 那条缺位替代为「**有非文本块就不算注入**」，效果等价（用户发图片时消息带非 text 块）。

### X.3 过滤的位置与缓冲语义（A4）

在 `finalize()` 里、`summarizeTurn(...)` **之前**判断（`src/capture.js`）：

```
finalize() → 已有 written 去重检查 → [A: classifyTurn 过滤] → 落 memory
```

命中时：记 `filtered_turn`（info），清 `state.events` / `state.episodes` / `state.pendingDetail`，**不写 memory、不写 journal**。

**A4 的「journal 留痕」已于 2026-12-13 作废**：journal 本来就只在真建了 episode 时写，没有 episode 就没有要归档的段落。因此本组**没有改动 `writeJournal()`**，也没有改动 `src/journal.js`——`git diff` 里不出现 `writeJournal`。

缓冲照样推进：`turn/start` 与 `turn/end` 事件都进 `state.events`，过滤只是「不在这一回合落库」，后半段对话的上下文不受影响（下一回合从空缓冲开始，跟不过滤时一样）。

### X.4 开关（A2）

`filterSystemInjection`，默认 `true`，三处齐全：`src/config.js` 的 `DEFAULTS` + `resolveConfig()`（`!== false` 归一）、`src/schema.js` 的 `Config`（`.volatile()`）、`client.js` 的 `FIELDS`（`kind: 'boolean'`）+ en/zh 文案。

`false` 时 `finalize()` 整段跳过，行为与 A 组之前完全一致。

### X.5 实测：命中率与误伤率

在 `tmp\a-verify\engram.db` 上（副本已于 2026-12-14 清理）把每条 memory 的 summary 还原成「用户首段」再喂 `classifyMessage()`（脚本 `tmp\a-rate.mjs`）：

| 指标 | 结果 |
|---|---|
| 噪声命中率 | **167 / 167 = 100%**，无漏 |
| 各类命中 | `subagent_notice` 132 / `plan_switch` 9 / `time_sample` 8 / `checkpoint` 8 / `goal_round` 6 / `schedule_reminder` 4 |
| 真实回合误伤 | **0 / 602** |

> 第一次跑时 602 条里有 6 条报「`plan_switch` 误伤」，逐条查原文（`tmp\a-fp.mjs`）后确认它们**正是** `The user switched this session back to the default mode.` 的机器注入——属于第 4 类，被过滤是对的。把前缀从「…to plan」放宽到「…this session」后，这 6 条归入命中，误伤归零。

### X.6 A 组需求对照

| 需求 | 落点 | 验证 |
|---|---|---|
| A1 六类前缀直接不记 | `src/filter.js` 的 `SYSTEM_INJECTION_PREFIXES` + `classifyTurn()` | 六类各一条真实样本全部命中 |
| A2 可配，默认开 | `filterSystemInjection` 三处 | 「the switch defaults to on」「=false restores the old behaviour」 |
| A3 不误伤真话 | 首行 + `source.kind` + 非文本块 + 回合级「全部命中才跳过」 | 正文提及 / `plugin` 来源 / 带图片 三种都不误伤 |
| A4 缓冲完整 | 过滤只跳过落库，不进 journal | 「the buffer advances after a filtered turn」 |

---

## XI. 程序抽结论（已删除，历史）

> **2026-12-14 起整个模块删除**（需求 N3）。现存代码里没有 `src/conclude.js`，`src/` 下 grep `conclude` / `mergeConclusions` 零命中。本节只留作历史，说明删掉的是什么、为什么删。

### XI.1 原本的做法

`concludeTurn()` 从一回合的 `tool/call` + `tool/result` 事件里按五级优先级抽一句结论：

| 级 | 证据 |
|---|---|
| 1 | 工具结果里的 `[master 1b7aab3] subject` 括号形式 |
| 2 | `commit <hash>` / `提交 <hash>` 两种写法 |
| 3 | 写文件工具（`write` / `edit` / `apply_patch`）的路径 |
| 4 | 失败命令的退出码 + 首行原因（五种写法） |
| 5 | 最后一条助手消息的首句 |

外加 `mergeConclusions()`（把成员 memory 的结论拼成 episode 结论）与 `conclusionLine()`（加 `结论：` 前缀并截到 200 字）。

### XI.2 为什么删掉

| 问题 | 具体表现 |
|---|---|
| **会猜错** | 任何 7–40 位十六进制都可能被当成提交号，`session_id="session-0f1e2d3c4b5a"` 这类也会命中 |
| **和 AI 的话对不上** | 同一件事程序抽一遍、模型写一遍，两处说法不一致，检索时互相干扰 |
| **要多养一段防重复逻辑** | `textOf()` 里曾有一判断「summary 已以 `结论：` 开头就跳过 conclusion 列」，就是为了避免同一句话索引两次 |
| **结论本就不该由程序定** | 「这一段产出了什么」只有做这件事的模型知道，正则只能猜表面特征 |

### XI.3 现在怎么做

结论**只有一条来源**：模型调 `memory_save` 时通过 `conclusion` 参数自己写，原样存进 `episodes.conclusion`（N1/N2/N5）。没写就是 `NULL`，不补不猜。工具说明里写清了什么时候写、写多少字、不要写什么（N6）。

### XI.4 保留的历史测量数据

H4 时期为了论证「不要在 summary 与 conclusion 里各存一份结论」做过实测：用真实库 200 条 summary 构造，重复进索引的 token 占 **32.13%**（4864 / 15139）。

这个数字现在不再约束任何代码——v3 之后 summary 不含结论、`memories` 也没有该列，重复的前提消失了。留在这里是因为它说明了那条设计判断的分量：**同一个事实存两份，检索权重就会翻倍**。

---
## XII. 召回按 episode 去重（D1）

### XII.1 结论：现有实现已经满足，**本组没改逻辑**

`recall()`（`src/search.js:177-192`）的现状：

```js
const episodes = this.query('episode', query, filter, now).slice(0, limit)   // :179
const covered = new Set()
for (const hit of episodes) {
  for (const id of this.store.episodeMemoryIds(hit.row.id)) covered.add(id) // :181-183
}
const need = limit - episodes.length
const memories = need > 0
  ? this.query('memory', query, filter, now)
      .filter((hit) => !covered.has(hit.row.id))                            // :188
      .slice(0, need)
  : []
```

三个关键点逐项核对：

| 核对项 | 现状 | 结论 |
|---|---|---|
| `covered` 何时生效 | 只从**已返回的** `episodes` 里收集成员（`:181-182`） | ✅ 没进结果的 episode 不会吞掉它的成员 |
| 先收集再去重 vs 边收边跳 | 先跑完 episode 阶段、建 `covered`，再**整体过滤** memory 阶段 | ✅ 与排序无关，不存在「memory 先收进来」的窗口 |
| 多 episode 共享成员 | `covered` 是 `Set`，两个 episode 的成员都往里加 | ✅ 只跳过，不会重复计数 |

只有 episode 阶段占满 `limit` 时 `need <= 0`，memory 阶段直接返回 `[]`（`:184-190`）——这时 `covered` 根本用不上，也不会误删。

### XII.2 用变异测试证明用例真的有牙

四个边界用例全过不足以说明问题（可能是空过）。所以把实现**故意改坏**，看用例会不会红（`tmp/d-mutate.mjs`；脚本不在，`d-verify\` 副本已于 2026-12-14 清理）：

| 破坏方式 | 「episode+成员同时高分」 | 「episode 没命中时成员仍返回」 | 「两 episode 共享成员」 |
|---|---|---|---|
| 去掉整个 `covered` 过滤 | **变红 ✓** | 仍通过 | **变红 ✓** |
| 过度去重：扣掉**所有** episode 的成员 | 仍通过 | **变红 ✓** | 仍通过 |

两个方向各有用例守住：少去重 → 第一条红；多去重 → 第二条红。这正是 D1 的两侧边界。

### XII.3 真实数据验证（`tmp\d-verify\`，副本已于 2026-12-14 清理）

| 项 | 结果 |
|---|---|
| 库规模 | 252 episodes / 769 memories |
| 被 episode 覆盖的 memory | 727/769；孤儿 42 条 |
| 12 次真实 episode 标题查询 | 泄露（返回了被覆盖成员）**0**，重复 **0** |
| 30 次 probe 的 `dedupAte` 明细 | 24 次去重确实有成员被扣掉 |
| 精简 episode 到 6 个后（memory 阶段真正执行） | 60 次查询返回 34 条 memory，**泄露 0** |
| 专查「episode 不命中、成员该返回」 | 50 次查询中 **43 次成员正常返回**，0 次被误吞 |

### XII.4 一个值得注意的真实观察（不是 bug，但影响 D1 的实际作用）

在**完整的**真实库上，30 次 probe 里 **30 次 episode 都占满了 `limit=5`**（`rawEpisodeHits` 常在 100~180），于是 `need <= 0`，memory 阶段一次都没执行。

也就是说：**当前库规模和查询习惯下，D1 的去重分支实际上很少被走到**——不是它错了，而是 episode 阶段太容易占满槽位。`limit` 来自 `memory_recall` 的 `args.limit`（默认 `recallLimit`=5，上限 20，`src/tools.js:171`）。

这带来一个真实的召回问题：**即使一条 memory 是孤儿（不属于任何 episode），只要用它的标题查，返回的仍是 5 条 episode、0 条 memory**（实测 6/6 次都是这样，`limit` 从 1 试到 20 结果相同）。用户想找的原文所在条目根本不出现。

> 这**不属于 D1 的范围**（D1 只要求「命中 episode 时成员不重复返回」），所以本组没有改它。记录在此供后续决策：若要让 memory 有机会出现，需要给 episode 阶段设上限（如 `max(1, floor(limit/2))`）或按需分配槽位。**要不要改属于需求调整，不在 D1 权限内。**

### XII.5 D2

| 需求 | 现状 |
|---|---|
| `source` 区分 | `cardOf(source, row)` 写入 `source`（`src/tools.js:288-291`） |
| `ep_` / `mem_` 前缀 | id 本身带前缀，`memory_open` 按 `id.startsWith('ep_')` 分流（`src/tools.js:223`） |
| `hint` 提示 | `items/total/hint` 三态（`src/tools.js:192-195`） |

**D2 无需改动。**

---

## XIII. 记忆区（L 组）

### XIII.1 先纠正方案 §9.3 的一处错误：自造槽位名会让插件起不来

方案 §9.3 写的是：

```js
order: ctx.systemPrompt.getSectionOrder('<具名槽位>'),   // 用具名槽位，不写裸数字
```

方向对（不要写裸数字），但照字面做会**在注册时抛错**。证据链：

1. `SystemPrompt.getSectionOrder` 的实现就是查表（`packages/core/system-prompt/src/index.ts:576-578`）：
   ```ts
   getSectionOrder(name: PromptSectionOrderName): number {
     return SECTION_ORDERS[name]
   }
   ```
2. `SECTION_ORDERS` 只有 37 个**固定**槽位（`HARNESS_IDENTITY` … `DEPLOYMENT_PERSONA_SUFFIX`），里面**没有**「插件自定义」项。
3. 传未登记的名字 → `undefined`。实测（`tmp/l-order.mjs`）：`getSectionOrder('PLUGIN_MEMORY')` 返回 `undefined`。
4. `section()` 第一行就校验（`index.ts:353-355`）：
   ```ts
   if (!Number.isFinite(section.order)) {
     throw new TypeError(`prompt section "${section.name}" order must be a finite number`)
   }
   ```

**结论：槽位名必须从 `SECTION_ORDERS` 里挑一个现有的，不能自造。** 本实现用 `TOOL_REPORT`（2900）——它在所有 `TOOL_*` 段之后，正是工具用法说明该在的位置。全仓 grep 也印证了这个用法：所有插件（`MCP_SERVERS` / `FILE_REFERENCE` / `HARNESS_SOURCE` / `WEB_SURFACE` / `PTC_ONLY` / `TOOLS_SDK`）**都只取已登记的名字**。

### XIII.2 四个必填项（cookbook 逐条对照）

依据 `scratch/dsh-src/docs/cookbook/contributing-system-messages.zh.md`（**2026-12-14 该源码副本已删除**，下表行号供追溯；需要复核时从 `deepseek-harness-master.zip` 重新解压）：

| cookbook 行 | 要求 | 本实现 |
|---|---|---|
| `:76` | **每个新节都应显式设置 `interpolate: false`**；API 默认为 `true` 是兼容性遗留，省略可能替换 `{{name}}` 或因未知变量失败 | 两段都设 `interpolate: false`（`src/prompt.js`） |
| `:30` | `export const inject = ['systemPrompt']` | `index.js:16` 已有（K 组加的） |
| `:43` | `order` 必须是有限数值；第一方贡献应通过 `getSectionOrder()` 取所属位置 | 用 `TOOL_REPORT`，见 XIII.1 |
| `:86` | 为每个节提供显式的 `retirement`，去除首尾空白后必须非空 | 两段都有中文 `retirement` |
| `:74` | 提供 `replacement` 作为变更通知 | 两段都有中文 `replacement` |
| `:98` | **强烈不建议插件使用 `complete: true`** | 未使用；测试断言 `spec.complete === undefined` |

`MEMORY_SECTION`（原有的 `tool:memory`）此前**三项都没设**，本组一并补齐——它也是插件贡献的节，同样受这条官方要求约束。

### XIII.3 P3「每步现读不缓存」怎么验的

> **2026-12-14 纠正（务必先读）**：`tool:memory-block` 这个注入段在写成本节时**代码里并不存在**——本节和 `GUIDE.md`、`README.md` §11 当时都按「已完成」自述，实际上 `memory.md` 从未进过系统提示，只有 `memory_note` 在读写这个文件。段本身是主代理后来补进 `src/tools.js:registerBlockSection()` 的。**现在这一节描述的每一句都成立，且由下面的正式用例守着**，不再是 `tmp/` 里的一次性脚本。

**落地位置**：`src/tools.js` 的 `registerBlockSection(ctx, config)` 调 `ctx.systemPrompt.section({ name: 'tool:memory-block', order: getSectionOrder('TOOL_REPORT'), text: <回调>, interpolate: false, replacement, retirement })`。回调每次组装都现读：`clampBlock(readBlock(blockPath(config.dataDir, config.memoryBlockPath)), config.memoryBlockMaxChars).text`——默认路径就是 `<dataDir>/memory.md`，`memoryBlockPath` 非空才改走别处。

只测「读两次得到不同结果」不够——那可能来自重新读，也可能来自别的路径。做法是用**真** `SystemPrompt` 服务组装：

```js
const prompt = new SystemPrompt(ctx, {})
prompt.section({ name: 'tool:memory-block', order: prompt.getSectionOrder('TOOL_REPORT'),
                 text: () => clampBlock(readBlock(file), max).text, interpolate: false, … })

writeFileSync(file, '第一版内容')
const a1 = await prompt.assemble({})     // → 含「第一版内容」
writeFileSync(file, '第二版内容（外部编辑器改的）')
const a2 = await prompt.assemble({})     // → 含「第二版内容」，不含第一版
```

**正式用例（`test/note-tool.test.mjs`）**：`the real system prompt carries the block and picks up an outside edit` 把真实 cordis `Context` + 真 `SystemPrompt` 交给 `registerTools()` 走**生产同一注册路径**，然后 `assemble({})` 取 `sections` 里 `tool:memory-block` 的 `text` 断言。覆盖：默认路径是 `<dataDir>/memory.md`、空库不贡献内容、写入后组装结果含该句、外部改写后新内容出现且旧内容消失、删文件后回归空文本。另一条 `the clamp is applied inside assemble, and the file keeps its full text` 把 `memoryBlockMaxChars` 设为 40、写 400 字，断言模型看到截断说明、文本按码点不超限、而盘上文件仍是 400 字（组装只截不写）。

**这两条是能证伪的**：把 `registerBlockSection()` 的 `text` 改回常量后，两条同时转红（2026-12-14 实测：25 条中 23 过 2 挂，还原后 25 条全过）。

早先那次一次性实验（`tmp/l-verify.mjs`；独立目录 `tmp/l-verify/` 已于 2026-12-14 清理）的留档：

```
textCallbacks = 2          ← 段回调被调了 2 次，不是缓存值
a1HasV1 = true             ← 第一次组装拿到第一版
a2HasV2 = true             ← 改文件后第二次组装拿到第二版
a2HasV1 = false            ← 第一版已经不在了
orderResolved = 2900       ← 具名槽位解析成功
```

另一条用例走文件系统证据：`statSync().mtimeMs` 在两次读之间变化，证明读的是盘不是快照（`test/note-tool.test.mjs`）。

### XIII.4 为什么 L 组不用 `restrict`，而 J 组用了

这是两组的关键差异，刻意不同：

| | J 组 `memory_save` | L 组 `memory_note` |
|---|---|---|
| 规则性质 | **全禁**：子代理完全不该保存记忆 | **半禁**：能读，不能写 |
| 手段 | `agent.ctx.tools.restrict({ deny: ['memory_save'] })` | ①`agent.ctx.tools.guard()` 按**动作**拒绝 write/append；②工具内部按 `header.origin` 判身份兜底（`refuseSubagentWrite()`） |
| 为什么 | 按工具名屏蔽正好；模型连尝试的机会都没有 | `restrict` 按**工具名**屏蔽，藏掉 `memory_note` 会连 `read` 一起没掉，违背「子代理能读不能写」；`guard()` 收的是整次调用（含 `arguments`），才能只拒动作 |
| 兜底 | 工具内早退（`skipsSubagent`） | 同一层——身份判断就在执行入口 |

一句话：**`restrict` 只能表达「这个工具整个不可见」，表达不了「这个工具的一半动作不可见」。** 能力边界是工具名，不是动作名。

两层怎么分工：`guard()` 在注册表层按 `execution.arguments.action` 判，拒绝时返回 `{ reason, info: { code: 'READ_ONLY_SESSION' } }`，调用根本进不了工具体；`refuseSubagentWrite()` 留在工具里，保证 **`guard()` 不可用的宿主**也写不进去。两层答案一致，模型看到的都是 `READ_ONLY_SESSION`。`guard()` 挂不上时记 `SUBAGENT_RESTRICT_SKIPPED`（warn）。

### XIII.5 模块与行为

| 模块 | 内容 |
|---|---|
| `src/block.js` | `blockPath()` / `blockLength()`（码点）/ `readBlock()`（ENOENT → `''`；其它异常 → `''` + `BLOCK_READ_FAILED`）/ `writeBlock()`（tmp + rename；空串删文件）/ `clampBlock()`（超限截断 + 说明；`<= 0` 不限） |
| `src/note-tool.js` | `memory_note` 的 `defineTool`；`noteAction()` 是纯函数式的执行体，四个错误码：`MEMORY_BLOCK_TOO_LONG` / `READ_ONLY_SESSION` / `TEXT_REQUIRED` / `BAD_ACTION` / `NO_BOT_DIR` |
| `src/prompt.js` | `MEMORY_SECTION`（补齐三字段）+ `MEMORY_NOTE_SECTION`（新） |
| `src/tools.js` | 两段都按 XIII.2 注册；注册 `memory_note` |

**判定顺序**：`action` 合法性 → `dataDir` 可用性 → 子代理身份 → `text` 是否存在 → 上限。身份在前，所以子代理即使传超长文本也先拿到 `READ_ONLY_SESSION`（有用例锁住）。

**原子写**：`writeBlock` 写 `<path>.<pid>.<ts>.tmp` 再 `renameSync`。失败时清掉临时文件并抛错，原文件不动。用例验了两件事：成功后目录里没有 `.tmp` 残留；写到不可能成功的路径时旧内容仍是旧内容。

**为什么空串删文件而不是留空文件**：空文件也会让段返回 `''`（cookbook `:80` 说空节不贡献内容），但留着空文件会让人误以为「记忆区里还有东西」。删掉更明确。

### XIII.6 L 组需求对照

| 需求 | 落点 | 验证 |
|---|---|---|
| L1 码点计数 | `blockLength()` 用 `Array.from` | 「an emoji is one character」「never splits an emoji」 |
| L1 原子写 | `writeBlock()` tmp + rename | 「no temp file survives」「a failed write leaves the old content intact」 |
| L1 空串删文件 | `writeBlock()` | 「removes the file instead of leaving it empty」 |
| L2 截断说明 | `clampBlock()` | 「is cut and explained」带原有/上限字数 |
| L2 read 返回结构 | `runRead()` | 「read on a fresh install returns an empty block」 |
| L3 system 段 | `tools.js` 注册 + `MEMORY_NOTE_SECTION` | 「both sections set the four required registration fields」 |
| L4 常驻说明 | `MEMORY_NOTE_SECTION`（N1~N4） | 同上 + 「the section order comes from a real named slot」 |
| L5 子代理只读 | `isSubagentSession()` | 「a subagent cannot write or append」「a subagent can read」 |
| L6 配置三处 | `DEFAULTS` / `Config` / `client.js FIELDS` | `memoryBlockMaxChars` + `memoryBlockPath` |
| P1 注入 / P3 不缓存 | `tools.js:registerBlockSection()` 注册 `tool:memory-block`，回调每步读 `<dataDir>/memory.md` | `test/note-tool.test.mjs`「the real system prompt carries the block and picks up an outside edit」「the clamp is applied inside assemble…」；见 XIII.3 |
| P4 空文件空串 | `readBlock()` ENOENT → `''` | 「a file deleted outside the plugin reads as empty」 |
| P5 读失败告警 | `BLOCK_READ_FAILED` | 「an unreadable path reads as empty and logs」 |

---

## XIV. 结论列与迁移（H4~H7，部分已被 v3 取代）

> **现状提醒（2026-12-14，schema v3）**：本节记录 H4~H7 当时的实现与迁移实测，其中三处已被 v3 取代，**不要照着写新代码**：
>
> 1. `memories.conclusion` 列已删除（N7），本节说的「两表都有 conclusion」不再成立；
> 2. `textOf()` 的 `conclusionExtra()` 防重复索引逻辑已删（见 §XI.2 与 P5），现在只是 `row.conclusion ?? ''` 走 `filter(Boolean)`；
> 3. 「episode 结论由成员汇总」已取消（N5），见 §XV。
>
> 仍然有效的部分：`episodes.conclusion` 这一列本身、两表两路径的迁移思路（`memories` 走 `ALTER TABLE` 或重建）、以及 §XIV.5 记录的**参数绑定 bug**——那条 bug 的教训（占位符数与参数数必须相等，且要有计数校验兜底）在 v3 迁移脚本里继续适用。


### XIV.1 设计决定：summary 不再携带完整结论

**结论：采用「summary 只留提要 + conclusion 存全文 + 索引侧去重」的三段式，而且比方案建议的做得更彻底——新写入的 summary 连 `结论：` 前缀都不再带。**

#### 量化依据

用真实库的 200 条 summary 构造 B 组之后的写入形态，比较两种做法进索引的 token：

| 做法 | 索引 token 数 | 重复 |
|---|---|---|
| summary 含完整结论 + 索引再拼 conclusion 列 | 15139 | **4864（32.13%）** |
| summary 去结论 + 索引只拼列 | 约 10275 | 0 |

32% 的重复不是小数目：`rank.js` 的 BM25 与 `vector.js` 的向量都会把这部分权重算两遍，结果是「结论里恰好含查询词」的条目被不公平地顶高。

#### 为什么比方案更进一步

方案建议「summary 保留 `结论：` 前缀，`textOf()` 里判断已带前缀就不补 conclusion」。按这个做会留下两个问题：

1. **重复仍然存在**——新数据里结论既在 summary 又在列里，`textOf` 判断「summary 开头是 `结论：`」就跳过列，看似不重复，但 summary 本身的结论段仍占着索引权重，且 `conclusion` 列从此**在这类行上完全不参与索引**（判断会一直命中跳过分支）。
2. **两个数据源长期并存**，以后想按列做结构化检索（比如按提交号筛选）会发现一半数据不在列里。

所以改成：**新写入的 summary 只留一句 40 字的提要，全文进列**。提要的措辞是 `本回合：…`，**故意不用** `结论：` 开头——因为 `textOf()` 的跳过条件正是「summary 以 `结论：` 开头」，用同样的前缀会让新数据自己的结论不被索引。

#### 兼容存量

存量（H4 之前的行）summary 里没有 `结论：` 前缀（实测 769 条中 0 条有），所以它们走 `legacy` 分支，`conclusion` 为 `NULL`，索引只吃 summary——与 H4 之前完全一致。若将来确实出现带前缀的旧行，`textOf()` 的 `conclusionExtra()` 会识别并跳过列，避免重复。

### XIV.2 两表两路径

| 表 | 路径 | 理由 |
|---|---|---|
| `episodes` | **12 步重建** | SQLite 无法替换 CHECK；重建时顺带加 `conclusion TEXT` |
| `memories` | **`ALTER TABLE ADD COLUMN`** | 没有 CHECK 要改，纯加列。769 行 × 22 列整表重建是**没有收益的额外风险**：DROP 与 RENAME 之间任何中断都可能丢数据 |

两条路径在**同一个事务**里，所以结果要么全成、要么全不成。

### XIV.3 迁移脚本实测（全部在 `tmp\h-verify\` 副本上，副本已于 2026-12-14 清理）

| 场景 | 结果 |
|---|---|
| dry-run | `code=0`、`result=dry-run-ok`、`wouldRebuild=[episodes]`、`wouldAlter=[memories + conclusion TEXT]`，**库文件一字节未变** |
| 正式迁移 | `code=0`、`result=migrated`、`user_version 1→2` |
| 条数 | episodes 252 / memories 769 / episode_memory 735 — **前后完全一致** |
| 抽样 id | episodes 前 10、memories 前 10 — **前后完全一致** |
| `integrity_check` | `ok → ok` |
| `foreign_key_check` | `0 → 0` |
| 两表列 | `episodes.conclusion` ✓、`memories.conclusion` ✓（memories 22→23 列） |
| 旧 trigger | `{explicit_save:195, idle_1h:38, session_end:19}` → `{explicit_save:252}`；DDL 里已无 `idle_1h`/`session_end` |
| **旧值溯源** | 38 + 19 = **57 条**全部带上 `（旧自动结段：<原值>）` 标记 |
| 索引 | `idx_ep_created` / `idx_ep_hits` / `idx_ep_project` 三个都在 |
| 新列取值 | `conclusion IS NOT NULL` 两表各 0 条（存量留 NULL） |
| 备份 | `<dir>\backup\engram-<ts>.db` 及 `-wal`/`-shm` 都已落盘 |

### XIV.4 幂等与回滚（H5 / H7）

| 场景 | 结果 |
|---|---|
| **第二次跑** | `code=0`、`result=already-migrated`、跳过原因「already schema v2 with three-value trigger CHECK」；**数据与列结构完全不变** |
| **事务中途中断**（模拟：建了 `episodes_new`、加了列，然后抛错回滚） | `rolledBack=true`；表只剩原四张（无 `episodes_new`）；**条数与列结构完全一致**；`integrity=ok`；`user_version` 仍是 1 |
| **中断后再正常迁移** | `code=0`、`result=migrated`、`user_version=2`、两表都有 `conclusion`、条数与最初一致 |

### XIV.5 迁移脚本里发现并修掉的一个真 bug

**原脚本的 `trigger_note` 映射参数绑定错位。**

```js
const mapped = ['trigger', ...OLD_TRIGGERS].map(() => '?').join(',')  // ← 3 个占位符
const params = [...OLD_TRIGGERS, ...OLD_TRIGGERS]                      // ← 4 个参数（2 处 CASE）
```

`mapped` 里多了列名 `trigger`，于是每处 `CASE WHEN trigger IN (?,?,?)` 有 3 个占位符，实际前 2 个被 `idle_1h` / `session_end` 填上、第 3 个被下一个参数顶掉，导致 **`trigger` 映射对了（38 条 idle_1h 确实变成了 explicit_save），但 `trigger_note` 的标记没写上**——38 条 idle_1h 的备注原样保留成「空闲 60 分钟」，丢了「（旧自动结段：idle_1h）」这层溯源信息。

**这是在我第一次跑迁移实测时抓到的**：`trigger` 全部变成 `explicit_save`、条数一致、`integrity_check` 也是 ok，光看这些指标完全正常；是逐条对照 `trigger_note` 才发现的。

修法与加固：

1. `mapped` 改成 `OLD_TRIGGERS.map(() => '?').join(',')`，占位符数与参数数严格对应；
2. **post-check 新增 `triggerNoteMarkers()` 计数校验**：每一类旧 trigger 带标记的行数必须**等于**迁移前的该类条数，否则判 `verification-failed` 并回滚。

**负向验证**（`tmp\h-negative.mjs`）：把修复改回旧写法再跑一次，脚本正确拒绝：

```
exitCode: 1
result: "verification-failed"
problems: ["idle_1h: 38 rows should carry the trigger_note marker, found 0"]
```

说明这条校验不是摆设——它能抓住**「条数对、主键对、integrity 都对，但细节丢失」**这类最隐蔽的迁移错误。

### XIV.6 H4~H7 需求对照

| 需求 | 落点 | 验证 |
|---|---|---|
| H4 两表加 `conclusion` | `src/db.js` 建表语句 + `EPISODE_COLUMNS`/`MEMORY_COLUMNS` + 两个 insert | 「H4: a fresh database has a conclusion column on both tables」 |
| H4 写入接列 | `capture.js` 的 memory/episode 构造 + `summarize.js` 的 `conclusion` 字段 | 「H4: a conclusion written through the store reads back」 |
| H4 存量 NULL | insert 里 `?? null` | 「H4: a row written without a conclusion stores NULL」 |
| H2 检索接列 | `search.js` 的 `textOf()` / `conclusionExtra()` | 「a conclusion in its own column is searchable」 |
| H2 不重复索引 | `conclusionExtra()` 的三个跳过条件 | 「does not index the column again」「indexes exactly once」 |
| H5 可重复执行 | `isMigrated()` 加两项列检查 | 「idempotent」实测 |
| H6 顺序 | C 组先行（已合并），本步只补列 | — |
| H7 备份与回滚 | `backupPath()` + 事务 + 中断实测 | XIV.3 / XIV.4 |


---

## XV. episode 结论的来源（H1b → N5）

### XV.1 现状：只有 AI 直传

`episodes.conclusion` 的唯一来源是 `memory_save` 的 `conclusion` 参数：

```js
// src/capture.js createEpisode()
const conclusion = normalizeConclusion(override?.conclusion)
```

`normalizeConclusion()` 把非字符串、空串、纯空白一律变成 `null`（N2）。没有 `merged?.conclusion` 这一路——成员汇总已取消（N5）。

### XV.2 为什么会走到这一步：一段弯路值得记

H1b 时期曾经做过「episode 结论 = 成员 memory 结论汇总」，还专门修过一个**时序 bug**：

```
turn 进行中
  └─ memory_save → saveExplicit()
       rows = unlinkedMemories() → []        ← 本回合 memory 还没落盘
       createEpisode({ rows: [] })            ← 结论以 NULL 出生
turn/end
  └─ finalize() → persistMemory()
       linkEpisode(episodeId, [memory.id])    ← 成员挂上了
       ↑ 当时没有任何代码重算 episode.conclusion
```

当时的修法是加 `refreshEpisodeConclusion()`：成员回挂时重算并刷新。

**v3 之后这套全部删除**，原因是前提变了：

- 成员 memory **不再有结论**（`memories.conclusion` 列已删，N7）；
- 汇总的输入不存在了，刷新方法自然没有意义；
- 结论由模型在 `memory_save` 当次写定，不存在「后到的成员改变结论」这回事。

所以 **`persistMemory()` 现在只做 `linkEpisode()`，不再重算任何东西**。这不是妥协——已经没有「旧值」需要刷新。

### XV.3 中途保存的 episode 是什么状态

模型常在 `turn/end` 之前就调 `memory_save`。这时：

| 项 | 值 |
|---|---|
| `episodes.conclusion` | **模型当次写的那句**（不是 NULL，除非它没写） |
| 成员 memory | 还没有，`turn/end` 时才落盘并回挂 |
| 结论会不会被改 | **不会**。成员是后到的，结论早已写定 |

这与 H1b 时期「先 NULL、后回填」的行为不同，是 v3 的设计结果，不是 bug。

### XV.4 N5 需求对照

| 要求 | 落点 | 验证 |
|---|---|---|
| 只有 `override.conclusion` 一路 | `createEpisode()` 的 `normalizeConclusion(override?.conclusion)` | 「N2: a conclusion passed to saveExplicit lands in episodes.conclusion」 |
| 没传就是 NULL | `normalizeConclusion()` 返回 `null` | 「N2: an omitted conclusion leaves episodes.conclusion NULL」 |
| 空串也是 NULL | 同上（trim 后判空） | 「N2: an empty conclusion is NULL too」 |
| 取消成员汇总 | `mergeEpisode()` 的 `conclusion: null`；`refreshEpisodeConclusion()` 已删 | 「N5: linking members later does not change an episode conclusion」 |
| memory 不带结论 | 表结构无该列；`rowToMemory` 无该字段 | 「N5: a memory row never carries a conclusion」 |
---

## XVI. schema v3 与版本守卫

### XVI.1 v3 改了什么

| 项 | v2 | v3 |
|---|---|---|
| `memories.conclusion` | 有（TEXT，永远 NULL） | **无** |
| `episodes.conclusion` | 有 | 保留（值由模型写） |
| `user_version` | 2 | 3 |

`SCHEMA_VERSION = 3`。空库 `CREATE TABLE` 出来即 v3 形状，四个索引不变。

### XVI.2 构造函数为什么必须拒绝老库

原来的实现是：

```js
this.db.exec(SCHEMA)                                    // CREATE TABLE IF NOT EXISTS
const version = ...user_version
if (version < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
```

`CREATE TABLE IF NOT EXISTS` **不会改动已存在的表**。所以一个 v2 文件跑新代码时：表还是 v2 形状，但 `user_version` 被直接写成 3——库被**静默标记**成 v3，之后每次读都可能拿不到 `memories.conclusion`、或以为该有的列存在。

现在的实现：

| `user_version` | 行为 |
|---|---|
| 0 | 新文件，刚按当前形状建好 → 盖章 3 |
| 1 / 2 | **关闭连接并抛错**，消息里给出 `node scripts/migrate-v3.mjs --db <path>`，**文件不动** |
| > 3 | **关闭连接并抛错**，提示升级插件，**文件不动** |

实测（`tmp/p6-guard.mjs`）：v2 库抛
`dsh-memory: this database is schema v2, but this build needs v3. Run \`node scripts/migrate-v3.mjs --db <path>\` first ...`，且事后 `user_version` 仍是 2、`conclusion` 列仍在。

### XVI.2a 那次 P0：正常库被自己的守卫拒了

第一版守卫写成这样：

```js
if (version === 0) { stamp; return }        // 新库
this.db.close()
if (version < SCHEMA_VERSION) throw ...     // 老库
throw new Error('newer than this build')    // ← 无条件抛
```

**`version === SCHEMA_VERSION` 这一支没写。** 前两支都不命中，落到最后的无条件 `throw`，于是 `new Store()` 打开一个**刚迁移好的 v3 库**时抛：

```
dsh-memory: this database is schema v3, newer than this build (v3).
```

后果是致命的：`migrate-v3` 跑完，插件起不来，整个 dsh-memory 挂掉。这是「最危险的一类错误」的实例——单测可能过，上线才炸。

**为什么测试没抓到**：`db-schema.test.mjs` 的四条只覆盖「新库(0) / v2 拒 / v99 拒 / 同进程新建」。**没有一条测「用新代码重新打开一个已是 v3 的文件」**，而那恰好是插件每次重启都要走的路。

**修法**：三分支显式写开，`throw` 只在 `version > SCHEMA_VERSION` 时走到：

```js
if (version === SCHEMA_VERSION) return   // 正常重启，文件不动
if (version === 0) { stamp; return }     // 新库
this.db.close()
if (version < SCHEMA_VERSION) throw ...  // 老库，提示迁移
if (version > SCHEMA_VERSION) throw ...  // 未来版本，提示升级插件
```

**补的用例**：`opening an existing v3 database succeeds`——建库→写一条 memory 和一条 episode→close→**重新 new Store**，断言不抛错、`user_version` 仍是 3、`getMemory`/`getEpisode` 读得回来、`counts()` 一致，并且**第三次打开**也成立（守卫必须幂等）。

**负向验证**（`tmp/negative-reopen.mjs`）：把那一行 `if (version === SCHEMA_VERSION) return` 删掉再跑，用例精确变红：

```
withFix:    pass 15 fail 0
withoutFix: pass 14 fail 1  →  "opening an existing v3 database succeeds"
restoredByteForByte: true
```

**教训**：版本守卫是「三分支」问题（小于 / 等于 / 大于），写成「小于就拒绝、其余也拒绝」必然把等于那一支吃掉。凡是 `if (a) return; if (b) throw; throw` 这种收尾无条件抛的结构，都要问一句「a 和 b 都不命中时，这一支真的该抛吗」。

### XVI.3 `migrate-v3.mjs` 的关键点

**`DROP TABLE memories` 会级联清空 `episode_memory`。** 因为：

```sql
CREATE TABLE episode_memory (
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  memory_id  TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  ...
)
```

`PRAGMA foreign_keys = ON` 时删父表会按 `ON DELETE CASCADE` 删子行。所以脚本：

1. **事务外**先 `PRAGMA foreign_keys = OFF`
2. 事务里重建 `memories`、清空 `episodes.conclusion`、盖版本号
3. 事务后 `PRAGMA foreign_keys = ON`
4. 后置检查**比对 `episode_memory` 的前后行数与逐行内容**，不等就判 `verification-failed`

第 4 条是这段代码存在的主要理由——没有它，级联丢失在「条数对、integrity ok、外键 0 违规」的检查里查不出来。

### XVI.4 v1 库的两个补充

方案按「v2 → v3」写的，但实测发现 v1 库直接跑 `migrate-v3.mjs` 还有两处要处理：

| 问题 | 处理 |
|---|---|
| v1 的 `episodes` **没有** `conclusion` 列，`UPDATE ... SET conclusion = NULL` 报 `no such column` | 先 `ALTER TABLE episodes ADD COLUMN conclusion TEXT`，再谈清空 |
| 后置检查原来只查「值为 NULL」，没查列是否存在 | 改为先断言列存在，再断言全 NULL |

**注意**：v1 库仍应先跑 `migrate-v2.mjs` 再跑 `migrate-v3.mjs`。`migrate-v3` 能容忍 v1 只是兜底，trigger 的 CHECK 收窄是 v2 的职责，v3 不管。

### XVI.5 真实副本实测

用 `tmp\db\engram.db` 的只读副本（769 memories / 252 episodes / 735 links；该副本已于 2026-12-14 清理）：

| 场景 | 结果 |
|---|---|
| **正确链路** v1 → migrate-v2 → migrate-v3 | `memories 769 / episodes 252 / episode_memory 735` 三表**前后完全一致**；`integrity ok`、`fk 0` |
| 迁移后结构 | `memories` 无 `conclusion`、`episodes` 有、`user_version = 3`、4 个 memory 索引都在 |
| 存量结论 | 全部清成 NULL（迁移前 57 条旧 trigger 行也已归到 `explicit_save`） |
| 幂等 | 第二次跑 `migrate-v3` 报 `already-migrated`，数据与结构不变 |
| v3 库跑 `migrate-v2` | **返回 `already-migrated`，退出码 0**（验收标准 7） |
| dry-run | `dry-run-ok`，文件一字节未改 |

### XVI.6 关系：§XIV 里哪些还成立

| §XIV 的说法 | v3 后 |
|---|---|
| `episodes.conclusion` 这一列 | 成立 |
| 「两表都有 conclusion」 | **不成立**（`memories` 已删列） |
| `textOf()` 拼 `conclusion` + `conclusionExtra()` 防重复 | **不成立**（只拼 `?? ''`，无跳过逻辑） |
| 成员汇总 / 中途回填 | **不成立**（见 §XV） |
| 迁移脚本的占位符 bug 教训 | 成立，v3 脚本沿用「计数校验」的做法 |
