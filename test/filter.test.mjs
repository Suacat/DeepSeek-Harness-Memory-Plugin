import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/db.js'
import { Writer } from '../src/evict.js'
import {
  SYSTEM_INJECTION_IDS,
  SYSTEM_INJECTION_PREFIXES,
  classifyMessage,
  classifyTurn,
  firstLine,
  messageText,
} from '../src/filter.js'
import { Journal } from '../src/journal.js'
import { createLogger, dayStamp } from '../src/log.js'
import { Search } from '../src/search.js'

/** Build a `user/message` event the way DSH emits it. */
const userMessage = (text, { seq = 2, time = 0, source = { kind: 'user' }, content } = {}) => ({
  type: 'user/message',
  seq,
  time,
  data: {
    role: 'user',
    source,
    content: content ?? [{ type: 'text', text }],
  },
})

/** One complete turn around the given user messages. */
function turn(id, messages, startAt) {
  return [
    { type: 'turn/start', seq: 1, time: startAt, data: { turn: id } },
    ...messages.map((event, index) => ({ ...event, seq: index + 2, time: startAt + (index + 1) * 1000 })),
    { type: 'turn/end', seq: messages.length + 2, time: startAt + 9000, data: { turn: id, reason: { kind: 'completed' } } },
  ]
}

function world({ filterSystemInjection } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-filter-'))
  const logger = createLogger({ dir: join(dir, 'log') })
  const config = resolveConfig(filterSystemInjection === undefined ? {} : { filterSystemInjection })
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: config.embedDims, recencyBoost: config.recencyBoost, logger })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl'), logger })
  const journal = new Journal({ dir: join(dir, 'journal'), maxBytes: 1 << 20 })
  const capture = new Capture({ store, writer, search, journal, config, pressureOf: () => null, logger })
  return {
    dir,
    logger,
    config,
    store,
    capture,
    close() {
      capture.disposeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const session = (id = 's1') => ({
  id,
  header: { cwd: 'C:\\work\\demo' },
  requestContext: () => ({ contextWindow: 128000 }),
})

/** Real first lines, taken verbatim from the store snapshot. */
const SAMPLES = {
  subagent_notice: 'Background subagent checker-1 finished and will do no further work unless you send it more. Its closing report: done.',
  time_sample: 'Time sampled while preparing turn 31, step 1: 2026-12-06T01:06:06+08:00[Asia/Shanghai] BrokenPipeError ...',
  checkpoint: 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free context.',
  plan_switch: 'The user switched this session to plan mode.',
  goal_round: '<goal_round> Objective: "来点哲学的问题" Round: 1/256 Continue working toward the objective in the background.',
  schedule_reminder: '[SCHEDULE REMINDER BATCH] This is a scheduled message from the user reminders_json: [{"schedule_id":"x"}]',
}

// --- A1: the six classes are the six extracted from real data --------------

test('every extracted class has a prefix, a label and a sample that matches it', () => {
  assert.equal(SYSTEM_INJECTION_PREFIXES.length, 6)
  assert.deepEqual(SYSTEM_INJECTION_IDS.sort(), Object.keys(SAMPLES).sort())
  for (const entry of SYSTEM_INJECTION_PREFIXES) {
    assert.ok(entry.prefix.length > 8, `${entry.id} needs a real prefix`)
    assert.ok(entry.label.length > 0, `${entry.id} needs a Chinese label`)
    const verdict = classifyMessage(userMessage(SAMPLES[entry.id]).data)
    assert.equal(verdict.injected, true, `${entry.id} must match its own real sample`)
    assert.equal(verdict.rule, entry.id)
  }
})

test('each of the six real samples is classified as an injection', () => {
  for (const [id, text] of Object.entries(SAMPLES)) {
    const verdict = classifyMessage(userMessage(text).data)
    assert.equal(verdict.injected, true, `${id} should be filtered`)
    assert.equal(verdict.rule, id)
  }
})

// --- A3: no false positives on real speech ---------------------------------

test('the same phrase in the body but not on the first line is not an injection', () => {
  const text = '请看一下这条日志：\nBackground subagent checker-1 finished and will do no further work'
  assert.equal(classifyMessage(userMessage(text).data).injected, false)
})

test('a user quoting an injection prefix as their own words is kept', () => {
  // First line matches, but the source says it is not a plain user turn.
  const quoted = userMessage(SAMPLES.subagent_notice, { source: { kind: 'plugin' } })
  const verdict = classifyMessage(quoted.data)
  assert.equal(verdict.injected, false)
  assert.equal(verdict.reason, 'source:plugin')
})

test('system-prompt and ptc-mode sources never count as user speech', () => {
  for (const kind of ['system-prompt', 'ptc-mode', 'test']) {
    const verdict = classifyMessage(userMessage(SAMPLES.checkpoint, { source: { kind } }).data)
    assert.equal(verdict.injected, false, `source:${kind} must not be filtered`)
  }
})

test('a missing source is treated like a user turn', () => {
  const event = userMessage(SAMPLES.time_sample)
  delete event.data.source
  assert.equal(classifyMessage(event.data).injected, true)
})

test('a message carrying a non-text block is real input, never an injection', () => {
  const content = [
    { type: 'text', text: SAMPLES.subagent_notice },
    { type: 'image', ref: 'img_1' },
  ]
  assert.equal(classifyMessage(userMessage('x', { content }).data).injected, false)
})

test('an empty or text-free message is not an injection', () => {
  assert.equal(classifyMessage({ content: [] }).injected, false)
  assert.equal(classifyMessage(undefined).injected, false)
  assert.deepEqual(messageText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), { text: 'a\nb', hasNonText: false })
  assert.equal(firstLine('\n\n  hello \nworld'), 'hello')
})

// --- turn level: one real sentence keeps the whole turn --------------------

test('a turn mixing an injection with real speech is kept', () => {
  const events = [
    userMessage(SAMPLES.time_sample),
    userMessage('帮我把这个脚本跑一遍', { seq: 3 }),
  ]
  const verdict = classifyTurn(events)
  assert.equal(verdict.filtered, false)
  assert.equal(verdict.userMessages, 2)
  assert.equal(verdict.injectedMessages, 1)
})

test('a turn made only of injections is filtered', () => {
  const verdict = classifyTurn([userMessage(SAMPLES.subagent_notice), userMessage(SAMPLES.time_sample, { seq: 3 })])
  assert.equal(verdict.filtered, true)
  assert.equal(verdict.userMessages, 2)
})

test('a turn with no user message at all is never filtered', () => {
  assert.equal(classifyTurn([{ type: 'turn/start', data: { turn: 1 } }]).filtered, false)
  assert.equal(classifyTurn([]).filtered, false)
})

// --- A1 end to end: nothing is persisted, but a log line appears -----------

test('a turn of pure injections writes no memory but logs filtered_turn', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, [userMessage(SAMPLES.subagent_notice)], Date.now() - 60_000)) w.capture.observe(s, event)

    assert.equal(w.store.counts().memories, 0, 'the injected turn is not stored')
    assert.equal(w.store.counts().episodes, 0)

    // The log rotates on the **local** day (src/log.js dayStamp), not UTC.
    const eventsFile = `events-${dayStamp(new Date())}.jsonl`
    const path = join(w.dir, 'log', eventsFile)
    const text = readdirSync(join(w.dir, 'log')).includes(eventsFile) ? readFileSync(path, 'utf8') : ''
    const lines = text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const logged = lines.find((line) => line.event === 'filtered_turn')
    assert.ok(logged, 'filtered_turn must be logged')
    assert.equal(logged.level, 'info')
    assert.equal(logged.rule, 'subagent_notice')
    assert.equal(logged.turn, 1)
    assert.equal(logged.user_messages, 1)
  } finally {
    w.close()
  }
})

test('a real turn is still stored', () => {
  const w = world()
  try {
    const s = session()
    for (const event of turn(1, [userMessage('真的任务')], Date.now() - 60_000)) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 1)
  } finally {
    w.close()
  }
})

test('the buffer advances after a filtered turn, so the next turn is captured', () => {
  const w = world()
  try {
    const s = session()
    const injected = turn(1, [userMessage(SAMPLES.goal_round)], Date.now() - 120_000)
    for (const event of injected) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 0)

    const real = turn(2, [userMessage('第二回合的真话')], Date.now() - 60_000)
    for (const event of real) w.capture.observe(s, event)

    assert.equal(w.store.counts().memories, 1, 'the injected turn must not swallow the next one')
    assert.equal(w.store.allMemories()[0].turn, 2)
    assert.match(w.store.allMemories()[0].content, /第二回合的真话/)
    assert.equal(w.store.allMemories()[0].content.includes('<goal_round>'), false)
  } finally {
    w.close()
  }
})

// --- A2: the switch -----------------------------------------------------------------

test('filterSystemInjection=false restores the old behaviour', () => {
  const w = world({ filterSystemInjection: false })
  try {
    assert.equal(w.config.filterSystemInjection, false)
    const s = session()
    for (const event of turn(1, [userMessage(SAMPLES.subagent_notice)], Date.now() - 60_000)) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 1, 'with the switch off the injection is stored again')
  } finally {
    w.close()
  }
})

test('the switch defaults to on and is a real config field', () => {
  assert.equal(resolveConfig({}).filterSystemInjection, true)
  assert.equal(resolveConfig({ filterSystemInjection: false }).filterSystemInjection, false)
})
