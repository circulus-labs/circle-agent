#!/usr/bin/env node
// browserd entry. Runs as its own system user in the agent container (see scripts/entrypoint.sh).
//
// Env (defaults in parentheses):
//   CIRCLE_BROWSER_DIR (/data/circle-browser)                 profile and credentials, mode 700
//   CIRCLE_SECRETS_KEY_FILE (<CIRCLE_BROWSER_DIR>/secrets.key)  seals the stored logins; better on another volume
//   CIRCLE_BROWSER_SOCKET (/run/circle/browser.sock)          for @circle/dsh-browser in dsh
//   CIRCLE_BROWSER_ADMIN_SOCKET (/run/circle/browser-admin.sock)  for the home server only
//   CIRCLE_BROWSER_CHANNEL (chromium)                         Playwright channel; "" for its default
//   CIRCLE_BROWSER_EXECUTABLE                                 a Chrome/Chromium binary instead
//   CIRCLE_BROWSER_HEADLESS (1)                               0 to show the window (development)
//   CIRCLE_UPLOAD_ROOTS (/workspace)                          folders uploads may come from, ":"-separated
import { createDaemon } from './lib/daemon.js'

const env = process.env
const log = line => console.log(`[browserd] ${line}`)
const { chromium } = await import('playwright-core')

const daemon = createDaemon({
  dir: env.CIRCLE_BROWSER_DIR ?? '/data/circle-browser',
  ...(env.CIRCLE_SECRETS_KEY_FILE ? { keyFile: env.CIRCLE_SECRETS_KEY_FILE } : {}),
  agentSocket: env.CIRCLE_BROWSER_SOCKET ?? '/run/circle/browser.sock',
  adminSocket: env.CIRCLE_BROWSER_ADMIN_SOCKET ?? '/run/circle/browser-admin.sock',
  chromium,
  headless: env.CIRCLE_BROWSER_HEADLESS !== '0',
  ...((env.CIRCLE_BROWSER_CHANNEL ?? 'chromium') ? { channel: env.CIRCLE_BROWSER_CHANNEL ?? 'chromium' } : {}),
  ...(env.CIRCLE_BROWSER_EXECUTABLE ? { executablePath: env.CIRCLE_BROWSER_EXECUTABLE } : {}),
  uploadRoots: (env.CIRCLE_UPLOAD_ROOTS ?? '/workspace').split(':').filter(Boolean),
  log,
})
await daemon.start()

let stopping = false
const stop = async signal => {
  if (stopping) return
  stopping = true
  log(`${signal}: stopping`)
  await daemon.stop()
  process.exit(0)
}
process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))
