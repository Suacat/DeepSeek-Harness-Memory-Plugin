/** Turns raw session events into timestamped memory rows and episodes. */

import { basename } from 'node:path'
import { classifyTurn } from './filter.js'
import { newEpisodeId, newMemoryId } from './ids.js'
import { capText, mergeConclusions, mergeEpisode, renderTranscript, summarizeTurn } from './summarize.js'

const MAX_BUFFER_EVENTS = 4000

function projectOf(cwd) {
  if (!cwd) return null
  return basename(cwd.replace(/[\\/]+$/, '')) || null
}

export class Capture {
  /**
   * @param {object} [options.logger] structured logger from `src/log.js`.
   *   Injected through the constructor instead of imported: `Capture` is a
   *   plain class with no `ctx`, and a module-level singleton would be shared
   *   state with no owner (see docs/IMPLEMENTATION.md §VIII).
   */
  constructor({ store, writer, search, journal, config, pressureOf, logger = null }) {
    this.store = store
    this.writer = writer
    this.search = search
    this.journal = journal
    this.config = config
    this.pressureOf = pressureOf
    this.logger = logger
    this.sessions = new Map()
  }

  state(session) {
    let state = this.sessions.get(session.id)
    if (state) return state
    state = {
      id: session.id,
      project: projectOf(session.header?.cwd),
      cwd: session.header?.cwd ?? null,
      events: [],
      episodes: [],
      pendingDetail: [],
      pending: [],
      written: new Set(),
    }
    this.sessions.set(session.id, state)
    return state
  }

  stateOf(sessionId) {
    return this.sessions.get(sessionId)
  }

  skipsSubagent(session) {
    return session?.header?.origin === 'subagent' && !this.config.includeSubagents
  }

  /**
   * Rebuild the in-flight turn of one live session after a plugin (re)load:
   * replay the committed events after the last `turn/end`, and re-attach the
   * explicit saves that turn already produced so they are not split in two.
   */
  resume(session) {
    this.resumeLog ??= []
    const tag = String(session.id ?? '').slice(-6)
    const note = (reason, extra = {}) => {
      this.resumeLog.push({ tag, reason, ...extra })
      if (this.resumeLog.length > 20) this.resumeLog.shift()
      return false
    }

    if (this.skipsSubagent(session)) return note('subagent')
    let events
    try {
      events = session.snapshotEvents?.() ?? []
    } catch (error) {
      return note('snapshot-threw', { error: String(error?.message ?? error).slice(0, 120) })
    }
    if (!Array.isArray(events)) return note('no-snapshot')
    if (events.length === 0) return note('empty-snapshot')

    let lastEnd = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'turn/end') {
        lastEnd = i
        break
      }
    }
    const tail = events.slice(lastEnd + 1)
    if (tail.length === 0) return note('no-open-turn', { total: events.length })
    const start = [...tail].reverse().find((event) => event.type === 'turn/start')
    if (!start) return note('no-turn-start', { tail: tail.length, types: tail.slice(0, 4).map((e) => e.type) })

    const state = this.state(session)
    if (state.events.length > 0) return note('buffer-not-empty', { buffered: state.events.length })

    state.events = tail.length > MAX_BUFFER_EVENTS ? tail.slice(-MAX_BUFFER_EVENTS) : tail

    let attached = 0
    try {
      for (const id of this.store.episodesSince(session.id, start.time ?? 0)) {
        this.queueEpisode(state, id)
        attached += 1
      }
    } catch (error) {
      this.logger?.error('EPISODE_REATTACH_FAILED', {
        step: 'resume.reattach',
        error,
        sessionId: session.id,
      })
    }
    this.resumeLog.push({ tag, reason: 'ok', events: state.events.length, attached })
    if (this.resumeLog.length > 20) this.resumeLog.shift()
    return true
  }

  /** Entry point for the `session/event` feed. */
  observe(session, event) {
    if (this.skipsSubagent(session)) return
    const state = this.state(session)
    this.flushPending(state)

    if (event.type === 'turn/start' && state.events.length > 0) this.finalize(session, state, true)

    state.events.push(event)
    if (state.events.length > MAX_BUFFER_EVENTS) {
      state.events.splice(0, state.events.length - MAX_BUFFER_EVENTS)
    }

    if (event.type !== 'turn/end') return

    this.finalize(session, state, false)
    const kind = event.data?.reason?.kind
    if (kind === 'max-tokens') {
      this.closeEpisode(session, state, 'max_tokens', '达到输出上限')
    } else {
      const pressure = this.pressureOf?.(session)
      if (pressure && pressure.ratio >= this.config.pressureRatio) {
        this.closeEpisode(session, state, 'context_pressure', `上下文占用 ${(pressure.ratio * 100).toFixed(0)}%`)
      }
    }
  }

  /**
   * Session removed: flush the last turn so a half-finished turn is not lost.
   * Only the per-turn `memories` row is written here — no episode is created,
   * because `idle_1h` / `session_end` auto-summaries are gone (requirement C1/C7).
   */
  dispose(session) {
    const state = this.sessions.get(session.id)
    if (!state) return
    if (this.skipsSubagent(session)) {
      this.sessions.delete(session.id)
      return
    }
    this.flushPending(state)
    this.finalize(session, state, true)
    this.sessions.delete(session.id)
  }

  disposeAll() {
    for (const state of this.sessions.values()) this.flushPending(state)
    this.sessions.clear()
  }

  // -------------------------------------------------------------- memory

  finalize(session, state, forced) {
    this.flushPending(state)
    if (state.events.length === 0) return
    const events = state.events
    const endedAt = events[events.length - 1]?.time ?? Date.now()
    const turnEnd = [...events].reverse().find((e) => e.type === 'turn/end')
    const turn = turnEnd?.data?.turn ?? this.turnOf(events)
    if (turn == null) return
    if (turnEnd == null && !forced) return

    const key = `${state.id}:${turn}`
    if (state.written.has(key)) {
      state.events = []
      state.episodes = []
      return
    }

    // A: drop turns whose every user message is a system injection. The buffer
    // advances either way, so the next turn still sees a clean slate.
    if (this.config.filterSystemInjection !== false) {
      const verdict = classifyTurn(events)
      if (verdict.filtered) {
        this.logger?.info('filtered_turn', {
          message: '跳过机器注入回合（整回合没有真实用户消息）',
          sessionId: state.id,
          turn,
          project: state.project,
          data: {
            rule: verdict.rule,
            label: verdict.label,
            user_messages: verdict.userMessages,
          },
        })
        state.events = []
        state.episodes = []
        state.pendingDetail = []
        return
      }
    }

    const summary = summarizeTurn(events)
    const raw = renderTranscript(events)
    const extra = state.pendingDetail.length > 0 ? `## 补充说明（memory_save）\n${state.pendingDetail.join('\n\n')}` : ''
    const capped = capText(extra ? `${raw}\n\n${extra}` : raw, this.config.detailMaxChars)
    const contentBytes = Buffer.byteLength(capped.text ?? '', 'utf8')
    const text = this.search.textOf({
      title: summary.title,
      summary: summary.summary,
      conclusion: summary.conclusion,
      flow: summary.flow,
      tags: summary.tags,
      project: state.project,
    })
    const { vec, vecScale } = this.search.encodeFor('memory', text)
    const bytes =
      Buffer.byteLength(summary.summary, 'utf8') +
      Buffer.byteLength(summary.title, 'utf8') +
      Buffer.byteLength(summary.conclusion ?? '', 'utf8') +
      this.config.embedDims +
      256

    const memory = {
      id: newMemoryId(endedAt),
      sessionId: state.id,
      turn,
      project: state.project,
      cwd: state.cwd,
      tsStart: events[0]?.time ?? endedAt,
      tsEnd: endedAt,
      title: capped.truncated ? `${summary.title}（已截断）` : summary.title,
      summary: summary.summary,
      conclusion: summary.conclusion ?? null,
      flow: summary.flow,
      outcome: summary.outcome,
      outcomeNote: summary.outcomeNote,
      tags: summary.tags,
      content: capped.text,
      contentState: 'full',
      bytes,
      contentBytes,
      addedBytes: bytes + contentBytes,
      vec,
      vecScale,
    }

    const pending = {
      key,
      memory,
      episodeIds: [...state.episodes],
      endedAt,
    }
    if (!this.persistMemory(state, pending)) {
      state.pending.push(pending)
      this.logger?.warn('MEMORY_PENDING', {
        step: 'finalize.queue',
        sessionId: state.id,
        turn,
        project: state.project,
        error: new Error('memory write failed twice; queued for retry'),
      })
    }
    state.events = []
    state.episodes = []
    state.pendingDetail = []
  }

  /** Try to write one memory twice; return true when it landed. */
  persistMemory(state, pending) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
      this.writer.write('memory', pending.memory, () => {
        for (const episodeId of pending.episodeIds) {
          this.store.linkEpisode(episodeId, [pending.memory.id], pending.endedAt)
          this.refreshEpisodeConclusion(episodeId)
        }
      })
        state.written.add(pending.key)
        return true
      } catch (error) {
        this.logger?.error('MEMORY_WRITE_FAILED', {
          step: `persist.attempt${attempt + 1}`,
          error,
          sessionId: state.id,
          turn: pending.key,
          data: { attempt: attempt + 1, maxAttempts: 2, pending_key: pending.key },
        })
      }
    }
    return false
  }

  /**
   * Recompute an episode's `conclusion` from its current members (H1b).
   *
   * An episode created mid-turn is born before any memory exists, so its
   * conclusion starts as `null`. Every member linked later calls this, which is
   * what makes the value correct after `turn/end` — the common path, since the
   * model usually saves before the turn ends.
   *
   * A failure here must not break the memory write that just succeeded, so it is
   * logged and swallowed.
   *
   * @param {string} episodeId - episode whose members may have changed.
   */
  refreshEpisodeConclusion(episodeId) {
    try {
      const members = this.store.episodeMemories(episodeId)
      const conclusion = mergeConclusions(members)
      this.store.setEpisodeConclusion(episodeId, conclusion)
      // Keep the in-memory index in step with the row, or retrieval would use
      // the conclusion-less embedding until the next rebuild.
      const row = this.store.getEpisode(episodeId)
      if (row) this.search.add('episode', row)
    } catch (error) {
      this.logger?.warn('EPISODE_CONCLUSION_REFRESH_FAILED', {
        step: 'refreshEpisodeConclusion',
        error,
        data: { episodeId },
      })
    }
  }

  /** Retry memories that could not be written earlier (disk full, lock, ...). */
  flushPending(state) {
    if (!state.pending?.length) return
    const remaining = []
    for (const pending of state.pending) {
      if (!this.persistMemory(state, pending)) remaining.push(pending)
    }
    state.pending = remaining
    if (remaining.length > 0) {
      this.logger?.warn('MEMORY_PENDING', {
        step: 'flushPending',
        data: { remaining: remaining.length },
      })
    }
  }

  turnOf(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (event.type === 'turn/start') return event.data?.turn
      if (event.data?.turn != null) return event.data.turn
    }
    return null
  }

  /** Extra verbatim text a `memory_save` wants kept with the current turn. */
  noteDetail(sessionId, text) {
    const state = this.sessions.get(sessionId)
    if (!state || !text) return
    state.pendingDetail.push(String(text))
  }

  // ------------------------------------------------------------- episode

  /** Summarize every memory of this session that no episode covers yet. */
  closeEpisode(session, state, trigger, note) {
    const rows = this.store.unlinkedMemories(session.id)
    if (rows.length === 0) return null

    const tsStart = rows[0].tsStart
    const tsEnd = rows[rows.length - 1].tsEnd
    this.writeJournal(trigger, session, state, tsStart, tsEnd, rows, [])

    return this.createEpisode({
      sessionId: session.id,
      project: state.project,
      cwd: state.cwd,
      trigger,
      note,
      tsStart,
      tsEnd,
      merged: mergeEpisode(rows),
      rows,
    })
  }

  /** Explicit `memory_save`: journal the pending turns plus the live buffer. */
  saveExplicit(session, payload) {
    if (this.skipsSubagent(session)) {
      return { episode: null, memoryIds: [], skipped: 'subagent' }
    }
    const state = this.state(session)
    const rows = this.store.unlinkedMemories(session.id)
    // J2/J3: "has content" means persisted members OR a turn still in flight.
    // The current turn is deliberately not persisted yet (it lands on
    // `turn/end` and *then* gets linked back), so an empty `rows` alone is not
    // an empty save. With neither, refuse here — the single guard every
    // explicit-save entry shares — instead of writing an episode with 0 members.
    if (rows.length === 0 && state.events.length === 0) {
      this.logger?.warn('EPISODE_EMPTY', {
        step: 'saveExplicit',
        sessionId: session.id,
        project: state.project,
        data: { trigger: 'explicit_save' },
      })
      return { episode: null, memoryIds: [], reason: 'NO_CONTEXT' }
    }
    const extra = state.events.length > 0 ? [renderTranscript(state.events)] : []
    const tsStart = rows[0]?.tsStart ?? state.events[0]?.time ?? Date.now()
    const tsEnd = state.events[state.events.length - 1]?.time ?? Date.now()

    this.writeJournal('explicit_save', session, state, tsStart, tsEnd, rows, extra)

    const episode = this.createEpisode({
      sessionId: session.id,
      project: state.project,
      cwd: state.cwd,
      trigger: 'explicit_save',
      note: payload.note ?? null,
      tsStart,
      tsEnd,
      merged: rows.length > 0 ? mergeEpisode(rows) : null,
      rows,
      override: payload,
    })
    if (episode) this.queueEpisode(state, episode.id)
    // J2: an episode with no members is never created; report why so the tool
    // can return NO_CONTEXT instead of a misleading "saved".
    return { episode, memoryIds: rows.map((r) => r.id), reason: episode ? null : 'EPISODE_WRITE_FAILED' }
  }

  writeJournal(trigger, session, state, start, end, rows, extra) {
    const blocks = rows.map((row) => row.content ?? `## ${row.title}\n（原文已回收）`)
    for (const block of extra) if (block) blocks.push(block)
    try {
      this.journal.append({
        trigger,
        sessionId: session.id,
        project: state.project,
        start,
        end,
        blocks: blocks.length > 0 ? blocks : ['（本段暂无已落盘原文）'],
      })
    } catch (error) {
      this.logger?.warn('JOURNAL_APPEND_FAILED', {
        step: 'writeJournal.append',
        error,
        sessionId: session.id,
        project: state.project,
        data: { trigger, blocks: blocks.length },
      })
    }
  }

  createEpisode({ sessionId, project, cwd, trigger, note, tsStart, tsEnd, merged, rows, override }) {
    const title = override?.title ?? merged?.title ?? '未命名任务'
    const action = override?.action ?? merged?.action ?? ''
    const flow = override?.flow ?? merged?.flow ?? []
    const outcome = override?.outcome ?? merged?.outcome ?? 'success'
    const outcomeNote = override?.outcomeNote ?? merged?.outcomeNote ?? ''
    const summaryText = override?.summary ?? merged?.summary ?? action
    const tags = override?.tags ?? []
    const conclusion = override?.conclusion ?? merged?.conclusion ?? null
    const text = this.search.textOf({ title, action, flow, tags, project, conclusion })
    const { vec, vecScale } = this.search.encodeFor('episode', text)
    const bytes =
      Buffer.byteLength(summaryText, 'utf8') +
      Buffer.byteLength(title, 'utf8') +
      Buffer.byteLength(conclusion ?? '', 'utf8') +
      this.config.embedDims +
      256
    const now = Date.now()

    const episode = {
      id: newEpisodeId(now),
      createdAt: now,
      trigger,
      triggerNote: note ?? null,
      sessionId,
      project,
      cwd,
      tsStart,
      tsEnd,
      title,
      action,
      flow,
      outcome,
      outcomeNote,
      tags,
      conclusion,
      memoryCount: rows?.length ?? 0,
      bytes,
      addedBytes: bytes,
      vec,
      vecScale,
    }

    try {
      this.writer.write('episode', episode, () => {
        if (rows?.length > 0) this.store.linkEpisode(episode.id, rows.map((r) => r.id), now)
      })
    } catch (error) {
      this.logger?.error('EPISODE_WRITE_FAILED', {
        step: 'createEpisode.write',
        error,
        sessionId,
        project,
        data: { trigger },
      })
      return null
    }
    return episode
  }

  queueEpisode(state, episodeId) {
    if (episodeId && !state.episodes.includes(episodeId)) state.episodes.push(episodeId)
  }
}
