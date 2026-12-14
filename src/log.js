/**
 * Structured local log for dsh-memory (requirement K).
 *
 * One JSON object per line in `<dataDir>/log/events-YYYY-MM-DD.jsonl`
 * (local date), rotated by day, with files older than `retainDays` removed
 * on startup. Every error carries a stable `code` from `ERROR_CODES` plus
 * fixed Chinese guidance ("what broke / what it costs / what to do"), so a
 * single line is enough to triage without reading the source.
 *
 * This module deliberately has **no dependency on `ctx`**: tests construct it
 * directly with a temp directory and a fake clock. The Host logger is only
 * used as the degradation channel, passed in as `fallback` by the caller.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Plugin version stamped into every record. Kept in sync with package.json. */
export const LOG_VERSION = '1.0.0'

/** Retention window for `events-*.jsonl`, in days (K7). */
export const RETAIN_DAYS = 14

/** Minimum gap between two degradation messages while the file is unwritable (K6). */
export const FALLBACK_THROTTLE_MS = 60_000

/** Filename prefix for the day-rotated event log. */
export const LOG_PREFIX = 'events-'

/**
 * Stable error codes with fixed human guidance (K2 + K9, maintained here only).
 * Every entry has the same shape: what happened, what it costs, what to do.
 * Codes are append-only — never reuse or delete one, or old log lines become
 * unroutable. `test/log.test.mjs` asserts that every code carries guidance.
 */
export const ERROR_CODES = {
  RECOVERY_FAILED: {
    event: 'resume',
    level: 'error',
    message: '恢复回合失败',
    impact: '该回合可能被切成两段（重载前后的内容分属两条记忆）',
    action: '偶发可忽略；频繁出现则先重载插件，仍复现再检查会话事件快照',
  },
  EPISODE_REATTACH_FAILED: {
    event: 'resume',
    level: 'error',
    message: '重载后挂回 episode 失败',
    impact: '本回合已保存的 episode 与后续记忆可能失去关联，召回时分成两段',
    action: '检查同一时段的日志里是否还有下一条 EPISODE_* 记录，必要时重跑一次 memory_save',
  },
  MEMORY_WRITE_FAILED: {
    event: 'memory_write',
    level: 'error',
    message: '写 memory 失败',
    impact: '本回合记忆未落盘，已进入重试队列；进程被杀则这段丢失',
    action: '看后续是否出现 MEMORY_PENDING；确认磁盘空间与数据库写权限',
  },
  MEMORY_PENDING: {
    event: 'memory_pending',
    level: 'warn',
    message: 'pending 队列仍有未写成功的记忆',
    impact: '插件卸载时这些回合会丢失',
    action: '确认磁盘与权限后用 memory_stats 复查 recentErrors；一般下一次事件会自动补写',
  },
  JOURNAL_APPEND_FAILED: {
    event: 'journal',
    level: 'warn',
    message: '写 journal 失败',
    impact: '归档缺这一段，但数据库里的记忆不受影响',
    action: '检查磁盘空间；journal 只是内部归档，不是读取入口',
  },
  EPISODE_WRITE_FAILED: {
    event: 'episode_write',
    level: 'error',
    message: '建 episode 失败',
    impact: '本次 memory_save 未生效，调用方可能已拿到失败返回',
    action: '检查 SQLITE_FULL / 权限；磁盘满时先清理或调小 capacityBytes',
  },
  BLOCK_READ_FAILED: {
    event: 'block_read',
    level: 'warn',
    message: '读记忆区失败',
    impact: '本轮不带记忆区内容，其余功能正常',
    action: '检查记忆区文件是否存在与是否可读；L 组上线后生效',
  },
  EPISODE_EMPTY: {
    event: 'episode_empty',
    level: 'warn',
    message: '没有可归属的记忆，未创建 episode',
    impact: '本次保存没有落库，调用方会收到 NO_CONTEXT；不会产生空壳 episode',
    action: '正常现象（会话里还没有已落盘回合）；若频繁出现，确认本回合确实已结束并落过 memory',
  },
  EPISODE_CONCLUSION_REFRESH_FAILED: {
    event: 'episode_conclusion_refresh',
    level: 'warn',
    message: '汇总 episode 结论失败',
    impact: '该 episode 的 conclusion 保持原值（可能是 NULL）；成员 memory 已正常写入，检索不受影响',
    action: '偶发可忽略，下次成员变更会重试；持续出现请查 episodes 表是否可写',
  },
  SUBAGENT_NOTICE_SKIPPED: {
    event: 'subagent_notice',
    level: 'warn',
    message: '子代理的记忆区权限说明没挂上',
    impact: '子代理仍受只读守卫约束，但系统提示里少一句「记忆区只读」的说明',
    action: '确认 agent.ctx.systemPrompt.section 可用；持续出现请记录 DSH 版本后反馈',
  },
  SUBAGENT_RESTRICT_SKIPPED: {
    event: 'subagent_restrict',
    level: 'warn',
    message: '子代理的工具限制没挂上',
    impact: '子代理仍能看到 memory_save，但工具内早退仍会拦住写入（只剩一层）',
    action: '确认 DSH 版本提供 agent.ctx.tools.restrict；持续出现请记录 DSH 版本后反馈',
  },
  LOG_WRITE_FAILED: {
    event: 'log_write',
    level: 'warn',
    message: '写日志文件失败（已降级到 Host 日志并限频）',
    impact: '无功能影响，仅少一条记录',
    action: '检查 <dataDir>/log 目录的写入权限与剩余空间',
  },
}

/**
 * Stable codes for non-fatal warnings/info states that also need routing.
 *
 * `filtered_turn` fires when a whole turn's user messages all carry a harness
 * `source.kind`; the record carries `rule` (`source:<kind>`) and
 * `source_kind`, plus `user_messages`. The kind, not the text, is what decided.
 */
export const STATE_CODES = {
  CAPACITY_CHANGED: 'capacity_changed',
  REINDEXED: 'reindexed',
  EVICT_RUN: 'evict_run',
  FILTERED_TURN: 'filtered_turn',
}

/** Pad a number to two digits. */
function two(n) {
  return String(n).padStart(2, '0')
}

/** `YYYY-MM-DD` in the machine's local timezone. */
export function dayStamp(date) {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

/** Last 6 characters of a session id — enough to correlate, never the full id (K3). */
export function sessionTag(sessionId) {
  if (sessionId === undefined || sessionId === null) return null
  const text = String(sessionId)
  return text.length <= 6 ? text : text.slice(-6)
}

/**
 * Render any thrown value as one readable line.
 * `@deepseek-ai/dsh-error`'s `HarnessError` is recognised for its `code`, so
 * records keep the same failure class DSH uses elsewhere.
 */
export function renderError(error) {
  if (error === undefined || error === null) return null
  if (typeof error === 'string') return error.slice(0, 500)
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : String(error)
  return (code && !message.includes(code) ? `${code}: ${message}` : message).slice(0, 500)
}

/** Normalise one timestamp into the fields every record carries. */
function baseRecord(now) {
  return { ts: new Date(now).toISOString(), pid: process.pid, version: LOG_VERSION }
}

/**
 * Build a logger bound to one directory.
 *
 * @param {object} options
 * @param {string} options.dir           directory holding `events-*.jsonl`
 * @param {() => number} [options.now]   injectable clock (tests pass a fake one)
 * @param {number} [options.retainDays]  retention window, defaults to 14
 * @param {object} [options.fallback]    Host logger used when the file is unwritable
 * @returns {object} logger with `error` / `warn` / `info` / `recentErrors` / `errorCounts` / `close`
 */
export function createLogger({
  dir,
  now = () => Date.now(),
  retainDays = RETAIN_DAYS,
  fallback = null,
  onDegrade = null,
} = {}) {
  if (!dir) throw new Error('createLogger requires a dir')

  /** Bounded in-memory ring of error records, newest last (K8). */
  const errorRing = []
  const errorCounts = new Map()
  let countTotal = 0

  /** Throttle bookkeeping for the degradation channel (K6). */
  let lastDegradeAt = 0
  let degradedCount = 0

  let currentDay = null
  let currentPath = null

  function ensureDir() {
    mkdirSync(dir, { recursive: true })
  }

  /** Resolve (and lazily create) today's file; rotate when the date changes. */
  function fileFor(at) {
    const day = dayStamp(new Date(at))
    if (day !== currentDay) {
      currentDay = day
      currentPath = join(dir, `${LOG_PREFIX}${day}.jsonl`)
      ensureDir()
    }
    return currentPath
  }

  /**
   * Degradation channel: at most one message per `FALLBACK_THROTTLE_MS`.
   * Never throws — a failing log must not break a memory write (K6).
   */
  function degrade(record, reason) {
    degradedCount += 1
    const at = now()
    if (at - lastDegradeAt < FALLBACK_THROTTLE_MS) return
    lastDegradeAt = at
    const text = `[dsh-memory] log write failed (${reason}); ${degradedCount} record(s) dropped so far`
    try {
      if (fallback && typeof fallback.error === 'function') fallback.error(text)
    } catch {
      /* the host logger is itself the last resort — nothing left to do */
    }
    try {
      if (typeof onDegrade === 'function') onDegrade(text, reason, degradedCount)
    } catch {
      /* observer failures are irrelevant */
    }
  }

  /** Append one record. Returns true when it reached the file. */
  function write(record) {
    let path
    try {
      path = fileFor(now())
      appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
      return true
    } catch (error) {
      degrade(record, renderError(error) ?? 'unknown')
      return false
    }
  }

  /** Remember an error for `memory_stats` (K8); the ring is bounded at 20. */
  function remember(record) {
    errorRing.push({
      ts: record.ts,
      code: record.code,
      event: record.event,
      step: record.step ?? null,
      impact: record.impact ?? null,
      action: record.action ?? null,
      level: record.level,
    })
    if (errorRing.length > 20) errorRing.shift()
    const key = record.code ?? record.event ?? 'UNKNOWN'
    errorCounts.set(key, (errorCounts.get(key) ?? 0) + 1)
    countTotal += 1
  }

  /**
   * Emit an error record from the fixed code table (K1/K2).
   * Unknown codes are still written, flagged as `step: 'unknown_code'` in
   * `message` so a typo is visible instead of silently losing the guidance.
   */
  function error(code, extra = {}) {
    const spec = ERROR_CODES[code]
    const at = now()
    const record = {
      ...baseRecord(at),
      level: 'error',
      event: extra.event ?? spec?.event ?? code,
      code,
      step: extra.step ?? null,
      session_id: sessionTag(extra.sessionId),
      turn: extra.turn ?? null,
      project: extra.project ?? null,
      message: spec?.message ?? `未知错误码 ${code}`,
      impact: extra.impact ?? spec?.impact ?? '未定义',
      action: extra.action ?? spec?.action ?? '该错误码没有说明，请补 ERROR_CODES',
      error: renderError(extra.error),
      ...(spec ? {} : { unknown_code: true }),
    }
    for (const [key, value] of Object.entries(extra.data ?? {})) {
      if (!(key in record)) record[key] = value
    }
    remember(record)
    write(record)
    return record
  }

  /** Emit a warning record: something self-healing happened (K4). */
  function warn(code, extra = {}) {
    const spec = ERROR_CODES[code]
    const at = now()
    const record = {
      ...baseRecord(at),
      level: 'warn',
      event: extra.event ?? spec?.event ?? code,
      code,
      step: extra.step ?? null,
      session_id: sessionTag(extra.sessionId),
      turn: extra.turn ?? null,
      project: extra.project ?? null,
      message: spec?.message ?? `未登记告警 ${code}`,
      impact: extra.impact ?? spec?.impact ?? '未定义',
      action: extra.action ?? spec?.action ?? '该告警码没有说明，请补 ERROR_CODES',
      error: renderError(extra.error),
      ...(extra.data ?? {}),
    }
    remember(record)
    write(record)
    return record
  }

  /** Emit an info record for a key state change, always with numbers (K5). */
  function info(event, extra = {}) {
    const at = now()
    const spec = ERROR_CODES[extra.code]
    const record = {
      ...baseRecord(at),
      level: 'info',
      event,
      code: extra.code ?? null,
      step: extra.step ?? null,
      session_id: sessionTag(extra.sessionId),
      turn: extra.turn ?? null,
      project: extra.project ?? null,
      message: extra.message ?? spec?.message ?? event,
      ...(extra.data ?? {}),
    }
    write(record)
    return record
  }

  /** Remove `events-YYYY-MM-DD.jsonl` files older than `retainDays` (K7). */
  function prune(cutoffMs = now() - retainDays * 86_400_000) {
    const removed = []
    let names
    try {
      names = readdirSync(dir)
    } catch {
      return removed
    }
    for (const name of names) {
      if (!name.startsWith(LOG_PREFIX) || !name.endsWith('.jsonl')) continue
      const path = join(dir, name)
      try {
        if (statSync(path).mtimeMs < cutoffMs) {
          rmSync(path, { force: true })
          removed.push(name)
        }
      } catch {
        /* unreadable entry: leave it alone */
      }
    }
    return removed
  }

  /** Static info facts for guidance and `memory_stats`. */
  function summary() {
    return {
      dir,
      file: currentPath,
      retainDays,
      totalErrors: countTotal,
      degraded: degradedCount,
    }
  }

  return {
    error,
    warn,
    info,
    prune,
    summary,
    currentPath: () => currentPath,
    /** Newest-last slice for `memory_stats.recentErrors`. */
    recentErrors: (limit = 5) => errorRing.slice(-limit),
    /** `{ CODE: count }` over everything seen since activation (K8). */
    errorCounts: () => Object.fromEntries(errorCounts),
  }
}
