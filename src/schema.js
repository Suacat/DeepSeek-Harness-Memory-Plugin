/** Harness-facing Config schema; defaults come from DEFAULTS so the two cannot drift. */

import Schema from '@deepseek-ai/schemastery'
import { DEFAULTS } from './config.js'

/**
 * Runtime-tunable fields are marked volatile: the Host keeps a live reference
 * per volatile field, which is what lets a value change without a reload.
 *
 * The form itself is drawn by this plugin's `client.js` on the Plugins page —
 * `index.js` calls `settings.configure({ auto: false })`, so the Host does not
 * synthesise one. `client.js`'s `FIELDS` must therefore list every volatile
 * field here, and only those.
 *
 * Activation-time fields (`enabled`, `dataDir`, `memoryBlockPath`) stay ordinary.
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).description('Mount the memory plugin.'),
  dataDir: Schema.string()
    .default(DEFAULTS.dataDir)
    .description('Data directory; empty means $DSH_HOME/engram.'),
  capacityBytes: Schema.number()
    .default(DEFAULTS.capacityBytes)
    .description('Storage budget in bytes before alpha eviction.')
    .volatile(),
  evictGraceDays: Schema.number()
    .default(DEFAULTS.evictGraceDays)
    .description('Days a recent entry stays out of eviction candidates.')
    .volatile(),
  embedDims: Schema.number()
    .default(DEFAULTS.embedDims)
    .description('Embedding dimensions; changing it re-encodes stored vectors.')
    .volatile(),
  recallLimit: Schema.number()
    .default(DEFAULTS.recallLimit)
    .description('Default number of memories returned by memory_recall.')
    .volatile(),
  recallTokenBudget: Schema.number()
    .default(DEFAULTS.recallTokenBudget)
    .description('Token budget for one memory_recall response.')
    .volatile(),
  detailMaxChars: Schema.number()
    .default(DEFAULTS.detailMaxChars)
    .description('Per-item character cap stored for one memory body.')
    .volatile(),
  userTextMaxChars: Schema.number()
    .default(DEFAULTS.userTextMaxChars)
    .description('Character cap for the user text returned by memory_recall / memory_open.')
    .volatile(),
  journalMaxBytes: Schema.number()
    .default(DEFAULTS.journalMaxBytes)
    .description('Size cap of one journal segment.')
    .volatile(),
  includeSubagents: Schema.boolean()
    .default(DEFAULTS.includeSubagents)
    .description('Also record subagent turns.')
    .volatile(),
  memoryBlockMaxChars: Schema.number()
    .default(DEFAULTS.memoryBlockMaxChars)
    .description('Maximum length of the memory block in characters; 0 disables the limit.')
    .volatile(),
  memoryBlockPath: Schema.string()
    .default(DEFAULTS.memoryBlockPath)
    .description('Memory block file; empty means <dataDir>/memory.md.'),
  recencyBoost: Schema.number()
    .default(DEFAULTS.recencyBoost)
    .description('Weight of recency in hybrid recall ranking.')
    .volatile(),
})
