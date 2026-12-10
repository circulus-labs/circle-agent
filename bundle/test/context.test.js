import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectStale, refetched, argumentHint, contextSettings, estimateTokens, stubText, surfaceResults, apply, SUBAGENT_DENY } from '../lib/context.js'

const r = (seq, turn, chars, extra = {}) => ({ seq, turn, chars, name: 'web_fetch', rich: false, stub: false, ...extra })

test('earlier turns are cleared whole; a turn under its budget keeps everything', () => {
  const results = [r(1, 1, 5000), r(2, 1, 9000), r(3, 2, 8000), r(4, 2, 8000), r(5, 2, 8000)]
  assert.deepEqual(selectStale(results, 2, { turnBudgetTokens: 50_000 }), [1, 2])
})

test('a turn over its budget drops to half, newest kept', () => {
  // budget 10K tokens = 40K chars; 6 × 10K chars is over; keep newest up to 20K chars.
  const results = [1, 2, 3, 4, 5, 6].map(i => r(i, 3, 10_000))
  assert.deepEqual(selectStale(results, 3, { turnBudgetTokens: 10_000 }), [1, 2, 3, 4])
  // The two newest always stay, even when they alone pass half the budget.
  const huge = [r(1, 3, 30_000), r(2, 3, 30_000), r(3, 3, 30_000)]
  assert.deepEqual(selectStale(huge, 3, { turnBudgetTokens: 10_000 }), [1])
})

test('budget 0 or a suspended turn clears only earlier turns', () => {
  const results = [r(1, 1, 5000), ...[2, 3, 4, 5].map(i => r(i, 2, 50_000))]
  assert.deepEqual(selectStale(results, 2, { turnBudgetTokens: 0 }), [1])
  assert.deepEqual(selectStale(results, 2, { turnBudgetTokens: 1000, suspended: true }), [1])
})

test('fetching a cleared output again is noticed', () => {
  const a = { name: 'web_fetch', args: '{"url":"u"}' }
  assert.equal(refetched([r(1, 2, 0, { ...a, stub: true }), r(2, 2, 5000, a)], 2), true)
  assert.equal(refetched([r(1, 2, 0, { ...a, stub: true }), r(2, 2, 5000, { ...a, args: '{"url":"v"}' })], 2), false)
  assert.equal(refetched([r(1, 1, 0, { ...a, stub: true }), r(2, 2, 5000, a)], 2), false)
})

test('user answers, reports, images, stubs and tiny outputs stay', () => {
  const results = [
    r(1, 1, 5000, { name: 'ask_user_question' }),
    r(2, 1, 5000, { name: 'subagent' }),
    r(3, 1, 5000, { rich: true }),
    r(4, 1, 5000, { stub: true }),
    r(5, 1, 100),
    r(6, 1, 5000),
  ]
  assert.deepEqual(selectStale(results, 2), [6])
})

test('argument hints name the URL, path or query', () => {
  assert.equal(argumentHint('{"url":"https://example.com/a"}'), 'url: https://example.com/a')
  assert.equal(argumentHint({ queries: ['a', 'b'] }), 'queries: a, b')
  assert.match(argumentHint('{"x":1}'), /x/)
  assert.ok(stubText('web_fetch', 'url: u', 123).startsWith('[Output of web_fetch (url: u) removed'))
})

test('settings defaults and overrides', () => {
  const d = contextSettings({})
  assert.equal(d.trimResults, true)
  assert.equal(d.turnBudgetTokens, 50_000)
  assert.equal(d.slimSubagents, true)
  const s = contextSettings({ context: { persona: ' 你是小助手 ', sections: { 'circle-gmail:guide': false, x: true }, tools: { disabled: ['workflow'] }, toolResults: { enabled: false, turnBudgetTokens: 0 } } })
  assert.equal(s.persona, '你是小助手')
  assert.deepEqual([...s.disabledSections], ['circle-gmail:guide'])
  assert.deepEqual([...s.disabledTools], ['workflow'])
  assert.equal(s.trimResults, false)
  assert.equal(s.turnBudgetTokens, 0)
})

test('token estimate counts CJK per character', () => {
  assert.equal(estimateTokens('abcdefg'), 2)
  assert.equal(estimateTokens('你好'), 2)
})

// A minimal session with dsh's surface semantics: append adds a node, replace swaps one.
function fakeSession() {
  const events = []
  const nodes = []
  const session = {
    header: { delegationDepth: 0 },
    surface: { get nodes() { return nodes } },
    eventAt: seq => events[seq],
    ownEvents: () => events,
    append(type, data, opts = {}) {
      const seq = events.length
      events.push({ type, seq, data })
      if (opts.surfaceOp?.op === 'replace') nodes[nodes.indexOf(opts.surfaceOp.startSeq)] = seq
      else if (['assistant/message', 'tool/result', 'user/message'].includes(type)) nodes.push(seq)
      return { seq }
    },
  }
  return session
}

function fakeCtx(settings) {
  const handlers = {}
  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {} }),
    on: (name, fn) => ((handlers[name] ??= []).push(fn)),
    get: name => (name === 'commands' ? { register() {} } : undefined),
    systemPrompt: { section() {} },
    tools: { definitions: () => [], schemas: () => [] },
    agents: { list: () => [] },
  }
  // Like cordis: a service that was not injected cannot be read off ctx.
  const injected = new Set(['logger', 'on', 'get', 'systemPrompt', 'tools', 'agents'])
  const strict = new Proxy(ctx, { get: (t, k) => { if (typeof k === 'string' && !injected.has(k)) throw new Error(`cannot get property "${k}" without inject`); return t[k] } })
  apply(strict, { settings: { context: settings }, reportFile: '/dev/null', env: {} })
  return handlers
}

test('pre-step replaces stale outputs in place and keeps the log', async () => {
  const handlers = fakeCtx({})
  const session = fakeSession()
  const big = 'x'.repeat(6000)
  const turn = n => { session.append('turn/start', { turn: n }); handlers['session/event'][0](session, { type: 'turn/start', data: { turn: n } }) }
  turn(1)
  session.append('user/message', { content: [{ type: 'text', text: 'hi' }] })
  for (let i = 0; i < 2; i++) {
    session.append('assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: `c${i}`, name: 'web_fetch', arguments: `{"url":"https://e.com/${i}"}` }] } })
    session.append('tool/result', { turn: 1, message: { role: 'tool', source: { kind: 'tool', callId: `c${i}` }, toolCallId: `c${i}`, content: [{ type: 'text', text: big }] } })
  }
  turn(2)
  let called = false
  await handlers['agent/pre-step'][0]({ agent: { session }, signal: undefined }, () => { called = true })
  assert.ok(called)
  const results = surfaceResults(session)
  assert.equal(results.length, 2)
  assert.ok(results.every(x => x.stub))
  assert.match(results[0].message.content[0].text, /web_fetch \(url: https:\/\/e.com\/0\) removed from context after use: 6000 characters/)
  assert.equal(session.ownEvents().filter(e => e.type === 'compaction/prune').length, 2)
  // A second pass changes nothing.
  const before = session.ownEvents().length
  await handlers['agent/pre-step'][0]({ agent: { session } }, () => {})
  assert.equal(session.ownEvents().length, before)
})

test('subagents lose the tools that act for the user', () => {
  assert.ok(SUBAGENT_DENY.includes('gmail_send'))
  assert.ok(!SUBAGENT_DENY.includes('feeds_post'))
  assert.ok(!SUBAGENT_DENY.includes('web_fetch'))
})

test('a Chinese page counts by its tokens, not its length', () => {
  // 30K CJK characters: about 30K tokens, though only 7.5K by the old 4-characters rule.
  const page = '字'.repeat(30_000)
  const results = [1, 2, 3].map(seq => ({ seq, turn: 1, name: 'browser_open', chars: page.length, tokens: estimateTokens(page) }))
  assert.deepEqual(selectStale(results, 1, { turnBudgetTokens: 50_000 }), [1])
})
