// browserd against a real Chromium (CIRCLE_TEST_CHROME, or Google Chrome on macOS) and local
// pages: credentials by handle, origin binding, redaction, write approvals, the live view.
// The credential values here are made up for the test.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { createDaemon } from '../lib/daemon.js'
import { clearProfileLock, openBrowser } from '../lib/session.js'
import { originMatches, parseOriginPattern, SecretStore, suggestId, totp } from '../lib/secrets.js'
import { InputError, parseInput } from '../lib/takeover.js'

const CHROME = process.env.CIRCLE_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const PASSWORD = 'made-up-pw-48151623'
const skip = existsSync(CHROME) ? false : `no Chrome at ${CHROME} (set CIRCLE_TEST_CHROME)`

let dir, daemon, http, port
const posts = []

function rpc(path) {
  const socket = connect(path)
  socket.setEncoding('utf8')
  let buffer = ''
  let next = 1
  const waiting = new Map()
  const events = []
  socket.on('data', chunk => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
      if (message.event) events.push(message)
      else waiting.get(message.id)?.(message)
    }
  })
  const call = (method, params = {}) =>
    new Promise(resolve => {
      const id = next++
      waiting.set(id, resolve)
      socket.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  return { call, events, close: () => socket.destroy() }
}

/** The result of a call, failing the test with the daemon's error message otherwise. */
const ok = response => {
  assert.equal(response.error, undefined, `error: ${JSON.stringify(response.error)}`)
  return response.result
}

const page = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`

before(async () => {
  if (skip) return
  http = createServer((req, res) => {
    let body = ''
    req.on('data', c => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      if (req.url === '/login' && req.method === 'GET') {
        return res.end(page('Login', `<form method="post" action="/session"><label>Username <input name="user"></label><label>Password <input name="pass" type="password"></label><button type="submit">Log in</button></form>`))
      }
      if (req.url === '/session' && req.method === 'POST') {
        const params = new URLSearchParams(body)
        const ok = params.get('pass') === PASSWORD
        return res.end(page('Welcome', ok ? `<h1>Welcome ${params.get('user')}</h1>` : '<h1>Wrong password</h1>'))
      }
      // Logins whose button says "Submit": in a form, and outside any form (like many test sites).
      if (req.url === '/login-submit') {
        return res.end(page('Login', `<form method="post" action="/session"><label>Username <input name="user"></label><label>Password <input name="pass" type="password"></label><button type="submit">Submit</button></form>`))
      }
      if (req.url === '/login-div') {
        return res.end(page('Login', `<div id="form"><div><label>Username <input id="u"></label></div><div><label>Password <input id="p" type="password"></label></div><button onclick="document.getElementById('o').textContent='Logged in as '+document.getElementById('u').value">Submit</button></div><p id="o"></p>`))
      }
      // Not sign-ins, whatever the button says: these keep asking.
      if (req.url === '/change') return res.end(page('Change', `<form method="post" action="/publish"><label>Username <input name="u"></label><label>Password <input name="p" type="password"></label><label>New <input name="n" type="password"></label><button type="submit">Submit</button></form>`))
      if (req.url === '/register') return res.end(page('Register', `<form method="post" action="/publish"><label>Username <input name="u"></label><label>Email <input name="m"></label><label>Password <input name="p" type="password"></label><button type="submit">Submit</button></form>`))
      if (req.url === '/assignment') return res.end(page('Assignment', `<form method="post" action="/publish"><label>Username <input name="u"></label><label>Password <input name="p" type="password"></label><button type="submit">Submit assignment</button></form>`))
      if (req.url === '/elsewhere') return res.end(page('Elsewhere', `<form method="post" action="https://example.com/x"><label>Username <input name="u"></label><label>Password <input name="p" type="password"></label><button type="submit">Submit</button></form>`))
      if (req.url === '/comment') return res.end(page('Comment', `<form method="post" action="/publish"><label>Username <input name="u"></label><label>Password <input name="p" type="password"></label><label>Text <textarea name="t"></textarea></label><button type="submit">Submit</button></form>`))
      if (req.url === '/takeover') {
        return res.end(
          page(
            'Takeover',
            `<button style="position:fixed;left:0;top:0;width:200px;height:100px" onclick="document.getElementById('o').textContent='clicked '+(++window.n||(window.n=1))">Go</button>` +
              `<input id="c" style="position:fixed;left:0;top:200px;width:300px;height:40px" oninput="document.getElementById('o').textContent=this.value"><p id="o" style="position:fixed;top:300px">none</p>`,
          ),
        )
      }
      if (req.url === '/echo') {
        return res.end(page('Echo', `<label>Code <input id="c" oninput="document.getElementById('o').textContent=this.value"></label><p id="o"></p>`))
      }
      if (req.url === '/compose' && req.method === 'GET') {
        return res.end(page('Compose', `<form method="post" action="/publish"><label>Text <input name="t"></label><button type="submit">Publish</button></form>`))
      }
      if (req.url === '/publish' && req.method === 'POST') {
        posts.push(new URLSearchParams(body).get('t'))
        return res.end(page('Published', '<h1>Published</h1>'))
      }
      res.statusCode = 404
      res.end('no')
    })
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  port = http.address().port
  dir = mkdtempSync(join(tmpdir(), 'browserd-'))
  const { chromium } = await import('playwright-core')
  daemon = createDaemon({ dir, agentSocket: join(dir, 'agent.sock'), adminSocket: join(dir, 'admin.sock'), chromium, executablePath: CHROME, idleMs: 60_000 })
  await daemon.start()
})

after(async () => {
  if (skip) return
  await daemon.stop()
  http.close()
  rmSync(dir, { recursive: true, force: true })
})

const refOf = (snapshot, pattern) => {
  const line = snapshot.split('\n').find(l => pattern.test(l))
  assert.ok(line, `no element matching ${pattern} in:\n${snapshot}`)
  const ref = /\[ref=([a-z0-9]+)\]/.exec(line)
  assert.ok(ref, `no ref on line ${JSON.stringify(line)}`)
  return ref[1]
}

test('TOTP matches RFC 6238 and origin patterns behave', () => {
  // RFC 6238 appendix B, SHA-1 seed "12345678901234567890", T = 59 s: 94287082 (last 6 digits).
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000), '287082')
  assert.ok(originMatches('https://*.ntu.edu.sg', 'https://portal.ntu.edu.sg'))
  assert.ok(originMatches('https://*.ntu.edu.sg', 'https://ntu.edu.sg'))
  assert.ok(!originMatches('https://*.ntu.edu.sg', 'https://ntu.edu.sg.evil.com'))
  assert.ok(!originMatches('https://ntu.edu.sg', 'http://ntu.edu.sg'))
  assert.ok(!originMatches('https://ntu.edu.sg', 'https://ntu.edu.sg:8443'))
  assert.throws(() => parseOriginPattern('http://example.com'), /not https/)
  assert.throws(() => parseOriginPattern('example'), /not a site/)
})

test('new credentials get a free handle from their name or site', () => {
  assert.equal(suggestId('NTU 账号', 'https://*.ntu.edu.sg'), 'ntu')
  assert.equal(suggestId('', 'https://www.example.com'), 'example-com')
  assert.equal(suggestId('账号', 'https://login.microsoftonline.com'), 'login-microsoftonline-com')
  const unit = mkdtempSync(join(tmpdir(), 'browserd-unit-'))
  after(() => rmSync(unit, { recursive: true, force: true }))
  const store = new SecretStore(join(unit, 'secrets.json'))
  const input = { origins: ['https://example.com'], password: 'x'.repeat(12) }
  assert.equal(store.create(input).id, 'example-com')
  assert.equal(store.create(input).id, 'example-com-2')
  assert.equal(store.create(input, { temporary: true }).id, 'example-com-3')
  assert.equal(store.list().length, 2)
  assert.equal(store.list({ temporary: true }).length, 3)
  assert.equal(store.get('example-com').policy, 'auto')
  assert.throws(() => store.create({ ...input, policy: 'never' }), /policy/)
  // Devices see nothing of a password: not its last characters, not its length.
  const shown = store.create({ origins: ['https://example.org'], password: 'made-up-pw-endsQZ' })
  assert.equal(shown.hint, undefined)
  assert.ok(!JSON.stringify(store.list()).includes('QZ'))
})

test('credentials are managed on the admin socket only, and the agent sees handles', { skip }, async () => {
  const admin = rpc(join(dir, 'admin.sock'))
  const agent = rpc(join(dir, 'agent.sock'))
  const set = await admin.call('secrets.set', { id: 'test-site', input: { name: 'Test site', origins: [`http://localhost:${port}`], username: 'test-user', password: PASSWORD } })
  assert.equal(set.result.secret.hasPassword, true)
  assert.ok(!JSON.stringify(set).includes(PASSWORD))
  // The agent looks logins up by site, never the whole list.
  const listed = await agent.call('secrets.list', { site: `http://localhost:${port}/login?next=/` })
  assert.deepEqual(listed.result, { site: `http://localhost:${port}`, secrets: [{ id: 'test-site', name: 'Test site', origins: [`http://localhost:${port}`], hasUsername: true, hasTotp: false, policy: 'auto' }] })
  assert.deepEqual(ok(await agent.call('secrets.list', { site: `http://127.0.0.1:${port}` })).secrets, [])
  assert.deepEqual((await agent.call('secrets.list')).error, { code: 'secret_no_page', message: 'no page is open: open the login page first, or pass site' })
  assert.match((await agent.call('secrets.list', { site: 'file:///etc/passwd' })).error.message, /not a web site/)
  assert.equal((await agent.call('secrets.set', { id: 'x', input: {} })).error.code, 'unknown_method')
  assert.equal(statSync(join(dir, 'secrets.json')).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'admin.sock')).mode & 0o777, 0o600)
  admin.close()
  agent.close()
})

test('fill_secret logs in on the bound site, and no snapshot shows the password', { skip }, async () => {
  const agent = rpc(join(dir, 'agent.sock'))
  const opened = ok(await agent.call('open', { url: `http://localhost:${port}/login` })).text
  // Without a site: the logins for the page the browser is on.
  assert.deepEqual(ok(await agent.call('secrets.list')).secrets.map(s => s.id), ['test-site'])
  ok(await agent.call('fill_secret', { ref: refOf(opened, /textbox "Username"/), secret: 'test-site', field: 'username' }))
  const done = ok(await agent.call('fill_secret', { ref: refOf(opened, /textbox "Password"/), secret: 'test-site', field: 'password', submit: true }))
  assert.match(done.text, /Welcome test-user/)

  // A page that echoes what was typed: the snapshot carries a placeholder, never the value.
  const echo = ok(await agent.call('open', { url: `http://localhost:${port}/echo` })).text
  const echoed = ok(await agent.call('fill_secret', { ref: refOf(echo, /textbox "Code"/), secret: 'test-site', field: 'password' }))
  assert.ok(!echoed.text.includes(PASSWORD))
  assert.match(echoed.text, /\[secret:test-site\.password\]/)
  assert.ok(!ok(await agent.call('snapshot')).text.includes(PASSWORD))
  agent.close()
})

test('fill_secret refuses a site the credential is not bound to, by the page\'s real origin', { skip }, async () => {
  const agent = rpc(join(dir, 'agent.sock'))
  const opened = ok(await agent.call('open', { url: `http://127.0.0.1:${port}/login` })).text
  const refused = await agent.call('fill_secret', { ref: refOf(opened, /textbox "Password"/), secret: 'test-site', field: 'password' })
  assert.equal(refused.error.code, 'secret_origin')
  assert.match(refused.error.message, /not for http:\/\/127\.0\.0\.1/)
  assert.equal((await agent.call('fill_secret', { ref: 'e1', secret: 'nope', field: 'password' })).error.code !== undefined, true)
  agent.close()
})

test('a credential set to "ask" needs the user\'s approval once per site, then holds for the login', { skip }, async () => {
  const admin = rpc(join(dir, 'admin.sock'))
  const agent = rpc(join(dir, 'agent.sock'))
  const created = ok(await admin.call('secrets.create', { input: { name: 'Ask me', origins: [`http://localhost:${port}`], username: 'test-user', password: PASSWORD, policy: 'ask' }, temporary: true }))
  assert.equal(created.secret.id, 'ask-me')
  assert.equal(created.secret.temporary, true)
  // Given for this task only: the agent sees it, the settings do not.
  assert.ok(!ok(await admin.call('secrets.list')).secrets.some(s => s.id === 'ask-me'))
  assert.ok(ok(await agent.call('secrets.list', { site: `http://localhost:${port}` })).secrets.some(s => s.id === 'ask-me' && s.temporary && s.policy === 'ask'))

  const opened = ok(await agent.call('open', { url: `http://localhost:${port}/login` })).text
  const user = refOf(opened, /textbox "Username"/)
  const first = ok(await agent.call('fill_secret', { ref: user, secret: 'ask-me', field: 'username' }))
  assert.equal(first.needsApproval.kind, 'secret')
  assert.equal(first.needsApproval.host, `localhost:${port}`)
  assert.equal((await agent.call('fill_secret', { ref: user, secret: 'ask-me', field: 'username', approval: 'made-up' })).result.needsApproval.kind, 'secret')
  ok(await agent.call('fill_secret', { ref: user, secret: 'ask-me', field: 'username', approval: first.needsApproval.token }))
  // The grant covers the rest of the login.
  const done = ok(await agent.call('fill_secret', { ref: refOf(opened, /textbox "Password"/), secret: 'ask-me', field: 'password', submit: true }))
  assert.match(done.text, /Welcome test-user/)
  assert.ok(!readFileSync(join(dir, 'secrets.json'), 'utf8').includes('ask-me'))
  admin.close()
  agent.close()
})

test('posting needs the user\'s approval, and a token works once', { skip }, async () => {
  const agent = rpc(join(dir, 'agent.sock'))
  const compose = ok(await agent.call('open', { url: `http://localhost:${port}/compose` })).text
  ok(await agent.call('type', { ref: refOf(compose, /textbox "Text"/), text: 'hello' }))
  const snap = ok(await agent.call('snapshot')).text
  const button = refOf(snap, /button "Publish"/)
  const first = ok(await agent.call('click', { ref: button }))
  assert.equal(first.needsApproval.kind, 'post')
  assert.equal(posts.length, 0)
  const approved = ok(await agent.call('click', { ref: button, approval: first.needsApproval.token }))
  assert.match(approved.text, /Published/)
  assert.deepEqual(posts, ['hello'])
  agent.close()
})

test('a plain Submit of the login just typed is not a post; anything else that says Submit is', { skip }, async () => {
  const agent = rpc(join(dir, 'agent.sock'))
  const open = async path => ok(await agent.call('open', { url: `http://localhost:${port}${path}` })).text
  const fill = async (page, field) =>
    ok(await agent.call('fill_secret', { ref: refOf(page, field === 'username' ? /textbox "Username"/ : /textbox "Password"/), secret: 'test-site', field }))
  const submit = async (page, name = 'Submit') => ok(await agent.call('click', { ref: refOf(page, new RegExp(`button "${name}"`)) }))
  const asks = (result, what) => assert.equal(result.needsApproval?.kind, 'post', `${what}: ${JSON.stringify(result).slice(0, 200)}`)

  let page = await open('/login-submit')
  await fill(page, 'username')
  await fill(page, 'password')
  assert.match((await submit(page)).text ?? '', /Welcome test-user/)

  page = await open('/login-div')
  await fill(page, 'username')
  await fill(page, 'password')
  assert.match((await submit(page)).text ?? '', /Logged in as test-user/)
  asks(await submit(page), 'a second click')

  page = await open('/login-submit')
  await fill(page, 'username')
  const entered = ok(await agent.call('fill_secret', { ref: refOf(page, /textbox "Password"/), secret: 'test-site', field: 'password', submit: true }))
  assert.match(entered.text ?? '', /Welcome test-user/)

  page = await open('/login-submit')
  await fill(page, 'password')
  asks(await submit(page), 'the password alone, as when a page asks for it to confirm something')

  page = await open('/login-submit')
  ok(await agent.call('type', { ref: refOf(page, /textbox "Username"/), text: 'me' }))
  ok(await agent.call('type', { ref: refOf(page, /textbox "Password"/), text: 'typed-by-model' }))
  asks(await submit(page), 'typed by the model')

  page = await open('/login-submit')
  await fill(page, 'username')
  await fill(page, 'password')
  page = await open('/compose')
  asks(await submit(page, 'Publish'), 'another page')

  for (const [path, button] of [['/change', 'Submit'], ['/register', 'Submit'], ['/assignment', 'Submit assignment'], ['/elsewhere', 'Submit'], ['/comment', 'Submit']]) {
    page = await open(path)
    await fill(page, 'username')
    await fill(page, 'password')
    asks(await submit(page, button), path)
  }
  agent.close()
})

test('the live view streams frames of the page the agent is on', { skip }, async () => {
  const admin = rpc(join(dir, 'admin.sock'))
  await admin.call('view.subscribe')
  const deadline = Date.now() + 10_000
  while (!admin.events.some(e => e.event === 'frame') && Date.now() < deadline) await new Promise(r => setTimeout(r, 100))
  const frame = admin.events.find(e => e.event === 'frame')
  assert.ok(frame, `no frame; events: ${JSON.stringify(admin.events.map(e => e.event))}`)
  assert.equal(frame.mime, 'image/jpeg')
  assert.ok(Buffer.from(frame.data, 'base64').length > 1000)
  admin.close()
})

test('a stale profile lock is cleared before Chromium starts', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'browserd-lock-'))
  symlinkSync('11b8b971749f-166', join(userData, 'SingletonLock'))
  symlinkSync('/tmp/org.chromium.Chromium.gone/SingletonSocket', join(userData, 'SingletonSocket'))
  writeFileSync(join(userData, 'Local State'), '{}')
  await clearProfileLock(userData)
  assert.deepEqual(readdirSync(userData), ['Local State'])
  await clearProfileLock(join(userData, 'missing'))
  rmSync(userData, { recursive: true, force: true })
})

// Linux Chromium refuses a profile whose lock names another host ("in use on another computer");
// Chrome on macOS takes it over by itself, so there this only checks the browser still starts.
test('the browser starts on a profile locked by a Chromium from a replaced container', { skip }, async () => {
  const profileDir = mkdtempSync(join(tmpdir(), 'browserd-lock-'))
  const userData = join(profileDir, 'chromium')
  mkdirSync(userData, { recursive: true })
  // What a Chromium running when the container was replaced leaves on the volume.
  symlinkSync('11b8b971749f-166', join(userData, 'SingletonLock'))
  symlinkSync('/tmp/org.chromium.Chromium.gone/SingletonSocket', join(userData, 'SingletonSocket'))
  symlinkSync('17398018165561472942', join(userData, 'SingletonCookie'))
  const { chromium } = await import('playwright-core')
  const session = await openBrowser({ chromium, profileDir, executablePath: CHROME })
  try {
    // Chromium took the profile: the lock is its own now.
    assert.notEqual(readlinkSync(join(userData, 'SingletonLock')), '11b8b971749f-166')
    assert.equal(typeof (await session.snapshotText()), 'string')
  } finally {
    await session.close()
    rmSync(profileDir, { recursive: true, force: true })
  }
})

test('stored values are sealed, bound to their sites and policy, and open only with their key', () => {
  const base = mkdtempSync(join(tmpdir(), 'browserd-sealed-'))
  const file = join(base, 'data', 'secrets.json')
  const keyFile = join(base, 'keys', 'secrets.key')
  const secret = { name: 'Site', origins: ['https://example.com'], username: 'user-in-clear', password: 'value-in-clear', totpSeed: 'JBSWY3DPEHPK3PXP' }
  const store = new SecretStore(file, { keyFile })
  store.set('site', { ...secret, policy: 'ask' })
  const onDisk = readFileSync(file, 'utf8')
  for (const value of [secret.username, secret.password, secret.totpSeed]) assert.ok(!onDisk.includes(value))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(keyFile).mode & 0o777, 0o600)
  assert.ok(!readdirSync(dirname(file)).some(name => name.endsWith('.key')))

  // Opens again with its key, and values still go only to their site.
  const again = new SecretStore(file, { keyFile })
  assert.equal(again.resolve('site', 'password', 'https://example.com'), secret.password)
  assert.throws(() => again.resolve('site', 'password', 'https://evil.example'), /is not for/)
  assert.equal(again.get('site').hasTotp, true)

  // Pointing the login at another site, or dropping "ask", in the file makes it unreadable; it is set aside.
  let clock = Date.now()
  for (const change of [r => (r.origins = ['https://evil.example']), r => (r.policy = 'auto'), r => (r.id = 'other')]) {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    change(value.secrets[0])
    writeFileSync(file, JSON.stringify(value))
    const lines = []
    const tampered = new SecretStore(file, { keyFile, now: () => ++clock, log: line => lines.push(line) })
    assert.deepEqual(tampered.list(), [])
    assert.ok(lines.some(line => /cannot be opened/.test(line)) && !lines.join().includes(secret.password))
    tampered.set('site', { ...secret, policy: 'ask' })
  }
  assert.equal(readdirSync(dirname(file)).filter(name => name.startsWith('secrets.json.unreadable-')).length, 3)

  // Another key opens nothing, and does not destroy what is there.
  const before = readFileSync(file, 'utf8')
  assert.deepEqual(new SecretStore(file, { keyFile: join(base, 'other', 'secrets.key'), now: () => ++clock }).list(), [])
  assert.ok(readdirSync(dirname(file)).some(name => readFileSync(join(dirname(file), name), 'utf8') === before))

  // The old format held values in the clear: it is dropped, not left on the disk.
  writeFileSync(file, JSON.stringify({ version: 1, secrets: [{ id: 'old', ...secret }] }))
  assert.deepEqual(new SecretStore(file, { keyFile }).list(), [])
  assert.ok(!readFileSync(file, 'utf8').includes(secret.password))
  rmSync(base, { recursive: true, force: true })
})

test('a device input is checked before it reaches the page', () => {
  assert.deepEqual(parseInput({ type: 'mouse', action: 'down', x: 0.5, y: 2, button: 'other', clickCount: 9 }), { type: 'mouse', action: 'down', x: 0.5, y: 1, button: 'left', clickCount: 3 })
  assert.deepEqual(parseInput({ type: 'mouse', action: 'wheel', x: 0, y: 0, dy: 99999 }), { type: 'mouse', action: 'wheel', x: 0, y: 0, dx: 0, dy: 3000 })
  assert.deepEqual(parseInput({ type: 'key', action: 'press', key: 'a', modifiers: ['ControlOrMeta', 'Evil'] }), { type: 'key', action: 'press', key: 'a', modifiers: ['ControlOrMeta'] })
  assert.deepEqual(parseInput({ type: 'nav', action: 'open', url: 'x.com/home' }), { type: 'nav', action: 'open', url: 'https://x.com/home' })
  assert.throws(() => parseInput({ type: 'key', action: 'press', key: 'a' }), InputError)
  assert.throws(() => parseInput({ type: 'key', action: 'press', key: 'F12' }), InputError)
  assert.throws(() => parseInput({ type: 'nav', action: 'open', url: 'javascript:alert(1)' }), InputError)
  assert.throws(() => parseInput({ type: 'nav', action: 'open', url: 'file:///etc/passwd' }), InputError)
  assert.throws(() => parseInput({ type: 'text', text: '' }), InputError)
  assert.throws(() => parseInput({ type: 'eval', code: '1' }), InputError)
})

test('the user takes the browser over from the live view; the agent waits, then gets it back', { skip }, async () => {
  const agent = rpc(join(dir, 'agent.sock'))
  const admin = rpc(join(dir, 'admin.sock'))
  ok(await agent.call('open', { url: `http://127.0.0.1:${port}/takeover` }))
  await admin.call('view.subscribe')
  const lastControl = () => admin.events.filter(e => e.event === 'control').at(-1)?.by
  assert.equal(lastControl(), 'agent')
  const at = (x, y) => ({ x: x / 1280, y: y / 900 })
  ok(await admin.call('view.input', { type: 'mouse', action: 'down', ...at(100, 50) }))
  ok(await admin.call('view.input', { type: 'mouse', action: 'up', ...at(100, 50) }))
  assert.equal(lastControl(), 'user')
  // The agent can look, not act.
  const blocked = await agent.call('click', { ref: 'e1' })
  assert.equal(blocked.error?.code, 'user_control')
  assert.match(blocked.error.message, /hand it back/)
  assert.equal((await agent.call('open', { url: `http://127.0.0.1:${port}/echo` })).error?.code, 'user_control')
  assert.match(ok(await agent.call('snapshot')).text, /clicked 1/)
  // Typing, Chinese included, and keys.
  ok(await admin.call('view.input', { type: 'mouse', action: 'down', ...at(100, 220) }))
  ok(await admin.call('view.input', { type: 'mouse', action: 'up', ...at(100, 220) }))
  ok(await admin.call('view.input', { type: 'text', text: '你好 abc' }))
  ok(await admin.call('view.input', { type: 'key', action: 'press', key: 'Backspace' }))
  assert.match(ok(await agent.call('snapshot')).text, /你好 ab\b/)
  assert.equal((await admin.call('view.input', { type: 'nav', action: 'open', url: 'file:///etc/passwd' })).error?.code, 'invalid_input')
  // Handed back: the agent acts again.
  ok(await admin.call('view.control', { take: false }))
  assert.equal(lastControl(), 'agent')
  const snap = ok(await agent.call('snapshot')).text
  assert.match(ok(await agent.call('click', { ref: refOf(snap, /button "Go"/) })).text, /clicked 2/)
  // Closing the view also hands it back.
  ok(await admin.call('view.input', { type: 'mouse', action: 'move', ...at(10, 10) }))
  assert.equal(lastControl(), 'user')
  admin.close()
  await new Promise(r => setTimeout(r, 100))
  assert.equal((await agent.call('status')).error, undefined)
  assert.equal((await agent.call('scroll', { direction: 'down' })).error, undefined)
  agent.close()
})

test('the user can open a page while no browser runs', { skip }, async () => {
  const admin = rpc(join(dir, 'admin.sock'))
  ok(await admin.call('browser.close'))
  await admin.call('view.subscribe')
  ok(await admin.call('view.input', { type: 'nav', action: 'open', url: `http://127.0.0.1:${port}/echo` }))
  const agent = rpc(join(dir, 'agent.sock'))
  assert.match(ok(await agent.call('status')).url, /\/echo$/)
  ok(await admin.call('view.control', { take: false }))
  admin.close()
  agent.close()
})
