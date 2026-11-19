// Circle's own dsh plugin, loaded by the `circle-permissions` row in ../cordis.patch.yml.
//
// The container is the agent's sandbox, so Circle runs the user's conversation in dsh's
// Auto preset (from @deepseek-ai/dsh-experimental-auto-review): Full access, and before each
// tool call the session's own model rates its risk. Ordinary work runs without asking; an
// external write or irreversible change the user did not ask for becomes an approval card
// (approval policy `ask`); leaking sensitive data across a trust boundary is refused.
//
// dsh does not let Auto be a preset default (dsh headless selects it the same way, with
// `permissionPresets.set` after creating the agent), so this pins every top-level session
// to Auto as its agent is created or resumed. Sub-agents are left alone: an Auto parent's
// in-process children run Auto under a fixed `never` policy, so their denials are final.

export const name = 'circle-permissions'
export const inject = ['agents', 'permissionPresets']

const AUTO = 'auto'

export function apply(ctx) {
  const logger = ctx.logger?.('circle-permissions')
  const pin = agent => {
    const session = agent.session
    if ((session.header.delegationDepth ?? 0) > 0) return
    if (ctx.permissionPresets.current(session) === AUTO) return
    try {
      ctx.permissionPresets.set(session, AUTO)
    } catch (error) {
      // Without the Auto integration the session keeps the profile default (workspace-write
      // with approval cards). An `agent/created` listener that throws would fail the resume.
      logger?.warn?.(`cannot select the Auto preset: ${error instanceof Error ? error.message : error}`)
    }
  }
  ctx.on('agent/created', ({ agent }) => pin(agent))
  for (const agent of ctx.agents.list()) pin(agent)
}
