import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { convertSummary } from '../scripts/migrate-v4.mjs'

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-v4.mjs')

/** A v3 database: `memories` still has `summary`, no `user_text`. */
function makeV3Database(path) {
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
      bytes INTEGER NOT NULL, content_bytes INTEGER NOT NULL DEFAULT 0,
      vec BLOB, vec_scale REAL
    );
    CREATE UNIQUE INDEX idx_mem_turn ON memories(session_id, turn) WHERE turn IS NOT NULL;
    CREATE INDEX idx_mem_hits ON memories(hits, ts_end);
    CREATE INDEX idx_mem_project ON memories(project, ts_end DESC);
    CREATE INDEX idx_mem_time ON memories(ts_end DESC);
    CREATE TABLE episode_memory (
      episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      linked_at INTEGER NOT NULL,
      PRIMARY KEY (episode_id, memory_id)
    );
    CREATE INDEX idx_em_memory ON episode_memory(memory_id);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    PRAGMA user_version = 3;
  `)

  const insEp = db.prepare(
    `INSERT INTO episodes (id, created_at, trigger, session_id, project, cwd, ts_start, ts_end,
       title, action, flow, outcome, outcome_note, tags, memory_count, hits, conclusion, bytes)
     VALUES (?, ?, 'explicit_save', 's1', 'p', '/p', ?, ?, ?, ?, '[]', 'success', '', '[]', ?, 0, ?, 100)`,
  )
  const insMem = db.prepare(
    `INSERT INTO memories (id, session_id, turn, project, cwd, ts_start, ts_end, title, summary, flow,
       outcome, outcome_note, tags, content, content_state, hits, bytes, content_bytes)
     VALUES (?, 's1', ?, 'p', '/p', ?, ?, ?, ?, '[]', 'success', '', '[]', 'x', 'full', 0, 10, 1)`,
  )
  const link = db.prepare('INSERT INTO episode_memory (episode_id, memory_id, linked_at) VALUES (?, ?, ?)')

  // The three shapes the conversion has to tell apart.
  const summaries = [
    '改成 AI 写结论（运行 5 条命令，修改 3 个文件）；流程：运行 npm test → 修改 src/a.js；结果：成功',
    '纯聊天，没有工具调用；结果：成功',
    '执行 3 次工具调用（运行 3 条命令）；流程：运行 A → 运行 B；结果：成功',
  ]
  for (let e = 1; e <= 3; e += 1) {
    insEp.run(`ep_${e}`, e * 1000, e * 1000, e * 1000 + 500, `t${e}`, `a${e}`, 2)
  }
  for (let m = 1; m <= 12; m += 1) {
    insMem.run(`mem_${m}`, m, m * 500, m * 500 + 100, `t${m}`, summaries[(m - 1) % summaries.length])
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
    const cols = db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
    const memoryRows = cols.includes('user_text')
      ? db.prepare('SELECT id, user_text FROM memories ORDER BY id').all()
      : db.prepare('SELECT id, summary AS user_text FROM memories ORDER BY id').all()
    return {
      counts,
      memoryCols: cols,
      userVersion: db.prepare('PRAGMA user_version').get().user_version,
      integrity: Object.values(db.prepare('PRAGMA integrity_check').get())[0],
      fk: db.prepare('PRAGMA foreign_key_check').all().length,
      memoryIds: db.prepare('SELECT id FROM memories ORDER BY id').all().map((r) => r.id),
      linkPairs: db.prepare('SELECT episode_id, memory_id FROM episode_memory ORDER BY episode_id, memory_id').all(),
      memoryRows,
      indexNames: db
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_mem_%' ORDER BY name")
        .all()
        .map((r) => r.name),
    }
  } finally {
    db.close()
  }
}

// Stdio goes through files: this sandbox denies piped stdio, and `execFileSync`
// with the default pipes fails with EPERM before the child even runs.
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
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate4-'))
  const path = join(dir, 'engram.db')
  try {
    makeV3Database(path)
    fn(path, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('convertSummary keeps only the wording and drops the flow and counters', () => {
  assert.deepEqual(convertSummary('改成 AI 写结论（运行 5 条命令，修改 3 个文件）；流程：A → B；结果：成功'), {
    value: '改成 AI 写结论',
    kind: 'text',
  })
  assert.deepEqual(convertSummary('修一下（运行 2 条命令）；流程：运行 A；结果：失败'), {
    value: '修一下',
    kind: 'text',
  })
  // No 「；流程：」 separator: carried over whole, counters still removed.
  assert.deepEqual(convertSummary('纯聊天（修改 1 个文件）'), { value: '纯聊天', kind: 'whole' })
  assert.deepEqual(convertSummary('执行 3 次工具调用（运行 3 条命令）；流程：A；结果：成功'), {
    value: '执行 3 次工具调用',
    kind: 'text',
  })
  assert.deepEqual(convertSummary('执行 1 次工具调用；结果：成功'), { value: null, kind: 'tool-only' })
  assert.deepEqual(convertSummary(''), { value: null, kind: 'tool-only' })
})

test('a v3 database migrates to v4 without losing a single link', () => {
  withDatabase((path, dir) => {
    const before = snapshot(path)
    assert.equal(before.userVersion, 3)
    assert.ok(before.memoryCols.includes('summary'), 'fixture really is v3')
    assert.equal(before.memoryCols.includes('user_text'), false)

    const result = runScript(SCRIPT, ['--db', path, '--apply', '--no-backup'], dir)
    assert.equal(result.code, 0, JSON.stringify(result.report?.steps?.at(-1)))
    assert.equal(result.report.result, 'migrated')

    const after = snapshot(path)
    assert.equal(after.counts.episode_memory, before.counts.episode_memory, 'episode_memory row count changed')
    assert.deepEqual(after.linkPairs, before.linkPairs, 'individual links changed')
    assert.ok(after.counts.episode_memory > 0, 'the fixture has links at all')

    assert.ok(after.memoryCols.includes('user_text'), 'user_text must exist')
    assert.equal(after.memoryCols.includes('summary'), false, 'memories.summary must be gone')
    assert.equal(after.userVersion, 4)
    assert.equal(after.integrity, 'ok')
    assert.equal(after.fk, 0)
    assert.deepEqual(after.memoryIds, before.memoryIds, 'memory ids preserved')
    assert.equal(after.counts.memories, before.counts.memories)
    assert.equal(after.counts.episodes, before.counts.episodes)
    assert.equal(after.counts.meta, before.counts.meta)
    assert.equal(after.indexNames.length, 4, `memory indexes: ${after.indexNames.join(',')}`)

    // The converted values: wording only, counters gone, tool-only rows NULL.
    const byId = Object.fromEntries(after.memoryRows.map((r) => [r.id, r.user_text]))
    assert.equal(byId.mem_1, '改成 AI 写结论')
    // mem_2 has no separator at all, so it is carried over whole than cut.
    assert.equal(byId.mem_2, '纯聊天，没有工具调用；结果：成功')
    assert.equal(byId.mem_3, '执行 3 次工具调用')
    assert.equal(byId.mem_3.includes('条命令'), false, 'the counter is gone')
    assert.equal(after.memoryRows.filter((r) => r.user_text === null).length, 0, 'text rule leaves nothing NULL')

    // Report counts what the conversion did.
    assert.deepEqual(result.report.conversion, { text: 8, whole: 4, 'tool-only': 0 })
    assert.ok(existsSync(path))
  })
})

test('running the migration twice reports already-v4 and changes nothing', () => {
  withDatabase((path, dir) => {
    assert.equal(runScript(SCRIPT, ['--db', path, '--apply', '--no-backup'], dir).code, 0)
    const first = snapshot(path)

    const second = runScript(SCRIPT, ['--db', path, '--apply', '--no-backup'], dir)
    assert.equal(second.code, 0, JSON.stringify(second.report))
    assert.equal(second.report.result, 'already-v4')

    const after = snapshot(path)
    assert.deepEqual(after.counts, first.counts)
    assert.deepEqual(after.memoryCols, first.memoryCols)
    assert.deepEqual(after.memoryRows, first.memoryRows)
    assert.equal(after.userVersion, first.userVersion)
  })
})

test('the default is a dry run: it reports the plan and writes nothing', () => {
  withDatabase((path, dir) => {
    const before = snapshot(path)
    for (const args of [['--db', path], ['--db', path, '--dry-run']]) {
      const result = runScript(SCRIPT, args, dir)
      assert.equal(result.code, 0, JSON.stringify(result.report))
      assert.equal(result.report.result, 'dry-run-ok')
      assert.equal(result.report.dryRun, true)
      assert.deepEqual(result.report.conversion, { text: 8, whole: 4, 'tool-only': 0 })
      assert.equal(result.report.backup, undefined, 'a dry run takes no backup')
    }
    const after = snapshot(path)
    assert.deepEqual(after.memoryCols, before.memoryCols, 'dry run must not alter the table')
    assert.equal(after.userVersion, before.userVersion, 'dry run must not bump the version')
    assert.deepEqual(after.counts, before.counts)
    assert.equal(existsSync(join(dir, 'backup')), false, 'dry run writes no backup')
  })
})

test('--apply takes a backup before writing', () => {
  withDatabase((path, dir) => {
    const result = runScript(SCRIPT, ['--db', path, '--apply'], dir)
    assert.equal(result.code, 0, JSON.stringify(result.report))
    assert.ok(result.report.backup, 'the report names the backup')
    assert.ok(existsSync(result.report.backup), 'the backup file exists')
    // The backup is still the v3 shape: that is what a rollback restores.
    const backup = new DatabaseSync(result.report.backup, { readOnly: true })
    try {
      const cols = backup.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
      assert.ok(cols.includes('summary'))
      assert.equal(cols.includes('user_text'), false)
    } finally {
      backup.close()
    }
  })
})

test('a database older than v3 is refused and left untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate4-old-'))
  try {
    const path = join(dir, 'old.db')
    const db = new DatabaseSync(path)
    db.exec(`
      CREATE TABLE memories (id TEXT PRIMARY KEY, summary TEXT NOT NULL);
      CREATE TABLE episodes (id TEXT PRIMARY KEY);
      CREATE TABLE episode_memory (episode_id TEXT, memory_id TEXT, PRIMARY KEY (episode_id, memory_id));
      PRAGMA user_version = 2;
    `)
    db.close()
    const before = snapshot(path)

    const result = runScript(SCRIPT, ['--db', path, '--apply'], dir)
    assert.equal(result.code, 1)
    assert.equal(result.report.result, 'refused')
    const after = snapshot(path)
    assert.equal(after.userVersion, before.userVersion, 'a refused run must not bump the version')
    assert.deepEqual(after.memoryCols, before.memoryCols)
    assert.ok(result.report.steps.some((s) => s.hint && s.hint.includes('migrate-v2')), 'the refusal names the right script')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a fresh database with no memories table is skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-migrate4-empty-'))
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

test('a v4 database still costs nothing when migrate-v3 is pointed at it', () => {
  withDatabase((path, dir) => {
    assert.equal(runScript(SCRIPT, ['--db', path, '--apply', '--no-backup'], dir).code, 0)
    const before = snapshot(path)
    const v3 = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate-v3.mjs')
    const result = runScript(v3, ['--db', path, '--no-backup'], dir)
    assert.equal(result.code, 0, JSON.stringify(result.report))
    assert.equal(result.report.result, 'already-migrated')
    const after = snapshot(path)
    assert.deepEqual(after.memoryCols, before.memoryCols, 'v3 script must not touch a v4 table')
    assert.deepEqual(after.counts, before.counts)
  })
})
