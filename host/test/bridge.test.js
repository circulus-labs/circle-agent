// agent-host against a fake runtime: auth, id remapping, initialize caching, replay of
// questions and notifications across gateway reconnects, and restart after a crash.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { AgentHost, attachmentName } from '../dist/bridge.js'

const FAKE = fileURLToPath(new URL('./fake-runtime.mjs', import.meta.url))
const TOKEN = 'test-token'

async function startHost({ cwd = process.cwd() } = {}) {
  const host = new AgentHost({ command: [process.execPath, FAKE], cwd, token: TOKEN, host: '127.0.0.1', port: 0, restartDelayMs: 50 })
  const url = await host.start()
  await until(() => host.status().runtime === 'running')
  return { host, ws: url.replace('http', 'ws') + '/v1/dsh', http: url }
}

async function until(check, timeoutMs = 5000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 10))
  }
}

function connect(url, token = TOKEN) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } })
  const inbox = []
  const waiters = []
  ws.on('message', data => {
    const frame = JSON.parse(data.toString())
    inbox.push(frame)
    for (const w of [...waiters]) if (w.match(frame)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(frame) }
  })
  const next = (match, timeoutMs = 5000) => {
    const found = inbox.find(match)
    if (found) { inbox.splice(inbox.indexOf(found), 1); return Promise.resolve(found) }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout; inbox ${JSON.stringify(inbox)}`)), timeoutMs)
      waiters.push({ match, resolve: f => { clearTimeout(timer); inbox.splice(inbox.indexOf(f), 1); resolve(f) } })
    })
  }
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  const call = async (id, method, params) => {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    return next(f => f.id === id && f.method === undefined)
  }
  const closed = () => new Promise(resolve => { if (ws.readyState === ws.CLOSED) resolve(); else ws.once('close', resolve) })
  return { ws, inbox, next, opened, call, closed }
}

test('auth, health, and id remapping across connections', async () => {
  const { host, ws, http } = await startHost()
  try {
    await assert.rejects(connect(ws, 'wrong').opened)
    const health = await (await fetch(`${http}/healthz`)).json()
    assert.equal(health.runtime, 'running')

    const a = connect(ws)
    await a.opened
    const echoed = await a.call(1, 'echo', { hello: 'a' })
    assert.deepEqual(echoed.result, { hello: 'a' })
    a.ws.close()
    await a.closed()

    const b = connect(ws)
    await b.opened
    const echoedB = await b.call(1, 'echo', { hello: 'b' }) // same id as before is fine
    assert.deepEqual(echoedB.result, { hello: 'b' })
    b.ws.close()
  } finally {
    await host.stop()
  }
})

test('initialize reaches the runtime once; later connections get the cached result', async () => {
  const { host, ws } = await startHost()
  try {
    const params = { cwd: '/workspace', provider: 'p', model: 'm' }
    const a = connect(ws)
    await a.opened
    const first = await a.call('i1', 'initialize', params)
    a.ws.close()
    await a.closed()

    const b = connect(ws)
    await b.opened
    const second = await b.call('i2', 'initialize', params)
    assert.deepEqual(second.result, first.result)
    const different = await b.call('i3', 'initialize', { ...params, model: 'other' })
    assert.equal(different.error.code, -32002)
    const stats = await b.call('s', 'stats')
    assert.equal(stats.result.initializeCalls, 1)
    b.ws.close()
  } finally {
    await host.stop()
  }
})

test('a newer connection replaces the older one and inherits open questions and missed notifications', async () => {
  const { host, ws } = await startHost()
  try {
    const a = connect(ws)
    await a.opened
    a.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ask', params: { question: 'which?' } }))
    const question = await a.next(f => f.method === 'user-question/ask')
    await a.call(8, 'notify-later', { ms: 100, n: 42 })
    a.ws.close()
    await a.closed()
    await until(() => host.status().backlog === 1)

    const b = connect(ws)
    await b.opened
    const tick = await b.next(f => f.method === 'tick')
    assert.equal(tick.params.n, 42)
    const again = await b.next(f => f.method === 'user-question/ask')
    assert.equal(again.id, question.id)
    b.ws.send(JSON.stringify({ jsonrpc: '2.0', id: again.id, result: { answers: [] } }))
    await until(() => host.status().pendingRuntimeRequests === 0)

    // A third connection takes over; the second is closed with 4000.
    const c = connect(ws)
    await c.opened
    await new Promise(resolve => b.ws.once('close', code => { assert.equal(code, 4000); resolve() }))
    c.ws.close()
  } finally {
    await host.stop()
  }
})

test('the runtime is restarted after a crash and must be initialized again', async () => {
  const { host, ws } = await startHost()
  try {
    const a = connect(ws)
    await a.opened
    const params = { cwd: '/w', provider: 'p', model: 'm' }
    const first = await a.call(1, 'initialize', params)
    const pendingEcho = a.call(2, 'crash')
    await a.next(f => f.method === 'circle/runtime.exited')
    const failed = await pendingEcho
    assert.equal(failed.error.code, -32001)
    // The first boot's notice was kept while nobody was connected; wait for the restart's.
    await a.next(f => f.method === 'circle/runtime.started' && f.params.restarts === 1)
    const second = await a.call(3, 'initialize', params)
    assert.notEqual(second.result.pid, first.result.pid)
    assert.equal(host.status().restarts, 1)
    a.ws.close()
  } finally {
    await host.stop()
  }
})

test('circle/runtime.restart stops the runtime and starts it again without backoff', async () => {
  const { host, ws } = await startHost()
  try {
    const a = connect(ws)
    await a.opened
    const before = await a.call(1, 'stats')
    const restarted = await a.call(2, 'circle/runtime.restart')
    assert.deepEqual(restarted.result, {})
    const exited = await a.next(f => f.method === 'circle/runtime.exited')
    assert.equal(exited.params.requested, true)
    await a.next(f => f.method === 'circle/runtime.started' && f.params.restarts === 1)
    const after = await a.call(3, 'stats')
    assert.notEqual(after.result.pid, before.result.pid)
    a.ws.close()
  } finally {
    await host.stop()
  }
})

test('circle/attachment.save writes the file read-only into the workspace', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'circle-host-'))
  const { host, ws } = await startHost({ cwd: workspace })
  try {
    const c = connect(ws)
    await c.opened
    const bytes = Buffer.from('%PDF-1.7 hello')
    const saved = await c.call(1, 'circle/attachment.save', { id: 'att_1', name: '../报告 v2.pdf', data: bytes.toString('base64') })
    assert.equal(saved.result.path, join(workspace, 'attachments', 'att_1', '报告 v2.pdf'))
    assert.deepEqual(readFileSync(saved.result.path), bytes)
    assert.equal(statSync(saved.result.path).mode & 0o777, 0o444)

    // A retry answers the same path; a bad id is refused.
    const again = await c.call(2, 'circle/attachment.save', { id: 'att_1', name: '../报告 v2.pdf', data: bytes.toString('base64') })
    assert.equal(again.result.path, saved.result.path)
    const bad = await c.call(3, 'circle/attachment.save', { id: '../escape', name: 'x', data: '' })
    assert.equal(bad.error.code, -32602)

    assert.deepEqual(['', '.', '..', 'a/b\\c.txt', 'x\u0007y', 'f.part'].map(attachmentName), ['file', 'file', 'file', 'c.txt', 'xy', 'f_part'])
    c.ws.close()
  } finally {
    await host.stop()
    rmSync(workspace, { recursive: true, force: true })
  }
})
