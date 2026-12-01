// The policy half of the workspace lock (CIRCLE_WORKSPACE_LOCK=1, native macOS): which tool calls
// need the user's card before they run. Enforcement is seatbelt.js for processes and the resolve
// hook in index.js for dsh's in-process file tools; this file only decides what to ask about, so a
// command it fails to recognise runs confined rather than free.
//
//   workspace  passes
//   protected  Circle's own state (~/.circle except the workspace): always refused
//   outside    anything else of the user's: an approval card
//   system     readable without asking (/usr, /System, /opt/homebrew, the bundled runtime)
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const FULL_ACCESS = 'danger-full-access'
const SYSTEM_ROOTS = ['/bin', '/sbin', '/usr', '/System', '/Library', '/opt', '/dev', '/Applications', '/private/etc', '/private/var/db', '/private/var/select']
/** Tools that only look at files. */
const READ_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'present', 'bash'])
const PATH_KEYS = new Set(['path', 'file_path', 'filePath', 'directory', 'dir', 'cwd', 'workdir', 'cd', 'source', 'destination', 'dest', 'file', 'files', 'paths'])

/** The real path of something that may not exist yet: its deepest existing ancestor, plus the rest. */
export function canonicalize(target) {
  const rest = []
  for (let dir = resolve(target); ; dir = dirname(dir)) {
    try {
      return join(realpathSync.native(dir), ...rest)
    } catch {
      if (dir === dirname(dir)) return resolve(target)
      rest.unshift(basename(dir))
    }
  }
}

// macOS volumes ignore case, and so must the comparison.
const under = (child, root) => {
  const c = child.toLowerCase()
  const r = root.toLowerCase()
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep)
}

export function createWorkspaceGuard(options = {}) {
  const userHome = canonicalize(options.userHome ?? homedir())
  const stateRoot = canonicalize(options.stateRoot ?? join(userHome, '.circle'))
  const workspaceRoot = canonicalize(options.workspaceRoot ?? join(stateRoot, 'workspace'))
  const runtimeRoot = options.runtimeRoot ? canonicalize(options.runtimeRoot) : undefined

  const classify = path => {
    const real = canonicalize(path)
    if (under(real, workspaceRoot)) return 'workspace'
    if (under(real, stateRoot)) return 'protected'
    if (runtimeRoot && under(real, runtimeRoot)) return 'system'
    if (under(real, userHome)) return 'outside'
    return SYSTEM_ROOTS.some(root => under(real, root)) ? 'system' : 'outside'
  }

  const locate = (raw, cwd) => {
    const path = raw.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, userHome).replace(/^file:\/\//, '')
    return resolve(cwd, path)
  }

  /** Values under path-like keys, at any depth. */
  const pathArguments = (value, found = [], key = '') => {
    if (typeof value === 'string') {
      if (PATH_KEYS.has(key) && value.trim() && !/^[a-z][a-z0-9+.-]*:\/\/(?!\/)/i.test(value)) found.push(value.trim())
    } else if (Array.isArray(value)) for (const item of value) pathArguments(item, found, key)
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) pathArguments(v, found, k)
    return found
  }

  /** The parts of a command that name a place: for asking before running it, not for enforcement. */
  const commandPaths = command => {
    const tokens = command.match(/(?<![\w:./~-])(?:(?:~|\$HOME|\$\{HOME\})(?=[/\s"';|&)]|$)|\.\.(?=[/\s"';|&)]|$)|\/)(?:\\ |[^\s"'`;|&<>()])*/g) ?? []
    return tokens.map(t => t.replaceAll('\\ ', ' ').replace(/[*?[{].*$/, '')).filter(t => t !== '' && t !== '/' && !t.startsWith('//'))
  }

  /** null: go on. Otherwise a dsh pre-execute verdict. `exec` is dsh's: `name` and `arguments`. */
  const evaluate = (exec, cwd = workspaceRoot) => {
    const name = String(exec.name)
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const places = pathArguments(args).map(p => locate(p, cwd))
    if (name === 'glob' && typeof args.pattern === 'string' && /^[/~]|(^|\/)\.\.(\/|$)/.test(args.pattern))
      places.push(locate(args.pattern.replace(/[*?[{].*$/, '') || '/', typeof args.path === 'string' ? locate(args.path, cwd) : cwd))
    if (name === 'bash' && typeof args.command === 'string') {
      const base = typeof args.workdir === 'string' ? locate(args.workdir, cwd) : cwd
      places.push(...commandPaths(args.command).map(p => locate(p, base)))
    }
    const kinds = places.map(p => [classify(p), canonicalize(p)])
    if (kinds.some(([kind]) => kind === 'protected')) return { kind: 'deny', reason: 'Circle 自己的密钥和配置（~/.circle）不能访问，批准也不行。' }
    // Where the session is: a card per call is enough, the session itself stays in the workspace.
    if (name === 'working_directory' && kinds.some(([kind]) => kind !== 'workspace'))
      return { kind: 'deny', reason: '当前目录只能在 ~/.circle/workspace 里。要在别处运行一条命令，用 bash 的 workdir。' }
    const readOnly = READ_TOOLS.has(name)
    const outside = [...new Set(kinds.filter(([kind]) => kind === 'outside' || (kind === 'system' && !readOnly)).map(([, p]) => p))]
    if (outside.length > 0) return { kind: 'ask', reason: `要访问工作区（~/.circle/workspace）以外的位置：${outside.slice(0, 3).join('、')}${outside.length > 3 ? ` 等 ${outside.length} 处` : ''}` }
    if (args.sandbox_permissions === FULL_ACCESS) {
      const why = typeof args.justification === 'string' && args.justification.trim() ? `：${args.justification.trim()}` : ''
      return { kind: 'ask', reason: `这条命令要在工作区（~/.circle/workspace）的限制之外运行${why}` }
    }
    return null
  }

  return { evaluate, classify, workspaceRoot, stateRoot, runtimeRoot, userHome }
}
