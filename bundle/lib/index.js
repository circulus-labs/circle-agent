// Circle's own dsh plugin, loaded by the `circle-permissions` row in ../cordis.patch.yml.
//
// In a container, the container is the sandbox and the session runs in dsh's Auto preset. Natively
// on a Mac (CIRCLE_WORKSPACE_LOCK=1) there is no container: workspace-lock.js confines the session
// to ~/.circle/workspace, with Auto review still rating what happens inside.
import * as contextPlugin from './context.js'
import { loadExtensions } from './extensions.js'
import { installWorkspaceLock, LOCK_PROMPT } from './workspace-lock.js'

const locked = process.env.CIRCLE_WORKSPACE_LOCK === '1'

export const name = 'circle-permissions'
export const inject = ['agents', 'permissionPresets', ...(locked ? ['subprocess', 'fs', 'workingDirectory', 'systemPrompt', 'tools'] : [])]

const AUTO = 'auto'

export function apply(ctx) {
  const logger = ctx.logger?.('circle-permissions')
  let lock
  if (locked) {
    lock = installWorkspaceLock(ctx, {
      workspaceRoot: process.env.CIRCLE_WORKSPACE,
      stateRoot: process.env.CIRCLE_STATE_DIR,
      runtimeRoot: process.env.CIRCLE_HOME,
    })
    ctx.effect(() => () => lock.dispose(), 'circle workspace lock')
    ctx.systemPrompt.section({ name: 'circle:workspace-lock', order: 900, text: LOCK_PROMPT })
  }

  const pin = agent => {
    lock?.outermost()
    const session = agent.session
    if ((session.header.delegationDepth ?? 0) > 0) return
    if (ctx.permissionPresets.current(session) === AUTO) return
    try {
      ctx.permissionPresets.set(session, AUTO)
    } catch (error) {
      logger?.warn?.(`cannot select the Auto preset: ${error instanceof Error ? error.message : error}`)
    }
  }
  ctx.on('agent/created', ({ agent }) => pin(agent))
  for (const agent of ctx.agents.list()) pin(agent)

  // What fills the model's context, by module (./context.js): persona, instructions, sections,
  // tools, and tool outputs leaving the context once used.
  if (process.env.CIRCLE_CONTEXT !== '0') ctx.plugin(contextPlugin)

  // The plugins and connectors the user installed in Circle's settings (./extensions.js).
  if (process.env.CIRCLE_EXTENSIONS !== '0') void loadExtensions(ctx, { logger })
}
