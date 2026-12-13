/** Local-first memory store for DeepSeek Harness. */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { Capture } from './src/capture.js'
import { defaultDataDir, resolveConfig } from './src/config.js'
import { Store } from './src/db.js'
import { Writer } from './src/evict.js'
import { Journal } from './src/journal.js'
import { createLogger } from './src/log.js'
import { Search } from './src/search.js'
import { registerTools } from './src/tools.js'

export const name = 'dsh-memory'

export const inject = ['tools', 'systemPrompt']

export { Config } from './src/schema.js'

/** Tools a subagent must not see. `memory_save` is the only writer. */
const SUBAGENT_DENIED_TOOLS = ['memory_save']

/**
 * J1 层二：把 `memory_save` 从子代理的可见工具里藏掉。
 *
 * `tools.restrict()` 必须挂在**有作用域的** ctx 上——`agent.ctx` 才有作用域，
 * 挂在插件全局 `ctx` 上会抛「a context-global restriction would mask every agent」，
 * 那是异常不是警告（`packages/core/tools/src/index.ts:273-277`）。
 *
 * 返回 `true` 表示这一层真的挂上了；返回 `false` 时调用方应认为只剩层一（工具内早退）。
 * 无论哪种情况都不会抛错：宿主层挂不上不该让插件起不来。
 */
function restrictSubagentTools(ctx, agent, logger) {
  const tools = agent?.ctx?.tools
  if (!tools || typeof tools.restrict !== 'function') {
    logger?.warn('SUBAGENT_RESTRICT_SKIPPED', {
      step: 'agent/created',
      error: new Error('agent.ctx.tools.restrict is unavailable'),
      data: { reason: 'no-scoped-tool-service' },
    })
    return false
  }
  try {
    // The disposer is appended to the agent's own scope, so the mask lifts with
    // the agent instead of leaking to the next session.
    const dispose = tools.restrict({ deny: SUBAGENT_DENIED_TOOLS })
    const release = typeof dispose === 'function' ? dispose : null
    if (release) agent.ctx.effect?.(() => release)
    logger?.info('subagent_tools_restricted', {
      message: '子代理已隐藏写工具',
      sessionId: agent?.session?.id,
      data: { deny: SUBAGENT_DENIED_TOOLS, disposed_with_effect: Boolean(release) },
    })
    return true
  } catch (error) {
    // A failed restriction degrades to layer one (the in-tool early return).
    logger?.warn('SUBAGENT_RESTRICT_SKIPPED', {
      step: 'agent/created',
      error,
      sessionId: agent?.session?.id,
    })
    return false
  }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const dataDir = config.dataDir || defaultDataDir()

  // Structured file log (K). The Host logger is only the degradation channel:
  // if the file cannot be written we say so once per minute instead of
  // failing, because losing a log line must never cost a memory write.
  const hostLog = typeof ctx.logger === 'function' ? ctx.logger('dsh-memory') : ctx.logger
  const logger = createLogger({
    dir: join(dataDir, 'log'),
    fallback: hostLog,
  })
  const pruned = logger.prune()

  const store = new Store(join(dataDir, 'engram.db'))
  const search = new Search(store, {
    dims: config.embedDims,
    recencyBoost: config.recencyBoost,
    logger,
  })
  search.rebuild()

  const journal = new Journal({ dir: join(dataDir, 'journal'), maxBytes: config.journalMaxBytes })
  const writer = new Writer({
    store,
    index: search,
    config,
    auditPath: join(dataDir, 'log', 'maintenance.jsonl'),
    logger,
  })

  const pressureOf = (session) => {
    try {
      const meter = ctx.get('tokenMeter')
      if (!meter) return null
      const contextWindow = session.requestContext?.()?.contextWindow
      if (!contextWindow) return null
      const total = meter.measure(session)?.totalTokens ?? 0
      if (!total) return null
      return { ratio: total / contextWindow, tokens: total }
    } catch {
      return null
    }
  }

  const capture = new Capture({ store, writer, search, journal, config, pressureOf, logger })

  // This plugin ships its own configuration page, so the Host must not
  // synthesize a settings form for it.
  try {
    ctx.inject(['settings'], (child) => {
      child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
    })
  } catch {
    /* Settings is optional; the plugin runs without it. */
  }

  // A reload must not split one task into two episodes: replay the in-flight
  // turn of every live session and re-attach the saves it already produced.
  let resumed = 0
  try {
    for (const session of ctx.get('sessions')?.list?.() ?? []) {
      try {
        if (capture.resume(session)) resumed += 1
      } catch (error) {
        logger.error('RECOVERY_FAILED', { step: 'apply.resume', error, sessionId: session.id })
      }
    }
  } catch (error) {
    logger.error('RECOVERY_FAILED', { step: 'apply.resumeScan', error })
  }

  try {
    appendFileSync(
      join(dataDir, 'log', 'plugin.log'),
      `${new Date().toISOString()} config=${JSON.stringify({
        capacity: config.capacityBytes,
        budget: config.recallTokenBudget,
        journalMax: config.journalMaxBytes,
        dims: config.embedDims,
      })} resume scanned=${resumed} ${JSON.stringify(capture.resumeLog ?? [])}\n`,
      'utf8',
    )
  } catch {
    /* diagnostics must never break activation */
  }

  ctx.effect(() => () => {
    capture.disposeAll()
    store.close()
  })

  ctx.on('session/event', (session, event) => {
    try {
      capture.observe(session, event)
    } catch (error) {
      logger.error('RECOVERY_FAILED', {
        step: 'session/event',
        error,
        sessionId: session?.id,
        data: { event_type: event?.type ?? null },
      })
    }
  })

  ctx.on('session/disposed', (session) => {
    try {
      capture.dispose(session)
    } catch (error) {
      logger.error('RECOVERY_FAILED', {
        step: 'session/disposed',
        error,
        sessionId: session?.id,
      })
    }
  })

  // J1 layer two: a subagent should not even see `memory_save`. Registered with
  // `ctx.on`, so the listener goes away with the plugin; the restriction itself
  // is scoped to the agent and lifts with it.
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.header?.origin !== 'subagent') return
    // No includeSubagents escape hatch here on purpose: the config flag governs
    // whether subagent *turns are captured*, never whether a subagent may write
    // an episode (see docs/IMPLEMENTATION.md §IX).
    restrictSubagentTools(ctx, agent, logger)
  })

  registerTools({ ctx, store, search, writer, capture, config: { ...config, dataDir }, logger })

  const counts = store.counts()
  logger.info('plugin_ready', {
    message: '插件已激活',
    data: {
      db: store.dbPath,
      entries: counts.entries,
      capacity: config.capacityBytes,
      budget: config.recallTokenBudget,
      journalMax: config.journalMaxBytes,
      dims: config.embedDims,
      resumed,
      pruned: pruned.length,
    },
  })
  // Console mirror: operators watch the Host console for the ready banner, and
  // the file log above is the durable copy. `ctx.logger` has no file exporter
  // installed, so the banner still has to be emitted here.
  hostLog?.info(
    `ready · db=${store.dbPath} · entries=${counts.entries} · ` +
      `capacity=${config.capacityBytes} · budget=${config.recallTokenBudget} · ` +
      `journalMax=${config.journalMaxBytes} · dims=${config.embedDims} · resumed=${resumed}`,
  )
}
