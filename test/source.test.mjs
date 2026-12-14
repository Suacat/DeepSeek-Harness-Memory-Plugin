import test from 'node:test'
import assert from 'node:assert/strict'
import { isSubagentSource, subagentLabel } from '../src/source.js'

// --- the only judgement the plugin makes about a message -------------------

test('relay form is a message from another agent', () => {
  assert.equal(isSubagentSource({ form: 'relay', kind: 'anything' }), true)
  assert.equal(isSubagentSource({ form: 'relay' }), true, 'form alone is enough')
})

test('a kind carrying subagent is a message from another agent', () => {
  for (const kind of ['subagent', 'subagent-settled', 'my-subagent-kind']) {
    assert.equal(isSubagentSource({ kind }), true, kind)
  }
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
    { kind: 'agent-message' },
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
  assert.equal(subagentLabel({ form: 'relay', agent: 'checker-1', kind: 'subagent' }), 'checker-1')
  assert.equal(subagentLabel({ form: 'relay', agentName: 'reviewer', kind: 'subagent' }), 'reviewer')
  assert.equal(subagentLabel({ form: 'relay', kind: 'subagent-settled' }), 'subagent-settled')
  assert.equal(subagentLabel({ form: 'relay' }), '未知来源')
  assert.equal(subagentLabel({ agent: '  padded  ' }), 'padded')
})
