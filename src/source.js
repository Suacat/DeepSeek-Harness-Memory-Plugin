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
 * Two criteria, either one is enough:
 *
 *   1. `source.form === 'relay'` — the documented meaning of that form is
 *      "A message another agent addressed to this one." (the `ContextForm`
 *      definition in the DSH reference). This is the semantic field.
 *   2. `source.kind` contains `subagent` — producers name their own `kind`, and
 *      the naming convention puts `subagent` in it. Weaker, but it still works
 *      where a producer leaves `form` unset.
 *
 * No concrete list of kinds is written down here: `MessageSource` is
 * merge-extensible, so any list would rot the moment a producer adds one.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @returns {boolean} true when the message came from another agent.
 */
export function isSubagentSource(source) {
  if (source?.form === 'relay') return true
  return typeof source?.kind === 'string' && source.kind.includes('subagent')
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
