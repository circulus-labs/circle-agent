#!/usr/bin/env node
// Container entry: starts dsh's SDK runtime with the circle profile and connects it to the gateway.
//
//   CIRCLE_GATEWAY_URL set    dial out to the gateway's agent endpoint (production; no inbound port)
//   CIRCLE_GATEWAY_URL unset  listen on /v1/dsh for a gateway or the probe (local development)
//
// Model settings from the gateway (settings.ts): CIRCLE_SETTINGS_FILE (custom provider routes,
// read by the circle profile), $DSH_HOME/.credentials.yaml (provider keys), and the model catalog
// at $CIRCLE_HOME/models.json. The image sets all three locations.
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgentHost, GATEWAY_PATH } from './bridge.js'

const env = process.env
const log = (line: string) => console.log(`[agent-host] ${line}`)

const token = env.CIRCLE_AGENT_TOKEN || (env.CIRCLE_AGENT_TOKEN_FILE ? await readTokenFile(env.CIRCLE_AGENT_TOKEN_FILE) : '')
if (token === '' && env.CIRCLE_AGENT_ALLOW_NO_AUTH !== '1') {
  console.error('[agent-host] No agent credential. Set CIRCLE_AGENT_TOKEN or CIRCLE_AGENT_TOKEN_FILE, or CIRCLE_AGENT_ALLOW_NO_AUTH=1 for local development.')
  process.exit(1)
}

const gatewayUrl = env.CIRCLE_GATEWAY_URL?.trim() || undefined
if (gatewayUrl && !/^wss?:\/\//.test(gatewayUrl)) {
  console.error('[agent-host] CIRCLE_GATEWAY_URL must start with ws:// or wss://')
  process.exit(1)
}
// The listening endpoint defaults to on only when there is no gateway to dial.
const listenGateway = env.CIRCLE_AGENT_LISTEN ? env.CIRCLE_AGENT_LISTEN === '1' : gatewayUrl === undefined

let version = '0.0.0'
try {
  version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? version
} catch {
  // Running from an unusual layout; the version is informational only.
}

// A JSON array when the path may contain spaces (the macOS app), else words.
const runtimeCommand = env.CIRCLE_RUNTIME_COMMAND ?? 'dsh --profile circle'
const command: string[] = runtimeCommand.startsWith('[') ? JSON.parse(runtimeCommand) : runtimeCommand.split(' ').filter(Boolean)
const host = new AgentHost({
  command,
  cwd: env.CIRCLE_WORKSPACE ?? process.cwd(),
  token,
  host: env.CIRCLE_AGENT_HOST ?? '127.0.0.1',
  port: Number(env.CIRCLE_AGENT_PORT ?? 8787),
  gatewayUrl,
  listenGateway,
  version,
  settings: {
    settingsFile: env.CIRCLE_SETTINGS_FILE ?? join(homedir(), '.circle', 'settings.json'),
    credentialsFile: join(env.DSH_HOME ?? join(homedir(), '.dsh'), '.credentials.yaml'),
    modelsFile: join(env.CIRCLE_HOME ?? '/opt/circle', 'models.json'),
    contextReportFile: join(env.DSH_HOME ?? join(homedir(), '.dsh'), 'circle-context.json'),
    memoryFile: join(env.CIRCLE_WORKSPACE ?? process.cwd(), 'USER.md'),
  },
  extensions: { root: join(env.DSH_HOME ?? join(homedir(), '.dsh'), 'circle-extensions') },
  log,
})

const url = await host.start()
log(`agent-host ${version}, runtime: ${command.join(' ')}`)
log(`health on ${url}/healthz${listenGateway ? `, gateway endpoint ${url}${GATEWAY_PATH}` : ''}`)
if (gatewayUrl) log('dialing the gateway (see "connected to gateway" below)')
if (token === '') log('warning: auth is off (CIRCLE_AGENT_ALLOW_NO_AUTH=1)')

let stopping = false
const stop = async (signal: string) => {
  if (stopping) return
  stopping = true
  log(`${signal}: stopping`)
  await host.stop()
  process.exit(0)
}
process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))

/**
 * Reads the agent credential from a file, e.g. one the self-hosted gateway writes into a
 * shared volume on first start. Waits for it to appear, since both services start together.
 */
async function readTokenFile(path: string): Promise<string> {
  const deadline = Date.now() + Number(env.CIRCLE_AGENT_TOKEN_WAIT_MS ?? 120_000)
  let announced = false
  for (;;) {
    try {
      const value = (await readFile(path, 'utf8')).trim()
      if (value !== '') return value
    } catch {
      // not written yet
    }
    if (Date.now() > deadline) return ''
    if (!announced) log(`waiting for the agent credential at ${path}`)
    announced = true
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}
