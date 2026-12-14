#!/usr/bin/env node
/**
 * dsh-memory schema v3 → v4 migration: `memories.summary` → `memories.user_text`.
 *
 * What v4 changes:
 *   - `memories.summary` is renamed to `memories.user_text` and now holds the
 *     **complete** user wording of the turn instead of a process description.
 *   - Existing rows are converted: keep only what precedes the first
 *     `；流程：`, then drop the `（运行 N 条命令）` / `（修改 N 个文件）` counters.
 *     A row whose text starts with `执行 N 次工具调用` never had user wording and
 *     becomes NULL.
 *   - `episodes` is not touched. `PRAGMA user_version` 3 → 4.
 *
 * Renaming a column is a table rebuild in SQLite (12-step procedure), so
 * `memories` is rebuilt: create the new shape, copy converted rows, drop the old
 * table, rename, recreate the four indexes.
 *
 *   ⚠ `episode_memory.memory_id` references `memories(id)` ON DELETE CASCADE.
 *   With `PRAGMA foreign_keys = ON`, `DROP TABLE memories` deletes every row of
 *   `episode_memory`. `foreign_keys` is therefore switched OFF outside the
 *   transaction and back ON afterwards, and the post-check compares
 *   `episode_memory` row counts before and after.
 *
 * Usage:
 *   node scripts/migrate-v4.mjs --db <path> [--apply] [--dry-run] [--no-backup]
 *   node scripts/migrate-v4.mjs --help
 *
 * It is a DRY RUN unless `--apply` is given; `--dry-run` is accepted as the
 * explicit form of the same thing. `--apply` writes, after an automatic backup.
 *
 * Re-running is safe: a database already at v4 reports `already-v4` and exits 0.
 *
 * Rollback:
 *   copy "<db dir>/backup/memory-<stamp>.db" over the database (and delete the
 *   `-wal` / `-shm` siblings) while the Host is stopped. The backup is taken
 *   before anything is written, next to the database.
 *
 * Exit codes: 0 = applied / already v4 / dry-run OK, 1 = refused or failed.
 *
 * NEVER point this at the live database while the Host is running. Copy it
 * first, verify on the copy, then run the real migration with the plugin
 * stopped.
 */
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 4
const PREVIOUS_VERSION = 3

/** Columns copied from the old table; `summary` is converted into `user_text`. */
const COPY_COLUMNS = [
  'id', 'session_id', 'turn', 'project', 'cwd', 'ts_start', 'ts_end', 'title',
  'flow', 'outcome', 'outcome_note', 'tags', 'content',
  'content_state', 'trimmed_at', 'hits', 'last_hit_at', 'bytes', 'content_bytes',
  'vec', 'vec_scale',
]

const MEMORIES_DDL_V4 = `CREATE TABLE memories (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  turn          INTEGER,
  project       TEXT,
  cwd           TEXT,
  ts_start      INTEGER NOT NULL,
  ts_end        INTEGER NOT NULL,
  title         TEXT NOT NULL,
  user_text     TEXT NOT NULL,
  flow          TEXT,
  outcome       TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
  outcome_note  TEXT,
  tags          TEXT,
  content       TEXT,
  content_state TEXT NOT NULL DEFAULT 'full' CHECK (content_state IN ('full','trimmed','never')),
  trimmed_at    INTEGER,
  hits          INTEGER NOT NULL DEFAULT 0,
  last_hit_at   INTEGER,
  bytes         INTEGER NOT NULL,
  content_bytes INTEGER NOT NULL DEFAULT 0,
  vec           BLOB,
  vec_scale     REAL
)`

const MEMORY_INDEXES = [
  'CREATE UNIQUE INDEX idx_mem_turn    ON memories(session_id, turn) WHERE turn IS NOT NULL',
  'CREATE INDEX        idx_mem_hits    ON memories(hits, ts_end)',
  'CREATE INDEX        idx_mem_project ON memories(project, ts_end DESC)',
  'CREATE INDEX        idx_mem_time    ON memories(ts_end DESC)',
]

/** Separator the old process description used between the wording and the flow. */
const FLOW_MARKER = '；流程：'

// The old process description ended with counters such as `（运行 N 条命令，修改 M 个文件）`.
// Both counters can sit inside one parenthetical, so each pattern absorbs the
// separator that follows it (the closing 「）」 or the 「，」 before the next one)
// and the opening bracket is optional. They are non-capturing groups so a single
// `replace` removes every counter without leaving 「（）」 behind.
const DIGITS = String.fromCharCode(92) + 'd{1,}'
const SEPARATOR = '(?:' + String.fromCharCode(0xff09) + '|' + String.fromCharCode(0xff0c) + ')?'
const STAT_RUN = new RegExp(String.fromCharCode(0xff08) + '?(?:运行) ' + DIGITS + ' (?:条命令)' + SEPARATOR, 'g')
const STAT_FILE = new RegExp(String.fromCharCode(0xff08) + '?(?:修改) ' + DIGITS + ' (?:个文件)' + SEPARATOR, 'g')

/** A row that never had user wording: the old fallback summary. */
const TOOL_ONLY = /^执行 \d+ 次工具调用/

/**
 * Convert one old `summary` into the new `user_text`.
 *
 * @param {string|null} summary - the stored process description.
 * @returns {{ value: string|null, kind: 'text'|'whole'|'tool-only' }} the new
 *   value plus which rule produced it (for the report).
 */
export function convertSummary(summary) {
  if (typeof summary !== 'string') return { value: null, kind: 'tool-only' }
  const cut = summary.indexOf(FLOW_MARKER)
  const head = (cut >= 0 ? summary.slice(0, cut) : summary).replace(STAT_RUN, '').replace(STAT_FILE, '').trim()
  if (cut < 0 && TOOL_ONLY.test(head)) return { value: null, kind: 'tool-only' }
  if (head === '') return { value: null, kind: 'tool-only' }
  return { value: head, kind: cut >= 0 ? 'text' : 'whole' }
}

function fail(message) {
  console.error(`migrate-v4: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const opts = { db: null, apply: false, dryRun: false, backup: true, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--apply') opts.apply = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--no-backup') opts.backup = false
    else if (arg === '--db') opts.db = argv[++i]
    else if (arg.startsWith('--db=')) opts.db = arg.slice('--db='.length)
    else fail(`unknown argument: ${arg}`)
  }
  return opts
}

function tableSql(db, name) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
  return row?.sql
}

function existingTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name)
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)
}

function tableCount(db, table) {
  if (!existingTables(db).includes(table)) return null
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
}

function integrityOk(db) {
  const row = db.prepare('PRAGMA integrity_check').get()
  return row && Object.values(row)[0] === 'ok'
}

function foreignKeyViolations(db) {
  return db.prepare('PRAGMA foreign_key_check').all().length
}

function userVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version ?? 0
}

function sampleIds(db, table, orderBy, limit = 10) {
  if (!existingTables(db).includes(table)) return []
  return db.prepare(`SELECT id FROM ${table} ORDER BY ${orderBy} LIMIT ?`).all(limit).map((row) => row.id)
}

/** Link rows as `episode:memory` pairs, so the post-check compares content, not just counts. */
function linkRows(db, limit = 20) {
  if (!existingTables(db).includes('episode_memory')) return []
  return db
    .prepare('SELECT episode_id, memory_id FROM episode_memory ORDER BY episode_id, memory_id LIMIT ?')
    .all(limit)
    .map((row) => `${row.episode_id}:${row.memory_id}`)
}

/** Already v4? Version at 4 and the renamed column is present. */
function isMigrated(db) {
  if (userVersion(db) !== SCHEMA_VERSION) return false
  if (!hasColumn(db, 'memories', 'user_text')) return false
  return !hasColumn(db, 'memories', 'summary')
}

/** `<dir>/backup/memory-<YYYYMMDD-HHmmss>.db` next to the database. */
function backupPath(dbPath) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return join(dirname(dbPath), 'backup', `memory-${stamp}.db`)
}

/**
 * Rebuild `memories` with `user_text`. Caller owns the transaction and has
 * already switched `PRAGMA foreign_keys` OFF.
 *
 * @returns {{ copied: number, converted: Record<string, number> }} rows carried
 *   over plus a count per conversion rule.
 */
function rebuildMemories(db) {
  db.exec('DROP TABLE IF EXISTS memories_v4')
  db.exec(MEMORIES_DDL_V4.replace('CREATE TABLE memories', 'CREATE TABLE memories_v4'))

  const columns = [...COPY_COLUMNS.slice(0, 8), 'user_text', ...COPY_COLUMNS.slice(8)]
  const insert = db.prepare(
    `INSERT INTO memories_v4 (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
  )

  const converted = { text: 0, whole: 0, 'tool-only': 0 }
  const rows = db.prepare('SELECT * FROM memories').all()
  for (const row of rows) {
    const { value, kind } = convertSummary(row.summary)
    converted[kind] += 1
    insert.run(
      row.id, row.session_id, row.turn, row.project, row.cwd, row.ts_start, row.ts_end,
      row.title, value ?? '', row.flow, row.outcome, row.outcome_note, row.tags,
      row.content, row.content_state, row.trimmed_at, row.hits, row.last_hit_at,
      row.bytes, row.content_bytes, row.vec, row.vec_scale,
    )
  }

  db.exec('DROP TABLE memories')
  db.exec('ALTER TABLE memories_v4 RENAME TO memories')
  for (const sql of MEMORY_INDEXES) db.exec(sql)
  return { copied: tableCount(db, 'memories'), converted }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.db) {
    console.log(
      'usage: node scripts/migrate-v4.mjs --db <path> [--apply] [--dry-run] [--no-backup]\n' +
        '  --apply       write the migration (default is a dry run that changes nothing)\n' +
        '  --dry-run     explicit form of the default: validate and report only\n' +
        '  --no-backup   skip the <db dir>/backup/memory-<stamp>.db copy (not recommended)\n' +
        'renames memories.summary to memories.user_text and keeps only the user wording\n' +
        'that preceded the old "；流程：" separator.',
    )
    process.exit(opts.help ? 0 : 1)
  }

  const dryRun = !opts.apply
  const dbPath = resolve(opts.db)
  if (!fs.existsSync(dbPath)) fail(`database not found: ${dbPath}`)

  const report = { db: dbPath, dryRun, steps: [] }
  const step = (name, extra = {}) => report.steps.push({ step: name, ...extra })

  const db = new DatabaseSync(dbPath)
  try {
    report.userVersion = userVersion(db)
    report.tables = existingTables(db)

    if (!tableSql(db, 'memories')) {
      step('skip', { reason: 'no memories table — fresh database, let src/db.js create it' })
      report.result = 'skipped'
      return finish(db, report)
    }

    if (!integrityOk(db)) {
      step('abort', { reason: 'PRAGMA integrity_check did not return ok' })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }
    step('preflight.integrity_check', { ok: true })

    // Checked before `isMigrated()`: a database from a newer build may also lack
    // `summary`, so it would otherwise be reported as migrated.
    if (userVersion(db) > SCHEMA_VERSION) {
      step('abort', { reason: `user_version ${userVersion(db)} is newer than this script (${SCHEMA_VERSION})` })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }

    if (isMigrated(db)) {
      step('skip', { reason: `already schema v${SCHEMA_VERSION} with memories.user_text` })
      report.result = 'already-v4'
      return finish(db, report)
    }

    if (userVersion(db) < PREVIOUS_VERSION || !hasColumn(db, 'memories', 'summary')) {
      step('abort', {
        reason: `needs a v${PREVIOUS_VERSION} database with memories.summary (found v${userVersion(db)})`,
        hint: 'run scripts/migrate-v2.mjs then scripts/migrate-v3.mjs first',
      })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }

    const before = {
      version: userVersion(db),
      memories: tableCount(db, 'memories'),
      episodes: tableCount(db, 'episodes'),
      links: tableCount(db, 'episode_memory'),
      memorySampleIds: sampleIds(db, 'memories', 'ts_end, id'),
      episodeSampleIds: sampleIds(db, 'episodes', 'created_at, id'),
      linkSample: linkRows(db),
      fkViolations: foreignKeyViolations(db),
    }
    report.before = before
    step('preflight.counts', {
      memories: before.memories,
      episodes: before.episodes,
      links: before.links,
      fkViolations: before.fkViolations,
    })

    // Conversion is pure: running it here means the dry run reports exactly the
    // numbers `--apply` would produce, without writing anything.
    const preview = { text: 0, whole: 0, 'tool-only': 0 }
    for (const row of db.prepare('SELECT summary FROM memories').all()) preview[convertSummary(row.summary).kind] += 1
    report.conversion = preview
    step('preview.conversion', preview)

    if (dryRun) {
      step('dry-run', {
        wouldRename: 'memories.summary -> memories.user_text',
        wouldWrite: before.memories,
        wouldNull: preview['tool-only'],
        backupWouldGoTo: opts.backup ? backupPath(dbPath) : null,
      })
      report.result = 'dry-run-ok'
      return finish(db, report)
    }

    if (opts.backup) {
      const target = backupPath(dbPath)
      fs.mkdirSync(dirname(target), { recursive: true })
      for (const suffix of ['', '-wal', '-shm']) {
        const source = `${dbPath}${suffix}`
        if (fs.existsSync(source)) fs.copyFileSync(source, `${target}${suffix}`)
      }
      report.backup = target
      step('backup', { path: target })
    }

    // Foreign keys OFF outside the transaction: `DROP TABLE memories` would
    // otherwise cascade into `episode_memory` and silently destroy every link.
    db.exec('PRAGMA foreign_keys = OFF')
    step('foreign_keys=OFF')
    let committed = false
    try {
      db.exec('BEGIN')
      step('BEGIN')
      const rebuilt = rebuildMemories(db)
      step('memories.rebuilt', rebuilt)
      report.conversion = rebuilt.converted

      if (+(db.prepare('PRAGMA user_version').get().user_version ?? 0) !== SCHEMA_VERSION) {
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      }
      db.exec('COMMIT')
      committed = true
      step('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* already rolled back */
      }
      step('ROLLBACK', { error: String(error?.message ?? error) })
      report.result = 'failed'
      console.log(JSON.stringify(report, null, 2))
      if (report.backup) console.error(`migrate-v4: restore with: copy "${report.backup}" over "${dbPath}"`)
      process.exit(1)
    } finally {
      db.exec('PRAGMA foreign_keys = ON')
    }

    const after = {
      memories: tableCount(db, 'memories'),
      episodes: tableCount(db, 'episodes'),
      links: tableCount(db, 'episode_memory'),
      memorySampleIds: sampleIds(db, 'memories', 'ts_end, id'),
      episodeSampleIds: sampleIds(db, 'episodes', 'created_at, id'),
      linkSample: linkRows(db),
      fkViolations: foreignKeyViolations(db),
      integrity: integrityOk(db),
      userVersion: userVersion(db),
      hasSummary: hasColumn(db, 'memories', 'summary'),
      hasUserText: hasColumn(db, 'memories', 'user_text'),
      memoryIndexes: db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_mem_%' ORDER BY name")
        .all()
        .map((row) => row.name),
    }
    report.after = after

    const problems = []
    if (after.memories !== before.memories) problems.push(`memories ${before.memories} -> ${after.memories}`)
    if (after.episodes !== before.episodes) problems.push(`episodes ${before.episodes} -> ${after.episodes}`)
    // The whole point of `foreign_keys = OFF`: links must survive the rebuild.
    if (after.links !== before.links) problems.push(`episode_memory ${before.links} -> ${after.links} LOST LINKS`)
    if (JSON.stringify(after.linkSample) !== JSON.stringify(before.linkSample)) problems.push('sampled links changed')
    if (after.fkViolations !== 0) problems.push(`foreign_key_check ${after.fkViolations} violations`)
    if (!after.integrity) problems.push('integrity_check not ok')
    if (after.userVersion !== SCHEMA_VERSION) problems.push(`user_version ${after.userVersion}`)
    if (after.hasSummary) problems.push('memories.summary still present')
    if (!after.hasUserText) problems.push('memories.user_text missing after migration')
    if (JSON.stringify(after.memorySampleIds) !== JSON.stringify(before.memorySampleIds)) {
      problems.push('sampled memory ids changed')
    }
    if (JSON.stringify(after.episodeSampleIds) !== JSON.stringify(before.episodeSampleIds)) {
      problems.push('sampled episode ids changed')
    }
    if (after.memoryIndexes.length !== MEMORY_INDEXES.length) {
      problems.push(`memory indexes ${after.memoryIndexes.length}/${MEMORY_INDEXES.length}`)
    }

    if (problems.length > 0) {
      step('post-check.failed', { problems, committed, backup: report.backup ?? null })
      report.result = 'verification-failed'
      console.log(JSON.stringify(report, null, 2))
      if (report.backup) console.error(`migrate-v4: restore with: copy "${report.backup}" over "${dbPath}"`)
      process.exit(1)
    }
    step('post-check', {
      ok: true,
      userVersion: after.userVersion,
      links: after.links,
      memoryIndexes: after.memoryIndexes,
    })
    report.result = 'migrated'
    return finish(db, report)
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

function finish(db, report) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

// Only run when invoked directly, so tests can import `convertSummary`.
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/migrate-v4.mjs')) {
  main()
}
