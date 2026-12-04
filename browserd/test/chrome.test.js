// "我的 Chrome" end to end, minus the Circle app and home in the middle: a real Chrome with
// Circle's extension (circle-client/chrome-extension), its native host (a test stand-in that goes
// straight to browserd's admin socket), and browserd driving the Circle window through it.
// Needs Google Chrome (CIRCLE_TEST_CHROME) and the extension checkout next to this repo
// (CIRCLE_TEST_EXTENSION).
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { createDaemon } from '../lib/daemon.js'

const here = dirname(fileURLToPath(import.meta.url))
const CHROME = process.env.CIRCLE_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const EXTENSION = resolve(process.env.CIRCLE_TEST_EXTENSION ?? join(here, '../../../circle-client/chrome-extension'))
const EXTENSION_ID = 'cbhbclhopncdokmjakphflaojpiilaho'
const skip = !existsSync(CHROME) ? `no Chrome at ${CHROME}` : !existsSync(join(EXTENSION, 'manifest.json')) ? `no extension at ${EXTENSION}` : false

let dir, daemon, http, port, userChrome, userTab

function rpc(path) {
  const socket = connect(path)
  socket.setEncoding('utf8')
  let buffer = ''
  let next = 1
  const waiting = new Map()
  socket.on('data', chunk => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      waiting.get(message.id)?.(message)
    }
  })
  const call = (method, params = {}) =>
    new Promise(resolve => {
      const id = next++
      waiting.set(id, resolve)
      socket.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  return { call, close: () => socket.destroy() }
}

const ok = response => {
  assert.equal(response.error, undefined, `error: ${JSON.stringify(response.error)}`)
  return response.result
}

async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(r => setTimeout(r, 200))
  }
}

const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`

before(async () => {
  if (skip) return
  dir = mkdtempSync(join(tmpdir(), 'cbx-'))
  http = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/mine') return res.end(html('My own tab', '<p>The user is reading this.</p>'))
    res.end(html('Circle test', `<h1>Hello from the test site</h1><button onclick="document.querySelector('h1').textContent='Clicked in Chrome'">Show more</button>`))
  })
  await new Promise(r => http.listen(0, '127.0.0.1', r))
  port = http.address().port

  daemon = createDaemon({ dir: join(dir, 'browserd'), agentSocket: join(dir, 'a.sock'), adminSocket: join(dir, 'b.sock'), chromium, log: () => {} })
  await daemon.start()

  // The user's Chrome: its own profile, with the native host registered in it.
  const profile = join(dir, 'chrome')
  mkdirSync(join(profile, 'NativeMessagingHosts'), { recursive: true })
  const wrapper = join(dir, 'host.sh')
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'fixtures', 'native-host.mjs')}" "${join(dir, 'b.sock')}"\n`)
  chmodSync(wrapper, 0o755)
  writeFileSync(
    join(profile, 'NativeMessagingHosts', 'top.circulus.chrome_host.json'),
    JSON.stringify({ name: 'top.circulus.chrome_host', description: 'Circle (test)', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
  )
  userChrome = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME,
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  })
  userTab = userChrome.pages()[0] ?? (await userChrome.newPage())
  await userTab.goto(`http://127.0.0.1:${port}/mine`)
  const cdp = await userChrome.browser().newBrowserCDPSession()
  const { id } = await cdp.send('Extensions.loadUnpacked', { path: EXTENSION })
  assert.equal(id, EXTENSION_ID, 'the manifest key fixes the extension id')
})

after(async () => {
  if (skip) return
  await userChrome?.close().catch(() => {})
  await daemon?.stop()
  http?.close()
  rmSync(dir, { recursive: true, force: true })
})

test("the agent opens a page in the user's Chrome, reads it and clicks, in Circle's own window", { skip, timeout: 120_000 }, async () => {
  const admin = rpc(join(dir, 'b.sock'))
  const agent = rpc(join(dir, 'a.sock'))
  try {
    await until(async () => ok(await admin.call('provider.get')).chrome.connected, 'the extension to link')
    // Still on browserd's own browser until the user picks their Chrome.
    assert.equal(ok(await admin.call('provider.set', { provider: 'chrome' })).provider, 'chrome')

    const opened = ok(await agent.call('open', { url: `http://127.0.0.1:${port}/` }))
    assert.match(opened.text, /^\[In the user's own Chrome/)
    assert.match(opened.text, /Hello from the test site/)
    const ref = /button "Show more" \[ref=(\w+)\]/.exec(opened.text)?.[1]
    assert.ok(ref, `a ref for the button in:\n${opened.text}`)

    const clicked = ok(await agent.call('click', { ref }))
    assert.match(clicked.text, /Clicked in Chrome/)
    assert.equal(ok(await agent.call('status')).provider, 'chrome')

    // The page really is in the user's Chrome, in another window; their own tab was left alone.
    const circlePage = await until(() => userChrome.pages().find(p => p.url() === `http://127.0.0.1:${port}/`), 'the Circle tab')
    assert.equal(await circlePage.textContent('h1'), 'Clicked in Chrome')
    assert.equal(userTab.url(), `http://127.0.0.1:${port}/mine`)
    const tabs = ok(await agent.call('tabs', { action: 'list' })).text
    assert.doesNotMatch(tabs, /\/mine/, 'the agent cannot see the user\'s own tab')

    // Back to browserd's own browser: Circle lets go of the user's Chrome, the window stays.
    ok(await admin.call('provider.set', { provider: 'own' }))
    assert.ok(userChrome.pages().some(p => p.url() === `http://127.0.0.1:${port}/`))
  } finally {
    admin.close()
    agent.close()
  }
})

test('with "我的 Chrome" chosen and no Chrome linked, the agent is told, not switched', { skip, timeout: 60_000 }, async () => {
  const admin = rpc(join(dir, 'b.sock'))
  const agent = rpc(join(dir, 'a.sock'))
  try {
    ok(await admin.call('provider.set', { provider: 'chrome' }))
    await userChrome.close()
    userChrome = undefined
    await until(async () => !ok(await admin.call('provider.get')).chrome.connected, 'the link to close')
    const response = await agent.call('open', { url: `http://127.0.0.1:${port}/` })
    assert.equal(response.error?.code, 'chrome_unavailable')
  } finally {
    admin.close()
    agent.close()
  }
})
