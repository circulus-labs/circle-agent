#!/usr/bin/env node
// Native macOS desktop supervisor for Circle Agent.
// Runs inside Circle.app (`Contents/Resources/agent-runtime/macos/runner.mjs`) without Docker:
//   - locks the agent workspace to `~/.circle/workspace` (`CIRCLE_WORKSPACE_LOCK=1`)
//   - isolates Circle's own state (`~/.circle/home`, `~/.circle/browser`, `~/.circle/dsh`)
//   - starts browserd (when Chrome/Chromium is present), home (connected to circulus.top relay),
//     and agent-host (`dsh --profile circle`)
//   - writes `~/.circle/run/latest-pairing-code` (mode 600) so the Tauri desktop shell can
//     complete end-to-end Noise IK pairing automatically after account sign-in.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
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
  if (oldPid > 0 && oldPid !== process.pid) {
    try {
      process.kill(oldPid, 'SIGTERM')
    } catch {
      // already gone
    }
  }
}
writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })

// Link the bundled circle profile into ~/.circle/dsh/profiles/circle.
const profileLink = join(dshHome, 'profiles', 'circle')
const bundledProfile = join(runtimeDir, 'dsh-home', 'profiles', 'circle')
try {
  rmSync(profileLink, { recursive: true, force: true })
} catch {
  // ignore
}
symlinkSync(bundledProfile, profileLink)

// Ensure local agent-to-home bearer token exists.
const agentTokenFile = join(homeDataDir, 'agent-token')
if (!existsSync(agentTokenFile) || !readFileSync(agentTokenFile, 'utf8').trim()) {
  const tok = `cat_${randomBytes(32).toString('base64url')}`
  writeFileSync(agentTokenFile, `${tok}\n`, { mode: 0o600 })
}

// Read account enrollment config written by the desktop client after login.
const enrollmentFile = join(stateDir, 'agent-enrollment.json')
if (!existsSync(enrollmentFile)) {
  console.error(`[runner] missing ${enrollmentFile}`)
  process.exit(1)
}
const enrollment = JSON.parse(readFileSync(enrollmentFile, 'utf8'))
const relayTokenFile = join(homeDataDir, 'relay-token')
writeFileSync(relayTokenFile, `${String(enrollment.relayToken).trim()}\n`, { mode: 0o600 })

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

const clientPort = await pickPort(Number(process.env.GATEWAY_CLIENT_PORT ?? 18080))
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
try {
  unlinkSync(pairCodeFile)
} catch {
  // ignore
}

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
  const next = { ...prev, ...patch, pid: process.pid, agentId: enrollment.agentId, updatedAt: Date.now() }
  writeFileSync(statusFile, JSON.stringify(next, null, 2), { mode: 0o600 })
}

updateStatus({ state: 'starting', workspace: workspaceDir })

function spawnService(label, scriptPath, extraEnv, onLine) {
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
    if (!stopping) {
      process.stderr.write(`[runner] ${label} exited (${code}); shutting down\n`)
      shutdown(1)
    }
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
    CIRCLE_RELAY_URL: String(enrollment.relayUrl),
    CIRCLE_RELAY_PUBLIC_URL: String(enrollment.relayPublicUrl),
    CIRCLE_RELAY_TOKEN_FILE: relayTokenFile,
    CIRCLE_PAIRING: 'always',
    ...(hasBrowser ? { CIRCLE_BROWSER_ADMIN_SOCKET: browserAdminSock } : {}),
  },
  line => {
    const m = line.match(/circle:\/\/pair\?\S+/)
    if (m) {
      writeFileSync(pairCodeFile, `${m[0]}\n`, { mode: 0o600 })
      updateStatus({ state: 'ready', hasPairingCode: true })
    }
    if (line.includes('connected as a') || line.includes('connected as ag_')) {
      updateStatus({ relayConnected: true })
    }
  },
)

// 3. Agent-host + dsh runtime (locked to ~/.circle/workspace with external-file approval cards).
const dshEntry = join(runtimeDir, 'dsh-cli', 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.mjs')
const dshBinFallback = join(runtimeDir, 'dsh-cli', 'node_modules', '.bin', 'dsh')
const runtimeCmd = existsSync(dshEntry) ? `${nodeBin} ${dshEntry} --profile circle` : `${dshBinFallback} --profile circle`

spawnService(
  'agent-host',
  join(runtimeDir, 'host', 'dist', 'bin.js'),
  {
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: dshAgentsHome,
    CIRCLE_SETTINGS_FILE: join(stateDir, 'settings.json'),
    CIRCLE_WORKSPACE_LOCK: '1',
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
