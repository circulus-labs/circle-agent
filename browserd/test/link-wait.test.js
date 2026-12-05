// "我的 Chrome" with the link briefly gone: a browser call waits for Chrome to link again (the
// extension retries every minute) instead of failing, and fails clearly if it never comes back.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDaemon } from '../lib/daemon.js'

function call(path, method, params = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('error', reject)
    socket.on('data', chunk => {
      buffer += chunk
      const i = buffer.indexOf('\n')
      if (i < 0) return
      socket.destroy()
      resolve(JSON.parse(buffer.slice(0, i)))
    })
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`))
  })
}

async function withDaemon(linkWaitMs, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'cbl-'))
  const reached = []
  // Stands in for Playwright: reaching connectOverCDP means the call went on to the user's Chrome.
  const chromium = { connectOverCDP: async endpoint => { reached.push(endpoint); throw new Error('fake chromium stops here') } }
  const daemon = createDaemon({ dir: join(dir, 'b'), agentSocket: join(dir, 'a.sock'), adminSocket: join(dir, 'm.sock'), chromium, linkWaitMs, log: () => {} })
  await daemon.start()
  try {
    assert.equal((await call(join(dir, 'm.sock'), 'provider.set', { provider: 'chrome' })).error, undefined)
    await fn({ agent: join(dir, 'a.sock'), admin: join(dir, 'm.sock'), reached })
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a call waits for Chrome to link again, then goes on', async () => {
  await withDaemon(10_000, async ({ agent, admin, reached }) => {
    const started = Date.now()
    const opening = call(agent, 'open', { url: 'https://example.com' })
    await new Promise(r => setTimeout(r, 300))
    assert.equal(reached.length, 0)
    const link = connect(admin)
    link.on('connect', () => link.write(`${JSON.stringify({ id: 1, method: 'link.attach', params: { hello: { product: 'Chrome/test' } } })}\n`))
    const response = await opening
    link.destroy()
    assert.equal(reached.length, 1, 'went on to the linked Chrome')
    assert.notEqual(response.error?.code, 'chrome_unavailable')
    assert.ok(Date.now() - started < 5_000)
  })
})

test('a link that does not come back is reported, not blamed on subagents', async () => {
  await withDaemon(300, async ({ agent, reached }) => {
    const started = Date.now()
    const response = await call(agent, 'open', { url: 'https://example.com' })
    assert.ok(Date.now() - started >= 280)
    assert.equal(response.error?.code, 'chrome_unavailable')
    assert.match(response.error.message, /not about subagents/)
    assert.equal(reached.length, 0)
  })
})
