import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { blockPath, readBlock, writeBlock } from '../src/block.js'
import { defineNoteTool, isSubagentSession, noteAction } from '../src/note-tool.js'
import { registerTools } from '../src/tools.js'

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

/**
 * A `world()` whose config is wired into the **real** `SystemPrompt` service.
 *
 * No stub in the path: `registerTools` registers the sections the way
 * `index.js` does in production, and `assemble()` runs the shipped
 * implementation (including sorting and the callback evaluation), so this is
 * the only place a test sees what the model actually receives.
 *
 * @returns {object} the `world()` fields plus `prompt`; `close()` disposes too.
 */
function realService(overrides = {}) {
  const w = world(overrides)
  const root = new Context()
  const prompt = new SystemPrompt(root, {})
  const ctx = { systemPrompt: prompt, tools: { register() {} }, on() {} }
  const config = { ...w.config, dataDir: w.dir }
  registerTools({ ctx, store: {}, search: {}, writer: {}, capture: { resumeLog: [] }, config })
  const close = w.close
  return {
    ...w,
    prompt,
    close() {
      // The real service registers one effect per section; drop them all.
      root.fiber?.dispose?.()
      close()
    },
  }
}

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

// --- P1/P3: the real service puts the file into the system prompt ----------
//
// The two tests above only prove the section *callback* re-reads the file.
// They would still pass if the section were never assembled, or if the real
// SystemPrompt did not call `text` per step. This one goes through the
// shipped service end to end: it is the project's only proof that someone
// editing <dataDir>/memory.md sees the change in the next request's prompt.

test('the real system prompt carries the block and picks up an outside edit', async () => {
  const w = realService()
  try {
    const blockOf = async () => {
      const { sections } = await w.prompt.assemble({})
      const section = sections.find((s) => s.name === 'tool:memory-block')
      assert.ok(section, 'the assembled prompt must contain a tool:memory-block section')
      return section.text
    }

    // The file lives where the docs say it does.
    assert.equal(w.file, join(w.dir, 'memory.md'), 'default path is <dataDir>/memory.md')
    assert.equal(await blockOf(), '', 'a fresh install contributes no block text')

    writeBlock(w.file, '回答用中文。')
    const first = await blockOf()
    assert.ok(first.includes('回答用中文。'), 'the block written to disk is in the system prompt')

    // An editor outside the plugin changes the file; no reload, no cache.
    writeFileSync(w.file, '回答用日文。', 'utf8')
    const second = await blockOf()
    assert.ok(second.includes('回答用日文。'), 'the next assemble sees the outside edit')
    assert.ok(!second.includes('回答用中文。'), 'the previous text is gone, not appended')

    // Editing is one-way from the model's seat: clearing the file clears the text.
    rmSync(w.file)
    assert.equal(await blockOf(), '', 'a deleted block stops contributing text')
  } finally {
    w.close()
  }
})
test('the clamp is applied inside assemble, and the file keeps its full text', async () => {
  const w = realService({ memoryBlockMaxChars: 40 })
  try {
    writeBlock(w.file, 'z'.repeat(400))
    const { sections } = await w.prompt.assemble({})
    const text = sections.find((s) => s.name === 'tool:memory-block').text
    assert.ok(text.includes('记忆区已按上限截断'), 'the model sees the truncation notice')
    assert.ok(Array.from(text).length <= 40, 'the ceiling is counted in code points')
    assert.equal(readBlock(w.file), 'z'.repeat(400), 'clamping never rewrites the file')
  } finally {
    w.close()
  }
})
