#!/usr/bin/env node
// Builds the unified macOS All-in-One installer (`dist-macos/Circle_0.1.0_macos_arm64.dmg`):
//   1. Builds `dist-macos/agent-runtime` (standalone Node 24 + dsh + circle profile + plugins + home + browserd)
//   2. Builds `circle-client/core` and `circle-client/desktop` (`Circle.app`)
//   3. Embeds `agent-runtime` into `Circle.app/Contents/Resources/agent-runtime` via `ditto`
//      (preserving .pnpm virtual-store symlinks and Mach-O executable permissions)
//   4. Ad-hoc signs `Circle.app` and packages a drag-to-Applications `.dmg` via `hdiutil`.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const agentRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const clientRepo = resolve(agentRepo, '..', 'circle-client')
const distRoot = join(agentRepo, 'dist-macos')
const runtimeDir = join(distRoot, 'agent-runtime')
const env = {
  ...process.env,
  PATH: `/usr/bin:${homedir()}/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin:${process.env.PATH ?? ''}`,
}

// 1. Build the standalone runtime. Reusing an old one would ship old code, so only on request.
if (!existsSync(join(runtimeDir, 'models.json')) || !process.argv.includes('--reuse-runtime')) {
  execFileSync(process.execPath, [join(agentRepo, 'scripts', 'build-macos-runtime.mjs'), runtimeDir], {
    env,
    stdio: 'inherit',
  })
} else {
  console.log(`[build-macos-dmg] reusing existing ${runtimeDir}`)
}

// 2. Build circle-client/core and circle-client/desktop (.app bundle).
console.log('[build-macos-dmg] building @circle/client-core and Circle.app...')
execFileSync('pnpm', ['--dir', join(clientRepo, 'core'), 'build'], { env, stdio: 'inherit' })
execFileSync('pnpm', ['--dir', join(clientRepo, 'desktop'), 'tauri', 'build', '--bundles', 'app'], {
  env,
  stdio: 'inherit',
})

const builtApp = join(clientRepo, 'desktop', 'src-tauri', 'target', 'release', 'bundle', 'macos', 'Circle.app')
if (!existsSync(builtApp)) {
  throw new Error(`Expected built app at ${builtApp}`)
}

// 3. Stage Circle.app + /Applications shortcut and embed agent-runtime into Contents/Resources/agent-runtime.
const stageDir = join(distRoot, 'dmg-stage')
rmSync(stageDir, { recursive: true, force: true })
mkdirSync(stageDir, { recursive: true })

const stagedApp = join(stageDir, 'Circle.app')
console.log('[build-macos-dmg] embedding agent-runtime into Circle.app...')
execFileSync('ditto', [builtApp, stagedApp], { env, stdio: 'inherit' })
execFileSync('ditto', [runtimeDir, join(stagedApp, 'Contents', 'Resources', 'agent-runtime')], {
  env,
  stdio: 'inherit',
})

// The lock must hold in exactly what is being shipped.
execFileSync(process.execPath, [join(agentRepo, 'scripts', 'check-workspace-lock.mjs'), join(stagedApp, 'Contents', 'Resources', 'agent-runtime')], { env, stdio: 'inherit' })

// Ad-hoc sign bundled node & main app bundle so macOS Apple Silicon launches cleanly.
execFileSync('codesign', ['--force', '--sign', '-', join(stagedApp, 'Contents', 'Resources', 'agent-runtime', 'bin', 'node')], {
  env,
  stdio: 'inherit',
})
execFileSync('codesign', ['--force', '--sign', '-', stagedApp], { env, stdio: 'inherit' })

execFileSync('codesign', ['--verify', '--deep', '--strict', stagedApp], { env, stdio: 'inherit' })

symlinkSync('/Applications', join(stageDir, 'Applications'))

// 4. Create compressed .dmg installer.
const dmgPath = join(distRoot, 'Circle_0.1.0_macos_arm64.dmg')
rmSync(dmgPath, { force: true })
console.log(`[build-macos-dmg] packaging ${dmgPath}...`)
execFileSync(
  'hdiutil',
  ['create', '-volname', 'Circle', '-srcfolder', stageDir, '-ov', '-format', 'UDZO', dmgPath],
  { env, stdio: 'inherit' },
)
rmSync(stageDir, { recursive: true, force: true })
console.log(`[build-macos-dmg] success -> ${dmgPath}`)
