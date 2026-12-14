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

test('a fresh database is stamped user_version 3', () => {
  withStore((store) => {
    assert.equal(SCHEMA_VERSION, 4)
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 4)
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
      userText: 's',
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

    // A database from a newer build is refused outright, and the file keeps its
    // version: stamping downwards would silently mislabel a file this build
    // cannot read.
    assert.throws(() => new Store(path), /newer than this build/)
    const check = new DatabaseSync(path, { readOnly: true })
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 7)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- v3: only episodes carry a conclusion --------------------------------

test('v3: a fresh database has conclusion on episodes and not on memories', () => {
  withStore((store) => {
    const ep = store.db.prepare('PRAGMA table_info(episodes)').all().map((c) => c.name)
    const mem = store.db.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
    assert.ok(ep.includes('conclusion'), `episodes columns: ${ep.join(',')}`)
    assert.equal(mem.includes('conclusion'), false, `memories must not have it: ${mem.join(',')}`)
    const type = store.db.prepare("SELECT type FROM pragma_table_info('episodes') WHERE name='conclusion'").get()
    assert.equal(type.type, 'TEXT')
  })
})

test('v3: episodes.conclusion is nullable so stock rows keep NULL', () => {
  withStore((store) => {
    const info = store.db
      .prepare(`SELECT "notnull", dflt_value FROM pragma_table_info('episodes') WHERE name='conclusion'`)
      .get()
    assert.equal(info.notnull, 0, 'episodes.conclusion must accept NULL')
    assert.equal(info.dflt_value, null)
  })
})

test('v3: a conclusion written onto an episode reads back', () => {
  withStore((store) => {
    store.insertEpisode({
      id: 'ep_v3', createdAt: 2, trigger: 'explicit_save', sessionId: 's1', project: 'p',
      cwd: '/p', tsStart: 1, tsEnd: 2, title: 't', action: 'a', flow: [],
      outcome: 'success', outcomeNote: '', tags: [], memoryCount: 0,
      conclusion: '提交 deadbee：docs', bytes: 10,
    })
    assert.equal(store.getEpisode('ep_v3').conclusion, '提交 deadbee：docs')
  })
})

test('v3: an episode written without a conclusion stores NULL', () => {
  withStore((store) => {
    store.insertEpisode({
      id: 'ep_null', createdAt: 2, trigger: 'explicit_save', sessionId: 's1', project: 'p',
      cwd: '/p', tsStart: 1, tsEnd: 2, title: 't', action: 'a', flow: [],
      outcome: 'success', outcomeNote: '', tags: [], memoryCount: 0, bytes: 10,
    })
    const raw = store.db.prepare('SELECT conclusion FROM episodes WHERE id = ?').get('ep_null')
    assert.equal(raw.conclusion, null)
    assert.equal(store.getEpisode('ep_null').conclusion, null)
  })
})

test('v3: a memory object carries no conclusion at all', () => {
  withStore((store) => {
    store.insertMemory({
      id: 'mem_v3', sessionId: 's1', turn: 1, project: 'p', cwd: '/p',
      tsStart: 1, tsEnd: 2, title: 't', userText: 's', flow: [], outcome: 'success',
      outcomeNote: '', tags: [], content: 'x', contentState: 'full', bytes: 10, contentBytes: 1,
      // A stale caller passing the field must not break the insert.
      conclusion: 'should be ignored',
    })
    assert.equal('conclusion' in store.getMemory('mem_v3'), false)
  })
})

// --- the version guard (P6.4) --------------------------------------------

test('opening an older database is refused and the file is left untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-schema-old-'))
  const path = join(dir, 'old.db')
  try {
    // A v2-shaped database (old column names throughout): must be refused by name.
    const raw = new DatabaseSync(path)
    raw.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn INTEGER, project TEXT, cwd TEXT,
        ts_start INTEGER NOT NULL, ts_end INTEGER NOT NULL, title TEXT NOT NULL,
        summary TEXT NOT NULL, flow TEXT, outcome TEXT NOT NULL, outcome_note TEXT, tags TEXT,
        content TEXT, content_state TEXT NOT NULL DEFAULT 'full', trimmed_at INTEGER,
        hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER, conclusion TEXT,
        bytes INTEGER NOT NULL, content_bytes INTEGER NOT NULL DEFAULT 0, vec BLOB, vec_scale REAL
      );
      PRAGMA user_version = 2;
    `)
    raw.close()

    assert.throws(() => new Store(path), /migrate-v4\.mjs/, 'must name the migration script')

    const check = new DatabaseSync(path, { readOnly: true })
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2, 'version must not move')
    const cols = check.prepare('PRAGMA table_info(memories)').all().map((c) => c.name)
    assert.ok(cols.includes('conclusion'), 'the old table must be untouched')
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('opening a brand-new path creates the current schema version', () => {
  withStore((store, path) => {
    const raw = new DatabaseSync(path, { readOnly: true })
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
    raw.close()
    assert.ok(store)
  })
})
// --- reopening a database this build already produced ---------------------
//
// The gap that let a P0 through: every earlier case either created a file or
// expected a refusal, so nothing exercised the ordinary restart path — open an
// existing file whose version **is** SCHEMA_VERSION. That is what happens right
// after `migrate-v4.mjs`, and it must work.

test('opening an existing v4 database succeeds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-schema-reopen-'))
  const path = join(dir, 'engram.db')
  try {
    const first = new Store(path)
    first.insertMemory({
      id: 'mem_reopen', sessionId: 's1', turn: 1, project: 'p', cwd: '/p',
      tsStart: 1, tsEnd: 2, title: '重开', userText: '重开一次读得回来', flow: [],
      outcome: 'success', outcomeNote: '', tags: [], content: '正文', contentState: 'full',
      bytes: 10, contentBytes: 2,
    })
    first.insertEpisode({
      id: 'ep_reopen', createdAt: 2, trigger: 'explicit_save', sessionId: 's1', project: 'p',
      cwd: '/p', tsStart: 1, tsEnd: 2, title: '重开', action: 'a', flow: [],
      outcome: 'success', outcomeNote: '', tags: [], memoryCount: 1,
      conclusion: '提交 abc1234：重开后还在', bytes: 10,
    })
    const before = first.counts()
    first.close()

    // Exactly what the plugin does on the next start.
    let second
    assert.doesNotThrow(() => {
      second = new Store(path)
    }, 'reopening a database this build wrote must not throw')

    try {
      assert.equal(second.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION, 'version stays put')
      const memory = second.getMemory('mem_reopen')
      assert.equal(memory.userText, '重开一次读得回来')
      const episode = second.getEpisode('ep_reopen')
      assert.equal(episode.conclusion, '提交 abc1234：重开后还在')
      const after = second.counts()
      assert.equal(after.memories, before.memories)
      assert.equal(after.episodes, before.episodes)
      assert.equal(after.entries, before.entries)
    } finally {
      second.close()
    }

    // A third open still works: the guard must be idempotent.
    const third = new Store(path)
    try {
      assert.equal(third.counts().memories, before.memories)
    } finally {
      third.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})