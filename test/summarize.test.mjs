import test from 'node:test'
import assert from 'node:assert/strict'
import { capText, extractUserText, mergeEpisode, renderTranscript, summarizeTurn, TITLE_MAX_CHARS } from '../src/summarize.js'

const T0 = 1761690123456

function turnEvents({ user = '修复 pwsh 沙箱写不了的报错', command = 'Get-ChildItem $env:TEMP', reason = { kind: 'completed' } } = {}) {
  return [
    { type: 'turn/start', seq: 1, time: T0, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: T0 + 1000,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: user }] },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: T0 + 2000,
      data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command }) },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: T0 + 3000,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'c1',
          isError: true,
          source: { kind: 'tool', callId: 'c1' },
          content: [{ type: 'text', text: 'Access is denied.' }],
        },
      },
    },
    { type: 'turn/end', seq: 5, time: T0 + 4000, data: { turn: 1, reason } },
  ]
}

test('summarizeTurn produces the per-turn fields and no user-text field', () => {
  const summary = summarizeTurn(turnEvents())
  assert.equal(summary.title, '修复 pwsh 沙箱写不了的报错')
  assert.ok(summary.flow[0].startsWith('运行 Get-ChildItem'))
  assert.equal(summary.outcome, 'partial', 'a completed turn whose tool failed is partial, not success')
  assert.ok(summary.outcomeNote.includes('工具失败'))
  // The user's words live in `memories.user_text` (extractUserText); the turn
  // record must not carry a process-description field of its own any more.
  assert.equal('summary' in summary, false, 'summarizeTurn no longer returns a summary')
  assert.equal('conclusion' in summary, false, 'summarizeTurn never returns a conclusion')
  assert.ok(summary.action.startsWith('修复 pwsh 沙箱写不了的报错'), `got: ${summary.action}`)
})

test('extractUserText returns the complete user text, unclipped', () => {
  const long = '长'.repeat(800)
  const text = extractUserText(turnEvents({ user: long }))
  assert.equal(text.length, 800, 'the full wording is kept')
  assert.equal(text, long, 'byte for byte, no ellipsis appended')
  assert.equal(text.includes('…'), false)
})

test('extractUserText returns an empty string when the turn has no user message', () => {
  const events = turnEvents()
  events.splice(1, 1)
  assert.equal(extractUserText(events), '')
})

test('failed turn maps turn/end error into a note', () => {
  const summary = summarizeTurn(turnEvents({ reason: { kind: 'error', error: { message: 'boom' } } }))
  assert.equal(summary.outcome, 'failure')
  assert.equal(summary.outcomeNote, 'boom')
})

test('max-tokens and aborted map to failure and partial', () => {
  assert.equal(summarizeTurn(turnEvents({ reason: { kind: 'max-tokens' } })).outcome, 'failure')
  assert.equal(summarizeTurn(turnEvents({ reason: { kind: 'aborted' } })).outcome, 'partial')
})

test('transcript carries a timestamp on every section', () => {
  const text = renderTranscript(turnEvents())
  assert.match(text, /## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 用户/)
  assert.match(text, /## \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 工具 pwsh/)
  assert.ok(text.includes('Access is denied.'))
})

test('capText keeps head and tail and marks the omission', () => {
  const long = 'x'.repeat(5000)
  const capped = capText(long, 1000)
  assert.equal(capped.truncated, true)
  assert.ok(capped.text.length < 1200)
  assert.ok(capped.text.includes('省略'))
})

test('mergeEpisode unions flow, keeps the worst outcome, keeps the last failure note', () => {
  const merged = mergeEpisode([
    { title: 'A', action: '做 A', flow: ['步1'], outcome: 'success', outcomeNote: '' },
    { title: 'B', action: '做 B', flow: ['步2', '步1'], outcome: 'failure', outcomeNote: '权限不足' },
  ])
  assert.equal(merged.title, 'A')
  assert.equal(merged.outcome, 'failure')
  assert.equal(merged.outcomeNote, '权限不足')
  assert.deepEqual(merged.flow, ['步1', '步2'])
  assert.ok(merged.action.includes('共 2 个回合'))
})

// --- B1~B6 -----------------------------------------------------------------

/** Events for one tool call carrying `resultText`. */
function withResult(resultText, { name = 'pwsh', args = { command: 'x' }, isError = false } = {}) {
  const events = turnEvents()
  events[2] = { type: 'tool/call', seq: 3, time: T0 + 2000, data: { turn: 1, step: 1, callId: 'c1', name, arguments: JSON.stringify(args) } }
  events[3].data.message.content = [{ type: 'text', text: resultText }]
  events[3].data.message.isError = isError
  return events
}

test('B1: the title stays the first line of the user text, 40 chars', () => {
  const long = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十超出部分'
  assert.equal(summarizeTurn(turnEvents({ user: long })).title.length, 40)
})

test('a turn that commits does not have the hash mined into any field', () => {
  // The extractor is gone, so a commit hash reaches a memory row only if the
  // model wrote it into `conclusion` for the episode.
  const events = withResult('0\n[master abc1234] feat: 新增过滤器\n 2 files changed')
  const summary = summarizeTurn(events)
  assert.equal('summary' in summary, false)
  assert.equal(extractUserText(events).includes('abc1234'), false, 'no hash is mined into the user text')
  assert.equal('conclusion' in summary, false)
})

test('a failed command still records the failure through the outcome', () => {
  const summary = summarizeTurn(withResult('TypeError: cannot read x\n[exit code: 1]', { isError: true }))
  assert.equal(summary.outcome, 'partial', 'a recovered failure is still partial per the existing rule')
  assert.ok(summary.outcomeNote.includes('工具失败'))
  // The error text is not mined into a conclusion; it surfaces through the
  // outcome note instead.
  assert.equal('conclusion' in summary, false)
})

test('the action line stays within its own 200-char budget', () => {
  const noisy = Array.from({ length: 40 }, (_, i) => `step-${i}-${'x'.repeat(20)}`).join(' → ')
  const summary = summarizeTurn(withResult(noisy))
  assert.ok(summary.action.length <= 200, `got ${summary.action.length}`)
})

test('a turn with no tools still yields the user text verbatim', () => {
  const events = turnEvents()
  events.splice(2, 2) // drop the tool call and its result
  assert.equal(extractUserText(events), '修复 pwsh 沙箱写不了的报错')
  assert.equal(summarizeTurn(events).outcome, 'success')
})
// --- one hard cap on every title ------------------------------------------

test('every title is capped at 40 characters, prefix included', () => {
  assert.equal(TITLE_MAX_CHARS, 40)
  const events = (source, text) => [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text }], source } },
    { type: 'turn/end', data: { turn: 1, reason: 'completed' } },
  ]
  const longAgent = summarizeTurn(events({ kind: 'agent-message', form: 'relay', agent: 'a'.repeat(80) }, '报告'), { round: 1 })
  assert.equal(longAgent.title.length, TITLE_MAX_CHARS)
  assert.match(longAgent.title, /…$/,' ellipsized')
  const longNotice = summarizeTurn(events({ kind: 'subagent-settled', form: 'notice', summary: '很'.repeat(80) }, '结束了'), { round: 1 })
  assert.equal(longNotice.title.length, TITLE_MAX_CHARS)
  const longPlain = summarizeTurn(events({ kind: 'user' }, '用'.repeat(80)), { round: 1 })
  assert.ok(longPlain.title.length <= TITLE_MAX_CHARS)
})
