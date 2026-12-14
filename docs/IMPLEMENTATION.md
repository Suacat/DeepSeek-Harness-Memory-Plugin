# dsh-memory 实现细节

> 本文件只描述**代码现在的行为**，按当前源码逐条核对；`文件:行` 为当前行号，核不准的只写文件名。
> 设计源是 [README](../README.md)，状态与下一步看 [GUIDE](../GUIDE.md)。最后核对：2026-12-14（18 文件 236 条测试全绿）。

---

## 一、数据模型

### 1.1 四张表

| 表 | 一行代表 | 关键约束 |
|---|---|---|
| `episodes` | 一次 `memory_save`（唯一的 episode 来源） | `trigger` CHECK 三值（`explicit_save` / `context_pressure` / `max_tokens`，`src/db.js:26`），代码只写 `explicit_save`，另两个值为存量行留着；`outcome` 三值 CHECK；`conclusion TEXT`（`:43`） |
| `memories` | 一段缓冲落成的原文 + **完整用户原话** | `(session_id, turn)` 部分唯一索引；`content_state` 三态 CHECK（`full` / `trimmed` / `never`，`:67`）；`user_text TEXT NOT NULL` 存原话；**无结论列** |
| `episode_memory` | 多对多关联 | 复合主键 `(episode_id, memory_id)`，双侧 `ON DELETE CASCADE`（`:81`） |
| `meta` | 全局计数器 | `k TEXT PRIMARY KEY, v TEXT NOT NULL`，值按 JSON 存（`:89`） |

建表语句在 `src/db.js:22-90`，全部 `CREATE TABLE IF NOT EXISTS`。

### 1.2 索引 8 个

| 索引 | 定义 | 用途 |
|---|---|---|
| `idx_ep_created` / `idx_ep_hits` / `idx_ep_project` | `episodes(created_at DESC)` / `(hits, created_at)` / `(project, created_at DESC)` | 时间列、淘汰排序第一键、按项目召回 |
| `idx_mem_turn` | **唯一** `memories(session_id, turn) WHERE turn IS NOT NULL` | 一个回合只落一条 |
| `idx_mem_hits` / `idx_mem_project` / `idx_mem_time` | `memories(hits, ts_end)` / `(project, ts_end DESC)` / `(ts_end DESC)` | 淘汰排序、按项目召回、按时间列 |
| `idx_em_memory` | `episode_memory(memory_id)` | 反查「这条 memory 还挂在几个 episode 上」（级联回收判定） |

出处：`src/db.js:48-50`、`:76-80`、`:87`。

### 1.3 PRAGMA 与 meta 键

连接建立时设 4 条 PRAGMA（`src/db.js:168-171`）：

```sql
PRAGMA journal_mode = WAL;      -- 读写不互斥；同时出现 -wal / -shm
PRAGMA synchronous  = NORMAL;   -- WAL 下的折中
PRAGMA foreign_keys = ON;       -- 级联删除生效
PRAGMA busy_timeout = 5000;     -- 锁等待 5 秒
```

关闭时先 `PRAGMA wal_checkpoint(TRUNCATE)`，失败忽略（`src/db.js:208-215`）。事务统一 `BEGIN IMMEDIATE`（`:217-231`）。

**meta 6 个键**（读写都在 `src/evict.js`，`embed_dims` 在 `src/search.js`，`memory_stats` 读前五个）：

| 键 | 含义 |
|---|---|
| `g_avg` | 平均新增字节数，只在重算门槛处更新 |
| `alpha` | `clamp01(g_avg / capacityBytes)`，只在门槛处或 L 变更时更新 |
| `capacity_bytes` | 缓存 α 时使用的 L |
| `calls_since_avg` | 距下次重算的调用数 |
| `bytes_added_since_avg` | 这段累计新增字节 |
| `embed_dims` | 上次重编码用的向量维度 |

值用 `JSON.stringify` 存、`JSON.parse` 读，解析失败回退原文（`src/db.js:235-249`）。

### 1.4 字节计费

| 字段 | 算法 | 出处 |
|---|---|---|
| `episodes.bytes` | `byteLength(summary) + byteLength(title) + byteLength(conclusion ?? '') + embedDims + 256` | `src/capture.js:426-431` |
| `memories.bytes` | `byteLength(user_text) + byteLength(title) + embedDims + 256` | `src/capture.js:233-238` |
| `memories.content_bytes` | `byteLength(capped.text)`；回收时归零 | `src/capture.js:224`、`src/db.js:465-476` |
| 参与 `g_avg` 的量 | `row.addedBytes ?? row.bytes`；memory 的 `addedBytes = bytes + contentBytes` | `src/evict.js:63`、`src/capture.js:257` |
| `memory_stats.bytes` | `SUM(episodes.bytes) + SUM(memories.bytes) + SUM(memories.content_bytes)`，三份分别求和 | `src/db.js:256-260` |

**回收只清原文**：`content=NULL, content_state='trimmed', trimmed_at=?, content_bytes=0`，只在 `content_state='full'` 时生效。`user_text` 与向量不动，所以「详细记忆被回收、原话还在」是一次 UPDATE 而不是删行。

---

## 二、采集与写入（`src/capture.js`）

### 2.1 缓冲与三条结段入口

- 每个 session 一份 `state`，`state.events` 最多 `MAX_BUFFER_EVENTS = 4000` 条，超出丢最旧的（`:8`、`:141-143`）；重放时同样截断（`:112`）。
- 写保护键是 `sessionId:turn`，写过就不再写（`:190-195`）。
- `observe(session, event)` 是 `session/event` 唯一入口（`:133`，`index.js:146` 挂上）。

结段 = 把缓冲里的回合落成**一条** memory。**一次写入不等于一个回合**：写的是当时缓冲里的全部事件。

| 触发 | 条件 | 定位 | 出处 |
|---|---|---|---|
| `turn/end` | 正常路径 | 主入口 | `:145-152` → `finalize(session, state, false)` |
| `turn/start` 且缓冲非空 | 上一回合没等到 `turn/end` | **中断/重载保底** | `:138` → `finalize(..., true)` |
| `session/disposed` | `dispose()` 先 flush pending 再强制 `finalize` | **中断/重载保底** | `:161-171` |

`finalize()`（`:180`）的顺序：flush pending → 缓冲空则返回 → 找回合号（`turnOf()` 回退，找不到整段丢弃，`:185-188`）→ 写过就跳过 → 系统注入过滤（`:199-218`）→ 摘要与原文 → 落库。

**保底要解决的情形**：中断、崩溃、进程被杀、插件重载时缓冲里还压着半截对话。两条保底入口保证「已经看到的对话不丢」，代价是上一段可能被提前按当时的 reason 判定 outcome。

### 2.2 episode 的唯一来源与空内容守卫

建 episode 只在 `saveExplicit()`（`:345`）里发生，`trigger` 恒为 `explicit_save`，`trigger_note` 取传入的 `note`。**没有任何自动触发器**：三条结段入口都只落 memory。

`saveExplicit()` 在 `rows.length === 0 && state.events.length === 0` 时记 `EPISODE_EMPTY`（warn）并返回 `reason: 'NO_CONTEXT'`（`:352-364`）。「有内容」指**已落盘且未被任何 episode 覆盖的 memory**，或**缓冲里进行中的回合**——当前回合要等 `turn/end` 才落盘、再回挂到 episode，所以中途保存时 `memoryIds` 通常是 `[]`，但 episode 会正常创建。判定只看成员数量，不看原文是否还在（`content_state='trimmed'` 仍算成员）。

### 2.3 用户原话与其它回合字段

**用户原话**（`extractUserText()`，`src/summarize.js:159-167`）取这一回合**第一个** `user/message` 的文本，**原样返回、不截断、不加省略号、不拼过程描述**，直接写进 `memories.user_text`（`src/capture.js:221`、`:249`）。子代理会话在采集层就被 `skipsSubagent()` 拦掉了，这里不看发送者，所以 R2「子代理消息照常记录」由 `includeSubagents` 一个开关决定。回合里没有用户消息时返回 `''`。

**回合字段**（`summarizeTurn()`，`src/summarize.js:177-215`）只产 `title` / `action` / `flow` / `outcome` / `tags`，**不再拼 `summary`**（`'summary' in summarizeTurn(...)` 为 false）：

- `title` = 用户消息首个非空行截 40 字；无用户消息则 `执行 <首个工具>`，再空则「未命名任务」（`:190-191`）。
- `action` = `<用户原话前 100 字>（运行 N 条命令，修改 M 个文件）；流程：A → B；结果：<成功/失败/部分完成>`，整行截 200 字（`:194-197`、`:208`）——这是卡片上的一行摘要，不是 `user_text`。
- `flow` = 工具调用压成一步一句（`toolStep()`，`:54-63`），去连续重复，最多 6 步（`:180`）；`tags` = 出现过的工具名，最多 6 个（`:203-213`）。
- `outcome` 由 `turn/end` reason 决定：`completed` → success（有未恢复的工具错误则 partial）；`max-tokens` / `error` → failure；`aborted` → partial（`:77-106`）。

**episode 摘要**仍由 `mergeEpisode()` 合成：flow 去重后最多 8 步、outcome 取最差、note 取最后一个失败，`conclusion` 恒为 `null`（`src/summarize.js:222-242`）。

**原文**（`renderTranscript()`，`src/summarize.js:109-136`）：每段 `## YYYY-MM-DD HH:mm:ss <标签>`，五类标签 `用户` / `助手` / `工具 <name>`（参数截 200 字） / `结果` / `结果（失败）`。

**工具结果的 400/800 预算**（`src/summarize.js:126-129`）：正文 ≤800 字符时保留前 400 + 其余全文；>800 字符时只留头 400 + 尾 400，中间写 `…（省略 N 字符）…`。所以 `memory_open` 对长工具输出本来就只能读回头尾两段。

**原文整体上限**：`capText(text, detailMaxChars)`（默认 24000），超出按**头 60% / 尾 40%** 保留（`src/summarize.js:139-147`，调用点 `src/capture.js:223`）；被截断时 `title` 追加「（已截断）」（`:247`）。

**`detail` 的落点**：先进 `state.pendingDetail`（`:333-337`），回合结束时拼成 `## 补充说明（memory_save）` 追加到原文末尾（`:222`），然后**一起**受 `detailMaxChars` 截断。`detail` 不进检索索引。

### 2.4 采集：默认全存，只识别子代理来源（`src/source.js`）

**没有任何过滤**：每条 `user/message` 都落成 memory。`finalize()` 不再判断「这是不是注入」，日志里也没有 `filtered_turn` 事件了。

唯一保留的判定是**这条消息是不是另一个 agent 发来的**（`isSubagentSource()`，`src/source.js:32-35`）：

| 判据 | 依据 |
|---|---|
| `source.kind === 'agent-message'` | `AgentMessageSource.kind`：两个 agent 之间的一条消息 |
| `source.form === 'relay'` | `AgentMessageSource` 固定的 `form`，`ContextForm.relay` 定义：「A message another agent addressed to this one.」 |

`subagent-settled` **不是转发**：`SubagentSettledMessageSource` 是 `kind: 'subagent-settled'` + `form: 'notice'`，属运行时通知；它照常入库，标题走 `子代理通知：<source.summary>`（见下）。

代码里**没有任何具体 kind 清单**：`MessageSource` 是 merge-extensible sum type，列清单一定会过期。判定只读 `source`，不读消息正文。

命中时（`firstRelayedMessage()`，`src/summarize.js:177-179`）：

- **标题**（转发）统一成 `子代理：<来源标签>（第 n 轮）`（`subagentTitle()`）；（通知）统一成 `子代理通知：<summary>`（`settledTitle()`，source.summary 缺失时退正文首行）。来源标签取 `agent` / `agentName` / `name` / `from` 里的第一个非空字符串，取不到用 `source.kind`，再取不到是「未知来源」（`subagentLabel()`）。`n` 是 `state.relayedTurns`，每会话从 1 计数，只在 `finalize()` 见到转发回合时自增（`src/capture.js`）。
- **`user_text`** 取第一条转发消息的原文，逐字保存（`extractUserText()`，`src/summarize.js:161-169`）。

三种标题**统一受 40 字上限**（`TITLE_MAX_CHARS`，`src/summarize.js`）：拼好的完整标题超长即 `clip` 到 40 字加 `…`，子代理标题的前缀同样计入。非转发回合的标题逻辑不变。**注意这与「子代理会话」是两件事**：`origin === 'subagent'` 的**会话**仍由 `skipsSubagent()` 整条跳过（见 2.5），而这里识别的是**主会话里**收到的转发消息。

### 2.5 子代理、重载恢复、写失败

- **子代理判定**只有一条：`session?.header?.origin === 'subagent' && !config.includeSubagents`（`skipsSubagent()`，`:69-71`）。作用在四处：`observe` 直接返回（`:134`）、`resume` 记 `subagent`（`:87`）、`saveExplicit` 返回 `skipped:'subagent'`（`:346-348`）、`dispose` 清状态不落库（`:164-167`）。工具层更早短路（`src/tools.js:209-219`）。
- **重载不切段**：`resume(session)`（`:78-130`）在激活时对每个在活会话跑一次（`index.js:114-124`）：取 `snapshotEvents()`，从后往前找最后一个 `turn/end`，尾部还有 `turn/start` 才重放进缓冲（缓冲已有事件则不覆盖），再用 `episodesSince()` 把本回合已建的 `explicit_save` 重挂到 `state.episodes`（失败记 `EPISODE_REATTACH_FAILED`）。`resumeLog` 保留最多 20 条诊断，reason 取值 `subagent` / `snapshot-threw` / `no-snapshot` / `empty-snapshot` / `no-open-turn` / `no-turn-start` / `buffer-not-empty` / `ok`；`memory_stats.resume` 只回最后 3 条，`log/plugin.log` 存当次全量（`index.js:127-136`）。
- **写失败重试**：单条 memory 内部重试 2 次（`:285`），每次失败记 `MEMORY_WRITE_FAILED`（`:295-302`）；两次都失败压进 `state.pending`，之后每个事件、`finalize`、`dispose` 都会尝试 flush（`:308-321`）。pending 只在内存，进程被杀则整段丢失。写 episode 失败记 `EPISODE_WRITE_FAILED` 并返回 `null`，工具层据此返回 `{ok:false, code:'EPISODE_WRITE_FAILED'}`（`:462-471`、`src/tools.js:252-264`）。

---

## 三、检索（`src/search.js`、`src/rank.js`、`src/vector.js`）

### 3.1 索引与分词

- 建索引用两套投影：episode 走 `allEpisodes()`，memory 走 `indexMemories()`（SQL 里没有 `content` 列，`src/db.js:394-404`、`src/search.js:30-31`）。`add()` 写入时把 `content` / `contentBytes` 置 `undefined`，并把新行的 `hits` 归一成 0（`src/search.js:121-123`）。
- 索引文本 = `title` + `action|summary|user_text` + `conclusion`（只有 episode 有）+ `flow` + `tags` + `project`（`textOf(row, user_text)`，`src/search.js:98-110`）。memory 行没有 `action`，它的检索文本由 `user_text` 顶上来——`add()` 对 memory 传 `this.textOf(stored, stored.userText)`（`src/search.js:128-131`），`rebuild()` 走同一条 `add()`。memory 行的 `row.conclusion` 取到 `''` 被 `filter(Boolean)` 丢掉，**不需要按表分支**。
- `tokenize()`（`src/vector.js:24-49`）：拉丁取 `/[a-z0-9_./\-]+/`，长度 <2 丢弃，再按 `._/\-` 与驼峰拆子词；中文连续片段切 2-gram 再切 3-gram，单字保留；全小写、无词典、不联网。

### 3.2 BM25 与向量

`Bm25Index`（`src/rank.js:8-71`），`K1 = 1.2`、`B = 0.75`：

```
idf(t)   = ln(1 + (N - df + 0.5) / (df + 0.5))
score(d) = Σ idf(t) · (f·(K1+1)) / (f + K1·(1 - B + B·|d|/avgdl))
```

同分按 id 字典序（`:68`）。文档集是内存 Map，`add` / `remove` 增量维护 `df` 与 `totalLen`（`:22-46`）。

`embed()`（`src/vector.js:76-91`）是签名特征哈希：`weight(t) = (1 + ln tf) · ln(1 + N / (1 + df))`，落到 `dims` 个桶，符号由哈希高位决定；再 L2 归一、量化成 int8 + 每向量一个 `scale`（`:94-107`），余弦按 int8 反解计算（`:117-131`）。`dims` 默认 384（`src/config.js:11`）。**不是语义向量**，没有模型。

`meta.embed_dims` 与配置不符、或已有向量长度不符时，激活后第一次 `rebuild()` 会**全量重编码**：每 500 行一个事务批量写回（`src/search.js:53-86`），并记 `reindexed`（info，带 `rows` / `dims` / `durationMs`）。

### 3.3 融合、召回与 hits 语义

`query(kind, text, filter)`（`src/search.js:156-189`）：

1. `filter()` 按 project / since / until 圈定允许集合（`:143-153`）。**project 过滤保留 `project IS NULL` 的全局行**（条件写作 `if (project && row.project && row.project !== project) continue`，`:147`）。
2. 词法取 BM25 分数 >0 的列表，向量取余弦 >0 的列表；`lexical` 为空且 `bestCosine < 0.12` 时直接返回空（`:176`）。
3. `rrf([lexical, vectorList])`，`score = Σ 1/(k + rank)`，`k = 60`（`src/rank.js:74-82`）。
4. 时间衰减：`score · (1 + recencyBoost · e^(-ageDays/30))`（`:183-185`），时间常数 30 天，`recencyBoost` 默认 0.15。

`recall()`（`:192-207`）：episodes 先取 `slice(0, limit)`；把它们覆盖的 memory id 收进 `covered`；剩余名额 `need = limit - episodes.length` 再用 memories 补位、跳过 `covered`。**`limit` 是两类合计**；episode 占满时 memory 阶段直接返回 `[]`。

**hits 语义**（`src/tools.js:319-321`）：`memory_recall` **只给真正返回的卡片** `bumpHits`（先 `withinBudget` 截断，再只对保留的 id 加）；`memory_open` 对自己返回的每个 memory 全部 bump（`:373`）。自增只写库（`src/db.js:414-420`，同时写 `last_hit_at`，上限 `HITS_MAX = 2147483647`），不回写内存索引，所以卡片里的 `hits` 是索引载入时的快照；淘汰排序读库里的真实计数，不受影响。

**`total` 语义**（`src/tools.js:323-333`）：`total = cards.length`，即 `limit` 截断后、token 预算截断**前**的候选数；预算截断时 `total > items.length`，`hint` 写「仅返回 N/M 条」。

### 3.4 token 预算

`estimateTokens()`（`src/rank.js:85-94`）：CJK 1 字 = 1 token，其余每 4 字符 = 1 token（向上取整），是字符粗估不是 BPE 计数。`withinBudget()`（`:97-107`）顺序累加，**第一条无条件保留**，之后放不下就停，所以单条卡片可能超过 `recallTokenBudget`（默认 5200）。参与预算的文本 = `title + action + flow.join('')`（`src/tools.js:315-317`）。

---

## 四、淘汰（`src/evict.js`）

- **首写**：`meta.g_avg` 为 `null` 时只做插入 + 写 5 个 meta（`g_avg` = 本条大小、`alpha = clamp01(g_avg / capacityBytes)`、`capacity_bytes`、两个计数器归零），返回 `{n:0, deleted:[], first:true}`，**不淘汰任何东西**（`:71-79`）。
- **重算门槛**：`calls_since_avg >= max(1, ceil(N / 2))` 才重算，`g_avg = bytes_added_since_avg / calls_since_avg`（`:85-92`）。所以 α 与 g_avg 只在门槛处变。
- **容量变化**：`syncCapacity()` 在构造（激活）时跑一次，`capacity_bytes` 与配置不一致就**只用缓存的 `g_avg`** 重算 `alpha`，不动 `g_avg`（`:38-59`，构造调用 `:30`），并记 `capacity_changed`（info，带 `from` / `to` / `alpha_before` / `alpha_after` / `g_avg`）。

```
n       = floor(alpha · N + 1e-9)   // N = entries（episodes + memories 行数），取本次写入前
cutoff  = now - evictGraceDays · 86400000
planned = min(n, eligible)         // eligible = 命中 at <= cutoff 的行数
```

出处：`:95`、`:99-104`。`evictGraceDays = 0` 时 cutoff 就是「现在」，等于关掉保护。保护期内的行**既不回收原文也不删行**，所以全部条目都在保护期内时 `planned = 0`，库可以暂时超过 `capacityBytes`。

**两阶段**：命中 episode → 删 episode 行（关联靠 CASCADE 连带删），对因此变成零引用的 memory **先只回收原文**（`:150-159`）；命中 memory → 先 `trimMemory()`，返回 0（原文已回收或从未写过）才 `deleteMemory()`（`:160-167`）。删 memory 时重算受影响 episode 的 `memory_count` 缓存（`src/db.js:478-487`）。所以一条记忆的生命周期是 `full` → `trimmed`（摘要还在、原文没了）→ 行删除。

**审计**：每次非首写产生一条记录（`:117-127`），字段 `ts` / `alpha` / `gAvg` / `cutoff` / `n` / `eligible` / `planned` / `deleted`（被处理行 id 数组） / `entries`；内存留最近 20 条（`memory_stats.recentEvictions` 给最近 5 条，`:178-180`），同时追加一行 JSON 到 `log/maintenance.jsonl`（`:170-176`，写失败静默忽略）。`entries` 与 `n` 都按**本次写入前**的条目数计——拿审计连算总量会差这一次删除的条数，是口径不是错。

**一致性前提**：episode 由 memory 触发产生，`created_at` 只会比成员的 `ts_end` 更晚，所以「episode 出保时它覆盖的 memory 必然也已出保」；代码据此在删 episode 时不对流离 memory 额外判断保护期。

---

## 五、系统提示与记忆区

### 5.1 三段系统提示

`order` 都取 `getSectionOrder('TOOL_REPORT')`（= 2900，在所有 `TOOL_*` 段之后），`interpolate: false`，每段都带中文 `replacement` / `retirement`：

| 段名 | 内容 | 注册处 |
|---|---|---|
| `tool:memory` | 记忆工具用法（何时 save / recall / open） | `src/tools.js:125-132` |
| `tool:memory-note` | 记忆区用法（read / write / append、子代理只读） | `src/tools.js:134-141` |
| `tool:memory-block` | **记忆区本体**：`text` 是回调，每次 `assemble()` 现读 `<dataDir>/memory.md` 并 `clampBlock` | `src/tools.js:40-52` |

文本常量在 `src/prompt.js:10-38`。子代理会话另外在**子代理作用域**注册一段 `tool:memory-note-subagent`，只是说明记忆区对子代理只读，不负责拦截（`src/tools.js:64-81`）。

**槽位名不能自造**：`getSectionOrder()` 就是查 `SECTION_ORDERS`，未登记的名字返回 `undefined`，而 `section()` 要求 `order` 是有限数值、否则抛 `TypeError`——照自造名字写会让插件起不来。

**`tool:memory-block` 能否证伪**：`text` 回调每次组装都执行 `clampBlock(readBlock(blockPath(...)), memoryBlockMaxChars).text`（`src/tools.js:44-47`）；读失败（文件不存在除外）按空串处理并记 `BLOCK_READ_FAILED`，超限按码点截断并附「原有 N 字，上限 M 字」。`test/note-tool.test.mjs` 用真 `SystemPrompt.assemble()` 走生产注册路径验两条：写入后组装结果含该句、外部改写后新内容出现且旧内容消失；盘上文件不被组装改写。把回调 `text` 改回常量这两条会转红。

### 5.2 记忆区文件（`src/block.js`）与 `memory_note`（`src/note-tool.js`）

| 函数 / action | 行为 |
|---|---|
| `blockPath()` | `memoryBlockPath` 非空走 `resolve()`，否则 `<dataDir>/memory.md`（`src/block.js:28-32`） |
| `blockLength()` | 按 **Unicode 码点**计数，一个 emoji 算 1（`:40-43`） |
| `readBlock()` | `ENOENT` → `''`；其它异常 → `''` + `BLOCK_READ_FAILED`（`:54-69`） |
| `writeBlock()` | 写 `<path>.<pid>.<ts>.tmp` 再 `renameSync`；空串删文件；失败清临时文件并抛错（`:80-96`） |
| `clampBlock()` | `<= 0` 或非有限值表示不限；超限保留头部 + 截断说明（说明本身超上限时说明优先）（`:109-127`） |
| `read` | 读文件并按上限截断，返回 `{ok, content, chars, maxChars, truncated, originalChars, file}` |
| `write` | 整份替换；`text: ''` 清空并**删掉文件**；超上限返回 `{ok:false, code:'MEMORY_BLOCK_TOO_LONG'}`，文件不动（`src/note-tool.js:94-117`） |
| `append` | 现有内容 trim 后 + 空行 + 新内容 trim，再走 write |

错误码共五个：`MEMORY_BLOCK_TOO_LONG` / `READ_ONLY_SESSION` / `TEXT_REQUIRED` / `BAD_ACTION` / `NO_BOT_DIR`。**判定顺序**（`noteAction()`，`:134-168`）：`action` 合法性 → **子代理身份** → `dataDir` 可用性 → `text` 是否存在 → 上限。身份排在文件解析之前，所以子代理即使 dataDir 配坏、或传了超长文本，也先拿到 `READ_ONLY_SESSION`。

空串删文件而不是留空文件：留空文件会让人误以为「记忆区里还有东西」，而空文本的段本来也不贡献内容。

### 5.3 两条子代理规则，手段刻意不同

| | `memory_save` | `memory_note` |
|---|---|---|
| 规则性质 | **全禁**：子代理完全不该保存记忆 | **半禁**：能读，不能写 |
| 层① | `agent/created` 里对子代理 `agent.ctx.tools.restrict({ deny: ['memory_save'] })`，模型**看不到**这个工具（`index.js:33-64`、`:174-180`） | `agent.ctx.tools.guard()` 按 `execution.arguments.action` 拒绝 `write` / `append`（`src/tools.js:96-102`） |
| 层② | 工具内 `skipsSubagent()` 早退（`src/tools.js:209-219`） | 工具内 `refuseSubagentWrite()` 按身份早退（`src/note-tool.js:44-57`） |
| 答案 | `{ok:true, skipped:true, reason:'subagent'}` | `{ok:false, code:'READ_ONLY_SESSION'}` |

`restrict` 按**工具名**屏蔽，藏掉 `memory_note` 会连 `read` 一起没掉，表达不了「这个工具的一半动作不可见」；`guard()` 收的是整次调用（含 `arguments`）才能只拒动作。`restrict` 与 `guard` 返回的 disposer 都挂到 `agent.ctx.effect`，随 agent 释放（`index.js:47-48`、`src/tools.js:103`）。挂不上时记 `SUBAGENT_RESTRICT_SKIPPED`（warn）并降级到只有层②，插件不会因此起不来；成功时记 `subagent_tools_restricted`（info）。

**`restrict` 必须用 `agent.ctx`**：挂到插件全局 `ctx` 上会抛「a context-global restriction would mask every agent」，是异常不是警告。**与 `includeSubagents` 无关**：那个开关只决定子代理的回合要不要被采集，不决定子代理能否建 episode——`includeSubagents=true` 时子代理是「被采集的只读观察者」。

---

## 六、日志（`src/log.js`）

**结构**：只导出工厂 `createLogger({ dir, now, retainDays, fallback, onDegrade })`（`:175-181`），**不 import `ctx`、不持有模块级单例**。`index.js:75-79` 取 `ctx.logger('dsh-memory')` 作为 `fallback` 传入，再把 logger **构造时注入**给 `Search` / `Writer` / `Capture` / `registerTools`。理由：这几个 class 都没有 `ctx`，模块级可变状态没有 owner，测试之间会互相污染。

**级别不单独分文件**：统一写 `events-YYYY-MM-DD.jsonl`，用 `level` 字段区分三档——`error`（功能坏了，`error()`）、`warn`（可自愈，`warn()`）、`info`（正常关键动作，`info()`）。按天轮转已把「查某天」变成一次打开；错误与它前后的 `info`（`capacity_changed`、`evict_run`）在时间上是同一件事的两面，拆开就失去因果顺序；只看错误用 `Select-String '"level":"error"'` 或 `memory_stats.errorCounts` 就够。

**降级**：`appendFileSync` 抛错 → `degrade()`：距上次不足 `FALLBACK_THROTTLE_MS`（60 秒，`:24`）就静默丢弃，否则 `fallback.error(text)` 并计数（`:215-231`）。**`write()` 任何情况下都不向外抛**，记忆写入不受影响。

**字段**（每行固定带）：`ts`（UTC ISO，`baseRecord()` `:161-163`）、`pid`、`version`（`LOG_VERSION = '1.0.0'`，`:18`）、`level`、`event`、`code`、`step`、`session_id`（会话后 6 位短标签，`sessionTag()` `:141-145`）、`turn`、`project`、`message` / `impact` / `action`（人话：是什么 / 影响什么 / 怎么办）、`error`（`renderError()`，带 `code` 时写 `CODE: message`）；`info` 或 `extra.data` 里的数值字段平铺到顶层（如 `from` / `to` / `alpha_before`）。**不写记忆正文与用户原文**。

**错误码表** `ERROR_CODES`（`:35-120`）每个码都带 `event` / `level` / `message` / `impact` / `action`，**只增不减**（旧日志行靠码路由，改码会让记录失去解释）；未登记的码带 `unknown_code: true` 落盘。`test/log.test.mjs` 遍历断言每个码都带说明。

| code | level | 场景 |
|---|---|---|
| `RECOVERY_FAILED` | error | resume / 事件派发 / dispose 抛错 |
| `EPISODE_REATTACH_FAILED` | error | 重载后挂回 episode 失败 |
| `MEMORY_WRITE_FAILED` | error | 写 memory 单次尝试失败（`data.attempt`） |
| `EPISODE_WRITE_FAILED` | error | 建 episode 失败 |
| `MEMORY_PENDING` | warn | 两次都失败进 pending，或 flush 后仍有剩余 |
| `JOURNAL_APPEND_FAILED` | warn | journal 追加失败 |
| `BLOCK_READ_FAILED` | warn | 读记忆区失败（按空内容继续） |
| `EPISODE_EMPTY` | warn | 没有可归属成员、也没有进行中的回合，拒绝建 episode |
| `SUBAGENT_NOTICE_SKIPPED` | warn | 子代理的记忆区只读说明段没挂上 |
| `SUBAGENT_RESTRICT_SKIPPED` | warn | 子代理的 `restrict` / `guard` 没挂上，只剩工具内早退 |
| `LOG_WRITE_FAILED` | warn | 日志自身写失败（限频） |

状态码 `STATE_CODES`：`capacity_changed` / `reindexed` / `evict_run`。关键状态落盘的事件对应字段：`capacity_changed`（`src/evict.js:48-58`，`from` / `to` / `alpha_before` / `alpha_after` / `g_avg`）、`reindexed`（`src/search.js:81-85`，`rows` / `dims` / `durationMs`）、`evict_run`（`src/evict.js:132-144`，`n` / `eligible` / `planned` / `deleted` 条数 / `entries` / `alpha` / `kind`）。

**轮转与保留**：文件名按**本地日期** `events-${dayStamp(now)}.jsonl`，每次写入前比较日期串，变了就切文件（`fileFor()`，`:201-209`）。`prune()` 扫同前缀的 `.jsonl`，`mtimeMs < now - retainDays * 86400000` 就删（`RETAIN_DAYS = 14`，`:21`、`:339-360`）；`maintenance.jsonl` / `plugin.log` 不在前缀内，永不被清理。激活时调一次，删掉的数量写进 `plugin_ready.pruned`（`index.js:80`、`:200`）。

**排查入口**：`memory_stats.recentErrors` 取本次激活最近 5 条（环形缓冲上限 20，`:247-261`），每条只带 `ts` / `code` / `event` / `step` / `impact` / `action` / `level`，**不含 error 原文**；`errorCounts` 按 `code`（无 code 时按 `event`）聚合计数（`src/tools.js:414-415`）。两者**只算本次激活**，重载清零，历史全量在 `events-*.jsonl`。

---

## 七、文件、迁移与版本守卫

### 7.1 落盘文件

| 文件 | 何时写 | 内容 | 轮转 |
|---|---|---|---|
| `<dataDir>/engram.db` | 采集与工具调用 | SQLite 主库（WAL，伴随 `-wal` / `-shm`） | — |
| `<dataDir>/memory.md` | `memory_note` 的 write / append | 记忆区原文（可用 `memoryBlockPath` 改位置） | — |
| `<dataDir>/journal/YYYY-MM-DD[-N].md` | 每次 `saveExplicit()` 建 episode 前 | 带时间戳的原文归档 | 按单文件大小换分片 |
| `<dataDir>/log/maintenance.jsonl` | 每次非首写淘汰 | 一行一条 JSON 审计（字段见四） | **无** |
| `<dataDir>/log/plugin.log` | 每次插件激活 | 一行：ISO 时间 + 4 个数值配置 + `resume scanned=N` + `resumeLog` 全量 | **无** |
| `<dataDir>/log/events-YYYY-MM-DD.jsonl` | 每次日志事件 | 一行一个结构化 JSON（字段见六） | 按天轮转 + 14 天保留 |

`plugin.log` 只记 `capacity` / `budget` / `journalMax` / `dims` 四个数值，不写数据路径、不写记忆正文（`index.js:127-136`）。

**journal**（`src/journal.js`）：位置 `<dataDir>/journal/`，单分片上限 `journalMaxBytes`（默认 1 MiB）。当天 `YYYY-MM-DD.md`，超阈值依次 `-2.md`、`-3.md`…，最多到 `-999`（`:21-29`），日期取**块起点**的本地日期。分片规则是**写入前**看目标文件当前大小，`>= maxBytes` 就换下一片——**单次追加可让当前分片略超阈值**，这是阈值不是硬上限。块格式是「`## <起> – <止> · session <id> · <project|global> · trigger=<trigger>` + 正文 + 分隔线」（`:34-36`）；正文是本段已落盘的 memory 原文，原文已回收时用「标题 + （原文已回收）」占位，`explicit_save` 额外把当前缓冲的转录接在后面（`writeJournal()`，`src/capture.js:389-410`）。journal **不是读取接口**：只有 `append`，没有回读路径。

### 7.2 版本守卫（`src/db.js`）

`SCHEMA_VERSION = 4`（`src/db.js:22`）。`Store` 构造函数**不会**替老库升级：

| 库里 `user_version` | 行为 |
|---|---|
| 等于 4 | 正常打开，文件不动（`src/db.js:182`） |
| 0（新文件） | 刚按当前形状建好 → 盖章 4（`:185-188`） |
| < 4 | **关闭连接并抛错**，消息里给出 `node scripts/migrate-v4.mjs --db <path>`，并提示 v1/v2 要先跑 v2、v3，**文件不动**（`:194-204`） |
| > 4 | **关闭连接并抛错**，提示升级插件，**文件不动**（`:205-210`） |

三个分支必须显式写开：「等于」这一支不能落到收尾的无条件 `throw`，否则插件重启到一个刚迁移好的库时会自己把正常库拒掉。`test/db-schema.test.mjs` 有一条用例建库 → 写入 → close → **重新 new Store** → 断言不抛错、读得回来、`user_version` 不变、第三次打开也成立。

### 7.3 三个迁移脚本

**`scripts/migrate-v2.mjs`（v1 → v2）**：一次性脚本，人工确认后执行，不挂在激活里。按 SQLite 文档的 12 步重建 `episodes`（改 CHECK 只能重建）。前置检查 `integrity_check` 必须 ok、`user_version` 比脚本新则拒绝；幂等判断看「`episodes` 已是三值 CHECK + 无旧 trigger 值 + 有 `episodes.conclusion`」，**故意不查 `memories.conclusion`**（否则会把 v3 库误判成未迁移）；备份到数据库同级的 `backup\engram-<YYYYMMDDHHmmss>.db`（含 `-wal` / `-shm`），`--no-backup` 可跳过；事务里先 `PRAGMA foreign_keys=OFF`，再建 `episodes_new` → 拷数据（`idle_1h` / `session_end` 映射成 `explicit_save`，原值写进 `trigger_note`）→ `DROP` → `RENAME` → 重建 3 个索引 → `user_version=2` → `COMMIT`；后置校验两表条数、10 个抽样 id、`foreign_key_check`、`integrity_check`、旧 trigger 归零，任一不过报 `verification-failed` 并打印回滚命令。`memories` 在这版**不动**。`--dry-run` 只跑前置校验与幂等判断，不写任何东西。

**`scripts/migrate-v3.mjs`（v2 → v3）**做三件事：重建 `memories`（去掉 `conclusion` 列）、把 `episodes.conclusion` 清成 `NULL`（旧值是程序猜的，不留冒充模型写的数据；v1 库先补这一列）、`user_version = 3`。指向一个 v4 库时它报 `already-migrated` 退 0（v4 只会在 v3 之后出现，不是「未来版本」）。

**最容易翻车的点**：`episode_memory.memory_id` 是 `REFERENCES memories(id) ON DELETE CASCADE`，`PRAGMA foreign_keys = ON` 时 `DROP TABLE memories` 会**级联删掉 `episode_memory` 全部行**。所以脚本**事务外**先 `PRAGMA foreign_keys = OFF`（`:259`），事务里重建与清空（`:263-285`），`finally` 里恢复 ON（`:297`），后置检查**比对 `episode_memory` 前后行数**连同表条数、抽样 id、`fk` 违规、`integrity_check`、`user_version`、4 个 memory 索引（`:321-340`），任一不等判 `verification-failed` 并打印恢复命令。没有这条检查，级联丢失在「条数对、integrity ok、外键 0 违规」里查不出来。其余行为：参数 `--db` / `--dry-run` / `--no-backup` / `--help`；退出码 0 = 已迁移 / 已是 v3 / dry-run OK，1 = 拒绝或失败；`user_version` 比脚本新**先于**幂等判断拒绝（否则新版库会被误判成已迁移）；没有 `memories` 表报 `skipped`，交给 `src/db.js` 按当前形状建库；事务内异常 `ROLLBACK` 并退出 1，`user_version` 不动。

**`scripts/migrate-v4.mjs`（v3 → v4）**把 `memories.summary` 改名为 `user_text`：重建 `memories`（12 步）、**转换存量值**、`user_version = 4`。转换规则在 `convertSummary()`（`scripts/migrate-v4.mjs:114-121`）：

| 旧 summary 形态 | 迁移后 |
|---|---|
| 含 `；流程：` | 只取它之前的部分，再去掉 `（运行 N 条命令）` / `（修改 N 个文件）` 两个统计后缀 |
| 不含 `；流程：` | 原样搬运（同样去统计后缀） |
| 以 `执行 N 次工具调用` 开头 | **`NULL`** ——当时没有用户原话；报告里计入 `tool-only` |

统计后缀常被包在**同一对括号**里（`（运行 5 条命令，修改 3 个文件）`），所以每个模式各自吃掉后缀后的分隔符（`）` 或 `，`）、左括号可选，才能一次 `replace` 清干净（`scripts/migrate-v4.mjs:94-102`）。

**migrate-v4 的行为**：默认就是 **dry-run**，写库必须显式 `--apply`（`--dry-run` 是同一件事的显式写法）；dry-run 会报出 `conversion` 的 `text` / `whole` / `tool-only` 三个计数与备份将落到哪；`--apply` 先在数据库同级写 `backup/memory-<YYYYMMDD-HHmmss>.db`（含 `-wal` / `-shm`）；版本 `> 4` 拒绝，`< 3` 或没有 `summary` 列拒绝并提示先跑 v2、v3；已是 v4 报 `already-v4` 退 0；post-check 比对表条数、抽样 id、**`episode_memory` 前后行数**、`foreign_key_check`、`integrity_check`、`user_version` 与 4 个索引，任一不等判 `verification-failed`。事务内异常 `ROLLBACK`，文件保持迁移前的 v3 形状（已实测）。

**三个脚本都不要**在 Host 运行中对着真库跑：先停插件、在副本上 dry-run、再对真库跑；回滚是用 `backup` 目录下的备份整体覆盖（`migrate-v4.mjs` 的头注释写了回滚命令）。v1 库不能跳过 v2 直接跑 v3/v4——`trigger` 的 CHECK 收窄是 v2 的职责。

---

## 八、测试基线

**跑法**：逐文件跑（`node test\<file>.test.mjs`），不要用 `node --test test/`——本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM）。`package.json` 的 `scripts.test` 就是 `node --test test/`，在本机不可用。`capture.test.mjs` 的 stderr 里出现 `disk full` 是**故意模拟**写失败。

**18 个文件 / 236 条，2026-12-14 逐文件实测全绿**（block 17 / capture-source 12 / capture 26 / db-schema 15 / db 10 / empty-episode 10 / evict 15 / log 16 / migrate-v3 6 / migrate-v4 8 / modules 10 / note-tool 25 / rank 6 / search 15 / source 8 / summarize 14 / tools 17 / vector 6）。无 `describe`、无 `skip`、无 `only`。

| 文件 | 覆盖什么 |
|---|---|
| `block` / `note-tool` | 码点计数与原子写、空串删文件、截断说明、read/write/append、上限拒绝、子代理只读、参数错误码、`defineTool` 形状；**用真 `SystemPrompt.assemble()` 验每步现读与组装时截断** |
| `capture` / `empty-episode` | 回合落盘与失败标记、save 关联、子代理两态、写失败重试、journal 顺序、dispose 保底不建 episode、resume 三态、**800 字原话原样落库（无省略号、不拼流程）**、子代理原话原样存、`bytes` 按 `user_text` 计；`NO_CONTEXT`、`EPISODE_EMPTY`、进行中回合仍可建、原文被回收仍可建 |
| `db` / `db-schema` | 计数与字节、唯一约束、trim、级联、候选排序、`evictableCount`、hits 上限、meta 往返；三值 CHECK、`user_version = 4`、四表八索引、PRAGMA、重开 v4 库不抛错、老库与未来版本被拒且不被回写 |
| `evict` | 首写、α 缓存、`floor(α·N)`、两阶段、episode 级联、容量重算、保护期、审计字段、grace 0 |
| `source` / `capture-source` | 判据只读 `source`：`kind === 'agent-message'` 或 `form === 'relay'` 命中（`subagent-settled` 不算），其余（含无 source、`user`/`retry`/`time-context`/未知 kind）都不命中；标签优先 agent 名、回退 kind；原先被丢弃的 kind 现在都入库；转发回合标题 `子代理：<标签>（第 n 轮）` 且 n 按会话递增；`user_text` 取第一条转发消息逐字；子代理**会话**仍不进库，`includeSubagents=true` 时入库并走同一标题 |
| `log` | 字段齐全、码表遍历、未知码不丢、短标签、跨日与 14 天清理、降级与 60 秒限频、环形缓冲与计数 |
| `migrate-v3` | `episode_memory` 行数前后一致与逐行比对、结论全清、幂等、dry-run 不写、无表跳过、未来版本拒绝、v3 库跑 migrate-v2 退 0 |
| `migrate-v4` | `convertSummary()` 三种规则、v3 → v4 链接逐行不变、`user_text` 等于 `；流程：` 前那段且后缀已去、默认 dry-run 不写不备份、`--apply` 留备份且备份是 v3 形状、幂等 `already-v4`、v2 库被拒、无表跳过、v4 库跑 migrate-v3 不误伤 |
| `modules` / `rank` / `vector` | 模块可加载、config 夹紧、Config 与 DEFAULTS 防漂移、volatile 分组、默认数据目录；BM25 中文两字、allowed 集合、RRF、token 估算、预算至少 1 条；分词、hash 稳定、量化保方向、空文本不出 NaN |
| `search` / `summarize` / `tools` | episodes 优先与 memory 补位、limit 名额、project 含全局、索引不含原文、维度变更重编码、兜底阈值、召回去重边界、结论可检索、memory 行经 `user_text` 进索引；`extractUserText` 完整不截断与无用户消息返回空、`summarizeTurn` 不再产 `summary`、错误转 note、`capText`、`mergeEpisode`；`capUserText` 无标记截断、卡片与 `memory_open` 都按 `userTextMaxChars` 截断而库里是全量、配置页字段位置、`memory_stats` 字段、缺必填参数被拒、`conclusion` 参数、三段系统提示、子代理 `memory_note` 守卫 |

**测试没覆盖到的**：`includeSubagents = true` 时子代理的**自动采集**路径（只有 `saveExplicit` 两态有用例）；`resumeLog` 的各 reason 分支只有三个间接覆盖；`client.js`（配置页）没有测试；journal 分片切换到 `-2.md` 及以后没有用例。

**改代码时要守的**：

1. **配置双源**：加字段同时改 `src/config.js` 的 `DEFAULTS` 与 `src/schema.js` 的 `Config`，`test/modules.test.mjs` 会拦住漂移。
2. **volatile 与配置页同步**：能被在线调的字段加 `.volatile()`，同时在 `client.js` 的 `FIELDS` 里加一项（当前 11 项，与 volatile 字段一一对应）。
3. **表单不是 Host 生成的**：`index.js:103-109` 已 `settings.configure({ auto: false })`，配置卡片完全由 `client.js` 注册。
4. **peer 只在 linked 目录生效**：`@deepseek-ai/*` 靠 `package.json` 的 3 条 `peerDependencies` 映射到运行时那份；改成 `dependencies` 会落物理副本且缺 peer。
5. **提示词只改 `src/prompt.js`**，段的注册在 `src/tools.js`。**日志码只增不减**，加码必须同时补 `message` / `impact` / `action` / `level` / `event`。
6. **`src/journal.js` 的 `maxBytes` 默认值（512 MiB）是死值**：`index.js:90` 总是传 `config.journalMaxBytes`。
7. **运行版是仓库外覆盖**：改完工作副本要显式同步到运行版目录再重载，那里没有 git 历史。

---

## 九、已知限制

1. **没有删除或修改接口**：工具面只有五个工具，`memory_note` 改的是记忆区文件不是库。写进去的噪声只能靠淘汰消化。
2. **`memory_open` 读不到完整工具输出**：capture 时按 400/800 规则截断，整体再受 `detailMaxChars` 截断。
3. **保护期内库可超容量**：所有条目都在 `evictGraceDays` 内时本次不淘汰，`memory_stats.evictableEntries` 为 0 属正常。
4. **召回 token 预算至少保留 1 条**：单条卡片可能超过 `recallTokenBudget`。
5. **episode 阶段容易占满名额**：`limit` 是两类合计，episode 命中多时 memory 阶段不执行，孤儿 memory 可能召回不到（当前配额设计，不是 bug）。
6. **日志无法按请求串链路**：没有 `requestId`，只能按 `session_id` 短标签串会话。
7. **pending 只存在内存**：插件卸载时 flush 一次，进程被杀则这段丢失。
8. **卡片上的 `hits` 是索引载入时的快照**：自增只落库、不回写索引，所以显示偏旧；淘汰排序读库里的真实计数，不受影响。
9. **`episodes.trigger` 的 CHECK 仍允许三个值**：代码只写 `explicit_save`，另两个值为存量行保留，没有单独迁移去收窄。
10. **`memory_stats` 的 `recentErrors` / `errorCounts` / `resume` 只算本次激活**：重载清零，历史看 `log/events-*.jsonl`。
11. **不调 `memory_save` 就没有 episode**：自动链路只产 memory；想要可检索的任务摘要，必须显式保存一次。
12. **一次写入是「一段缓冲」而不是「一个回合」**：`turn/start` 缓冲非空与 `session/disposed` 两个保底入口会把未结束的回合也落成 memory，段落边界与回合边界不总重合。
13. **只检索摘要字段**，不做原文全文检索（FTS5 trigram 对 2 字中文失效，未接入）；哈希向量无语义泛化力，陌生改写靠 BM25 兜底。
14. **单条 `hits` 到 2147483647 后不再增长**（不回绕），此后它在淘汰序列里永远排最后。
15. **pending 队列只在内存**：写入失败进 `state.pending` 并在后续事件/关闭时重试，插件卸载仍未写成的那部分丢失，日志打 `MEMORY_PENDING` 的 `remaining`。
