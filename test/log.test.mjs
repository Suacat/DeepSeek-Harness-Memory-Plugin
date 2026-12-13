import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ERROR_CODES,
  FALLBACK_THROTTLE_MS,
  LOG_VERSION,
  RETAIN_DAYS,
  createLogger,
  dayStamp,
  renderError,
  sessionTag,
} from '../src/log.js'

/** A logger over a throwaway directory, with a fully controllable clock. */
function world({ start = Date.UTC(2026, 11, 13, 10, 0, 0), fallback = null, retainDays = RETAIN_DAYS } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-log-'))
  const clock = { now: start }
  const logger = createLogger({
    dir,
    now: () => clock.now,
    fallback,
    retainDays,
  })
  return {
    dir,
    clock,
    logger,
    files: () => readdirSync(dir).sort(),
    lines: (name) =>
      readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line)),
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

// --- K1: every record is one JSON line carrying the full triage context -----

test('an error record is one JSON line with all K1 fields', () => {
  const w = world()
  try {
    w.logger.error('EPISODE_WRITE_FAILED', {
      step: 'createEpisode.write',
      error: new Error('SQLITE_FULL: database or disk is full'),
      sessionId: 'sess-abcdef123456',
      turn: 7,
      project: 'deepseek-harness',
    })
    const [file] = w.files()
    assert.equal(file, `events-${dayStamp(new Date(w.clock.now))}.jsonl`)
    const [record] = w.lines(file)

    for (const key of ['ts', 'level', 'event', 'code', 'step', 'session_id', 'turn', 'project', 'pid', 'version', 'message', 'impact', 'action', 'error']) {
      assert.ok(key in record, `record must carry "${key}"`)
    }
    assert.equal(record.level, 'error')
    assert.equal(record.code, 'EPISODE_WRITE_FAILED')
    assert.equal(record.step, 'createEpisode.write')
    assert.equal(record.turn, 7)
    assert.equal(record.project, 'deepseek-harness')
    assert.equal(record.version, LOG_VERSION)
    assert.equal(record.pid, process.pid)
    assert.match(record.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'ts is UTC ISO')
    assert.match(record.error, /SQLITE_FULL/)
    // K1: the line alone must explain what broke, what it costs, what to do.
    assert.ok(record.message.length > 0)
    assert.ok(record.impact.length > 0)
    assert.ok(record.action.length > 0)
  } finally {
    w.close()
  }
})

test('a warning and an info record keep their level and event', () => {
  const w = world()
  try {
    w.logger.warn('JOURNAL_APPEND_FAILED', { step: 'writeJournal', error: new Error('EACCES') })
    w.logger.info('capacity_changed', { code: 'CAPACITY_CHANGED', data: { from: 1024, to: 2048 } })
    const records = w.lines(w.files()[0])
    assert.equal(records[0].level, 'warn')
    assert.equal(records[0].code, 'JOURNAL_APPEND_FAILED')
    assert.equal(records[1].level, 'info')
    assert.equal(records[1].event, 'capacity_changed')
    assert.equal(records[1].from, 1024, 'info payload fields land at top level')
    assert.equal(records[1].to, 2048)
    assert.equal(records[1].code, 'CAPACITY_CHANGED')
  } finally {
    w.close()
  }
})

// --- K2 + K9: one code table, every code documented -------------------------

test('every ERROR_CODES entry carries message, impact, action and a level', () => {
  const codes = Object.keys(ERROR_CODES)
  assert.ok(codes.length >= 8, `expected at least the 8 initial codes, got ${codes.length}`)
  for (const [code, spec] of Object.entries(ERROR_CODES)) {
    assert.match(code, /^[A-Z][A-Z0-9_]*$/, `${code} must be SCREAMING_SNAKE_CASE`)
    assert.ok(spec.message && spec.message.trim(), `${code} needs a Chinese message`)
    assert.ok(spec.impact && spec.impact.trim(), `${code} needs an impact line`)
    assert.ok(spec.action && spec.action.trim(), `${code} needs an action line`)
    assert.ok(['error', 'warn', 'info'].includes(spec.level), `${code} needs a valid level`)
    assert.ok(spec.event, `${code} needs a stable event name`)
  }
})

test('the eight initial codes from the plan are all present', () => {
  for (const code of [
    'RECOVERY_FAILED',
    'EPISODE_REATTACH_FAILED',
    'MEMORY_WRITE_FAILED',
    'MEMORY_PENDING',
    'JOURNAL_APPEND_FAILED',
    'EPISODE_WRITE_FAILED',
    'BLOCK_READ_FAILED',
    'LOG_WRITE_FAILED',
  ]) {
    assert.ok(code in ERROR_CODES, `${code} must stay in ERROR_CODES (append-only)`)
  }
})

test('an unknown code is still written but flagged instead of silently dropped', () => {
  const w = world()
  try {
    w.logger.error('NOT_A_CODE', { step: 'x', error: new Error('boom') })
    const [record] = w.lines(w.files()[0])
    assert.equal(record.code, 'NOT_A_CODE')
    assert.equal(record.unknown_code, true)
    assert.match(record.action, /补 ERROR_CODES/)
  } finally {
    w.close()
  }
})

// --- K3: locators are short tags, never full ids or content -----------------

test('session_id is a six-character tag, not the full id', () => {
  assert.equal(sessionTag('sess-abcdef123456'), '123456')
  assert.equal(sessionTag('short'), 'short')
  assert.equal(sessionTag(undefined), null)
  assert.equal(sessionTag(null), null)

  const w = world()
  try {
    const full = 'session-0f1e2d3c4b5a6789'
    w.logger.error('RECOVERY_FAILED', { step: 'apply.resume', error: new Error('x'), sessionId: full })
    const [record] = w.lines(w.files()[0])
    assert.equal(record.session_id, full.slice(-6))
    assert.equal(JSON.stringify(w.lines(w.files()[0])).includes(full), false, 'the full id never reaches the file')
  } finally {
    w.close()
  }
})

test('an error with a HarnessError-like code keeps the class in the text', () => {
  const err = new Error('database or disk is full')
  err.code = 'SQLITE_FULL'
  assert.equal(renderError(err), 'SQLITE_FULL: database or disk is full')
  assert.equal(renderError('plain string'), 'plain string')
  assert.equal(renderError(undefined), null)
})

// --- K7: day rotation and retention, driven by the injected clock -----------

test('crossing a date boundary writes a second file', () => {
  const w = world({ start: Date.UTC(2026, 11, 13, 10, 0, 0) })
  try {
    w.logger.info('plugin_ready', { data: { day: 1 } })
    const first = w.logger.currentPath()
    w.clock.now += 24 * 3600 * 1000
    w.logger.info('plugin_ready', { data: { day: 2 } })
    const second = w.logger.currentPath()
    assert.notEqual(first, second, 'a new day must open a new file')
    assert.equal(w.files().length, 2)
    assert.equal(w.lines(w.files()[0]).length, 1)
    assert.equal(w.lines(w.files()[1]).length, 1)
    assert.match(w.files()[0], /^events-\d{4}-\d{2}-\d{2}\.jsonl$/)
  } finally {
    w.close()
  }
})

test('startup pruning removes only events files older than the retention window', () => {
  const w = world({ start: Date.UTC(2026, 11, 13, 10, 0, 0) })
  try {
    const nowSeconds = w.clock.now / 1000
    const old = nowSeconds - (RETAIN_DAYS + 1) * 86_400
    const fresh = nowSeconds - (RETAIN_DAYS - 1) * 86_400
    writeFileSync(join(w.dir, 'events-2026-01-01.jsonl'), '{}\n')
    utimesSync(join(w.dir, 'events-2026-01-01.jsonl'), old, old)
    writeFileSync(join(w.dir, 'events-2026-12-12.jsonl'), '{}\n')
    utimesSync(join(w.dir, 'events-2026-12-12.jsonl'), fresh, fresh)
    // A foreign file in the same directory must never be touched.
    writeFileSync(join(w.dir, 'maintenance.jsonl'), '{}\n')
    utimesSync(join(w.dir, 'maintenance.jsonl'), old, old)

    const removed = w.logger.prune()
    assert.deepEqual(removed, ['events-2026-01-01.jsonl'])
    assert.equal(existsSync(join(w.dir, 'events-2026-01-01.jsonl')), false)
    assert.equal(existsSync(join(w.dir, 'events-2026-12-12.jsonl')), true)
    assert.equal(existsSync(join(w.dir, 'maintenance.jsonl')), true, 'dsh-memory keeps its other log files')
  } finally {
    w.close()
  }
})

test('pruning an unwritable or missing directory is a no-op, not a crash', () => {
  const w = world()
  try {
    rmSync(w.dir, { recursive: true, force: true })
    assert.deepEqual(w.logger.prune(), [])
  } finally {
    rmSync(w.dir, { recursive: true, force: true })
  }
})

// --- K6: a broken log never breaks the caller -------------------------------

test('a failing log write degrades to the host logger and keeps working', () => {
  const calls = []
  const fallback = { error: (text) => calls.push(text) }
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-log-'))
  const clock = { now: Date.UTC(2026, 11, 13, 10, 0, 0) }
  const logger = createLogger({ dir, now: () => clock.now, fallback })
  try {
    // Make the target path a directory so appendFileSync fails with EISDIR.
    const day = dayStamp(new Date(clock.now))
    const blocker = join(dir, `events-${day}.jsonl`)
    // Make the day file a directory: appendFileSync then fails with EISDIR.
    mkdirSync(blocker, { recursive: true })
    assert.doesNotThrow(() => logger.error('MEMORY_WRITE_FAILED', { step: 's', error: new Error('x') }))
    // First degradation message goes out immediately.
    assert.equal(calls.length, 1)
    assert.match(calls[0], /log write failed/)

    const snapshot = calls.length
    assert.doesNotThrow(() => logger.error('MEMORY_WRITE_FAILED', { step: 's', error: new Error('y') }))
    assert.equal(calls.length, snapshot, 'repeats are throttled')

    // After the throttle window another message is allowed.
    clock.now += FALLBACK_THROTTLE_MS + 1
    logger.error('MEMORY_WRITE_FAILED', { step: 's', error: new Error('z') })
    assert.equal(calls.length, snapshot + 1, 'the window re-opens')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the throttle window is one minute and is exposed for documentation', () => {
  assert.equal(FALLBACK_THROTTLE_MS, 60_000)
  assert.equal(RETAIN_DAYS, 14)
})

test('a logger without a fallback silently survives a write failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-log-'))
  const logger = createLogger({ dir, now: () => Date.UTC(2026, 11, 13) })
  try {
    rmSync(dir, { recursive: true, force: true })
    // Recreate the dir path as a FILE so mkdirSync inside the logger fails.
    writeFileSync(dir, '')
    assert.doesNotThrow(() => logger.info('plugin_ready', { data: {} }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- K8: the memory_stats triage entry point --------------------------------

test('recentErrors keeps the newest five and errorCounts aggregates by code', () => {
  const w = world()
  try {
    for (let i = 0; i < 7; i += 1) {
      w.clock.now += 1000
      w.logger.error('MEMORY_WRITE_FAILED', { step: `attempt${i}`, error: new Error(`e${i}`) })
    }
    w.logger.warn('MEMORY_PENDING', { step: 'flushPending' })
    const recent = w.logger.recentErrors(5)
    assert.equal(recent.length, 5)
    assert.equal(recent[4].code, 'MEMORY_PENDING', 'newest last')
    for (const entry of recent) {
      for (const key of ['ts', 'code', 'event', 'step', 'impact', 'action', 'level']) {
        assert.ok(key in entry, `recentErrors[] must carry "${key}"`)
      }
    }
    assert.deepEqual(w.logger.errorCounts(), { MEMORY_WRITE_FAILED: 7, MEMORY_PENDING: 1 })
  } finally {
    w.close()
  }
})

test('info records do not pollute the error triage view', () => {
  const w = world()
  try {
    w.logger.info('evict_run', { data: { n: 1 } })
    w.logger.error('RECOVERY_FAILED', { step: 's', error: new Error('x') })
    assert.equal(w.logger.recentErrors(5).length, 1)
    assert.deepEqual(w.logger.errorCounts(), { RECOVERY_FAILED: 1 })
  } finally {
    w.close()
  }
})

test('the logger needs a directory up front', () => {
  assert.throws(() => createLogger({}), /requires a dir/)
})
