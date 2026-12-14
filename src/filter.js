/**
 * System-injection filter for captured turns.
 *
 * DSH feeds machine-generated text into the conversation as ordinary
 * `user/message` events: subagent notices, per-step time sampling, checkpoints,
 * plan-mode switches, goal-round nudges, scheduled reminders and more. Recorded
 * as memories, they bury the real work.
 *
 * **The decision is made on `message.source.kind`, never on the message text.**
 * The session subsystem documents that `user/message` content is projected
 * verbatim and that `source` is what separates the three producers (a person's
 * prompt, context synthesised through `agent.inject()`, goal continuation). The
 * text itself is model-authored in places and never fixed, so matching a prefix
 * both misses rewrites and swallows a person who pastes something that merely
 * looks like a notice.
 *
 * `MessageSource` is a merge-extensible sum type (`MessageSourceMap` in
 * `@deepseek-ai/dsh-llm`): it has no closed set of kinds, and every producer
 * declares its own. That is why the test below is a **whitelist of human kinds**
 * rather than a blacklist of injection kinds — a kind this build has never seen
 * is not a person typing, and must not be stored as one.
 *
 * This module is pure: no `ctx`, no filesystem, no clock. `capture.js` feeds it
 * messages and decides what to do.
 */

/**
 * `source.kind` values that mean "a person sent this".
 *
 * `user` is the normal prompt; `retry` is the same prompt re-sent. Nothing else
 * belongs here: `subagent`, `agent-message`, `time-context`, `runtime-context`,
 * `plan-mode`, `schedule`, `tool-goal`, `latest-reminder`,
 * `repeat-tool-reminder`, `todo-reminder`, `timeline-priority`, `action-cards`,
 * `user-question-reply`, `user-approval`, `tool-registry` and `ptc-mode` are all
 * produced by the harness rather than typed.
 *
 * `subagent` is deliberately absent with no special case around it: a subagent's
 * completion notice is another process talking to this one, so it is harness
 * text by this rule and is filtered with the rest.
 */
export const HUMAN_SOURCE_KINDS = ['user', 'retry']

/**
 * Text of one `user/message`'s content, mirroring `summarize.js`'s `textOf`:
 * join the `text` blocks. Non-text blocks (images, files) are reported
 * separately so the caller can treat them as real input.
 *
 * The text is never inspected for meaning — only "is there any text at all".
 *
 * @param {unknown} content - `event.data.content`
 * @returns {{ text: string, hasNonText: boolean }}
 */
export function messageText(content) {
  if (typeof content === 'string') return { text: content, hasNonText: false }
  if (!Array.isArray(content)) return { text: '', hasNonText: false }
  const parts = []
  let hasNonText = false
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block) hasNonText = true
  }
  return { text: parts.join('\n').trim(), hasNonText }
}

/**
 * Is one `user/message` event a harness injection?
 *
 * Rules, in order:
 *   1. a message carrying a non-text block (image, file) is real input;
 *   2. a message with no text at all is not an injection (nothing to store either);
 *   3. otherwise the verdict comes from `source.kind` alone: a kind in
 *      `HUMAN_SOURCE_KINDS` is a person, **every other kind — including a missing
 *      `source` or a missing `kind` — is an injection** (default deny).
 *
 * The message body is not consulted at this point and never decides anything.
 *
 * @param {object} message - the `user/message` event's `data`
 * @returns {{ injected: boolean, rule: string|null, label: string|null, reason: string }}
 */
export function classifyMessage(message) {
  const { text, hasNonText } = messageText(message?.content)
  if (hasNonText) return { injected: false, rule: null, label: null, reason: 'has-non-text' }
  if (!text) return { injected: false, rule: null, label: null, reason: 'empty' }

  const kind = message?.source?.kind
  if (typeof kind === 'string' && HUMAN_SOURCE_KINDS.includes(kind)) {
    return { injected: false, rule: null, label: null, reason: `human:${kind}` }
  }

  // Default deny: an unknown producer is harness output until it says otherwise.
  const label = typeof kind === 'string' ? kind : 'no-source'
  return { injected: true, rule: `source:${label}`, label, reason: 'source-kind' }
}

/**
 * Decide whether one captured turn should be skipped.
 *
 * A turn is filtered only when **every** user message in it is an injection: one
 * real message anywhere keeps the whole turn. A turn with no user message at all
 * is never filtered (it is not an injection, just an incomplete turn).
 *
 * @param {object[]} events - the turn's buffered events
 * @returns {{ filtered: boolean, rule: string|null, label: string|null, userMessages: number, injectedMessages: number }}
 *   `rule` is the last injection's `source:<kind>`; `label` is that kind.
 */
export function classifyTurn(events = []) {
  const users = events.filter((event) => event?.type === 'user/message')
  if (users.length === 0) {
    return { filtered: false, rule: null, label: null, userMessages: 0, injectedMessages: 0 }
  }
  let injected = 0
  let lastRule = null
  let lastLabel = null
  for (const event of users) {
    const verdict = classifyMessage(event.data)
    if (!verdict.injected) {
      return { filtered: false, rule: null, label: null, userMessages: users.length, injectedMessages: injected }
    }
    injected += 1
    lastRule = verdict.rule
    lastLabel = verdict.label
  }
  return {
    filtered: injected === users.length,
    rule: lastRule,
    label: lastLabel,
    userMessages: users.length,
    injectedMessages: injected,
  }
}
