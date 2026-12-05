// browserd: the agent's browser and the user's site credentials, in a process the model's tools
// cannot read (it runs as its own system user; see circle-docs/browser-secrets.md).
//
// Two local sockets, newline-delimited JSON ({ id, method, params } -> { id, result | error }):
//   agent socket  for @circle/dsh-browser in dsh: browser actions and credential *handles*.
//                 No way to run page JavaScript, read cookies or read a credential's value.
//   admin socket  for the home server only (mode 600): manage credentials, watch the browser.
//                 `view.subscribe` turns the connection into a stream of { event } frames; the
//                 same connection then takes the user's input (`view.input`, `view.control`).
//
// The browser is either browserd's own Chromium (provider "own") or the user's own Chrome
// (provider "chrome"), reached through Circle's Chrome extension over a link the home server opens
// with `link.attach` (see lib/chrome.js and circle-docs/chrome-extension.md). The agent's tools and
// browserd's rules are the same for both.
//
// The user can take the browser over from the live view (to log in past a captcha, say). While
// they have it, the agent's page actions are refused with code `user_control`; reading the page
// still works. Control goes back to the agent when the user hands it back, stops touching the
// browser for a while, or closes the view.
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { connectChrome } from './chrome.js'
import { ApprovalNeeded, openBrowser } from './session.js'
import { FIELDS, SecretError, SecretStore, originMatches } from './secrets.js'
import { applyInput, InputError, parseInput } from './takeover.js'

const IDLE_MS = 15 * 60_000
const MAX_LINE = 1024 * 1024
/** A link frame can carry a screenshot or a large page's accessibility tree. */
const MAX_LINK_LINE = 64 * 1024 * 1024
/** How long the user's answer to "use this login?" stands: the token, then the grant it buys. */
const SECRET_TOKEN_MS = 5 * 60_000
const SECRET_GRANT_MS = 5 * 60_000
/** The user's control lapses after this long without input from them. */
const CONTROL_IDLE_MS = 3 * 60_000
/**
 * How long a browser call waits for the user's Chrome to link again. The extension's link drops
 * now and then (Chrome restarts its service worker, the app restarts) and the extension tries again
 * every minute, so a scheduled task should not fail in the gap.
 */
const LINK_WAIT_MS = 75_000
/** Agent methods that only read: allowed while the user has the browser. */
const READ_ONLY = new Set(['status', 'snapshot', 'screenshot', 'secrets.list'])

const PROVIDERS = new Set(['own', 'chrome'])
/** Said first in what the agent reads from the user's Chrome. */
const IN_CHROME = "[In the user's own Chrome, where they are signed in as themselves. Circle's window only.]\n"

class ChromeUnavailable extends Error {
  constructor() {
    super(
      "The user set Circle's browser to their own Chrome (我的 Chrome), and Chrome has not been connected to Circle for over a minute (Chrome is closed, or the Circle extension is off). This is not about subagents: every agent uses the same browser. Tell the user Chrome needs to be open with the Circle extension connected (设置 → 浏览器 in Circle); do not try another browser.",
    )
  }
}

class UserControl extends Error {
  constructor() {
    super(
      'The user is using the browser right now (they took it over in Circle\'s 浏览器 panel). Do not act on the page until they hand it back: wait, or ask them in the chat. You can still read the page with browser_snapshot.',
    )
  }
}

export function createDaemon({
  dir,
  keyFile,
  agentSocket,
  adminSocket,
  chromium,
  headless = true,
  channel,
  executablePath,
  uploadRoots = [],
  idleMs = IDLE_MS,
  controlIdleMs = CONTROL_IDLE_MS,
  linkWaitMs = LINK_WAIT_MS,
  log = () => {},
}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const secrets = new SecretStore(join(dir, 'secrets.json'), { ...(keyFile ? { keyFile } : {}), log })
  const redact = text => secrets.redact(text)
  let session
  let opening
  let idleTimer
  let queue = Promise.resolve()
  const viewers = new Set()
  let cast // { page, cdp }
  const servers = []
  const connections = new Set()
  let control // { since, timer }: the user has the browser
  let inputQueue = Promise.resolve()
  const providerFile = join(dir, 'provider.json')
  let provider = readProvider()
  /** The user's Chrome, while its extension is linked: { socket, hello, send, onFrame }. */
  let link
  /** Calls waiting for Chrome to link again. */
  const linkWaiters = new Set()
  let sessionProvider // which provider `session` came from

  /** Resolves when Chrome is linked, or after `ms` (the caller checks `link`). */
  function linked(ms) {
    if (link || ms <= 0) return Promise.resolve()
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer)
        linkWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      timer.unref?.()
      linkWaiters.add(done)
    })
  }

  function readProvider() {
    try {
      const value = JSON.parse(readFileSync(providerFile, 'utf8')).provider
      return PROVIDERS.has(value) ? value : 'own'
    } catch {
      return 'own'
    }
  }

  const providerInfo = () => ({
    provider,
    chrome: link ? { connected: true, product: String(link.hello?.product ?? ''), extension: String(link.hello?.version ?? '') } : { connected: false },
  })

  // ------------------------------------------------------------------ browser

  async function browser() {
    touch()
    if (session && sessionProvider === provider) return session
    if (session) await closeBrowser(`switched to ${provider}`)
    if (provider === 'chrome' && !link) {
      log("waiting for the user's Chrome to link")
      await linked(linkWaitMs)
      if (provider === 'chrome' && !link) throw new ChromeUnavailable()
      if (session && sessionProvider === provider) return session
    }
    const from = provider
    opening ??= (
      from === 'chrome'
        ? connectChrome({
            chromium,
            link,
            uploadRoots,
            redact,
            onPage: () => void recast(),
            onGone: () => void closeBrowser('the Chrome link went away'),
            log,
          })
        : openBrowser({ chromium, profileDir: join(dir, 'profile'), headless, channel, executablePath, uploadRoots, redact, onPage: () => void recast() })
    )
      .then(opened => {
        session = opened
        sessionProvider = from
        log(from === 'chrome' ? "using the user's Chrome" : 'browser started')
        void recast()
        return opened
      })
      .finally(() => {
        opening = undefined
      })
    return opening
  }

  function touch() {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (viewers.size > 0) return touch()
      void closeBrowser('idle')
    }, idleMs)
    idleTimer.unref?.()
  }

  async function closeBrowser(reason) {
    const open = session
    session = undefined
    await stopCast()
    if (open) {
      await open.close()
      log(`browser closed (${reason})`)
    }
    broadcast({ event: 'idle' })
  }

  /** One action at a time: the session is not built for concurrent use. */
  function serial(fn) {
    const run = queue.then(fn, fn)
    queue = run.catch(() => {})
    return run
  }

  // ------------------------------------------------------------------ live view

  function broadcast(message) {
    const line = `${JSON.stringify(message)}\n`
    for (const socket of viewers) socket.write(line)
  }

  async function stopCast() {
    const current = cast
    cast = undefined
    if (current) await current.cdp.detach().catch(() => {})
  }

  /** Streams the page the agent works in, while someone watches. */
  async function recast() {
    if (viewers.size === 0 || !session) return stopCast()
    const page = session.activePage()
    if (!page) return stopCast()
    if (cast?.page === page) return
    await stopCast()
    try {
      const cdp = await page.context().newCDPSession(page)
      cast = { page, cdp }
      cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
        if (cast?.cdp !== cdp) return
        broadcast({ event: 'frame', mime: 'image/jpeg', data, url: page.url() })
        cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
      })
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 900, everyNthFrame: 1 })
      // A still page sends no frames: start with one.
      const shot = await page.screenshot({ type: 'jpeg', quality: 55 }).catch(() => undefined)
      if (shot && cast?.cdp === cdp) broadcast({ event: 'frame', mime: 'image/jpeg', data: shot.toString('base64'), url: page.url() })
    } catch (error) {
      log(`live view failed: ${error.message}`)
    }
  }

  // ------------------------------------------------------------------ the user's control

  const controlEvent = () => ({ event: 'control', by: control ? 'user' : 'agent' })

  function takeControl() {
    if (control) {
      control.timer.refresh()
      return
    }
    control = { since: Date.now(), timer: setTimeout(() => releaseControl('idle'), controlIdleMs) }
    control.timer.unref?.()
    log('the user took the browser over')
    broadcast(controlEvent())
  }

  function releaseControl(reason) {
    if (!control) return
    clearTimeout(control.timer)
    control = undefined
    log(`the browser is back with the agent (${reason})`)
    broadcast(controlEvent())
  }

  /** One input from the user's live view, in order with their others. */
  function userInput(params) {
    const input = parseInput(params)
    takeControl()
    touch()
    const run = inputQueue.then(async () => {
      const s = await browser()
      let page = s.activePage()
      if (!page) {
        if (!(input.type === 'nav' && input.action === 'open')) throw new InputError('no page is open: type an address first')
        await s.open(input.url)
        return
      }
      await applyInput(page, input)
    })
    inputQueue = run.catch(() => {})
    return run.then(() => ({ ok: true }))
  }

  // ------------------------------------------------------------------ methods

  const text = value => ({ text: redact(String(value)) })
  /** Page text, marked when it comes from the user's own Chrome. */
  const pageText = value => ({ text: (sessionProvider === 'chrome' && session ? IN_CHROME : '') + redact(String(value)) })

  /** What the model may know about a credential: never the value, nor a hint of it. */
  const handle = info => ({
    id: info.id,
    name: info.name,
    origins: info.origins,
    hasUsername: Boolean(info.username),
    hasTotp: info.hasTotp,
    policy: info.policy,
    ...(info.temporary ? { temporary: true } : {}),
  })

  // Credentials set to "ask": the user approves using one on a site, which then holds for a few
  // minutes (a login types two or three fields).
  const secretTokens = new Map() // token -> { key, expires }
  const secretGrants = new Map() // "id origin" -> expires
  function authorizeSecret(info, origin, token) {
    if (info.policy !== 'ask') return
    const now = Date.now()
    const key = `${info.id} ${origin}`
    for (const [k, v] of secretTokens) if (v.expires < now) secretTokens.delete(k)
    if ((secretGrants.get(key) ?? 0) > now) return
    const pending = token ? secretTokens.get(token) : undefined
    if (pending?.key === key) {
      secretTokens.delete(token)
      secretGrants.set(key, now + SECRET_GRANT_MS)
      return
    }
    const fresh = randomUUID()
    secretTokens.set(fresh, { key, expires: now + SECRET_TOKEN_MS })
    throw new ApprovalNeeded({ kind: 'secret', label: info.name, origin, host: new URL(origin).host }, fresh)
  }

  /** The origin to look logins up for: the given URL's, else the current page's. */
  function siteOf(site) {
    const text = site === undefined || site === null || site === '' ? session?.url() ?? '' : String(site)
    let url
    try {
      url = new URL(text)
    } catch {
      throw site ? new SecretError(`not a URL: "${site}"`) : new SecretError('no page is open: open the login page first, or pass site', 'no_page')
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw site ? new SecretError(`not a web site: "${site}"`) : new SecretError('the current page is not a web site: open the login page first, or pass site', 'no_page')
    }
    return url.origin
  }

  const agentMethods = {
    status: async () => ({ open: Boolean(session), url: session?.url() ?? '', title: session ? redact(await session.title()) : '', provider }),
    open: async p => pageText(await (await browser()).open(p.url)),
    snapshot: async () => pageText(await (await browser()).snapshotText()),
    click: async p => text(await (await browser()).click(p.ref, { confirm: Boolean(p.confirm), approval: p.approval })),
    type: async p => text(await (await browser()).type(p.ref, String(p.text ?? ''), { submit: Boolean(p.submit), approval: p.approval })),
    select: async p => text(await (await browser()).select(p.ref, p.values)),
    press: async p => text(await (await browser()).press(p.key, { approval: p.approval })),
    tabs: async p => {
      const s = await browser()
      if (p.action === 'select') return text(await s.selectTab(p.index))
      if (p.action === 'close') return text(await s.closeTab(p.index))
      const tabs = await s.tabs()
      return text(tabs.map(t => `[${t.index}]${t.current ? ' (current)' : ''} ${t.title || '(untitled)'} — ${t.url}`).join('\n') || '(no tabs)')
    },
    back: async () => text(await (await browser()).back()),
    scroll: async p => text(await (await browser()).scroll(p.direction === 'up' ? 'up' : 'down')),
    screenshot: async () => {
      const shot = await (await browser()).screenshot()
      return { text: `Screenshot of ${shot.url}.`, image: shot.image }
    },
    upload: async p => text(await (await browser()).upload(p.ref, p.paths, { approval: p.approval })),
    /**
     * The logins for one site: `site` (a URL), or the page the browser is on. Never the whole list:
     * the model only needs to know whether there is a login for where it is.
     */
    'secrets.list': async p => {
      const site = siteOf(p.site)
      return { site, secrets: secrets.list({ temporary: true }).filter(s => s.origins.some(o => originMatches(o, site))).map(handle) }
    },
    fill_secret: async p => {
      if (!FIELDS.includes(p.field)) throw new SecretError(`field must be one of ${FIELDS.join(', ')}`)
      const s = await browser()
      const resolve = origin => secrets.resolve(String(p.secret), p.field, origin, { authorize: (info, at) => authorizeSecret(info, at, p.approval) })
      const result = await s.fillSecret(p.ref, resolve, { submit: Boolean(p.submit), approval: p.approval, secret: String(p.secret), field: p.field })
      log(`filled ${p.secret}.${p.field}`)
      return text(result)
    },
  }

  const adminMethods = {
    status: agentMethods.status,
    'secrets.list': async () => ({ secrets: secrets.list() }),
    'secrets.set': async p => ({ secret: secrets.set(String(p.id ?? ''), p.input ?? {}) }),
    /** A new credential; browserd picks a free handle. `temporary`: kept in memory for the current task only. */
    'secrets.create': async p => ({ secret: secrets.create(p.input ?? {}, { temporary: p.temporary === true, suggested: p.suggested }) }),
    'secrets.delete': async p => ({ deleted: secrets.delete(String(p.id ?? '')) }),
    /** Which browser the agent uses: "own" (browserd's Chromium) or "chrome" (the user's, linked). */
    'provider.get': async () => providerInfo(),
    'provider.set': async p => {
      if (!PROVIDERS.has(p.provider)) throw new Error('provider must be "own" or "chrome"')
      if (p.provider !== provider) {
        provider = p.provider
        writeFileSync(providerFile, JSON.stringify({ provider }), { mode: 0o600 })
        log(`browser provider: ${provider}`)
        if (session) await closeBrowser(`switched to ${provider}`)
      }
      return providerInfo()
    },
    'browser.close': async () => {
      await closeBrowser('closed by the user')
      return { closed: true }
    },
    /** The user's mouse, keys, typing or navigation from the live view; takes control. */
    'view.input': userInput,
    /** `take: true` holds the browser for the user; `false` hands it back to the agent. */
    'view.control': async p => {
      if (p.take === true) takeControl()
      else releaseControl('handed back')
      return { by: control ? 'user' : 'agent' }
    },
  }

  // ------------------------------------------------------------------ sockets

  /** One frame from the link connection (after `link.attach`). */
  function linkFrame(socket, line) {
    if (link?.socket !== socket) return
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    for (const handler of link.handlers) handler(frame)
  }

  function attachLink(socket, hello) {
    const previous = link
    const handlers = new Set()
    link = {
      socket,
      hello,
      handlers,
      send: frame => socket.writable && socket.write(`${JSON.stringify(frame)}\n`),
      onFrame: handler => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    }
    socket.on('close', () => {
      if (link?.socket !== socket) return
      link = undefined
      log("the user's Chrome went away")
      if (sessionProvider === 'chrome') void closeBrowser('the Chrome link closed')
    })
    log(`the user's Chrome is linked (${String(hello.product ?? 'Chrome').slice(0, 60)})`)
    for (const wake of [...linkWaiters]) wake()
    if (previous) {
      previous.socket.destroy()
      if (sessionProvider === 'chrome') void closeBrowser('a newer Chrome link')
    }
  }

  function serve(path, mode, methods, { admin }) {
    mkdirSync(dirname(path), { recursive: true })
    if (existsSync(path)) unlinkSync(path)
    const server = createServer(socket => {
      connections.add(socket)
      socket.on('close', () => connections.delete(socket))
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.on('close', () => {
        if (viewers.delete(socket) && viewers.size === 0) {
          void stopCast()
          releaseControl('nobody is watching')
        }
      })
      socket.on('data', chunk => {
        buffer += chunk
        if (buffer.length > (link?.socket === socket ? MAX_LINK_LINE : MAX_LINE)) return socket.destroy()
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (!line.trim()) continue
          if (link?.socket === socket) linkFrame(socket, line)
          else void handle(socket, line)
        }
      })
    })
    async function handle(socket, line) {
      let request
      try {
        request = JSON.parse(line)
      } catch {
        return socket.write(`${JSON.stringify({ id: null, error: { code: 'bad_request', message: 'not JSON' } })}\n`)
      }
      const reply = body => socket.writable && socket.write(`${JSON.stringify({ id: request.id ?? null, ...body })}\n`)
      // The user's Chrome: from here on this connection carries link frames both ways.
      if (admin && request.method === 'link.attach') {
        attachLink(socket, request.params?.hello ?? {})
        reply({ result: { attached: true, provider } })
        return
      }
      if (admin && request.method === 'view.subscribe') {
        viewers.add(socket)
        reply({ result: { subscribed: true } })
        socket.write(`${JSON.stringify(controlEvent())}\n`)
        if (session) void recast().then(() => cast || broadcast({ event: 'idle' }))
        else socket.write(`${JSON.stringify({ event: 'idle' })}\n`)
        return
      }
      const method = methods[request.method]
      if (!method) return reply({ error: { code: 'unknown_method', message: `unknown method ${request.method}` } })
      // The user's input runs at once, not behind the agent's actions.
      if (admin && request.method.startsWith('view.')) {
        try {
          return reply({ result: await method(typeof request.params === 'object' && request.params !== null ? request.params : {}) })
        } catch (error) {
          const code = error instanceof InputError ? 'invalid_input' : 'failed'
          return reply({ error: { code, message: redact(String(error?.message ?? error)).slice(0, 500) } })
        }
      }
      if (!admin && control && !READ_ONLY.has(request.method) && !(request.method === 'tabs' && !['select', 'close'].includes(request.params?.action))) {
        return reply({ error: { code: 'user_control', message: new UserControl().message } })
      }
      try {
        const params = typeof request.params === 'object' && request.params !== null ? request.params : {}
        const result = await (admin && request.method.startsWith('secrets.') ? method(params) : serial(() => method(params)))
        reply({ result })
      } catch (error) {
        if (error instanceof ApprovalNeeded) return reply({ result: { needsApproval: { token: error.token, ...error.action } } })
        const code = error instanceof SecretError ? `secret_${error.code}` : error instanceof ChromeUnavailable ? 'chrome_unavailable' : 'failed'
        reply({ error: { code, message: redact(String(error?.message ?? error)).slice(0, 2000) } })
      }
    }
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, () => {
        chmodSync(path, mode)
        servers.push({ server, path })
        resolve()
      })
    })
  }

  return {
    secrets,
    async start() {
      await serve(agentSocket, 0o666, agentMethods, { admin: false })
      await serve(adminSocket, 0o600, adminMethods, { admin: true })
      log(`agent socket ${agentSocket}, admin socket ${adminSocket}, ${secrets.list().length} credential(s)`)
    },
    async stop() {
      clearTimeout(idleTimer)
      releaseControl('stopping')
      for (const socket of connections) socket.destroy()
      viewers.clear()
      await closeBrowser('stopping')
      await Promise.all(servers.map(({ server }) => new Promise(resolve => server.close(() => resolve()))))
      for (const { path } of servers) if (existsSync(path)) unlinkSync(path)
    },
  }
}
