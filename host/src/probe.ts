#!/usr/bin/env node
// A stand-in for the Circle gateway, for development: connects to agent-host, initializes
// the runtime, keeps one session ("main"), prints what the agent does and lets you answer
// its questions and approvals in the terminal.
//
//   circle-probe                       interactive
//   circle-probe --say "text"          send one message, wait until idle, exit
//   circle-probe --say "text" --auto   same, answering questions/approvals automatically
//   circle-probe --serve [...]         wait for agent-host to dial in (its CIRCLE_GATEWAY_URL),
//                                      like the gateway's agent endpoint, instead of connecting to it
//
// Env: CIRCLE_AGENT_URL (ws://127.0.0.1:8787/v1/dsh), CIRCLE_AGENT_TOKEN,
//      CIRCLE_MODEL ("provider/model", default deepseek/deepseek-flash), CIRCLE_SESSION (main),
//      CIRCLE_PROBE_PORT (--serve: 8081; the endpoint is /v1/agent)
import { timingSafeEqual } from 'node:crypto'
import { createInterface } from 'node:readline'
import { WebSocket, WebSocketServer } from 'ws'
import { DEFAULT_MODEL_REF, parseModelRef } from './model-ref.js'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const option = (name: string) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}
const say = option('--say')
const auto = flag('--auto')
const serve = flag('--serve')

const env = process.env
const url = env.CIRCLE_AGENT_URL ?? `ws://127.0.0.1:${env.HOST_PORT ?? 8787}/v1/dsh`
const sessionId = env.CIRCLE_SESSION ?? 'main'
const token = env.CIRCLE_AGENT_TOKEN ?? ''
let ws: WebSocket

let nextId = 1
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
const send = (frame: object) => ws.send(JSON.stringify({ jsonrpc: '2.0', ...frame }))
const request = (method: string, params: unknown) =>
  new Promise<any>((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })

const rl = createInterface({ input: process.stdin, output: process.stdout })
type Answerable = { kind: 'question'; id: number | string; params: any } | { kind: 'approval'; id: number | string; params: any }
const queue: Answerable[] = []
let busy = false
let sent = false
let failed = false

const showNext = () => {
  const item = queue[0]
  if (!item) return
  if (item.kind === 'approval') {
    console.log(`\n┌─ approval: ${item.params.toolName}${item.params.reason ? ` — ${item.params.reason}` : ''}\n└─ allow once? y / n`)
  } else {
    for (const q of item.params.questions) {
      console.log(`\n┌─ question: ${q.question ?? q.header ?? q.id}`)
      ;(q.options ?? []).forEach((o: any, i: number) => console.log(`│ ${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`))
      console.log('└─ number(s), or type an answer; /cancel to dismiss')
    }
  }
  if (auto) answer(item.kind === 'approval' ? 'y' : '1')
}

const answer = (line: string) => {
  const item = queue.shift()
  if (!item) return
  if (item.kind === 'approval') {
    send({ id: item.id, result: { outcome: /^y/i.test(line) ? 'allowed-once' : 'rejected' } })
  } else if (line === '/cancel') {
    send({ id: item.id, result: { cancelled: true } })
  } else {
    const answers = item.params.questions.map((q: any) => {
      const picked = line.split(/[,\s，]+/).map(n => q.options?.[Number(n) - 1]?.label).filter(Boolean)
      return picked.length > 0 ? { id: q.id, selected: picked } : { id: q.id, selected: [], custom: line }
    })
    send({ id: item.id, result: { answers } })
  }
  console.log('  (answered)')
  showNext()
}

const textOf = (content: any[]) => (content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('')

function attach(socket: WebSocket, alreadyOpen: boolean) {
  ws = socket
  ws.on('message', data => {
    const frame = JSON.parse(data.toString())
    if (frame.id !== undefined && frame.method === undefined) {
      const p = pending.get(frame.id)
      pending.delete(frame.id)
      if (frame.error) p?.reject(new Error(`${frame.error.code}: ${frame.error.message}`))
      else p?.resolve(frame.result)
      return
    }
    switch (frame.method) {
      case 'user-question/ask':
        queue.push({ kind: 'question', id: frame.id, params: frame.params })
        if (queue.length === 1) showNext()
        break
      case 'approval/request':
        queue.push({ kind: 'approval', id: frame.id, params: frame.params })
        if (queue.length === 1) showNext()
        break
      case 'session.status':
        if (frame.params.sessionId !== sessionId) break
        busy = frame.params.status === 'running'
        if (!busy && say && sent) setTimeout(() => process.exit(failed ? 1 : 0), 200)
        if (!busy && !say) rl.prompt()
        break
      case 'session.event': {
        if (frame.params.sessionId !== sessionId) break
        const event = frame.params.event
        if (event.type === 'assistant/message') {
          const text = textOf(event.data.message.content)
          if (text) console.log(`circle: ${text}`)
        } else if (event.type === 'tool/call') {
          console.log(`  · ${event.data.name} ${String(event.data.arguments).slice(0, 140)}`)
        } else if (event.type === 'turn/end' && event.data.reason?.kind === 'error') {
          const error = event.data.reason.error ?? {}
          console.log(`! turn failed${error.code ? ` [${error.code}]` : ''}: ${error.message ?? JSON.stringify(event.data.reason)}`)
          failed = true
        }
        break
      }
      case 'circle/agent.hello':
      case 'circle/runtime.exited':
      case 'circle/runtime.started':
      case 'circle/backlog.dropped':
        console.log(`  [host] ${frame.method} ${JSON.stringify(frame.params)}`)
        break
      default:
        break
    }
  })

  const onOpen = async () => {
    try {
      const route = parseModelRef(env.CIRCLE_MODEL || DEFAULT_MODEL_REF)
      const init = await request('initialize', {
        cwd: env.CIRCLE_WORKSPACE_IN_CONTAINER ?? '/workspace',
        ...route,
        approvalRequests: true,
        capabilities: { userQuestions: true },
      })
      await request('session/resume', { sessionId }).then(
        () => console.log(`resumed session ${sessionId}`),
        error => console.log(`session ${sessionId}: ${error.message.includes('already') ? 'live' : 'new'} (${error.message.slice(0, 80)})`),
      )
      console.log(`connected · ${init.serverInfo.name} ${init.serverInfo.version} · ${route.provider} / ${route.model}`)
      if (say) {
        sent = true
        await request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: say }] })
      } else rl.prompt()
    } catch (error) {
      console.error(`setup failed: ${(error as Error).message}`)
      process.exit(1)
    }
  }
  if (alreadyOpen) void onOpen()
  else ws.on('open', () => void onOpen())
  ws.on('close', code => {
    console.log(`disconnected (${code})`)
    process.exit(code === 1000 || code === 1005 ? 0 : 1)
  })
  ws.on('error', error => {
    console.error(`connection failed: ${error.message}`)
    process.exit(1)
  })
}

if (serve) {
  const port = Number(env.CIRCLE_PROBE_PORT ?? 8081)
  const expected = Buffer.from(token)
  const wss = new WebSocketServer({
    port,
    path: '/v1/agent',
    maxPayload: 32 * 1024 * 1024,
    verifyClient: (info, done) => {
      if (token === '') return done(true)
      const given = Buffer.from(/^Bearer\s+(.+)$/i.exec(info.req.headers.authorization ?? '')?.[1] ?? '')
      done(given.length === expected.length && timingSafeEqual(given, expected), 401)
    },
  })
  console.log(`waiting for agent-host on ws://<this machine>:${port}/v1/agent (container: ws://host.docker.internal:${port}/v1/agent)`)
  wss.once('connection', socket => {
    console.log('agent-host dialed in')
    wss.close() // serve one agent connection; later dials are refused
    attach(socket, true)
  })
} else {
  attach(new WebSocket(url, token ? { headers: { authorization: `Bearer ${token}` } } : {}), false)
}

rl.on('line', raw => {
  const line = raw.trim()
  if (!line) return
  if (line === '/quit') return ws.close()
  if (queue.length > 0) return answer(line)
  void request('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: line }] }).catch(error => console.log(`! ${error.message}`))
})

if (say) setTimeout(() => { console.log('timed out'); process.exit(1) }, Number(env.CIRCLE_PROBE_TIMEOUT_MS ?? 180_000)).unref()
