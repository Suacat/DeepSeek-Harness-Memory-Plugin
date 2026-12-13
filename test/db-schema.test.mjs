import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION, Store } from '../src/db.js'

/** A brand-new database directory; every case builds from scratch. */
function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-schema-'))
  const path = join(dir, 'fresh.db')
  const store = new Store(path)
  try {
    fn(store, path, dir)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The literals inside `trigger TEXT NOT NULL CHECK (trigger IN (...))`. */
function triggerValues(sql) {
  const match = sql.match(/trigger IN\s*\(([^)]*)\)/)
  assert.ok(match, 'episodes.trigger must carry a CHECK (trigger IN ...) clause')
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
}

function insertEpisode(db, id, trigger) {
  db.prepare(
    `INSERT INTO episodes
       (id, created_at, trigger, ts_start, ts_end, title, action, outcome, bytes)
     VALUES (?, 1, ?, 1, 1, 't', 'a', 'success', 1)`,
  ).run(id, trigger)
}

// --- C2: a fresh database only knows the three surviving triggers -----------

test('a fresh database narrows the episode trigger CHECK to three values', () => {
  withStore((store) => {
    const sql = store.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='episodes'").get().sql
    const values = triggerValues(sql)
    assert.deepEqual(values.sort(), ['context_pressure', 'explicit_save', 'max_tokens'].sort())
    assert.equal(values.includes('idle_1h'), false, 'idle_1h is no longer a legal trigger')
    assert.equal(values.includes('session_end'), false, 'session_end is no longer a legal trigger')
  })
})

test('a fresh database is stamped user_version 2', () => {
  withStore((store) => {
    assert.equal(SCHEMA_VERSION, 2)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 2)
  })
})

test('the three surviving triggers are accepted and the two removed ones are rejected', () => {
  withStore((store) => {
    for (const trigger of ['explicit_save', 'context_pressure', 'max_tokens']) {
      assert.doesNotThrow(() => insertEpisode(store.db, `ok-${trigger}`, trigger), `${trigger} must insert`)
    }
    for (const trigger of ['idle_1h', 'session_end']) {
      assert.throws(
        () => insertEpisode(store.db, `bad-${trigger}`, trigger),
        /CHECK constraint failed|constraint/i,
        `${trigger} must be rejected by the CHECK`,
      )
    }
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episodes').get().n, 3)
  })
})

// --- the fresh shape keeps everything the rest of the code relies on --------

test('a fresh database still has the four tables and eight indexes', () => {
  withStore((store) => {
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name)
    assert.deepEqual(tables, ['episode_memory', 'episodes', 'memories', 'meta'])

    const indexes = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name")
      .all()
      .map((row) => row.name)
    assert.equal(indexes.length, 8, `expected 8 named indexes, got ${indexes.join(',')}`)
    assert.ok(indexes.includes('idx_mem_turn'), 'the partial unique turn index survives')
  })
})

test('a fresh database keeps the connection pragmas', () => {
  withStore((store) => {
    assert.equal(String(store.db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal')
    assert.equal(store.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  })
})

test('an explicit save still writes and links through the narrowed schema', () => {
  withStore((store) => {
    store.insertEpisode({
      id: 'ep_x',
      createdAt: 1,
      trigger: 'explicit_save',
      triggerNote: null,
      sessionId: 's1',
      project: 'p',
      cwd: '/p',
      tsStart: 1,
      tsEnd: 2,
      title: 't',
      action: 'a',
      flow: [],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      memoryCount: 0,
      bytes: 10,
    })
    store.insertMemory({
      id: 'mem_x',
      sessionId: 's1',
      turn: 1,
      project: 'p',
      cwd: '/p',
      tsStart: 1,
      tsEnd: 2,
      title: 't',
      summary: 's',
      flow: [],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      content: 'body',
      contentState: 'full',
      bytes: 10,
      contentBytes: 4,
    })
    store.linkEpisode('ep_x', ['mem_x'], 3)
    assert.deepEqual(store.episodeMemoryIds('ep_x'), ['mem_x'])
    assert.equal(store.getEpisode('ep_x').memoryCount, 1)
    assert.equal(store.counts().entries, 2)
  })
})

test('opening an existing database does not rewrite its schema version downward', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-schema-'))
  const path = join(dir, 'fresh.db')
  try {
    const first = new Store(path)
    first.close()
    // Simulate a database that is already ahead of this build.
    const raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version = 7')
    raw.close()

    const second = new Store(path)
    const version = second.db.prepare('PRAGMA user_version').get().user_version
    second.close()
    assert.equal(version, 7, 'an older build must not stamp its own version over a newer one')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
