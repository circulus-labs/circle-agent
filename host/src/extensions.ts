// Plugins and connectors the user installs from Circle's settings (the + on 插件 / 连接器): dsh
// plugin packages from npm, a GitHub repository or a folder on this computer. agent-host only
// puts the files in place and keeps the list; the circle profile's `circle-permissions` plugin
// (bundle/lib/extensions.js) loads the enabled ones when dsh starts, and records the ones that
// failed to load. The gateway restarts dsh after a change.
//
//   $DSH_HOME/circle-extensions/index.json     the list (ExtensionInfo + where the files are)
//   $DSH_HOME/circle-extensions/<id>/          one package, as published (its own node_modules)
//   $DSH_HOME/circle-extensions/load-errors.json  written by the loader
//
// The profile itself is replaced on every app start (macOS runner) or image upgrade, so the
// packages live next to it, in the user's data.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export type ExtensionKind = 'plugin' | 'connector'
export type ExtensionSource = 'npm' | 'github' | 'local'

export interface ExtensionRecord {
  id: string
  kind: ExtensionKind
  source: ExtensionSource
  spec: string
  packageName: string
  version?: string
  name: string
  description?: string
  enabled: boolean
  installedAt: number
  /** The package folder, relative to the extensions root. */
  dir: string
}

export class ExtensionError extends Error {
  constructor(
    readonly kind: 'invalid' | 'not_found' | 'failed',
    message: string,
  ) {
    super(message)
  }
}

type Http = (url: string, init?: RequestInit) => Promise<Response>

export interface ExtensionsOptions {
  /** `$DSH_HOME/circle-extensions`. */
  root: string
  registry?: string
  /** GitHub's tarball host (tests point it at a fake). */
  codeload?: string
  fetch?: Http
  now?: () => number
  /** Looks for npm on PATH for packages with dependencies; tests replace it. */
  npm?: (cwd: string) => Promise<void>
  log?: (line: string) => void
}

const MAX_TARBALL_BYTES = 50 * 1024 * 1024
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** `@acme/circle-linear` -> `acme-circle-linear`. */
export function extensionId(packageName: string): string {
  return packageName
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 64)
}

/** `name`, `@scope/name`, `name@1.2.3`, `@scope/name@beta` -> name and version-or-tag. */
export function parseNpmSpec(spec: string): { name: string; wanted: string } {
  const at = spec.lastIndexOf('@')
  if (at > 0) return { name: spec.slice(0, at), wanted: spec.slice(at + 1) || 'latest' }
  return { name: spec, wanted: 'latest' }
}

/** `owner/repo`, `owner/repo#ref`, `https://github.com/owner/repo(.git)` -> parts. */
export function parseGithubSpec(spec: string): { owner: string; repo: string; ref?: string } {
  const m = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:#([\w./-]+))?$/.exec(spec.trim())
  if (!m) throw new ExtensionError('invalid', 'GitHub 仓库的格式是 owner/repo，可以加 #分支或标签')
  return { owner: m[1]!, repo: m[2]!, ...(m[3] ? { ref: m[3] } : {}) }
}

export class Extensions {
  private readonly root: string
  private readonly registry: string
  private readonly codeload: string
  private readonly http: Http
  private readonly now: () => number
  private readonly npm: (cwd: string) => Promise<void>
  private readonly log: (line: string) => void
  /** One change at a time: installs move folders and rewrite the list. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: ExtensionsOptions) {
    this.root = options.root
    this.registry = (options.registry ?? 'https://registry.npmjs.org').replace(/\/+$/, '')
    this.codeload = (options.codeload ?? 'https://codeload.github.com').replace(/\/+$/, '')
    this.http = options.fetch ?? ((url, init) => fetch(url, init))
    this.now = options.now ?? Date.now
    this.npm = options.npm ?? npmInstall
    this.log = options.log ?? (() => {})
  }

  /** The installed packages, with the loader's last error for each, without paths. */
  async list(): Promise<Array<Omit<ExtensionRecord, 'dir'> & { error?: string }>> {
    const records = await this.read()
    const errors = await readJson<Record<string, string>>(join(this.root, 'load-errors.json'), {})
    return records.map(({ dir: _dir, ...info }) => ({ ...info, ...(errors[info.id] ? { error: errors[info.id] } : {}) }))
  }

  install(params: unknown): Promise<Omit<ExtensionRecord, 'dir'>> {
    return this.serial(() => this.installNow(params))
  }

  setEnabled(params: unknown): Promise<Omit<ExtensionRecord, 'dir'>> {
    return this.serial(async () => {
      const p = (params ?? {}) as { id?: unknown; enabled?: unknown }
      if (typeof p.enabled !== 'boolean') throw new ExtensionError('invalid', 'enabled must be true or false')
      const records = await this.read()
      const record = records.find(r => r.id === p.id)
      if (!record) throw new ExtensionError('not_found', `没有装过 ${String(p.id)}`)
      record.enabled = p.enabled
      await this.write(records)
      this.log(`extension ${record.id} ${record.enabled ? 'on' : 'off'}`)
      const { dir: _dir, ...info } = record
      return info
    })
  }

  remove(params: unknown): Promise<void> {
    return this.serial(async () => {
      const id = (params as { id?: unknown } | undefined)?.id
      const records = await this.read()
      const record = records.find(r => r.id === id)
      if (!record) throw new ExtensionError('not_found', `没有装过 ${String(id)}`)
      await this.write(records.filter(r => r !== record))
      await rm(join(this.root, record.dir), { recursive: true, force: true })
      this.log(`extension ${record.id} removed`)
    })
  }

  // ------------------------------------------------------------------ install

  private async installNow(params: unknown): Promise<Omit<ExtensionRecord, 'dir'>> {
    const p = (params ?? {}) as { kind?: unknown; source?: unknown; spec?: unknown }
    if (p.kind !== 'plugin' && p.kind !== 'connector') throw new ExtensionError('invalid', 'kind must be plugin or connector')
    if (p.source !== 'npm' && p.source !== 'github' && p.source !== 'local') throw new ExtensionError('invalid', 'source must be npm, github or local')
    if (typeof p.spec !== 'string' || !p.spec.trim() || p.spec.length > 300) throw new ExtensionError('invalid', 'spec is required')
    const spec = p.spec.trim()
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const staging = await mkdtemp(join(this.root, '.staging-'))
    try {
      const unpacked = join(staging, 'package')
      await mkdir(unpacked)
      if (p.source === 'npm') await this.fromNpm(spec, unpacked, staging)
      else if (p.source === 'github') await this.fromGithub(spec, unpacked, staging)
      else await this.fromFolder(spec, unpacked)

      const pkg = await readJson<Record<string, any>>(join(unpacked, 'package.json'), undefined as never).catch(() => undefined)
      if (!pkg || typeof pkg.name !== 'string') throw new ExtensionError('invalid', '这里没有 package.json（或缺少 name），不是一个 npm 包')
      if (!(await entryOf(unpacked, pkg))) throw new ExtensionError('invalid', `${pkg.name} 找不到入口文件（package.json 的 exports / main）`)
      const deps = Object.keys(pkg.dependencies ?? {})
      if (deps.length > 0 && !(await exists(join(unpacked, 'node_modules')))) {
        try {
          await this.npm(unpacked)
        } catch (error) {
          throw new ExtensionError('failed', `${pkg.name} 依赖 ${deps.slice(0, 3).join('、')}${deps.length > 3 ? ' 等' : ''}，装依赖要用 npm：${(error as Error).message}`)
        }
      }
      const id = extensionId(pkg.name)
      if (!ID.test(id)) throw new ExtensionError('invalid', `包名 ${pkg.name} 不能用作 id`)
      const circle = (pkg.circle && typeof pkg.circle === 'object' ? pkg.circle : {}) as { name?: unknown; description?: unknown; kind?: unknown }
      const records = await this.read()
      const previous = records.find(r => r.id === id)
      const dir = id
      await rm(join(this.root, dir), { recursive: true, force: true })
      await rename(unpacked, join(this.root, dir))
      const record: ExtensionRecord = {
        id,
        kind: p.kind,
        source: p.source,
        spec,
        packageName: pkg.name,
        ...(typeof pkg.version === 'string' ? { version: pkg.version } : {}),
        name: typeof circle.name === 'string' && circle.name.trim() ? circle.name.trim().slice(0, 60) : pkg.name,
        ...(typeof circle.description === 'string' || typeof pkg.description === 'string'
          ? { description: String(typeof circle.description === 'string' ? circle.description : pkg.description).slice(0, 300) }
          : {}),
        enabled: previous?.enabled ?? true,
        installedAt: this.now(),
        dir,
      }
      await this.write([...records.filter(r => r.id !== id), record])
      // A fresh install has not failed to load yet.
      const errorsFile = join(this.root, 'load-errors.json')
      const errors = await readJson<Record<string, string>>(errorsFile, {})
      if (errors[id]) {
        delete errors[id]
        await writeAtomic(errorsFile, `${JSON.stringify(errors, null, 2)}\n`)
      }
      this.log(`extension ${id} installed from ${p.source} (${pkg.name}${pkg.version ? `@${pkg.version}` : ''})`)
      const { dir: _dir, ...info } = record
      return info
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }

  private async fromNpm(spec: string, into: string, staging: string): Promise<void> {
    const { name, wanted } = parseNpmSpec(spec)
    const res = await this.get(`${this.registry}/${name.replace('/', '%2f')}`, 'npm')
    if (res.status === 404) throw new ExtensionError('failed', `npm 上没有 ${name} 这个包`)
    if (!res.ok) throw new ExtensionError('failed', `npm 回答 HTTP ${res.status}`)
    const meta = (await res.json()) as { versions?: Record<string, { dist?: { tarball?: string; integrity?: string } }>; 'dist-tags'?: Record<string, string> }
    const version = meta['dist-tags']?.[wanted] ?? (meta.versions?.[wanted] ? wanted : undefined)
    if (!version) throw new ExtensionError('failed', `${name} 没有 ${wanted} 这个版本或标签（只支持具体版本号和 latest 这类标签）`)
    const dist = meta.versions?.[version]?.dist
    if (!dist?.tarball?.startsWith('https://')) throw new ExtensionError('failed', `${name}@${version} 没有可下载的包`)
    const bytes = await this.download(dist.tarball, 'npm')
    if (dist.integrity?.startsWith('sha512-')) {
      const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
      if (actual !== dist.integrity) throw new ExtensionError('failed', `${name}@${version} 下载的内容和 npm 记录的校验值不一致`)
    }
    await untar(bytes, into, staging)
  }

  private async fromGithub(spec: string, into: string, staging: string): Promise<void> {
    const { owner, repo, ref } = parseGithubSpec(spec)
    const bytes = await this.download(`${this.codeload}/${owner}/${repo}/tar.gz/${ref ? encodeURIComponent(ref) : 'HEAD'}`, 'GitHub', `GitHub 上找不到 ${owner}/${repo}${ref ? `#${ref}` : ''}（私有仓库不行）`)
    await untar(bytes, into, staging)
  }

  private async fromFolder(spec: string, into: string): Promise<void> {
    const path = spec.startsWith('~/') ? join(homedir(), spec.slice(2)) : spec
    if (!isAbsolute(path)) throw new ExtensionError('invalid', '本地文件夹要写绝对路径')
    const from = resolve(path)
    const info = await stat(from).catch(() => undefined)
    if (!info?.isDirectory()) throw new ExtensionError('invalid', `${from} 不是一个文件夹`)
    await cp(from, into, { recursive: true, filter: source => !/(^|\/)\.git(\/|$)/.test(source.slice(from.length)) })
  }

  private async get(url: string, what: string): Promise<Response> {
    try {
      return await this.http(url, { signal: AbortSignal.timeout(60_000), headers: { accept: 'application/json' } })
    } catch (error) {
      throw new ExtensionError('failed', `连不上 ${what}：${(error as Error).message}`)
    }
  }

  private async download(url: string, what: string, notFound?: string): Promise<Buffer> {
    let res: Response
    try {
      res = await this.http(url, { signal: AbortSignal.timeout(120_000) })
    } catch (error) {
      throw new ExtensionError('failed', `连不上 ${what}：${(error as Error).message}`)
    }
    if (res.status === 404 && notFound) throw new ExtensionError('failed', notFound)
    if (!res.ok) throw new ExtensionError('failed', `${what} 回答 HTTP ${res.status}`)
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length > MAX_TARBALL_BYTES) throw new ExtensionError('failed', '包太大了（超过 50 MB）')
    return bytes
  }

  // ------------------------------------------------------------------ the list

  private async read(): Promise<ExtensionRecord[]> {
    const data = await readJson<{ extensions?: ExtensionRecord[] }>(join(this.root, 'index.json'), {})
    return Array.isArray(data.extensions) ? data.extensions.filter(r => r && typeof r.id === 'string' && ID.test(r.id)) : []
  }

  private async write(records: ExtensionRecord[]): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    await writeAtomic(join(this.root, 'index.json'), `${JSON.stringify({ extensions: records }, null, 2)}\n`)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.catch(() => {})
    return next
  }
}

/** The package's entry file, as Node would find it for `import(pkg)`; undefined when missing. */
export async function entryOf(dir: string, pkg: Record<string, any>): Promise<string | undefined> {
  const exp = pkg.exports
  const fromExports = typeof exp === 'string' ? exp : typeof exp?.['.'] === 'string' ? exp['.'] : (exp?.['.']?.import ?? exp?.['.']?.default ?? exp?.import ?? exp?.default)
  for (const candidate of [fromExports, pkg.main, 'index.js']) {
    if (typeof candidate !== 'string') continue
    const path = resolve(dir, candidate)
    if (!path.startsWith(resolve(dir))) continue
    if (await exists(path)) return path
  }
  return undefined
}

async function untar(bytes: Buffer, into: string, staging: string): Promise<void> {
  const file = join(staging, 'package.tgz')
  await writeFile(file, bytes)
  try {
    // npm tarballs hold `package/…`, GitHub's `<repo>-<sha>/…`: either way one top folder.
    await run('tar', ['-xzf', file, '-C', into, '--strip-components=1'], { timeout: 120_000 })
  } catch (error) {
    throw new ExtensionError('failed', `解不开下载的包：${(error as Error).message.split('\n')[0]}`)
  } finally {
    await rm(file, { force: true })
  }
}

async function npmInstall(cwd: string): Promise<void> {
  try {
    await run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], { cwd, timeout: 240_000 })
  } catch (error) {
    const e = error as NodeJS.ErrnoException & { stderr?: string }
    if (e.code === 'ENOENT') throw new Error('这台电脑上没有 npm')
    throw new Error((e.stderr ?? e.message).trim().split('\n').slice(-1)[0] ?? 'npm install failed')
  }
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined)) !== undefined
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if (fallback === undefined) throw error
    return fallback
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const partial = `${path}.part`
  await writeFile(partial, text, { mode: 0o600 })
  await rename(partial, path)
}
