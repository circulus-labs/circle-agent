import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_MODEL_REF, formatModelRef, parseModelRef } from '../dist/model-ref.js'

test('provider/model maps known short providers to their dsh route', () => {
  assert.deepEqual(parseModelRef('deepseek/deepseek-flash'), { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.deepEqual(parseModelRef(DEFAULT_MODEL_REF), { provider: 'openai', model: 'gpt-6-luna' })
})

test('unknown providers pass through as dsh route names', () => {
  assert.deepEqual(parseModelRef('openai/gpt-5'), { provider: 'openai', model: 'gpt-5' })
  assert.deepEqual(parseModelRef('deepseek-official/deepseek-v4-pro'), { provider: 'deepseek-official', model: 'deepseek-v4-pro' })
})

test('only the first slash separates provider from model', () => {
  assert.deepEqual(parseModelRef('openrouter/anthropic/claude-sonnet-4-5'), { provider: 'openrouter', model: 'anthropic/claude-sonnet-4-5' })
})

test('a bare model id takes the provider of its family', () => {
  assert.deepEqual(parseModelRef(' deepseek-flash '), { provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.deepEqual(parseModelRef('gpt-6-luna'), { provider: 'openai', model: 'gpt-6-luna' })
  assert.deepEqual(parseModelRef('o3'), { provider: 'openai', model: 'o3' })
  assert.deepEqual(parseModelRef('claude-sonnet-4-5'), { provider: 'anthropic', model: 'claude-sonnet-4-5' })
  assert.deepEqual(parseModelRef('gemini-2.5-flash'), { provider: 'google', model: 'gemini-2.5-flash' })
  assert.deepEqual(parseModelRef('grok-4'), { provider: 'xai', model: 'grok-4' })
})

test('a bare model id of no known family uses the default provider', () => {
  assert.deepEqual(parseModelRef('some-new-model'), { provider: 'openai', model: 'some-new-model' })
})

test('malformed references are rejected', () => {
  for (const bad of ['', '   ', '/deepseek-flash', 'deepseek/', ' / ']) assert.throws(() => parseModelRef(bad), /model reference/)
})

test('formatting round-trips through the alias', () => {
  assert.equal(formatModelRef({ provider: 'deepseek-official', model: 'deepseek-flash' }), 'deepseek/deepseek-flash')
  assert.equal(formatModelRef({ provider: 'openai', model: 'gpt-5' }), 'openai/gpt-5')
})
