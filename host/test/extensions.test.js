// Installing plugin packages for the user: npm (a faked registry), GitHub (a faked codeload),
// a local folder; the list, switching off, removing, and the errors the settings page shows.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Extensions, extensionId, parseGithubSpec, parseNpmSpec } from '../dist/extensions.js'

/** A gzipped tarball with one top folder holding `files`. */
function tarball(top, files) {
  const dir = mkdtempSync(join(tmpdir(), 'circle-tgz-'))
  mkdirSync(join(dir, top))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, top, name), text)
  execFileSync('tar', ['-czf', join(dir, 'out.tgz'), '-C', dir, top])
  const bytes = readFileSync(join(dir, 'out.tgz'))
  rmSync(dir, { recursive: true, force: true })
  return bytes
}

const PLUGIN = { 'index.js': "export const name = 'x'\nexport function apply() {}\n" }

function fakeNet() {
  const npmTgz = tarball('package', { ...PLUGIN, 'package.json': JSON.stringify({ name: '@acme/circle-linear', version: '1.2.0', description: 'Linear for Circle', circle: { name: 'Linear' } }) })
  const ghTgz = tarball('repo-abc123', { ...PLUGIN, 'package.json': JSON.stringify({ name: 'circle-notes', version: '0.1.0' }) })
  const depsTgz = tarball('package', { ...PLUGIN, 'package.json': JSON.stringify({ name: 'with-deps', version: '1.0.0', dependencies: { lodash: '^4' } }) })
  const integrity = `sha512-${createHash('sha512').update(npmTgz).digest('base64')}`
  const calls = []
  const http = async url => {
    calls.push(url)
    if (url === 'https://registry.test/@acme%2fcircle-linear') {
      return Response.json({ 'dist-tags': { latest: '1.2.0' }, versions: { '1.2.0': { dist: { tarball: 'https://registry.test/linear.tgz', integrity } }, '1.0.0': { dist: { tarball: 'https://registry.test/bad.tgz', integrity: 'sha512-AAAA' } } } })
    }
    if (url === 'https://registry.test/with-deps') return Response.json({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: 'https://registry.test/deps.tgz' } } } })
    if (url === 'https://registry.test/linear.tgz' || url === 'https://registry.test/bad.tgz') return new Response(npmTgz)
    if (url === 'https://registry.test/deps.tgz') return new Response(depsTgz)
    if (url === 'https://codeload.test/me/notes/tar.gz/v2') return new Response(ghTgz)
    return new Response('not found', { status: 404 })
  }
  return { http, calls }
}

test('spec parsing and ids', () => {
  assert.deepEqual(parseNpmSpec('@acme/x@beta'), { name: '@acme/x', wanted: 'beta' })
  assert.deepEqual(parseNpmSpec('plain'), { name: 'plain', wanted: 'latest' })
  assert.deepEqual(parseGithubSpec('https://github.com/me/notes.git#v2'), { owner: 'me', repo: 'notes', ref: 'v2' })
  assert.throws(() => parseGithubSpec('nope'))
  assert.equal(extensionId('@Acme/Circle Linear'), 'acme-circle-linear')
})

test('install from npm, GitHub and a folder; switch off; remove', async () => {
  const root = mkdtempSync(join(tmpdir(), 'circle-ext-'))
  const net = fakeNet()
  let npmRuns = 0
  const ext = new Extensions({ root, registry: 'https://registry.test', codeload: 'https://codeload.test', fetch: net.http, now: () => 1000, npm: async cwd => { npmRuns += 1; mkdirSync(join(cwd, 'node_modules')) } })
  try {
    const linear = await ext.install({ kind: 'connector', source: 'npm', spec: '@acme/circle-linear' })
    assert.deepEqual([linear.id, linear.name, linear.version, linear.description, linear.enabled], ['acme-circle-linear', 'Linear', '1.2.0', 'Linear for Circle', true])
    assert.ok(existsSync(join(root, 'acme-circle-linear', 'index.js')))

    await assert.rejects(ext.install({ kind: 'plugin', source: 'npm', spec: '@acme/circle-linear@1.0.0' }), /校验值/)
    await assert.rejects(ext.install({ kind: 'plugin', source: 'npm', spec: '@acme/circle-linear@^1' }), /版本/)
    await assert.rejects(ext.install({ kind: 'plugin', source: 'npm', spec: 'nothing-here' }), /npm 上没有/)

    const notes = await ext.install({ kind: 'plugin', source: 'github', spec: 'me/notes#v2' })
    assert.equal(notes.id, 'circle-notes')
    await assert.rejects(ext.install({ kind: 'plugin', source: 'github', spec: 'me/private' }), /找不到/)

    const deps = await ext.install({ kind: 'plugin', source: 'npm', spec: 'with-deps' })
    assert.equal(deps.id, 'with-deps')
    assert.equal(npmRuns, 1)

    const folder = mkdtempSync(join(tmpdir(), 'circle-local-'))
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name: 'my-local', main: 'index.js' }))
    writeFileSync(join(folder, 'index.js'), PLUGIN['index.js'])
    mkdirSync(join(folder, '.git'))
    writeFileSync(join(folder, '.git', 'HEAD'), 'x')
    const local = await ext.install({ kind: 'plugin', source: 'local', spec: folder })
    assert.equal(local.id, 'my-local')
    assert.ok(!existsSync(join(root, 'my-local', '.git')), 'no .git copied')
    await assert.rejects(ext.install({ kind: 'plugin', source: 'local', spec: '/no/such/dir' }), /不是一个文件夹/)
    rmSync(folder, { recursive: true, force: true })

    writeFileSync(join(root, 'load-errors.json'), JSON.stringify({ 'circle-notes': 'boom' }))
    const listed = await ext.list()
    assert.deepEqual(listed.map(e => e.id), ['acme-circle-linear', 'circle-notes', 'with-deps', 'my-local'])
    assert.equal(listed.find(e => e.id === 'circle-notes').error, 'boom')
    assert.ok(listed.every(e => !('dir' in e)))

    assert.equal((await ext.setEnabled({ id: 'circle-notes', enabled: false })).enabled, false)
    // Reinstalling keeps the switch.
    assert.equal((await ext.install({ kind: 'plugin', source: 'github', spec: 'me/notes#v2' })).enabled, false)
    await ext.remove({ id: 'circle-notes' })
    assert.ok(!existsSync(join(root, 'circle-notes')))
    await assert.rejects(ext.remove({ id: 'circle-notes' }), /没有装过/)
    // No staging leftovers.
    assert.deepEqual(readFileSync(join(root, 'index.json'), 'utf8').includes('staging'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
