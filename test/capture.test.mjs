import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db.js'
import { Search } from '../src/search.js'
import { Writer } from '../src/evict.js'
import { Journal } from '../src/journal.js'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'

function world(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-capture-'))
  const config = { ...resolveConfig({}), ...overrides }
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: 384, recencyBoost: 0 })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl') })
  const journal = new Journal({ dir: join(dir, 'journal'), maxBytes: 1 << 20 })
  const capture = new Capture({ store, writer, search, journal, config })
  return {
    dir,
    config,
    store,
    search,
    writer,
    journal,
    capture,
    newCapture() {
      return new Capture({ store, writer, search, journal, config })
    },
    close() {
      capture.disposeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const session = (id = 's1', cwd = 'C:\\work\\demo') => ({ id, header: { cwd }, requestContext: () => ({ contextWindow: 128000 }) })

function turn(id, startAt, { reason = { kind: 'completed' }, toolError = false } = {}) {
  return [
    { type: 'turn/start', seq: 1, time: startAt, data: { turn: id } },
    {
      type: 'user/message',
      seq: 2,
      time: startAt + 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `任务 ${id}：修复沙箱拒写` }] },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: startAt + 2000,
      data: { turn: id, step: 1, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem $env:TEMP' }) },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: startAt + 3000,
      data: {
        turn: id,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'c1',
          isError: toolError,
          source: { kind: 'tool', callId: 'c1' },
          content: [{ type: 'text', text: toolError ? 'Access is denied.' : 'ok' }],
        },
      },
    },
    { type: 'turn/end', seq: 5, time: startAt + 4000, data: { turn: id, reason } },
  ]
}

test('a finished turn is persisted with its timestamped transcript', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, Date.now() - 10000)) w.capture.observe(s, event)

    const counts = w.store.counts()
    assert.equal(counts.memories, 1)
    const memories = w.store.allMemories()
    assert.equal(memories[0].turn, 1)
    assert.equal(memories[0].project, 'demo')
    assert.ok(memories[0].content.includes('用户'))
    assert.ok(memories[0].content.includes('工具 pwsh'))
    assert.match(memories[0].content, /## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
    assert.equal(memories[0].outcome, 'success')
  } finally {
    w.close()
  }
})

test('a failed tool call marks the turn partial', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, Date.now() - 10000, { toolError: true })) w.capture.observe(s, event)
    assert.equal(w.store.allMemories()[0].outcome, 'partial')
  } finally {
    w.close()
  }
})

test('memory_save links the current turn memory to its episode', () => {
  const w = world()
  try {
    const s = session()
    const start = Date.now() - 5000
    const events = turn(1, start)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)

    const { episode } = w.capture.saveExplicit(s, {
      title: '修复沙箱',
      action: '修复沙箱拒写',
      flow: ['检查 ACL'],
      outcome: 'success',
      outcomeNote: '',
      tags: ['pwsh'],
      summary: '修复沙箱拒写；结果：成功',
    })
    assert.ok(episode)

    w.capture.observe(s, events[4])
    const links = w.store.episodeMemoryIds(episode.id)
    assert.equal(links.length, 1)
    assert.equal(w.store.getEpisode(episode.id).memoryCount, 1)
    assert.equal(w.search.episodes.get(episode.id).hits, 0, 'new episode is recall-safe before DB reload')
    const memory = w.store.allMemories()[0]
    assert.equal(w.search.memories.get(memory.id).hits, 0, 'new memory is recall-safe before DB reload')
  } finally {
    w.close()
  }
})

test('subagent explicit saves are skipped when includeSubagents is false', () => {
  const w = world()
  try {
    const sub = { id: 'sub1', header: { origin: 'subagent', cwd: 'C:\\work\\demo' } }
    const result = w.capture.saveExplicit(sub, {
      title: 'sub', action: 'sub', flow: [], outcome: 'success',
      outcomeNote: '', tags: [], summary: 'sub',
    })
    assert.equal(result.skipped, 'subagent')
    assert.equal(w.store.counts().episodes, 0)
  } finally {
    w.close()
  }
})

test('subagent explicit saves are recorded when includeSubagents is true', () => {
  const w = world({ includeSubagents: true })
  try {
    const sub = { id: 'sub1', header: { origin: 'subagent', cwd: 'C:\\work\\demo' } }
    // Give the subagent a captured turn: with nothing captured, J2 refuses the
    // save regardless of who is asking (see test/empty-episode.test.mjs).
    for (const event of turn(1, Date.now() - 5000)) w.capture.observe(sub, event)
    const result = w.capture.saveExplicit(sub, {
      title: 'sub', action: 'sub', flow: [], outcome: 'success',
      outcomeNote: '', tags: [], summary: 'sub',
    })
    assert.ok(result.episode)
    assert.equal(w.store.counts().episodes, 1)
    assert.equal(w.store.episodeMemoryIds(result.episode.id).length, 1)
  } finally {
    w.close()
  }
})

test('a failed memory write is retried instead of dropped', () => {
  const w = world()
  try {
    const s = session()
    const original = w.writer.write.bind(w.writer)
    let calls = 0
    w.writer.write = (...args) => {
      if (calls++ < 2) throw new Error('disk full')
      return original(...args)
    }

    for (const event of turn(1, Date.now() - 5000)) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 0)
    assert.equal(w.capture.stateOf('s1').pending.length, 1)

    w.capture.flushPending(w.capture.stateOf('s1'))
    assert.equal(w.store.counts().memories, 1)
    assert.equal(w.capture.stateOf('s1').pending.length, 0)
  } finally {
    w.close()
  }
})

// --- C1: idle_1h and session_end auto-summaries were removed ---------------

test('a long gap no longer closes an idle_1h segment', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, Date.now() - 9000000)) w.capture.observe(s, event)
    assert.equal(w.store.counts().episodes, 0, 'turn/end alone never builds an episode')

    // Two hours later a new turn starts: the old idle code built an idle_1h episode here.
    w.capture.observe(s, { type: 'turn/start', seq: 99, time: Date.now(), data: { turn: 2 } })

    assert.equal(w.store.counts().memories, 1, 'only the closed turn is stored; nothing is lost')
    assert.equal(w.store.counts().episodes, 0, 'no idle_1h episode is generated any more')
    assert.ok(
      w.store.allEpisodes().every((row) => row.trigger !== 'idle_1h'),
      'idle_1h is never a trigger',
    )
  } finally {
    w.close()
  }
})

test('the idle scheduling machinery is gone from Capture', () => {
  const w = world()
  try {
    for (const name of ['reconcileIdle', 'scheduleIdle', 'runIdleCheck', 'checkIdleGap', 'clearTimer']) {
      assert.equal(typeof w.capture[name], 'undefined', `${name} must be deleted (C5)`)
    }
    assert.equal(w.capture.timers, undefined, 'the timer set is gone (C5)')
    const state = w.capture.state(session())
    assert.equal('timer' in state, false, 'per-session timer handle is gone (C5)')
    assert.equal('lastEventAt' in state, false, 'idle bookkeeping field is gone (C5)')
  } finally {
    w.close()
  }
})

test('activation does not sweep idle sessions into episodes', () => {
  const w = world()
  try {
    const s = session()
    const events = turn(1, Date.now() - 600000)
    for (const event of events) w.capture.observe(s, event)
    assert.equal(w.store.counts().episodes, 0)

    // A fresh Capture over the same store: the old code reconciled idle here.
    const capture2 = w.newCapture()
    assert.equal(typeof capture2.reconcileIdle, 'undefined')
    assert.equal(w.store.counts().episodes, 0, 'activation adds no episode')
    capture2.disposeAll()
  } finally {
    w.close()
  }
})

// --- A3: explicit_save is the only episode source --------------------------

test('a turn that ends on max-tokens stores one memory and no episode', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, Date.now() - 5000, { reason: { kind: 'max-tokens' } })) w.capture.observe(s, event)

    assert.equal(w.store.counts().memories, 1, 'the turn is still persisted (A3: only the trigger goes)')
    assert.equal(w.store.allMemories()[0].outcome, 'failure', 'max-tokens still reads as a failure outcome')
    assert.equal(w.store.counts().episodes, 0, 'a max_tokens episode is no longer built')
    assert.ok(
      w.store.allEpisodes().every((row) => row.trigger !== 'max_tokens'),
      'max_tokens is never a trigger',
    )

    // A second max-tokens turn changes nothing about episodes.
    for (const event of turn(2, Date.now(), { reason: { kind: 'max-tokens' } })) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 2)
    assert.equal(w.store.counts().episodes, 0)
  } finally {
    w.close()
  }
})

test('context pressure never builds an episode, whatever the meter reports', () => {
  const w = world()
  try {
    assert.equal('pressureOf' in w.capture, false, 'the constructor no longer takes a pressure probe')

    const s = session()
    // Even with a probe that would have tripped every old threshold, turn/end
    // never builds an episode.
    w.capture.pressureOf = () => ({ ratio: 0.99, tokens: 126720 })
    for (const event of turn(1, Date.now() - 5000)) w.capture.observe(s, event)

    assert.equal(w.store.counts().memories, 1)
    assert.equal(w.store.counts().episodes, 0, 'no context_pressure episode')
    assert.ok(
      w.store.allEpisodes().every((row) => row.trigger !== 'context_pressure'),
      'context_pressure is never a trigger',
    )
  } finally {
    w.close()
  }
})

test('closeEpisode is gone from Capture', () => {
  const w = world()
  try {
    assert.equal(typeof w.capture.closeEpisode, 'undefined', 'A3: the last auto-trigger caller took it with them')
  } finally {
    w.close()
  }
})

test('explicit_save journals the transcripts before writing the episode', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, Date.now() - 9000000)) w.capture.observe(s, event)
    const { episode } = w.capture.saveExplicit(s, {
      title: '显式保存',
      action: '显式保存',
      flow: [],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      summary: '显式保存',
    })

    assert.ok(episode)
    assert.equal(episode.trigger, 'explicit_save')
    assert.equal(w.store.episodeMemoryIds(episode.id).length, 1)

    const files = readdirSync(join(w.dir, 'journal'))
    assert.equal(files.length, 1)
    const text = readFileSync(join(w.dir, 'journal', files[0]), 'utf8')
    assert.ok(text.includes('trigger=explicit_save'))
    assert.ok(text.includes('工具 pwsh'))
  } finally {
    w.close()
  }
})

test('a session with no pending memories creates no episode', () => {
  const w = world()
  try {
    const s = session()
    const { episode, reason } = w.capture.saveExplicit(s, {
      title: '空', action: '空', flow: [], outcome: 'success', outcomeNote: '', tags: [], summary: '空',
    })
    assert.equal(episode, null)
    assert.equal(reason, 'NO_CONTEXT')
    assert.equal(w.store.counts().episodes, 0)
  } finally {
    w.close()
  }
})

// --- C7: dispose still flushes the half-finished turn, but builds no episode --

test('disposing a session still flushes an unfinished turn but creates no episode', () => {
  const w = world()
  try {
    const s = session()
    const events = turn(7, Date.now() - 2000)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event) // no turn/end yet
    w.capture.dispose(s)
    assert.equal(w.store.counts().memories, 1, 'the unfinished turn is still persisted (C7)')
    assert.equal(w.store.allEpisodes()[0]?.trigger === 'session_end', false, 'no session_end episode (C1)')
    assert.equal(w.store.counts().episodes, 0, 'dispose builds no episode at all')
    assert.equal(w.capture.stateOf('s1'), undefined, 'session state is released')
  } finally {
    w.close()
  }
})

test('a reload resumes the in-flight turn and keeps one episode per task', () => {
  const w = world()
  try {
    const s = session()
    const events = turn(1, Date.now() - 5000)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)
    const { episode } = w.capture.saveExplicit(s, {
      title: '修复沙箱',
      action: '修复沙箱拒写',
      flow: ['检查 ACL'],
      outcome: 'success',
      outcomeNote: '',
      tags: [],
      summary: '修复沙箱拒写；结果：成功',
    })

    // --- plugin reload: a brand-new Capture over the same store ---
    const capture2 = w.newCapture()
    const restored = { id: s.id, header: s.header, snapshotEvents: () => events.slice(0, 4) }
    assert.equal(capture2.resume(restored), true)

    capture2.observe(restored, events[4])

    assert.equal(w.store.counts().memories, 1, 'exactly one memory for the turn')
    const memory = w.store.allMemories()[0]
    assert.ok(memory.content.includes('任务 1'), 'the pre-reload transcript is restored')
    assert.deepEqual(
      w.store.episodeMemoryIds(episode.id),
      [memory.id],
      'the memory joins the episode created before the reload',
    )
    assert.equal(w.store.getEpisode(episode.id).memoryCount, 1)
    assert.equal(w.store.counts().episodes, 1, 'no second episode was created')
    capture2.disposeAll()
  } finally {
    w.close()
  }
})

test('resume ignores a session whose turn already ended', () => {
  const w = world()
  try {
    const s = session()
    const events = turn(1, Date.now() - 5000)
    const finished = { id: s.id, header: s.header, snapshotEvents: () => events }
    assert.equal(w.capture.resume(finished), false)
    assert.equal(w.capture.stateOf('s1'), undefined, 'no state is created for a finished session')
  } finally {
    w.close()
  }
})

test('resume never overwrites a buffer that already holds events', () => {
  const w = world()
  try {
    const s = session()
    const events = turn(1, Date.now() - 5000)
    w.capture.observe(s, events[0])
    const snapshot = { id: s.id, header: s.header, snapshotEvents: () => events }
    assert.equal(w.capture.resume(snapshot), false)
    assert.equal(w.capture.stateOf('s1').events.length, 1)
  } finally {
    w.close()
  }
})

// --- N2/N5: the conclusion reaches episodes.conclusion, memories have none ---

/** Persist one finished turn, then save explicitly with the given conclusion. */
function saveWith(w, conclusion) {
  const s = session(`h1b-${Math.random().toString(36).slice(2, 8)}`)
  const start = Date.now() - 5000
  for (const event of turn(1, start)) w.capture.observe(s, event)
  const payload = {
    title: '任务',
    action: '做了点事',
    flow: ['运行 make'],
    outcome: 'success',
    outcomeNote: '',
    tags: [],
    summary: '做了点事；结果：成功',
  }
  if (conclusion !== undefined) payload.conclusion = conclusion
  const { episode } = w.capture.saveExplicit(s, payload)
  return { episode, stored: w.store.getEpisode(episode.id), memory: w.store.allMemories()[0] }
}

test('N2: a conclusion passed to saveExplicit lands in episodes.conclusion', () => {
  const w = world()
  try {
    const { stored } = saveWith(w, '提交 37b167a：删掉五级抽取')
    assert.equal(stored.conclusion, '提交 37b167a：删掉五级抽取')
  } finally {
    w.close()
  }
})

test('N2: an omitted conclusion leaves episodes.conclusion NULL', () => {
  const w = world()
  try {
    const { stored } = saveWith(w, undefined)
    assert.equal(stored.conclusion, null)
    assert.notEqual(stored.conclusion, '', 'NULL, not an empty string')
  } finally {
    w.close()
  }
})

test('N2: an empty conclusion is NULL too', () => {
  const w = world()
  try {
    assert.equal(saveWith(w, '').stored.conclusion, null)
  } finally {
    w.close()
  }
})

test('N5: a memory row never carries a conclusion, whatever the episode got', () => {
  const w = world()
  try {
    const { memory } = saveWith(w, '提交 abc1234：只有 episode 该有')
    assert.equal('conclusion' in memory, false, 'memories have no such field in v3')
    const row = w.store.db.prepare('SELECT * FROM memories WHERE id = ?').get(memory.id)
    assert.equal('conclusion' in row, false, 'and no such column')
  } finally {
    w.close()
  }
})

test('N5: linking members later does not change an episode conclusion', () => {
  const w = world()
  try {
    // Mid-turn save: the episode is created before any member exists.
    const s = session('mid')
    const start = Date.now() - 5000
    const events = turn(1, start)
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)
    const { episode } = w.capture.saveExplicit(s, {
      title: '中途', action: '中途保存', flow: [], outcome: 'success', outcomeNote: '', tags: [],
      summary: '中途保存', conclusion: 'AI 当场写下',
    })
    assert.equal(w.store.getEpisode(episode.id).conclusion, 'AI 当场写下')

    // The turn finishes and the memory links back; with member summarisation
    // gone (N5) the AI-written value must survive untouched.
    w.capture.observe(s, events[4])
    assert.equal(w.store.episodeMemoryIds(episode.id).length, 1, 'the member did link')
    assert.equal(w.store.getEpisode(episode.id).conclusion, 'AI 当场写下')
  } finally {
    w.close()
  }
})

// --- user_text: what a memory stores about the user ---------------------------

function turnWithUser(id, startAt, userText) {
  const events = turn(id, startAt)
  events[1] = {
    type: 'user/message',
    seq: 2,
    time: startAt + 1000,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] },
  }
  return events
}

test('an 800-character user message is stored whole, with no ellipsis', () => {
  const w = world()
  try {
    const s = session()
    const long = '部署一个长服务文本'.repeat(88) + 'x'.repeat(8) // exactly 800 characters
    assert.equal(long.length, 800)
    for (const event of turnWithUser(1, Date.now() - 10000, long)) w.capture.observe(s, event)

    const memory = w.store.allMemories()[0]
    assert.equal(memory.userText.length, 800, 'the full wording is kept')
    assert.equal(memory.userText, long, 'byte for byte')
    assert.equal(memory.userText.includes('…'), false, 'no ellipsis')
    assert.equal(memory.userText.includes('流程：'), false, 'no process description is appended')
    assert.equal(memory.userText.includes('结果：'), false, 'no outcome suffix is appended')
  } finally {
    w.close()
  }
})

test('a subagent turn keeps its user text verbatim when subagents are captured', () => {
  const w = world({ includeSubagents: true })
  try {
    const sub = { ...session('sub1'), header: { origin: 'subagent', cwd: 'C:\\work\\demo' } }
    const notice = '请把 auth 模块的测试补上，失败要标出来'
    for (const event of turnWithUser(1, Date.now() - 10000, notice)) w.capture.observe(sub, event)
    const memory = w.store.allMemories()[0]
    assert.equal(memory.userText, notice, 'the subagent wording is stored as it is, with nothing filtered')
  } finally {
    w.close()
  }
})

test('the memory bytes account for the user text, not a process description', () => {
  const w = world()
  try {
    const s = session()
    const long = '部署一个长服务文本'.repeat(88) + 'x'.repeat(8)
    for (const event of turnWithUser(1, Date.now() - 10000, long)) w.capture.observe(s, event)
    const memory = w.store.allMemories()[0]
    const expected = Buffer.byteLength(memory.userText, 'utf8') + Buffer.byteLength(memory.title, 'utf8') + w.config.embedDims + 256
    assert.equal(memory.bytes, expected)
  } finally {
    w.close()
  }
})