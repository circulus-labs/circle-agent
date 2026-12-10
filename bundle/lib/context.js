// Circle's context manager, loaded by the `circle-context` row in ../cordis.patch.yml.
//
// What the model sees on every request, by module (Settings → 上下文 in Circle):
//   - 人设 (persona): replaces the Circle persona section, or keeps the default.
//   - 指令 (instructions): the user's own standing instructions, a section of their own.
//   - prompt sections: each named section can be switched off (the user profile, the Gmail guide,
//     dsh's tool guides...).
//   - tools: tools the user switched off are hidden from the main agent.
//   - tool results: a tool's output is for the step that asked for it. Once the model has moved on,
//     the output leaves the context and a one-line placeholder (tool, arguments, size) stays:
//     everything from earlier turns; inside a long turn, the older outputs once the turn holds more
//     than a budget (and never again in a turn where the model fetched a cleared output anew).
//     The replacement is dsh's replay-safe surface replace (as dsh-compaction-tool-result-pruner
//     does), so the session log keeps the full output. Clearing happens at a turn's start (when
//     the cache has usually gone cold anyway) or in one batch per budget overflow, so a
//     prompt-cache prefix breaks rarely.
//   - subagents: a delegated worker gets the persona and tools minus the user profile, the Gmail
//     guide and the tools that act for the user (send mail, add to-dos, use logins...).
//
// Settings come from $CIRCLE_SETTINGS_FILE (`context`), written by agent-host for the gateway; a
// change restarts dsh. The plugin also writes $DSH_HOME/circle-context.json: the prompt sections
// and tools of the last main-agent request with their sizes, and that request's token usage, so
// Circle's settings can show where the tokens go.
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const name = 'circle-context'
export const inject = ['agents', 'systemPrompt', 'tools']

/**
 * Tool output the current turn may hold, in tokens. Past it, the older outputs of the turn leave
 * the context until half of it is left; 0 never clears inside a turn. Earlier turns' outputs
 * always leave. A whole-turn budget (not a count) because a task can need several outputs at once:
 * the model rarely writes down what it needs, and clearing what it still uses makes it fetch again.
 */
export const DEFAULT_TURN_BUDGET_TOKENS = 50_000
/** The newest results of a turn that always stay, whatever their size. */
export const MIN_KEEP = 2
const CHARS_PER_TOKEN = 4
/** Outputs this small cost less than the cache break, so they stay. */
export const MIN_RESULT_CHARS = 400
/** Tools whose results are the user's words, instructions or another model's report. */
export const KEEP_TOOLS = new Set(['ask_user_question', 'subagent', 'subagent_fork', 'skill', 'secrets_request'])
/** Tools a delegated worker does not get: acting for the user, and orchestration. */
export const SUBAGENT_DENY = [
  'gmail_send', 'gmail_draft', 'gmail_trash', 'gmail_label',
  'browser_fill_secret', 'browser_handoff', 'browser_upload', 'secrets_request',
  'reminders_add', 'reminders_update', 'reminders_delete',
  'papers_save_translation', 'papers_translation_style', 'papers_save_note',
  'workflow', 'create_goal', 'update_goal', 'present',
]
/** Prompt sections a delegated worker does not get. */
export const SUBAGENT_DROP_SECTIONS = ['circle-feeds:user-profile', 'circle-gmail:guide']

const PERSONA_SECTION = 'deployment:persona-prefix'
const STUB_PREFIX = '[Output of '

const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

const posInt = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback)

/** The `context` settings, with defaults. */
export function contextSettings(settings = {}) {
  const c = settings?.context ?? {}
  const results = c.toolResults ?? {}
  return {
    persona: typeof c.persona === 'string' && c.persona.trim() ? c.persona.trim() : undefined,
    instructions: typeof c.instructions === 'string' && c.instructions.trim() ? c.instructions.trim() : undefined,
    disabledSections: new Set(Object.entries(c.sections ?? {}).filter(([, on]) => on === false).map(([n]) => n)),
    disabledTools: new Set(Array.isArray(c.tools?.disabled) ? c.tools.disabled.filter(n => typeof n === 'string') : []),
    trimResults: results.enabled !== false,
    turnBudgetTokens: posInt(results.turnBudgetTokens, DEFAULT_TURN_BUDGET_TOKENS),
    slimSubagents: c.subagents?.slim !== false,
  }
}

/**
 * A rough token count: CJK characters about one token each, other text about 3.5 characters a
 * token (measured on real sessions: tool output, code and JSON run nearer 3 than 4; Chinese pages
 * about 1.5 characters a token overall).
 */
export function estimateTokens(text) {
  if (!text) return 0
  let wide = 0
  for (const ch of text) if (ch.codePointAt(0) > 0x2e80) wide++
  return Math.ceil(wide + (text.length - wide) / 3.5)
}

/** A result's size in tokens: its estimate when known, else from its length. */
const tokensOf = r => r.tokens ?? Math.ceil(r.chars / CHARS_PER_TOKEN)

const textOf = blocks => (Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('') : '')

/** A short hint of what a call was about: its URL, path, query or command. */
export function argumentHint(args) {
  let parsed
  try {
    parsed = typeof args === 'string' ? JSON.parse(args) : args
  } catch {
    parsed = undefined
  }
  if (!parsed || typeof parsed !== 'object') return typeof args === 'string' ? args.slice(0, 120) : ''
  for (const key of ['url', 'path', 'file_path', 'query', 'queries', 'command', 'pattern', 'id', 'messageId', 'threadId', 'name']) {
    if (parsed[key] !== undefined) {
      const value = Array.isArray(parsed[key]) ? parsed[key].join(', ') : String(parsed[key])
      return `${key}: ${value.length > 140 ? `${value.slice(0, 140)}…` : value}`
    }
  }
  const json = JSON.stringify(parsed)
  return json.length > 140 ? `${json.slice(0, 140)}…` : json
}

export function stubText(name, hint, chars) {
  return `${STUB_PREFIX}${name}${hint ? ` (${hint})` : ''} removed from context after use: ${chars} characters. Call the tool again if you need it.]`
}

/**
 * Which tool results to replace now. Pure, for tests.
 * @param results - surface tool results in order: { seq, turn, name, chars, tokens?, rich, stub }.
 * @param currentTurn - the turn in progress.
 * @returns the seqs to replace (empty when below the batch threshold).
 */
export function selectStale(results, currentTurn, { turnBudgetTokens = DEFAULT_TURN_BUDGET_TOKENS, suspended = false } = {}) {
  const eligible = r => !r.stub && !r.rich && !KEEP_TOOLS.has(r.name) && r.chars >= MIN_RESULT_CHARS
  const stale = results.filter(r => r.turn < currentTurn && eligible(r)).map(r => r.seq)
  if (suspended || turnBudgetTokens <= 0) return stale
  const live = results.filter(r => r.turn === currentTurn && !r.stub)
  // Counted in tokens, not characters: a Chinese page is about 1.5 characters a token, so a
  // character budget let it run to two or three times the limit (B 站 runs, 2026-12).
  const budget = turnBudgetTokens
  if (live.reduce((a, r) => a + tokensOf(r), 0) <= budget) return stale
  // Over budget: keep the newest outputs up to half of it (at least MIN_KEEP), clear the rest.
  let kept = 0
  for (let i = live.length - 1, n = 0; i >= 0; i--, n++) {
    const r = live[i]
    if (n >= MIN_KEEP && kept + tokensOf(r) > budget / 2) {
      for (let j = 0; j <= i; j++) if (eligible(live[j])) stale.push(live[j].seq)
      break
    }
    kept += tokensOf(r)
  }
  return stale
}

/** Whether the model called again, with the same arguments, a tool whose output this turn cleared. */
export function refetched(results, currentTurn) {
  const cleared = new Set(results.filter(r => r.turn === currentTurn && r.stub).map(r => `${r.name}\u0000${r.args}`))
  if (cleared.size === 0) return false
  return results.some(r => r.turn === currentTurn && !r.stub && cleared.has(`${r.name}\u0000${r.args}`))
}

/** Surface tool results of a session, with the call each answers. */
export function surfaceResults(session) {
  const calls = new Map()
  const results = []
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq)
    if (!event) continue
    if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content ?? []) if (block?.type === 'tool-call') calls.set(block.id, block)
    } else if (event.type === 'tool/result') {
      const message = session.deriveEventMessage?.(event) ?? event.data?.message
      const content = message?.content ?? []
      const callId = message?.source?.callId ?? message?.toolCallId
      const call = calls.get(callId)
      const text = textOf(content)
      results.push({
        seq,
        event,
        message,
        turn: event.data?.turn ?? 0,
        name: call?.name ?? 'tool',
        args: call?.arguments,
        chars: text.length,
        tokens: estimateTokens(text),
        rich: content.some(b => b?.type !== 'text'),
        stub: text.startsWith(STUB_PREFIX),
      })
    }
  }
  return results
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger?.('circle-context')
  const env = config.env ?? process.env
  const settings = contextSettings(config.settings ?? readJson(env.CIRCLE_SETTINGS_FILE || '/data/circle/settings.json'))
  const reportFile = config.reportFile ?? join(env.DSH_HOME || join(homedir(), '.dsh'), 'circle-context.json')
  const turns = new WeakMap()
  const suspendedTurn = new WeakMap()
  const depthOf = agent => agent?.session?.header?.delegationDepth ?? 0

  // ── Prompt modules ──────────────────────────────────────────────────────────────────────────
  if (settings.instructions) {
    ctx.systemPrompt.section({ name: 'circle-context:instructions', order: 50, interpolate: false, text: `# The user's standing instructions\n\n${settings.instructions}` })
  }
  // No system-prompt note about the clearing: telling the model its outputs will leave made it
  // fetch more (eval, 2026-12-10); the placeholder itself says to call the tool again.

  let lastAssembly
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    const before = result.sections.map(s => ({ name: s.name, chars: s.text.length, tokens: estimateTokens(s.text) }))
    result.sections = result.sections
      .filter(s => !settings.disabledSections.has(s.name))
      .map(s => (s.name === PERSONA_SECTION && settings.persona ? { ...s, text: settings.persona, interpolate: false } : s))
    lastAssembly = { scope: context?.scope, sections: before, contexts: result.contexts.map(c => ({ name: c.name, chars: c.text.length, tokens: estimateTokens(c.text) })) }
    return result
  })

  // ── Per-agent tools and subagent slimming ──────────────────────────────────────────────────
  const known = () => new Set(ctx.tools.definitions().map(d => d.name))
  const setUpAgent = agent => {
    const agentCtx = agent.ctx
    if (!agentCtx) return
    const names = known()
    const sub = depthOf(agent) > 0
    const deny = [...settings.disabledTools, ...(sub && settings.slimSubagents ? SUBAGENT_DENY : [])].filter(n => names.has(n))
    if (deny.length > 0) {
      try {
        agentCtx.tools.restrict({ deny: [...new Set(deny)] })
      } catch (error) {
        logger?.warn?.(`cannot hide tools: ${error instanceof Error ? error.message : error}`)
      }
    }
    if (sub && settings.slimSubagents) {
      agentCtx.on('system-prompt/assemble', async (assembly, context, next) => {
        const result = await next()
        result.sections = result.sections.filter(s => !SUBAGENT_DROP_SECTIONS.includes(s.name))
        return result
      })
    }
  }
  ctx.on('agent/created', ({ agent }) => setUpAgent(agent))
  for (const agent of ctx.agents.list()) setUpAgent(agent)

  // ── Turn tracking ──────────────────────────────────────────────────────────────────────────
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') turns.set(session, event.data?.turn ?? 0)
    if (event.type === 'assistant/message' && event.data?.usage && (session.header?.delegationDepth ?? 0) === 0) writeReport(session, event.data.usage)
  })
  const currentTurn = session => {
    if (turns.has(session)) return turns.get(session)
    const events = session.ownEvents?.() ?? []
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'turn/start') return events[i].data?.turn ?? 0
    return 0
  }

  // ── Tool-result trimming ───────────────────────────────────────────────────────────────────
  const trim = agent => {
    const session = agent.session
    const results = surfaceResults(session)
    const turn = currentTurn(session)
    if (suspendedTurn.get(session) !== turn && refetched(results, turn)) {
      // The model needed what was cleared: leave this turn's outputs alone from here on.
      suspendedTurn.set(session, turn)
      logger?.info?.('an output cleared in this turn was fetched again; no more clearing until the turn ends')
    }
    const seqs = new Set(selectStale(results, turn, { turnBudgetTokens: settings.turnBudgetTokens, suspended: suspendedTurn.get(session) === turn }))
    if (seqs.size === 0) return 0
    let removed = 0
    for (const r of results) {
      if (!seqs.has(r.seq)) continue
      const message = { ...r.message, content: [{ type: 'text', text: stubText(r.name, argumentHint(r.args), r.chars) }] }
      session.append('compaction/prune', {
        shadowedRange: { start: r.seq, end: r.seq },
        shadowedSeqs: [r.seq],
        shadowedTokenCount: ctx.get('tokenMeter')?.estimateMessage?.(r.message) ?? estimateTokens(textOf(r.message?.content)),
      })
      session.append('tool/result', { ...r.event.data, message }, { surfaceOp: { op: 'replace', startSeq: r.seq, endSeq: r.seq }, sourceEventSeqs: [r.seq] })
      removed += r.chars
    }
    logger?.info?.(`moved ${seqs.size} tool outputs (${removed} chars) out of the context`)
    return removed
  }
  if (settings.trimResults) {
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (!signal?.aborted) {
        try {
          trim(agent)
        } catch (error) {
          logger?.warn?.(`tool-output trimming failed: ${error instanceof Error ? error.message : error}`)
        }
      }
      return next()
    })
  }

  // ── Report for Circle's settings ───────────────────────────────────────────────────────────
  function writeReport(session, usage) {
    try {
      const tools = ctx.tools.schemas(lastAssembly?.scope).map(t => {
        const json = JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters })
        return { name: t.name, chars: json.length, tokens: estimateTokens(json) }
      })
      const prompt = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      const report = {
        at: new Date().toISOString(),
        sections: (lastAssembly?.sections ?? []).map(s => ({ ...s, enabled: !settings.disabledSections.has(s.name) })),
        contexts: lastAssembly?.contexts ?? [],
        tools: tools.sort((a, b) => b.tokens - a.tokens),
        hiddenTools: [...settings.disabledTools],
        lastRequest: { promptTokens: prompt, cachedTokens: usage.cacheReadTokens ?? 0, outputTokens: usage.outputTokens ?? 0 },
        toolResults: { enabled: settings.trimResults, turnBudgetTokens: settings.turnBudgetTokens, onSurface: surfaceResults(session).filter(r => !r.stub).reduce((a, r) => a + r.chars, 0) },
      }
      const tmp = `${reportFile}.tmp`
      writeFileSync(tmp, JSON.stringify(report, null, 2))
      renameSync(tmp, reportFile)
    } catch (error) {
      logger?.debug?.(`context report not written: ${error instanceof Error ? error.message : error}`)
    }
  }

  // ── /context: what the context holds now ───────────────────────────────────────────────────
  // Optional services come through ctx.get: reading an uninjected one off ctx throws, and a
  // throw in apply unloads the whole plugin.
  const commands = ctx.get('commands')
  if (commands) {
    commands.register({
      name: 'context',
      description: 'Show what fills the context: prompt, tools, conversation',
      handler: invocation => {
        const r = readJson(reportFile)
        const sum = list => (list ?? []).filter(x => x.enabled !== false).reduce((a, x) => a + x.tokens, 0)
        const results = surfaceResults(invocation.agent.session)
        const live = results.filter(x => !x.stub)
        const lines = [
          `System prompt: ~${sum(r.sections)} tokens in ${(r.sections ?? []).filter(s => s.enabled !== false).length} sections`,
          `Tools: ~${sum(r.tools)} tokens for ${(r.tools ?? []).length} tools`,
          `Last request: ${r.lastRequest?.promptTokens ?? '?'} prompt tokens (${r.lastRequest?.cachedTokens ?? 0} cached)`,
          `Tool outputs in context: ${live.length} (${live.reduce((a, x) => a + x.chars, 0)} chars); ${results.length - live.length} already replaced by placeholders`,
        ]
        return { kind: 'success', text: lines.join('\n') }
      },
    })
  }
}
