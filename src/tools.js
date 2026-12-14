/** Model-facing tool registrations built with defineTool. */

import { basename } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { blockPath, clampBlock, readBlock } from './block.js'
import { defineNoteTool, isSubagentSession, refuseSubagentWrite } from './note-tool.js'
import { estimateTokens, withinBudget } from './rank.js'
import { MEMORY_NOTE_SECTION, MEMORY_SECTION } from './prompt.js'

const OUTPUT = {
  schema: { type: 'json' },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

function projectOf(cwd) {
  if (!cwd) return undefined
  return basename(String(cwd).replace(/[\\/]+$/, '')) || undefined
}

function requireAgent(exec) {
  const agent = exec?.agent
  if (!agent?.session) throw new Error('memory tools require a calling agent session')
  return agent
}

/**
 * The memory block as a system section (requirement L, P1/P3).
 *
 * `text` is a callback and runs on **every** `assemble()` (the DSH cookbook's
 * "update the text" section), so an edit made in any editor shows up on the
 * next step without a reload or a cache to invalidate. An unreadable file reads
 * as `''`: a broken block must never stop a request.
 *
 * The order slot has to come from `SECTION_ORDERS`; a made-up name resolves to
 * `undefined` and `section()` then throws (see docs/IMPLEMENTATION.md §XIII.1).
 *
 * @param {object} ctx - plugin context carrying `systemPrompt`.
 * @param {object} config - resolved plugin config.
 */
function registerBlockSection(ctx, config) {
  ctx.systemPrompt.section({
    name: 'tool:memory-block',
    order: ctx.systemPrompt.getSectionOrder('TOOL_REPORT'),
    text: () => {
      const file = blockPath(config.dataDir, config.memoryBlockPath)
      return clampBlock(readBlock(file), config.memoryBlockMaxChars).text
    },
    interpolate: false,
    replacement: '记忆区内容已更新，以下为最新内容。',
    retirement: '记忆区不再生效。',
  })
}

/**
 * Tell subagents that the block is read-only for them (notices only).
 *
 * Exported so `index.js` registers it on the **real** plugin context: the two
 * `agent/created` listeners belong to the plugin, not to the tool registry, and
 * a context assembled for tests may not carry `on()`.
 *
 * @param {object} ctx - plugin context (must have `on`).
 * @param {object} logger - structured logger; a skipped guard must leave a trail.
 */
export function registerSubagentNotices(ctx, logger) {
  ctx.on('agent/created', ({ agent }) => {
    if (!isSubagentSession(agent?.session)) return
    const scoped = agent?.ctx?.systemPrompt
    if (typeof scoped?.section !== 'function') return
    try {
      scoped.section({
        name: 'tool:memory-note-subagent',
        order: scoped.getSectionOrder('TOOL_REPORT'),
        text: '记忆区是只读的：子代理不能 write / append。要记的内容写进给主代理的答复里，由主代理写入记忆区。',
        interpolate: false,
        replacement: '子代理的记忆区权限说明已更新。',
        retirement: '子代理的记忆区权限说明不再适用。',
      })
    } catch (error) {
      logger.warn('SUBAGENT_NOTICE_SKIPPED', { step: 'agent/created', error, sessionId: agent?.session?.id })
    }
  })
  ctx.on('agent/created', ({ agent }) => {
    if (!isSubagentSession(agent?.session)) return
    const base = agent?.ctx?.tools
    const guard = typeof base?.guard === 'function' ? base : null
    if (!guard) {
      logger.warn('SUBAGENT_RESTRICT_SKIPPED', {
        step: 'agent/created',
        error: new Error('agent.ctx.tools.guard is unavailable'),
        sessionId: agent?.session?.id,
        data: { fallback: 'in-tool early return only' },
      })
      return
    }
    try {
      const release = guard.guard((execution) => {
        if (execution?.name !== 'memory_note') return
        const action = execution?.arguments?.action
        const refused = refuseSubagentWrite(action, execution, null)
        if (!refused) return
        return { reason: refused.message, info: { code: refused.code } }
      })
      if (typeof release === 'function') agent.ctx.effect?.(() => release)
      logger.info('subagent_tools_restricted', {
        message: '子代理的 memory_note 已锁定为只读',
        sessionId: agent?.session?.id,
        data: { layer: 'guard', tool: 'memory_note', actions: ['write', 'append'] },
      })
    } catch (error) {
      logger.warn('SUBAGENT_RESTRICT_SKIPPED', {
        step: 'agent/created',
        error,
        sessionId: agent?.session?.id,
        data: { fallback: 'in-tool early return only' },
      })
    }
  })
}

export function registerTools({ ctx, store, search, writer, capture, config, logger = null }) {
  // `order` comes from a centrally allocated slot: `getSectionOrder()` reads
  // SECTION_ORDERS and returns `undefined` for a name it does not know, and
  // `section()` throws unless the order is a finite number. TOOL_REPORT sits
  // after every tool-usage section, which is where a usage note belongs.
  ctx.systemPrompt.section({
    name: MEMORY_SECTION.name,
    order: ctx.systemPrompt.getSectionOrder('TOOL_REPORT'),
    text: MEMORY_SECTION.text,
    interpolate: MEMORY_SECTION.interpolate,
    replacement: MEMORY_SECTION.replacement,
    retirement: MEMORY_SECTION.retirement,
  })

  ctx.systemPrompt.section({
    name: MEMORY_NOTE_SECTION.name,
    order: ctx.systemPrompt.getSectionOrder('TOOL_REPORT'),
    text: MEMORY_NOTE_SECTION.text,
    interpolate: MEMORY_NOTE_SECTION.interpolate,
    replacement: MEMORY_NOTE_SECTION.replacement,
    retirement: MEMORY_NOTE_SECTION.retirement,
  })

  ctx.tools.register(defineNoteTool({ config }))

  // D1: inject the block itself. The section above only explains how to use the
  // tool; without this the person's memory block never reaches the model.
  registerBlockSection(ctx, config)

  // Layer one of the subagent rule lives in index.js (`registerSubagentNotices`),
  // because it listens on `agent/created` rather than on the tool registry. The
  // handler keeps its own early return as layer two (note-tool.js).

  ctx.tools.register(defineTool({
    name: 'memory_save',
    description:
      'Record the task just finished into the local memory store. Call once per task, on success or failure. ' +
      'The first sentence of `action` is what the user sees first when this memory is recalled.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'One sentence: what was done, including the key object, file, or command.',
      },
      title: {
        type: 'string',
        description: 'Short title, at most 60 characters. Defaults to the first 40 characters of action.',
      },
      steps: {
        type: 'array',
        items: { type: 'string' },
        description: 'Concrete operation flow in order, one short step per item.',
      },
      outcome: {
        type: 'string',
        required: true,
        enum: ['success', 'failure', 'partial'],
        description: 'success, failure, or partial.',
      },
      note: {
        type: 'string',
        description: 'Result detail: failure reason, leftover work, or the next step.',
      },
      conclusion: {
        type: 'string',
        description:
          'What this task produced, in one line, at most 200 characters. ' +
          'Good: "提交 37b167a：删掉五级抽取，改由 memory_save 传 conclusion". ' +
          'Also fine: "改 projects/dsh-memory/src/tools.js 加 conclusion 参数" ' +
          'or "运行 npm test 失败：3 个用例断言不符". ' +
          'Write the outcome, not the process — the process is already in `steps`. ' +
          'Omit when the task produced nothing worth recalling.',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional tags such as a tool or subsystem name.',
      },
      detail: {
        type: 'string',
        description:
          'Long-form content worth keeping verbatim (key error text, decision rationale, command output). ' +
          'When omitted, the current turn transcript is stored instead.',
      },
    },
    output: OUTPUT,
    execute(args, exec) {
      const agent = requireAgent(exec)
      const session = agent.session
      if (capture.skipsSubagent(session)) {
        const counts = store.counts()
        return {
          ok: true,
          skipped: true,
          reason: 'subagent',
          episodeId: null,
          memoryIds: [],
          store: { entries: counts.entries, bytes: counts.bytes, capacity: config.capacityBytes },
        }
      }
      const steps = Array.isArray(args.steps) ? args.steps.filter((s) => typeof s === 'string' && s.trim()) : []
      const tags = Array.isArray(args.tags) ? args.tags.filter((t) => typeof t === 'string' && t.trim()) : []
      const action = String(args.action ?? '').trim()
      const title = (args.title?.trim() || action.slice(0, 40) || '未命名任务').slice(0, 60)
      const note = args.note?.trim() ?? ''
      const outcomeText =
        args.outcome === 'success'
          ? '成功'
          : args.outcome === 'failure'
            ? `失败${note ? `（${note}）` : ''}`
            : `部分完成${note ? `（${note}）` : ''}`
      const summary = [action, steps.length > 0 ? `流程：${steps.join(' → ')}` : '', `结果：${outcomeText}`]
        .filter(Boolean)
        .join('；')

      if (args.detail) capture.noteDetail(session.id, String(args.detail))

      const counts = store.counts()
      const { episode, memoryIds, reason } = capture.saveExplicit(session, {
        title,
        action,
        flow: steps,
        outcome: args.outcome,
        outcomeNote: note,
        tags,
        summary,
        // N2: omitted or empty means NULL — `trim()` also rejects whitespace.
        conclusion: args.conclusion?.trim() || null,
      })
      // J2: nothing to attribute → structured failure, not a throw (K1 result
      // convention). A real write error is logged as EPISODE_WRITE_FAILED and
      // reported here the same way, so the model learns the save did not land.
      if (!episode) {
        return {
          ok: false,
          code: reason ?? 'EPISODE_WRITE_FAILED',
          message:
            reason === 'NO_CONTEXT'
              ? '会话里没有可归属的已落盘记录'
              : '保存失败：episode 未能写入，详情见日志 EPISODE_WRITE_FAILED',
          episodeId: null,
          memoryIds: [],
          store: { entries: counts.entries, bytes: counts.bytes, capacity: config.capacityBytes },
        }
      }

      return {
        ok: true,
        episodeId: episode.id,
        memoryIds,
        store: { entries: counts.entries, bytes: counts.bytes, capacity: config.capacityBytes },
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'memory_recall',
    description:
      'Search memories. Returns summaries first (one per summarization trigger), then per-turn memories when slots remain. ' +
      'Use memory_open with the returned ids to read transcripts.',
    parameters: {
      query: { type: 'string', required: true, description: 'Natural-language query or keywords.' },
      limit: { type: 'integer', description: 'How many summaries to return, 1-20. Defaults to 5.' },
      project: {
        type: 'string',
        description: 'Project name. Defaults to the current working directory name.',
      },
      since: {
        type: 'string',
        description: 'Only memories ending after this time (ISO 8601 or epoch milliseconds).',
      },
      until: {
        type: 'string',
        description: 'Only memories ending before this time (ISO 8601 or epoch milliseconds).',
      },
      scope: {
        type: 'string',
        enum: ['project', 'all'],
        description: 'project (default) limits to the current project; all searches every project.',
      },
    },
    output: OUTPUT,
    execute(args, exec) {
      const agent = requireAgent(exec)
      const session = agent.session
      const limit = Math.max(1, Math.min(20, Number(args.limit) || config.recallLimit))
      const project = args.scope === 'all' ? undefined : args.project?.trim() || projectOf(session.header?.cwd)
      const since = toEpoch(args.since)
      const until = toEpoch(args.until)

      const { episodes, memories } = search.recall({ query: args.query, limit, project, since, until })
      const cards = [
        ...episodes.map((hit) => cardOf('episode', hit.row, config.userTextMaxChars)),
        ...memories.map((hit) => cardOf('memory', hit.row, config.userTextMaxChars)),
      ]
      const budget = withinBudget(cards, config.recallTokenBudget, (card) =>
        `${card.title}${card.action}${(card.flow ?? []).join('')}`,
      )

      const keptIds = new Set(budget.items.map((card) => card.id))
      store.bumpHits('episode', episodes.filter((hit) => keptIds.has(hit.row.id)).map((hit) => hit.row.id))
      store.bumpHits('memory', memories.filter((hit) => keptIds.has(hit.row.id)).map((hit) => hit.row.id))

      return {
        items: budget.items,
        total: cards.length,
        hint:
          cards.length === 0
            ? '没有相关记忆。可以换个说法，或用 scope:"all" 扩大范围。'
            : budget.truncated
              ? `已按 token 预算截断，仅返回 ${budget.items.length}/${cards.length} 条。`
              : '摘要不足时用 memory_open 取原文。',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'memory_open',
    description: 'Read the stored transcript behind memory_recall results.',
    parameters: {
      ids: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: 'Memory or episode ids returned by memory_recall. Episodes expand to their memories.',
      },
      maxChars: { type: 'integer', description: 'Per-item character cap. Defaults to 8000.' },
    },
    output: OUTPUT,
    execute(args) {
      const maxChars = Math.max(200, Number(args.maxChars) || 8000)
      const ids = Array.isArray(args.ids) ? args.ids : []
      const items = []
      const missing = []

      for (const id of ids) {
        if (typeof id !== 'string') continue
        if (id.startsWith('ep_')) {
          if (!store.getEpisode(id)) {
            missing.push(id)
            continue
          }
          for (const memoryId of store.episodeMemoryIds(id)) {
            const memory = store.getMemory(memoryId)
            if (memory) items.push(detailOf(memory, maxChars, config.userTextMaxChars))
          }
        } else {
          const memory = store.getMemory(id)
          if (!memory) missing.push(id)
          else items.push(detailOf(memory, maxChars, config.userTextMaxChars))
        }
      }

      store.bumpHits('memory', items.map((item) => item.id))
      return { items, missing }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'memory_stats',
    description: 'Read-only view of the local memory store: size, counters, eviction state.',
    parameters: {},
    output: OUTPUT,
    execute() {
      const counts = store.counts()
      const alpha = store.getMeta('alpha', 0)
      const calls = store.getMeta('calls_since_avg', 0)
      const threshold = Math.max(1, Math.ceil(counts.entries / 2))
      const graceDays = Number.isFinite(config.evictGraceDays) ? config.evictGraceDays : 7
      const cutoff = Date.now() - graceDays * 86400000
      const { eligible } = store.evictableCount(cutoff)
      const nextEvictCount = Math.floor(alpha * counts.entries + 1e-9)
      return {
        entries: counts.entries,
        episodes: counts.episodes,
        memories: counts.memories,
        bytes: counts.bytes,
        capacity: config.capacityBytes,
        capacityAtRecompute: store.getMeta('capacity_bytes', null),
        recallTokenBudget: config.recallTokenBudget,
        journalMaxBytes: config.journalMaxBytes,
        embedDims: config.embedDims,
        alpha,
        gAvg: store.getMeta('g_avg', 0),
        callsSinceAvg: calls,
        nextRecomputeIn: Math.max(0, threshold - calls),
        nextEvictCount,
        evictGraceDays: graceDays,
        evictableEntries: eligible,
        protectedEntries: counts.entries - eligible,
        nextEvictCandidates: Math.min(nextEvictCount, eligible),
        recentEvictions: writer.recentEvictions(),
        resume: (capture.resumeLog ?? []).slice(-3),
        // K8: triage entry point. Full history lives in log/events-*.jsonl.
        recentErrors: logger?.recentErrors?.(5) ?? [],
        errorCounts: logger?.errorCounts?.() ?? {},
        dbPath: store.dbPath,
      }
    },
  }))
}

/**
 * The user text as the model sees it: cut at `userTextMaxChars` with no marker.
 *
 * Truncation here is presentation only — the stored row keeps the full text, so
 * `memory_open` still returns everything up to its own cap. A value that fits
 * comes back byte-for-byte unchanged (no ellipsis, no notice).
 *
 * @param {string|null|undefined} text - stored user text.
 * @param {number} maxChars - cap in characters; `<= 0` disables it.
 * @returns {string} the text, possibly cut.
 */
export function capUserText(text, maxChars) {
  const value = typeof text === 'string' ? text : ''
  const max = Number(maxChars)
  if (!Number.isFinite(max) || max <= 0 || value.length <= max) return value
  return value.slice(0, max)
}

function cardOf(source, row, userTextMaxChars) {
  const card = {
    id: row.id,
    source,
    time: row.tsEnd,
    title: row.title,
    action: row.action ?? row.summary,
    flow: row.flow ?? [],
    outcome: row.outcome,
    project: row.project ?? null,
    hits: row.hits ?? 0,
  }
  if (source === 'memory') {
    card.memoryIds = [row.id]
    card.user_text = capUserText(row.userText, userTextMaxChars)
  }
  return card
}

function detailOf(memory, maxChars, userTextMaxChars) {
  const body = memory.content ?? ''
  const truncated = body.length > maxChars
  return {
    id: memory.id,
    kind: 'memory',
    title: memory.title,
    time: memory.tsEnd,
    user_text: capUserText(memory.userText, userTextMaxChars),
    body: truncated ? `${body.slice(0, maxChars)}\n…（截断，共 ${body.length} 字符）` : body,
    truncated,
    detailState: memory.contentState,
  }
}

function toEpoch(value) {
  if (!value) return undefined
  const text = String(value).trim()
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    return Number.isFinite(n) ? n : undefined
  }
  const parsed = Date.parse(text)
  return Number.isNaN(parsed) ? undefined : parsed
}

export { estimateTokens }