import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { createModelPool, weightedStreamingProvider, routeModelCalls } = await load('bootstrap/standaloneModelPool.js')
const { createStandaloneAgentCandidateValidator } = await load('bootstrap/standaloneAgentConfig.js')
const { updateStandaloneModelProviders } = await load('bootstrap/standaloneAgentConsolePersistence.js')
const { readStandaloneConfigDocument, stringifyStandaloneConfigDocument } = await load('bootstrap/standaloneAgentConfigDocument.js')
const { openModelKey } = await load('bootstrap/standaloneModelCredentials.js')
const { createOpenAiStreamingProvider } = await load('modules/kernel/infrastructure/openaiStreamingProvider.js')

const main = { baseUrl: 'https://example.test/v1', name: 'old-model', apiKeyEnv: 'MODEL_KEY' }
const direct = { baseUrl: 'https://second.test', name: 'new-model', apiKey: 'fixture-direct-key-123456', weight: 3 }
const env = { MODEL_KEY: 'fixture-environment-key-234567' }
for (const format of [undefined, 'json']) test('direct and weighted models round-trip through ' + (format || 'yaml') + ' and the startup validator', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'agent-key-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, format ? 'agent-config.sqlite' : 'host.yaml')
  const validate = createStandaloneAgentCandidateValidator(file, env)
  const sources = { format, host: JSON.stringify({ version: 1, instance: 'unit', model: { ...main, reasoningEffort: 'low' },
    connections: [{ id: 'main', url: 'ws://127.0.0.1:3001' }] }),
    bindings: JSON.stringify({ version: 1, agents: [{ id: 'daily', personaId: 'default' }],
      connections: [{ id: 'main', platform: 'qq', namespace: 'global', accountId: '19000931' }],
      bindings: [{ connectionId: 'main', kind: 'group', conversationId: '310931', agentId: 'daily' }] }) }
  function update(rows, changed = true) {
    const doc = readStandaloneConfigDocument(sources.host, format)
    const before = validate(sources).models.model
    assert.equal(updateStandaloneModelProviders(doc, file, 'model', rows, before), changed)
    if (changed) sources.host = stringifyStandaloneConfigDocument(doc, format)
    const view = validate(sources)
    assert.ok(!sources.host.includes(direct.apiKey) && !sources.host.includes(env.MODEL_KEY))
    assert.doesNotMatch(JSON.stringify(view), /fixture-direct|fixture-environment|apiKeySealed/u)
    assert.equal(readStandaloneConfigDocument(sources.host, format).getIn(['model', 'reasoningEffort']), 'low')
    return view.models.model
  }
  for (const value of [0, -1, 1.2, '1', 101, null]) assert.throws(() => update([{ ...main, weight: value }]), { code: 'invalid_request' })
  for (const rows of [[], [main, main], [{ ...direct, apiKeyEnv: 'MODEL_KEY' }], [{ ...direct, apiKey: ' ' }],
    [{ ...direct, baseUrl: 'https://second.test?param=1' }], [{ ...main, apiKeyEnv: 'invalid-name' }]])
    assert.throws(() => update(rows), { code: 'invalid_request' })
  const mixed = update([main, direct])
  assert.equal(mixed.alternates[0].keyStored, true)
  assert.equal(mixed.alternates[0].apiKeyConfigured, true)
  assert.equal(mixed.alternates[0].weight, 3)
  const extra = { ...main, name: 'configured-alternate' }
  const withOverride = readStandaloneConfigDocument(sources.host, format)
  withOverride.setIn(['model', 'alternates', 0, 'reasoningEffort'], 'none')
  withOverride.setIn(['model', 'alternates', 0, 'extension'], { fixture: 'retained' })
  withOverride.setIn(['model', 'alternates', 1], { ...extra, reasoningEffort: 'high' })
  sources.host = stringifyStandaloneConfigDocument(withOverride, format)
  update([main, { baseUrl: direct.baseUrl, name: direct.name, keepKey: 1, weight: 4 }, { ...extra, weight: 2 }])
  const reweighted = readStandaloneConfigDocument(sources.host, format)
  assert.equal(reweighted.getIn(['model', 'alternates', 0, 'reasoningEffort']), 'none')
  assert.equal(reweighted.getIn(['model', 'alternates', 0, 'extension', 'fixture']), 'retained')
  assert.equal(reweighted.getIn(['model', 'alternates', 1, 'reasoningEffort']), 'high')
  const rotated = { ...direct, apiKey: 'fixture-key-rotation-987654' }
  update([main, extra, rotated])
  const reordered = readStandaloneConfigDocument(sources.host, format)
  assert.equal(reordered.getIn(['model', 'alternates', 0, 'reasoningEffort']), 'high')
  assert.equal(reordered.getIn(['model', 'alternates', 1, 'extension', 'fixture']), 'retained')
  assert.equal(reordered.getIn(['model', 'alternates', 1, 'reasoningEffort']), 'none')
  assert.ok(!sources.host.includes(rotated.apiKey))
  update([main, direct, { ...direct, baseUrl: 'https://different.test' }])
  const replaced = readStandaloneConfigDocument(sources.host, format)
  assert.equal(replaced.getIn(['model', 'alternates', 0, 'extension', 'fixture']), 'retained')
  assert.equal(replaced.getIn(['model', 'alternates', 1, 'extension']), undefined)
  assert.equal(replaced.getIn(['model', 'alternates', 1, 'reasoningEffort']), undefined)
  const retained = { baseUrl: direct.baseUrl, name: 'renamed-model', keepKey: 1 }
  assert.throws(() => update([{ ...retained, baseUrl: 'https://different.test' }]), { code: 'invalid_request' })
  const promoted = update([retained])
  assert.equal(promoted.name, retained.name)
  assert.equal(promoted.apiKeyConfigured, true)
  assert.equal(promoted.alternates, undefined)
  update([{ ...retained, keepKey: 0 }], false)
  const encrypted = readStandaloneConfigDocument(sources.host, format).getIn(['model', 'apiKeySealed'])
  const binding = { directory: path.join(root, 'data/unit'), instance: 'unit', slot: 'model', baseUrl: promoted.baseUrl }
  assert.equal(openModelKey(binding, encrypted, true), direct.apiKey)
  if (process.platform !== 'win32') assert.equal(statSync(path.join(binding.directory, '.shiloh-model-key')).mode & 0o777, 0o600)
  assert.throws(() => openModelKey({ ...binding, slot: 'vision' }, encrypted, true))
  assert.throws(() => openModelKey({ ...binding, instance: 'other' }, encrypted, true))
  assert.throws(() => openModelKey({ ...binding, baseUrl: main.baseUrl }, encrypted, true))
  const original = update([main])
  assert.equal(original.apiKeyEnv, main.apiKeyEnv)
  assert.ok(!sources.host.includes('apiKeySealed'))
})

test('3:1 weighted calls use the whole selected channel and keep tool rounds together', async () => {
  const routes = [{ weight: 3, backend: 'A' }, { weight: 1, backend: 'B' }]
  const calls = routeModelCalls(createModelPool(routes), selected => () => selected)
  assert.equal(Array.from({ length: 100 }, calls).filter(value => value === 'A').length, 75)
  const provider = weightedStreamingProvider(createModelPool(routes), backend => ({
    async *streamCompletion() { yield { type: 'text_delta', delta: backend } },
  }))
  const result = []
  for (let i = 0; i < 8; i++) {
    const turn = provider.forTurn()
    const round = async () => (await Array.fromAsync(turn.streamCompletion({})))[0].delta
    const first = await round()
    assert.equal(await round(), first)
    result.push(first)
  }
  assert.equal(result.filter(row => row === 'A').length, 6)
})

test('standalone Web turns route the live provider and run a tool round without rotating its model', async t => {
  const { createStandaloneJarvisRuntime } = await load('bootstrap/standaloneJarvisRuntime.js')
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-pool-test-'))
  const first = { apiUrl: main.baseUrl, apiKey: env.MODEL_KEY, model: main.name }
  const second = { apiUrl: direct.baseUrl, apiKey: direct.apiKey, model: direct.name }
  const calls = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId: 'daily', ownerUserId: 'owner',
    resolveChatBackend: () => first, chatPool: createModelPool([{ backend: first, weight: 1 }, { backend: second, weight: 1 }]),
    async fetch(url, init) {
      const body = JSON.parse(init.body)
      calls.push([url, body.model, init.headers.get('authorization')])
      const message = calls.length === 1
        ? { tool_calls: [{ id: 'time', function: { name: 'jarvis_current_time', arguments: '{}' } }] }
        : { content: 'complete' }
      return Response.json({ choices: [{ message, finish_reason: message.content ? 'stop' : 'tool_calls' }] })
    },
  })
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }) })
  for (let index = 0; index < 2; index++) {
    const result = await runtime.kernel.runTurn({
      turnId: 'fixture-' + index, platform: 'web', senderId: 'owner', senderName: 'Owner', occurredAt: Date.now(),
      scope: { agentId: 'daily', trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:test' },
      text: 'What time is it?', directlyAddressed: true,
    })
    assert.equal(result.status, 'completed')
    assert.equal(result.toolCallsExecuted, index === 0 ? 1 : 0)
  }
  const primaryCall = [first.apiUrl + '/chat/completions', first.model, 'Bearer ' + first.apiKey]
  assert.deepEqual(calls, [primaryCall, primaryCall, [second.apiUrl + '/v1/chat/completions', second.model, 'Bearer ' + second.apiKey]])
})

test('first HTTP 429 can fail over once with the correct URL, model and credential', async () => {
  const calls = []
  const pool = createModelPool([main, direct].map(backend => ({ weight: 1, backend })))
  const provider = weightedStreamingProvider(pool, row => {
    const client = createOpenAiStreamingProvider({ endpointUrl: row.baseUrl, apiKey: row.apiKey ?? env.MODEL_KEY,
      async fetch(url, init) {
        const model = JSON.parse(init.body).model
        calls.push([url, model, init.headers.get('authorization')])
        if (url === main.baseUrl) return new Response('', { status: 429 })
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
      } })
    return { streamCompletion: request => client.streamCompletion({ ...request, model: row.name }) }
  }).forTurn()
  for (let i = 0; i < 2; i++) {
    const result = await Array.fromAsync(provider.streamCompletion({ messages: [], stream: false }))
    assert.equal(result.find(chunk => chunk.type === 'text_delta').delta, 'ok')
  }
  assert.deepEqual(calls, [[main.baseUrl, main.name, 'Bearer ' + env.MODEL_KEY],
    [direct.baseUrl, direct.name, 'Bearer ' + direct.apiKey], [direct.baseUrl, direct.name, 'Bearer ' + direct.apiKey]])
})

test('no replays on partial output, permission loss, cancellation, a non-rate-limit error or repeated 429', async () => {
  for (const scenario of ['partial', 'stale', 'cancelled', 'invalid', 'twice']) {
    const pool = createModelPool(['A', 'B', 'C'].map(backend => ({ backend, weight: 1 })))
    const calls = []
    const provider = weightedStreamingProvider(pool, selected => ({
      async *streamCompletion() {
        calls.push(selected)
        if (scenario === 'partial') yield { type: 'tool_call_delta', index: 0 }
        throw Object.assign(new Error('fixture'), { httpStatus: scenario === 'invalid' ? 401 : 429 })
      },
    }))
    await assert.rejects(Array.fromAsync(provider.streamCompletion({}, {
      isCurrent: () => scenario !== 'stale', signal: scenario === 'cancelled' ? AbortSignal.abort() : undefined,
    })), /fixture/u)
    assert.deepEqual(calls, scenario === 'twice' ? ['A', 'B'] : ['A'])
  }
})

test('retry-after, exponential cooldown, concurrent success and automatic re-entry use the same channel clock', () => {
  let at = Date.parse('2026-12-01T00:00:00Z')
  const pool = createModelPool([{ backend: 'A', weight: 3 }, { backend: 'B', weight: 1 }], () => at)
  pool.limited('A', '7')
  pool.succeeded('A')
  at += 6999
  assert.equal(pool.pick(), 'B')
  at++
  assert.equal(pool.pick(), 'A')
  pool.limited('A')
  at += 59999
  assert.equal(pool.pick(), 'B')
  at++
  pool.succeeded('A')
  pool.limited('A', 'invalid')
  pool.limited('B', new Date(at + 40000).toUTCString())
  assert.throws(() => pool.pick(), { httpStatus: 429 })
  at += 30000
  assert.equal(pool.pick(), 'A')
  pool.limited('A', '99999999')
  at += 10000
  assert.equal(pool.pick(), 'B')
  at += 890000
  assert.equal(pool.available('B'), true)
  assert.equal(Array.from({ length: 100 }, () => pool.pick()).filter(value => value === 'A').length, 75)
})

test('compatibility calls record HTTP cooldown before the client consumes the error', async () => {
  let at = 0
  const pool = createModelPool([{ backend: 'A', weight: 1 }, { backend: 'B', weight: 1 }], () => at)
  const calls = []
  const call = routeModelCalls(pool, backend => {
    const post = pool.fetchFor(backend, async () => {
      calls.push(backend)
      return new Response('', { status: 429, headers: { 'Retry-After': '3' } })
    })
    return () => post('https://fixture.test')
  })
  await call()
  await call()
  await assert.rejects(call(), { httpStatus: 429, cooling: true })
  assert.deepEqual(calls, ['A', 'B'])
  at = 3000
  await call()
  assert.equal(calls.length, 3)
})

test('live pool replacement pins in-flight turns and rebuilds compatibility clients with the matching transport', async () => {
  const make = backend => createModelPool([{ backend, weight: 1 }])
  let current = make('old')
  const provider = weightedStreamingProvider(() => current, selected => ({
    async *streamCompletion() { yield selected },
  }))
  const side = routeModelCalls(() => current, (backend, pool) => {
    const transport = pool.fetchFor(backend, async () => new Response(backend))
    return async () => (await transport('https://fixture.test')).text()
  })
  const turn = provider.forTurn()
  const previous = side()
  current = make('new')
  assert.equal(await previous, 'old')
  assert.equal(await side(), 'new')
  assert.deepEqual(await Array.fromAsync(turn.streamCompletion({})), ['old'])
  assert.deepEqual(await Array.fromAsync(provider.streamCompletion({})), ['new'])
  assert.deepEqual(await Array.fromAsync(turn.streamCompletion({})), ['old'])
})

test('v2 chat dispatches the next turn to the live model, URL and credential together', async t => {
  const { createStandaloneJarvisRuntime } = await load('bootstrap/standaloneJarvisRuntime.js')
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-live-test-')), calls = []
  const pool = (row, apiKey) => createModelPool([{ backend: { apiUrl: row.baseUrl, model: row.name, apiKey }, weight: 1 }])
  let current = pool(main, env.MODEL_KEY)
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId: 'daily', ownerUserId: 'owner',
    resolveChatBackend: () => current.entries[0].backend, get chatPool() { return current },
    async fetch(url, init) {
      calls.push([String(url), JSON.parse(init.body).model, new Headers(init.headers).get('authorization')])
      return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    },
  })
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const run = turnId => runtime.kernel.runTurn({ turnId, platform: 'web', senderId: 'owner', senderName: 'Owner', occurredAt: Date.now(),
    scope: { agentId: 'daily', trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:test' },
    text: 'hello', directlyAddressed: true })
  assert.equal((await run('before')).status, 'completed')
  current = pool(direct, direct.apiKey)
  assert.equal((await run('after')).status, 'completed')
  assert.deepEqual(calls, [[main.baseUrl + '/chat/completions', main.name, 'Bearer ' + env.MODEL_KEY],
    [direct.baseUrl + '/v1/chat/completions', direct.name, 'Bearer ' + direct.apiKey]])
})

test('v2 rate limits skip cooling channels, report only terminal failures and resume automatically', async t => {
  const { createStandaloneJarvisRuntime } = await load('bootstrap/standaloneJarvisRuntime.js')
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agent-rate-test-'))
  const entries = [main, direct].map(({ baseUrl, name }) => ({ backend: { apiUrl: baseUrl, model: name }, weight: 1 }))
  let at = Date.now()
  const events = [], calls = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId: 'daily', ownerUserId: 'owner', now: () => at,
    resolveChatBackend: () => entries[0].backend, chatPool: createModelPool(entries, () => at),
    diagnostics: { withScope: (_scope, _operation, run) => run(), emit: e => events.push(e), emitFailure: e => events.push(e) },
    async fetch(_url, init) {
      calls.push(JSON.parse(init.body).model)
      if (calls.length === 1 || calls.length === 3) return new Response('', { status: 429, headers: { 'Retry-After': '10' } })
      return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    },
  })
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const run = async turnId => (await runtime.kernel.runTurn({
    turnId, platform: 'web', senderId: 'owner', senderName: 'Owner', occurredAt: at,
    scope: { agentId: 'daily', trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:test' },
    text: 'hello', directlyAddressed: true,
  })).status
  assert.equal(await run('failover'), 'completed')
  assert.equal(events.filter(row => row.code === 'rate_limit_retry').length, 1)
  assert.equal(events.filter(row => row.outcome === 'failed').length, 0)
  at += 2000
  assert.equal(await run('limited'), 'failed')
  assert.equal(events.filter(row => row.outcome === 'failed').length, 1)
  at += 7999
  assert.equal(await run('cooling'), 'failed')
  assert.deepEqual(calls, [main.name, direct.name, direct.name])
  at++
  assert.equal(await run('resumed'), 'completed')
  assert.equal(calls.at(-1), main.name)
})
