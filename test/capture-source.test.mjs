import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/db.js'
import { Writer } from '../src/evict.js'
import { Journal } from '../src/journal.js'
import { Search } from '../src/search.js'

const userMessage = (text, { seq = 2, time = 0, source = { kind: 'user' }, content } = {}) => ({
  type: 'user/message',
  seq,
  time,
  data: { role: 'user', source, content: content ?? [{ type: 'text', text }] },
})

function turn(id, messages, startAt) {
  return [
    { type: 'turn/start', seq: 1, time: startAt, data: { turn: id } },
    ...messages.map((event, index) => ({ ...event, seq: index + 2, time: startAt + (index + 1) * 1000 })),
    { type: 'turn/end', seq: messages.length + 2, time: startAt + 9000, data: { turn: id, reason: { kind: 'completed' } } },
  ]
}

function world(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-capture-src-'))
  const config = { ...resolveConfig({}), ...overrides }
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: 384, recencyBoost: 0 })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl') })
  const journal = new Journal({ dir: join(dir, 'journal'), maxBytes: 1 << 20 })
  const capture = new Capture({ store, writer, search, journal, config })
  return {
    dir, store, search, capture, config,
    close() {
      capture.disposeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const session = (id = 's1') => ({ id, header: { cwd: 'C:\\work\\demo' }, requestContext: () => ({ contextWindow: 128000 }) })

// --- S1: everything is stored ---------------------------------------------

test('messages that used to be dropped as injections are stored now', () => {
  const kinds = ['time-context', 'runtime-context', 'plan-mode', 'schedule', 'tool-goal', 'agent-message', 'some-future-kind']
  for (const kind of kinds) {
    const w = world()
    try {
      const s = session()
      for (const event of turn(1, [userMessage(`来自 ${kind} 的消息`, { source: { kind } })], Date.now() - 60_000)) {
        w.capture.observe(s, event)
      }
      assert.equal(w.store.counts().memories, 1, `${kind} must be stored`)
      const memory = w.store.allMemories()[0]
      assert.equal(memory.userText, `来自 ${kind} 的消息`, 'user_text is the message verbatim')
    } finally {
      w.close()
    }
  }
})

test('a message with no source at all is stored too', () => {
  const w = world()
  try {
    const s = session()
    const event = userMessage('没有 source')
    delete event.data.source
    for (const e of turn(1, [event], Date.now() - 60_000)) w.capture.observe(s, e)
    assert.equal(w.store.counts().memories, 1)
  } finally {
    w.close()
  }
})

// --- S2/S3: relayed turns get a uniform title ------------------------------

test('a relay-form message gets the uniform title', () => {
  const w = world()
  try {
    const s = session()
    const source = { kind: 'agent-message', form: 'relay', agent: 'checker-1' }
    for (const e of turn(1, [userMessage('子代理报告：改完了', { source })], Date.now() - 60_000)) w.capture.observe(s, e)
    const memory = w.store.allMemories()[0]
    assert.equal(memory.title, '子代理：checker-1（第 1 轮）')
    assert.match(memory.title, /^子代理：/)
    assert.equal(memory.userText, '子代理报告：改完了', 'S4: verbatim')
  } finally {
    w.close()
  }
})

test('a subagent-settled notice gets its own title from source.summary', () => {
  // SubagentSettledMessageSource is kind 'subagent-settled' + form 'notice': the
  // runtime's account of a child settling, not a relay. Different title prefix,
  // and no round number — it is not a relay.
  const w = world()
  try {
    const s = session()
    const source = { kind: 'subagent-settled', form: 'notice', summary: 'stopped by user' }
    for (const e of turn(1, [userMessage('子代理已结束：停止', { source })], Date.now() - 60_000)) w.capture.observe(s, e)
    const memory = w.store.allMemories()[0]
    assert.equal(memory.title, '子代理通知：stopped by user')
    assert.equal(memory.userText, '子代理已结束：停止', 'S4: verbatim')
  } finally {
    w.close()
  }
})

test('a settle notice without a summary falls back to the first line, never a round number', () => {
  const w = world()
  try {
    const s = session()
    for (const e of turn(1, [userMessage('子代理已结束：完成\n第二行', { source: { kind: 'subagent-settled', form: 'notice' } })], Date.now() - 60_000)) {
      w.capture.observe(s, e)
    }
    assert.equal(w.store.allMemories()[0].title, '子代理通知：子代理已结束：完成')
  } finally {
    w.close()
  }
})

test('relays and settle notices keep separate title shapes in one session', () => {
  const w = world()
  try {
    const s = session()
    const relay = { kind: 'agent-message', form: 'relay', agent: 'worker' }
    for (const e of turn(1, [userMessage('转达一', { source: relay })], Date.now() - 300_000)) w.capture.observe(s, e)
    for (const e of turn(2, [userMessage('结束了', { source: { kind: 'subagent-settled', form: 'notice', summary: 'done' } })], Date.now() - 200_000)) w.capture.observe(s, e)
    for (const e of turn(3, [userMessage('转达二', { source: relay })], Date.now() - 100_000)) w.capture.observe(s, e)
    // allMemories() orders by ts_end; the turns above were fed oldest-first, so
    // sort by turn to compare in conversation order.
    const titles = w.store
      .allMemories()
      .slice()
      .sort((a, b) => a.turn - b.turn)
      .map((m) => m.title)
    assert.equal(titles[0], '子代理：worker（第 1 轮）')
    assert.equal(titles[1], '子代理通知：done', 'a notice does not consume a round number')
    assert.equal(titles[2], '子代理：worker（第 2 轮）')
  } finally {
    w.close()
  }
})

test('the round number counts relayed turns per session, from 1', () => {
  const w = world()
  try {
    const s = session()
    const relay = { kind: 'agent-message', form: 'relay', agent: 'worker' }
    for (const e of turn(1, [userMessage('真话', { source: { kind: 'user' } })], Date.now() - 300_000)) w.capture.observe(s, e)
    for (const e of turn(2, [userMessage('第一次转达', { source: relay })], Date.now() - 200_000)) w.capture.observe(s, e)
    for (const e of turn(3, [userMessage('第二次转达', { source: relay })], Date.now() - 100_000)) w.capture.observe(s, e)
    const titles = w.store.allMemories().map((m) => m.title)
    assert.ok(titles.includes('子代理：worker（第 1 轮）'), JSON.stringify(titles))
    assert.ok(titles.includes('子代理：worker（第 2 轮）'), JSON.stringify(titles))
    assert.equal(titles.filter((t) => t.startsWith('子代理：')).length, 2, 'the ordinary turn keeps its own title')
  } finally {
    w.close()
  }
})

test('an ordinary message keeps the text-derived title', () => {
  const w = world()
  try {
    const s = session()
    for (const e of turn(1, [userMessage('把脚本跑一遍')], Date.now() - 60_000)) w.capture.observe(s, e)
    const memory = w.store.allMemories()[0]
    assert.equal(memory.title, '把脚本跑一遍')
    assert.equal(memory.title.startsWith('子代理：'), false)
  } finally {
    w.close()
  }
})

// --- S4: the first relayed message wins, verbatim --------------------------

test('several relayed messages: user_text is the first one, exactly', () => {
  const w = world()
  try {
    const s = session()
    const relay = { kind: 'agent-message', form: 'relay', agent: 'worker' }
    const first = '第一条\n带换行与「引号」的原话'
    const second = '第二条不该被选中'
    for (const e of turn(1, [userMessage(first, { source: relay }), userMessage(second, { seq: 3, source: relay })], Date.now() - 60_000)) {
      w.capture.observe(s, e)
    }
    const memory = w.store.allMemories()[0]
    assert.equal(memory.userText, first, 'verbatim, no prefix, no joining')
    assert.equal(memory.userText.includes(second), false)
  } finally {
    w.close()
  }
})

test('a long message is stored whole', () => {
  const w = world()
  try {
    const s = session()
    const long = '部署一个长服务文本'.repeat(88) + 'x'.repeat(8)
    assert.equal(long.length, 800)
    for (const e of turn(1, [userMessage(long, { source: { kind: 'agent-message', form: 'relay' } })], Date.now() - 60_000)) {
      w.capture.observe(s, e)
    }
    assert.equal(w.store.allMemories()[0].userText, long)
  } finally {
    w.close()
  }
})

// --- S5: subagent SESSIONS are still out of the store ----------------------

test('a subagent session still produces no memory', () => {
  const w = world()
  try {
    const sub = { ...session('sub1'), header: { origin: 'subagent', cwd: 'C:\\work\\demo' } }
    for (const e of turn(1, [userMessage('子代理会话里的消息')], Date.now() - 60_000)) w.capture.observe(sub, e)
    assert.equal(w.store.counts().memories, 0)
  } finally {
    w.close()
  }
})

test('includeSubagents=true still records a subagent session, with its title', () => {
  const w = world({ includeSubagents: true })
  try {
    const sub = { ...session('sub1'), header: { origin: 'subagent', cwd: 'C:\\work\\demo' } }
    const source = { kind: 'agent-message', form: 'relay', agent: 'child' }
    for (const e of turn(1, [userMessage('子代理会话里的消息', { source })], Date.now() - 60_000)) w.capture.observe(sub, e)
    assert.equal(w.store.counts().memories, 1)
    assert.equal(w.store.allMemories()[0].title, '子代理：child（第 1 轮）')
  } finally {
    w.close()
  }
})