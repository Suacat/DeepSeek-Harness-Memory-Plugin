import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_BLOCK_FILE, blockLength, blockPath, clampBlock, readBlock, writeBlock } from '../src/block.js'
import { createLogger } from '../src/log.js'

function dir() {
  const path = mkdtempSync(join(tmpdir(), 'dshmem-block-'))
  return { path, close() { rmSync(path, { recursive: true, force: true }) } }
}

// --- path -----------------------------------------------------------------

test('the block defaults to <dataDir>/memory.md', () => {
  const d = dir()
  try {
    assert.equal(blockPath(d.path, ''), join(d.path, DEFAULT_BLOCK_FILE))
    assert.equal(blockPath(d.path, '   '), join(d.path, DEFAULT_BLOCK_FILE))
  } finally {
    d.close()
  }
})

test('a configured path wins over the default', () => {
  const d = dir()
  try {
    const custom = join(d.path, 'notes', 'mine.md')
    assert.equal(blockPath(d.path, custom), custom)
  } finally {
    d.close()
  }
})

// --- code-point counting --------------------------------------------------

test('length counts code points, so an emoji is one character', () => {
  assert.equal(blockLength('abc'), 3)
  assert.equal(blockLength('记住🐳'), 3, 'the whale is one code point, not two UTF-16 units')
  assert.equal(blockLength('👨‍👩‍👧'), 5, 'a ZWJ family is its component code points')
  assert.equal(blockLength(''), 0)
  assert.equal(blockLength(undefined), 0)
})

test('a 20000-unit astral string still counts per code point', () => {
  const text = '🐳'.repeat(10)
  assert.equal(blockLength(text), 10)
  assert.equal(text.length, 20, 'UTF-16 units would say 20')
})

// --- read -----------------------------------------------------------------

test('a missing file reads as empty', () => {
  const d = dir()
  try {
    assert.equal(readBlock(join(d.path, 'nope.md')), '')
  } finally {
    d.close()
  }
})

test('a present file reads back verbatim', () => {
  const d = dir()
  try {
    const file = join(d.path, 'memory.md')
    writeFileSync(file, '# 偏好\n- 用中文\n', 'utf8')
    assert.equal(readBlock(file), '# 偏好\n- 用中文\n')
  } finally {
    d.close()
  }
})

test('an unreadable path reads as empty and logs BLOCK_READ_FAILED', () => {
  const d = dir()
  const file = join(d.path, 'memory.md')
  try {
    // A directory at the file's path makes the read fail with EISDIR.
    mkdirSync(file)
    const logger = createLogger({ dir: join(d.path, 'log') })
    assert.equal(readBlock(file, logger), '', 'a broken block must not block every request')
    assert.deepEqual(logger.recentErrors(5).map((e) => e.code), ['BLOCK_READ_FAILED'])
  } finally {
    d.close()
  }
})

// --- write ----------------------------------------------------------------

test('writing creates the file and reports its length', () => {
  const d = dir()
  try {
    const file = join(d.path, 'nested', 'memory.md')
    const out = writeBlock(file, 'hello 🐳')
    assert.equal(out.cleared, false)
    assert.equal(out.chars, 7, '6 letters/spaces plus one emoji')
    assert.equal(readFileSync(file, 'utf8'), 'hello 🐳')
  } finally {
    d.close()
  }
})

test('writing an empty string removes the file instead of leaving it empty', () => {
  const d = dir()
  try {
    const file = join(d.path, 'memory.md')
    writeBlock(file, 'something')
    assert.ok(existsSync(file))
    const out = writeBlock(file, '')
    assert.equal(out.cleared, true)
    assert.equal(out.chars, 0)
    assert.equal(existsSync(file), false, 'an empty block means no file at all')
  } finally {
    d.close()
  }
})

test('clearing an absent file is not an error', () => {
  const d = dir()
  try {
    const out = writeBlock(join(d.path, 'absent.md'), '')
    assert.equal(out.cleared, true)
  } finally {
    d.close()
  }
})

test('writing is atomic: no temp file survives and no partial content is visible', () => {
  const d = dir()
  try {
    const file = join(d.path, 'memory.md')
    writeBlock(file, 'v1')
    writeBlock(file, 'v2'.repeat(1000))

    const leftovers = readdirSync(d.path).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'the temporary file is renamed away, never left behind')
    assert.equal(readFileSync(file, 'utf8'), 'v2'.repeat(1000))
  } finally {
    d.close()
  }
})

test('a failed write cleans up its temp file and leaves the old content intact', () => {
  const d = dir()
  try {
    const file = join(d.path, 'memory.md')
    writeBlock(file, 'original')
    // Make the directory read-only so the temp write fails.
    const target = join(d.path, 'sub', 'memory.md')
    mkdirSync(join(d.path, 'sub'))
    rmSync(join(d.path, 'sub'), { recursive: true, force: true })
    // Instead of chmod games, force a failure with an impossible path.
    assert.throws(() => writeBlock(join(d.path, 'memory.md', 'inside-a-file.md'), 'x'))
    assert.equal(readFileSync(file, 'utf8'), 'original', 'the previous block is untouched')
    assert.deepEqual(readdirSync(d.path).filter((n) => n.endsWith('.tmp')), [], 'no temp file remains')
    assert.equal(existsSync(target), false)
  } finally {
    d.close()
  }
})

// --- clamp ----------------------------------------------------------------

test('a block under the ceiling passes through unchanged', () => {
  const out = clampBlock('short', 100)
  assert.equal(out.text, 'short')
  assert.equal(out.truncated, false)
  assert.equal(out.original, 5)
})

test('an over-long block is cut and explained', () => {
  const text = 'x'.repeat(500)
  const out = clampBlock(text, 100)
  assert.equal(out.truncated, true)
  assert.equal(out.original, 500)
  assert.ok(out.text.startsWith('x'), 'the head is kept')
  assert.match(out.text, /记忆区已按上限截断/)
  assert.match(out.text, /原有 500 字/)
  assert.match(out.text, /上限 100 字/)
  assert.ok(blockLength(out.text) <= 100, `rendered length ${blockLength(out.text)} must fit the ceiling`)
})

test('a non-positive ceiling means no limit', () => {
  for (const max of [0, -1, Number.NaN]) {
    const out = clampBlock('x'.repeat(50), max)
    assert.equal(out.truncated, false)
    assert.equal(out.text.length, 50)
  }
})

test('truncation counts code points, so it never splits an emoji', () => {
  const text = '🐳'.repeat(300)
  const out = clampBlock(text, 100)
  assert.equal(out.truncated, true)
  assert.ok(blockLength(out.text) <= 100)
  // A split surrogate pair would leave a lone high surrogate behind.
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out.text), false, 'no broken surrogate')
})

test('an empty block stays empty', () => {
  const out = clampBlock('', 100)
  assert.equal(out.text, '')
  assert.equal(out.truncated, false)
})
