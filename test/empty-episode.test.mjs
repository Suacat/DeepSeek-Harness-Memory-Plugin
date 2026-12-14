import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/db.js'
import { Writer } from '../src/evict.js'
import { Journal } from '../src/journal.js'
import { createLogger } from '../src/log.js'
import { Search } from '../src/search.js'
import { registerTools } from '../src/tools.js'

/** One throwaway world: store, logger, capture and the registered tools. */
function world({ includeSubagents = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-empty-'))
  const logger = createLogger({ dir: join(dir, 'log') })
  const config = { ...resolveConfig({ includeSubagents }) }
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: config.embedDims, recencyBoost: config.recencyBoost, logger })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl'), logger })
  const journal = new Journal({ dir: join(dir, 'journal'), maxBytes: 1 << 20 })
  const capture = new Capture({ store, writer, search, journal, config, logger })
  const tools = new Map()
  registerTools({
    ctx: {
      tools: { register: (def) => tools.set(def.name, def) },
      systemPrompt: {
        section: () => {},
        // Real slot resolution, so a made-up order name fails here too.
        getSectionOrder: (name) => SystemPrompt.prototype.getSectionOrder.call(null, name),
      },
    },
    store,
    search,
    writer,
    capture,
    config,
    logger,
  })
  return {
    dir,
    store,
    logger,
    capture,
    tools,
    close() {
      capture.disposeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const session = (id = 's1', origin) => ({
  id,
  header: { cwd: 'C:\\work\\demo', ...(origin ? { origin } : {}) },
  requestContext: () => ({ contextWindow: 128000 }),
})

/** The `exec` bag `defineTool` hands to `execute`. */
const exec = (s) => ({ agent: { session: s } })

/** One finished turn, so the session has exactly one persisted memory. */
function turn(id, startAt) {
  return [
    { type: 'turn/start', seq: 1, time: startAt, data: { turn: id } },
    {
      type: 'user/message',
      seq: 2,
      time: startAt + 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `任务 ${id}：整理日志` }] },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: startAt + 2000,
      data: { turn: id, step: 1, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'git status' }) },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: startAt + 3000,
      data: {
        turn: id,
        step: 1,
        message: { role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'ok' }] },
      },
    },
    { type: 'turn/end', seq: 5, time: startAt + 4000, data: { turn: id, reason: { kind: 'completed' } } },
  ]
}

const saveArgs = {
  action: '整理日志',
  outcome: 'success',
  steps: ['看日志'],
  note: '',
  tags: [],
}

// --- J2: no members → no episode, structured NO_CONTEXT ---------------------

test('memory_save on a session with nothing persisted returns NO_CONTEXT and writes nothing', async () => {
  const w = world()
  try {
    const s = session('s-empty')
    const result = await w.tools.get('memory_save').execute({ ...saveArgs }, exec(s))

    assert.equal(result.ok, false)
    assert.equal(result.code, 'NO_CONTEXT')
    assert.match(result.message, /没有可归属/)
    assert.equal(result.episodeId, null)
    assert.deepEqual(result.memoryIds, [])
    assert.equal(w.store.counts().episodes, 0, 'no empty episode row is created')
    assert.equal(w.store.counts().memories, 0)
  } finally {
    w.close()
  }
})

test('a rejected save reports the current store counters', async () => {
  const w = world()
  try {
    const s = session('s-empty2')
    const result = await w.tools.get('memory_save').execute({ ...saveArgs }, exec(s))
    const counts = w.store.counts()
    assert.deepEqual(result.store, { entries: counts.entries, bytes: counts.bytes, capacity: 1024 * 1024 * 1024 })
  } finally {
    w.close()
  }
})

// --- J3: one guard in saveExplicit, shared by every explicit-save entry ----

test('the explicit-save guard refuses an empty session and logs EPISODE_EMPTY', () => {
  const w = world()
  try {
    const s = session('s-direct')
    const result = w.capture.saveExplicit(s, {
      title: 'should not be written',
      action: 'a',
      flow: [],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      summary: 'a',
    })
    assert.equal(result.episode, null, 'the guard refuses an episode with no members and no live turn')
    assert.equal(result.reason, 'NO_CONTEXT')
    assert.equal(w.store.counts().episodes, 0)

    const entry = w.logger.recentErrors(5).find((r) => r.code === 'EPISODE_EMPTY')
    assert.ok(entry, 'EPISODE_EMPTY must be recorded')
    assert.equal(entry.level, 'warn')
    assert.equal(entry.step, 'saveExplicit')
    assert.deepEqual(w.logger.errorCounts(), { EPISODE_EMPTY: 1 })
  } finally {
    w.close()
  }
})

// A turn that is still in flight is real content: the episode is created now and
// the memory is linked back when the turn ends. This is the case README §2.1
// documents as "本回合自己的记忆要等回合结束才写入".
test('a live turn with no persisted rows yet still creates an episode', () => {
  const w = world()
  try {
    const s = session('s-live')
    const events = turn(1, Date.now() - 5000)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event) // no turn/end yet

    const result = w.capture.saveExplicit(s, {
      title: '进行中的回合',
      action: 'a',
      flow: [],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      summary: 'a',
    })
    assert.ok(result.episode, 'an in-flight turn is content, not an empty save')
    assert.equal(w.store.counts().episodes, 1)

    w.capture.observe(s, events[4]) // turn/end links the memory back
    assert.equal(w.store.episodeMemoryIds(result.episode.id).length, 1)
    assert.equal(w.store.getEpisode(result.episode.id).memoryCount, 1)
  } finally {
    w.close()
  }
})

// A3: `closeEpisode()` went away with its last caller (the two auto-triggers).
// The guard it carried — "nothing to summarise, create nothing" — now lives in
// `saveExplicit()` only, and is covered above by the NO_CONTEXT case. This
// keeps the "no dangling / empty episode" rule (C3) guarded against a revert.
test('no episode source can write a row for a session with nothing to summarise', () => {
  const w = world()
  try {
    const s = session()
    w.capture.state(s)
    assert.equal(typeof w.capture.closeEpisode, 'undefined', 'closeEpisode is gone (A3)')
    assert.equal(w.store.counts().episodes, 0)
    assert.equal(w.store.allEpisodes().length, 0)
    const result = w.capture.saveExplicit(s, { title: 'x', action: 'x', flow: [], outcome: 'success', outcomeNote: '', tags: [], summary: 'x' })
    assert.equal(result.episode, null)
    assert.equal(result.reason, 'NO_CONTEXT')
    assert.equal(w.store.counts().episodes, 0)
  } finally {
    w.close()
  }
})

// --- J4: membership decides, not content -----------------------------------

test('a member whose transcript was recycled still produces an episode', async () => {
  const w = world()
  try {
    const s = session('s-recycled')
    const events = turn(1, Date.now() - 10_000)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)
    w.capture.dispose(s) // flush the half-finished turn into one memory

    const memory = w.store.allMemories()[0]
    w.store.trimMemory(memory.id) // content gone, user text stays
    assert.equal(w.store.getMemory(memory.id).contentState, 'trimmed')
    assert.equal(w.store.getMemory(memory.id).content, null)

    const result = await w.tools.get('memory_save').execute({ ...saveArgs }, exec(s))
    assert.equal(result.ok, true, 'a recycled transcript does not make the episode empty')
    assert.ok(result.episodeId)
    assert.deepEqual(result.memoryIds, [memory.id])
    assert.equal(w.store.counts().episodes, 1)
  } finally {
    w.close()
  }
})

test('a normal save with members still works end to end', async () => {
  const w = world()
  try {
    const s = session('s-ok')
    for (const event of turn(1, Date.now() - 10_000)) w.capture.observe(s, event)
    const result = await w.tools.get('memory_save').execute({ ...saveArgs }, exec(s))
    assert.equal(result.ok, true)
    assert.equal(result.episodeId.startsWith('ep_'), true)
    assert.equal(w.store.counts().episodes, 1)
    assert.equal(w.store.getEpisode(result.episodeId).trigger, 'explicit_save')
  } finally {
    w.close()
  }
})

// --- J1 layer one: the subagent early return -------------------------------

test('a subagent session is skipped by memory_save and writes nothing', async () => {
  const w = world()
  try {
    const sub = session('sub-agent-1', 'subagent')
    const result = await w.tools.get('memory_save').execute({ ...saveArgs }, exec(sub))
    assert.equal(result.ok, true)
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'subagent')
    assert.equal(result.episodeId, null)
    assert.equal(w.store.counts().episodes, 0)
    assert.equal(w.store.counts().memories, 0)
  } finally {
    w.close()
  }
})

test('includeSubagents only governs capture, and it never creates an empty episode', async () => {
  // false → the writer is closed to subagents (J1)
  const closed = world({ includeSubagents: false })
  try {
    const result = await closed.tools.get('memory_save').execute({ ...saveArgs }, exec(session('sub-off', 'subagent')))
    assert.equal(result.skipped, true)
    assert.equal(closed.store.counts().episodes, 0)
  } finally {
    closed.close()
  }

  // true → subagent turns are captured on purpose, so a save lands; with nothing
  // captured it still refuses instead of writing an empty episode (J2).
  const open = world({ includeSubagents: true })
  try {
    const result = await open.tools.get('memory_save').execute({ ...saveArgs }, exec(session('sub-on', 'subagent')))
    assert.equal(result.skipped, undefined, 'includeSubagents=true does not short-circuit')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'NO_CONTEXT')
    assert.equal(open.store.counts().episodes, 0, 'no empty episode even when capture is on')
  } finally {
    open.close()
  }
})

test('a main session is never treated as a subagent', async () => {
  const w = world()
  try {
    const main = session('main-1')
    assert.equal(w.capture.skipsSubagent(main), false)
    assert.equal(w.capture.skipsSubagent(session('s', 'subagent')), true)
  } finally {
    w.close()
  }
})
