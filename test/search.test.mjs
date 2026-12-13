import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/db.js'
import { Search } from '../src/search.js'

function world({ dims = 384 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-search-'))
  const store = new Store(join(dir, 'engram.db'))
  const search = new Search(store, { dims, recencyBoost: 0 })
  search.rebuild()
  return {
    store,
    search,
    close() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function addMemory(w, { id, title, summary, project = 'p', tsEnd = 1000, turn }) {
  const { vec, vecScale } = w.search.encodeFor('memory', `${title}\n${summary}`)
  const row = {
    id,
    sessionId: 's1',
    turn,
    project,
    cwd: '/p',
    tsStart: tsEnd,
    tsEnd,
    title,
    summary,
    flow: [],
    outcome: 'success',
    outcomeNote: '',
    tags: [],
    content: `${title} 的原文`,
    contentState: 'full',
    bytes: 100,
    contentBytes: 40,
    hits: 0,
    vec,
    vecScale,
  }
  w.store.insertMemory(row)
  w.search.add('memory', row)
  return row
}

function addEpisode(w, { id, title, action, project = 'p', tsEnd = 1000, memoryIds = [] }) {
  const { vec, vecScale } = w.search.encodeFor('episode', `${title}\n${action}`)
  const row = {
    id,
    createdAt: tsEnd,
    trigger: 'explicit_save',
    triggerNote: null,
    sessionId: 's1',
    project,
    cwd: '/p',
    tsStart: tsEnd - 10,
    tsEnd,
    title,
    action,
    flow: ['运行 whitelist 命令'],
    outcome: 'success',
    outcomeNote: '',
    tags: [],
    memoryCount: memoryIds.length,
    bytes: 100,
    hits: 0,
    vec,
    vecScale,
  }
  w.store.insertEpisode(row)
  w.search.add('episode', row)
  if (memoryIds.length > 0) w.store.linkEpisode(id, memoryIds)
  return row
}

test('episodes are returned before memories', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '修复沙箱拒写', summary: '定位 ACL 并重建权限', turn: 1 })
    assert.equal(w.search.memories.get('m1').content, undefined, 'index must not retain transcripts')
    assert.ok(w.store.getMemory('m1').content, 'DB still has the transcript')
    addEpisode(w, { id: 'ep1', title: '修复沙箱 ACL', action: '定位并修复沙箱拒写问题', memoryIds: ['m1'] })
    addMemory(w, { id: 'm2', title: '沙箱配置说明', summary: '记录沙箱参数', turn: 2 })

    const { episodes, memories } = w.search.recall({ query: '沙箱', limit: 5, project: 'p' })
    assert.equal(episodes[0].row.id, 'ep1')
    assert.ok(memories.every((hit) => hit.row.id !== 'm1'), 'memories covered by a returned episode are skipped')
  } finally {
    w.close()
  }
})

test('memories fill the remaining slots when no episode matches', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm9', title: '记忆库设计', summary: '本地向量索引与淘汰策略', turn: 9 })
    addEpisode(w, { id: 'ep9', title: '无关任务', action: '调整构建脚本', memoryIds: [] })

    const { episodes, memories } = w.search.recall({ query: '记忆库 向量', limit: 5, project: 'p' })
    assert.equal(episodes.length, 0)
    assert.equal(memories[0]?.row.id, 'm9')
  } finally {
    w.close()
  }
})

test('limit caps the episode stage and leaves no room for memories', () => {
  const w = world()
  try {
    addEpisode(w, { id: 'ep1', title: '沙箱问题 A', action: '修复沙箱', tsEnd: 2000 })
    addMemory(w, { id: 'm1', title: '沙箱问题 B', summary: '沙箱细节', turn: 1, tsEnd: 1000 })
    const { episodes, memories } = w.search.recall({ query: '沙箱', limit: 1, project: 'p' })
    assert.equal(episodes.length, 1)
    assert.equal(memories.length, 0)
  } finally {
    w.close()
  }
})

test('project filter excludes other projects but keeps global rows', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '沙箱 A', summary: '沙箱', project: 'other', turn: 1 })
    addMemory(w, { id: 'm2', title: '沙箱 B', summary: '沙箱', project: 'p', turn: 2 })
    const { memories } = w.search.recall({ query: '沙箱', limit: 5, project: 'p' })
    assert.deepEqual(memories.map((h) => h.row.id), ['m2'])
  } finally {
    w.close()
  }
})

test('rebuild does not load transcripts into the index', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '大原文', summary: '摘要', turn: 1 })
    const again = new Search(w.store, { dims: 384, recencyBoost: 0 })
    again.rebuild()
    assert.equal(again.memories.get('m1').content, undefined)
    assert.ok(w.store.getMemory('m1').content)
  } finally {
    w.close()
  }
})

test('changing embedDims re-encodes existing rows', () => {
  const w = world({ dims: 64 })
  try {
    addMemory(w, { id: 'm1', title: '沙箱', summary: '修复', turn: 1 })
    assert.equal(w.store.getMemory('m1').vec.length, 64)
    assert.equal(w.store.getMeta('embed_dims'), 64)

    const next = new Search(w.store, { dims: 128, recencyBoost: 0 })
    next.rebuild()

    assert.equal(w.store.getMeta('embed_dims'), 128)
    assert.equal(w.store.getMemory('m1').vec.length, 128)
    assert.equal(next.memories.get('m1').vec.length, 128)
  } finally {
    w.close()
  }
})

test('unrelated queries return nothing instead of noise', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '数据库迁移', summary: 'SQLite schema 升级', turn: 1 })
    const { episodes, memories } = w.search.recall({ query: '今天天气怎么样', limit: 5, project: 'p' })
    assert.equal(episodes.length + memories.length, 0)
  } finally {
    w.close()
  }
})

// --- D1: dedup by episode linkage (recall()) -------------------------------

/** All ids returned by one recall call, in order. */
const idsOf = ({ episodes, memories }) => [
  ...episodes.map((hit) => hit.row.id),
  ...memories.map((hit) => hit.row.id),
]

test('D1: an episode and its member both rank high, only the episode returns', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '沙箱拒写修复', summary: '定位 ACL 并重建权限', turn: 1 })
    addEpisode(w, { id: 'ep1', title: '沙箱拒写修复', action: '定位 ACL 并重建权限', memoryIds: ['m1'] })

    for (const limit of [1, 2, 5]) {
      const out = w.search.recall({ query: '沙箱 ACL 权限', limit, project: 'p' })
      const ids = idsOf(out)
      assert.ok(ids.includes('ep1'), `limit=${limit} must return the episode`)
      assert.equal(ids.includes('m1'), false, `limit=${limit} must not also return the member`)
      assert.equal(new Set(ids).size, ids.length, `limit=${limit} must not repeat ids`)
    }
  } finally {
    w.close()
  }
})

test('D1: the dedup holds across different queries on the same data', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '沙箱拒写修复', summary: '定位 ACL 并重建权限', turn: 1 })
    addMemory(w, { id: 'm2', title: '日志轮转', summary: '按天切分 events 文件', turn: 2 })
    addEpisode(w, { id: 'ep1', title: '沙箱拒写修复', action: '定位 ACL 并重建权限', memoryIds: ['m1'] })
    addEpisode(w, { id: 'ep2', title: '日志轮转', action: '按天切分 events 文件', memoryIds: ['m2'] })

    for (const query of ['沙箱 ACL', '池', '修复', '日志 events', '轮转 切分']) {
      const ids = idsOf(w.search.recall({ query, limit: 5, project: 'p' }))
      const episodeIds = ids.filter((id) => id.startsWith('ep_') || id.startsWith('ep'))
      const memoryIds = ids.filter((id) => (id.startsWith('mem') || /^m\d/.test(id)))
      // Any member whose episode is in the result must be absent.
      for (const entry of w.store.allEpisodes()) {
        if (!episodeIds.includes(entry.id)) continue
        for (const member of w.store.episodeMemoryIds(entry.id)) {
          assert.equal(memoryIds.includes(member), false, `query="${query}": ${member} covered by ${entry.id}`)
        }
      }
      assert.equal(new Set(ids).size, ids.length, `query="${query}" repeats an id`)
    }
  } finally {
    w.close()
  }
})

test('D1: a memory whose episode did NOT match is still returned', () => {
  const w = world()
  try {
    // The episode talks about something else, so the query must not match it;
    // its member memory does match and must survive the dedup. This is the
    // dangerous side effect: an over-eager `covered` set would swallow it.
    addMemory(w, { id: 'm1', title: 'SQLite 索引优化', summary: '给 memories 加复合索引', turn: 1 })
    addEpisode(w, { id: 'ep1', title: '部署脚本调整', action: '修改 docker compose 端口', memoryIds: ['m1'] })

    const out = w.search.recall({ query: 'SQLite 索引 复合', limit: 5, project: 'p' })
    assert.deepEqual(out.episodes.map((h) => h.row.id), [], 'the episode does not match this query')
    assert.deepEqual(out.memories.map((h) => h.row.id), ['m1'], 'the member memory is still returned')
  } finally {
    w.close()
  }
})

test('D1: a memory shared by two episodes is skipped once, not twice', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '沙箱拒写修复', summary: '定位 ACL', turn: 1 })
    addMemory(w, { id: 'm2', title: '沙箱补充', summary: '重建沙箱 ACL', turn: 2 })
    addEpisode(w, { id: 'ep1', title: '沙箱任务 A', action: '修复沙箱 ACL', memoryIds: ['m1', 'm2'] })
    addEpisode(w, { id: 'ep2', title: '沙箱任务 B', action: '再修沙箱 ACL', memoryIds: ['m1'] })

    const out = w.search.recall({ query: '沙箱 ACL', limit: 5, project: 'p' })
    const ids = idsOf(out)
    assert.equal(ids.includes('m1'), false, 'm1 is covered by both returned episodes')
    assert.equal(ids.includes('m2'), false, 'm2 is covered by ep1')
    assert.equal(new Set(ids).size, ids.length)
  } finally {
    w.close()
  }
})

test('D1: a memory with no episode at all is never deduped away', () => {
  const w = world()
  try {
    addMemory(w, { id: 'm1', title: '沙箱拒写修复', summary: '定位 ACL', turn: 1 })
    addMemory(w, { id: 'm2', title: '独立记录', summary: '没有任何 episode 覆盖', turn: 2 })
    addEpisode(w, { id: 'ep1', title: '沙箱任务', action: '修复沙箱 ACL', memoryIds: ['m1'] })

    const out = w.search.recall({ query: '沙箱 ACL 独立记录', limit: 5, project: 'p' })
    const ids = idsOf(out)
    assert.ok(ids.includes('ep1'))
    assert.equal(ids.includes('m1'), false)
    assert.ok(ids.includes('m2'), 'an orphan memory keeps its own slot')
  } finally {
    w.close()
  }
})

// --- H4: conclusion participates in retrieval without being indexed twice ---

test('H4: a conclusion in its own column is searchable', () => {
  const w = world()
  try {
    const row = addMemory(w, { id: 'mem_h4a', title: '普通标题', summary: '本回合：提交 abc1234', turn: 1 })
    row.conclusion = '提交 abc1234：修复独角兽向量编码'
    // Re-index with the column populated, as capture does after H4.
    w.search.add('memory', row)
    const { memories } = w.search.recall({ query: '独角兽 向量编码', limit: 5, project: 'p' })
    assert.ok(memories.some((hit) => hit.row.id === 'mem_h4a'), 'the conclusion text must be indexed')
  } finally {
    w.close()
  }
})

test('H4: a summary that already opens with 结论： does not index the column again', () => {
  const w = world()
  try {
    // Pre-H4 shape: the whole conclusion lives inside the summary.
    const summary = '结论：修复独角兽向量编码；流程：运行 → 修改；结果：成功'
    const row = addMemory(w, { id: 'mem_h4b', title: '旧格式', summary, turn: 1 })
    row.conclusion = '修复独角兽向量编码'
    const text = w.search.textOf(row)
    const occurrences = text.split('独角兽').length - 1
    assert.equal(occurrences, 1, `the phrase must appear once in the indexed text, got ${occurrences}`)
  } finally {
    w.close()
  }
})

test('H4: a new-shape row indexes the column exactly once when the summary does not repeat it', () => {
  const w = world()
  try {
    const row = addMemory(w, { id: 'mem_h4c', title: '新格式', summary: '本回合：提交 abc1234；流程：运行；结果：成功', turn: 1 })
    row.conclusion = '提交 abc1234：修复独角兽向量编码'
    const text = w.search.textOf(row)
    assert.equal(text.split('独角兽').length - 1, 1, 'indexed exactly once')
  } finally {
    w.close()
  }
})

test('H4: a row with no conclusion indexes nothing extra', () => {
  const w = world()
  try {
    const row = addMemory(w, { id: 'mem_h4d', title: '无结论', summary: '本回合：运行', turn: 1 })
    assert.equal(w.search.conclusionExtra(row), '')
    assert.equal(w.search.textOf(row).includes('null'), false)
  } finally {
    w.close()
  }
})
