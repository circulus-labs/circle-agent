import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compactionConfig, compactionConfigFromEnv } from '../lib/compaction.js'

const catalog = { providers: { 'deepseek-official': { adapter: 'deepseek', models: [{ id: 'deepseek-flash', contextWindow: 1048576 }] }, openai: { key: 'OPENAI_API_KEY' } } }
const models = { providers: [{ id: 'openai', models: [{ id: 'gpt-4o', contextWindow: 128000 }, { id: 'big', contextWindow: 2000000 }, { id: 'nowindow' }] }] }

test('no setting keeps dsh defaults', () => {
  assert.deepEqual(compactionConfig({ catalog, models, settings: {} }), {})
  assert.deepEqual(compactionConfig({ catalog, models, settings: { compaction: { thresholdTokens: 0 } } }), {})
})

test('a token count becomes a ratio per known model, capped at the window', () => {
  const { modelPolicies } = compactionConfig({ catalog, models, settings: { compaction: { thresholdTokens: 300000 }, providers: { mine: { models: ['m1'], contextWindow: 600000 }, nowin: { models: ['m2'] } } } })
  const by = Object.fromEntries(modelPolicies.map(p => [`${p.provider}/${p.model}`, p]))
  assert.equal(by['deepseek-official/deepseek-flash'].thresholdRatio, 300000 / 1048576)
  assert.equal(by['deepseek-official/deepseek-flash'].retainRatio, undefined)
  assert.equal(by['openai/gpt-4o'].thresholdRatio, 1)
  assert.equal(by['openai/big'].thresholdRatio, 0.15)
  assert.ok(by['openai/big'].retainRatio < 0.15)
  assert.equal(by['mine/m1'].thresholdRatio, 0.5)
  assert.equal(by['nowin/m2'].thresholdRatio, 1) // custom endpoints default to a 128K window
  assert.equal(by['openai/nowindow'], undefined)
})

test('reads the files the profile reads', () => {
  const home = mkdtempSync(join(tmpdir(), 'circle-compaction-'))
  try {
    mkdirSync(join(home, 'bundle'))
    writeFileSync(join(home, 'bundle', 'providers.json'), JSON.stringify(catalog))
    writeFileSync(join(home, 'models.json'), JSON.stringify(models))
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ compaction: { thresholdTokens: 1000000 } }))
    const config = compactionConfigFromEnv({ CIRCLE_HOME: home, CIRCLE_SETTINGS_FILE: join(home, 'settings.json') })
    assert.equal(config.modelPolicies.find(p => p.model === 'deepseek-flash').thresholdRatio, 1000000 / 1048576)
    assert.deepEqual(compactionConfigFromEnv({ CIRCLE_HOME: home, CIRCLE_SETTINGS_FILE: join(home, 'missing.json') }), {})
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a summary model the user picked goes to dsh as the summarization pair', () => {
  const settings = { compaction: { summarization: { provider: 'openai', model: 'gpt-4o' } } }
  assert.deepEqual(compactionConfig({ catalog, models, settings }), { summarizationProvider: 'openai', summarizationModel: 'gpt-4o' })
  const both = compactionConfig({ catalog, models, settings: { compaction: { thresholdTokens: 300000, summarization: { provider: 'openai', model: 'gpt-4o' } } } })
  assert.equal(both.summarizationModel, 'gpt-4o')
  assert.ok(both.modelPolicies.length > 0)
  // A half-filled pair is ignored (dsh rejects one without the other).
  assert.deepEqual(compactionConfig({ catalog, models, settings: { compaction: { summarization: { provider: 'openai' } } } }), {})
})
