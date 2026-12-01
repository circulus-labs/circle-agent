import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createWorkspaceGuard } from '../lib/workspace-guard.js'

let home, ws, state, guard
before(() => {
  home = mkdtempSync(join(tmpdir(), 'circle-guard-'))
  state = join(home, '.circle')
  ws = join(state, 'workspace')
  for (const d of [join(ws, 'sub'), join(state, 'home'), join(home, 'Desktop'), join(state, 'workspace-evil')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(home, 'Desktop', 'notes.md'), 'x')
  symlinkSync(join(home, 'Desktop', 'notes.md'), join(ws, 'link.md'))
  symlinkSync(join(home, 'Desktop'), join(ws, 'dir'))
  guard = createWorkspaceGuard({ userHome: home, stateRoot: state, workspaceRoot: ws })
})
after(() => rmSync(home, { recursive: true, force: true }))

// The shape dsh really passes: `arguments`, parsed.
const verdict = (name, args, cwd) => guard.evaluate({ name, arguments: args }, cwd)?.kind ?? 'pass'
const bash = (command, extra = {}) => verdict('bash', { command, description: 'x', ...extra })

test('work in the workspace passes', () => {
  assert.equal(verdict('read', { file_path: 'a.txt' }), 'pass')
  assert.equal(verdict('write', { file_path: join(ws, 'new/deep/a.txt') }), 'pass')
  assert.equal(verdict('read', { file_path: '../a.txt' }, join(ws, 'sub')), 'pass')
  assert.equal(verdict('glob', { pattern: '**/*.md' }), 'pass')
  for (const c of ['ls -la && python3 -V', 'curl https://example.com/a/b', 'echo a/b', 'cat ./sub/x', '/usr/bin/env python3 x.py', 'echo hi > /dev/null', 'cat /etc/hosts'])
    assert.equal(bash(c), 'pass', c)
})

test('outside the workspace asks', () => {
  assert.equal(verdict('read', { file_path: '~/Desktop/notes.md' }), 'ask')
  assert.equal(verdict('read', { file_path: join(ws, 'link.md') }), 'ask')
  assert.equal(verdict('write', { file_path: join(ws, 'dir', 'new', 'x') }), 'ask')
  assert.equal(verdict('read', { file_path: '../../Desktop/notes.md' }), 'ask')
  assert.equal(verdict('glob', { pattern: '../../**/*.md' }), 'ask')
  assert.equal(verdict('glob', { pattern: '*.md', path: home }), 'ask')
  assert.equal(verdict('present', { files: [{ path: '~/Desktop/notes.md' }] }), 'ask')
  assert.equal(verdict('some_future_tool', { input: { path: '/Volumes/USB/x' } }), 'ask')
  assert.equal(verdict('write', { file_path: '/usr/local/bin/x' }), 'ask')
  for (const c of ['cat ~/Desktop/notes.md', 'ls ../../Desktop', 'cat "$HOME/Desktop/a"', 'ls ~', `cat<${home}/Desktop/notes.md`, 'ls /Volumes/USB']) assert.equal(bash(c), 'ask', c)
  assert.equal(bash('ls', { workdir: '~/Desktop' }), 'ask')
  assert.equal(bash('make install', { sandbox_permissions: 'danger-full-access', justification: '要装到系统里' }), 'ask')
})

test("Circle's own state is refused, whatever its spelling", () => {
  for (const p of ['~/.circle/home/identity.key', '../home/x', join(state, 'workspace-evil', 'x'), '~/.CIRCLE/home/identity.key'])
    assert.equal(verdict('read', { file_path: p }), 'deny', p)
  assert.equal(bash('cat ~/.circle/agent-enrollment.json', { sandbox_permissions: 'danger-full-access' }), 'deny')
  assert.equal(verdict('working_directory', { cd: '~/Desktop' }), 'deny')
})
