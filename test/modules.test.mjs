import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
  assert.equal(config.embedDims, 384)

  const clamped = resolveConfig({ capacityBytes: 10, embedDims: 1, detailMaxChars: 1 })
  assert.equal(clamped.capacityBytes, 1024)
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

// --- A3: `pressureRatio` is retired ------------------------------------------

test('A3: pressureRatio is gone from DEFAULTS, Config and resolved config', () => {
  assert.equal('pressureRatio' in DEFAULTS, false, 'DEFAULTS must not carry the retired key')
  assert.equal('pressureRatio' in Config({}), false, 'Config must not carry the retired key')
  assert.equal('pressureRatio' in resolveConfig({}), false, 'the resolved config must not carry it')
})

test('A3: an old config that still holds pressureRatio is silently ignored', () => {
  const resolved = resolveConfig({ pressureRatio: 0.5, capacityBytes: 2048 })
  assert.equal('pressureRatio' in resolved, false, 'the key is dropped, not clamped or forwarded')
  assert.equal(resolved.capacityBytes, 2048, 'the neighbouring keys still resolve')
  // A live settings reference (volatile field shape) is ignored the same way.
  const live = resolveConfig({ pressureRatio: { get: () => 0.9 } })
  assert.equal('pressureRatio' in live, false)
  assert.deepEqual(Object.keys(resolveConfig({ pressureRatio: 0.5 })).sort(), Object.keys(resolveConfig({})).sort())
})

test('A3: the plugin config page no longer offers pressureRatio', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(source.includes('pressureRatio'), false, 'client.js FIELDS and both dictionaries must be clean')
  // The page still renders the remaining volatile fields.
  assert.ok(source.includes("key: 'capacityBytes'"), 'the field list survives')
  assert.ok(source.includes("key: 'recencyBoost'"), 'the field list survives')
})

// --- the injection filter is retired --------------------------------------

test('filterSystemInjection is gone from DEFAULTS, Config, the page and the resolved config', () => {
  assert.equal('filterSystemInjection' in DEFAULTS, false, 'DEFAULTS must not carry the retired key')
  assert.equal('filterSystemInjection' in Config({}), false, 'Config must not carry it either')
  assert.equal('filterSystemInjection' in resolveConfig({}), false)
  const page = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.equal(page.includes('filterSystemInjection'), false, 'the config page must not offer it')
})

test('an old profile that still mentions filterSystemInjection still loads', () => {
  // Dropping a setting must never make an existing profile fail to resolve.
  const resolved = resolveConfig({ filterSystemInjection: false, capacityBytes: 2048 })
  assert.equal('filterSystemInjection' in resolved, false, 'the key is ignored, not re-introduced')
  assert.equal(resolved.capacityBytes, 2048, 'the neighbouring keys still resolve')
  assert.deepEqual(Object.keys(resolveConfig({ filterSystemInjection: true })).sort(), Object.keys(resolveConfig({})).sort())
  // A live settings reference (volatile field shape) is ignored the same way.
  assert.equal('filterSystemInjection' in resolveConfig({ filterSystemInjection: { get: () => false } }), false)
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
