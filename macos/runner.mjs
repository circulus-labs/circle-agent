#!/usr/bin/env node
// Native macOS desktop supervisor for Circle Agent.
// Runs inside Circle.app (`Contents/Resources/agent-runtime/macos/runner.mjs`) without Docker:
//   - locks the agent workspace to `~/.circle/workspace` (`CIRCLE_WORKSPACE_LOCK=1`)
//   - isolates Circle's own state (`~/.circle/home`, `~/.circle/browser`, `~/.circle/dsh`)
//   - starts browserd (when Chrome/Chromium is present), home (connected to circulus.top relay),
//     and agent-host (`dsh --profile circle`)
//   - writes `~/.circle/run/latest-pairing-code` (mode 600) so the Tauri desktop shell can
//     complete end-to-end Noise IK pairing automatically after account sign-in.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const runtimeDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const nodeBin = process.execPath
const args = process.argv.slice(2)
const argValue = flag => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

const stateDir = resolve(argValue('--state-dir') ?? process.env.CIRCLE_STATE_DIR ?? join(homedir(), '.circle'))
const workspaceDir = resolve(process.env.CIRCLE_WORKSPACE ?? join(stateDir, 'workspace'))
const homeDataDir = join(stateDir, 'home')
const browserDir = join(stateDir, 'browser')
const secretsDir = join(stateDir, 'secrets')
const dshHome = join(stateDir, 'dsh')
const dshAgentsHome = join(stateDir, 'agents')
const runDir = join(stateDir, 'run')
const parentPid = Number(argValue('--parent-pid') ?? 0)

function ensureDir(path, mode) {
  mkdirSync(path, { recursive: true, mode })
  try {
    chmodSync(path, mode)
  } catch {
    // ignore
  }
}

ensureDir(stateDir, 0o700)
ensureDir(workspaceDir, 0o755)
ensureDir(join(workspaceDir, '.tmp'), 0o700)
ensureDir(homeDataDir, 0o700)
ensureDir(browserDir, 0o700)
ensureDir(secretsDir, 0o700)
ensureDir(join(dshHome, 'profiles'), 0o700)
ensureDir(dshAgentsHome, 0o700)
ensureDir(runDir, 0o700)

// Terminate any stale previous runner recorded in runner.pid.
const pidFile = join(runDir, 'runner.pid')
if (existsSync(pidFile)) {
  const oldPid = Number(readFileSync(pidFile, 'utf8').trim())
  // The number may belong to some other program by now: only ever stop a runner.
  const commandOf = pid => spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? ''
  const isRunner = () => oldPid > 1 && oldPid !== process.pid && commandOf(oldPid).includes('macos/runner.mjs')
  if (isRunner()) {
    try {
      process.kill(oldPid, 'SIGTERM')
    } catch {
      // already gone
    }
    for (let i = 0; i < 50 && isRunner(); i++) await new Promise(r => setTimeout(r, 100))
  }
}
writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })

// Link the bundled circle profile into ~/.circle/dsh/profiles/circle.
const profileLink = join(dshHome, 'profiles', 'circle')
const bundledProfile = join(runtimeDir, 'dsh-home', 'profiles', 'circle')
function linkProfile() {
  rmSync(profileLink, { recursive: true, force: true })
  // A copy: dsh writes into its profile, and the app bundle is signed and may be read-only.
  cpSync(bundledProfile, profileLink, { recursive: true, verbatimSymlinks: true })
}
linkProfile()

// Ensure local agent-to-home bearer token exists.
const agentTokenFile = join(homeDataDir, 'agent-token')
function ensureAgentToken() {
  if (existsSync(agentTokenFile) && readFileSync(agentTokenFile, 'utf8').trim()) return
  const tok = `cat_${randomBytes(32).toString('base64url')}`
  writeFileSync(agentTokenFile, `${tok}\n`, { mode: 0o600 })
}
ensureAgentToken()

// No account: the agent proves a key of its own to the relay (circle-gateway relay-key.ts).
const relayUrl = process.env.CIRCLE_RELAY_URL?.trim() || 'wss://circulus.top/v2/agent'
const relayPublicUrl = process.env.CIRCLE_RELAY_PUBLIC_URL?.trim() || new URL(relayUrl.replace(/^ws/, 'http')).origin

async function pickPort(preferred) {
  const check = port =>
    new Promise((resolvePort, rejectPort) => {
      const srv = createServer()
      srv.unref()
      srv.on('error', rejectPort)
      srv.listen(port, '127.0.0.1', () => {
        const chosen = srv.address().port
        srv.close(() => resolvePort(chosen))
      })
    })
  try {
    return await check(preferred)
  } catch {
    return await check(0)
  }
}

function findMacBrowserExecutable() {
  if (process.env.CIRCLE_BROWSER_EXECUTABLE && existsSync(process.env.CIRCLE_BROWSER_EXECUTABLE)) {
    return process.env.CIRCLE_BROWSER_EXECUTABLE
  }
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ]
  return candidates.find(p => existsSync(p))
}

// The Mac app connects to the home server's loopback entry directly and keeps its address, so
// the port should stay the same from one start to the next.
const clientPortFile = join(homeDataDir, 'client-port')
const savedClientPort = (() => {
  try {
    return Number(readFileSync(clientPortFile, 'utf8').trim()) || undefined
  } catch {
    return undefined
  }
})()
const clientPort = await pickPort(Number(process.env.GATEWAY_CLIENT_PORT ?? savedClientPort ?? 18080))
mkdirSync(homeDataDir, { recursive: true, mode: 0o700 })
writeFileSync(clientPortFile, `${clientPort}\n`, { mode: 0o600 })
const gatewayAgentPort = await pickPort(Number(process.env.GATEWAY_AGENT_PORT ?? 18081))
const agentHostPort = await pickPort(Number(process.env.CIRCLE_AGENT_PORT ?? 18787))

const browserSock = join(runDir, 'browser.sock')
const browserAdminSock = join(runDir, 'browser-admin.sock')
for (const sock of [browserSock, browserAdminSock]) {
  try {
    unlinkSync(sock)
  } catch {
    // ignore
  }
}

const pairCodeFile = join(runDir, 'latest-pairing-code')
const statusFile = join(runDir, 'status.json')
// Both are this run's: an old "connected" must not pass for a new one.
rmSync(pairCodeFile, { force: true })
rmSync(statusFile, { force: true })

const basePath = `${dirname(nodeBin)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
const children = []
let stopping = false

function updateStatus(patch) {
  let prev = {}
  try {
    prev = JSON.parse(readFileSync(statusFile, 'utf8'))
  } catch {
    // ignore
  }
  const next = { ...prev, ...patch, pid: process.pid, updatedAt: Date.now() }
  writeFileSync(statusFile, JSON.stringify(next, null, 2), { mode: 0o600 })
}

updateStatus({ state: 'starting', workspace: workspaceDir })

const RESTART_MS = [1000, 2000, 5000, 15000, 30000]

function spawnService(label, scriptPath, extraEnv, onLine, attempt = 0) {
  const startedAt = Date.now()
  const child = spawn(nodeBin, [scriptPath], {
    cwd: workspaceDir,
    env: {
      ...process.env,
      PATH: basePath,
      TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Singapore',
      CIRCLE_HOME: runtimeDir,
      CIRCLE_STATE_DIR: stateDir,
      CIRCLE_WORKSPACE: workspaceDir,
      DSH_TELEMETRY_DISABLED: '1',
      NPM_CONFIG_UPDATE_NOTIFIER: 'false',
      NODE_NO_WARNINGS: '1',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)

  let outBuf = ''
  child.stdout.on('data', chunk => {
    outBuf += chunk.toString('utf8')
    const lines = outBuf.split('\n')
    outBuf = lines.pop() ?? ''
    for (const line of lines) {
      onLine?.(line)
      if (!line.includes('circle://pair?')) process.stdout.write(`[${label}] ${line}\n`)
    }
  })
  child.stderr.on('data', chunk => {
    const text = chunk.toString('utf8')
    if (!text.includes('circle://pair?')) process.stderr.write(`[${label}] ${text}`)
  })
  child.on('exit', code => {
    children.splice(children.indexOf(child), 1)
    if (stopping) return
    // One that had been running for a while starts over from the shortest wait.
    const next = Date.now() - startedAt > 60_000 ? 0 : attempt
    const wait = RESTART_MS[Math.min(next, RESTART_MS.length - 1)]
    process.stderr.write(`[runner] ${label} exited (${code}); starting it again in ${wait / 1000}s\n`)
    setTimeout(() => !stopping && spawnService(label, scriptPath, extraEnv, onLine, next + 1), wait)
  })
  return child
}

// 1. Optional browserd if a Chromium-based browser is installed on this Mac.
const chromeBin = findMacBrowserExecutable()
const hasBrowser = Boolean(chromeBin)
if (chromeBin) {
  spawnService('browserd', join(runtimeDir, 'browserd', 'bin.js'), {
    HOME: browserDir,
    CIRCLE_BROWSER_DIR: browserDir,
    CIRCLE_SECRETS_KEY_FILE: join(secretsDir, 'secrets.key'),
    CIRCLE_BROWSER_SOCKET: browserSock,
    CIRCLE_BROWSER_ADMIN_SOCKET: browserAdminSock,
    CIRCLE_BROWSER_CHANNEL: '',
    CIRCLE_BROWSER_EXECUTABLE: chromeBin,
    CIRCLE_UPLOAD_ROOTS: workspaceDir,
  })
}

// 2. Home server (connects out to circulus.top relay over E2E Noise IK).
spawnService(
  'home',
  join(runtimeDir, 'home', 'dist', 'bin.js'),
  {
    HOME: homeDataDir,
    GATEWAY_DATA_DIR: homeDataDir,
    GATEWAY_CLIENT_HOST: '127.0.0.1',
    GATEWAY_CLIENT_PORT: String(clientPort),
    GATEWAY_AGENT_HOST: '127.0.0.1',
    GATEWAY_AGENT_PORT: String(gatewayAgentPort),
    GATEWAY_AGENT_TOKEN_FILE: agentTokenFile,
    CIRCLE_RELAY_URL: relayUrl,
    CIRCLE_RELAY_PUBLIC_URL: relayPublicUrl,
    // An account's credential, inherited from anywhere, would change which agent this is.
    CIRCLE_RELAY_TOKEN: '',
    CIRCLE_RELAY_TOKEN_FILE: '',
    CIRCLE_PAIRING: 'always',
    ...(hasBrowser ? { CIRCLE_BROWSER_ADMIN_SOCKET: browserAdminSock } : {}),
  },
  line => {
    const m = line.match(/circle:\/\/pair\?\S+/)
    if (m) {
      writeFileSync(pairCodeFile, `${m[0]}\n`, { mode: 0o600 })
      updateStatus({ state: 'ready', hasPairingCode: true })
    }
    // The loopback entry is up: the Mac app pairs and talks here, without the relay.
    if (line.includes('client entry http://')) {
      updateStatus({ clientUrl: `http://127.0.0.1:${clientPort}` })
    }
    if (line.includes('connected to the relay as ')) {
      updateStatus({ relayConnected: true, agentId: line.match(/relay as (\S+?);/)?.[1] })
    }
  },
)

// 3. Agent-host + dsh runtime (locked to ~/.circle/workspace with external-file approval cards).
const dshPackage = join(runtimeDir, 'dsh-cli', 'node_modules', '@deepseek-ai', 'dsh')
const dshEntry = join(dshPackage, JSON.parse(readFileSync(join(dshPackage, 'package.json'), 'utf8')).bin.dsh)
// JSON, because the app may live in a folder with spaces in its name.
const runtimeCmd = JSON.stringify([nodeBin, dshEntry, '--profile', 'circle'])

spawnService(
  'agent-host',
  join(runtimeDir, 'host', 'dist', 'bin.js'),
  {
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: dshAgentsHome,
    CIRCLE_SETTINGS_FILE: join(stateDir, 'settings.json'),
    CIRCLE_WORKSPACE_LOCK: '1',
    // The model's commands may write only in the workspace, temp files included.
    TMPDIR: join(workspaceDir, '.tmp'),
    CIRCLE_GATEWAY_URL: `ws://127.0.0.1:${gatewayAgentPort}/v1/agent`,
    CIRCLE_AGENT_TOKEN_FILE: agentTokenFile,
    CIRCLE_AGENT_HOST: '127.0.0.1',
    CIRCLE_AGENT_PORT: String(agentHostPort),
    CIRCLE_RUNTIME_COMMAND: runtimeCmd,
    ...(hasBrowser ? { CIRCLE_BROWSER_SOCKET: browserSock } : {}),
  },
  line => {
    if (line.includes('connected to gateway')) updateStatus({ dshConnected: true })
  },
)

function shutdown(code = 0) {
  if (stopping) return
  stopping = true
  updateStatus({ state: 'stopped' })
  for (const child of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  try {
    unlinkSync(pidFile)
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(code), 400).unref()
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

if (parentPid > 0) {
  setInterval(() => {
    try {
      process.kill(parentPid, 0)
    } catch {
      shutdown(0)
    }
  }, 2000).unref()
}

// Keep the Mac awake while the agent runs, so phones can reach it and background work goes on:
// `caffeinate -s` stops idle sleep, on mains power only, so a laptop on battery still sleeps as
// usual. Nothing keeps a laptop awake with the lid closed (unless it runs in clamshell mode with an
// external display); a Mac mini has no lid and simply stays up. `-w` ends it with this runner.
// CIRCLE_KEEP_AWAKE=0 turns it off.
if (process.platform === 'darwin' && process.env.CIRCLE_KEEP_AWAKE !== '0' && existsSync('/usr/bin/caffeinate')) {
  const awake = spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' })
  awake.on('error', error => console.error(`[runner] caffeinate: ${error.message}`))
  awake.unref()
}
