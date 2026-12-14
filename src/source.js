/**
 * Where a `user/message` came from.
 *
 * A memory stores **everything** a session received: there is no list of kinds to
 * drop. Two producers get a uniform title instead of the first line of their
 * text, and they are deliberately kept apart (see the DSH subagent reference):
 *
 *   - a **relay** — content another agent chose to send this one;
 *   - a **settle notice** — the runtime stating what became of a child.
 *
 * Merging them would credit the child with words it never wrote, so the titles
 * differ too: `子代理：…` for a relay, `子代理通知：…` for a notice.
 *
 * Judging by `source` — a structured field — and never by the message body: the
 * text is model-authored and not fixed, so a text rule both misses rewrites and
 * drops a person who pastes something that looks machine-made.
 */

/** Kind of the producer for agent-to-agent messages (`AgentMessageSource`). */
export const RELAY_KIND = 'agent-message'

/** Kind of the producer for the runtime's account of a child settling. */
export const SETTLED_KIND = 'subagent-settled'

/**
 * Classify one `user/message` source.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @returns {'relay'|'settled'|'ordinary'} `relay` for a message another agent
 *   addressed to this one, `settled` for a runtime notice, `ordinary` for
 *   anything else (including a missing source).
 */
export function classifySource(source) {
  if (source?.kind === SETTLED_KIND) return 'settled'
  if (source?.kind === RELAY_KIND) return 'relay'
  if (source?.form === 'relay') return 'relay'
  if (source?.form === 'notice' && source?.kind === SETTLED_KIND) return 'settled'
  return 'ordinary'
}

/**
 * Is this message one another agent addressed to this one?
 *
 * Either documented field of `AgentMessageSource` is enough: its `kind`
 * (`agent-message`) or the `form` it fixes (`relay`).
 *
 * `subagent-settled` does **not** answer true: it is the manager's account of
 * what became of the child (`form: 'notice'`), not content the child chose.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @returns {boolean} true when the message came from another agent.
 */
export function isSubagentSource(source) {
  return classifySource(source) === 'relay'
}

/**
 * A short label for the sending agent, used in the relay title.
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

/**
 * The one-line account a settle notice carries, used in its title.
 *
 * `SubagentSettledMessageSource.summary` is the documented field ("One-line
 * account of how the child ended"). Only when it is absent does this fall back
 * to the first line of the message body — a last resort, not the criterion.
 *
 * @param {object|undefined|null} source - `event.data.source`.
 * @param {string} [text] - the message body, used only as a fallback.
 * @returns {string} the summary, a short first line, or `'未知'`.
 */
export function settledLabel(source, text) {
  if (typeof source?.summary === 'string' && source.summary.trim()) return source.summary.trim()
  const first = String(text ?? '').split('\n').map((line) => line.trim()).find(Boolean)
  return first ? first.slice(0, 40) : '未知'
}
