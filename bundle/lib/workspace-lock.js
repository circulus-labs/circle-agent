// Installs the workspace lock into a running dsh (native macOS desktop, CIRCLE_WORKSPACE_LOCK=1).
//
//   tools/pre-execute    asks the user (workspace-guard.js); an approved call is remembered
//   tools/execute        runs the tool body inside a scope that says whether this call was approved
//   subprocess.spawn     every child process, whoever starts it, runs under Seatbelt (seatbelt.js)
//   fs.resolve           in-process file tools: the target is checked again when it is opened
//   agents.with*Initiator  work dsh starts for an agent (a subagent's turns) leaves the call's scope
//
// Auto review and dsh's own sandbox modes sit inside this and cannot widen it. Anything started
// outside an approved call, including code not written yet, is confined.
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { seatbeltProfile, wrapArgv } from './seatbelt.js'
import { createWorkspaceGuard } from './workspace-guard.js'

export function installWorkspaceLock(ctx, options) {
  const guard = createWorkspaceGuard(options)
  const profiles = {
    strict: seatbeltProfile(guard),
    granted: seatbeltProfile({ ...guard, granted: true }),
  }
  const privateHome = join(guard.workspaceRoot, '.home')
  mkdirSync(privateHome, { recursive: true })
  const scope = new AsyncLocalStorage()
  const asked = new WeakSet()

  const gate = async (exec, next) => {
    let cwd = guard.workspaceRoot
    if (exec.agent) cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal).catch(() => cwd)
    const verdict = guard.evaluate(exec, cwd)
    if (verdict?.kind === 'deny') return verdict
    if (verdict) {
      // Asked here, not through Auto review: dsh runs the body only if the user allowed it, so a
      // call that was asked about and still reaches tools/execute is an approved one.
      asked.add(exec)
      return verdict
    }
    return next()
  }
  // run_code's inner calls come back through the same gates one by one; the program itself never
  // gets an approved scope.
  const body = (exec, next) => scope.run({ granted: asked.has(exec) && exec.name !== 'run_code' }, next)

  const unpatch = []
  const patch = (service, method, wrap) => {
    // The object that owns the method, not the tracing proxy cordis hands out.
    let owner = service
    while (owner && !Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner)
    if (!owner) throw new Error(`workspace lock: no ${method}() to confine`)
    const original = owner[method]
    owner[method] = wrap(original)
    if (owner[method] === original) throw new Error(`workspace lock: cannot confine ${method}()`)
    unpatch.push(() => (owner[method] = original))
  }

  patch(ctx.subprocess, 'spawn', original => function (spec) {
    if (scope.getStore()?.granted) return original.call(this, { ...spec, argv: wrapArgv(spec.argv, profiles.granted) })
    // A home of its own, so git, npm, pip and the like find somewhere they may read and write.
    const env = { ...spec.env, HOME: privateHome, xcrun_nocache: '1' }
    return original.call(this, { ...spec, env, argv: wrapArgv(spec.argv, profiles.strict) })
  })
  patch(ctx.subprocess, 'spawnTerminal', original => function (spec) {
    return original.call(this, { ...spec, argv: wrapArgv(spec.argv, profiles.strict) })
  })
  // A tool call's scope belongs to that call alone. Async context would otherwise carry it into
  // whatever the call starts and outlives it: a subagent's driver (spawn_agent, send_message), a card
  // action, a shared watcher. That work is dsh's own, and the child's first turn looks for the
  // project root (.git) upward from its cwd, which the lock then refused as a tool read of
  // ~/.circle. dsh starts all of it through these two, so it begins outside any call; the child's
  // own tool calls get a scope of their own again in tools/execute.
  for (const method of ['withInitiator', 'withoutInitiator'])
    patch(ctx.agents, method, original => function (...args) {
      return scope.exit(() => original.apply(this, args))
    })
  patch(ctx.fs, 'resolve', original => async function (...args) {
    const target = await original.apply(this, args)
    const store = scope.getStore()
    if (!store) return target // dsh itself (skills, instructions), not a tool
    const kind = guard.classify(target.targetKey ?? target.displayPath)
    if (kind === 'protected' || (kind === 'outside' && !store.granted)) throw new Error(`${target.displayPath} is outside the workspace (~/.circle/workspace)`)
    return target
  })

  const listen = () => [ctx.on('tools/pre-execute', gate, { prepend: true }), ctx.on('tools/execute', body, { prepend: true })]
  let listeners = listen()
  return {
    guard,
    /** Puts the gate in front again: Auto review also prepends, whenever it loads. */
    outermost() {
      for (const off of listeners) off()
      listeners = listen()
    },
    dispose() {
      for (const off of listeners) off()
      for (const undo of unpatch.reverse()) undo()
    },
  }
}

export const LOCK_PROMPT = `Your commands and file tools are confined by the operating system to the workspace, whatever other notes say about the file policy. Programs can read the system but not the user's own files, and can write only in the workspace ($TMPDIR is inside it). Work there by default. When the user asks for something elsewhere on their Mac, just call the tool with that path: Circle shows them an approval card for that one call. If a bash command fails with "Operation not permitted" because it needs something outside the workspace and the user wants it done, run that exact command once more with sandbox_permissions "danger-full-access" and a one-sentence justification in the user's language. Circle's own files under ~/.circle are never available.`
