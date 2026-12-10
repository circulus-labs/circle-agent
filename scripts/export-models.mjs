#!/usr/bin/env node
// Build-time export of the models the circle profile can serve, for Circle's settings UI.
//
//   node scripts/export-models.mjs <bundle/providers.json> <pi-ai providers/data dir> > models.json
//
// Reads the routes in providers.json and, for pi-ai routes, the chat models of pi-ai's installed
// catalog (the same catalog dsh-llm-pi-ai serves). The Dockerfile runs it against the pinned dsh,
// so the list always matches the image; a provider missing from the catalog fails the build.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [providersFile, dataDir] = process.argv.slice(2)
if (!providersFile || !dataDir) {
  console.error('usage: export-models.mjs <providers.json> <pi-ai providers/data dir>')
  process.exit(2)
}

const { providers } = JSON.parse(readFileSync(providersFile, 'utf8'))
const out = []
for (const [id, provider] of Object.entries(providers)) {
  let models
  // The endpoint and protocol the route ships with: the settings pane shows them as placeholders,
  // and 获取可用模型 uses them when the user points the provider elsewhere.
  let endpoint = { baseURL: provider.baseURL, api: provider.api }
  if (provider.adapter) {
    models = (provider.models ?? []).map(m => ({
      id: m.id,
      name: m.name ?? m.id,
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      // An adapter route's reasoning efforts come from providers.json: pi-ai's catalog does not cover it.
      ...(m.reasoning !== undefined ? { reasoning: Boolean(m.reasoning) } : {}),
      ...(m.efforts?.length ? { efforts: m.efforts } : {}),
    }))
  } else {
    const catalog = JSON.parse(readFileSync(join(dataDir, `${id}.json`), 'utf8'))
    models = []
    for (const api of Object.values(catalog)) {
      for (const entry of Object.values(api)) {
        if (entry?.type !== 'chat') continue
        const efforts = entry.reasoning && entry.thinkingLevelMap
          ? Object.entries(entry.thinkingLevelMap).filter(([, wire]) => wire !== null).map(([level]) => level)
          : []
        models.push({
          id: entry.id,
          name: entry.name ?? entry.id,
          ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
          ...(entry.maxTokens ? { maxTokens: entry.maxTokens } : {}),
          input: entry.input ?? ['text'],
          reasoning: Boolean(entry.reasoning),
          ...(efforts.length > 0 ? { efforts } : {}),
          ...(entry.cost ? { cost: { input: entry.cost.input, output: entry.cost.output } } : {}),
        })
      }
    }
    if (models.length === 0) throw new Error(`pi-ai's catalog has no chat models for ${id}`)
    // A route may mix protocols (OpenRouter); the one most of its models speak stands for it.
    if (!endpoint.baseURL) {
      const counts = new Map()
      for (const [api, entries] of Object.entries(catalog)) {
        const chat = Object.values(entries).filter(e => e?.type === 'chat' && e.baseUrl)
        if (chat.length > (counts.get('best')?.n ?? 0)) counts.set('best', { n: chat.length, baseURL: chat[0].baseUrl, api })
      }
      const best = counts.get('best')
      if (best) endpoint = { baseURL: best.baseURL, api: best.api }
    }
  }
  out.push({ id, name: provider.name, key: provider.key, ...(endpoint.baseURL ? { baseURL: endpoint.baseURL } : {}), ...(endpoint.api ? { api: endpoint.api } : {}), models })
}

const piAi = JSON.parse(readFileSync(join(dataDir, '..', '..', '..', 'package.json'), 'utf8'))
process.stdout.write(`${JSON.stringify({ source: `${piAi.name}@${piAi.version}`, providers: out })}\n`)
