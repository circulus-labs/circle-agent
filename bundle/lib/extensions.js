// Plugins and connectors the user installed from Circle's settings (the + on 插件 / 连接器).
// agent-host (host/src/extensions.ts) puts each package in $DSH_HOME/circle-extensions/<id>/ and
// lists them in index.json; this mounts the enabled ones as cordis plugins when dsh starts, and
// writes the ones that failed to load to load-errors.json so the settings page can say why.
//
// They are ordinary dsh plugins (`name`, `inject`, `apply`), running with the agent's trust, like
// the built-in ones: installing one is the user's explicit choice in settings, never the model's.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** `$DSH_HOME/circle-extensions`. */
export function extensionsRoot(env = process.env) {
  return join(env.DSH_HOME || join(homedir(), '.dsh'), 'circle-extensions')
}

const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** The entry file Node would import for the package in `dir`, or undefined. */
export function entryOf(dir, pkg) {
  const exp = pkg?.exports
  const fromExports = typeof exp === 'string' ? exp : typeof exp?.['.'] === 'string' ? exp['.'] : (exp?.['.']?.import ?? exp?.['.']?.default ?? exp?.import ?? exp?.default)
  for (const candidate of [fromExports, pkg?.main, 'index.js']) {
    if (typeof candidate !== 'string') continue
    const path = resolve(dir, candidate)
    if (path.startsWith(resolve(dir)) && existsSync(path)) return path
  }
  return undefined
}

/** The enabled packages: `{ id, dir, entry }`, plus the ones that cannot load at all. */
export function enabledExtensions(root = extensionsRoot()) {
  const list = readJson(join(root, 'index.json'), {}).extensions
  const out = []
  const broken = {}
  for (const record of Array.isArray(list) ? list : []) {
    if (!record?.enabled || typeof record.id !== 'string' || typeof record.dir !== 'string') continue
    const dir = resolve(root, record.dir)
    if (!dir.startsWith(resolve(root))) continue
    const entry = entryOf(dir, readJson(join(dir, 'package.json'), undefined))
    if (entry) out.push({ id: record.id, dir, entry })
    else broken[record.id] = 'the package has no entry file'
  }
  return { extensions: out, broken }
}

/** Imports and mounts every enabled package under `ctx`; resolves to the load errors by id. */
export async function loadExtensions(ctx, { root = extensionsRoot(), importer = path => import(pathToFileURL(path).href), logger } = {}) {
  const { extensions, broken } = enabledExtensions(root)
  const errors = { ...broken }
  for (const { id, entry } of extensions) {
    try {
      const mod = await importer(entry)
      const plugin = typeof mod?.apply === 'function' ? mod : mod?.default
      if (typeof plugin?.apply !== 'function' && typeof plugin !== 'function') throw new Error('it does not export a dsh plugin (apply)')
      ctx.plugin(plugin, readJson(join(root, `${id}.config.json`), undefined))
      logger?.info?.(`installed plugin ${id} loaded`)
    } catch (error) {
      errors[id] = String(error?.message ?? error).slice(0, 300)
      logger?.warn?.(`installed plugin ${id} did not load: ${errors[id]}`)
    }
  }
  if (existsSync(root)) {
    try {
      const file = join(root, 'load-errors.json')
      writeFileSync(`${file}.part`, `${JSON.stringify(errors, null, 2)}\n`, { mode: 0o600 })
      renameSync(`${file}.part`, file)
    } catch {
      // the settings page just won't show why
    }
  }
  return errors
}
