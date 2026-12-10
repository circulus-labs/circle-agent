// The circle/settings.*, circle/credentials.* and circle/models.list family: provider keys in
// dsh's credential store (write-only, other content kept), custom provider routes in the settings
// file (applying new ones restarts the runtime), and the model catalog.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import { AgentHost } from '../dist/bridge.js'
import { AgentSettings, credentialHint } from '../dist/settings.js'

const FAKE = fileURLToPath(new URL('./fake-runtime.mjs', import.meta.url))
const TOKEN = 'test-token'
const SECRET = 'sk-test-0123456789abcdef'

function paths(dir) {
  return {
    settingsFile: join(dir, 'circle', 'settings.json'),
    credentialsFile: join(dir, 'dsh', '.credentials.yaml'),
    modelsFile: join(dir, 'models.json'),
  }
}

async function startHost(dir, env = {}) {
  const host = new AgentHost({
    command: [process.execPath, FAKE],
    cwd: dir,
    env: { ...process.env, ...env },
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    restartDelayMs: 50,
    settings: paths(dir),
  })
  const url = await host.start()
  await until(() => host.status().runtime === 'running')
  return { host, ws: url.replace('http', 'ws') + '/v1/dsh' }
}

async function until(check, timeoutMs = 5000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 10))
  }
}

function connect(url) {
  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}` } })
  const inbox = []
  ws.on('message', data => inbox.push(JSON.parse(data.toString())))
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  let nextId = 1
  const call = async (method, params) => {
    const id = nextId++
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    await until(() => inbox.some(f => f.id === id && f.method === undefined))
    return inbox.find(f => f.id === id && f.method === undefined)
  }
  return { ws, inbox, opened, call }
}

test('credentials are stored write-only, keep the rest of the store, and win over the environment', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  try {
    const p = paths(dir)
    const settings = new AgentSettings(p, { DEEPSEEK_API_KEY: 'from-env-0123456789' })
    // An existing store, as dsh writes it: a comment, another ref, and a plugin's record.
    const original = [
      'version: 1',
      '',
      'refs:',
      '  # the old key',
      '  DEEPSEEK_API_KEY: sk-stored-deepseek-key-1234',
      '',
      'records:',
      '  client-connection/browser-session:',
      '    kind: grant',
      '    payload: { token: abc }',
      '',
    ].join('\n')
    await import('node:fs/promises').then(fs => fs.mkdir(join(dir, 'dsh'), { recursive: true }))
    writeFileSync(p.credentialsFile, original, { mode: 0o600 })

    const set = await settings.setCredential('OPENAI_API_KEY', `  ${SECRET}  `)
    assert.deepEqual(set, { configured: true, source: 'store', hint: '…cdef' })
    const text = readFileSync(p.credentialsFile, 'utf8')
    assert.match(text, /OPENAI_API_KEY: sk-test-0123456789abcdef/)
    assert.match(text, /# the old key\n  DEEPSEEK_API_KEY: sk-stored-deepseek-key-1234/)
    assert.match(text, /client-connection\/browser-session:\n    kind: grant/)
    assert.equal(statSync(p.credentialsFile).mode & 0o777, 0o600)

    const status = await settings.credentialStatus(['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'bad name'])
    assert.deepEqual(status, {
      OPENAI_API_KEY: { configured: true, source: 'store', hint: '…cdef' },
      DEEPSEEK_API_KEY: { configured: true, source: 'store', hint: '…1234' },
      GEMINI_API_KEY: { configured: false },
    })

    // Removing the stored key reveals the environment's again.
    assert.deepEqual(await settings.unsetCredential('DEEPSEEK_API_KEY'), { configured: true, source: 'env', hint: '…6789' })
    assert.doesNotMatch(readFileSync(p.credentialsFile, 'utf8'), /sk-stored-deepseek/)

    await assert.rejects(settings.setCredential('openai', SECRET), /OPENAI_API_KEY/)
    await assert.rejects(settings.setCredential('OPENAI_API_KEY', '   '), /non-empty/)
    assert.equal(credentialHint('short'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent writes and very long keys leave a valid store with every key on one line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  try {
    const p = paths(dir)
    const settings = new AgentSettings(p, {})
    const long = `sk-proj-${'x'.repeat(180)}`
    await Promise.all([
      settings.setCredential('OPENAI_API_KEY', long),
      settings.setCredential('DEEPSEEK_API_KEY', SECRET),
      settings.setCredential('GEMINI_API_KEY', SECRET),
      settings.unsetCredential('XAI_API_KEY'),
    ])
    const text = readFileSync(p.credentialsFile, 'utf8')
    assert.ok(text.includes(`OPENAI_API_KEY: ${long}\n`), 'the long key is not folded')
    const { parse } = await import('yaml')
    assert.deepEqual(Object.keys(parse(text).refs).sort(), ['DEEPSEEK_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'])
    assert.deepEqual(await settings.credentialStatus(['OPENAI_API_KEY']), { OPENAI_API_KEY: { configured: true, source: 'store', hint: '…xxxx' } })

    // A store written as `refs: {}` grows in block style.
    writeFileSync(p.credentialsFile, 'version: 1\nrefs: {}\n', { mode: 0o600 })
    await settings.setCredential('OPENAI_API_KEY', SECRET)
    assert.equal(readFileSync(p.credentialsFile, 'utf8'), `version: 1\nrefs:\n  OPENAI_API_KEY: ${SECRET}\n`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a store that is not valid YAML is refused without quoting it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  try {
    const p = paths(dir)
    await import('node:fs/promises').then(fs => fs.mkdir(join(dir, 'dsh'), { recursive: true }))
    writeFileSync(p.credentialsFile, `refs:\n  OPENAI_API_KEY: [${SECRET}\n`)
    const settings = new AgentSettings(p, {})
    const error = await settings.setCredential('GEMINI_API_KEY', SECRET).catch(e => e)
    assert.match(error.message, /not valid YAML/)
    assert.doesNotMatch(error.message, /sk-test/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('over the wire: settings.status, apply restarts the runtime only on a change, credentials, models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  const p = paths(dir)
  writeFileSync(p.modelsFile, JSON.stringify({ source: 'test', providers: [{ id: 'openai', name: 'OpenAI', key: 'OPENAI_API_KEY', models: [{ id: 'gpt-6-luna' }] }] }))
  const { host, ws } = await startHost(dir)
  try {
    const gw = connect(ws)
    await gw.opened
    await until(() => gw.inbox.some(f => f.method === 'circle/agent.hello'))
    const hello = gw.inbox.find(f => f.method === 'circle/agent.hello')
    assert.equal(hello.params.protocol, 2)
    assert.deepEqual(hello.params.features, ['settings', 'credentials', 'models', 'context', 'discover'])

    assert.deepEqual((await gw.call('circle/settings.status')).result, { features: ['settings', 'credentials', 'models', 'context', 'discover'], hash: null })

    const providers = { ollama: { displayName: 'Ollama', api: 'openai-completions', baseURL: 'http://host.docker.internal:11434/v1', models: ['qwen3:8b'] } }
    const restartsBefore = host.status().restarts
    const applied = await gw.call('circle/settings.apply', { hash: 'h1', providers })
    assert.deepEqual(applied.result, { changed: true, restarting: true })
    assert.deepEqual(JSON.parse(readFileSync(p.settingsFile, 'utf8')), { hash: 'h1', providers })
    await until(() => host.status().restarts === restartsBefore + 1 && host.status().runtime === 'running')
    assert.ok(gw.inbox.some(f => f.method === 'circle/runtime.exited' && f.params.requested === true))

    // The same hash again: nothing to do.
    assert.deepEqual((await gw.call('circle/settings.apply', { hash: 'h1', providers })).result, { changed: false, restarting: false })
    assert.equal((await gw.call('circle/settings.status')).result.hash, 'h1')
    assert.equal((await gw.call('circle/settings.apply', { hash: 'h2' })).error.code, -32602)

    const stored = await gw.call('circle/credentials.set', { name: 'OPENAI_API_KEY', value: SECRET })
    assert.deepEqual(stored.result, { configured: true, source: 'store', hint: '…cdef' })
    const status = await gw.call('circle/credentials.status', { names: ['OPENAI_API_KEY', 'XAI_API_KEY'] })
    assert.deepEqual(status.result.credentials, { OPENAI_API_KEY: { configured: true, source: 'store', hint: '…cdef' }, XAI_API_KEY: { configured: false } })
    assert.equal((await gw.call('circle/credentials.set', { name: 'nope', value: SECRET })).error.code, -32602)
    assert.deepEqual((await gw.call('circle/credentials.unset', { name: 'OPENAI_API_KEY' })).result, { configured: false })

    const models = await gw.call('circle/models.list')
    assert.equal(models.result.providers[0].models[0].id, 'gpt-6-luna')

    // No answer ever carries the key back.
    assert.ok(!JSON.stringify(gw.inbox).includes(SECRET.slice(0, -4)))
    gw.ws.close()
  } finally {
    await host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings calls work while the runtime is down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  const { host, ws } = await startHost(dir)
  try {
    const gw = connect(ws)
    await gw.opened
    await gw.call('circle/runtime.restart')
    // Right after the restart request the runtime may still be coming back; the call answers either way.
    const stored = await gw.call('circle/credentials.set', { name: 'GEMINI_API_KEY', value: SECRET })
    assert.equal(stored.result.configured, true)
    gw.ws.close()
  } finally {
    await host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply stores when to compact the conversation, and refuses a bad value', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-compaction-'))
  try {
    const settings = new AgentSettings(paths(dir))
    assert.deepEqual(await settings.apply({ hash: 'c1', providers: {}, compaction: { thresholdTokens: 300000 } }), { changed: true })
    const stored = JSON.parse(readFileSync(paths(dir).settingsFile, 'utf8'))
    assert.deepEqual(stored, { hash: 'c1', providers: {}, compaction: { thresholdTokens: 300000 } })
    await settings.apply({ hash: 'c2', providers: {} })
    assert.equal(JSON.parse(readFileSync(paths(dir).settingsFile, 'utf8')).compaction, undefined)
    await assert.rejects(settings.apply({ hash: 'c3', providers: {}, compaction: { thresholdTokens: -1 } }), /compaction/)
    await assert.rejects(settings.apply({ hash: 'c3', providers: {}, compaction: { thresholdTokens: '300k' } }), /compaction/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('context: settings.apply stores the context modules; the report and USER.md go over the wire', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-settings-'))
  const p = { ...paths(dir), contextReportFile: join(dir, 'circle-context.json'), memoryFile: join(dir, 'workspace', 'USER.md') }
  const settings = new AgentSettings(p, {})
  try {
    const context = { persona: '你是小助手', toolResults: { turnBudgetTokens: 20000 } }
    await settings.apply({ hash: 'c1', providers: {}, context })
    assert.deepEqual(JSON.parse(readFileSync(p.settingsFile, 'utf8')).context, context)
    await assert.rejects(settings.apply({ hash: 'c2', providers: {}, context: 'x' }), /context must be an object/)

    assert.equal(await settings.contextReport(), null)
    writeFileSync(p.contextReportFile, JSON.stringify({ sections: [] }))
    assert.deepEqual(await settings.contextReport(), { sections: [] })

    assert.deepEqual(await settings.readMemory(), { text: '' })
    await settings.writeMemory({ text: '## 关于我\n- 学生\n' })
    assert.equal(readFileSync(p.memoryFile, 'utf8'), '## 关于我\n- 学生\n')
    assert.deepEqual(await settings.readMemory(), { text: '## 关于我\n- 学生\n' })
    await assert.rejects(settings.writeMemory({ text: 'x'.repeat(70_000) }), /64 KB/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('apply stores the overrides of catalog routes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-overrides-'))
  try {
    const settings = new AgentSettings(paths(dir))
    const overrides = { google: { baseURL: 'https://proxy.example/v1beta', retry: 'always', models: [{ id: 'gemini-2.5-flash' }] } }
    await settings.apply({ hash: 'o1', providers: {}, overrides })
    assert.deepEqual(JSON.parse(readFileSync(paths(dir).settingsFile, 'utf8')).overrides, overrides)
    await assert.rejects(settings.apply({ hash: 'o2', providers: {}, overrides: [] }), /overrides/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('models.discover reads each protocol\'s model listing with the draft or the stored key, and never echoes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-discover-'))
  const { createServer } = await import('node:http')
  const seen = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, xKey: req.headers['x-api-key'], goog: req.headers['x-goog-api-key'], version: req.headers['anthropic-version'] })
    res.setHeader('content-type', 'application/json')
    if (req.url === '/denied/models') return res.writeHead(401).end('{}')
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'gpt-x', context_length: 128000 }, { id: 'gpt-x' }, { id: 'has space' }, { id: 'gpt-y', name: 'GPT Y' }] }))
    if (req.url === '/anthropic/v1/models?limit=1000') return res.end(JSON.stringify({ data: [{ id: 'claude-z', display_name: 'Claude Z' }] }))
    if (req.url === '/v1beta/models?pageSize=1000') {
      return res.end(JSON.stringify({ models: [
        { name: 'models/gemini-q', displayName: 'Gemini Q', inputTokenLimit: 1048576, outputTokenLimit: 65536, supportedGenerationMethods: ['generateContent'] },
        { name: 'models/embedding-1', supportedGenerationMethods: ['embedContent'] },
      ] }))
    }
    if (req.url === '/gateway/models') return res.end(JSON.stringify({ models: { 'm-1': { name: 'M1' } } }))
    res.writeHead(404).end('{}')
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const settings = new AgentSettings(paths(dir), { GEMINI_API_KEY: 'env-gemini-key-0123' })
    await settings.setCredential('OPENAI_API_KEY', SECRET)

    assert.deepEqual(await settings.discoverModels({ api: 'openai-completions', baseURL: `${base}/v1/`, keyName: 'OPENAI_API_KEY' }), { models: [{ id: 'gpt-x', contextWindow: 128000 }, { id: 'gpt-y', name: 'GPT Y' }] })
    assert.equal(seen.at(-1).auth, `Bearer ${SECRET}`, 'the stored key')
    await settings.discoverModels({ api: 'openai-responses', baseURL: `${base}/v1`, key: 'sk-draft-key-999', keyName: 'OPENAI_API_KEY' })
    assert.equal(seen.at(-1).auth, 'Bearer sk-draft-key-999', 'the draft key wins')

    assert.deepEqual(await settings.discoverModels({ api: 'anthropic-messages', baseURL: `${base}/anthropic`, key: 'ak-1' }), { models: [{ id: 'claude-z', name: 'Claude Z' }] })
    assert.deepEqual([seen.at(-1).xKey, seen.at(-1).version], ['ak-1', '2023-06-01'])

    assert.deepEqual(await settings.discoverModels({ api: 'google-generative-ai', baseURL: `${base}/v1beta`, keyName: 'GEMINI_API_KEY' }), { models: [{ id: 'gemini-q', name: 'Gemini Q', contextWindow: 1048576, maxTokens: 65536 }] })
    assert.equal(seen.at(-1).goog, 'env-gemini-key-0123', 'the environment\'s key when none is stored')

    assert.deepEqual(await settings.discoverModels({ api: 'openai-completions', baseURL: `${base}/gateway` }), { models: [{ id: 'm-1', name: 'M1' }] })
    assert.equal(seen.at(-1).auth, undefined, 'no key, no header')

    await assert.rejects(settings.discoverModels({ api: 'openai-completions', baseURL: `${base}/denied`, key: SECRET }), e => /refused the key/.test(e.message) && !e.message.includes(SECRET))
    await assert.rejects(settings.discoverModels({ api: 'openai-completions', baseURL: `${base}/missing` }), /HTTP 404/)
    await assert.rejects(settings.discoverModels({ api: 'bedrock-converse-stream', baseURL: base }), /cannot be asked/)
    await assert.rejects(settings.discoverModels({ api: 'openai-completions', baseURL: 'ftp://x' }), /http/)
    await assert.rejects(settings.discoverModels({ api: 'openai-completions', baseURL: 'http://127.0.0.1:9/v1' }), /could not be reached/)

    // Over the wire, like the gateway asks.
    const { host, ws } = await startHost(dir)
    try {
      const gw = connect(ws)
      await gw.opened
      const answer = await gw.call('circle/models.discover', { api: 'openai-completions', baseURL: `${base}/v1`, keyName: 'OPENAI_API_KEY' })
      assert.equal(answer.result.models[0].id, 'gpt-x')
      assert.equal((await gw.call('circle/models.discover', { api: 'nope', baseURL: base })).error.code, -32602)
      assert.ok(!JSON.stringify(gw.inbox).includes(SECRET.slice(0, -4)))
      gw.ws.close()
    } finally {
      await host.stop()
    }
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
