/**
 * System-injection filter for captured turns (requirement A).
 *
 * DSH feeds several kinds of machine-generated text into the conversation as
 * ordinary `user/message` events: subagent completion notices, per-step time
 * sampling, checkpoint summaries, plan-mode switches, goal-round nudges, and
 * scheduled reminder batches. Recording them as memories buries the real work
 * (measured: 167 of 741 rows, 22.5%).
 *
 * The prefixes below were extracted from a real store snapshot
 * (`tmp\db\engram.db`, 769 memories, 2026-12-13), not written from memory:
 * each class was clustered by first line, then checked to be the true first
 * line of every member. See docs/IMPLEMENTATION.md §X for the counts.
 *
 * This module is pure: no `ctx`, no filesystem, no clock. `capture.js` feeds
 * it messages and decides what to do.
 */

/**
 * One class of machine-injected text.
 *
 * `prefix` matched against the **first line** of the message, case-sensitively.
 * `sourceKinds` lists the `message.source.kind` values that class is known to
 * arrive with — a message whose `source.kind` is not in the list is treated as
 * real user speech even if the text happens to start the same way.
 */
export const SYSTEM_INJECTION_PREFIXES = [
  {
    id: 'subagent_notice',
    prefix: 'Background subagent',
    label: '子代理完成/停摆通知',
    sourceKinds: ['user'],
  },
  {
    id: 'time_sample',
    prefix: 'Time sampled while preparing turn',
    label: '每步时间采样注入',
    sourceKinds: ['user'],
  },
  {
    id: 'checkpoint',
    prefix: 'This is an automatically generated checkpoint',
    label: 'checkpoint 摘要',
    sourceKinds: ['user'],
  },
  {
    id: 'plan_switch',
    // Covers both directions DSH emits: "…to plan mode." and "…back to the
    // default mode.". One stem is enough; nothing a person types starts so.
    prefix: 'The user switched this session',
    label: 'plan 模式切换提示（进入 / 退出）',
    sourceKinds: ['user'],
  },
  {
    id: 'goal_round',
    prefix: '<goal_round>',
    label: 'goal 轮次注入',
    sourceKinds: ['user'],
  },
  {
    id: 'schedule_reminder',
    prefix: '[SCHEDULE REMINDER BATCH]',
    label: '定时提醒批次',
    sourceKinds: ['user'],
  },
]

/** The six ids, for logging and tests. */
export const SYSTEM_INJECTION_IDS = SYSTEM_INJECTION_PREFIXES.map((entry) => entry.id)

/**
 * Text of one `user/message`'s content, mirroring `summarize.js`'s `textOf`:
 * join the `text` blocks. Non-text blocks (images, files) are reported
 * separately so the caller can treat them as real input.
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

/** The first non-empty line, trimmed. */
export function firstLine(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return ''
}

/**
 * Is one `user/message` event a system injection?
 *
 * Conditions (all must hold):
 *   1. the message carries text (a non-text-only message is treated as real);
 *   2. its first line starts with one of `SYSTEM_INJECTION_PREFIXES`;
 *   3. `source.kind` is `user` or absent (when present and different — e.g.
 *      `plugin`, `system-prompt`, `ptc-mode` — the text is not a user turn).
 *
 * @param {object} message - the `user/message` event's `data`
 * @returns {{ injected: boolean, rule: string|null, label: string|null }}
 */
export function classifyMessage(message) {
  const content = message?.content
  const { text, hasNonText } = messageText(content)
  if (hasNonText) return { injected: false, rule: null, label: null, reason: 'has-non-text' }
  if (!text) return { injected: false, rule: null, label: null, reason: 'empty' }

  const head = firstLine(text)
  const entry = SYSTEM_INJECTION_PREFIXES.find((candidate) => head.startsWith(candidate.prefix))
  if (!entry) return { injected: false, rule: null, label: null, reason: 'no-prefix' }

  const kind = message?.source?.kind
  if (kind !== undefined && kind !== null && !entry.sourceKinds.includes(kind)) {
    return { injected: false, rule: null, label: null, reason: `source:${kind}` }
  }
  return { injected: true, rule: entry.id, label: entry.label, reason: 'prefix+source' }
}

/**
 * Decide whether one captured turn should be skipped.
 *
 * A turn is filtered only when **every** user message in it is a system
 * injection: one real sentence anywhere keeps the whole turn. A turn with no
 * user message at all is never filtered (it is not an injection, just an
 * incomplete turn).
 *
 * @param {object[]} events - the turn's buffered events
 * @returns {{ filtered: boolean, rule: string|null, label: string|null, userMessages: number, injectedMessages: number }}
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
