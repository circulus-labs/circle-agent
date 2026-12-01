// Workspace boundary guard for native desktop deployments (CIRCLE_WORKSPACE_LOCK=1).
//
// Keeps the agent confined to `~/.circle/workspace`:
//   1. Circle's own state folders (`~/.circle/home`, `~/.circle/browser`, `~/.circle/dsh`, etc.)
//      are unconditionally denied so the model's tools can never read identity keys or tokens.
//   2. Operations strictly inside `~/.circle/workspace` (or system temp dirs) pass through.
//   3. Any file tool or shell command referencing paths outside `~/.circle/workspace` returns
//      `{ kind: 'ask', reason }`, surfacing an approval card in the Circle client before running.
import { existsSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

const SAFE_BIN_PREFIXES = [
  '/bin/',
  '/sbin/',
  '/usr/bin/',
  '/usr/sbin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/System/Library/',
  '/Library/Developer/',
  '/dev/',
]

const PATH_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetPath',
  'directory',
  'dir',
  'cwd',
  'workdir',
  'working_directory',
  'source',
  'destination',
  'dest',
  'from',
  'to',
]

const SHELL_TOOLS = new Set(['bash', 'sh', 'zsh', 'shell', 'run_command', 'exec_command'])

function canonicalize(target) {
  const abs = resolve(target)
  try {
    if (existsSync(abs)) return realpathSync(abs)
    const parent = dirname(abs)
    if (existsSync(parent)) {
      const realParent = realpathSync(parent)
      return resolve(realParent, abs.slice(parent.length).replace(/^[/\\]+/, ''))
    }
  } catch {
    // keep resolved lexical path
  }
  return abs
}

function isUnder(child, root) {
  if (child === root) return true
  const prefix = root.endsWith(sep) ? root : root + sep
  return child.startsWith(prefix)
}

function expandHome(raw, userHome) {
  if (raw === '~') return userHome
  if (raw.startsWith('~/')) return resolve(userHome, raw.slice(2))
  if (raw.startsWith('$HOME/')) return resolve(userHome, raw.slice(6))
  if (raw.startsWith('${HOME}/')) return resolve(userHome, raw.slice(8))
  if (raw === '$HOME' || raw === '${HOME}') return userHome
  return raw
}

export function createWorkspaceGuard(options = {}) {
  const userHome = canonicalize(options.userHome ?? homedir())
  const stateRoot = canonicalize(options.stateRoot ?? resolve(userHome, '.circle'))
  const workspaceRoot = canonicalize(options.workspaceRoot ?? resolve(stateRoot, 'workspace'))
  const tempRoots = [canonicalize(tmpdir()), '/tmp', '/private/tmp']

  const classifyResolved = resolved => {
    if (isUnder(resolved, workspaceRoot)) return 'workspace'
    if (isUnder(resolved, stateRoot)) return 'protected'
    if (!isUnder(resolved, userHome) && tempRoots.some(t => isUnder(resolved, t))) return 'temp'
    return 'outside'
  }

  const resolveCandidate = (raw, baseDir = workspaceRoot) => {
    const expanded = expandHome(raw.trim(), userHome)
    const abs = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded)
    return canonicalize(abs)
  }

  const extractArgPaths = args => {
    if (!args || typeof args !== 'object') return []
    const found = []
    for (const key of PATH_ARG_KEYS) {
      const val = args[key]
      if (typeof val === 'string' && val.trim()) found.push(val.trim())
      else if (Array.isArray(val)) {
        for (const item of val) if (typeof item === 'string' && item.trim()) found.push(item.trim())
      }
    }
    if (Array.isArray(args.paths)) {
      for (const item of args.paths) if (typeof item === 'string' && item.trim()) found.push(item.trim())
    }
    if (Array.isArray(args.files)) {
      for (const item of args.files) {
        if (typeof item === 'string' && item.trim()) found.push(item.trim())
        else if (item && typeof item.path === 'string' && item.path.trim()) found.push(item.path.trim())
      }
    }
    return found
  }

  const extractShellCandidates = (command, cwd) => {
    const candidates = []
    if (typeof cwd === 'string' && cwd.trim()) candidates.push({ raw: cwd.trim(), base: workspaceRoot })
    if (typeof command !== 'string' || !command.trim()) return candidates

    // Match ~, $HOME, absolute paths, and parent-traversal tokens in shell commands.
    const tokenRegex = /(?:^|[\s"'`=:(])((?:~|\$HOME|\$\{HOME\})(?:\/[^\s"'`;|&<>()]*)?|\/[^\s"'`;|&<>()]+|\.\.(?:\/[^\s"'`;|&<>()]*)?)/g
    let match
    while ((match = tokenRegex.exec(command)) !== null) {
      const token = match[1]
      if (!token) continue
      if (token.startsWith('/') && SAFE_BIN_PREFIXES.some(prefix => token === prefix.slice(0, -1) || token.startsWith(prefix))) {
        continue
      }
      // Ignore URL protocol slashes like https://
      const idx = match.index
      if (idx > 0 && command[idx - 1] === ':') continue
      candidates.push({ raw: token, base: cwd ? resolveCandidate(cwd) : workspaceRoot })
    }
    return candidates
  }

  return function evaluateToolCall(exec) {
    const name = String(exec?.name ?? '')
    const args = exec?.args ?? exec?.input ?? {}

    if (SHELL_TOOLS.has(name) || typeof args.command === 'string') {
      const cmd = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : ''
      if (/\.(?:credentials\.yaml|circle\/(?:home|browser|secrets|dsh|agent-enrollment))/.test(cmd)) {
        return { kind: 'deny', reason: 'Circle 内部密钥与配置目录禁止访问。' }
      }
      const candidates = extractShellCandidates(cmd, args.cwd ?? args.workdir)
      const outside = []
      for (const item of candidates) {
        const resolved = resolveCandidate(item.raw, item.base)
        const kind = classifyResolved(resolved)
        if (kind === 'protected') {
          return { kind: 'deny', reason: 'Circle 内部密钥与配置目录禁止访问。' }
        }
        if (kind === 'outside') outside.push(resolved)
      }
      if (outside.length > 0) {
        const unique = [...new Set(outside)].slice(0, 3).join('、')
        return { kind: 'ask', reason: `命令需要访问工作区（~/.circle/workspace）以外的路径：${unique}` }
      }
      return null
    }

    const rawPaths = extractArgPaths(args)
    if (rawPaths.length === 0) return null

    const outside = []
    for (const raw of rawPaths) {
      const resolved = resolveCandidate(raw)
      const kind = classifyResolved(resolved)
      if (kind === 'protected') {
        return { kind: 'deny', reason: 'Circle 内部密钥与配置目录禁止访问。' }
      }
      if (kind === 'outside') outside.push(resolved)
    }
    if (outside.length > 0) {
      const unique = [...new Set(outside)].slice(0, 3).join('、')
      return { kind: 'ask', reason: `访问工作区（~/.circle/workspace）以外的文件：${unique}` }
    }
    return null
  }
}
