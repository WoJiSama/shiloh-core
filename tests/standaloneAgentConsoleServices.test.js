import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const [{ createStandaloneAgentConsoleServices }, { AgentConsoleError }, { agentConversationKey, agentBindingToken },
  { createTokenLedger }, { ensureSynchronousGuard }] = await Promise.all([
  load('bootstrap/standaloneAgentConsoleServices.js'), load('contracts/agentConsole.js'), load('modules/runtime/domain/agentBindings.js'),
  load('modules/models/infrastructure/tokenLedger.js'),
  load('modules/runtime/domain/synchronousGuard.js'),
])
function binding(id = '23000101') {
  return { source: 'configured', id: `binding-${id}`, revision: 'v1', agentId: 'daily', personaId: 'default', connectionId: `qq-${id}`,
    target: { account: { platform: 'qq', namespace: 'global', id }, kind: 'group', id: '310901' } }
}
function fixture(extra = {}) {
  const bindings = [binding(), binding('23000102')], decisions = new Map(), controller = new AbortController()
  let active = true
  const principal = { id: 'operator', username: 'admin', via: 'session' }
  const context = selected => {
    const captured = selected && structuredClone(selected), isCurrent = () => active && !controller.signal.aborted && (!captured || bindings.some(current => agentConversationKey(current) === agentConversationKey(captured) && agentBindingToken(current) === agentBindingToken(captured)))
    return { principal, ...(captured ? { binding: captured } : {}), signal: controller.signal, isCurrent, ensureCurrent() { if (!isCurrent()) throw new AgentConsoleError('conflict') } }
  }
  const ports = { bindings: { list: () => bindings, resolve: target => bindings.find(item => agentConversationKey(item) === agentConversationKey({ agentId: item.agentId, target })) },
    auth: { async authorize(_principal, operation, selected, guard) { guard.ensureCurrent(); return decisions.get(`${operation}:${selected?.target.account.id}`) ?? 'allowed' } }, ...extra }
  const services = createStandaloneAgentConsoleServices(ports)
  const call = async (operation, { body = {}, query = {}, params = {}, selected } = {}) => {
    const service = services.find(item => item.operation === operation)
    assert.ok(service?.handle, `${operation} installed`)
    return (await service.handle({ method: service.method, pathname: service.path, body, query, params }, context(selected))).value
  }
  return { ports, bindings, decisions, controller, context, services, call, revoke: () => { active = false } }
}

test('real standalone token ledger supplies totals, bounded series and recent rows without plugin globals or duplicate accounting', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'console-ledger-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const at = Date.now(), ledger = createTokenLedger({ dataDir: directory, now: () => at })
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
  ledger.record({ scope: 'global', stage: 'api', model: 'fixture-model', usage })
  ledger.record({ scope: agentConversationKey(binding()), stage: 'sim-turn', model: 'fixture-model', usage }); await ledger.flush()
  const file = path.join(directory, 'token_usage', new Date(at + 8 * 3600_000).toISOString().slice(0, 10) + '.ndjson'), before = await readFile(file, 'utf8')
  const f = fixture({ ledger }), summary = await f.call('tokens.summary')
  assert.equal(summary.today.tokens, 120); assert.equal(summary.today.calls, 1); assert.equal(summary.today.byScopeTop[0].scope, agentConversationKey(binding()))
  const series = await f.call('tokens.series', { query: { hours: '24' } })
  assert.equal(series.hours, 24); assert.equal(series.buckets.reduce((total, row) => total + row.tokens, 0), 120)
  assert.equal((await f.call('tokens.recent', { query: { limit: '1' } })).rows.length, 1)
  for (const limit of ['0', '501', '1.5', 'NaN']) await assert.rejects(f.call('tokens.recent', { query: { limit } }), { code: 'invalid_request' })
  await assert.rejects(f.call('tokens.series', { query: { hours: '721' } }), { code: 'invalid_request' })
  assert.equal(await readFile(file, 'utf8'), before)
})

test('forget mutations and receipt reads preserve request IDs and the exact selected binding', async () => {
  const calls = [], receipt = { version: 1, operationId: 'operation-1', phase: 'completed', usage: 'blocked', cleanup: 'completed', impacts: [] }
  const f = fixture({
    profiles: { remove: async () => { throw new Error('receipt owner must handle deletion') } },
    forgetting: Object.fromEntries(['profile', 'read'].map(method => [method, async (...args) => {
      args.at(-1).ensureCurrent(); calls.push({ method, args }); return receipt
    }]))
  })
  const selected = f.bindings[1]
  assert.deepEqual(await f.call('profiles.delete', { selected, body: { userId: 'person-1', requestId: 'request-1' } }), receipt)
  assert.deepEqual(calls.at(-1).args[0], { userId: 'person-1', requestId: 'request-1' })
  assert.deepEqual(await f.call('forgetting.read', { selected, params: { operationId: 'operation-1' } }), receipt)
  assert.equal(calls.at(-1).args[0], 'operation-1')
  for (const call of calls) assert.deepEqual(call.args.at(-1).binding, selected)
  await assert.rejects(f.call('forgetting.read', { params: { operationId: 'operation-1' } }), { code: 'conflict' })
})

test('source entry deletion passes an exact entry ID and full binding to the Core profile port', async () => {
  const calls = [], selected = binding()
  const f = fixture({ profiles: { async removeField(userId, field, value, context) {
    context.ensureCurrent(); calls.push({ userId, field, value, binding: context.binding }); return { userId, entries: [] }
  } } })
  const response = await f.call('profiles.delete-field', { selected, body: { userId: '330091', field: 'entries', value: 'source-entry-1' } })
  assert.equal(response.ok, true); assert.deepEqual(response.profile.entries, [])
  assert.deepEqual(calls, [{ userId: '330091', field: 'entries', value: 'source-entry-1', binding: selected }])
  await assert.rejects(f.call('profiles.delete-field', { selected, body: { userId: '330091', field: 'entries' } }), { code: 'invalid_request' })
  assert.equal(calls.length, 1)
})

test('persona and provider mappings pass exact CAS payloads to neutral ports without manufacturing config or secret placeholders', async () => {
  const calls = []
  const f = fixture({ persona: { read: async () => ({ personas: [{ id: 'daily', name: '真实人设' }], revision: 'persona-v1' }),
    write: async (payload, context) => { context.ensureCurrent(); calls.push(['persona', payload]); return { ok: true } }, accounts: () => [{ connectionId: 'qq-23000101', account: binding().target.account }] },
    providers: { read: () => ({ sections: {}, revisions: { model: 'provider-v1' } }), write: async (payload, context) => { context.ensureCurrent(); calls.push(['providers', payload]); return { ok: true } },
      probe: async payload => { calls.push(['probe', payload]); return { ok: true } } } })
  assert.equal((await f.call('persona.read')).personas[0].name, '真实人设')
  const payload = { revision: 'persona-v1', personas: [{ id: 'daily', name: '改名' }], bindings: [{ scopeKey: agentConversationKey(f.bindings[0]), bindingToken: agentBindingToken(f.bindings[0]) }] }
  await f.call('persona.write', { body: payload }); assert.deepEqual(calls[0], ['persona', payload])
  assert.equal((await f.call('persona-accounts.read')).accounts[0].connectionId, 'qq-23000101')
  const providerPayload = { revision: 'provider-v1', configKey: 'model', providers: [{ _consoleId: 'c-existing', apiKeyAction: 'keep' }] }
  await f.call('providers.write', { body: providerPayload }); assert.deepEqual(calls[1], ['providers', providerPayload])
  await f.call('providers.probe', { body: { configKey: 'model' } }); assert.equal(calls[2][0], 'probe')
  for (const operation of ['persona.write', 'providers.write']) await assert.rejects(f.call(operation, { body: {} }), { code: 'invalid_request' })
})
