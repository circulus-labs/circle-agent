import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { enabledExtensions, loadExtensions } from '../lib/extensions.js'

function root() {
  const dir = mkdtempSync(join(tmpdir(), 'circle-ext-'))
  const pkg = (id, files) => {
    mkdirSync(join(dir, id), { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, id, name), text)
  }
  pkg('good', { 'package.json': JSON.stringify({ name: 'good', type: 'module', main: 'lib.js' }), 'lib.js': "export const name = 'good'\nexport function apply(ctx) { ctx.applied = true }\n" })
  pkg('notplugin', { 'package.json': JSON.stringify({ name: 'notplugin', type: 'module' }), 'index.js': 'export const x = 1\n' })
  pkg('noentry', { 'package.json': JSON.stringify({ name: 'noentry', main: 'missing.js' }) })
  pkg('off', { 'package.json': JSON.stringify({ name: 'off' }), 'index.js': 'export function apply() {}\n' })
  const entries = ['good', 'notplugin', 'noentry'].map(id => ({ id, dir: id, enabled: true })).concat([{ id: 'off', dir: 'off', enabled: false }, { id: 'escape', dir: '../x', enabled: true }])
  writeFileSync(join(dir, 'index.json'), JSON.stringify({ extensions: entries }))
  return dir
}

test('only enabled packages inside the root, with an entry file, are loaded', () => {
  const dir = root()
  try {
    const { extensions, broken } = enabledExtensions(dir)
    assert.deepEqual(extensions.map(e => e.id), ['good', 'notplugin'])
    assert.deepEqual(Object.keys(broken), ['noentry'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loading mounts plugins under ctx and records why the others did not load', async () => {
  const dir = root()
  try {
    const mounted = []
    const ctx = { plugin: (plugin, config) => mounted.push([plugin.name, config]) }
    const errors = await loadExtensions(ctx, { root: dir })
    assert.deepEqual(mounted, [['good', undefined]])
    assert.deepEqual(Object.keys(errors).sort(), ['noentry', 'notplugin'])
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'load-errors.json'), 'utf8')), errors)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
