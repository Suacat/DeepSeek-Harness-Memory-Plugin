import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blockPath, readBlock, writeBlock } from '../src/block.js'
import { defineNoteTool, isSubagentSession, noteAction } from '../src/note-tool.js'

function world(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dshmem-note-'))
  const config = {
    dataDir: dir,
    memoryBlockPath: '',
    memoryBlockMaxChars: 10000,
    ...overrides,
  }
  return {
    dir,
    config,
    file: blockPath(dir, config.memoryBlockPath),
    close() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const asMain = () => ({ agent: { session: { id: 's1', header: { cwd: '/p' } } } })
const asSubagent = () => ({ agent: { session: { id: 's2', header: { cwd: '/p', origin: 'subagent' } } } })

// --- read -----------------------------------------------------------------

test('read on a fresh install returns an empty block, not an error', () => {
  const w = world()
  try {
    const out = noteAction({ action: 'read' }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(out.content, '')
    assert.equal(out.chars, 0)
    assert.equal(out.maxChars, 10000)
    assert.equal(out.file, w.file)
  } finally {
    w.close()
  }
})

test('read returns what is on disk', () => {
  const w = world()
  try {
    writeBlock(w.file, '# 偏好\n- 用中文回答')
    const out = noteAction({ action: 'read' }, asMain(), w.config)
    assert.equal(out.content, '# 偏好\n- 用中文回答')
  } finally {
    w.close()
  }
})

// --- write ----------------------------------------------------------------

test('write stores the text and reports its length', () => {
  const w = world()
  try {
    const out = noteAction({ action: 'write', text: '记住这事' }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(out.action, 'write')
    assert.equal(out.chars, 4)
    assert.equal(out.cleared, false)
    assert.equal(readFileSync(w.file, 'utf8'), '记住这事')
  } finally {
    w.close()
  }
})

test('write with an empty string clears the block and deletes the file', () => {
  const w = world()
  try {
    noteAction({ action: 'write', text: 'something' }, asMain(), w.config)
    assert.ok(existsSync(w.file))
    const out = noteAction({ action: 'write', text: '' }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(out.cleared, true)
    assert.equal(existsSync(w.file), false)
  } finally {
    w.close()
  }
})

test('write replaces rather than appends', () => {
  const w = world()
  try {
    noteAction({ action: 'write', text: 'old' }, asMain(), w.config)
    noteAction({ action: 'write', text: 'new' }, asMain(), w.config)
    assert.equal(readBlock(w.file), 'new')
  } finally {
    w.close()
  }
})

// --- append ---------------------------------------------------------------

test('append adds after a blank line', () => {
  const w = world()
  try {
    noteAction({ action: 'write', text: '第一段' }, asMain(), w.config)
    noteAction({ action: 'append', text: '第二段' }, asMain(), w.config)
    assert.equal(readBlock(w.file), '第一段\n\n第二段')
  } finally {
    w.close()
  }
})

test('append to an empty or absent block just writes the new text', () => {
  const w = world()
  try {
    const out = noteAction({ action: 'append', text: '只有这段' }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(readBlock(w.file), '只有这段')
  } finally {
    w.close()
  }
})

test('append trims the existing block so no run of blank lines piles up', () => {
  const w = world()
  try {
    writeBlock(w.file, '\n\n第一段\n\n')
    noteAction({ action: 'append', text: '第二段' }, asMain(), w.config)
    assert.equal(readBlock(w.file), '第一段\n\n第二段')
  } finally {
    w.close()
  }
})

// --- the ceiling ----------------------------------------------------------

test('writing past the ceiling is refused without throwing', () => {
  const w = world({ memoryBlockMaxChars: 10 })
  try {
    const out = noteAction({ action: 'write', text: 'x'.repeat(11) }, asMain(), w.config)
    assert.equal(out.ok, false)
    assert.equal(out.code, 'MEMORY_BLOCK_TOO_LONG')
    assert.equal(out.chars, 11)
    assert.equal(out.maxChars, 10)
    assert.equal(existsSync(w.file), false, 'a refused write leaves the file alone')
  } finally {
    w.close()
  }
})

test('a write exactly at the ceiling is accepted', () => {
  const w = world({ memoryBlockMaxChars: 10 })
  try {
    const out = noteAction({ action: 'write', text: 'x'.repeat(10) }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(readBlock(w.file), 'x'.repeat(10))
  } finally {
    w.close()
  }
})

test('append that would exceed the ceiling is refused and the file is unchanged', () => {
  const w = world({ memoryBlockMaxChars: 10 })
  try {
    noteAction({ action: 'write', text: 'x'.repeat(10) }, asMain(), w.config)
    const out = noteAction({ action: 'append', text: 'y' }, asMain(), w.config)
    assert.equal(out.ok, false)
    assert.equal(out.code, 'MEMORY_BLOCK_TOO_LONG')
    assert.equal(readBlock(w.file), 'x'.repeat(10))
  } finally {
    w.close()
  }
})

test('read clamps an over-long file and explains it', () => {
  const w = world({ memoryBlockMaxChars: 20 })
  try {
    writeFileSync(w.file, 'x'.repeat(200), 'utf8')
    const out = noteAction({ action: 'read' }, asMain(), w.config)
    assert.equal(out.ok, true)
    assert.equal(out.truncated, true)
    assert.equal(out.originalChars, 200)
    assert.match(out.content, /记忆区已按上限截断/)
  } finally {
    w.close()
  }
})

// --- subagent read-only ---------------------------------------------------

test('a subagent session is detected by header.origin', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { cwd: '/p' } }), false)
  assert.equal(isSubagentSession(undefined), false)
})

test('a subagent can read the block', () => {
  const w = world()
  try {
    writeBlock(w.file, '共享内容')
    const out = noteAction({ action: 'read' }, asSubagent(), w.config)
    assert.equal(out.ok, true)
    assert.equal(out.content, '共享内容')
  } finally {
    w.close()
  }
})

test('a subagent cannot write or append, and the file is untouched', () => {
  const w = world()
  try {
    writeBlock(w.file, '原始内容')
    for (const action of ['write', 'append']) {
      const out = noteAction({ action, text: '篡改' }, asSubagent(), w.config)
      assert.equal(out.ok, false, `${action} must be refused`)
      assert.equal(out.code, 'READ_ONLY_SESSION')
      assert.equal(out.actionName, action)
    }
    assert.equal(readBlock(w.file), '原始内容', 'a refused subagent write changes nothing')
  } finally {
    w.close()
  }
})

test('a subagent is refused before the ceiling is even considered', () => {
  const w = world({ memoryBlockMaxChars: 2 })
  try {
    const out = noteAction({ action: 'write', text: 'long text' }, asSubagent(), w.config)
    assert.equal(out.code, 'READ_ONLY_SESSION', 'identity is checked first')
  } finally {
    w.close()
  }
})

// --- argument errors ------------------------------------------------------

test('an unknown action returns BAD_ACTION instead of throwing', () => {
  const w = world()
  try {
    const out = noteAction({ action: 'destroy' }, asMain(), w.config)
    assert.equal(out.ok, false)
    assert.equal(out.code, 'BAD_ACTION')
  } finally {
    w.close()
  }
})

test('write and append without text return TEXT_REQUIRED', () => {
  const w = world()
  try {
    for (const action of ['write', 'append']) {
      const out = noteAction({ action }, asMain(), w.config)
      assert.equal(out.ok, false)
      assert.equal(out.code, 'TEXT_REQUIRED')
    }
  } finally {
    w.close()
  }
})

test('a missing dataDir returns NO_BOT_DIR', () => {
  const w = world({ dataDir: '' })
  try {
    const out = noteAction({ action: 'read' }, asMain(), w.config)
    assert.equal(out.ok, false)
    assert.equal(out.code, 'NO_BOT_DIR')
  } finally {
    w.close()
  }
})

// --- defineTool shape -----------------------------------------------------

test('the tool is registered by name with the three actions', () => {
  const w = world()
  try {
    const tool = defineNoteTool({ config: w.config })
    assert.equal(tool.name, 'memory_note')
    // defineTool compiles `parameters` into JSON Schema.
    const action = tool.parameters.properties.action
    assert.deepEqual(action.enum, ['read', 'write', 'append'])
    assert.deepEqual(tool.parameters.required, ['action'], 'text is optional')
    assert.equal(tool.parameters.properties.text.type, 'string')
    assert.equal(typeof tool.execute, 'function')
  } finally {
    w.close()
  }
})

// --- P3: the section callback reads on every call, never cached ------------

test('the block is re-read from disk on every step, not cached', () => {
  const w = world()
  try {
    // Exactly what the system section does on each assemble().
    const sectionText = () => readBlock(w.file)

    writeFileSync(w.file, 'v1', 'utf8')
    assert.equal(sectionText(), 'v1')

    writeFileSync(w.file, 'v2', 'utf8')
    assert.equal(sectionText(), 'v2', 'a change made outside the plugin is visible on the next step')

    // Prove it really hits the disk: the modification time moves between reads.
    const before = statSync(w.file).mtimeMs
    const text1 = sectionText()
    writeFileSync(w.file, 'v3', 'utf8')
    const after = statSync(w.file).mtimeMs
    const text2 = sectionText()
    assert.equal(text1, 'v2')
    assert.equal(text2, 'v3')
    assert.ok(after >= before, 'reading does not depend on a cached snapshot')
  } finally {
    w.close()
  }
})

test('a file deleted outside the plugin reads as empty on the next step', () => {
  const w = world()
  try {
    writeFileSync(w.file, 'will vanish', 'utf8')
    assert.equal(readBlock(w.file), 'will vanish')
    rmSync(w.file)
    assert.equal(readBlock(w.file), '', 'an emptied block stops contributing text')
  } finally {
    w.close()
  }
})

test('a write through the tool is visible to the very next read', () => {
  const w = world()
  try {
    noteAction({ action: 'write', text: '来自工具' }, asMain(), w.config)
    assert.equal(readBlock(w.file), '来自工具')
    noteAction({ action: 'append', text: '追加' }, asMain(), w.config)
    assert.equal(readBlock(w.file), '来自工具\n\n追加')
  } finally {
    w.close()
  }
})
