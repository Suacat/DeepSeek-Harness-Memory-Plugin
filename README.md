# dsh-memory · 了解这个项目

> 速览与当前状态看 [GUIDE.md](GUIDE.md)。本文件是**设计源**：五个工具的用法、记忆区、安装、配置、排错、依赖与测试环境、实现要求。
> 代码现状（数据模型、DDL、采集、检索、淘汰、系统提示与记忆区、日志、迁移与版本守卫、测试基线、已知限制）看 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)。
>
> 版本：1.0.0 · 已安装于 `desktop` profile；单测 **17 文件 230 条**（2026-12-14 逐文件实测全绿）。profile 指向 `C:\Users\13456\Documents\deepseek-harness-plugins\dsh-memory`，本目录 `projects\dsh-memory` 是工作副本。
> 数据目录：由 `DSH_HOME` 解析为 `%DSH_HOME%\engram`，未设时为 `~/.dsh/engram`（§4.1）；数据库 `engram.db`（SQLite，WAL）。
> 依赖：无第三方普通运行时依赖，但有 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 两个 peer，必须与当前运行时版本对齐（`>=0.2.2-rc.1`，见 §5）。持久化只用 Node 内置 `node:sqlite` / `node:fs` / `node:crypto`，不联网，无删除接口。

---

## 1. 操作清单

模型可见的工具共 5 个，全部注册在 Host 全局层（`src/tools.js` 的 `registerTools()`，由 `index.js:182` 挂载）：

| 工具 | 作用 | 写库 | 会触发 α 淘汰 | 幂等 |
|---|---|---|---|---|
| `memory_save` | 记录刚完成的任务（成功或失败） | ✅ 写 1 条 `episodes` | ✅ 走写入门 | 否（每调用一次一条） |
| `memory_recall` | 检索记忆，**先返回摘要**（episodes），不够再补 memories | ✅ 只更新被返回卡片的 `hits` / `last_hit_at` | ❌ | — |
| `memory_open` | 按 id 取回原文 | ✅ 只更新 `hits` / `last_hit_at` | ❌ | — |
| `memory_stats` | 只读查看容量、计数器、淘汰状态、恢复与错误 | ❌ | ❌ | — |
| `memory_note` | 读写**记忆区** `memory.md`（read / write / append） | ❌（写的是文件，不是库） | ❌ | `read` 幂等；`write` 整体覆盖 |

除模型显式调用外，还有**自动写入**（不需要模型调用，`src/capture.js`）：

| 触发 | 写入 | 代码 |
|---|---|---|
| 回合结束（`turn/end`） | 1 条 `memories`（规则摘要 + 原文） | `src/capture.js:145-152` |
| 回合开始且缓冲区非空（`turn/start`）——**中断/重载保底** | 同上 | `src/capture.js:138` |
| 会话销毁（`session/disposed`）——**中断/重载保底** | 先补写进行中的回合，再结段 | `src/capture.js:161-171` |

**自动写入只落 `memories`，不建 episode。episode 的唯一来源是 `memory_save`（`trigger=explicit_save`）；没有任何自动触发器。**
三条结段入口都只写 `memories`：`turn/end` 是主路径，`turn/start`（缓冲非空）与 `session/disposed` 是保底。历史上那种「机器触发自动建 episode」的路径一条都不剩——`turn/end` 落 memory 之后不存在任何再去建 episode 的代码。库里已有的历史行不动，见 [IMPLEMENTATION 二](docs/IMPLEMENTATION.md)。

> **「中断/重载保底」是正式设计，不是 bug。** 结段（把缓冲里的回合落成 memory）有三条入口：正常路径是 `turn/end`；另外两条是保底——`turn/start` 到达时若缓冲非空（说明上一回合没收到 `turn/end`：中断、崩溃、进程被杀），以及 `session/disposed`。这样「半截回合」也能落盘，重载后不会凭空丢一段。
>
>
> **一次写入 ≠ 一个回合**：写的是当时缓冲里的全部事件，所以一次写入可能覆盖不足一个回合，也可能覆盖多个回合（中间缺 `turn/end` 时）。

**没有删除/修改接口**：工具面没有 `memory_delete` / `memory_update` / `memory_clear`。

> α 淘汰（写入门）只处理 `evictGraceDays`（默认 7 天）**之外**的条目：保护期内的 episode/memory 既不回收原文，也不删行。候选排序 `hits ASC, at ASC, id ASC`。首次写入只做初始化、不淘汰任何东西。详见 [IMPLEMENTATION 四](docs/IMPLEMENTATION.md)。

### 子代理：两层限制

子代理**不许写记忆**，用两层拦住：

| 层 | 在哪 | 效果 |
|---|---|---|
| ① 工具不可见 | `index.js` 的 `agent/created` 监听里，对 `origin === 'subagent'` 的 agent 调 `agent.ctx.tools.restrict({ deny: ['memory_save'] })` | 子代理的模型**根本看不到** `memory_save`，连尝试的机会都没有 |
| ② 工具内早退 | `src/tools.js:209-219` 的 `capture.skipsSubagent(session)` 分支 | 即便层①没挂上（宿主旧版本、或拿不到 `agent.ctx`），调用也会被挡下并返回 `{ok:true, skipped:true, reason:'subagent'}` |

**`restrict` 必须用 `agent.ctx`**：挂在插件全局 `ctx` 上会直接抛「a context-global restriction would mask every agent」——那是异常不是警告。层②是兜底，层①挂了会在日志里记 `subagent_tools_restricted`，没挂会记 `SUBAGENT_RESTRICT_SKIPPED`（降级不抛错）。

> 这里**不看** `includeSubagents`：那个开关管的是「子代理的回合要不要被采集」，不是「子代理能不能建 episode」。详见 [IMPLEMENTATION 五](docs/IMPLEMENTATION.md)。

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
| `conclusion` | string | | **产出了什么**（≤200 字）：提交号、改了哪些文件、跑通的命令、失败原因。写结果不写过程（过程在 `steps`）。**没传 / 空串 / 纯空白 → `NULL`** |
| `tags` | string[] | | 标签，如工具名/子系统名；空串与非字符串会被过滤 |
| `detail` | string | | 需要原样保留的长内容（关键报错、命令输出、决策理由）；不传则用本回合对话原文 |

参数定义：`src/tools.js:153-273`。

**返回**

| 字段 | 说明 |
|---|---|
| `ok` | `true` 表示写成功；`false` 表示没写成（见下方 `code`）。**`ok:false` 是合法返回，不是只有抛错这一种失败** |
| `skipped` | **只在跳过时出现**：子代理且 `includeSubagents=false` 时为 `true` |
| `reason` | 同上的 `skipped` 伴生字段，值为 `subagent` |
| `episodeId` | 新建的「总结触发」行 id（`ep_` 前缀）；跳过或没内容时为 `null` |
| `memoryIds` | 本次**同时关联**的已落盘记忆 id 列表。本回合自己的记忆要等回合结束才写入，所以通常是 `[]` |
| `store.entries` / `store.bytes` / `store.capacity` | 当前条目数 / 占用字节 / 容量 L |
| `code` | **只在没写成时出现**：`NO_CONTEXT`（会话里没有可归属的已落盘记录，也没有进行中的回合）或 `EPISODE_WRITE_FAILED`（写库失败，详情见日志）。此时 `ok:false`，不抛错 |
| `message` | 与 `code` 配套的人话说明 |

返回结构：`src/tools.js:266-271`（正常）、`:210-218`（跳过）、`:252-264`（失败）。

**行为**

1. 把本会话中尚未被任何 episode 覆盖的 `memories` 归拢为本段的「范围」（`src/capture.js:349-350`）；
2. **先**把这些原文按时间戳追加进 `journal/YYYY-MM-DD.md`，再建 episode（`:369` 早于 `:371`）；
3. 写 1 条 `episodes`（`trigger='explicit_save'`），并建立 `episode_memory` 关联；
4. 若传了 `detail`，它会追加到**本回合**那条 memory 的原文末尾（标记 `## 补充说明（memory_save）`，`:222`）；
5. 本回合结束时，那条 memory 会自动关联到本回合内创建的所有 episode（`src/capture.js:286-290`）；
6. 子代理时直接返回 `{ok:true, skipped:true, reason:"subagent"}`，**不写任何行**，不执行 1–5（`src/tools.js:209-219`；`includeSubagents=true` 也一样，那个开关只管采集）。

> **没有内容就不建 episode**：`saveExplicit()` 在「没有可归属的已落盘记忆」**并且**「缓冲里也没有进行中的回合」时拒绝，返回 `reason: 'NO_CONTEXT'`；工具层据此返回 `{ok:false, code:'NO_CONTEXT'}`，并记一条 `EPISODE_EMPTY` 告警。
> 只看「有没有成员」，**不看原文是否还在**——原文被空间策略回收（`content_state='trimmed'`）的 memory 仍然算成员，摘要还在就有价值。
> 另外：**进行中的回合不算空**。当前回合要等 `turn/end` 才落盘、再回挂到本回合的 episode，所以在回合中途 `memory_save` 时 `memoryIds` 是 `[]`，但 episode 会正常创建。

---

### 2.2 `memory_recall`

**用途**：找记忆。先搜「总结触发」条目（episodes），再用「原文+摘要」条目（memories）补足；只回摘要，要原文再用 `memory_open`。

**参数**（`src/tools.js:280-300`）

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
| `items[].user_text` | 该回合的完整用户原话，按 `userTextMaxChars` 截断（超限直接砍、不加标记）；**只有 `source=memory` 的卡片带这个字段** |
| `items[].project` | 项目名，全局记忆为 `null` |
| `items[].hits` | 该条在索引载入时（激活后新写入的行则为写入时）的累计召回/打开次数；之后的自增只落库、不回写卡片。**只计返回给模型的那些**：被 token 预算截断掉的不加 |
| `items[].memoryIds` | 仅 `source=memory` 时出现 |
| `total` | `limit` 截断后、预算截断前的候选数；预算截断时可能大于 `items.length` |
| `hint` | 提示语：无结果 / 被 token 预算截断 / 可继续 open |

字段定义：`src/tools.js:422-436`；`total` 与 `hint`：`:323-333`。

**行为**

- 打分 = `RRF(BM25, 余弦)` × 时间衰减。词法走 JS 侧 BM25（自实现中文二元组/三元组，未用 SQLite FTS5 trigram），向量是 384 维本地哈希向量（int8）。公式与参数见 [IMPLEMENTATION 三](docs/IMPLEMENTATION.md)。
- `limit` 是**两类合计**：episodes 先占名额，剩余给 memories；被已返回 episode 覆盖的 memories 不重复出现（`src/search.js:192-207`）。
- `project` 过滤**会保留** `project IS NULL` 的全局记忆（`src/search.js:147`）。
- 单次总预算 `recallTokenBudget`（默认 5200 token，按 CJK 每字 1、其它每 4 字符 1 估算，不是 BPE 计数），超出截断并在 `hint` 说明；**至少保留 1 条**，因此单条可能超过预算（`src/rank.js:97-107`）。
- **只有真正返回的卡片**才 `hits += 1`（落盘，上限 2147483647）；被 token 预算截断掉的不计（`src/tools.js:319-321`）。卡片里的 `hits` 取自内存索引的载入时快照，不随后续召回更新（淘汰排序读库里的真实计数，所以排序不受影响）。

---

### 2.3 `memory_open`

**用途**：按 id 取原文。传 episode id 会自动展开成它覆盖的所有 memory。

**参数**（`src/tools.js:339-347`）

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `ids` | string[] | ✅ | `memory_recall` 返回的 id；`ep_` 会展开。非字符串元素被静默跳过 |
| `maxChars` | integer | | 每条上限，默认 8000；最小 200（更小的值被抬到 200），非数字按 8000 |

**返回**（`src/tools.js:438-451`）

| 字段 | 说明 |
|---|---|
| `items[].id` | memory id |
| `items[].kind` | 恒为 `memory` |
| `items[].title` / `time` / `user_text` | 标题、结束时间、用户原话（按 `userTextMaxChars` 截断） |
| `items[].body` | 带时间戳的原文。段落标签有五种：`用户` / `助手` / `工具 <name>` / `结果` / `结果（失败）`，形如 `## 2026-11-04 15:58:13 用户`（`src/summarize.js:109-136`） |
| `items[].truncated` | 是否被 `maxChars` 截断（截断后末尾追加「…（截断，共 N 字符）」） |
| `items[].detailState` | `full` / `trimmed`（原文已被空间策略回收）/ `never` |
| `missing[]` | 查不到的 id（`ep_` 不存在、或 memory id 不存在） |

**行为**：返回的 memory 会 `hits += 1` 并更新 `last_hit_at`（`src/tools.js:373` → `src/db.js:414-420`）；`detailState='trimmed'` 时只有摘要、没有原文，属正常淘汰结果。

> `body` 里的工具结果在 **capture 时**已按 400/800 字符规则截断（`src/summarize.js:126-129`），所以长工具输出从这里只能看到头尾两段。当前没有完整工具输出的读取入口。

---

### 2.4 `memory_stats`

**用途**：只读查看容量与淘汰状态，排查用。

**参数**：无（`{}`）。

**返回**（`src/tools.js:392-417`）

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
| `recentErrors[]` | **本次激活最近 5 条**错误/告警，每条含 `ts/code/event/step/impact/action/level`；只看这一项就知道坏在哪、影响什么、怎么办（见 §8） |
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
  src/*.js              17 个模块（db.js、capture.js、search.js、log.js、block.js、note-tool.js、tools.js 等）
  locale/{en,zh}.json   Plugin Manager 里显示的名称与描述
  icon.svg              图标
  scripts/migrate-v2.mjs  迁移脚本（v1 → v2，改 trigger CHECK + 加 episodes.conclusion，人工确认后执行）
  scripts/migrate-v3.mjs  迁移脚本（v2 → v3，重建 memories 去 conclusion 列）
  scripts/migrate-v4.mjs  迁移脚本（v3 → v4，memories.summary 改名 user_text，默认 dry-run，--apply 才写）
  test/*.test.mjs       17 个测试文件、230 条用例（只用于本地测试，Host 不加载）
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

> 若激活时报 `ERR_MODULE_NOT_FOUND`，先看 `package.json` 的 `peerDependencies` 是否列了该包——没声明 peer 的导入不走 linked-root 映射，直接失败。

### 3.3 升级、重载与卸载

- **改代码后**：只改 `projects\dsh-memory` 不会影响运行版。确认改动后把它显式同步到 `Documents\deepseek-harness-plugins\dsh-memory`（覆盖，不是 commit），再 `set_plugin { target: "include:dsh-memory", enabled: false }` → `true`。
- **重载**：同一路径再 `install_bundle` 会返回 `already-installed`，用上面的行级开关重载即可；`apply()` 每次重载都会重建索引、重算 α、跑 resume（不再有空闲重算，见 §1）。
- **改配置后**：同样需要重载或重启，再用 `memory_stats` 核对 `capacity`、`recallTokenBudget`、`journalMaxBytes`。
- **卸载**：`remove_bundle { target: "@local/dsh-memory" }`；数据目录不会自动删除，需要手工删 `engram` 目录。

#### 数据库结构版本与迁移

`src/db.js` 的 `SCHEMA_VERSION` 当前为 **4**：

| 版本 | 变化 |
|---|---|
| v2 | `episodes.trigger` 的 CHECK 收窄为三值（`explicit_save` / `context_pressure` / `max_tokens`）；`episodes` 加 `conclusion TEXT` |
| v3 | **`memories.conclusion` 删除**；`episodes.conclusion` 保留（值由模型经 `memory_save` 写入） |
| v4 | **`memories.summary` 改名为 `user_text`**，改存完整用户原话；存量行只保留 `；流程：` 之前的原话，统计后缀去掉 |

空库从零建出来就是 v4 结构。

### 迁移顺序：v2 → v3 → v4

**v1 库不能跳过 v2 直接跑 v3**——trigger 的 CHECK 收窄是 v2 的职责，v3 不管它；v4 同理，只认 v3 库。

```powershell
# 每个脚本都先 dry-run，再对副本真跑，最后才动真库
& $node scripts\migrate-v2.mjs --db <库> --dry-run
& $node scripts\migrate-v2.mjs --db <库>
& $node scripts\migrate-v3.mjs --db <库> --dry-run
& $node scripts\migrate-v3.mjs --db <库>
# v4 默认就是 dry-run，确认后再加 --apply
& $node scripts\migrate-v4.mjs --db <库>
& $node scripts\migrate-v4.mjs --db <库> --apply
```

四个脚本都支持 `--dry-run` 与 `--no-backup`（跳过备份，不建议），都会先在数据库同级的 `backup\` 留一份备份，都带事务与前后校验、都可重复执行（已迁移则跳过）。`migrate-v4.mjs` 的默认行为就是 dry-run，写库要显式 `--apply`。

### `migrate-v3.mjs` 做的三件事

| # | 动作 | 说明 |
|---|---|---|
| 1 | **重建 `memories`**（12 步） | 去掉 `conclusion` 列 |
| 2 | `episodes.conclusion` 清成 `NULL` | 旧值是程序猜的，不冒充模型写的；v1 库还要先补这一列 |
| 3 | `PRAGMA user_version = 3` | |

> **最容易翻车的地方**：`episode_memory.memory_id` 有 `REFERENCES memories(id) ON DELETE CASCADE`。`PRAGMA foreign_keys = ON` 时 `DROP TABLE memories` 会**级联删掉 `episode_memory` 的全部行**。所以脚本在事务外先 `foreign_keys = OFF`、结束再 `ON`，并且后置检查会比对 `episode_memory` 的前后行数，不等就判失败并提示用备份恢复。

### 版本守卫

`Store` 构造函数**不会**替老库升级：

| 库里 `user_version` | 行为 |
|---|---|
| 等于 4 | 正常打开，文件不动 |
| 0（新文件） | 按当前形状建表并盖章 |
| < 4 | **抛错**，提示先跑 `migrate-v4.mjs`（v1/v2 还要先跑 v2、v3），文件不动 |
| > 4 | **抛错**，提示升级插件，文件不动 |

「等于」这一支必须显式写开：先做插入、再看版本号而不处理「已是当前版本」时，插件重启到刚迁移好的库会自己把正常库拒掉。**运行库请先停插件再执行迁移**，回滚方式是用数据库同级的 `backup` 目录下的备份整体覆盖。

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

`dataDir` 默认空串，解析顺序：设了 `DSH_HOME` → `%DSH_HOME%\engram`；没设 → `~/.dsh/engram`（`src/config.js:60-63`、`index.js:70`）。本机 `DSH_HOME` 即 `C:\Users\13456\.dsh`，数据在 `C:\Users\13456\.dsh\engram\`：`engram.db`（+ 运行期 `-wal`/`-shm`）、`journal\YYYY-MM-DD[-N].md`（内部归档，不是读取接口）、`log\maintenance.jsonl`（淘汰审计，一行一条 JSON）、`log\plugin.log`（每次激活一行）、`memory.md`（记忆区）、`log\events-YYYY-MM-DD.jsonl`（结构化日志，按天轮转、保留 14 天）。`maintenance.jsonl` 与 `plugin.log` 只追加、不轮转。

`dataDir` 默认是**空串**，`defaultDataDir()` 现算：优先 `DSH_HOME`，其次 `~/.dsh`，再拼 `engram`。本机 `DSH_HOME` 已设，所以两种算法结果相同；设了 `DSH_HOME` 的机器上一律走它。

表结构（四张表 + 8 个索引 + 4 条 PRAGMA + 6 个 meta 键）见 [IMPLEMENTATION 一](docs/IMPLEMENTATION.md)。

### 4.2 配置项（15 个）

| 键 | 默认 | 取值范围（超出被夹紧，不报错） | 说明 |
|---|---|---|---|
| `enabled` | `true` | 布尔 | 总开关；`false` 时 `apply()` 直接返回，不注册任何东西 |
| `dataDir` | `''` | 字符串 | 空串按 §4.1 解析（`DSH_HOME/engram`） |
| `capacityBytes` | `1073741824` | ≥ 1024 | **L**，默认 1 GiB |
| `evictGraceDays` | `7` | 0 – 3650 | 淘汰保护期（天）；`0` = 关闭保护 |
| `embedDims` | `384` | ≥ 32 | 向量维度；变更后激活时全量重编码 |
| `recallLimit` | `5` | ≥ 1 | `memory_recall` 的默认条数（仍受工具侧 20 上限约束） |
| `recallTokenBudget` | `5200` | ≥ 200 | 单次召回 token 预算 |
| `detailMaxChars` | `24000` | ≥ 1000 | 单条 memory 原文上限（字符），超出按头 60% / 尾 40% 保留 |
| `userTextMaxChars` | `500` | ≥ 1 | 返回给模型的 `user_text` 截断上限（字符）；超限直接砍、不加标记，库里仍是全文 |
| `journalMaxBytes` | `1048576` | ≥ 65536 | journal 分片切换阈值（不计入 L）；单次追加可让分片略超 |
| `includeSubagents` | `false` | 布尔 | 是否记录子代理会话；`false` 时自动采集与 `memory_save` 都跳过子代理 |
| `filterSystemInjection` | `true` | 布尔 | 是否过滤整回合都是机器注入的回合（见 §9）；`false` 恢复旧行为（全收） |
| `memoryBlockMaxChars` | `10000` | 数字 | 记忆区的字数上限（按码点算）；`0` 表示不限制（见 §11） |
| `memoryBlockPath` | `''` | 字符串 | 记忆区文件路径；空串表示 `<dataDir>/memory.md`。非 volatile，改后需重载 |
| `recencyBoost` | `0.15` | 0 – 1 | 时间衰减权重 |

默认值原文 `src/config.js`，夹紧规则在 `resolveConfig()`，字段定义与 volatile 标记 `src/schema.js`。

> **未知键静默忽略**：`resolveConfig()` 只取认识的键，profile 里留着别的键（如旧配置的 `gapMinutes: 60`）不报错、也不生效。`DEFAULTS`、`Config`、配置页字段里都没有这些键。

### 4.3 配置页与生效时机

- `src/schema.js` 导出 `Config`（schemastery），提供字段定义、默认值与 `.volatile()` 标记；12 个运行期字段是 volatile（`enabled`、`dataDir`、`memoryBlockPath` 不是）（路径要在加载期解析，改它需要重载）。
- **表单由插件自带的 `client.js` 渲染，不靠 Settings 自动生成**：`index.js:103-109` 显式调用了 `settings.configure({ auto: false })`，Host 不会为这个条目合成设置表单；配置卡片由 `client.js` 在 Plugins 页自己注册（`ctx.configForms.whileServed` → `ctx.slots.inject('plugins.item')`，`client.js:339-343`），字段清单在 `client.js` 的 `FIELDS`（11 项，与 volatile 字段一一对应）。`Config` 的 `.volatile()` 是这套机制的前提——Host 只为 volatile 字段提供在线可写的引用。
- `enabled`、`dataDir`、`memoryBlockPath` **在界面上调不了**，只能改 profile 的 `cordis.patch.yml`。
- 保存的值**在插件重载后生效**（配置在 `apply()` 时读一次）。
- 默认值仍来自 `src/config.js` 的 `DEFAULTS`，`test/modules.test.mjs` 有一条用例校验两者不漂移。

> 关掉 Host 自动合成表单是刻意的：`Config` 负责字段定义、默认值与 volatile 标记，渲染交给 `client.js`。`DEFAULTS` 与 `Config` 不漂移由单测守住。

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

> `@deepseek-ai/dsh-error` 是**运行时** peer：日志用它做错误分类（`HarnessError` 的 `code`）。

- 插件以 `link:` 装进外部目录时，DSH 的 linked-root 解析只把 **`peerDependencies` 里列出的名字**映射到运行时安装的那一份；写成 `dependencies` 会落一份物理副本，反而不走映射。
- **版本规则**：peer 必须覆盖当前运行时。当前运行时为 `0.3.0-rc.1`，本工作副本与运行版的 `dsh-tools` peer 都是 `>=0.2.2-rc.1`，够用；DSH 再升级后两处（运行版、工作副本）一起看，避免新运行时超出 peer 范围。

> **peer 是下界，不是精确版本**：peer 必须**覆盖**当前运行时（`>=0.2.2-rc.1` 覆盖 `0.3.0-rc.1`）。别写精确 pin——那会在运行时每次升级时失效。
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

17 个文件逐个跑（`& $node test\capture.test.mjs` … `& $node test\vector.test.mjs`），退出码都应为 0。**不要用 `node --test test/`**：本机沙箱禁止测试运行器为每个文件 spawn 子进程（EPERM）。`package.json` 里的 `scripts.test` 正是 `node --test test/`，在本机不可用。

用例分布（2026-12-14 逐文件实测，合计 230）：block 17 / capture 26 / db-schema 15 / db 10 / empty-episode 10 / evict 15 / filter 17 / log 16 / migrate-v3 6 / migrate-v4 8 / modules 8 / note-tool 25 / rank 6 / search 15 / summarize 13 / tools 17 / vector 6。`capture.test.mjs` 的 stderr 里出现 `disk full` 是**故意模拟**写失败，属正常。

---

## 6. 排错

| 现象 | 原因 / 处理 |
|---|---|
| 工具不出现 | `plugin_manager { action: "list_plugins" }` 看 `include:dsh-memory` 的 `fiberPhase`；`null` 表示没激活，`set_plugin` 关开一次 |
| 启动报「this database is schema vN, but this build needs v4」 | 库比 build 老：停插件，用工作副本的 `scripts/migrate-v4.mjs`（先 `--dry-run`）迁移；报「newer than this build」则是库比插件新，升级插件而不是改库 |
| 改了配置页没生效 / 配置页没有表单 | 配置在激活时读一次，`set_plugin false → true` 或重启；表单只对声明为 volatile 的字段渲染（[IMPLEMENTATION 五](docs/IMPLEMENTATION.md)） |
| 重载后回合被切成两段 | 插件不持久化「本回合未写完的缓冲」，重载后 `Capture.resume()` 从 `snapshotEvents()` 重放到最后一个 `turn/end`；诊断码（`no-open-turn` / `no-turn-start` / `subagent`）说明有没有接上 |
| `ERR_MODULE_NOT_FOUND` / 兼容性预检拒绝 | 看 `package.json` 的 `peerDependencies` 是否列了该包、版本范围是否覆盖当前运行时；**不要**改成 `dependencies` |
| 召回为空 | 换关键词、放宽 `since`/`until`、或 `scope:"all"`；库为空时先 `memory_save`。注意无关查询会被余弦 0.12 兜底阈值判成空（[IMPLEMENTATION 三](docs/IMPLEMENTATION.md)） |
| 原文显示 `trimmed` | 空间策略已回收原文，摘要仍在（`memory_open` 的 `detailState`） |
| 原文看起来不完整 | 工具结果在 capture 时已按 400/800 规则截断，属设计；当前没有完整输出的读取入口 |
| 数字对不上 | 用 `memory_stats` 看 `capacity` / `capacityAtRecompute` / `alpha` / `gAvg` / `nextEvictCount` / `evictableEntries` / `protectedEntries` / `nextEvictCandidates`，再对照 `log/maintenance.jsonl`（每行含 `cutoff` / `eligible` / `planned`） |
| 最近写入的记忆没被淘汰 | 正常：`evictGraceDays`（默认 7 天）内的条目不进候选；看 `memory_stats.evictableEntries` 是否为 0 |
| 库体积超过 `capacityBytes` | 正常：保护期内的条目不能淘汰，全部在保护期内时本次 `planned=0`。可调小 `evictGraceDays` |
| 改配置后行为没变 | 配置在激活时读取；`set_plugin false → true` 或重启，再用 `memory_stats` 核对 |
| 配置页没有表单 | 该条目必须声明 volatile 字段才会出现表单（[IMPLEMENTATION 五](docs/IMPLEMENTATION.md)）；`enabled`/`dataDir`/`memoryBlockPath` 不在页面上 |
| 向量召回变差 | 检查 `memory_stats.embedDims` 与库内 `meta.embed_dims`；维度变更后激活日志应有 `reindexed N rows` |
| 子代理写不进记忆 | 设计如此：子代理看不到 `memory_save`，即便调到也返回 `skipped:true`，不写库。重载后任务被切成两段也属同类：`resume()` 通常能接上上次的回合，但重载瞬间恰有事件提交时那一小段可能缺失 |
| 改了 `capacityBytes`，`nextEvictCount` 还是 0 | 看 `memory_stats.capacity` 与 `capacityAtRecompute` 是否都等于新值。都对上还是 0，就是条目数不够：`nextEvictCount = floor(alpha × entries)`，要到 `1/alpha` 条才删第一条（5 MiB 约 848 条、9 MiB 约 1526 条） |
| 审计记录里的 `entries` 跟库里总数差一两条 | 口径：审计写的是**本次写入前**的总数（[IMPLEMENTATION 四](docs/IMPLEMENTATION.md)） |

---

## 7. 实现要求（改这个插件必须守的）

1. **配置双源**：加字段要同时改 `src/config.js` 的 `DEFAULTS` 与 `src/schema.js` 的 `Config`，`test/modules.test.mjs` 会拦住漂移。
2. **volatile 与配置页同步**：能被在线调的字段加 `.volatile()`，同时在 `client.js:20-32` 的 `FIELDS` 里加一项（当前 12 项），否则界面上调不到。
3. **表单不由 Host 生成**：`index.js:103-109` 已关自动合成，改配置页只改 `client.js`。
4. **不要加 `dependencies`**：peer 之外再加依赖会落物理副本、缺映射，反而加载不了。
5. **运行版是仓库外覆盖**：改完要显式同步到 `Documents\deepseek-harness-plugins\dsh-memory` 再重载；那里没有 git 历史，只改工作副本也不影响正在使用的记忆库。
6. **`src/schema.js:7-9` 的注释已过时**（说 Host 会把 volatile 字段暴露给 Plugins 页），改那个文件时顺手改注释。其余实现约束见 [IMPLEMENTATION 八](docs/IMPLEMENTATION.md) 与 [GUIDE](GUIDE.md) 的「风险 / 已知问题」。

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

> **为什么级别不各自分文件**：「按级别分文件」和「按天轮转」放在一起会得到一堆 `events-error-YYYY-MM-DD.jsonl`，排查某一时刻发生了什么必须跨文件按时间拼。按天已经足够切分，所以统一写 `events-YYYY-MM-DD.jsonl`，**用 `level` 字段过滤**。取舍写在 [IMPLEMENTATION 六](docs/IMPLEMENTATION.md)。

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

## 9. 采集过滤

DSH 会把若干种机器生成的内容当成普通 `user/message` 送进对话（子代理通知、每步时间采样、checkpoint 摘要、plan 模式切换、goal 轮次、定时提醒等）。这些回合被当成记忆写进去就只是噪声。

### 9.1 判据是 `source.kind`，不是消息正文

官方文档（`reference/subsystems/session`）写明：`user/message` 的 `content` 是原样投影的，**区分来源靠 `source`**。`MessageSource` 是 merge-extensible sum type（`@deepseek-ai/dsh-llm` 的 `MessageSourceMap`），**没有固定全集**，各生产者自己声明 kind。

所以判据是**真人 kind 的白名单**（`src/filter.js` 的 `HUMAN_SOURCE_KINDS`）：

| `source.kind` | 判定 |
|---|---|
| `user` / `retry` | **真人**，照常入库 |
| 其它任何 kind | **注入**，整回合判定时跳过 |

「其它任何 kind」既包括运行版里实测存在的 `subagent` / `time-context` / `runtime-context` / `plan-mode` / `schedule` / `tool-goal` / `latest-reminder` / `repeat-tool-reminder` / `todo-reminder` / `timeline-priority` / `agent-message` / `action-cards` / `user-question-reply` / `user-approval` / `tool-registry` / `ptc-mode`，也包括**将来新增、这个版本还不认识的 kind**。`source` 缺失或 `kind` 缺失同样按注入处理——默认拒绝，新生产者不会因为没人登记就漏进库里。

**不再用任何文本匹配**。原因有二：机器注入的文本是模型生成的，不是百分百固定的，严格前缀匹配会漏；反过来，真人把一段长得像系统通知的文本贴进来时，按文本匹配会**误杀**。现在同样一句话，只要 `source.kind` 是 `user`，就照常入库。

> **子代理通知没有特例**：`subagent` 只是一个普通的不在白名单里的 kind，按上面的规则落进「注入」。代码里没有为它写的分支，文档里也不把它当保留来源。

### 9.2 什么情况才跳过

**整回合**的每条 `user/message` 都是注入才跳过；只要有一条是真人消息，整个回合照常落库（保住上下文）。另有两条既有例外：

- **带非文本内容块的**（图片、文件）一律当真话，不跳过。
- **没有任何文本的**消息不算注入（本来也没有内容可存）。

跳过的回合**不进 memory、不进 episode**，但日志里有一条 `filtered_turn`（info），带 `rule`（形如 `source:<kind>`）、`source_kind`、`turn`、`user_messages`。缓冲照常推进，下一回合不受影响。

### 9.3 怎么关

配置项 `filterSystemInjection`（默认 `true`；配置页叫「过滤系统注入」）。设成 `false` 就恢复旧行为——机器注入回合也照常入库：

```yaml
- id: dsh-memory
  config:
    filterSystemInjection: false
```

改完要 `set_plugin false → true` 重载（§4.3）。

### 9.4 旧量测与现在的判据

`tmp\a-verify\` 副本上的 167/167 命中、0/602 误伤是**旧前缀法**的实测，已经不代表现在的判据，不要拿它当本节的依据。按 `source.kind` 判定后，命中与误伤取决于 DSH 给每条 `user/message` 打什么 kind，而不是文本形态；这一版**没有**重跑真实库回放。

已知的覆盖关系：旧前缀法认的那批文本在运行版里分别来自 `subagent`、`time-context`、`runtime-context`（checkpoint 摘要）、`plan-mode`、`tool-goal`（goal 轮次）、`schedule` 这些 kind，它们都不在 `HUMAN_SOURCE_KINDS` 里，照样会被过滤；而「正文长得像就过滤」这条路径已经没有代码了。

---

## 10. memory 存用户原话

一条 memory 的 `user_text` 是**这一回合用户消息的完整原文**：不截断、不加省略号、不做过程描述。

- 库里存的是全文，800 字的消息就存 800 字。
- 它是检索的主要入口：人拿自己说过的话去搜最自然。
- 子代理的消息照常记录，不按发送者过滤（采集侧只看 `includeSubagents`）。

**模型看到的不是全文**：`memory_recall` 卡片与 `memory_open` 返回的 `user_text` 按配置项 `userTextMaxChars`（默认 500 字）截断——超限直接砍到上限字符数，**不追加任何标记**；未超原样返回。库里始终是全文，截断只发生在出口。

### 10.1 结论不在这里，也不由程序猜

程序**不从工具结果里猜结论**。靠正则抽提交号、路径、退出码有硬伤：会猜错（7 位十六进制不一定是提交号），也会和人自己写的那句对不上。现在结论**只有一条来源**：模型调 `memory_save` 时自己写进 `conclusion` 参数，原样存到 `episodes.conclusion`。详见 §12。

### 10.2 为什么不把结论塞进 user_text

`user_text` 与 `conclusion` 各司其职：

| | `memories.user_text` | `episodes.conclusion` |
|---|---|---|
| 内容 | 用户说了什么（完整原话） | 产出了什么：一句话 |
| 谁写 | 程序原样存 | **模型自己写**，程序不加工 |
| 用途 | 用户原话的检索入口 | 检索的核心命中依据 |

两者都存「结论」才叫重复。现在 `user_text` 只装原话，索引文本里不会重复计数。

---
## 11. 记忆区

记忆区是一份**由人手工维护的 Markdown 文件**，位置在 `<dataDir>/memory.md`。它由独立的系统提示段 **`tool:memory-block`** 注入：该段的 `text` 是回调，**每次组装系统提示都现读一次文件**（并套用字数上限），所以每次请求都会作为系统提示的一段出现在模型面前。它不是数据库里的东西——你随手编辑它，下一步就生效，没有缓存、不用重载。

注入段由 `src/tools.js` 的 `registerBlockSection()` 注册，「每步现读」由 `test/note-tool.test.mjs` 用真 `SystemPrompt.assemble()` 验证（写入后组装结果含该句；外部改写后下一次组装拿到新内容、旧内容消失）。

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

> **两层拦截**：① `index.js` 的 `agent/created` 监听对子代理调 `agent.ctx.tools.guard()`，在注册表层按 `arguments.action` 拒绝 `write` / `append`；② `memory_note` 工具内部再按身份早退一次（`refuseSubagentWrite()`），保证 `guard()` 不可用的宿主也写不进去。`read` 两层都放行。
>
> **为什么不用 `restrict`**：`tools.restrict({deny})` 是**按工具名**屏蔽的。`memory_save` 对子代理整个藏掉，因为「子代理不该保存记忆」是全禁；记忆区是**半禁**（能读不能写），屏蔽 `memory_note` 会连 `read` 一起没掉。所以这一层按动作判断。详见 [IMPLEMENTATION 五](docs/IMPLEMENTATION.md)。

### 11.4 写入是原子的

写入先落到同目录的临时文件，再 `rename` 覆盖目标——读的一方不会看到写了一半的内容。写失败时临时文件会被清掉，原来的记忆区保持不变。

### 11.5 和 `memory_save` 的分工

| 想记的 | 用哪个 |
|---|---|
| 一次任务做了什么、什么结果 | `memory_save`（进库，可检索、会被淘汰） |
| 长期要人随时改的偏好、约定、环境坑 | `memory_note`（记忆区，人可编辑、不会被淘汰） |

---

## 12. 结论存在哪

结论**只存在于 episode 上**，`episodes.conclusion` 一列，由模型调 `memory_save` 时自己写。

### 12.1 怎么产生

```
模型调 memory_save({ action: "...", outcome: "success",
                     conclusion: "提交 37b167a：把结论改成由 memory_save 直传" })
        │
        └── 原样存进 episodes.conclusion（trim 后；不传/空串/纯空白 → NULL）
```

程序**不做任何加工**，也不补、不猜。没写就是 `NULL`。

### 12.2 什么时候该写

工具说明里写清了三件事：

1. **什么时候写**：这一段有可复述的产出——提交号、改了哪些文件、失败原因；
2. **写多少**：一句话，≤200 字；
3. **不要写什么**：流程。`steps` 里已经有了。

### 12.3 memory 没有结论列

`memories` 表**没有** `conclusion` 列（schema v3 删掉了）。memory 是回合的自动产物，模型碰不到它，那一列从来只可能是 `NULL`，留着只会让人以为「memory 也会有结论」。

所以谈「结论」只在 episode 这一个层面。

### 12.4 参与检索

`search.js` 的 `textOf(row, user_text)` 把 `row.conclusion ?? ''` 拼进索引文本。memory 行没有这个键，取到 `''` 被 `filter(Boolean)` 丢掉；memory 行的检索文本由它的 `user_text` 顶上来（作为第二个参数传入）。

### 12.5 为什么不做程序抽取

从工具结果里正则抽提交号 / 路径 / 退出码有三个问题：**会猜错**（任何 7–40 位十六进制都可能被当成提交号）；**和模型自己的话对不上**（同一件事两处说法，检索时互相干扰）；为了防重复索引还得在 `textOf()` 里加「摘要已带结论就跳过这一列」这类判断。只留模型直传一条来源，三个问题一起消失。

### 12.6 迁移

`episodes.conclusion` 这一列在 v3 迁移里保留（v1 库会被补上这一列）；**存量 episode 的结论全部清成 `NULL`**——那些值是旧程序猜的，留着等于冒充模型写的。存量不回填。迁移顺序与脚本参数见 §3.3。