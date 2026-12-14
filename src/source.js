/**
 * Where a `user/message` came from.
 *
 * A memory stores **everything** a session received: there is no list of kinds to
 * drop. The one thing worth recognising is a message another agent relayed to
 * this one, because those get a uniform title instead of the first line of their
 * text.
 *
 * Judging by `source` — a structured field — and never by the message body: the
 * text is model-authored and not fixed, so a text rule both misses rewrites and
 * drops a person who pastes something that looks machine-made.
 */

/**
 * Is this message one another agent addressed to this one?
 *
 * Criteria, either one is enough:
 *
 *   1. `source.kind === 'agent-message'` — the producer DSH documents for
 *      agent-to-agent messages (`AgentMessageSource`).
 *   2. `source.form === 'relay'` — the context form that same source fixes.
 *
 * Why not "anything whose kind mentions subagent": `subagent-settled` is the
 * runtime's own account of a child settling (`form: 'notice'`). The reference
 * keeps it a different kind on purpose — an agent message is content the sender
 * chose, while that one is the manager stating what became of the child — and a
 * transcript that merged them would credit the child with words it never wrote.
 * It is therefore **not** a relay and must not borrow the relay title.
 *
 * No list of every possible relay kind is written down here: `MessageSource` is
 * merge-extensible, so such a list would rot the moment a producer adds one. The
 * two criteria above are the documented shape of the one relay producer there is.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @returns {boolean} true when the message came from another agent.
 */
export function isSubagentSource(source) {
  if (source?.kind === 'agent-message') return true
  if (source?.form === 'relay') return true
  return false
}

/**
 * A short label for the sending agent, used in the uniform title.
 *
 * Prefers an explicit agent name carried by the relay; falls back to the
 * producer's `kind` so the title is never empty.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @returns {string} the agent name, the kind, or `'未知来源'`.
 */
export function subagentLabel(source) {
  const candidates = [source?.agent, source?.agentName, source?.name, source?.from]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  if (typeof source?.kind === 'string' && source.kind.trim()) return source.kind.trim()
  return '未知来源'
}
