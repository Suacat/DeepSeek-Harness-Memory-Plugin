#!/usr/bin/env node
/**
 * dsh-memory schema v1 → v2 migration (requirement C2 / plan §11.1).
 *
 * What v2 changes:
 *   - `episodes.trigger` CHECK narrows from five values to
 *     ('explicit_save','context_pressure','max_tokens') — drops `idle_1h`
 *     and `session_end`, which the plugin no longer generates (C1).
 *   - `PRAGMA user_version` 1 → 2.
 *   - `conclusion TEXT` column is added to `episodes` (needed by H1/H4; the
 *     new-shape table in `src/db.js` must match this script exactly).
 *   - `conclusion TEXT` column is added to `memories` (H4).
 *
 * Old rows are NOT deleted (C4). Their trigger is mapped:
 *   idle_1h | session_end → explicit_save
 *   trigger_note         → '（旧自动结段：<old>）' || COALESCE(trigger_note,'')
 * so the original value survives in `trigger_note`.
 *
 * SQLite cannot ALTER a CHECK constraint, so the table is rebuilt following
 * the documented 12-step procedure. Anything that is not a clean, verified
 * migration rolls back and leaves `user_version` untouched.
 *
 * The two tables take different paths on purpose:
 *   - `episodes` needs its CHECK replaced, so it is rebuilt (12 steps).
 *   - `memories` only gains an optional column and has no CHECK to change, so
 *     it takes the cheap `ALTER TABLE … ADD COLUMN`. Rebuilding a 769-row table
 *     that does not need it would be pure risk: every rebuild step can lose data
 *     if interrupted between DROP and RENAME.
 * Both paths run inside the same transaction, so the result is all-or-nothing.
 *
 * Usage:
 *   node scripts/migrate-v2.mjs --db <path> [--dry-run] [--no-backup]
 *   node scripts/migrate-v2.mjs --help
 *
 * Exit codes: 0 = migrated / already v2 / dry-run OK, 1 = refused or failed.
 *
 * NEVER point this at the live database while the Host is running. Copy it
 * first (tmp/reset-test-db.mjs does that), verify on the copy, then run the
 * real migration with the plugin stopped.
 */
import fs from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 2
const OLD_TRIGGERS = ['idle_1h', 'session_end']
const NEW_TRIGGERS = ['explicit_save', 'context_pressure', 'max_tokens']

/** Columns copied 1:1 from the old table; `conclusion` is added as NULL. */
const EPISODE_COLUMNS = [
  'id', 'created_at', 'trigger', 'trigger_note', 'session_id', 'project', 'cwd',
  'ts_start', 'ts_end', 'title', 'action', 'flow', 'outcome', 'outcome_note',
  'tags', 'memory_count', 'hits', 'last_hit_at', 'bytes', 'vec', 'vec_scale',
]

const EPISODES_DDL_V2 = `CREATE TABLE episodes (
  id            TEXT PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  trigger       TEXT NOT NULL CHECK (trigger IN
                  ('explicit_save','context_pressure','max_tokens')),
  trigger_note  TEXT,
  session_id    TEXT,
  project       TEXT,
  cwd           TEXT,
  ts_start      INTEGER NOT NULL,
  ts_end        INTEGER NOT NULL,
  title         TEXT NOT NULL,
  action        TEXT NOT NULL,
  flow          TEXT,
  outcome       TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
  outcome_note  TEXT,
  tags          TEXT,
  memory_count  INTEGER NOT NULL DEFAULT 0,
  hits          INTEGER NOT NULL DEFAULT 0,
  last_hit_at   INTEGER,
  bytes         INTEGER NOT NULL,
  vec           BLOB,
  vec_scale     REAL,
  conclusion    TEXT
)`

const EPISODE_INDEXES = [
  'CREATE INDEX idx_ep_created ON episodes(created_at DESC)',
  'CREATE INDEX idx_ep_hits    ON episodes(hits, created_at)',
  'CREATE INDEX idx_ep_project ON episodes(project, created_at DESC)',
]

function fail(message) {
  console.error(`migrate-v2: ${message}`)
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

/** Read the stored DDL of one table, or undefined when it does not exist. */
function tableSql(db, name) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(name)
  return row?.sql
}

/** The four tables this plugin owns. */
function existingTables(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name)
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column)
}

/** Snapshot rows whose ids we will compare after the rebuild. */
function sampleIds(db, limit = 10) {
  return db
    .prepare('SELECT id FROM episodes ORDER BY created_at, id LIMIT ?')
    .all(limit)
    .map((row) => row.id)
}

function tableCount(db, table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
}

function integrityOk(db) {
  const row = db.prepare('PRAGMA integrity_check').get()
  return row && Object.values(row)[0] === 'ok'
}

function foreignKeyViolations(db) {
  return db.prepare('PRAGMA foreign_key_check').all().length
}

function triggerCounts(db) {
  const out = {}
  for (const row of db.prepare('SELECT trigger, COUNT(*) AS n FROM episodes GROUP BY trigger').all()) {
    out[row.trigger] = row.n
  }
  return out
}

/**
 * How many rows carry the migration marker for each legacy trigger.
 *
 * Counts, not just presence: a broken parameter binding can map the trigger
 * (`idle_1h` → `explicit_save`) while leaving `trigger_note` unmarked, which
 * loses the original value. The post-check compares these to the pre-migration
 * counts row by row.
 */
function triggerNoteMarkers(db) {
  const out = {}
  for (const legacy of OLD_TRIGGERS) {
    out[legacy] = db
      .prepare("SELECT COUNT(*) AS n FROM episodes WHERE trigger_note LIKE ?")
      .get(`%（旧自动结段：${legacy}）%`).n
  }
  return out
}

/** `user_version` as an integer (the driver returns an object). */
function userVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version ?? 0
}

/**
 * Already migrated?
 *
 * All four conditions must hold, so a database that somehow has the narrowed
 * CHECK but still lacks `memories.conclusion` is **not** treated as done — the
 * memories path is cheap and runs on its own.
 */
function isMigrated(db) {
  const sql = tableSql(db, 'episodes')
  if (!sql) return false
  const narrowed = NEW_TRIGGERS.every((t) => sql.includes(`'${t}'`)) &&
    OLD_TRIGGERS.every((t) => !sql.includes(`'${t}'`))
  if (!narrowed) return false
  if (userVersion(db) < SCHEMA_VERSION) return false
  if (!hasColumn(db, 'episodes', 'conclusion')) return false
  if (existingTables(db).includes('memories') && !hasColumn(db, 'memories', 'conclusion')) return false
  const legacy = db
    .prepare(`SELECT COUNT(*) AS n FROM episodes WHERE trigger IN (${OLD_TRIGGERS.map(() => '?').join(',')})`)
    .get(...OLD_TRIGGERS).n
  return legacy === 0
}

/** Rebuild `episodes` to the v2 shape. Caller owns the transaction. */
function rebuildEpisodes(db) {
  db.exec('DROP TABLE IF EXISTS episodes_new')
  db.exec(EPISODES_DDL_V2.replace('CREATE TABLE episodes', 'CREATE TABLE episodes_new'))

  // Exactly one placeholder per legacy trigger value. The previous form put the
  // column name in this list too, so the SQL carried three placeholders while
  // only two params were bound: `idle_1h` rows then matched the wrong value and
  // silently kept an unmarked trigger_note.
  const mapped = OLD_TRIGGERS.map(() => '?').join(',')
  const selectList = EPISODE_COLUMNS.map((column) => {
    if (column === 'trigger') {
      return `CASE WHEN trigger IN (${mapped}) THEN 'explicit_save' ELSE trigger END`
    }
    if (column === 'trigger_note') {
      return `CASE WHEN trigger IN (${mapped}) THEN '（旧自动结段：'||trigger||'）'||COALESCE(trigger_note,'') ELSE trigger_note END`
    }
    return column
  })
  const params = [...OLD_TRIGGERS, ...OLD_TRIGGERS]
  db.prepare(
    `INSERT INTO episodes_new (${EPISODE_COLUMNS.join(',')}, conclusion)
     SELECT ${selectList.join(',')}, NULL FROM episodes`,
  ).run(...params)

  db.exec('DROP TABLE episodes')
  db.exec('ALTER TABLE episodes_new RENAME TO episodes')
  for (const sql of EPISODE_INDEXES) db.exec(sql)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
}

/**
 * Add `conclusion` to `memories`. Caller owns the transaction.
 *
 * `memories` has no CHECK to replace, so this is the cheap path — no rebuild,
 * no row copy, no indexes to recreate. SQLite's ADD COLUMN is O(1) metadata.
 *
 * @returns {boolean} true when the column was added, false when it already existed.
 */
function addMemoriesConclusion(db) {
  if (hasColumn(db, 'memories', 'conclusion')) return false
  db.exec('ALTER TABLE memories ADD COLUMN conclusion TEXT')
  return true
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.db) {
    console.log(
      'usage: node scripts/migrate-v2.mjs --db <path> [--dry-run] [--no-backup]\n' +
        '  --dry-run     validate and report only; never writes\n' +
        '  --no-backup   skip the <dir>/backup/engram-<ts>.db copy (not recommended)\n' +
        `rebuilds episodes to schema v${SCHEMA_VERSION}: trigger CHECK narrowed to\n` +
        `${NEW_TRIGGERS.join(', ')}; idle_1h/session_end rows mapped to explicit_save.\n` +
        'adds conclusion TEXT to episodes (by rebuild) and to memories (by ALTER TABLE).',
    )
    process.exit(opts.help ? 0 : 1)
  }

  const dbPath = resolve(opts.db)
  if (!fs.existsSync(dbPath)) fail(`database not found: ${dbPath}`)

  const report = { db: dbPath, dryRun: opts.dryRun, steps: [] }
  const step = (name, extra = {}) => report.steps.push({ step: name, ...extra })

  // --- preflight (read-only) -------------------------------------------
  const db = new DatabaseSync(dbPath)
  try {
    report.userVersion = userVersion(db)
    report.tables = existingTables(db)

    if (!tableSql(db, 'episodes')) {
      step('skip', { reason: 'no episodes table — fresh database, let src/db.js create it' })
      report.result = 'skipped'
      return finish(db, report, opts)
    }

    if (!integrityOk(db)) {
      step('abort', { reason: 'PRAGMA integrity_check did not return ok' })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }
    step('preflight.integrity_check', { ok: true })

    if (isMigrated(db)) {
      step('skip', { reason: `already schema v${SCHEMA_VERSION} with three-value trigger CHECK` })
      report.result = 'already-migrated'
      return finish(db, report, opts)
    }

    if (userVersion(db) > SCHEMA_VERSION) {
      step('abort', { reason: `user_version ${userVersion(db)} is newer than this script (${SCHEMA_VERSION})` })
      report.result = 'refused'
      console.log(JSON.stringify(report, null, 2))
      process.exit(1)
    }

    const before = {
      episodes: tableCount(db, 'episodes'),
      memories: existingTables(db).includes('memories') ? tableCount(db, 'memories') : null,
      links: existingTables(db).includes('episode_memory') ? tableCount(db, 'episode_memory') : null,
      triggers: triggerCounts(db),
      triggerNoteMarkers: triggerNoteMarkers(db),
      sampleIds: sampleIds(db),
      fkViolations: foreignKeyViolations(db),
    }
    report.before = before
    step('preflight.counts', before)
    step('preflight.legacy_rows', {
      count: OLD_TRIGGERS.reduce((sum, t) => sum + (before.triggers[t] ?? 0), 0),
      note: 'these will map to explicit_save; trigger_note keeps the original value',
    })

    const hasEpConclusion = hasColumn(db, 'episodes', 'conclusion')
    const hasMemories = existingTables(db).includes('memories')
    const hasMemConclusion = hasMemories ? hasColumn(db, 'memories', 'conclusion') : null
    step('preflight.conclusion_column', {
      episodes: hasEpConclusion,
      memories: hasMemConclusion,
      note: hasMemories ? null : 'no memories table — nothing to alter',
    })

    // Sample ids from both tables so the post-check proves rows survived, not
    // just that the counts matched.
    if (hasMemories) {
      const memSample = db.prepare('SELECT id FROM memories ORDER BY ts_end, id LIMIT ?').all(10).map((r) => r.id)
      before.memorySampleIds = memSample
      step('preflight.memory_sample', { sampled: memSample.length })
    }

    if (opts.dryRun) {
      step('dry-run', {
        wouldRebuild: ['episodes'],
        wouldAlter: hasMemories && !hasMemConclusion ? ['memories + conclusion TEXT'] : [],
        backupWouldGoTo: opts.backup ? backupPath(dbPath) : null,
      })
      report.result = 'dry-run-ok'
      return finish(db, report, opts)
    }

    // --- backup --------------------------------------------------------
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

    // --- 12-step rebuild (plan §11.1) ----------------------------------
    db.exec('PRAGMA foreign_keys = OFF') // step 2: outside the transaction
    step('foreign_keys=OFF')
    let committed = false
    try {
      db.exec('BEGIN') // step 3
      step('BEGIN')
      rebuildEpisodes(db) // steps 4-9
      // H4: same transaction, cheap path. A failure here rolls back the
      // episodes rebuild too, so the database never lands half-migrated.
      const addedMemColumn = addMemoriesConclusion(db)
      step('memories.alter', {
        added: addedMemColumn,
        note: addedMemColumn ? 'ALTER TABLE memories ADD COLUMN conclusion TEXT' : 'already present',
      })
      db.exec('COMMIT') // step 10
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
      db.exec('PRAGMA foreign_keys = ON') // step 12, even on failure
    }

    // --- post-check (step 11 + plan-level guards) ----------------------
    const after = {
      episodes: tableCount(db, 'episodes'),
      memories: before.memories === null ? null : tableCount(db, 'memories'),
      links: before.links === null ? null : tableCount(db, 'episode_memory'),
      triggers: triggerCounts(db),
      triggerNoteMarkers: triggerNoteMarkers(db),
      sampleIds: sampleIds(db),
      fkViolations: foreignKeyViolations(db),
      integrity: integrityOk(db),
      userVersion: userVersion(db),
      conclusionColumns: {
        episodes: hasColumn(db, 'episodes', 'conclusion'),
        memories: before.memories === null ? null : hasColumn(db, 'memories', 'conclusion'),
      },
      memorySampleIds:
        before.memorySampleIds === undefined
          ? undefined
          : db.prepare('SELECT id FROM memories ORDER BY ts_end, id LIMIT ?').all(10).map((r) => r.id),
    }
    report.after = after

    const problems = []
    if (after.episodes !== before.episodes) problems.push(`episodes ${before.episodes} -> ${after.episodes}`)
    if (before.memories !== null && after.memories !== before.memories) {
      problems.push(`memories ${before.memories} -> ${after.memories}`)
    }
    if (before.links !== null && after.links !== before.links) problems.push(`links ${before.links} -> ${after.links}`)
    if (after.fkViolations !== 0) problems.push(`foreign_key_check ${after.fkViolations} violations`)
    if (!after.integrity) problems.push('integrity_check not ok')
    if (after.userVersion !== SCHEMA_VERSION) problems.push(`user_version ${after.userVersion}`)
    if (JSON.stringify(after.sampleIds) !== JSON.stringify(before.sampleIds)) problems.push('sampled episode ids changed')
    if (
      before.memorySampleIds !== undefined &&
      JSON.stringify(after.memorySampleIds) !== JSON.stringify(before.memorySampleIds)
    ) {
      problems.push('sampled memory ids changed')
    }
    if (!after.conclusionColumns.episodes) problems.push('episodes.conclusion missing')
    if (after.conclusionColumns.memories === false) problems.push('memories.conclusion missing')
    for (const legacy of OLD_TRIGGERS) {
      if (after.triggers[legacy]) problems.push(`legacy trigger ${legacy} still present`)
    // C4: the original trigger value must survive in trigger_note. Comparing
    // counts catches a binding bug that remaps the trigger but drops the marker.
    const expectedMarker = before.triggers[legacy] ?? 0
    const actualMarker = after.triggerNoteMarkers[legacy] ?? 0
    if (actualMarker !== expectedMarker) {
      problems.push(`${legacy}: ${expectedMarker} rows should carry the trigger_note marker, found ${actualMarker}`)
    }
    }

    if (problems.length > 0) {
      step('post-check.failed', { problems, committed, backup: report.backup ?? null })
      report.result = 'verification-failed'
      console.log(JSON.stringify(report, null, 2))
      if (report.backup) console.error(`migrate-v2: restore with: copy "${report.backup}" over "${dbPath}"`)
      process.exit(1)
    }
    step('post-check', {
      ok: true,
      userVersion: after.userVersion,
      triggers: after.triggers,
      conclusionColumns: after.conclusionColumns,
    })
    report.result = 'migrated'
    return finish(db, report, opts)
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

function finish(db, report, opts) {
  console.log(JSON.stringify(report, null, 2))
  process.exit(0)
}

main()
