import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db.js'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { Search } from '../src/search.js'
import { Writer } from '../src/evict.js'
import { capUserText, registerSubagentNotices, registerTools } from '../src/tools.js'
import { resolveConfig } from '../src/config.js'
import { blockPath, writeBlock } from '../src/block.js'

const DAY = 86400000

function world({ evictGraceDays = 7, memoryBlockMaxChars, userTextMaxChars } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-tools-'))
  const config = resolveConfig({
    evictGraceDays,
    dataDir: dir,
    ...(memoryBlockMaxChars === undefined ? {} : { memoryBlockMaxChars }),
    ...(userTextMaxChars === undefined ? {} : { userTextMaxChars }),
  })
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: config.embedDims })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl') })
  const tools = new Map()
  const sections = []
  const agentListeners = []
  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
    on: (event, handler) => {
      if (event === 'agent/created') agentListeners.push(handler)
    },
    systemPrompt: {
      section: (spec) => {
        sections.push(spec)
        return () => {}
      },
      // The real resolver: `getSectionOrder` reads the official SECTION_ORDERS
      // table, so tests catch a bogus slot name exactly like production does.
      getSectionOrder: (name) => SystemPrompt.prototype.getSectionOrder.call(null, name),
    },
  }
  registerTools({ ctx, store, search, writer, capture: { resumeLog: [] }, config })
  return {
    dir,
    store,
    search,
    tools,
    sections,
    agentListeners,
    close() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const episode = (id, at) => ({
  id,
  createdAt: at,
  trigger: 'explicit_save',
  triggerNote: null,
  sessionId: 's1',
  project: 'p',
  cwd: '/p',
  tsStart: at,
  tsEnd: at,
  title: id,
  action: 'a',
  flow: [],
  outcome: 'success',
  outcomeNote: '',
  tags: [],
  memoryCount: 0,
  bytes: 10,
})

const memory = (id, turn, at) => ({
  id,
  sessionId: 's1',
  turn,
  project: 'p',
  cwd: '/p',
  tsStart: at,
  tsEnd: at,
  title: id,
  userText: 's',
  flow: [],
  outcome: 'success',
  outcomeNote: '',
  tags: [],
  content: 'x',
  contentState: 'full',
  bytes: 10,
  contentBytes: 1,
})

test('memory_stats reports the eviction grace window', async () => {
  const w = world({ evictGraceDays: 7 })
  try {
    const now = Date.now()
    w.store.insertEpisode(episode('epOld', now - 9 * DAY))
    w.store.insertMemory(memory('mOld', 1, now - 8 * DAY))
    w.store.insertMemory(memory('mNew', 2, now - DAY))
    w.store.setMeta('alpha', 0.5)

    const stats = await w.tools.get('memory_stats').execute({}, {})
    assert.equal(stats.evictGraceDays, 7)
    assert.equal(stats.entries, 3)
    assert.equal(stats.evictableEntries, 2)
    assert.equal(stats.protectedEntries, 1)
    assert.equal(stats.nextEvictCount, 1)
    assert.equal(stats.nextEvictCandidates, 1)
  } finally {
    w.close()
  }
})

test('memory_stats clamps a bad grace value back to the default', async () => {
  const w = world({ evictGraceDays: -3 })
  try {
    const stats = await w.tools.get('memory_stats').execute({}, {})
    assert.equal(stats.evictGraceDays, 7)
  } finally {
    w.close()
  }
})

test('memory_save rejects a missing required action before executing', async () => {
  const w = world()
  try {
    await assert.rejects(() => w.tools.get('memory_save').execute({}, {}), /invalid arguments/)
  } finally {
    w.close()
  }
})

// --- L: system sections follow the cookbook --------------------------------

test('both sections set the four required registration fields', () => {
  const w = world()
  try {
    assert.equal(w.sections.length, 3, 'tool:memory, tool:memory-note, tool:memory-block')
    for (const spec of w.sections) {
      assert.ok(spec.name, 'a stable namespaced name')
      assert.equal(Number.isFinite(spec.order), true, `${spec.name} needs a finite order`)
      assert.equal(spec.interpolate, false, `${spec.name} must set interpolate: false`)
      assert.ok(typeof spec.replacement === 'string' && spec.replacement.trim(), `${spec.name} needs a replacement notice`)
      assert.ok(typeof spec.retirement === 'string' && spec.retirement.trim(), `${spec.name} needs a retirement notice`)
      assert.equal(spec.complete, undefined, 'plugins must not use complete: true')
    }
  } finally {
    w.close()
  }
})

test('the section order comes from a real named slot, not a bare number', () => {
  const w = world()
  try {
    const expected = SystemPrompt.prototype.getSectionOrder.call(null, 'TOOL_REPORT')
    assert.equal(Number.isFinite(expected), true, 'TOOL_REPORT must be a registered slot')
    for (const spec of w.sections) assert.equal(spec.order, expected)
  } finally {
    w.close()
  }
})

test('memory_note is registered alongside the four existing tools', () => {
  const w = world()
  try {
    assert.deepEqual(
      [...w.tools.keys()].sort(),
      ['memory_note', 'memory_open', 'memory_recall', 'memory_save', 'memory_stats'],
    )
  } finally {
    w.close()
  }
})

// --- N1: memory_save exposes a conclusion parameter ------------------------

test('the memory_save schema declares an optional conclusion string', () => {
  const w = world()
  try {
    const tool = w.tools.get('memory_save')
    const prop = tool.parameters.properties.conclusion
    assert.ok(prop, 'conclusion must be in the schema')
    assert.equal(prop.type, 'string')
    assert.equal(prop.description.length > 40, true, 'the description must explain when to write it')
    assert.equal(prop.description.includes('200'), true, 'and how long it may be')
    assert.equal(tool.parameters.required.includes('conclusion'), false, 'it is optional')
  } finally {
    w.close()
  }
})

// --- D1: the block itself is a system section ------------------------------

test('the memory block is injected as its own system section', () => {
  const w = world()
  try {
    const spec = w.sections.find((s) => s.name === 'tool:memory-block')
    assert.ok(spec, 'a tool:memory-block section must be registered')
    assert.equal(Number.isFinite(spec.order), true)
    assert.equal(spec.interpolate, false)
    assert.equal(typeof spec.text, 'function', 'text must be a callback so it is read per step')
  } finally {
    w.close()
  }
})

test('the block section reads the file on every call and handles a missing file', () => {
  const w = world()
  try {
    const spec = w.sections.find((s) => s.name === 'tool:memory-block')
    assert.equal(spec.text(), '', 'a missing block reads as empty, not as an error')
    writeBlock(blockPath(w.dir, ''), '第一版内容')
    assert.equal(spec.text(), '第一版内容')
    writeBlock(blockPath(w.dir, ''), '第二版内容')
    assert.equal(spec.text(), '第二版内容', 'no cache: the next call sees the new file')
  } finally {
    w.close()
  }
})

// --- 子代理：能读，不能写 ---------------------------------------------------

function listeners() {
  const out = []
  const ctx = { on: (event, handler) => { if (event === 'agent/created') out.push(handler) } }
  registerSubagentNotices(ctx, { info() {}, warn() {} })
  return out
}

function subagentAgent() {
  const guards = []
  const agent = {
    session: { id: 'sub1', header: { origin: 'subagent' } },
    ctx: {
      tools: { guard: (fn) => { guards.push(fn); return () => {} } },
      systemPrompt: {
        section: () => () => {},
        getSectionOrder: (name) => SystemPrompt.prototype.getSectionOrder.call(null, name),
      },
      effect: () => {},
    },
  }
  return { agent, guards }
}

test('creating a subagent installs one memory_note guard on its own scope', () => {
  const w = world()
  try {
    const { agent, guards } = subagentAgent()
    for (const listener of listeners()) listener({ agent })
    assert.equal(guards.length, 1, 'exactly one guard per subagent')
  } finally {
    w.close()
  }
})

test('the guard refuses write and append, and leaves read and other tools alone', () => {
  const w = world()
  try {
    const { agent, guards } = subagentAgent()
    for (const listener of listeners()) listener({ agent })
    const deny = guards[0]
    const call = (argumentsArg) => ({ name: 'memory_note', arguments: argumentsArg, agent })
    const write = deny(call({ action: 'write', text: 'x' }))
    const append = deny(call({ action: 'append', text: 'x' }))
    assert.equal(write.info.code, 'READ_ONLY_SESSION')
    assert.equal(append.info.code, 'READ_ONLY_SESSION')
    assert.equal(deny(call({ action: 'read' })), undefined)
    assert.equal(deny({ name: 'memory_save', arguments: {}, agent }), undefined, 'other tools are untouched')
  } finally {
    w.close()
  }
})

test('a main-session agent is never guarded or messaged', () => {
  const w = world()
  try {
    const guards = []
    const agent = {
      session: { id: 'main', header: {} },
      ctx: { tools: { guard: (fn) => { guards.push(fn); return () => {} } } },
    }
    for (const listener of listeners()) listener({ agent })
    assert.equal(guards.length, 0)
  } finally {
    w.close()
  }
})
// --- user_text: the complete wording is stored, the card is capped -------------

function insertMemoryWithText(w, { id, turn, at, userText }) {
  w.store.insertMemory({
    id,
    sessionId: 's1',
    turn,
    project: 'p',
    cwd: '/p',
    tsStart: at,
    tsEnd: at,
    title: id,
    userText,
    flow: [],
    outcome: 'success',
    outcomeNote: '',
    tags: [],
    content: 'body',
    contentState: 'full',
    bytes: 10,
    contentBytes: 4,
  })
  // Rebuild so the in-memory index sees a row written straight to the store.
  w.search.rebuild()
}

test('capUserText cuts at the limit with no marker and leaves short text alone', () => {
  const long = '长'.repeat(800)
  assert.equal(capUserText(long, 500).length, 500, 'cut exactly at the cap')
  assert.equal(capUserText(long, 500).includes('…'), false, 'no ellipsis is added')
  assert.equal(capUserText(long, 500).includes('已截断'), false, 'no truncation notice is added')
  assert.equal(capUserText(long, 500), long.slice(0, 500))
  assert.equal(capUserText('短文本', 500), '短文本', 'text under the cap comes back byte for byte')
  assert.equal(capUserText('正好五个字', 5), '正好五个字', 'exactly at the cap is untouched')
  assert.equal(capUserText(null, 500), '')
})

test('memory_recall caps user_text at userTextMaxChars and keeps the stored row whole', async () => {
  const w = world({ userTextMaxChars: 20 })
  try {
    const long = '部署一个服务'.repeat(160)
    insertMemoryWithText(w, { id: 'mLong', turn: 1, at: Date.now() - DAY, userText: long })
    const result = await w.tools.get('memory_recall').execute({ query: '部署服务', scope: 'all' }, { agent: { session: { id: 's1', header: { cwd: '/p' } } } })
    const card = result.items.find((item) => item.id === 'mLong')
    assert.ok(card, 'the memory must be recalled')
    assert.equal(card.user_text.length, 20, 'the card carries at most the configured cap')
    assert.equal(card.user_text, long.slice(0, 20))
    assert.equal(card.user_text.includes('…'), false, 'no marker on a capped value')
    assert.equal('summary' in card, false, 'the old field name is gone')
    // The row itself is untouched: only the way out is capped.
    assert.equal(w.store.getMemory('mLong').userText, long) // exactly what the store holds
  } finally {
    w.close()
  }
})

test('memory_recall leaves user_text alone when it fits, and the value comes from config', async () => {
  const short = '一句话'.repeat(10)
  for (const [cap, expected] of [[500, short], [20, short.slice(0, 20)]]) {
    const w = world({ userTextMaxChars: cap })
    try {
      insertMemoryWithText(w, { id: 'm1', turn: 1, at: Date.now() - DAY, userText: short })
      const result = await w.tools.get('memory_recall').execute({ query: '一句话', scope: 'all' }, { agent: { session: { id: 's1', header: { cwd: '/p' } } } })
      const card = result.items.find((item) => item.id === 'm1')
      assert.ok(card)
      assert.equal(card.user_text, expected, `cap ${cap}`)
    } finally {
      w.close()
    }
  }
})

test('memory_open applies the same cap to the user_text it returns', async () => {
  const w = world({ userTextMaxChars: 12 })
  try {
    const long = '检查日志文件'.repeat(60)
    insertMemoryWithText(w, { id: 'mOpen', turn: 1, at: Date.now() - DAY, userText: long })
    const opened = await w.tools.get('memory_open').execute({ ids: ['mOpen'] }, { agent: { session: { id: 's1', header: { cwd: '/p' } } } })
    assert.equal(opened.items.length, 1)
    assert.equal(opened.items[0].user_text, long.slice(0, 12))
    assert.equal(opened.items[0].body, 'body', 'the transcript body keeps its own maxChars rule')
  } finally {
    w.close()
  }
})

test('the config form exposes userTextMaxChars right after detailMaxChars', async () => {
  const fs = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { dirname } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(join(here, '..', 'client.js'), 'utf8')
  assert.ok(source.includes("{ key: 'userTextMaxChars', kind: 'number' }"), 'the field is in FIELDS')
  assert.ok(source.includes("userTextMaxChars: 'User text cap (chars)'"), 'English label')
  assert.ok(source.includes("userTextMaxChars: '用户原话上限（字符）'"), 'Chinese label')
  const detail = source.indexOf("{ key: 'detailMaxChars'")
  const user = source.indexOf("{ key: 'userTextMaxChars'")
  assert.ok(detail >= 0 && user > detail, 'userTextMaxChars follows detailMaxChars')
  assert.equal(source.slice(detail, user).includes('kind:'), true)
})