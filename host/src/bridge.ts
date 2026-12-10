// agent-host: owns the dsh SDK runtime (a child process speaking newline-delimited
// JSON-RPC 2.0 on stdio) and exposes it to the Circle gateway over one authenticated
// WebSocket. In production the host dials out to the gateway (`gatewayUrl`) and the
// container opens no inbound port; the listening endpoint (`/v1/dsh`) stays for local
// debugging and the probe. Either way the JSON-RPC roles are the same: the gateway is the
// client, the host (dsh) the server. Frames pass through unchanged except for what keeps
// the runtime usable across gateway reconnects:
//
//   - gateway request ids are remapped, so a new connection can reuse ids freely;
//   - `initialize` reaches dsh once per runtime process; later connections get the cached result;
//   - requests from dsh (user-question/ask, approval/request) wait until a gateway answers,
//     and are sent again to a new connection;
//   - notifications produced while no gateway is connected are kept (bounded) and replayed.
//
// If dsh exits, the host restarts it; the gateway must then `initialize` again and
// `session/resume` its session. The host announces both with `circle/runtime.*` notifications.
// The gateway can ask for a restart with the `circle/runtime.restart` request: dsh has no
// cancel method, and restarting the runtime is its documented way to abandon a turn.
// `circle/attachment.save` puts a file the user sent into the workspace, read-only: dsh's SDK
// protocol takes images inline but has no way to hand it other files.
// `circle/settings.*`, `circle/credentials.*`, `circle/models.list` and `circle/models.discover` carry the user's model
// settings from the gateway into the container (settings.ts): provider keys into dsh's credential
// store, custom provider routes into the file the circle profile reads at startup (applying new
// ones restarts dsh), and the model catalog out. Like attachments, they need only the disk.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { WebSocket, WebSocketServer } from 'ws'
import { ExtensionError, Extensions, type ExtensionsOptions } from './extensions.js'
import { AgentSettings, SETTINGS_FEATURES, SettingsError, type SettingsPaths } from './settings.js'

export const GATEWAY_PATH = '/v1/dsh'

/** Version of the `circle/*` additions on top of the dsh SDK protocol. */
export const HOST_PROTOCOL_VERSION = 2

/** WebSocket close codes shared with the gateway. */
export const CloseCodes = {
  /** A newer connection for the same agent took over. */
  replaced: 4000,
  /** The gateway rejected the agent credential. */
  unauthorized: 4001,
} as const

/** JSON-RPC error codes the host itself produces (server-defined range). */
export const HostErrors = {
  runtimeUnavailable: -32001,
  alreadyInitialized: -32002,
  saveFailed: -32003,
  notFound: -32004,
  parse: -32700,
  invalidRequest: -32600,
  invalidParams: -32602,
} as const

export type RuntimeState = 'starting' | 'running' | 'exited' | 'stopped'

export interface HostOptions {
  /** Runtime command, e.g. ["dsh", "--profile", "circle"]. */
  command: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  /**
   * The agent credential. Sent as `Authorization: Bearer` when dialing the gateway, and
   * required from clients of the listening endpoint. Empty disables auth on the listening
   * endpoint (local development only).
   */
  token: string
  /** Address of the local HTTP server (`/healthz`, and `/v1/dsh` when `listenGateway`). */
  host: string
  port: number
  /** Gateway agent endpoint to dial, e.g. wss://gateway.example/v1/agent. Unset: listen only. */
  gatewayUrl?: string
  /** Accept gateway connections on `/v1/dsh` (debugging, probe). Default: true. */
  listenGateway?: boolean
  /** Reconnect backoff for the dial-out connection: full jitter between 0 and the current delay. */
  dialDelayMs?: { initial: number; max: number }
  /** Delay before redialing after the gateway said another connection took over (4000). */
  replacedDelayMs?: number
  /** Ping interval on the dial-out connection; a missed pong closes it. 0 disables. */
  keepaliveMs?: number
  /** Reported in `circle/agent.hello`. */
  version?: string
  /** Where the user's model settings live; without it the circle/settings.* family is unavailable. */
  settings?: SettingsPaths
  /** Where installed plugin packages live; without it the circle/extensions.* family is unavailable. */
  extensions?: ExtensionsOptions
  /** Notifications kept while no gateway is connected. */
  backlogLimit?: number
  /** First restart delay after the runtime exits; doubles up to 30 s. */
  restartDelayMs?: number
  log?: (line: string) => void
}

type Id = string | number
interface JsonRpcFrame {
  jsonrpc?: string
  id?: Id | null
  method?: string
  params?: unknown
  result?: unknown
  error?: unknown
}

interface Outbound {
  conn: WebSocket
  originalId: Id
  method: string
}

const isId = (value: unknown): value is Id => typeof value === 'string' || typeof value === 'number'

export class AgentHost {
  private child: ChildProcessWithoutNullStreams | undefined
  private state: RuntimeState = 'stopped'
  private restarts = 0
  private restartTimer: NodeJS.Timeout | undefined
  private restartDelay: number
  private stopping = false
  /** Set by circle/runtime.restart: respawn immediately instead of backing off. */
  private restartRequested = false

  private initialized: { params: string; result: unknown } | undefined
  private initializing: { params: string; waiters: { conn: WebSocket; id: Id }[] } | undefined

  private conn: WebSocket | undefined
  private nextId = 1
  private readonly outbound = new Map<number, Outbound>()
  /** Requests from the runtime still waiting for an answer, keyed by JSON id. */
  private readonly runtimeRequests = new Map<string, string>()
  private backlog: string[] = []
  private dropped = 0

  private server: Server | undefined
  private wss: WebSocketServer | undefined
  private readonly log: (line: string) => void
  private readonly settings: AgentSettings | undefined
  private readonly extensions: Extensions | undefined

  private dialing: WebSocket | undefined
  private dialTimer: NodeJS.Timeout | undefined
  private dialFailures = 0
  private lastDialError: string | undefined

  constructor(private readonly options: HostOptions) {
    this.restartDelay = options.restartDelayMs ?? 1000
    this.log = options.log ?? (() => {})
    this.settings = options.settings ? new AgentSettings(options.settings, options.env ?? process.env) : undefined
    this.extensions = options.extensions ? new Extensions({ log: line => this.log(line), ...options.extensions }) : undefined
  }

  /** Starts the runtime and the gateway endpoint; resolves with the listening URL. */
  async start(): Promise<string> {
    this.stopping = false
    this.spawnRuntime()
    const url = await this.listen()
    if (this.options.gatewayUrl) this.dial()
    return url
  }

  status() {
    return {
      ok: this.state === 'running',
      runtime: this.state,
      initialized: this.initialized !== undefined,
      gatewayConnected: this.conn !== undefined,
      gatewayMode: this.options.gatewayUrl ? 'dial' : 'listen',
      ...(this.lastDialError ? { lastDialError: this.lastDialError } : {}),
      pendingRuntimeRequests: this.runtimeRequests.size,
      backlog: this.backlog.length,
      restarts: this.restarts,
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    if (this.dialTimer) clearTimeout(this.dialTimer)
    for (const client of this.wss?.clients ?? []) client.close(1001, 'agent host stopping')
    this.dialing?.close(1001, 'agent host stopping')
    if (this.conn && this.conn !== this.dialing) this.conn.close(1001, 'agent host stopping')
    await this.stopRuntime()
    await new Promise<void>(resolve => {
      this.wss?.close()
      if (this.server) this.server.close(() => resolve())
      else resolve()
    })
  }

  // ---------------------------------------------------------------- runtime

  private spawnRuntime(): void {
    const [command, ...args] = this.options.command
    if (!command) throw new Error('empty runtime command')
    this.state = 'starting'
    const child = spawn(command, args, {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.stderr.on('data', chunk => process.stderr.write(chunk))
    child.once('spawn', () => {
      this.state = 'running'
      this.log(`runtime started (pid ${child.pid})`)
      this.toGateway(JSON.stringify({ jsonrpc: '2.0', method: 'circle/runtime.started', params: { restarts: this.restarts } }), true)
    })
    child.once('error', error => this.log(`runtime failed to start: ${error.message}`))
    child.once('exit', (code, signal) => this.onRuntimeExit(child, code, signal))
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => this.fromRuntime(line))
  }

  private onRuntimeExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return
    this.child = undefined
    this.state = this.stopping ? 'stopped' : 'exited'
    this.initialized = undefined
    if (this.initializing) {
      for (const waiter of this.initializing.waiters) this.replyError(waiter.conn, waiter.id, HostErrors.runtimeUnavailable, 'runtime exited during initialize')
      this.initializing = undefined
    }
    for (const [, pending] of this.outbound) {
      this.replyError(pending.conn, pending.originalId, HostErrors.runtimeUnavailable, `runtime exited before answering ${pending.method}`)
    }
    this.outbound.clear()
    this.runtimeRequests.clear()
    this.log(`runtime exited (code ${code}, signal ${signal})`)
    if (this.stopping) return
    const requested = this.restartRequested
    this.restartRequested = false
    this.toGateway(JSON.stringify({ jsonrpc: '2.0', method: 'circle/runtime.exited', params: { code, signal, requested } }), true)
    let delay = this.restartDelay
    if (requested) {
      delay = 0
      this.restartDelay = this.options.restartDelayMs ?? 1000
    } else {
      this.restartDelay = Math.min(this.restartDelay * 2, 30_000)
    }
    this.restartTimer = setTimeout(() => {
      this.restarts += 1
      this.spawnRuntime()
    }, delay)
  }

  private async stopRuntime(): Promise<void> {
    const child = this.child
    if (!child) return
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
    const wait = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms).unref())])
    // Polite: protocol shutdown, then EOF on stdin, then signals.
    this.writeRuntime({ jsonrpc: '2.0', id: `host-shutdown-${this.nextId++}`, method: 'shutdown' })
    if (await wait(3000)) return
    child.stdin.end()
    if (await wait(3000)) return
    child.kill('SIGTERM')
    if (await wait(3000)) return
    child.kill('SIGKILL')
    await exited
  }

  private writeRuntime(frame: JsonRpcFrame): boolean {
    const child = this.child
    if (!child || this.state !== 'running' || !child.stdin.writable) return false
    child.stdin.write(`${JSON.stringify(frame)}\n`)
    return true
  }

  private fromRuntime(line: string): void {
    if (line.trim() === '') return
    let frame: JsonRpcFrame
    try {
      frame = JSON.parse(line)
    } catch {
      this.log(`runtime wrote a non-JSON line, dropped: ${line.slice(0, 120)}`)
      return
    }
    if (frame.method !== undefined && isId(frame.id)) {
      // Runtime -> host request: hold it until some gateway answers.
      this.runtimeRequests.set(JSON.stringify(frame.id), line)
      this.toGateway(line, false)
      return
    }
    if (frame.method !== undefined) {
      this.toGateway(line, true)
      return
    }
    if (typeof frame.id === 'number' && this.outbound.has(frame.id)) {
      this.onRuntimeResponse(frame.id, frame)
      return
    }
    if (typeof frame.id === 'string' && frame.id.startsWith('host-')) return // our own shutdown
    this.log(`runtime answered an unknown id ${JSON.stringify(frame.id)}, dropped`)
  }

  private onRuntimeResponse(bridgeId: number, frame: JsonRpcFrame): void {
    const pending = this.outbound.get(bridgeId)!
    this.outbound.delete(bridgeId)
    if (pending.method === 'initialize' && this.initializing) {
      const { params, waiters } = this.initializing
      this.initializing = undefined
      if (frame.error === undefined) this.initialized = { params, result: frame.result }
      for (const waiter of waiters) this.send(waiter.conn, { ...frame, jsonrpc: '2.0', id: waiter.id })
      return
    }
    this.send(pending.conn, { ...frame, jsonrpc: '2.0', id: pending.originalId })
  }

  // ---------------------------------------------------------------- gateway

  private listen(): Promise<string> {
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/healthz') {
        const status = this.status()
        res.writeHead(status.ok ? 200 : 503, { 'content-type': 'application/json' })
        res.end(JSON.stringify(status))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"ok":false,"error":"not found"}')
    })
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })
    server.on('upgrade', (req, socket, head) => {
      if (this.options.listenGateway === false || new URL(req.url ?? '/', 'http://local').pathname !== GATEWAY_PATH) {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
        return
      }
      if (!authorized(req, this.options.token)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
        return
      }
      wss.handleUpgrade(req, socket, head, ws => this.onConnection(ws))
    })
    this.server = server
    this.wss = wss
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.options.host, () => {
        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : this.options.port
        resolve(`http://${this.options.host}:${port}`)
      })
    })
  }

  // ---------------------------------------------------------------- dial-out

  /** Connects to the gateway's agent endpoint and keeps reconnecting until stopped. */
  private dial(): void {
    if (this.stopping || !this.options.gatewayUrl) return
    const ws = new WebSocket(this.options.gatewayUrl, {
      headers: this.options.token ? { authorization: `Bearer ${this.options.token}` } : {},
      maxPayload: 32 * 1024 * 1024,
      handshakeTimeout: 15_000,
    })
    this.dialing = ws
    let opened = false
    let closeCode: number | undefined
    let alive = true
    let keepalive: NodeJS.Timeout | undefined

    ws.on('unexpected-response', (_req, res) => {
      closeCode = res.statusCode === 401 || res.statusCode === 403 ? CloseCodes.unauthorized : undefined
      this.lastDialError = `gateway answered HTTP ${res.statusCode}`
      res.resume()
      ws.terminate()
    })
    ws.on('error', error => {
      // terminate() after an HTTP rejection also emits an abort error; keep the HTTP status.
      if (closeCode !== CloseCodes.unauthorized) this.lastDialError = error.message
    })
    ws.on('open', () => {
      opened = true
      this.dialFailures = 0
      this.lastDialError = undefined
      this.log(`connected to gateway ${redact(this.options.gatewayUrl!)}`)
      const every = this.options.keepaliveMs ?? 30_000
      if (every > 0) {
        ws.on('pong', () => { alive = true })
        keepalive = setInterval(() => {
          if (!alive) return ws.terminate()
          alive = false
          ws.ping()
        }, every)
        keepalive.unref()
      }
      this.onConnection(ws)
    })
    ws.on('close', (code, reason) => {
      if (keepalive) clearInterval(keepalive)
      if (this.dialing === ws) this.dialing = undefined
      closeCode ??= code
      if (opened) this.log(`gateway connection closed (${code}${reason.length ? ` ${reason.toString()}` : ''})`)
      else this.log(`could not reach gateway: ${this.lastDialError ?? `closed ${code}`}`)
      this.scheduleDial(closeCode)
    })
  }

  private scheduleDial(closeCode: number | undefined): void {
    if (this.stopping) return
    const { initial, max } = this.options.dialDelayMs ?? { initial: 1000, max: 60_000 }
    let delay: number
    if (closeCode === CloseCodes.replaced) {
      // Another container holds this credential. Don't fight over the slot; check back later.
      delay = this.options.replacedDelayMs ?? 5 * 60_000
    } else if (closeCode === CloseCodes.unauthorized) {
      delay = max
    } else {
      // Full jitter, so a gateway redeploy doesn't get every agent back at the same moment.
      const ceiling = Math.min(initial * 2 ** this.dialFailures, max)
      this.dialFailures += 1
      delay = Math.max(Math.round(Math.random() * ceiling), Math.min(initial, 250))
    }
    this.log(`redialing gateway in ${Math.round(delay / 100) / 10}s`)
    this.dialTimer = setTimeout(() => this.dial(), delay)
  }

  // ---------------------------------------------------------------- connections

  private onConnection(ws: WebSocket): void {
    const previous = this.conn
    this.conn = ws
    if (previous) previous.close(CloseCodes.replaced, 'replaced by a newer gateway connection')
    this.log('gateway connected')

    this.send(ws, {
      jsonrpc: '2.0',
      method: 'circle/agent.hello',
      params: {
        protocol: HOST_PROTOCOL_VERSION,
        host: { version: this.options.version ?? '0.0.0' },
        features: this.settings ? [...SETTINGS_FEATURES] : [],
        runtime: { state: this.state, initialized: this.initialized !== undefined, restarts: this.restarts },
      },
    })
    // Catch the new connection up: missed notifications, then questions still open.
    if (this.dropped > 0) {
      this.send(ws, { jsonrpc: '2.0', method: 'circle/backlog.dropped', params: { count: this.dropped } })
      this.dropped = 0
    }
    for (const line of this.backlog) ws.send(line)
    this.backlog = []
    for (const line of this.runtimeRequests.values()) ws.send(line)

    ws.on('message', (data, isBinary) => {
      if (isBinary) return this.replyError(ws, null, HostErrors.invalidRequest, 'send JSON text frames')
      this.fromGateway(ws, data.toString())
    })
    ws.on('close', () => {
      if (this.conn === ws) this.conn = undefined
      this.log('gateway disconnected')
    })
  }

  private fromGateway(ws: WebSocket, text: string): void {
    let frame: JsonRpcFrame
    try {
      frame = JSON.parse(text)
    } catch {
      return this.replyError(ws, null, HostErrors.parse, 'frame is not valid JSON')
    }
    if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) {
      return this.replyError(ws, null, HostErrors.invalidRequest, 'frame must be a JSON-RPC object (batches are not supported)')
    }

    // Answer to a runtime request.
    if (frame.method === undefined && isId(frame.id)) {
      const key = JSON.stringify(frame.id)
      if (!this.runtimeRequests.has(key)) return // late or duplicate answer
      this.runtimeRequests.delete(key)
      this.writeRuntime({ ...frame, jsonrpc: '2.0' })
      return
    }
    if (typeof frame.method !== 'string') return this.replyError(ws, frame.id ?? null, HostErrors.invalidRequest, 'missing method')

    // Notification to the runtime.
    if (!isId(frame.id)) {
      this.writeRuntime({ ...frame, jsonrpc: '2.0' })
      return
    }

    // Needs only the disk, so it works while dsh restarts.
    if (frame.method === 'circle/attachment.save') return void this.onAttachmentSave(ws, frame.id, frame.params)
    if (this.settings && /^circle\/(settings|credentials|context)\.|^circle\/models\.(list|discover)$/.test(frame.method)) {
      return void this.onSettingsCall(ws, frame.id, frame.method, frame.params)
    }
    if (this.extensions && frame.method.startsWith('circle/extensions.')) return void this.onExtensionsCall(ws, frame.id, frame.method, frame.params)
    if (this.state !== 'running') {
      return this.replyError(ws, frame.id, HostErrors.runtimeUnavailable, `runtime is ${this.state}`)
    }
    if (frame.method === 'initialize') return this.onInitialize(ws, frame.id, frame.params)
    if (frame.method === 'circle/runtime.restart') return void this.onRestartRequest(ws, frame.id)

    const bridgeId = this.nextId++
    this.outbound.set(bridgeId, { conn: ws, originalId: frame.id, method: frame.method })
    this.writeRuntime({ ...frame, jsonrpc: '2.0', id: bridgeId })
  }

  private onInitialize(ws: WebSocket, id: Id, params: unknown): void {
    const key = JSON.stringify(params ?? null)
    if (this.initialized) {
      if (this.initialized.params !== key) {
        return this.replyError(ws, id, HostErrors.alreadyInitialized, 'runtime is already initialized with different parameters; restart the container to change them')
      }
      return this.send(ws, { jsonrpc: '2.0', id, result: this.initialized.result })
    }
    if (this.initializing) {
      if (this.initializing.params !== key) {
        return this.replyError(ws, id, HostErrors.alreadyInitialized, 'runtime is being initialized with different parameters')
      }
      this.initializing.waiters.push({ conn: ws, id })
      return
    }
    this.initializing = { params: key, waiters: [{ conn: ws, id }] }
    const bridgeId = this.nextId++
    this.outbound.set(bridgeId, { conn: ws, originalId: id, method: 'initialize' })
    this.writeRuntime({ jsonrpc: '2.0', id: bridgeId, method: 'initialize', params })
  }

  /** Stops the runtime (protocol shutdown first) and starts it again right away. */
  private async onRestartRequest(ws: WebSocket, id: Id): Promise<void> {
    if (this.restartRequested) return this.replyError(ws, id, HostErrors.runtimeUnavailable, 'a restart is already in progress')
    this.log('runtime restart requested by the gateway')
    await this.restartRuntime()
    this.send(ws, { jsonrpc: '2.0', id, result: {} })
  }

  private async restartRuntime(): Promise<void> {
    this.restartRequested = true
    await this.stopRuntime()
  }

  /** circle/extensions.list / install / set / remove: packages the user installs (see extensions.ts). Disk only. */
  private async onExtensionsCall(ws: WebSocket, id: Id, method: string, params: unknown): Promise<void> {
    const extensions = this.extensions!
    try {
      switch (method) {
        case 'circle/extensions.list':
          return this.send(ws, { jsonrpc: '2.0', id, result: { extensions: await extensions.list() } })
        case 'circle/extensions.install':
          return this.send(ws, { jsonrpc: '2.0', id, result: { extension: await extensions.install(params) } })
        case 'circle/extensions.set':
          return this.send(ws, { jsonrpc: '2.0', id, result: { extension: await extensions.setEnabled(params) } })
        case 'circle/extensions.remove':
          await extensions.remove(params)
          return this.send(ws, { jsonrpc: '2.0', id, result: { ok: true } })
        default:
          return this.replyError(ws, id, -32601, `agent-host does not handle ${method}`)
      }
    } catch (error) {
      if (error instanceof ExtensionError) {
        const code = error.kind === 'invalid' ? HostErrors.invalidParams : error.kind === 'not_found' ? HostErrors.notFound : HostErrors.saveFailed
        return this.replyError(ws, id, code, error.message)
      }
      this.log(`extensions call ${method} failed: ${(error as Error).message}`)
      return this.replyError(ws, id, HostErrors.saveFailed, `安装失败：${(error as Error).message}`)
    }
  }

  /** The circle/settings.*, circle/credentials.* and circle/models.* family (see settings.ts). */
  private async onSettingsCall(ws: WebSocket, id: Id, method: string, params: unknown): Promise<void> {
    const settings = this.settings!
    const p = (params ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'circle/settings.status':
          return this.send(ws, { jsonrpc: '2.0', id, result: { features: [...SETTINGS_FEATURES], hash: await settings.settingsHash() } })
        case 'circle/settings.apply': {
          const { changed } = await settings.apply(params)
          // dsh reads the routes when it starts. A process that is starting may have read the old
          // file already, so it restarts too; one that is waiting to respawn will read the new one.
          const restarting = changed && this.child !== undefined && !this.restartRequested
          this.log(changed ? `model settings updated${restarting ? '; restarting the runtime' : ''}` : 'model settings unchanged')
          this.send(ws, { jsonrpc: '2.0', id, result: { changed, restarting } })
          if (restarting) await this.restartRuntime()
          return
        }
        case 'circle/credentials.status': {
          const names = Array.isArray(p.names) ? p.names.filter((n): n is string => typeof n === 'string') : []
          return this.send(ws, { jsonrpc: '2.0', id, result: { credentials: await settings.credentialStatus(names) } })
        }
        case 'circle/credentials.set': {
          const status = await settings.setCredential(p.name, p.value)
          this.log(`credential ${String(p.name)} stored`) // never the value
          return this.send(ws, { jsonrpc: '2.0', id, result: status })
        }
        case 'circle/credentials.unset': {
          const status = await settings.unsetCredential(p.name)
          this.log(`credential ${String(p.name)} removed`)
          return this.send(ws, { jsonrpc: '2.0', id, result: status })
        }
        case 'circle/models.list':
          return this.send(ws, { jsonrpc: '2.0', id, result: await settings.modelCatalog() })
        case 'circle/models.discover':
          return this.send(ws, { jsonrpc: '2.0', id, result: await settings.discoverModels(params) })
        case 'circle/context.report':
          return this.send(ws, { jsonrpc: '2.0', id, result: await settings.contextReport() })
        case 'circle/context.memory.get':
          return this.send(ws, { jsonrpc: '2.0', id, result: await settings.readMemory() })
        case 'circle/context.memory.set': {
          const result = await settings.writeMemory(params)
          this.log('memory (USER.md) saved')
          return this.send(ws, { jsonrpc: '2.0', id, result })
        }
        default:
          return this.replyError(ws, id, -32601, `agent-host does not handle ${method}`)
      }
    } catch (error) {
      if (error instanceof SettingsError) return this.replyError(ws, id, error.kind === 'invalid' ? HostErrors.invalidParams : HostErrors.saveFailed, error.message)
      return this.replyError(ws, id, HostErrors.saveFailed, 'settings call failed')
    }
  }

  /**
   * `{ id, name, data }` (data in base64) -> `{ path }`: writes the file to
   * `<cwd>/attachments/<id>/<name>`, read-only. Saving the same attachment again (a retry after
   * a reconnect) answers the same path.
   */
  private async onAttachmentSave(ws: WebSocket, id: Id, params: unknown): Promise<void> {
    const p = (params ?? {}) as { id?: unknown; name?: unknown; data?: unknown }
    if (typeof p.id !== 'string' || !/^[\w-]{1,64}$/.test(p.id) || typeof p.name !== 'string' || typeof p.data !== 'string') {
      return this.replyError(ws, id, HostErrors.invalidParams, 'circle/attachment.save needs { id, name, data }')
    }
    const bytes = Buffer.from(p.data, 'base64')
    const dir = join(this.options.cwd, 'attachments', p.id)
    const path = join(dir, attachmentName(p.name))
    try {
      const existing = await stat(path).catch(() => undefined)
      if (existing?.size !== bytes.length) {
        await mkdir(dir, { recursive: true })
        const partial = `${path}.part`
        await rm(partial, { force: true }) // left read-only by an earlier attempt
        await writeFile(partial, bytes)
        await chmod(partial, 0o444)
        await rename(partial, path)
        this.log(`saved attachment ${p.id} (${bytes.length} bytes)`)
      }
    } catch (error) {
      return this.replyError(ws, id, HostErrors.saveFailed, `could not save the file: ${(error as Error).message}`)
    }
    this.send(ws, { jsonrpc: '2.0', id, result: { path } })
  }

  /** Sends a runtime frame to the current gateway, or keeps it when none is connected. */
  private toGateway(line: string, keepIfOffline: boolean): void {
    const ws = this.conn
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(line)
      return
    }
    if (!keepIfOffline) return // runtime requests are replayed from runtimeRequests instead
    this.backlog.push(line)
    const limit = this.options.backlogLimit ?? 5000
    if (this.backlog.length > limit) {
      this.dropped += this.backlog.length - limit
      this.backlog.splice(0, this.backlog.length - limit)
    }
  }

  private send(ws: WebSocket, frame: JsonRpcFrame): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame))
  }

  private replyError(ws: WebSocket, id: Id | null, code: number, message: string): void {
    this.send(ws, { jsonrpc: '2.0', id, error: { code, message } })
  }
}

/** A file name safe to create in one directory: no separators, control characters or dot names. */
export function attachmentName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  return clean === '' || /^\.+$/.test(clean) ? 'file' : clean.replace(/\.part$/, '_part')
}

function authorized(req: IncomingMessage, token: string): boolean {
  if (token === '') return true
  const given = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? ''
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Hides credentials that might sit in a URL's userinfo or query before logging it. */
function redact(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    return parsed.toString()
  } catch {
    return '<invalid url>'
  }
}
