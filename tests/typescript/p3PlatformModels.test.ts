import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { modelBudgetWindow, openPlatformModels, ownerChatAlias } from '../../apps/server/bootstrap/platformModels.js'
import { sealModelKey } from '../../apps/server/bootstrap/standaloneModelCredentials.js'
import { AccountRepository, accountTables } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { AccountPoolRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const baseUrl = 'https://example.invalid/v1/'
const primarySecret = 'synthetic-primary-fixture'
const secondSecret = 'synthetic-alternate-fixture'
const id = (slot: string, index: number) => 'v8-' + createHash('sha256').update(JSON.stringify([slot, index])).digest('hex').slice(0, 32)
const { publicId: publicBudget } = modelBudgetWindow(Date.now())

async function fixture(fetch: typeof globalThis.fetch) {
  const folder = mkdtempSync(path.join(process.cwd(), '.platform-model-fixture-'))
  const db = await openDatabase(':memory:')
  await migrate(db, 'apply', [{ version: 27, tables: accountTables }])
  const repo = new AccountPoolRepository(db)
  const budgets = new AccountRepository(db)
  const accounts = new AsyncAccountControlPlane(repo, budgets, { random: () => 0 })
  const instance = 'fixture'
  const host = {
    model: { name: 'legacy-chat', baseUrl, apiKeySealed: sealModelKey({ directory: folder, instance, slot: 'model', baseUrl }, primarySecret),
      alternates: [{ name: 'fallback', baseUrl: 'https://alternate.invalid/v1', apiKeyEnv: 'SHILOH_MODEL_V8_MODEL_1' }] },
    tools: { search: { name: 'legacy-search', baseUrl: 'https://search.invalid/v1', apiKeyEnv: 'SHILOH_MODEL_FIXTURE_SEARCH' } },
  }
  const env = { SHILOH_MODEL_V8_MODEL_1: secondSecret, SHILOH_MODEL_FIXTURE_SEARCH: 'synthetic-search-fixture', SHILOH_MODEL_CALL_BUDGET: '4' }
  const options = { db, scope, accounts, env, host, instance, dataDir: folder, signal: new AbortController().signal, fetch }
  return { db, repo, budgets, options, close: async () => { await db.close(); rmSync(folder, { recursive: true, force: true }) } }
}

test('model sync preserves migrated routing and spends one call unit without exposing credentials', async () => {
  const calls: string[] = []
  const f = await fixture(async (input, init) => {
    const url = new URL(String(input))
    calls.push(url.hostname + url.pathname)
    const headers = new Headers(init?.headers)
    if (url.hostname === 'example.invalid') {
      assert.equal(headers.get('authorization'), 'Bearer ' + primarySecret)
      const payload = JSON.parse(String(init?.body))
      assert.equal(payload.model, 'operator-edited')
      return Response.json({ error: 'no credentials' }, { status: 401 })
    }
    assert.equal(url.hostname, 'alternate.invalid')
    assert.equal(headers.get('authorization'), 'Bearer ' + secondSecret)
    if (init?.method === 'GET') return Response.json({ data: [] })
    return Response.json({ choices: [{ message: { content: 'ready' } }] })
  })
  try {
    await f.repo.saveChannel(scope, { channelId: id('model', 0), provider: 'openai', track: 'api',
      endpointRef: 'config:model:0', aliases: { model: 'operator-edited' }, priority: 0, weight: 2, enabled: true })
    await f.repo.saveKey(scope, id('model', 0), 'legacy-v8', 'config:model:0', 10)
    const models = await openPlatformModels(f.options)
    const initial = await f.repo.snapshot(scope)
    const migrated = initial.channels.find(channel => channel.channelId === id('model', 0))
    assert.ok(migrated?.track === 'api')
    assert.equal(migrated.aliases[ownerChatAlias], 'operator-edited')
    assert.equal(migrated.weight, 2)
    assert.equal(initial.channels.filter(channel => channel.track === 'api' && Object.hasOwn(channel.aliases, ownerChatAlias)).length, 2)
    assert.ok(!JSON.stringify(initial).includes(primarySecret))
    assert.equal(models.allowsText('token ' + primarySecret), false)
    assert.equal(await models.chat('hello', f.options.signal), 'ready')
    assert.equal((await f.budgets.budget(scope, publicBudget))?.used, 1)
    assert.equal((await f.repo.snapshot(scope)).keys.find(key => key.channelId === id('model', 0))?.state, 'disabled')
    const alternate = initial.channels.find(channel => channel.channelId === id('model', 1))
    const alternateKey = initial.keys.find(key => key.channelId === id('model', 1))
    assert.ok(alternate?.track === 'api' && alternateKey)
    assert.equal(await models.probe({ channel: alternate, key: alternateKey, model: 'fallback' }, f.options.signal), undefined)
    assert.deepEqual(calls, ['example.invalid/v1/chat/completions', 'alternate.invalid/v1/chat/completions', 'alternate.invalid/v1/models'])
  } finally { await f.close() }
})

test('ambiguous upstream failure never retries or refunds its reservation', async () => {
  let dispatched = 0
  const f = await fixture(async () => { dispatched++; return Response.json({ error: 'ambiguous' }, { status: 503 }) })
  try {
    const models = await openPlatformModels(f.options)
    await assert.rejects(models.chat('hello', f.options.signal), /provider_usage_unknown/u)
    assert.equal(dispatched, 1)
    assert.deepEqual(await f.budgets.budget(scope, publicBudget), { limit: 4, held: 1, used: 0 })
  } finally { await f.close() }
})

test('owner vectors require explicit private scope, a bound key and one dedicated embedding route', async t => {
  const observed: string[] = []
  const f = await fixture(async (url, init) => {
    observed.push(String(url))
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer synthetic-vector-fixture')
    assert.deepEqual(JSON.parse(String(init?.body)), { model: 'fixture-vector', input: 'query', encoding_format: 'float' })
    return Response.json({ data: [{ embedding: [0.5, -1] }], model: 'fixture-vector' })
  })
  t.after(() => f.close())
  const configure = (groupOnly?: boolean) => openPlatformModels({ ...f.options,
    env: { ...f.options.env, SHILOH_MODEL_VECTOR: 'synthetic-vector-fixture' },
    host: { ...f.options.host, semanticMemory: { enabled: true, groupOnly, embedding: {
      baseUrl: 'https://vector.invalid/v1/embeddings', apiKeyEnv: 'SHILOH_MODEL_VECTOR', name: 'fixture-vector',
    } } },
  })
  for (const setting of [true, undefined]) {
    assert.equal(await (await configure(setting)).ownerQueryEmbedding('query', f.options.signal), undefined)
  }
  assert.deepEqual(observed, [])
  const models = await configure(false)
  assert.equal(await models.ownerQueryEmbedding(primarySecret, f.options.signal), undefined)
  assert.deepEqual(await models.ownerQueryEmbedding('query', f.options.signal), { queryEmbedding: [0.5, -1], embeddingModel: 'fixture-vector' })
  assert.deepEqual(observed, ['https://vector.invalid/v1/embeddings'])
  assert.deepEqual(await f.budgets.budget(scope, publicBudget), { limit: 4, held: 0, used: 1 })
})

test('generic provider denials do not quarantine a key and error codes cannot override 429 or 503', async t => {
  let status = 403
  let code = 'model_forbidden'
  const f = await fixture(async () => Response.json({ error: { code } }, { status }))
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  const snapshot = await f.repo.snapshot(scope)
  const channel = snapshot.channels.find(row => row.channelId === id('model', 0))
  const key = snapshot.keys.find(row => row.channelId === id('model', 0))
  assert.ok(channel?.track === 'api' && key)
  const probe = () => models.probe({ channel, key, model: 'legacy-chat' }, f.options.signal)
  assert.equal(await probe(), 'unavailable')
  code = 'insufficient_balance'
  assert.equal(await probe(), 'arrears')
  code = 'account_banned'
  assert.equal(await probe(), 'banned')
  status = 429
  assert.equal(await probe(), 'rate_limited')
  status = 503
  assert.equal(await probe(), 'unavailable')
})

test('unprovisioned credentials cannot disable a key or reserve usage', async t => {
  let requests = 0
  const f = await fixture(async () => { requests++; throw new Error('unexpected request') })
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  const channel = id('model', 0)
  await f.repo.setKeyEnabled(scope, channel, 'legacy-v8', false, 20)
  await f.repo.setKeyEnabled(scope, id('model', 1), 'legacy-v8', false, 20)
  await f.repo.saveKey(scope, channel, 'unprovisioned', 'env:SHILOH_MODEL_MISSING', 20)
  await assert.rejects(models.chat('hello', f.options.signal), /no_route/u)
  assert.equal(requests, 0)
  assert.equal((await f.budgets.reservations(scope)).length, 0)
  assert.equal((await f.repo.snapshot(scope)).keys.find(key => key.keyId === 'unprovisioned')?.state, 'active')
})

test('cancellation after durable dispatch but before transport releases the reservation', async t => {
  const stop = new AbortController()
  let requests = 0
  const f = await fixture(async () => { requests++; throw new Error('unexpected request') })
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  const dispatch = f.budgets.dispatchTx.bind(f.budgets)
  f.budgets.dispatchTx = async (...args) => {
    const result = await dispatch(...args)
    stop.abort()
    return result
  }
  await assert.rejects(models.chat('hello', stop.signal), /provider_rejected/u)
  assert.equal(requests, 0)
  assert.equal((await f.budgets.reservations(scope, 'REFUNDED')).length, 1)
  assert.deepEqual(await f.budgets.budget(scope, publicBudget), { limit: 4, held: 0, used: 0 })
})

test('known 401/429 refusals release one reservation even if discarding the response fails', async t => {
  const attempted: string[] = []
  const f = await fixture(async input => {
    const host = new URL(String(input)).hostname
    attempted.push(host)
    return new Response(new ReadableStream({ cancel() { throw new Error('body discard failed') } }),
      { status: host === 'example.invalid' ? 401 : 429 })
  })
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  await assert.rejects(models.chat('hello', f.options.signal), /provider_rejected/u)
  assert.deepEqual(attempted, ['example.invalid', 'alternate.invalid'])
  assert.equal((await f.budgets.reservations(scope, 'REFUNDED')).length, 1)
  assert.deepEqual(await f.budgets.budget(scope, publicBudget), { limit: 4, held: 0, used: 0 })
  const { keys } = await f.repo.snapshot(scope)
  assert.equal(keys.find(key => key.channelId === id('model', 0))?.state, 'disabled')
  assert.equal(keys.find(key => key.channelId === id('model', 1))?.state, 'cooling')
})

test('transport abort after invocation freezes usage without calling another provider', async t => {
  const stop = new AbortController()
  let requests = 0
  const f = await fixture(async (_input, init) => {
    requests++
    stop.abort()
    throw init?.signal?.reason
  })
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  await assert.rejects(models.chat('hello', stop.signal), /provider_usage_unknown/u)
  assert.equal(requests, 1)
  assert.equal((await f.budgets.reservations(scope, 'UNKNOWN')).length, 1)
  assert.deepEqual(await f.budgets.budget(scope, publicBudget), { limit: 4, held: 1, used: 0 })
})

test('only explicit SHILOH_MODEL environment references are accepted for account provisioning', async t => {
  const f = await fixture(fetch)
  t.after(() => f.close())
  const models = await openPlatformModels(f.options)
  const channelId = id('model', 0)
  await f.repo.saveKey(scope, channelId, 'bad', 'env:SHILOH_MODEL_MISSING', 20)
  const keys = (await f.repo.snapshot(scope)).keys
  assert.equal(keys.find(key => key.keyId === 'bad')?.credentialRef, 'env:SHILOH_MODEL_MISSING')
  const snapshot = await f.repo.snapshot(scope)
  const channel = snapshot.channels.find(row => row.channelId === channelId)
  const key = snapshot.keys.find(row => row.channelId === channelId && row.keyId === 'legacy-v8')
  assert.ok(channel?.track === 'api' && key)
  assert.equal(channel.endpointRef, 'config:model:0')
  assert.equal(key.credentialRef, 'config:model:0')
  assert.equal(models.hasEndpoint('config:model:234'),false)
  assert.equal(models.allowsText('synthetic-search-fixture'),false)
  await assert.rejects(openPlatformModels({...f.options,host:{model:{baseUrl,name:'unsafe',apiKeyEnv:'SHILOH_MODEL_CALL_BUDGET'}}}))
  assert.equal(models.permitsKey('config:model:0','env:SHILOH_MODEL_FIXTURE_ALTERNATE'),false)
  const host={...f.options,env:{...f.options.env,SHILOH_MODEL_NEW:'fixture-secret',
    SHILOH_POOL_KEY_BINDINGS:JSON.stringify({SHILOH_MODEL_NEW:'config:model:0'})}}
  const provisioned=await openPlatformModels(host)
  assert.equal(provisioned.permitsKey('config:model:0','env:SHILOH_MODEL_NEW'),true)
  assert.equal(provisioned.permitsKey('config:model:1','env:SHILOH_MODEL_NEW'),false)
  assert.equal(provisioned.allowsText('the value is fixture-secret'),false)
  await assert.rejects(openPlatformModels({...host,env:{...host.env,SHILOH_POOL_KEY_BINDINGS:'{"PATH":"config:model:0"}'}}))
})
