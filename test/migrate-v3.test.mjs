import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-v3.mjs')

/** A v2 database with the shape this project shipped before v3. */
function makeV2Database(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE episodes (
      id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
      trigger TEXT NOT NULL CHECK (trigger IN ('explicit_save','context_pressure','max_tokens')),
      trigger_note TEXT, session_id TEXT, project TEXT, cwd TEXT,
      ts_start INTEGER NOT NULL, ts_end INTEGER NOT NULL, title TEXT NOT NULL,
      action TEXT NOT NULL, flow TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
      outcome_note TEXT, tags TEXT, memory_count INTEGER NOT NULL DEFAULT 0,
      hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
      conclusion TEXT, bytes INTEGER NOT NULL, vec BLOB, vec_scale REAL
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER, project TEXT, cwd TEXT,
      ts_start INTEGER NOT NULL, ts_end INTEGER NOT NULL, title TEXT NOT NULL,
      summary TEXT NOT NULL, flow TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('success','failure','partial')),
      outcome_note TEXT, tags TEXT, content TEXT,
      content_state TEXT NOT NULL DEFAULT 'full' CHECK (content_state IN ('full','trimmed','never')),
      trimmed_at INTEGER, hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
      conclusion TEXT, bytes INTEGER NOT NULL, content_bytes INTEGER NOT NULL DEFAULT 0,
      vec BLOB, vec_scale REAL
    );
    CREATE UNIQUE INDEX idx_mem_turn ON memories(session_id, turn) WHERE turn IS NOT NULL;
    CREATE INDEX idx_mem_hits ON memories(hits, ts_end);
    CREATE TABLE episode_memory (
      episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      linked_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, memory_id)
    );
    CREATE INDEX idx_em_memory ON episode_memory(memory_id);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    PRAGMA user_version = 2;
  `)

  const insEp = db.prepare(
    `INSERT INTO episodes (id, created_at, trigger, session_id, project, cwd, ts_start, ts_end,
       title, action, flow, outcome, outcome_note, tags, memory_count, hits, conclusion, bytes)
     VALUES (?, ?, 'explicit_save', 's1', 'p', '/p', ?, ?, ?, ?, '[]', 'success', '', '[]', ?, 0, ?, 100)`,
  )
  const insMem = db.prepare(
    `INSERT INTO memories (id, session_id, turn, project, cwd, ts_start, ts_end, title, summary, flow,
       outcome, outcome_note, tags, content, content_state, hits, conclusion, bytes, content_bytes)
     VALUES (?, 's1', ?, 'p', '/p', ?, ?, ?, ?, '[]', 'success', '', '[]', 'x', 'full', 0, ?, 10, 1)`,
  )
  const link = db.prepare('INSERT INTO episode_memory (episode_id, memory_id, linked_at) VALUES (?, ?, ?)')

  // 3 episodes, 12 memories, 9 links — enough to notice a cascade wipe.
  for (let e = 1; e <= 3; e += 1) {
    insEp.run(`ep_${e}`, e * 1000, e * 1000, e * 1000 + 500, `t${e}`, `a${e}`, 2, e <= 2 ? `提交 abc123${e}` : null)
  }
  for (let m = 1; m <= 12; m += 1) {
    insMem.run(`mem_${m}`, m, m * 500, m * 500 + 100, `t${m}`, `s${m}`, m <= 5 ? `提交 deadbe${m}` : null)
  }
  for (let m = 1; m <= 9; m += 1) link.run(`ep_${((m - 1) % 3) + 1}`, `mem_${m}`, m)
  db.close()
}

function snapshot(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name)
    const counts = {}
    for (const t of tables) counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n
    return {
      counts,
      memoryCols: db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name),
      episodeCols: db.prepare('PRAGMA table_info(episodes)').all().map((c) => c.name),
      userVersion: db.prepare('PRAGMA user_version').get().user_version,
      integrity: Object.values(db.prepare('PRAGMA integrity_check').get())[0],
      fk: db.prepare('PRAGMA foreign_key_check').all().length,
      episodeConclusions: db.prepare('SELECT id, conclusion FROM episodes ORDER BY id').all(),
      memoryIds: db.prepare('SELECT id FROM memories ORDER BY id').all().map((r) => r.id),
      linkPairs: db.prepare('SELECT episode_id, memory_id FROM episode_memory ORDER BY episode_id, memory_id').all(),
      indexNames: db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_mem_%' ORDER BY name")
        .all()
        .map((r) => r.name),
    }
  } finally {
    db.close()
  }
}

/**
 * Run a script in a child process and read its JSON report.
 *
 * Stdio goes through files rather than pipes: this sandbox denies piped stdio,
 * and `execFileSync` with the default pipes fails with EPERM before the child
 * even runs.
 */
function runScript(script, args, scratchDir) {
  runScript.n = (runScript.n ?? 0) + 1
  const outFile = join(scratchDir, `run-${runScript.n}.out`)
  const errFile = join(scratchDir, `run-${runScript.n}.err`)
  const result = spawnSync(process.execPath, [script, ...args], {
    stdio: ['ignore', fs.openSync(outFile, 'w'), fs.openSync(errFile, 'w')],
  })
  const stdout = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : ''
  let report = null
  try {
    report = JSON.parse(stdout)
  } catch {
    /* not json */
  }
  return { code: result.status ?? 1, report, stderr: fs.readFileSync(errFile, 'utf8').slice(0, 400) }
}

function withDatabase(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate3-'))
  const path = join(dir, 'engram.db')
  try {
    makeV2Database(path)
    fn(path, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a v2 database migrates to v3 without losing a single link', () => {
  withDatabase((path, dir) => {
    const before = snapshot(path)
    assert.equal(before.userVersion, 2)
    assert.ok(before.memoryCols.includes('conclusion'), 'fixture really is v2')

    const result = runScript(SCRIPT, ['--db', path, '--no-backup'], dir)
    assert.equal(result.code, 0, JSON.stringify(result.report?.steps?.at(-1)))
    assert.equal(result.report.result, 'migrated')

    const after = snapshot(path)

    // The one that matters: episode_memory must survive DROP TABLE memories.
    assert.equal(after.counts.episode_memory, before.counts.episode_memory, 'episode_memory row count changed')
    assert.deepEqual(after.linkPairs, before.linkPairs, 'individual links changed')
    assert.ok(after.counts.episode_memory > 0, 'the fixture has links at all')

    assert.equal(after.memoryCols.includes('conclusion'), false, 'memories.conclusion must be gone')
    assert.equal(after.episodeCols.includes('conclusion'), true, 'episodes.conclusion stays')
    assert.equal(after.userVersion, 3)
    assert.equal(after.integrity, 'ok')
    assert.equal(after.fk, 0)
    assert.deepEqual(after.memoryIds, before.memoryIds, 'memory ids preserved')
    assert.equal(after.counts.memories, before.counts.memories)
    assert.equal(after.counts.episodes, before.counts.episodes)
    assert.equal(after.counts.meta, before.counts.meta)
    assert.equal(after.indexNames.length, 4, `memory indexes: ${after.indexNames.join(',')}`)

    // Every episode conclusion is cleared, including the ones the old
    // extractor filled in.
    assert.ok(before.episodeConclusions.some((e) => e.conclusion !== null), 'fixture had conclusions')
    assert.ok(after.episodeConclusions.every((e) => e.conclusion === null), 'all conclusions cleared')

    assert.ok(existsSync(path))
    assert.ok(dir)
  })
})

test('running the migration twice reports already-migrated and changes nothing', () => {
  withDatabase((path, dir) => {
    assert.equal(runScript(SCRIPT, ['--db', path, '--no-backup'], dir).code, 0)
    const first = snapshot(path)

    const second = runScript(SCRIPT, ['--db', path, '--no-backup'], dir)
    assert.equal(second.code, 0)
    assert.equal(second.report.result, 'already-migrated')

    const after = snapshot(path)
    assert.deepEqual(after.counts, first.counts)
    assert.deepEqual(after.memoryCols, first.memoryCols)
    assert.equal(after.userVersion, first.userVersion)
  })
})

test('a dry run reports the plan and writes nothing', () => {
  withDatabase((path, dir) => {
    const before = snapshot(path)
    const result = runScript(SCRIPT, ['--db', path, '--dry-run'], dir)
    assert.equal(result.code, 0)
    assert.equal(result.report.result, 'dry-run-ok')
    const after = snapshot(path)
    assert.deepEqual(after.memoryCols, before.memoryCols, 'dry run must not alter the table')
    assert.equal(after.userVersion, before.userVersion, 'dry run must not bump the version')
    assert.deepEqual(after.counts, before.counts)
  })
})

test('a fresh database with no memories table is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate3-empty-'))
  try {
    const path = join(dir, 'empty.db')
    new DatabaseSync(path).close()
    const result = runScript(SCRIPT, ['--db', path], dir)
    assert.equal(result.code, 0)
    assert.equal(result.report.result, 'skipped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a database from a newer build is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate3-newer-'))
  try {
    const path = join(dir, 'future.db')
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE memories (id TEXT PRIMARY KEY); PRAGMA user_version = 9;')
    db.close()
    const result = runScript(SCRIPT, ['--db', path], dir)
    assert.equal(result.code, 1, 'must refuse')
    assert.equal(result.report.result, 'refused')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a v3 database still passes migrate-v2 without error', () => {
  withDatabase((path, dir) => {
    assert.equal(runScript(SCRIPT, ['--db', path, '--no-backup'], dir).code, 0)
    const after = snapshot(path)
    assert.equal(after.userVersion, 3)

    const v2 = resolve(dirname(SCRIPT), 'migrate-v2.mjs')
    const result = runScript(v2, ['--db', path, '--no-backup'], dir)
    assert.equal(result.code, 0, `migrate-v2 refused a v3 database: ${JSON.stringify(result.report?.steps?.at(-1))}`)
    assert.ok(
      ['already-migrated', 'skipped'].includes(result.report.result),
      `expected already-migrated, got ${result.report.result}`,
    )
    const unchanged = snapshot(path)
    assert.equal(unchanged.userVersion, 3, 'migrate-v2 must not touch the version')
    assert.deepEqual(unchanged.memoryCols, after.memoryCols)
    assert.equal(unchanged.counts.episode_memory, after.counts.episode_memory)
  })
})
