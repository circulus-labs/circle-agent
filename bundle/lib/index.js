// Circle's own dsh plugin, loaded by the `circle-permissions` row in ../cordis.patch.yml.
//
// In container mode, the container is the outer sandbox and the session runs in dsh's Auto preset.
// In native desktop mode (`CIRCLE_WORKSPACE_LOCK=1`), `workspace-guard.js` prepends a deterministic
// `tools/pre-execute` gate ahead of Auto so the agent is confined to `~/.circle/workspace`, Circle's
// own state directories under `~/.circle` are off-limits, and any access to external host files
// surfaces an approval card to the user.
import { createWorkspaceGuard } from './workspace-guard.js'

export const name = 'circle-permissions'
export const inject = ['agents', 'permissionPresets']

const AUTO = 'auto'

export function apply(ctx) {
  const logger = ctx.logger?.('circle-permissions')
  const lockWorkspace = process.env.CIRCLE_WORKSPACE_LOCK === '1'
  const evaluateWorkspace = lockWorkspace
    ? createWorkspaceGuard({
        ...(process.env.CIRCLE_WORKSPACE ? { workspaceRoot: process.env.CIRCLE_WORKSPACE } : {}),
        ...(process.env.CIRCLE_STATE_DIR ? { stateRoot: process.env.CIRCLE_STATE_DIR } : {}),
      })
    : null

  let removeGate
  const installWorkspaceGate = () => {
    if (!evaluateWorkspace) return
    removeGate?.()
    removeGate = ctx.on(
      'tools/pre-execute',
      async (exec, next) => {
        const verdict = evaluateWorkspace(exec)
        if (verdict) return verdict
        return next()
      },
      { prepend: true },
    )
  }
  installWorkspaceGate()

  const pin = agent => {
    installWorkspaceGate()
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
}
