import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { installWorkspaceLock } from '../lib/workspace-lock.js'

// Just enough of dsh for the lock: the services it patches and the two tool events it listens to.
// `agents.withInitiator` is where dsh starts an agent's driver (agent-loop's wakeDriver) and runs a
// card action; `withoutInitiator` is for shared timers and watchers.
function fakeDsh(workspaceRoot) {
  const handlers = new Map()
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    workingDirectory: { ensure: async () => workspaceRoot },
    subprocess: { spawn: spec => spec, spawnTerminal: spec => spec },
    fs: { resolve: async path => ({ displayPath: path, targetKey: path }) },
    agents: {
      withInitiator: (_agent, operation) => operation(),
      withoutInitiator: operation => operation(),
    },
  }
  // One tool call the way dsh makes it: pre-execute, then the body inside tools/execute.
  const call = async (exec, run) => {
    const verdict = await handlers.get('tools/pre-execute')(exec, async () => undefined)
    if (verdict?.kind === 'deny') return verdict
    return handlers.get('tools/execute')(exec, run)
  }
  return { ctx, call }
}

let home, state, ws, lock, dsh
before(() => {
  home = mkdtempSync(join(tmpdir(), 'circle-lock-'))
  state = join(home, '.circle')
  ws = join(state, 'workspace')
  mkdirSync(ws, { recursive: true })
  dsh = fakeDsh(ws)
  lock = installWorkspaceLock(dsh.ctx, { userHome: home, stateRoot: state, workspaceRoot: ws })
})
after(() => {
  lock.dispose()
  rmSync(home, { recursive: true, force: true })
})

const resolve = path => dsh.ctx.fs.resolve(path)

test("a tool's own file access stays confined", async () => {
  await dsh.call({ name: 'read', arguments: { file_path: 'a.txt' } }, async () => {
    await resolve(join(ws, 'a.txt'))
    await assert.rejects(resolve(join(state, 'secrets')), /outside the workspace/)
    await assert.rejects(resolve(join(home, 'Desktop', 'x')), /outside the workspace/)
  })
})

test("dsh's own reads outside any tool call pass", async () => {
  await resolve(join(state, '.git'))
})

test('a subagent started from a tool call does not inherit that call', async () => {
  // The parent's spawn tool starts the child's driver; the child's first turn looks for the project
  // root (.git) upward from its cwd, which is dsh's own work, not a tool of the parent's.
  let child
  await dsh.call({ name: 'spawn_agent', arguments: { prompt: 'x' } }, async () => {
    child = dsh.ctx.agents.withInitiator({ id: 'child' }, async () => {
      await new Promise(r => setTimeout(r, 5))
      await resolve(join(state, '.git'))
      // The child's own tool calls are confined again.
      await dsh.call({ name: 'read', arguments: { file_path: 'b.txt' } }, async () => {
        await assert.rejects(resolve(join(state, '.git')), /outside the workspace/)
      })
    })
  })
  await child
})

test('shared work started during a tool call does not inherit it', async () => {
  let watcher
  await dsh.call({ name: 'read', arguments: { file_path: 'a.txt' } }, async () => {
    watcher = dsh.ctx.agents.withoutInitiator(async () => {
      await new Promise(r => setTimeout(r, 5))
      await resolve(join(state, '.git'))
    })
  })
  await watcher
})

test('dispose puts the agents service back', () => {
  const local = fakeDsh(ws)
  const { withInitiator, withoutInitiator } = local.ctx.agents
  installWorkspaceLock(local.ctx, { userHome: home, stateRoot: state, workspaceRoot: ws }).dispose()
  assert.equal(local.ctx.agents.withInitiator, withInitiator)
  assert.equal(local.ctx.agents.withoutInitiator, withoutInitiator)
})
