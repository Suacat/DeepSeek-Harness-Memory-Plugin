import test from 'node:test'
import assert from 'node:assert/strict'
import { classifySource, isSubagentSource, settledLabel, subagentLabel } from '../src/source.js'

// --- the only judgement the plugin makes about a message -------------------

test('agent-message is a message another agent addressed to this one', () => {
  // AgentMessageSource: kind 'agent-message' + form 'relay' (DSH subagent reference).
  assert.equal(isSubagentSource({ kind: 'agent-message', form: 'relay' }), true)
  assert.equal(isSubagentSource({ kind: 'agent-message' }), true, 'kind alone is enough')
})

test('relay form alone is a message from another agent', () => {
  assert.equal(isSubagentSource({ form: 'relay' }), true)
})

test('a subagent-settled notice is NOT a relay', () => {
  // SubagentSettledMessageSource: kind 'subagent-settled', form 'notice'. The
  // reference keeps it a different kind on purpose: it is the manager stating
  // what became of the child, not content the child chose to send.
  assert.equal(isSubagentSource({ kind: 'subagent-settled', form: 'notice' }), false)
  assert.equal(isSubagentSource({ kind: 'subagent-settled' }), false)
})

test('everything else is an ordinary message, including no source at all', () => {
  for (const source of [
    undefined,
    null,
    {},
    { kind: 'user' },
    { kind: 'retry' },
    { kind: 'time-context' },
    { kind: 'runtime-context' },
    { kind: 'plan-mode' },
    { kind: 'schedule' },
    { kind: 'subagent' },
    { kind: 'subagent-ish' },
    { kind: 'my-subagent-kind' },
    { kind: 'some-kind-nobody-has-seen' },
    { kind: 42 },
    { form: 'something-else', kind: 'user' },
  ]) {
    assert.equal(isSubagentSource(source), false, JSON.stringify(source))
  }
})

test('the text plays no part: the decision reads source only', () => {
  // A person can paste anything; it is still not a relay unless source says so.
  assert.equal(isSubagentSource({ kind: 'user' }), false)
  assert.equal(isSubagentSource({ form: 'relay' }), true)
})

// --- the label used in the uniform title ----------------------------------

test('the label prefers an agent name and falls back to the kind', () => {
  assert.equal(subagentLabel({ form: 'relay', kind: 'agent-message', agent: 'checker-1' }), 'checker-1')
  assert.equal(subagentLabel({ form: 'relay', kind: 'agent-message', agentName: 'reviewer' }), 'reviewer')
  assert.equal(subagentLabel({ form: 'relay', kind: 'agent-message' }), 'agent-message')
  assert.equal(subagentLabel({ form: 'relay' }), '未知来源')
  assert.equal(subagentLabel({ agent: '  padded  ' }), 'padded')
})
// --- classifying a source into the two titled kinds -----------------------

test('classifySource separates relay, settle notice and everything else', () => {
  assert.equal(classifySource({ kind: 'agent-message', form: 'relay' }), 'relay')
  assert.equal(classifySource({ kind: 'agent-message' }), 'relay')
  assert.equal(classifySource({ form: 'relay' }), 'relay')
  assert.equal(classifySource({ kind: 'subagent-settled', form: 'notice' }), 'settled')
  assert.equal(classifySource({ kind: 'subagent-settled' }), 'settled')
  for (const source of [undefined, null, {}, { kind: 'user' }, { kind: 'time-context' }, { kind: 'subagent' }]) {
    assert.equal(classifySource(source), 'ordinary', JSON.stringify(source))
  }
})

test('settledLabel reads source.summary, then the first line, then 未知', () => {
  assert.equal(settledLabel({ summary: '  stopped by user  ' }, '正文'), 'stopped by user')
  assert.equal(settledLabel({}, '第一行\n第二行'), '第一行')
  assert.equal(settledLabel({}, ''), '未知')
  assert.equal(settledLabel(undefined, undefined), '未知')
  const long = 'x'.repeat(80)
  assert.equal(settledLabel({}, long).length, 40, 'fallback is clipped to 40 chars')
})
