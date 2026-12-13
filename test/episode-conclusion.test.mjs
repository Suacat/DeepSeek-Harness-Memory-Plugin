import test from 'node:test'
import assert from 'node:assert/strict'
import { mergeConclusions, CONCLUSION_MAX_CHARS } from '../src/conclude.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Capture } from '../src/capture.js'
import { resolveConfig } from '../src/config.js'
import { Store } from '../src/db.js'
import { Writer } from '../src/evict.js'
import { Journal } from '../src/journal.js'
import { Search } from '../src/search.js'

// --- mergeConclusions: the pure join (H1b) ---------------------------------

test('H1b: member conclusions are joined in the order given', () => {
  const joined = mergeConclusions([
    { conclusion: '提交 aaa1111：feat: 一' },
    { conclusion: '改 …/src/b.ts' },
    { conclusion: '提交 bbb2222：fix: 二' },
  ])
  assert.equal(joined, '提交 aaa1111：feat: 一；改 …/src/b.ts；提交 bbb2222：fix: 二')
})

test('H1b: NULL and empty conclusions are skipped, not turned into separators', () => {
  const joined = mergeConclusions([
    { conclusion: null },
    { conclusion: '唯一结论' },
    { conclusion: '' },
    { conclusion: '   ' },
    { conclusion: undefined },
  ])
  assert.equal(joined, '唯一结论')
})

test('H1b: the same conclusion from two members appears once', () => {
  const joined = mergeConclusions([
    { conclusion: '提交 aaa1111：feat: 一' },
    { conclusion: '提交 aaa1111：feat: 一' },
    { conclusion: '另一条' },
  ])
  assert.equal(joined, '提交 aaa1111：feat: 一；另一条')
  assert.equal(joined.split('aaa1111').length - 1, 1, 'the duplicate is dropped')
})

test('H1b: no members, or no member with a conclusion, gives null — never a string', () => {
  assert.equal(mergeConclusions([]), null)
  assert.equal(mergeConclusions(undefined), null)
  assert.equal(mergeConclusions([{ conclusion: null }, { conclusion: '' }]), null)
})

test('H1b: an over-long join is cut to 200 characters with an ellipsis', () => {
  const joined = mergeConclusions([
    { conclusion: '甲'.repeat(150) },
    { conclusion: '乙'.repeat(150) },
  ])
  assert.equal(Array.from(joined).length, CONCLUSION_MAX_CHARS, 'exactly the H3 cap')
  assert.ok(joined.endsWith('…'), 'the cut is marked')
})

test('H1b: cutting counts code points, so an emoji is never split', () => {
  const joined = mergeConclusions([{ conclusion: '🐳'.repeat(300) }])
  assert.ok(Array.from(joined).length <= CONCLUSION_MAX_CHARS)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(joined), false)
})

// --- end to end through capture -------------------------------------------

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-h1b-'))
  const config = resolveConfig({})
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims: 384, recencyBoost: 0 })
  search.rebuild()
  const writer = new Writer({ store, index: search, config, auditPath: join(dir, 'log', 'm.jsonl') })
  const journal = new Journal({ dir: join(dir, 'journal'), maxBytes: 1 << 20 })
  let pressure = null
  const capture = new Capture({ store, writer, search, journal, config, pressureOf: () => pressure, logger: null })
  return {
    store,
    search,
    capture,
    setPressure(value) {
      pressure = value
    },
    close() {
      capture.disposeAll()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const session = (id) => ({ id, header: { cwd: 'C:\\work\\demo' }, requestContext: () => ({ contextWindow: 128000 }) })
const T0 = 1761690123456

/** One completed turn whose tool result carries a git commit line. */
function commitTurn(n, hash, subject) {
  const at = T0 + n * 100000
  return [
    { type: 'turn/start', seq: n * 10 + 1, time: at, data: { turn: n } },
    {
      type: 'user/message',
      seq: n * 10 + 2,
      time: at + 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `任务 ${n}` }] },
    },
    {
      type: 'tool/call',
      seq: n * 10 + 3,
      time: at + 2000,
      data: { turn: n, step: 1, callId: `c${n}`, name: 'pwsh', arguments: JSON.stringify({ command: 'git commit -am x' }) },
    },
    {
      type: 'tool/result',
      seq: n * 10 + 4,
      time: at + 3000,
      data: {
        turn: n,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: `c${n}`,
          isError: false,
          content: [{ type: 'text', text: `0\n[master ${hash}] ${subject}\n 1 file changed` }],
        },
      },
    },
    { type: 'turn/end', seq: n * 10 + 5, time: at + 4000, data: { turn: n, reason: { kind: 'completed' } } },
  ]
}

/** One completed turn with no tools at all — the member has no conclusion. */
function chatTurn(n, text) {
  const at = T0 + n * 100000
  return [
    { type: 'turn/start', seq: n * 10 + 1, time: at, data: { turn: n } },
    {
      type: 'user/message',
      seq: n * 10 + 2,
      time: at + 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    },
    { type: 'turn/end', seq: n * 10 + 3, time: at + 2000, data: { turn: n, reason: { kind: 'completed' } } },
  ]
}

test('H1b: an episode created over committed turns carries the joined conclusions', () => {
  const w = world()
  try {
    const s = session('s1')
    for (const event of commitTurn(1, 'aaa1111', 'feat: 第一件')) w.capture.observe(s, event)
    for (const event of commitTurn(2, 'bbb2222', 'fix: 第二件')) w.capture.observe(s, event)

    w.setPressure({ ratio: 0.95 })
    for (const event of chatTurn(3, '触发结段')) w.capture.observe(s, event)

    const episodes = w.store.allEpisodes()
    assert.equal(episodes.length, 1, 'a context-pressure episode was created')
    const conclusion = episodes[0].conclusion
    assert.ok(conclusion, 'episode.conclusion must not be null when members have conclusions')
    assert.match(conclusion, /提交 aaa1111/)
    assert.match(conclusion, /提交 bbb2222/)
    assert.ok(conclusion.indexOf('aaa1111') < conclusion.indexOf('bbb2222'), 'earlier member comes first')
  } finally {
    w.close()
  }
})

test('H1b: an episode whose members have no conclusion keeps NULL, never its action', () => {
  const w = world()
  try {
    const s = session('s2')
    for (const event of chatTurn(1, '你好')) w.capture.observe(s, event)
    for (const event of chatTurn(2, '再聊一句')) w.capture.observe(s, event)

    w.setPressure({ ratio: 0.95 })
    for (const event of chatTurn(3, '触发结段')) w.capture.observe(s, event)

    const episodes = w.store.allEpisodes()
    assert.equal(episodes.length, 1)
    const episode = episodes[0]
    assert.equal(episode.conclusion, null, 'no member conclusion means NULL')
    assert.notEqual(episode.conclusion, '', 'NULL, not an empty string')
    assert.notEqual(episode.conclusion, episode.action, 'never falls back to action')
    assert.ok(episode.action.length > 0, 'the episode still has its action')
    // Every member really lacks a conclusion — the assertion above is meaningful.
    const members = w.store.episodeMemories(episode.id)
    assert.ok(members.length > 0)
    assert.ok(members.every((m) => m.conclusion === null))
  } finally {
    w.close()
  }
})

test('H1b: a mid-turn save leaves NULL, and the later member link fills it in', () => {
  const w = world()
  try {
    const s = session('s3')
    // The model saves before the turn ends — the common real path. At that
    // moment no memory is persisted yet, so the episode is born conclusion-less.
    const events = commitTurn(1, 'ccc3333', 'feat: 中途保存')
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)

    const saved = w.capture.saveExplicit(s, { title: '中途保存', action: '中途保存', flow: [], outcome: 'success', outcomeNote: '', tags: [], summary: '本回合：中途保存' })
    assert.ok(saved.episode, 'the episode is created')
    assert.equal(saved.episode.conclusion, null, 'no member exists yet')

    // The turn finishes; the memory lands and links back to that episode.
    w.capture.observe(s, events[4])
    const episode = w.store.getEpisode(saved.episode.id)
    assert.equal(episode.conclusion, '提交 ccc3333（master）：feat: 中途保存', 'the link refreshes the conclusion')
  } finally {
    w.close()
  }
})

test('H1b: the refreshed conclusion is also what the index sees', () => {
  const w = world()
  try {
    const s = session('s4')
    const events = commitTurn(1, 'ddd4444', 'feat: 索引同步')
    for (const event of events.slice(0, 4)) w.capture.observe(s, event)
    const saved = w.capture.saveExplicit(s, { title: 't', action: 'a', flow: [], outcome: 'success', outcomeNote: '', tags: [], summary: 's' })
    w.capture.observe(s, events[4])

    const indexed = w.search.episodes.get(saved.episode.id)
    assert.ok(indexed, 'the episode stays in the index')
    assert.equal(indexed.conclusion, '提交 ddd4444（master）：feat: 索引同步')
  } finally {
    w.close()
  }
})

test('H1b: several members with the same conclusion contribute it once', () => {
  const w = world()
  try {
    const s = session('s5')
    // Two turns that report the very same commit line.
    for (const event of commitTurn(1, 'eee5555', 'feat: 重复')) w.capture.observe(s, event)
    for (const event of commitTurn(2, 'eee5555', 'feat: 重复')) w.capture.observe(s, event)

    w.setPressure({ ratio: 0.95 })
    for (const event of chatTurn(3, '触发结段')) w.capture.observe(s, event)

    const episode = w.store.allEpisodes()[0]
    assert.equal(episode.conclusion.split('eee5555').length - 1, 1, 'deduplicated')
  } finally {
    w.close()
  }
})
