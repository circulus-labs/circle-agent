// agent-host in dial-out mode against a fake gateway: the host connects with its credential,
// says hello, keeps questions and notifications across reconnects, backs off after 401 and
// after being replaced (4000), and can turn its listening endpoint off.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'
import { AgentHost } from '../dist/bridge.js'

const FAKE = fileURLToPath(new URL('./fake-runtime.mjs', import.meta.url))
const TOKEN = 'test-agent-credential'

async function until(check, timeoutMs = 5000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 10))
  }
}

/** A stand-in gateway agent endpoint. `reject(n)` makes the next n handshakes fail with 401. */
async function fakeGateway() {
  const connections = []
  const times = []
  let rejectNext = 0
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    path: '/v1/agent',
    verifyClient: (info, done) => {
      times.push(Date.now())
      if (rejectNext > 0) { rejectNext -= 1; return done(false, 401) }
      done(info.req.headers.authorization === `Bearer ${TOKEN}`, 401)
    },
  })
  await new Promise(resolve => wss.once('listening', resolve))
  wss.on('connection', ws => connections.push(wrap(ws)))
  return {
    url: `ws://127.0.0.1:${wss.address().port}/v1/agent`,
    connections,
    times,
    reject: n => { rejectNext = n },
    close: () => new Promise(resolve => { for (const c of wss.clients) c.terminate(); wss.close(resolve) }),
  }
}

function wrap(ws) {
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
  const call = (id, method, params) => {
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    return next(f => f.id === id && f.method === undefined)
  }
  return { ws, inbox, next, call }
}

async function startHost(gatewayUrl, extra = {}) {
  const host = new AgentHost({
    command: [process.execPath, FAKE],
    cwd: process.cwd(),
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    restartDelayMs: 50,
    gatewayUrl,
    listenGateway: false,
    dialDelayMs: { initial: 20, max: 200 },
    keepaliveMs: 0,
    version: '9.9.9',
    ...extra,
  })
  const url = await host.start()
  return { host, http: url }
}

test('dials the gateway with its credential, says hello, and survives a dropped connection', async () => {
  const gw = await fakeGateway()
  const { host, http } = await startHost(gw.url)
  try {
    await until(() => gw.connections.length === 1)
    const a = gw.connections[0]
    const hello = await a.next(f => f.method === 'circle/agent.hello')
    assert.equal(hello.params.protocol, 2)
    assert.equal(hello.params.host.version, '9.9.9')

    const echoed = await a.call(1, 'echo', { via: 'dial' })
    assert.deepEqual(echoed.result, { via: 'dial' })

    // An open question and a notification produced while the gateway is away both reach the next connection.
    a.ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ask', params: { question: 'which?' } }))
    const question = await a.next(f => f.method === 'user-question/ask')
    await a.call(3, 'notify-later', { ms: 150, n: 7 })
    a.ws.terminate() // e.g. the gateway restarts

    await until(() => gw.connections.length === 2)
    const b = gw.connections[1]
    await b.next(f => f.method === 'circle/agent.hello')
    const tick = await b.next(f => f.method === 'tick')
    assert.equal(tick.params.n, 7)
    const again = await b.next(f => f.method === 'user-question/ask')
    assert.equal(again.id, question.id)
    b.ws.send(JSON.stringify({ jsonrpc: '2.0', id: again.id, result: { answers: [] } }))
    await until(() => host.status().pendingRuntimeRequests === 0)

    const health = await (await fetch(`${http}/healthz`)).json()
    assert.equal(health.gatewayMode, 'dial')
    assert.equal(health.gatewayConnected, true)
  } finally {
    await host.stop()
    await gw.close()
  }
})

test('keeps retrying after the gateway rejects the credential', async () => {
  const gw = await fakeGateway()
  gw.reject(2)
  const { host } = await startHost(gw.url)
  try {
    await until(() => host.status().lastDialError?.includes('401'))
    await until(() => gw.connections.length === 1, 3000)
    assert.equal(gw.times.length, 3)
    assert.equal(host.status().lastDialError, undefined)
  } finally {
    await host.stop()
    await gw.close()
  }
})

test('waits longer before redialing after being replaced (4000)', async () => {
  const gw = await fakeGateway()
  const { host } = await startHost(gw.url, { replacedDelayMs: 400 })
  try {
    await until(() => gw.connections.length === 1)
    const closedAt = Date.now()
    gw.connections[0].ws.close(4000, 'replaced')
    await until(() => gw.connections.length === 2, 3000)
    assert.ok(gw.times.at(-1) - closedAt >= 380, `redialed after ${gw.times.at(-1) - closedAt} ms`)
  } finally {
    await host.stop()
    await gw.close()
  }
})

test('with listening turned off, /v1/dsh is refused but /healthz still answers', async () => {
  const gw = await fakeGateway()
  const { host, http } = await startHost(gw.url)
  try {
    const ws = new WebSocket(http.replace('http', 'ws') + '/v1/dsh', { headers: { authorization: `Bearer ${TOKEN}` } })
    await assert.rejects(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) }))
    await until(() => host.status().runtime === 'running')
    const res = await fetch(`${http}/healthz`)
    assert.equal(res.status, 200)
  } finally {
    await host.stop()
    await gw.close()
  }
})

test('stop() ends the dial loop', async () => {
  const gw = await fakeGateway()
  const { host } = await startHost(gw.url)
  await until(() => gw.connections.length === 1)
  await host.stop()
  const count = gw.times.length
  await new Promise(r => setTimeout(r, 300))
  assert.equal(gw.times.length, count)
  await gw.close()
})
