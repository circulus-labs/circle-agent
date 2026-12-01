import assert from 'node:assert/strict'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkspaceGuard } from '../lib/workspace-guard.js'

test('workspace guard allows ~/.circle/workspace, asks for external files, and denies ~/.circle secrets', () => {
  const fakeHome = join(tmpdir(), `circle-wg-${Date.now()}`)
  const stateRoot = join(fakeHome, '.circle')
  const workspaceRoot = join(stateRoot, 'workspace')
  const homeSecrets = join(stateRoot, 'home')
  const desktopDir = join(fakeHome, 'Desktop')
  mkdirSync(workspaceRoot, { recursive: true })
  mkdirSync(homeSecrets, { recursive: true })
  mkdirSync(desktopDir, { recursive: true })
  writeFileSync(join(desktopDir, 'notes.md'), 'secret notes')
  symlinkSync(join(desktopDir, 'notes.md'), join(workspaceRoot, 'escape-link.md'))

  try {
    const guard = createWorkspaceGuard({ userHome: fakeHome, stateRoot, workspaceRoot })

    // Inside ~/.circle/workspace -> allowed (returns null to continue).
    assert.equal(guard({ name: 'read_file', args: { path: join(workspaceRoot, 'hello.txt') } }), null)
    assert.equal(guard({ name: 'write_file', args: { file_path: 'sub/report.md' } }), null)
    assert.equal(guard({ name: 'bash', args: { command: 'ls -la && python3 -V' } }), null)

    // Outside ~/.circle/workspace -> triggers approval card ('ask').
    const askFile = guard({ name: 'read_file', args: { path: '~/Desktop/notes.md' } })
    assert.equal(askFile?.kind, 'ask')
    assert.match(askFile.reason, /Desktop\/notes\.md/)

    // Symlink inside workspace pointing outside workspace -> caught and triggers approval card!
    const askSymlink = guard({ name: 'read_file', args: { path: join(workspaceRoot, 'escape-link.md') } })
    assert.equal(askSymlink?.kind, 'ask')

    // Bash command touching ~/Desktop or ../.. -> triggers approval card ('ask').
    const askBash = guard({ name: 'bash', args: { command: 'cat ~/Desktop/notes.md' } })
    assert.equal(askBash?.kind, 'ask')
    const askTraversal = guard({ name: 'bash', args: { command: 'ls ../../Desktop' } })
    assert.equal(askTraversal?.kind, 'ask')

    // Internal ~/.circle/home or credentials -> unconditionally denied ('deny').
    const denyHome = guard({ name: 'read_file', args: { path: join(homeSecrets, 'identity.key') } })
    assert.equal(denyHome?.kind, 'deny')
    const denyBash = guard({ name: 'bash', args: { command: 'cat ~/.circle/home/gateway.db' } })
    assert.equal(denyBash?.kind, 'deny')
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
