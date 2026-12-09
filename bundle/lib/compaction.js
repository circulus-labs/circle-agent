// When a long conversation is compacted, and by which model: the user picks a token count in Circle's settings
// (300K, 400K, 500K or 1M; absent means dsh's default, 80% of the model's window). The gateway
// sends it with the custom endpoints and agent-host writes it to the settings file, which the
// circle profile's compaction-basic row reads at startup (../cordis.patch.yml).
//
// dsh-compaction-basic sets its trigger as a fraction of each model's context window, never as a
// token count, so this turns the count into a per-model `thresholdRatio` for every model whose
// window is known: the pi-ai catalog (models.json), the providers.json adapter routes and the
// user's own endpoints. A model whose window is unknown keeps dsh's default. dsh still caps the
// trigger at the window minus the request's output and its headroom, so 1M on a 1M model means
// "as late as is safe".
import { readFileSync } from 'node:fs'

/** The default verbatim tail (dsh's retainRatio); it must stay below the trigger. */
const RETAIN_RATIO = 0.16

const readJson = path => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

/** Every known `{ provider, model, contextWindow }`, from the three places routes come from. */
export function knownWindows({ catalog = {}, models = {}, settings = {} } = {}) {
  const out = new Map()
  const add = (provider, model, contextWindow) => {
    if (typeof provider !== 'string' || typeof model !== 'string') return
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return
    out.set(`${provider}\u0000${model}`, { provider, model, contextWindow })
  }
  for (const p of Array.isArray(models.providers) ? models.providers : []) {
    for (const m of Array.isArray(p?.models) ? p.models : []) add(p.id, m?.id, m?.contextWindow)
  }
  for (const [provider, p] of Object.entries(catalog.providers ?? {})) {
    for (const m of Array.isArray(p?.models) ? p.models : []) add(provider, m?.id, m?.contextWindow)
  }
  for (const [provider, p] of Object.entries(settings.providers ?? {})) {
    if (provider in (catalog.providers ?? {}) || !p || !Array.isArray(p.models)) continue
    for (const id of p.models) add(provider, id, p.contextWindow || 128000)
  }
  return [...out.values()]
}

/** The compaction trigger the user picked, or undefined for dsh's default. */
export function thresholdTokens(settings = {}) {
  const value = settings?.compaction?.thresholdTokens
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/** The model the user picked to write summaries (`{ provider, model }`), or undefined for the conversation's own. */
export function summarizationModel(settings = {}) {
  const s = settings?.compaction?.summarization
  return typeof s?.provider === 'string' && s.provider && typeof s?.model === 'string' && s.model ? { provider: s.provider, model: s.model } : undefined
}

/** compaction-basic's config for the user's settings: `{}` (dsh's defaults) when none is set. */
export function compactionConfig(sources = {}) {
  const summary = summarizationModel(sources.settings)
  // dsh takes the pair together; empty means "the latest routed request's model".
  const summarization = summary ? { summarizationProvider: summary.provider, summarizationModel: summary.model } : {}
  const tokens = thresholdTokens(sources.settings)
  if (tokens === undefined) return summarization
  const modelPolicies = knownWindows(sources).map(({ provider, model, contextWindow }) => {
    const thresholdRatio = Math.min(1, tokens / contextWindow)
    return {
      provider,
      model,
      thresholdRatio,
      // A small trigger on a huge window would otherwise sit below the default tail.
      ...(thresholdRatio <= RETAIN_RATIO * 1.5 ? { retainRatio: thresholdRatio / 2 } : {}),
    }
  })
  return modelPolicies.length > 0 ? { ...summarization, modelPolicies } : summarization
}

/** Reads the three files the way the circle profile lays them out (`$CIRCLE_HOME`, `$CIRCLE_SETTINGS_FILE`). */
export function compactionConfigFromEnv(env = process.env) {
  const home = env.CIRCLE_HOME || '/opt/circle'
  return compactionConfig({
    catalog: readJson(`${home}/bundle/providers.json`),
    models: readJson(`${home}/models.json`),
    settings: readJson(env.CIRCLE_SETTINGS_FILE || '/data/circle/settings.json'),
  })
}
