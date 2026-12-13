import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSISTANT_FALLBACK_CHARS,
  CONCLUSION_MAX_CHARS,
  argsOf,
  concludeTurn,
  conclusionLine,
  failureReason,
  findCommit,
  findExitCode,
  firstSentence,
  pathFromArgs,
  shortPath,
} from '../src/conclude.js'

/** A tool call event as DSH emits it. */
const call = (name, args, { id = 'c1', seq = 2 } = {}) => ({
  type: 'tool/call',
  seq,
  time: 0,
  data: { name, callId: id, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
})

/** A tool result event, successful unless `error` is set. */
const result = (text, { id = 'c1', seq = 3, error = false } = {}) => ({
  type: 'tool/result',
  seq,
  time: 0,
  data: {
    message: {
      role: 'tool',
      toolCallId: id,
      isError: error,
      content: [{ type: 'text', text }],
    },
  },
})

const assistant = (text, seq = 4) => ({
  type: 'assistant/message',
  seq,
  time: 0,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})

// --- level 1: commit hash ---------------------------------------------------

test('a git commit bracket yields the short hash and subject', () => {
  const events = [
    call('pwsh', { command: 'git commit -m "x"' }),
    result('0\n[master 1b7aab3] docs: 参考文献按 GB/T 7714 更新\n 1 file changed, 2 insertions(+)'),
  ]
  const out = concludeTurn(events)
  assert.equal(out.commit.hash, '1b7aab3')
  assert.equal(out.commit.branch, 'master')
  assert.equal(out.commit.subject, 'docs: 参考文献按 GB/T 7714 更新')
  assert.equal(out.source, 'commit')
  assert.match(out.summary, /提交 1b7aab3/)
})

test('the real bracket format seen in the store is matched exactly', () => {
  // Verbatim shape from the store: a bare line like this after the exit code.
  const found = findCommit('128\r\n0\r\n[master 4f6312b] 文档先行：第3轮需求变更\n 3 files changed')
  assert.deepEqual({ hash: found.hash, branch: found.branch }, { hash: '4f6312b', branch: 'master' })
})

test('a bare `commit <hash>` is accepted as a fallback form', () => {
  assert.equal(findCommit('commit 0e562cc done').hash, '0e562cc')
})

test('bracket noise that is not a commit is ignored', () => {
  assert.equal(findCommit('[Asia/Shanghai] [max(0,h-300):h+300] [STATUS.md]'), null)
  assert.equal(findCommit(''), null)
  assert.equal(findCommit(undefined), null)
})

// --- level 2: paths ---------------------------------------------------------

test('a write tool contributes its path', () => {
  const events = [call('write', { path: 'projects/a/src/b.ts', content: 'x' }), result('ok')]
  const out = concludeTurn(events)
  assert.deepEqual(out.paths, ['projects/a/src/b.ts'])
  assert.equal(out.source, 'path')
  assert.match(out.summary, /改 …\/src\/b\.ts/)
})

test('apply_patch contributes the path from its patch header', () => {
  const events = [
    call('apply_patch', { patch: '*** Begin Patch\n*** Update File: projects/dsh-memory/src/a.js\n@@\n-x\n+y\n*** End Patch' }),
    result('ok'),
  ]
  assert.deepEqual(concludeTurn(events).paths, ['projects/dsh-memory/src/a.js'])
})

test('file_path is accepted when path is absent', () => {
  assert.equal(pathFromArgs({ file_path: 'x/y.md' }, 'write'), 'x/y.md')
  assert.equal(pathFromArgs({}, 'write'), null)
  assert.equal(pathFromArgs(null, 'write'), null)
})

test('several write tools list their paths and a count', () => {
  const events = [
    call('write', { path: 'a/one.ts' }, { id: 'c1', seq: 2 }),
    call('edit', { path: 'a/two.ts' }, { id: 'c2', seq: 4 }),
    call('read', { path: 'a/three.ts' }, { id: 'c3', seq: 6 }),
    result('ok', { id: 'c1', seq: 3 }),
    result('ok', { id: 'c2', seq: 5 }),
    result('ok', { id: 'c3', seq: 7 }),
  ]
  const out = concludeTurn(events)
  assert.deepEqual(out.paths, ['a/one.ts', 'a/two.ts'], 'read is not a write')
  assert.match(out.summary, /等 2 个文件/)
})

// --- level 3: failure -------------------------------------------------------

test('a failing command yields the exit code and its reason', () => {
  const events = [
    call('pwsh', { command: 'node --test' }),
    result('TAP version 13\nnot ok 1 - boom\n[exit code: 1]', { error: true }),
  ]
  const out = concludeTurn(events)
  assert.equal(out.failed.code, 1)
  assert.equal(out.failed.tool, 'pwsh')
  assert.match(out.failed.reason, /TAP version 13/)
  assert.equal(out.source, 'failure')
  assert.match(out.summary, /失败：\[exit code: 1\]/)
})

test('a non-zero exit code counts even without isError', () => {
  const events = [call('pwsh', { command: 'x' }), result('[exit code: 2] something wrong')]
  assert.equal(concludeTurn(events).failed.code, 2)
})

test('exit code formats seen in the store are all recognised', () => {
  for (const text of ['[exit code: 1]', 'exit code: 1', 'exitCode: 1', 'exit code 1', 'exitCode 1']) {
    assert.equal(findExitCode(text), 1, text)
  }
  assert.equal(findExitCode('no code here'), null)
})

test('exit code 0 alone is not a failure', () => {
  const events = [call('pwsh', { command: 'ls' }), result('0\n[master abc1234] done')]
  const out = concludeTurn(events)
  assert.equal(out.failed, null)
  assert.equal(out.source, 'commit')
})

test('failureReason skips blank lines and exit-code lines', () => {
  assert.equal(failureReason('\n\n[exit code: 1]\nreal error\n'), 'real error')
  assert.equal(failureReason(''), '')
})

test('a commit outranks a failure for the conclusion line', () => {
  const events = [
    call('pwsh', { command: 'git commit' }),
    result('[master deadbee] feat: x\n[exit code: 1] warning', { error: true }),
  ]
  const out = concludeTurn(events)
  assert.equal(out.source, 'commit', 'commit is the strongest evidence')
  assert.equal(out.failed.code, 1, 'the failure is still recorded')
})

// --- level 4: assistant fallback -------------------------------------------

test('with no tools the last assistant sentence is used', () => {
  const events = [assistant('第一句不应被选中。'), assistant('这是最终回答。后面还有内容。')]
  const out = concludeTurn(events)
  assert.equal(out.source, 'assistant')
  assert.equal(out.summary, '这是最终回答。')
})

test('with nothing at all the conclusion is empty (B6 relies on this)', () => {
  const out = concludeTurn([])
  assert.equal(out.summary, '')
  assert.equal(out.source, 'none')
  assert.equal(conclusionLine(out), '', 'an empty conclusion renders no prefix')
})

test('firstSentence clips long text and stops at a sentence end', () => {
  assert.equal(firstSentence('短句。后面'), '短句。')
  const long = '很'.repeat(200)
  assert.ok(firstSentence(long).length <= ASSISTANT_FALLBACK_CHARS + 1)
})

// --- H1 / H3: prefix and cap ------------------------------------------------

test('the conclusion line always starts with 结论：', () => {
  const line = conclusionLine({ summary: '提交 abc1234：feat: x' })
  assert.equal(line, '结论：提交 abc1234：feat: x')
  assert.ok(line.startsWith('结论：'))
})

test('an over-long conclusion is cut to 200 chars with an ellipsis', () => {
  const line = conclusionLine({ summary: '很'.repeat(400) })
  assert.equal(line.length, CONCLUSION_MAX_CHARS)
  assert.ok(line.startsWith('结论：'), 'the prefix must survive clipping')
  assert.ok(line.endsWith('…'))
})

test('a conclusion at exactly the cap is left alone', () => {
  const body = 'a'.repeat(CONCLUSION_MAX_CHARS - '结论：'.length)
  const line = conclusionLine({ summary: body })
  assert.equal(line, `结论：${body}`)
  assert.equal(line.endsWith('…'), false)
})

// --- helpers ---------------------------------------------------------------

test('argsOf tolerates objects, JSON strings and garbage', () => {
  assert.deepEqual(argsOf('{"a":1}'), { a: 1 })
  assert.deepEqual(argsOf({ a: 1 }), { a: 1 })
  assert.deepEqual(argsOf('not json'), {})
  assert.deepEqual(argsOf(undefined), {})
})

test('shortPath keeps the last two segments', () => {
  assert.equal(shortPath('C:\\a\\b\\c\\d.ts'), '…/c/d.ts')
  assert.equal(shortPath('b.ts'), 'b.ts')
  assert.equal(shortPath(''), '')
})

// --- assistant prose as evidence -------------------------------------------

test('a commit the assistant reports in prose is picked up', () => {
  // 121 of these in the store use backticks, 77 use a bare hash.
  for (const text of ['提交 `5f48a15`），包含 12 步流程。', '改好了（提交 2146bb1）。迁移不再提前做']) {
    const out = concludeTurn([call('run_code', { code: 'x' }), result('ok'), assistant(text)])
    assert.ok(out.commit, `no commit in: ${text}`)
    assert.equal(out.source, 'commit')
    assert.match(out.summary, /^提交 [0-9a-f]{7}/)
  }
})

test('a hash-looking token that is not a commit is not mistaken for one', () => {
  const out = concludeTurn([assistant('session_id="session-0f1e2d3c4b5a"')])
  assert.equal(out.commit, null)
})

test('a path the assistant mentions in prose becomes the conclusion', () => {
  const out = concludeTurn([call('run_code', { code: 'x' }), result('ok'), assistant('已改 projects/dsh-memory/src/a.js 与 b.ts。')])
  assert.equal(out.source, 'path')
  assert.ok(out.paths.length > 0)
  assert.match(out.summary, /^改 /)
})
