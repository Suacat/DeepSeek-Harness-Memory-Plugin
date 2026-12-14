import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/db.js'
import { Writer } from '../src/evict.js'
import { HUMAN_SOURCE_KINDS, classifyMessage, classifyTurn, messageText } from '../src/filter.js'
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
  const capture = new Capture({ store, writer, search, journal, config, logger })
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

/** Harness kinds observed in the running build (MessageSourceMap has no closed set). */
const HARNESS_KINDS = [
  'subagent',
  'time-context',
  'runtime-context',
  'plan-mode',
  'schedule',
  'tool-goal',
  'latest-reminder',
  'repeat-tool-reminder',
  'todo-reminder',
  'timeline-priority',
  'agent-message',
  'action-cards',
  'user-question-reply',
  'user-approval',
  'tool-registry',
  'ptc-mode',
]

// --- the rule: source.kind decides, the text never does --------------------

test('only user and retry count as a person speaking', () => {
  assert.deepEqual(HUMAN_SOURCE_KINDS, ['user', 'retry'])
  for (const kind of HUMAN_SOURCE_KINDS) {
    const verdict = classifyMessage(userMessage('随便一句', { source: { kind } }).data)
    assert.equal(verdict.injected, false, `source:${kind} is a person`)
    assert.equal(verdict.reason, `human:${kind}`)
  }
})

test('every known harness kind is an injection', () => {
  for (const kind of HARNESS_KINDS) {
    const verdict = classifyMessage(userMessage('随便一句', { source: { kind } }).data)
    assert.equal(verdict.injected, true, `source:${kind} must be filtered`)
    assert.equal(verdict.rule, `source:${kind}`)
    assert.equal(verdict.label, kind)
  }
})

test('a subagent notice is an injection like any other harness kind, with no special case', () => {
  // The kind is the whole rule: this test would pass identically for any other
  // kind in HARNESS_KINDS, which is the point — there is no subagent-specific
  // branch anywhere in src/filter.js.
  const verdict = classifyMessage(
    userMessage('Background subagent checker-1 finished and will do no further work.', { source: { kind: 'subagent' } }).data,
  )
  assert.equal(verdict.injected, true)
  assert.equal(verdict.rule, 'source:subagent')
  assert.equal(HUMAN_SOURCE_KINDS.includes('subagent'), false)
})

test('an unknown producer is an injection too, and a missing source defaults to deny', () => {
  const unknown = classifyMessage(userMessage('新生产者', { source: { kind: 'some-future-kind' } }).data)
  assert.equal(unknown.injected, true, 'default deny keeps a new producer from leaking in')
  assert.equal(unknown.rule, 'source:some-future-kind')

  const noSource = userMessage('没有 source')
  delete noSource.data.source
  const missing = classifyMessage(noSource.data)
  assert.equal(missing.injected, true, 'no source at all is not a person')
  assert.equal(missing.rule, 'source:no-source')
  assert.equal(missing.label, 'no-source')

  const noKind = classifyMessage(userMessage('有 source 没 kind', { source: { plugin: 'x' } }).data)
  assert.equal(noKind.injected, true)
})

test('the text never decides: a person pasting a notice is kept', () => {
  // The regression this rule exists for — a person quoting harness-looking text.
  const pasted = 'Background subagent checker-1 finished and will do no further work.'
  const verdict = classifyMessage(userMessage(pasted, { source: { kind: 'user' } }).data)
  assert.equal(verdict.injected, false, 'the same words from a person are user data')
  assert.equal(verdict.reason, 'human:user')

  const retried = classifyMessage(userMessage('[SCHEDULE REMINDER BATCH] 假的', { source: { kind: 'retry' } }).data)
  assert.equal(retried.injected, false)
})

test('the text never decides: an injection whose wording changed is still filtered', () => {
  const rewritten = classifyMessage(
    userMessage('时间采样：第 31 步，Asia/Shanghai（措辞完全不同）', { source: { kind: 'time-context' } }).data,
  )
  assert.equal(rewritten.injected, true)

  const blank = classifyMessage(userMessage('完全随意的内容', { source: { kind: 'runtime-context' } }).data)
  assert.equal(blank.injected, true)
})

test('a message carrying a non-text block is real input, whatever its kind', () => {
  const content = [
    { type: 'text', text: '看图' },
    { type: 'image', ref: 'img_1' },
  ]
  for (const kind of ['user', 'time-context', 'subagent']) {
    assert.equal(classifyMessage(userMessage('x', { content, source: { kind } }).data).injected, false, kind)
  }
})

test('an empty or text-free message is not an injection', () => {
  assert.equal(classifyMessage({ content: [] }).injected, false)
  assert.equal(classifyMessage(undefined).injected, false)
  assert.deepEqual(messageText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), { text: 'a\nb', hasNonText: false })
})

// --- turn level: one real message keeps the whole turn ---------------------

test('a turn mixing an injection with real speech is kept', () => {
  const events = [
    userMessage('时间采样注入', { source: { kind: 'time-context' } }),
    userMessage('帮我把这个脚本跑一遍', { seq: 3 }),
  ]
  const verdict = classifyTurn(events)
  assert.equal(verdict.filtered, false)
  assert.equal(verdict.userMessages, 2)
  assert.equal(verdict.injectedMessages, 1)
})

test('a turn made only of injections is filtered and names the last kind', () => {
  const verdict = classifyTurn([
    userMessage('子代理通告', { source: { kind: 'subagent' } }),
    userMessage('时间采样', { seq: 3, source: { kind: 'time-context' } }),
  ])
  assert.equal(verdict.filtered, true)
  assert.equal(verdict.userMessages, 2)
  assert.equal(verdict.rule, 'source:time-context')
  assert.equal(verdict.label, 'time-context')
})

test('a turn with no user message at all is never filtered', () => {
  assert.equal(classifyTurn([{ type: 'turn/start', data: { turn: 1 } }]).filtered, false)
  assert.equal(classifyTurn([]).filtered, false)
})

// --- end to end: nothing is persisted, but a log line appears --------------

test('a turn of pure injections writes no memory but logs filtered_turn', () => {
  const w = world()
  try {
    const s = session()
    const injected = turn(1, [userMessage('子代理通告', { source: { kind: 'subagent' } })], Date.now() - 60_000)
    for (const event of injected) w.capture.observe(s, event)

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
    assert.equal(logged.rule, 'source:subagent')
    assert.equal(logged.source_kind, 'subagent')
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

test('a person pasting harness-looking text is stored', () => {
  const w = world()
  try {
    const s = session()
    const pasted = 'Background subagent checker-1 finished and will do no further work.'
    for (const event of turn(1, [userMessage(pasted)], Date.now() - 60_000)) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 1, 'a kind=user message is never dropped for its wording')
    assert.match(w.store.allMemories()[0].content, /Background subagent/)
  } finally {
    w.close()
  }
})

test('the buffer advances after a filtered turn, so the next turn is captured', () => {
  const w = world()
  try {
    const s = session()
    const injected = turn(1, [userMessage('goal 轮次', { source: { kind: 'tool-goal' } })], Date.now() - 120_000)
    for (const event of injected) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 0)

    const real = turn(2, [userMessage('第二回合的真话')], Date.now() - 60_000)
    for (const event of real) w.capture.observe(s, event)

    assert.equal(w.store.counts().memories, 1, 'the injected turn must not swallow the next one')
    assert.equal(w.store.allMemories()[0].turn, 2)
    assert.match(w.store.allMemories()[0].content, /第二回合的真话/)
    assert.equal(w.store.allMemories()[0].content.includes('goal 轮次'), false)
  } finally {
    w.close()
  }
})

// --- the switch -----------------------------------------------------------

test('filterSystemInjection=false restores the old behaviour', () => {
  const w = world({ filterSystemInjection: false })
  try {
    assert.equal(w.config.filterSystemInjection, false)
    const s = session()
    const injected = turn(1, [userMessage('子代理通告', { source: { kind: 'subagent' } })], Date.now() - 60_000)
    for (const event of injected) w.capture.observe(s, event)
    assert.equal(w.store.counts().memories, 1, 'with the switch off the injection is stored again')
  } finally {
    w.close()
  }
})

test('the switch defaults to on and is a real config field', () => {
  assert.equal(resolveConfig({}).filterSystemInjection, true)
  assert.equal(resolveConfig({ filterSystemInjection: false }).filterSystemInjection, false)
})
