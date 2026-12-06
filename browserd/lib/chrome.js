// The user's own Chrome as the agent's browser ("我的 Chrome", circle-docs/chrome-extension.md).
//
// Circle's Chrome extension relays CDP for the tabs in its Circle window, over a link that reaches
// browserd as one admin-socket connection (`link.attach`): the extension, through the native host,
// the Circle app and the home server. Playwright only speaks CDP over a WebSocket, so a loopback
// WebSocket on a random port and path stands in for the browser, for as long as the agent uses it;
// its frames go to and from the link as { type: 'cdp', message }.
//
// Everything above the CDP level is the same session as with browserd's own Chromium (session.js):
// ARIA snapshots and refs, the write rules, credentials by handle, redaction. Cookies are never read
// or stored here, and closing only lets go: the Circle window stays in the user's Chrome.
import { randomBytes } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { createSession } from './session.js'

/**
 * A loopback CDP endpoint whose frames go to `send` (as link frames); `deliver` takes the
 * extension's frames. One client: the Playwright connection made right after.
 */
export async function createCdpBridge(send, { log = () => {} } = {}) {
  const path = `/${randomBytes(16).toString('hex')}`
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path, maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  let client
  server.on('connection', ws => {
    if (client) return ws.close(1008, 'one client only')
    client = ws
    ws.on('message', data => {
      let message
      try {
        message = JSON.parse(String(data))
      } catch {
        return
      }
      send({ type: 'cdp', message })
    })
    ws.on('close', () => {
      if (client === ws) client = undefined
    })
  })
  const { port } = server.address()
  return {
    endpoint: `ws://127.0.0.1:${port}${path}`,
    deliver(message) {
      if (client?.readyState === 1) client.send(JSON.stringify(message))
      else log('a CDP frame arrived with no client')
    },
    close: () =>
      new Promise(resolve => {
        client?.terminate()
        server.close(() => resolve())
      }),
  }
}

/**
 * Opens a session in the user's Chrome over `link` ({ send(frame), onFrame(handler) }).
 * `onGone` runs once if the link or Playwright's connection goes away underneath.
 */
export async function connectChrome({ chromium, link, actionTimeout, uploadRoots, redact, onPage, onGone, log = () => {} }) {
  const bridge = await createCdpBridge(frame => link.send(frame), { log })
  const stop = link.onFrame(frame => frame?.type === 'cdp' && bridge.deliver(frame.message))
  let browser
  try {
    browser = await chromium.connectOverCDP(bridge.endpoint, { timeout: 30_000 })
  } catch (error) {
    stop()
    await bridge.close()
    throw error
  }
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    stop()
    // Detach from every Circle tab: Chrome's "debugging" bar goes away; the window stays.
    link.send({ type: 'release' })
    await browser.close().catch(() => {})
    await bridge.close()
  }
  browser.on('disconnected', () => {
    if (!closing) {
      void shutdown()
      onGone?.()
    }
  })
  const context = browser.contexts()[0]
  if (!context) {
    await shutdown()
    throw new Error('the Chrome link has no browser context')
  }
  const page = context.pages()[0] ?? (await context.newPage())
  return createSession({ context, page, actionTimeout, uploadRoots, redact, onPage, shutdown })
}
