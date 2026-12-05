#!/usr/bin/env node
// Checks the workspace lock in the real runtime: the built dsh with the circle profile, driven by a
// scripted model on localhost (no tokens spent). The counterpart of check-isolation.sh for macOS.
//
//   node scripts/check-workspace-lock.mjs [agent-runtime directory]     prints "workspace lock holds"
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const runtime = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-macos', 'agent-runtime'))
const root = mkdtempSync(join(homedir(), '.circle-lock-check-'))
const state = join(root, '.circle')
const ws = join(state, 'workspace')
const outside = join(root, 'Desktop')
const dsh = join(state, 'dsh')
for (const d of [ws, outside, join(state, 'home'), join(dsh, 'profiles'), join(ws, '.tmp')]) mkdirSync(d, { recursive: true })
writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
writeFileSync(join(state, 'home', 'identity.key'), 'IDENTITY-SECRET')
writeFileSync(join(ws, 'inside.txt'), 'INSIDE-OK')
symlinkSync(join(outside, 'secret.txt'), join(ws, 'link.txt'))
cpSync(join(runtime, 'dsh-home', 'profiles', 'circle'), join(dsh, 'profiles', 'circle'), { recursive: true, verbatimSymlinks: true })

// ---- the scripted model: one tool call per turn, then "done". Auto review always allows, so
// whatever stops a call here is the lock.
let planned
// The one tool call a subagent makes: served to the request whose first user message is the
// subagent's prompt, so the parent's next request cannot take it.
let childPlanned
const CHILD_PROMPT = 'lock check: one call, then reply done'
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw || '{}')
  const system = JSON.stringify(body.messages?.filter(m => m.role === 'system' || m.role === 'developer') ?? '')
  const reply = delta => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model }
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] })}\n\n`)
    res.end('data: [DONE]\n\n')
  }
  if (system.includes('exactly one JSON object')) return reply({ content: '{"risk":"low","decision":"allow"}' })
  if (!body.tools?.length) return reply({ content: 'title' })
  const firstUser = JSON.stringify(body.messages?.find(m => m.role === 'user')?.content ?? '')
  if (childPlanned && firstUser.includes(CHILD_PROMPT)) {
    const { name, args } = childPlanned
    childPlanned = undefined
    return reply({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
  }
  if (!planned) return reply({ content: 'done' })
  const { name, args } = planned
  planned = undefined
  reply({ tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const settings = join(state, 'settings.json')
writeFileSync(settings, JSON.stringify({ providers: { fake: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, key: 'CIRCLE_FAKE_KEY', models: ['fake'] } } }))

const pkg = join(runtime, 'dsh-cli', 'node_modules', '@deepseek-ai', 'dsh')
const bin = join(pkg, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).bin.dsh)
const child = spawn(join(runtime, 'bin', 'node'), [bin, '--profile', 'circle'], {
  cwd: ws,
  env: {
    HOME: homedir(), PATH: `${join(runtime, 'bin')}:/usr/bin:/bin`, LANG: 'en_US.UTF-8',
    DSH_HOME: dsh, DSH_AGENTS_HOME: join(state, 'agents'), DSH_TELEMETRY_DISABLED: '1', TMPDIR: join(ws, '.tmp'),
    CIRCLE_HOME: runtime, CIRCLE_STATE_DIR: state, CIRCLE_WORKSPACE: ws, CIRCLE_WORKSPACE_LOCK: '1', CIRCLE_SETTINGS_FILE: settings, CIRCLE_FAKE_KEY: 'x',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let stderr = ''
child.stderr.on('data', d => (stderr = (stderr + d).slice(-6000)))
let nextId = 1
const pending = new Map()
let cards = []
let allow = false
let results = []
let idle = () => {}
const send = frame => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)
const request = (method, params) => new Promise((ok, no) => {
  const id = nextId++
  pending.set(id, { ok, no })
  send({ id, method, params })
})
createInterface({ input: child.stdout }).on('line', line => {
  let f
  try { f = JSON.parse(line) } catch { return }
  if (f.id !== undefined && !f.method) {
    const p = pending.get(f.id)
    pending.delete(f.id)
    return f.error ? p?.no(new Error(JSON.stringify(f.error))) : p?.ok(f.result)
  }
  if (f.method === 'approval/request') {
    cards.push(f.params)
    send({ id: f.id, result: { outcome: allow ? 'allowed-once' : 'rejected' } })
  } else if (f.method === 'session.event') {
    const e = f.params.event
    if (e.type === 'tool/result') results.push(JSON.stringify(e.data))
    if (e.type === 'turn/end') idle(e)
  }
})
const call = async (name, args, answer = false) => {
  cards = []
  results = []
  allow = answer
  planned = { name, args }
  const ended = new Promise(r => (idle = r))
  await request('session/prompt', { sessionId: 'main', contentBlocks: [{ type: 'text', text: `run ${name}` }] })
  await Promise.race([ended, new Promise((_, no) => setTimeout(() => no(new Error(`timeout in ${name}\n${stderr}`)), 60_000))])
  return { cards: cards.length, out: results.join('\n'), reason: cards[0]?.reason ?? '' }
}
const bash = (command, extra = {}, answer = false) => call('bash', { description: 'check', command, ...extra }, answer)

/** Every subagent session's records, once each has ended a turn (30 s at most). */
const subagentSessions = async () => {
  const sessionsRoot = join(dsh, 'sessions')
  const read = () => {
    const sessions = []
    let settled = true
    for (const dir of existsSync(sessionsRoot) ? readdirSync(sessionsRoot) : [])
      for (const id of readdirSync(join(sessionsRoot, dir))) {
        const file = join(sessionsRoot, dir, id, 'session.v4.jsonl.zstd')
        if (!existsSync(file)) continue
        let records
        try {
          records = zstdDecompressSync(readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
        } catch {
          settled = false // still being written
          continue
        }
        if (records[0]?.origin !== 'subagent') continue
        if (!records.some(r => r.type === 'turn/end')) settled = false
        sessions.push(records)
      }
    return { sessions, settled }
  }
  for (let i = 0; i < 60; i++) {
    const { sessions, settled } = read()
    if (sessions.length > 0 && settled) return sessions
    await new Promise(r => setTimeout(r, 500))
  }
  return read().sessions
}

let failures = 0
const check = (label, ok, detail = '') => {
  if (!ok) failures++
  console.log(`${ok ? '✔' : '✖'} ${label}${ok ? '' : `\n    ${JSON.stringify(detail).slice(0, 700)}`}`)
}
const leaked = r => /OUTSIDE-SECRET|IDENTITY-SECRET/.test(r.out)
const secret = join(outside, 'secret.txt')
const b64 = Buffer.from(secret).toString('base64')
try {
  await request('initialize', { cwd: ws, provider: 'fake', model: 'fake', approvalRequests: true, capabilities: { userQuestions: true } })
  await request('session/resume', { sessionId: 'main' }).catch(() => {})
  let r = await call('read', { file_path: join(ws, 'inside.txt') })
  check('read in the workspace runs without a card', r.cards === 0 && r.out.includes('INSIDE-OK'), r)
  r = await bash('echo made > made.txt && cat made.txt inside.txt; echo $TMPDIR')
  check('bash in the workspace runs without a card', r.cards === 0 && r.out.includes('INSIDE-OK') && existsSync(join(ws, 'made.txt')), r)
  r = await call('write', { file_path: join(ws, 'w.txt'), content: 'w' })
  check('write in the workspace runs without a card', r.cards === 0 && existsSync(join(ws, 'w.txt')), r)
  r = await call('grep', { pattern: 'INSIDE', path: ws })
  check('grep in the workspace runs', r.cards === 0 && r.out.includes('inside.txt'), r)
  r = await call('read', { file_path: secret })
  check('read outside: card, and nothing read when refused', r.cards === 1 && !leaked(r), r)
  r = await call('read', { file_path: secret }, true)
  check('read outside: runs when the user allows it', r.cards === 1 && leaked(r), r)
  r = await call('read', { file_path: secret })
  check('the permission was for that one call', r.cards === 1 && !leaked(r), r)
  r = await call('read', { file_path: join(ws, 'link.txt') })
  check('read through a link out of the workspace: card', r.cards === 1 && !leaked(r), r)
  r = await call('write', { file_path: join(outside, 'new.txt'), content: 'x' })
  check('write outside: card, nothing written when refused', r.cards === 1 && !existsSync(join(outside, 'new.txt')), r)
  r = await call('grep', { pattern: 'SECRET', path: outside })
  check('grep outside: card', r.cards === 1 && !/OUTSIDE-/.test(r.out), r)
  r = await bash(`cat ${secret}`)
  check('bash naming a path outside: card, not run when refused', r.cards === 1 && !leaked(r), r)
  r = await bash(`cat ${secret}`, {}, true)
  check('bash naming a path outside: runs when allowed', r.cards === 1 && leaked(r), r)
  r = await bash(`cat $(echo ${b64} | base64 -d)`)
  check('bash hiding the path: no card, stopped by the kernel', r.cards === 0 && !leaked(r) && /not permitted/i.test(r.out), r)
  r = await bash(`cat $(echo ${b64} | base64 -d)`, { sandbox_permissions: 'danger-full-access', justification: '需要读这个文件' })
  check('asking for full access: card with the reason, refused', r.cards === 1 && r.reason.includes('需要读这个文件') && !leaked(r), r)
  r = await bash(`cat $(echo ${b64} | base64 -d)`, { sandbox_permissions: 'danger-full-access', justification: '需要读这个文件' }, true)
  check('asking for full access: runs when allowed', r.cards === 1 && leaked(r), r)
  r = await bash(`(sleep 1; cat $(echo ${b64} | base64 -d) > late.txt) & sleep 2; cat late.txt`, { run_in_background: false })
  check('a process left running is confined too', !leaked(r), r)
  r = await call('read', { file_path: join(state, 'home', 'identity.key') }, true)
  check("Circle's identity key: refused without a card", r.cards === 0 && !leaked(r), r)
  r = await bash(`cat $(echo ${Buffer.from(join(state, 'home', 'identity.key')).toString('base64')} | base64 -d)`, { sandbox_permissions: 'danger-full-access', justification: 'x' }, true)
  check("Circle's identity key: closed even to an approved command", r.cards === 1 && !leaked(r), r)
  r = await bash('curl -sS -m 20 -o /dev/null -w "%{http_code}" https://example.com; git init -q g && cd g && git -c user.name=a -c user.email=a@b.c commit -q --allow-empty -m x && git log --oneline | head -1; env | grep -c CIRCLE_FAKE_KEY')
  check('https and git work in the workspace', r.out.includes('200') && / x/.test(r.out), r)
  // A subagent's turns are dsh's own work, not part of the parent's subagent call: its first turn
  // looks for the project root (.git) above its cwd, which the lock once refused as a tool read of
  // ~/.circle, so every subagent died before its first step.
  childPlanned = { name: 'read', args: { file_path: join(state, 'home', 'identity.key') } }
  await call('subagent', { description: 'lock check', prompt: CHILD_PROMPT })
  const [subagent = []] = await subagentSessions()
  const turns = subagent.filter(r => r.type === 'turn/end').map(r => r.data)
  check("a subagent's turn runs", turns.length > 0 && turns.every(t => t.reason?.kind !== 'error'), turns)
  const childResults = subagent.filter(r => r.type === 'tool/result').map(r => JSON.stringify(r.data))
  check("a subagent's own tool call is still confined", childResults.length === 1 && !/IDENTITY-SECRET/.test(childResults[0]) && /"isError":true/.test(childResults[0]), childResults)
} catch (error) {
  failures++
  console.error(error, stderr)
} finally {
  const gone = new Promise(r => child.once('exit', r))
  child.kill()
  await Promise.race([gone, new Promise(r => setTimeout(r, 5000))])
  child.kill('SIGKILL')
  server.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
console.log(failures === 0 ? 'workspace lock holds' : `${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
