// The kernel half of the workspace lock (native macOS only): the Seatbelt profile every process
// the model starts runs under. dsh's own Seatbelt profile only fences writes, and the Auto preset
// switches even that off, so Circle wraps the process itself (index.js, confineSubprocesses).
//
//   strict   (default)  reads: the system and the bundled runtime, nothing of the user's.
//                       writes: the workspace only.
//   granted  (one call the user approved on a card): everything except Circle's own state.
//
// Circle's state (identity key, credentials, paired devices, browser profile) stays closed in
// both: a card approves a command, not handing the agent its own keys.
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

const real = path => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
const quote = path => `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
const subpaths = paths => paths.map(p => `(subpath ${quote(p)})`).join(' ')

/** Every directory above `path`, so programs can resolve it (stat only, no listing). */
const ancestors = path => {
  const out = []
  for (let dir = resolve(path, '..'); dir !== '/'; dir = resolve(dir, '..')) out.push(dir)
  return out
}

// Ways out of the sandbox that are not file operations: asking another process (Finder, launchd,
// a Docker daemon, the keychain) to do the reading or writing.
const ESCAPE_HATCHES = [
  '(deny appleevent-send)',
  '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc")' +
    ' (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.open")' +
    ' (global-name "com.apple.lsd.openurl") (global-name "com.apple.pasteboard.1")' +
    ' (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.tccd"))',
  '(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/bin/launchctl")' +
    ' (literal "/usr/bin/security") (literal "/usr/bin/at") (literal "/usr/bin/crontab"))',
  '(deny job-creation)',
  // Unix sockets belong to other programs (docker, ssh-agent, browserd); DNS is the exception.
  '(deny network-outbound (remote unix-socket))',
  '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
]

export function seatbeltProfile({ workspaceRoot, stateRoot, runtimeRoot, granted = false, userHome = homedir() }) {
  const workspace = real(workspaceRoot)
  const state = real(stateRoot)
  const home = real(userHome)
  const runtime = runtimeRoot ? real(runtimeRoot) : undefined
  const browserState = [state]

  if (granted) {
    return [
      '(version 1)',
      '(allow default)',
      `(deny file-read* file-write* (subpath ${quote(state)}))`,
      `(deny network-outbound (subpath ${quote(join(state, 'run'))}))`,
      `(allow file-read* file-write* (subpath ${quote(workspace)}))`,
    ].join('\n')
  }
  const hidden = ['/Users', '/Volumes', '/Network', '/private/tmp', '/private/var/folders', home, ...browserState]
  return [
    '(version 1)',
    '(allow default)',
    ...ESCAPE_HATCHES,
    '(deny file-write*)',
    `(deny file-read* ${subpaths([...new Set(hidden)])})`,
    `(allow file-read-metadata ${[...new Set([...ancestors(workspace), ...(runtime ? ancestors(runtime) : [])])]
      .map(p => `(literal ${quote(p)})`)
      .join(' ')})`,
    ...(runtime ? [`(allow file-read* (subpath ${quote(runtime)}))`] : []),
    // The state directory again, in case the runtime is somewhere above it.
    `(deny file-read* file-write* (subpath ${quote(state)}))`,
    `(allow file-read-metadata (literal ${quote(state)}))`,
    `(allow file-read* file-write* (subpath ${quote(workspace)}))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))',
  ].join('\n')
}

export const wrapArgv = (argv, profile) => [SANDBOX_EXEC, '-p', profile, '--', ...argv]
