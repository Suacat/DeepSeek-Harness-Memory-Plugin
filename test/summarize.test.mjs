import test from 'node:test'
import assert from 'node:assert/strict'
import { capText, mergeEpisode, renderTranscript, summarizeTurn } from '../src/summarize.js'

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

test('summary opens with what the turn produced and still lists the operation flow', () => {
  const summary = summarizeTurn(turnEvents())
  assert.equal(summary.title, '修复 pwsh 沙箱写不了的报错')
  assert.ok(summary.flow[0].startsWith('运行 Get-ChildItem'))
  assert.equal(summary.outcome, 'partial', 'a completed turn whose tool failed is partial, not success')
  assert.ok(summary.outcomeNote.includes('工具失败'))
  // B2: the summary leads with what the turn produced, not the user's words.
  // H4: the full conclusion moved to its own column, so the summary carries a
  // short cue instead of the whole `结论：…` line.
  assert.ok(summary.summary.startsWith('本回合：'), `got: ${summary.summary}`)
  assert.equal(summary.summary.startsWith('结论：'), false, 'H4: no full conclusion in the summary')
  assert.equal(summary.summary.includes('修复 pwsh 沙箱写不了的报错'), false, 'the user phrase no longer leads')
  assert.ok(summary.summary.includes('流程：'))
  assert.ok(summary.conclusion, 'the extracted conclusion is kept separately too')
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

test('B3: a turn that commits carries the hash in its summary and its conclusion', () => {
  const summary = summarizeTurn(withResult('0\n[master abc1234] feat: 新增过滤器\n 2 files changed'))
  assert.match(summary.summary, /提交 abc1234/, 'the hash is still visible in the summary')
  assert.match(summary.summary, /feat: 新增过滤器/)
  assert.equal(summary.conclusion, '提交 abc1234（master）：feat: 新增过滤器')
})

test('B4: a failed command shows the marker and an error fragment', () => {
  const summary = summarizeTurn(withResult('TypeError: cannot read x\n[exit code: 1]', { isError: true }))
  assert.match(summary.summary, /失败：\[exit code: 1\]/)
  assert.match(summary.summary, /TypeError/)
  assert.equal(summary.outcome, 'partial', 'a recovered failure is still partial per the existing rule')
})

test('B5: the summary never exceeds the existing 300-char budget', () => {
  const noisy = Array.from({ length: 40 }, (_, i) => `step-${i}-${'x'.repeat(20)}`).join(' → ')
  const summary = summarizeTurn(withResult(noisy))
  assert.ok(summary.summary.length <= 300, `got ${summary.summary.length}`)
})

test('B6: a turn with no tools keeps the old user-text summary', () => {
  const events = turnEvents()
  events.splice(2, 2) // drop the tool call and its result
  const summary = summarizeTurn(events)
  assert.equal(summary.conclusion, null, 'nothing to conclude')
  assert.ok(summary.summary.startsWith('修复 pwsh 沙箱写不了的报错'), 'the old form is preserved')
  assert.equal(summary.summary.startsWith('结论：'), false, 'B6 must not invent an empty conclusion')
})
