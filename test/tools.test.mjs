import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db.js'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { Search } from '../src/search.js'
import { Writer } from '../src/evict.js'
import { registerTools } from '../src/tools.js'
import { resolveConfig } from '../src/config.js'

const DAY = 86400000

function world({ evictGraceDays = 7 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-tools-'))
  const config = resolveConfig({ evictGraceDays })
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: config.embedDims })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl') })
  const tools = new Map()
  const sections = []
  const ctx = {
    tools: { register: (def) => tools.set(def.name, def) },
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
    tools,
    sections,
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
  summary: 's',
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
    assert.equal(w.sections.length, 2)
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