#!/usr/bin/env node
/**
 * dsh-memory schema v2 → v3 migration (requirement N7 / plan §7).
 *
 * What v3 changes:
 *   - `memories.conclusion` is removed. A memory is produced by the turn and
 *     never carried a conclusion of its own, so the column only ever held NULL.
 *   - `episodes.conclusion` is cleared to NULL. Values written by the removed
 *     extractor (including hashes it guessed at) must not survive as if a model
 *     had written them.
 *   - `PRAGMA user_version` 2 → 3.
 *
 * SQLite cannot drop a column portably across versions and a rebuild is the
 * documented route, so `memories` is rebuilt with the 12-step procedure.
 *
 *   ⚠ `episode_memory.memory_id` references `memories(id)` ON DELETE CASCADE.
 *   With `PRAGMA foreign_keys = ON`, `DROP TABLE memories` deletes every row of
 *   `episode_memory`. `foreign_keys` is therefore switched OFF outside the
 *   transaction and back ON afterwards, and the post-check compares
 *   `episode_memory` row counts before and after. That check is the reason this
 *   script exists in its current shape — do not remove it.
 *
 * Usage:
 *   node scripts/migrate-v3.mjs --db <path> [--dry-run] [--no-backup]
 *   node scripts/migrate-v3.mjs --help
 *
 * Exit codes: 0 = migrated / already v3 / dry-run OK, 1 = refused or failed.
 *
 * NEVER point this at the live database while the Host is running. Copy it
 * first, verify on the copy, then run the real migration with the plugin
 * stopped.
 */
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 3

/** Columns copied 1:1 from the old `memories` table — no `conclusion`. */
const MEMORY_COLUMNS = [
  'id', 'session_id', 'turn', 'project', 'cwd', 'ts_start', 'ts_end', 'title',
  'summary', 'flow', 'outcome', 'outcome_note', 'tags', 'content',
  'content_state', 'trimmed_at', 'hits', 'last_hit_at', 'bytes', 'content_bytes',
  'vec', 'vec_scale',
]

const MEMORIES_DDL_V3 = `CREATE TABLE memories (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  turn          INTEGER,
  project       TEXT,
  cwd           TEXT,
  ts_start      INTEGER NOT NULL,
  ts_end        INTEGER NOT NULL,
  title         TEXT NOT NULL,
  summary       TEXT NOT NULL,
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

function fail(message) {
  console.error(`migrate-v3: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const opts = { db: null, dryRun: false, backup: true, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') opts.help = true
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

/** Already v3? Version at least 3 and the column is gone. */
function isMigrated(db) {
  if (userVersion(db) < SCHEMA_VERSION) return false
  if (hasColumn(db, 'memories', 'conclusion')) return false
  return true
}

/**
 * Rebuild `memories` without `conclusion`. Caller owns the transaction and has
 * already switched `PRAGMA foreign_keys` OFF.
 *
 * @returns {{ copied: number }} rows carried over.
 */
function rebuildMemories(db) {
  db.exec('DROP TABLE IF EXISTS memories_new')
  db.exec(MEMORIES_DDL_V3.replace('CREATE TABLE memories', 'CREATE TABLE memories_new'))
  const list = MEMORY_COLUMNS.join(',')
  db.prepare(`INSERT INTO memories_new (${list}) SELECT ${list} FROM memories`).run()
  db.exec('DROP TABLE memories')
  db.exec('ALTER TABLE memories_new RENAME TO memories')
  for (const sql of MEMORY_INDEXES) db.exec(sql)
  return { copied: tableCount(db, 'memories') }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.db) {
    console.log(
      'usage: node scripts/migrate-v3.mjs --db <path> [--dry-run] [--no-backup]\n' +
        '  --dry-run     validate and report only; never writes\n' +
        '  --no-backup   skip the <dir>/backup/engram-<ts>.db copy (not recommended)\n' +
        `rebuilds memories to schema v${SCHEMA_VERSION} without the conclusion column, and\n` +
        'clears episodes.conclusion to NULL (the extractor that filled it is gone).',
    )
    process.exit(opts.help ? 0 : 1)
  }

  const dbPath = resolve(opts.db)
  if (!fs.existsSync(dbPath)) fail(`database not found: ${dbPath}`)

  const report = { db: dbPath, dryRun: opts.dryRun, steps: [] }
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

    // Checked before `isMigrated()`: a database from a newer build also lacks
    // `memories.conclusion`, so it would otherwise be reported as migrated.
    //
    // A v4 database (a later script already ran) is the one harmless case: the
    // version it wanted is certainly present, so re-running this out of order
    // must not fail an upgrade script chain. Anything further ahead is still
    // refused — this build cannot know what it contains.
    if (userVersion(db) > SCHEMA_VERSION) {
      if (userVersion(db) === SCHEMA_VERSION + 1) {
        step('skip', { reason: `already schema v${userVersion(db)}, past this script's v${SCHEMA_VERSION}` })
        report.result = 'already-migrated'
        return finish(db, report)
      }
      step('abort', { reason: `user_version ${userVersion(db)} is newer than this script (${SCHEMA_VERSION})` })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }

    if (isMigrated(db)) {
      step('skip', { reason: `already schema v${SCHEMA_VERSION} without memories.conclusion` })
      report.result = 'already-migrated'
      return finish(db, report)
    }

    const before = {
      memories: tableCount(db, 'memories'),
      episodes: tableCount(db, 'episodes'),
      links: tableCount(db, 'episode_memory'),
      memorySampleIds: sampleIds(db, 'memories', 'ts_end, id'),
      episodeSampleIds: sampleIds(db, 'episodes', 'created_at, id'),
      fkViolations: foreignKeyViolations(db),
      hasConclusion: hasColumn(db, 'memories', 'conclusion'),
      episodesWithConclusion:
        existingTables(db).includes('episodes') && hasColumn(db, 'episodes', 'conclusion')
          ? db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE conclusion IS NOT NULL').get().n
          : null,
    }
    report.before = before
    step('preflight.counts', {
      memories: before.memories,
      episodes: before.episodes,
      links: before.links,
      hasMemoriesConclusion: before.hasConclusion,
      episodesWithConclusion: before.episodesWithConclusion,
    })

    if (opts.dryRun) {
      step('dry-run', {
        wouldRebuild: ['memories'],
        wouldClearConclusions: before.episodesWithConclusion,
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

      // A v1 database has no `episodes.conclusion` at all — only v2 added it.
      // Add it so the result matches `src/db.js`'s v3 shape regardless of which
      // schema this script started from; a v2 file already has it and only needs
      // clearing.
      if (hasColumn(db, 'episodes', 'conclusion')) {
        const cleared = db.prepare("UPDATE episodes SET conclusion = NULL WHERE conclusion IS NOT NULL").run()
        step('episodes.conclusion_cleared', { rows: Number(cleared.changes ?? 0) })
      } else {
        db.exec('ALTER TABLE episodes ADD COLUMN conclusion TEXT')
        step('episodes.conclusion_added', { note: 'came from a schema older than v2' })
      }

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
      fkViolations: foreignKeyViolations(db),
      integrity: integrityOk(db),
      userVersion: userVersion(db),
      hasConclusion: hasColumn(db, 'memories', 'conclusion'),
      episodesHasConclusion: hasColumn(db, 'episodes', 'conclusion'),
      episodesWithConclusion: hasColumn(db, 'episodes', 'conclusion')
        ? db.prepare('SELECT COUNT(*) AS n FROM episodes WHERE conclusion IS NOT NULL').get().n
        : -1,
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
    if (after.fkViolations !== 0) problems.push(`foreign_key_check ${after.fkViolations} violations`)
    if (!after.integrity) problems.push('integrity_check not ok')
    if (after.userVersion !== SCHEMA_VERSION) problems.push(`user_version ${after.userVersion}`)
    if (after.hasConclusion) problems.push('memories.conclusion still present')
    if (!after.episodesHasConclusion) problems.push('episodes.conclusion missing after migration')
    if (after.episodesWithConclusion !== 0) problems.push(`episodes.conclusion ${after.episodesWithConclusion} rows not NULL`)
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
      if (report.backup) console.error(`migrate-v3: restore with: copy "${report.backup}" over "${dbPath}"`)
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

/** `<dir>/backup/engram-<YYYYMMDD-HHmmss>.db` next to the database. */
function backupPath(dbPath) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return join(dirname(dbPath), 'backup', `engram-${stamp}.db`)
}

function finish(db, report) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

main()
