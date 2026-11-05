import test from 'node:test'
import assert from 'node:assert/strict'
import { Capture } from '../src/capture.js'
import { Journal } from '../src/journal.js'
import { registerTools } from '../src/tools.js'
import { MEMORY_SECTION } from '../src/prompt.js'
import { defaultDataDir, DEFAULTS, resolveConfig } from '../src/config.js'
import { Config } from '../src/schema.js'

test('capture, journal, tools and prompt load without the harness runtime', () => {
  assert.equal(typeof Capture, 'function')
  assert.equal(typeof Journal, 'function')
  assert.equal(typeof registerTools, 'function')
  assert.ok(MEMORY_SECTION.text.length > 20)
})

test('config resolution applies defaults and clamps bad values', () => {
  const config = resolveConfig({})
  assert.equal(config.capacityBytes, 1024 * 1024 * 1024)
  assert.equal(config.recallTokenBudget, 5200)
  assert.equal(config.journalMaxBytes, 1024 * 1024)
  assert.equal(config.gapMinutes, 60)
  assert.equal(config.embedDims, 384)

  const clamped = resolveConfig({ capacityBytes: 10, pressureRatio: 5, embedDims: 1, detailMaxChars: 1 })
  assert.equal(clamped.capacityBytes, 1024)
  assert.equal(clamped.pressureRatio, 1)
  assert.equal(clamped.embedDims, 32)
  assert.equal(clamped.detailMaxChars, 1000)

  assert.equal(resolveConfig({ capacityBytes: -5 }).capacityBytes, 1024 * 1024 * 1024, 'invalid values fall back to defaults')
})

/** Read a volatile setting reference or a plain value. */
const read = (value) =>
  value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value

test('Config schema defaults match resolveConfig defaults', () => {
  const fromSchema = Config({})
  for (const [key, value] of Object.entries(DEFAULTS)) {
    assert.deepEqual(read(fromSchema[key]), value, `Config.${key} drifted from DEFAULTS.${key}`)
  }
  assert.deepEqual(Object.keys(fromSchema).sort(), Object.keys(DEFAULTS).sort())
})

test('runtime-tunable Config fields are volatile and activation fields are not', () => {
  const fromSchema = Config({})
  for (const key of ['capacityBytes', 'evictGraceDays', 'recencyBoost']) {
    assert.equal(typeof fromSchema[key].get, 'function', `${key} must be volatile`)
    assert.equal(typeof read(fromSchema[key]), 'number', `${key} must resolve to a number`)
  }
  assert.equal(typeof fromSchema.includeSubagents.get, 'function')
  assert.equal(typeof read(fromSchema.includeSubagents), 'boolean')
  assert.equal(typeof fromSchema.enabled, 'boolean')
  assert.equal(typeof fromSchema.dataDir, 'string')
  assert.deepEqual(resolveConfig(Config({})), resolveConfig({}))
})

test('default data dir lives under DSH_HOME', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = 'C:\\tmp\\dsh-home'
  try {
    assert.equal(defaultDataDir(), 'C:\\tmp\\dsh-home\\engram')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})