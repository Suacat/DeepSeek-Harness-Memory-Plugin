/** Plugin configuration: defaults, clamping and data-directory resolution. */

import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULTS = {
  enabled: true,
  dataDir: '',
  capacityBytes: 1024 * 1024 * 1024,
  evictGraceDays: 7,
  embedDims: 384,
  recallLimit: 5,
  recallTokenBudget: 5200,
  detailMaxChars: 24000,
  userTextMaxChars: 500,
  journalMaxBytes: 1024 * 1024,
  includeSubagents: false,
  filterSystemInjection: true,
  memoryBlockMaxChars: 10000,
  memoryBlockPath: '',
  recencyBoost: 0.15,
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function nonNegative(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** Read a live setting reference (volatile fields) or a plain value. */
function read(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

export function resolveConfig(input = {}) {
  const raw = input ?? {}
  const merged = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) merged[key] = read(value)
  return {
    enabled: merged.enabled !== false,
    dataDir: typeof merged.dataDir === 'string' ? merged.dataDir.trim() : '',
    capacityBytes: Math.max(1024, Math.floor(positive(merged.capacityBytes, DEFAULTS.capacityBytes))),
    evictGraceDays: Math.min(3650, nonNegative(merged.evictGraceDays, DEFAULTS.evictGraceDays)),
    embedDims: Math.max(32, Math.floor(positive(merged.embedDims, DEFAULTS.embedDims))),
    recallLimit: Math.max(1, Math.floor(positive(merged.recallLimit, DEFAULTS.recallLimit))),
    recallTokenBudget: Math.max(200, Math.floor(positive(merged.recallTokenBudget, DEFAULTS.recallTokenBudget))),
    detailMaxChars: Math.max(1000, Math.floor(positive(merged.detailMaxChars, DEFAULTS.detailMaxChars))),
    userTextMaxChars: Math.max(1, Math.floor(positive(merged.userTextMaxChars, DEFAULTS.userTextMaxChars))),
    journalMaxBytes: Math.max(65536, Math.floor(positive(merged.journalMaxBytes, DEFAULTS.journalMaxBytes))),
    includeSubagents: merged.includeSubagents === true,
    filterSystemInjection: merged.filterSystemInjection !== false,
    memoryBlockMaxChars: Math.floor(nonNegative(merged.memoryBlockMaxChars, DEFAULTS.memoryBlockMaxChars)),
    memoryBlockPath: typeof merged.memoryBlockPath === 'string' ? merged.memoryBlockPath.trim() : '',
    recencyBoost: Math.min(1, Math.max(0, Number(merged.recencyBoost) || 0)),
  }
}

export function defaultDataDir() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(home, 'engram')
}
