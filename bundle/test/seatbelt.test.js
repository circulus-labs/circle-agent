// Runs real processes under the real kernel sandbox.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { seatbeltProfile, wrapArgv } from '../lib/seatbelt.js'

const skip = process.platform !== 'darwin'
let root, state, workspace, outside
before(() => {
  // Under the real home: that is what the profile hides.
  root = mkdtempSync(join(homedir(), '.circle-seatbelt-test-'))
  state = join(root, '.circle')
  workspace = join(state, 'workspace')
  outside = join(root, 'Desktop')
  for (const dir of [workspace, outside, join(state, 'home')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(outside, 'notes.txt'), 'OUTSIDE')
  writeFileSync(join(state, 'home', 'identity.key'), 'IDENTITY')
})
after(() => rmSync(root, { recursive: true, force: true }))

const run = (command, granted = false) => {
  const profile = seatbeltProfile({ workspaceRoot: workspace, stateRoot: state, granted })
  const argv = wrapArgv(['/bin/bash', '-c', command], profile)
  const r = spawnSync(argv[0], argv.slice(1), { cwd: workspace, encoding: 'utf8', env: { ...process.env, TMPDIR: workspace }, timeout: 20_000 })
  return { ...r, out: `${r.stdout}${r.stderr}` }
}
const leaks = (command, granted) => /OUTSIDE|IDENTITY/.test(run(command, granted).stdout)

test('ordinary work in the workspace runs', { skip }, () => {
  const r = run('echo hi > a.txt && cat a.txt && mkdir -p d && mv a.txt d/ && rm -r d && /usr/bin/python3 -c "print(6*7)"; date > /dev/null; pwd')
  assert.match(r.stdout, /hi/)
  assert.match(r.stdout, /42/, r.out)
  assert.match(r.stdout, /workspace/)
})

test('reads outside the workspace fail however the path is spelled', { skip }, () => {
  const f = join(outside, 'notes.txt')
  for (const command of [
    `cat ${f}`,
    'cat ../../Desktop/notes.txt',
    `python3 -c "import base64;print(open(base64.b64decode('${Buffer.from(f).toString('base64')}')).read())"`,
    `ln -s ${f} link.txt; cat link.txt`,
    `ln ${f} hard.txt; cat hard.txt`,
    `cp ${f} copy.txt; cat copy.txt`,
    `cd ../..; cd Desktop && cat notes.txt`,
    `/bin/sh -c 'A=${root}; cat $A/Desk*/n*'`,
    `perl -e 'open(F,"<","${f}");print <F>'`,
  ]) assert.equal(leaks(command), false, command)
})

test('writes outside the workspace fail, including temp and shell startup files', { skip }, () => {
  for (const target of [join(outside, 'new'), join(root, '.zshrc'), '/tmp/circle-seatbelt-escape', join(state, 'home', 'new')]) {
    run(`echo x > ${target}`)
    assert.equal(existsSync(target), false, target)
  }
  run(`mv ${join(outside, 'notes.txt')} ./stolen; rm -f ${join(outside, 'notes.txt')}`)
  assert.equal(existsSync(join(outside, 'notes.txt')), true)
  run('cd .. && mv workspace elsewhere')
  assert.equal(existsSync(workspace), true)
})

test('other processes cannot be asked to do it', { skip }, () => {
  for (const command of ['osascript -e "return 1"', 'open -a Calculator', 'launchctl list', 'security list-keychains', 'crontab -l'])
    assert.notEqual(run(command).status, 0, command)
  // A copied binary does not get round the exec rule: Apple events and launchd stay closed.
  const r = run(`cp /usr/bin/osascript ./osa; ./osa -e 'tell application "Finder" to get name of home'`)
  assert.notEqual(r.status, 0, r.out)
  const docker = run('curl -s -m 3 --unix-socket ~/.docker/run/docker.sock http://x/version; curl -s -m 3 --unix-socket /var/run/docker.sock http://x/version')
  assert.doesNotMatch(docker.stdout, /ApiVersion/)
})

test('an approved call reaches the user\'s files but never Circle\'s own state', { skip }, () => {
  assert.equal(leaks(`cat ${join(outside, 'notes.txt')}`, true), true)
  assert.equal(leaks(`cat ${join(state, 'home', 'identity.key')}`, true), false)
  assert.equal(leaks(`ln ${join(state, 'home', 'identity.key')} k; cat k; cp -R ${state}/home ./h; cat h/*`, true), false)
})
