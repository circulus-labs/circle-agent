// The agent side of Circle's settings. The gateway owns the user's settings and sends what the
// container needs; agent-host stores it where dsh reads it and interprets nothing beyond file
// formats:
//
//   - provider keys go into dsh's credential store ($DSH_HOME/.credentials.yaml). dsh reloads
//     the file on change, so a key works on the next model request without a restart. Keys are
//     write-only here: status answers say whether one is set and show at most its last 4 chars.
//   - custom provider routes (and when to compact the conversation) go into the settings file, which the circle profile's llm-pi-ai row
//     reads when dsh starts (bundle/cordis.patch.yml); the gateway's hash of them tells both
//     sides whether the container is up to date.
//   - the model catalog (scripts/export-models.mjs, baked into the image) is served as is.
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Document, isMap, parseDocument } from 'yaml'

/** What this agent-host can do for the gateway, reported by `circle/settings.status`. */
export const SETTINGS_FEATURES = ['settings', 'credentials', 'models', 'context'] as const

export interface SettingsPaths {
  /** Custom provider routes from the gateway, read by the circle profile at dsh startup. */
  settingsFile: string
  /** dsh's credential store. */
  credentialsFile: string
  /** The model catalog exported at image build time. */
  modelsFile: string
  /** What the last request's context held, written by the circle profile (bundle/lib/context.js). */
  contextReportFile?: string
  /** USER.md, the user's profile in the workspace (the 动态 plugin puts it in the system prompt). */
  memoryFile?: string
}

const MAX_MEMORY_BYTES = 64 * 1024

/** Credential references are environment-variable-style names, e.g. OPENAI_API_KEY. */
export const CREDENTIAL_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const MAX_CREDENTIAL_LENGTH = 8192
const MAX_SETTINGS_BYTES = 256 * 1024

export interface CredentialStatus {
  configured: boolean
  /** Where the value comes from: the credential store (set through Circle) or the container's environment. */
  source?: 'store' | 'env'
  /** The last 4 characters, for keys long enough that this gives nothing away. */
  hint?: string
}

export class SettingsError extends Error {
  constructor(
    readonly kind: 'invalid' | 'io',
    message: string,
  ) {
    super(message)
  }
}

export function credentialHint(value: string): string | undefined {
  return value.length >= 16 ? `…${value.slice(-4)}` : undefined
}

export class AgentSettings {
  private models: unknown
  /** Credential writes are read-modify-write of one file: one at a time. */
  private writing: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly paths: SettingsPaths,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  // ------------------------------------------------------------------ custom provider routes

  /** The hash of the routes the container has now, or null before the gateway sent any. */
  async settingsHash(): Promise<string | null> {
    try {
      const data = JSON.parse(await readFile(this.paths.settingsFile, 'utf8')) as { hash?: unknown }
      return typeof data.hash === 'string' ? data.hash : null
    } catch {
      return null
    }
  }

  /** Stores the gateway's routes; `changed` is false when the container already had this hash. */
  async apply(params: unknown): Promise<{ changed: boolean }> {
    const p = (params ?? {}) as { hash?: unknown; providers?: unknown; compaction?: unknown; context?: unknown }
    if (typeof p.hash !== 'string' || p.hash.length === 0 || p.hash.length > 128) throw new SettingsError('invalid', 'circle/settings.apply needs { hash, providers }')
    if (typeof p.providers !== 'object' || p.providers === null || Array.isArray(p.providers)) throw new SettingsError('invalid', 'providers must be an object')
    // When the conversation is compacted (bundle/lib/compaction.js reads it); absent: dsh's default.
    // and which model writes the summary; absent: the conversation's own model.
    let compaction: { thresholdTokens?: number; summarization?: { provider: string; model: string } } | undefined
    if (p.compaction !== undefined && p.compaction !== null) {
      if (typeof p.compaction !== 'object') throw new SettingsError('invalid', 'compaction must be an object')
      const { thresholdTokens: tokens, summarization } = p.compaction as { thresholdTokens?: unknown; summarization?: { provider?: unknown; model?: unknown } }
      if (tokens !== undefined && (!Number.isInteger(tokens) || (tokens as number) <= 0)) throw new SettingsError('invalid', 'compaction.thresholdTokens must be a positive integer')
      if (summarization !== undefined && (typeof summarization?.provider !== 'string' || !summarization.provider || typeof summarization.model !== 'string' || !summarization.model)) {
        throw new SettingsError('invalid', 'compaction.summarization must be { provider, model }')
      }
      compaction = {
        ...(tokens !== undefined ? { thresholdTokens: tokens as number } : {}),
        ...(summarization ? { summarization: { provider: summarization.provider as string, model: summarization.model as string } } : {}),
      }
    }
    // The context modules (bundle/lib/context.js reads them); the gateway validated them.
    if (p.context !== undefined && p.context !== null && (typeof p.context !== 'object' || Array.isArray(p.context))) throw new SettingsError('invalid', 'context must be an object')
    const context = p.context ?? undefined
    if ((await this.settingsHash()) === p.hash) return { changed: false }
    const text = `${JSON.stringify({ hash: p.hash, providers: p.providers, ...(compaction ? { compaction } : {}), ...(context ? { context } : {}) }, null, 2)}\n`
    if (Buffer.byteLength(text) > MAX_SETTINGS_BYTES) throw new SettingsError('invalid', 'settings are too large')
    try {
      await mkdir(dirname(this.paths.settingsFile), { recursive: true })
      const partial = `${this.paths.settingsFile}.part`
      await writeFile(partial, text, { mode: 0o600 })
      await rename(partial, this.paths.settingsFile)
    } catch (error) {
      throw new SettingsError('io', `could not write the settings: ${(error as Error).message}`)
    }
    return { changed: true }
  }

  // ------------------------------------------------------------------ context

  /** The context report, or null before the runtime has answered a request. */
  async contextReport(): Promise<unknown> {
    if (!this.paths.contextReportFile) return null
    try {
      return JSON.parse(await readFile(this.paths.contextReportFile, 'utf8'))
    } catch {
      return null
    }
  }

  /** USER.md's text ('' when there is none yet). */
  async readMemory(): Promise<{ text: string }> {
    if (!this.paths.memoryFile) throw new SettingsError('invalid', 'this agent has no memory file')
    try {
      return { text: await readFile(this.paths.memoryFile, 'utf8') }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '' }
      throw new SettingsError('io', `could not read the memory: ${(error as Error).message}`)
    }
  }

  async writeMemory(params: unknown): Promise<{ text: string }> {
    if (!this.paths.memoryFile) throw new SettingsError('invalid', 'this agent has no memory file')
    const text = (params as { text?: unknown } | undefined)?.text
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_MEMORY_BYTES) throw new SettingsError('invalid', 'memory must be text up to 64 KB')
    try {
      await mkdir(dirname(this.paths.memoryFile), { recursive: true })
      const partial = `${this.paths.memoryFile}.circle-part`
      await writeFile(partial, text)
      await rename(partial, this.paths.memoryFile)
    } catch (error) {
      throw new SettingsError('io', `could not save the memory: ${(error as Error).message}`)
    }
    return { text }
  }

  // ------------------------------------------------------------------ credentials

  async credentialStatus(names: readonly string[]): Promise<Record<string, CredentialStatus>> {
    const refs = refsOf(await this.loadCredentials())
    const out: Record<string, CredentialStatus> = {}
    for (const name of names) {
      if (!CREDENTIAL_NAME.test(name)) continue
      const stored = refs[name]
      const fromEnv = this.env[name]
      if (typeof stored === 'string' && stored !== '') out[name] = { configured: true, source: 'store', ...hint(stored) }
      else if (fromEnv) out[name] = { configured: true, source: 'env', ...hint(fromEnv) }
      else out[name] = { configured: false }
    }
    return out
  }

  async setCredential(name: unknown, value: unknown): Promise<CredentialStatus> {
    if (typeof name !== 'string' || !CREDENTIAL_NAME.test(name)) throw new SettingsError('invalid', 'the credential name must look like OPENAI_API_KEY')
    if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_CREDENTIAL_LENGTH) throw new SettingsError('invalid', 'the credential value must be a non-empty string')
    return this.serialized(async () => {
      const doc = await this.loadCredentials()
      if (!doc.has('version')) doc.set('version', 1)
      doc.setIn(['refs', name], value.trim())
      const refs = doc.get('refs', true)
      if (isMap(refs)) refs.flow = false // `refs: {}` would otherwise grow as one flow mapping
      await this.saveCredentials(doc)
      return (await this.credentialStatus([name]))[name]!
    })
  }

  async unsetCredential(name: unknown): Promise<CredentialStatus> {
    if (typeof name !== 'string' || !CREDENTIAL_NAME.test(name)) throw new SettingsError('invalid', 'the credential name must look like OPENAI_API_KEY')
    return this.serialized(async () => {
      const doc = await this.loadCredentials()
      if (doc.hasIn(['refs', name])) {
        doc.deleteIn(['refs', name])
        await this.saveCredentials(doc)
      }
      return (await this.credentialStatus([name]))[name]!
    })
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writing.then(task, task)
    this.writing = run.catch(() => {})
    return run
  }

  private async loadCredentials(): Promise<Document> {
    let text: string
    try {
      text = await readFile(this.paths.credentialsFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Document({ version: 1 })
      throw new SettingsError('io', `could not read the credential store: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)
    }
    const doc = parseDocument(text)
    // The YAML parser quotes the offending line in its message, which here would be a secret.
    if (doc.errors.length > 0) throw new SettingsError('io', `the credential store is not valid YAML (line ${doc.errors[0]!.linePos?.[0]?.line ?? '?'})`)
    return doc
  }

  /**
   * Replaces the store atomically (dsh watches it and reloads; a half-written file would be
   * refused), keeping comments and the `records` other plugins wrote. No line folding: a key
   * stays on its line. dsh refuses a file other users can read, hence 0600.
   */
  private async saveCredentials(doc: Document): Promise<void> {
    const partial = `${this.paths.credentialsFile}.circle-part`
    try {
      await mkdir(dirname(this.paths.credentialsFile), { recursive: true })
      await writeFile(partial, doc.toString({ lineWidth: 0 }), { mode: 0o600 })
      await chmod(partial, 0o600)
      await rename(partial, this.paths.credentialsFile)
    } catch (error) {
      throw new SettingsError('io', `could not write the credential store: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)
    }
  }

  // ------------------------------------------------------------------ models

  async modelCatalog(): Promise<unknown> {
    if (this.models === undefined) {
      try {
        this.models = JSON.parse(await readFile(this.paths.modelsFile, 'utf8'))
      } catch {
        return { source: null, providers: [] }
      }
    }
    return this.models
  }
}

function refsOf(doc: Document): Record<string, unknown> {
  const refs = doc.get('refs')
  const json = refs && typeof refs === 'object' && 'toJSON' in refs ? (refs as { toJSON(): unknown }).toJSON() : undefined
  return json && typeof json === 'object' ? (json as Record<string, unknown>) : {}
}

function hint(value: string): { hint?: string } {
  const h = credentialHint(value)
  return h ? { hint: h } : {}
}
