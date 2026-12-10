#!/usr/bin/env node
// Assembles a self-contained macOS native agent runtime directory (`dist-macos/agent-runtime`)
// to be embedded inside Circle.app (`Contents/Resources/agent-runtime`) for the all-in-one .dmg.
//
// Includes:
//   - standalone official macOS arm64 Node 24 binary (links only macOS system frameworks)
//   - @deepseek-ai/dsh@0.2.2-rc.5 + prebuilt relocatable `circle` profile (using relative file: links
//     within `agent-runtime`, so the bundle works anywhere Circle.app is placed)
//   - @circle/agent-host, @circle/browserd, @circle/gateway (home), @circle/dsh-bundle, models.json
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const agentRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gatewayRepo = resolve(agentRepo, '..', 'circle-gateway')
const pluginsRepo = resolve(agentRepo, '..', 'circle-plugins')
const outDir = resolve(process.argv[2] ?? join(agentRepo, 'dist-macos', 'agent-runtime'))

const NODE_DIST_VERSION = process.env.CIRCLE_BUNDLED_NODE_VERSION ?? 'v24.10.0'
const DSH_VERSION = '0.2.2-rc.5'
const env = { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ''}` }

console.log(`[build-macos-runtime] assembling into ${outDir}`)
rmSync(outDir, { recursive: true, force: true })
mkdirSync(join(outDir, 'bin'), { recursive: true })

// 1. Download standalone official macOS arm64 Node 24 binary (cached in /tmp).
const arch = process.arch === 'x64' ? 'darwin-x64' : 'darwin-arm64'
const nodeTar = `/tmp/node-${NODE_DIST_VERSION}-${arch}.tar.gz`
if (!existsSync(nodeTar)) {
  const url = `https://nodejs.org/dist/${NODE_DIST_VERSION}/node-${NODE_DIST_VERSION}-${arch}.tar.gz`
  console.log(`[build-macos-runtime] downloading standalone Node ${NODE_DIST_VERSION} (${arch})...`)
  execFileSync('curl', ['-fsSL', url, '-o', nodeTar], { env, stdio: 'inherit' })
}
// The archive, cached or new, has to be the one nodejs.org published.
const sums = execFileSync('curl', ['-fsSL', `https://nodejs.org/dist/${NODE_DIST_VERSION}/SHASUMS256.txt`], { env, encoding: 'utf8' })
const published = sums.split('\n').find(l => l.endsWith(`  node-${NODE_DIST_VERSION}-${arch}.tar.gz`))?.split(' ')[0]
if (!published || createHash('sha256').update(readFileSync(nodeTar)).digest('hex') !== published) {
  rmSync(nodeTar, { force: true })
  throw new Error(`${nodeTar} does not match nodejs.org's checksum; deleted it, run again`)
}
execFileSync('tar', ['-xzf', nodeTar, '-C', join(outDir, 'bin'), '--strip-components=2', `node-${NODE_DIST_VERSION}-${arch}/bin/node`], { env, stdio: 'inherit' })
const bundledNode = join(outDir, 'bin', 'node')
chmodSync(bundledNode, 0o755)

// 2. Build & deploy host, browserd, and home (from circle-gateway).
console.log('[build-macos-runtime] building agent-host, browserd, and home...')
execFileSync('pnpm', ['--dir', agentRepo, '--filter', '@circle/agent-host', 'build'], { env, stdio: 'inherit' })
execFileSync('pnpm', ['--dir', agentRepo, '--filter', '@circle/agent-host', 'deploy', '--prod', '--legacy', join(outDir, 'host')], { env, stdio: 'inherit' })
execFileSync('pnpm', ['--dir', agentRepo, '--filter', '@circle/browserd', 'deploy', '--prod', '--legacy', join(outDir, 'browserd')], { env, stdio: 'inherit' })

execFileSync('pnpm', ['--dir', gatewayRepo, '-r', 'build'], { env, stdio: 'inherit' })
execFileSync('pnpm', ['--dir', gatewayRepo, '--filter', '@circle/gateway', 'deploy', '--prod', '--legacy', join(outDir, 'home')], { env, stdio: 'inherit' })

cpSync(join(agentRepo, 'bundle'), join(outDir, 'bundle'), { recursive: true })
cpSync(join(agentRepo, 'macos'), join(outDir, 'macos'), { recursive: true })
for (const plug of ['gmail', 'reminders', 'papers', 'feeds', 'browser', 'github', 'notion', 'huggingface', 'recap']) {
  cpSync(join(pluginsRepo, 'packages', plug), join(outDir, 'plugins', plug), { recursive: true })
}

// 3. Install @deepseek-ai/dsh locally inside outDir/dsh-cli via pnpm (isolated from parent workspace!).
console.log(`[build-macos-runtime] installing @deepseek-ai/dsh@${DSH_VERSION}...`)
const dshCliDir = join(outDir, 'dsh-cli')
mkdirSync(dshCliDir, { recursive: true })
writeFileSync(join(dshCliDir, 'pnpm-workspace.yaml'), 'packages:\n  - "."\n')
writeFileSync(
  join(dshCliDir, 'package.json'),
  JSON.stringify(
    {
      name: 'circle-dsh-runtime',
      private: true,
      pnpm: {
        onlyBuiltDependencies: ['@deepseek-ai/dsh-subprocess-local', 'koffi', 'node-pty', 'protobufjs'],
      },
    },
    null,
    2,
  ),
)
execFileSync('pnpm', ['--dir', dshCliDir, 'add', `@deepseek-ai/dsh@${DSH_VERSION}`], {
  env: { ...env, PATH: `${join(outDir, 'bin')}:${env.PATH}` },
  stdio: 'inherit',
})

// 4. Pack @circle/dsh-bundle and circle-plugins into outDir/packs/*.tgz (kept inside outDir)
//    so dsh copies unpacked files into dsh-home with zero host-path symlinks!
console.log('[build-macos-runtime] building relocatable circle profile...')
const dshBin = join(dshCliDir, 'node_modules', '.bin', 'dsh')
const packsDir = join(outDir, 'packs')
mkdirSync(packsDir, { recursive: true })

function packIntoPacks(pkgDir) {
  const out = execFileSync('npm', ['pack', pkgDir, '--pack-destination', packsDir, '--quiet'], { env, encoding: 'utf8' }).trim()
  const filename = out.split('\n').pop().trim()
  return join(packsDir, filename)
}

const tarballs = [
  packIntoPacks(join(agentRepo, 'bundle')),
  packIntoPacks(join(pluginsRepo, 'packages', 'gmail')),
  packIntoPacks(join(pluginsRepo, 'packages', 'reminders')),
  packIntoPacks(join(pluginsRepo, 'packages', 'papers')),
  packIntoPacks(join(pluginsRepo, 'packages', 'feeds')),
  packIntoPacks(join(pluginsRepo, 'packages', 'browser')),
  packIntoPacks(join(pluginsRepo, 'packages', 'github')),
  packIntoPacks(join(pluginsRepo, 'packages', 'notion')),
  packIntoPacks(join(pluginsRepo, 'packages', 'huggingface')),
  packIntoPacks(join(pluginsRepo, 'packages', 'recap')),
]

const runDsh = dshArgs =>
  execFileSync(dshBin, dshArgs, {
    cwd: outDir,
    env: {
      ...env,
      PATH: `${join(outDir, 'bin')}:${env.PATH}`,
      DSH_HOME: join(outDir, 'dsh-home'),
      DSH_TELEMETRY_DISABLED: '1',
      CIRCLE_HOME: outDir,
    },
    stdio: 'inherit',
  })

mkdirSync(join(outDir, 'dsh-home'), { recursive: true })
runDsh(['circle', '--from-default-profile', 'sdk', '--help'])
for (const tgz of tarballs) {
  runDsh(['plugin', '--profile', 'circle', 'add', tgz])
}
// Rewrite package.json inside profiles/circle to relative file:../../../packs/... so future pnpm calls stay portable too.
const profilePkgPath = join(outDir, 'dsh-home', 'profiles', 'circle', 'package.json')
if (existsSync(profilePkgPath)) {
  const pkgJson = JSON.parse(execFileSync(bundledNode, ['-e', `import fs from 'node:fs'; process.stdout.write(fs.readFileSync(${JSON.stringify(profilePkgPath)}, 'utf8'))`], { encoding: 'utf8' }))
  for (const [k, v] of Object.entries(pkgJson.dependencies ?? {})) {
    if (typeof v === 'string' && v.includes('/packs/')) {
      pkgJson.dependencies[k] = `file:../../../packs/${v.split('/packs/').pop()}`
    }
  }
  writeFileSync(profilePkgPath, JSON.stringify(pkgJson, null, 2) + '\n')
}

// 5. Export models.json from pi-ai catalog inside dsh-cli/node_modules/.pnpm.
const pnpmStore = join(dshCliDir, 'node_modules', '.pnpm')
const piAiPkgDir = readdirSync(pnpmStore).find(name => name.startsWith('@earendil-works+pi-ai@'))
if (!piAiPkgDir) throw new Error(`Could not locate @earendil-works/pi-ai in ${pnpmStore}`)
const piAiCandidate = join(pnpmStore, piAiPkgDir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data')
const modelsJson = execFileSync(
  bundledNode,
  [join(agentRepo, 'scripts', 'export-models.mjs'), join(outDir, 'bundle', 'providers.json'), piAiCandidate],
  { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
)
writeFileSync(join(outDir, 'models.json'), modelsJson)
console.log(`[build-macos-runtime] done! Exported models.json (${Math.round(modelsJson.length / 1024)} KB)`)

// 5b. dsh ships its desktop and web front ends, experimental tools and every LibreOffice build in
//     the one package. The circle profile mounts none of the UI, inspector, forge, liveshare, CUA
//     or speech plugins (dsh --profile circle --dump-config), and libreoffice-kit picks the native
//     darwin-arm64 build before the WASM fallback, so these never load here. Step 6 drops the links
//     left pointing at them.
const UNUSED = /^(@deepseek-ai\+(libreoffice-kit-wasm|dsh-client-ui-|dsh-experimental-(client-ui-|inspector|session-inspector|liveshare|forge|cua-macos|speech-to-text)|dsh-web-(app|frontend)@|dsh-cua)|sherpa-onnx)/
let pruned = 0
for (const name of readdirSync(pnpmStore).filter(name => UNUSED.test(name))) {
  rmSync(join(pnpmStore, name), { recursive: true, force: true })
  pruned++
}
console.log(`[build-macos-runtime] pruned ${pruned} unused dsh packages`)

// 6. What pnpm deploy leaves behind: copies of its own output path, and links to the workspace
//    package itself that point outside the bundle (a dangling link fails code signing).
for (const part of ['host', 'browserd', 'home']) rmSync(join(outDir, part, 'dist-macos'), { recursive: true, force: true })
const realOut = realpathSync(outDir)
// find, because it does not walk through the links it lists.
for (const path of execFileSync('/usr/bin/find', [outDir, '-type', 'l', '-print0'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)) {
  // Resolvable here is not enough: what it points to has to ship too.
  if (existsSync(path) && realpathSync(path).startsWith(realOut + '/')) continue
  console.log(`[build-macos-runtime] removing link out of the bundle: ${path.slice(outDir.length + 1)}`)
  unlinkSync(path)
}
