import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import tls from 'node:tls'
import { modelBudgetWindow, openPlatformModels } from '../../apps/server/bootstrap/platformModels.js'
import { normalizePrivateModelEndpoint } from '../../apps/server/bootstrap/platformPrivateModelTransport.js'
import { openPrivateModelKey } from '../../apps/server/bootstrap/standaloneModelCredentials.js'
import { AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { AccountPoolRepository, AccountRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migrateLog, migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const tenantId = 'tenant'
const scopeOf = (ownerUserId: string) => ({ tenantId, ownerUserId, actorUserId: ownerUserId })
const root = scopeOf('root')
const alice = scopeOf('alice')
const bob = scopeOf('bob')
const instance = 'model-fixture'
const publicKey = 'fixture-public-credential'
const aliceKey = 'fixture-alice-credential'
const bobKey = 'fixture-bob-credential'
const { publicId: publicBudget, personalId: personalBudget } = modelBudgetWindow(Date.now())
const authorize = async () => {}

const reply = (content: string) => ({ choices: [{ message: { content } }] })
const save = (channelId: string, apiKey: string, expectedRevision = 0) => ({
  action: 'private-save', channelId, apiKey, expectedRevision, enabled: true, model: 'personal-model',
  baseUrl: 'https://private.example.com/v1/chat/completions/',
})

async function fixture(t: TestContext, fetch: typeof globalThis.fetch, sharedLimit = '10') {
  const dataDir = mkdtempSync(path.join(process.cwd(), '.multiuser-model-fixture-'))
  const db = await openDatabase(':memory:')
  t.after(async () => { await db.close(); rmSync(dataDir, { recursive: true, force: true }) })
  await migratePlatform(db, 'apply')
  const pool = new AccountPoolRepository(db)
  const budgets = new AccountRepository(db)
  const accounts = new AsyncAccountControlPlane(pool, budgets, { random: () => 0 })
  const signal = new AbortController().signal
  const env = { SHILOH_MODEL_FIXTURE_KEY: publicKey, SHILOH_MODEL_CALL_BUDGET: sharedLimit, SHILOH_PERSONAL_MODEL_CALL_BUDGET: '4' }
  const host = { model: { name: 'shared', baseUrl: 'http://127.0.0.1:9999/v1', apiKeyEnv: 'SHILOH_MODEL_FIXTURE_KEY' } }
  const open = (scope: typeof root, personalEnabled = true) => openPlatformModels({
    db, accounts, scope, publicScope: root, personalEnabled, fetch, signal, dataDir, instance, env, host,
  })
  return { db, pool, budgets, signal, dataDir, open }
}

test('private model documents fence changes and bind every credential to its tenant, user, channel and normalized URL', async t => {
  const f = await fixture(t, async () => Response.json(reply('shared')))
  const rootModels = await f.open(root)
  const aliceModels = await f.open(alice)
  const bobModels = await f.open(bob)
  const channelId = (await f.pool.snapshot(root)).channels[0]!.channelId
  const [stored] = await aliceModels.changePrivate(save(channelId, aliceKey), authorize)
  assert.deepEqual(stored, { channelId, baseUrl: 'https://private.example.com/v1/', model: 'personal-model',
    enabled: true, credentialConfigured: true, credentialState: 'active', reason: '', cooldownUntil: 0, revision: 1 })
  assert.deepEqual(await bobModels.privateChannels(), [])
  await rootModels.changePrivate(save(channelId, bobKey), authorize)
  assert.equal((await f.pool.snapshot(root)).channels.length, 1)
  assert.equal((await f.pool.snapshot(alice)).channels.length, 0)
  assert.equal(aliceModels.allowsText(aliceKey), false)
  assert.equal(aliceModels.allowsText(publicKey), false)
  assert.equal(aliceModels.allowsPublicText(aliceKey), true)
  assert.equal(rootModels.allowsText(bobKey), false)
  assert.equal(rootModels.allowsText(aliceKey), true)
  assert.equal(bobModels.allowsText(aliceKey), true)
  assert.equal(bobModels.allowsText(bobKey), true)
  const disabled = await f.open(alice, false)
  assert.deepEqual(await disabled.privateChannels(), [])
  assert.equal(disabled.allowsText(aliceKey), false)
  await assert.rejects(disabled.changePrivate(save(channelId, bobKey, 1), authorize), /forbidden/u)
  await assert.rejects(aliceModels.changePrivate(save(channelId, bobKey, 1), async tx => {
    await tx.execute('DELETE FROM platform_documents WHERE tenant_id=? AND owner_user_id=?', [tenantId, alice.ownerUserId])
    throw new Error('forbidden')
  }), /forbidden/u)
  assert.deepEqual(await aliceModels.privateChannels(), [stored])
  const row = await f.db.one<{ payload_json: string }>('SELECT payload_json FROM platform_documents WHERE tenant_id=? AND owner_user_id=? AND document_kind=?',
    [tenantId, alice.ownerUserId, 'private-model-pool'])
  assert.ok(row)
  assert.ok(!row.payload_json.includes(aliceKey))
  const [{ sealed }] = JSON.parse(row.payload_json)
  const binding = { directory: f.dataDir, instance, tenantId, ownerUserId: alice.ownerUserId, channelId, baseUrl: stored!.baseUrl }
  assert.match(sealed, /^v1\./u)
  assert.equal(openPrivateModelKey(binding, sealed), aliceKey)
  for (const replacement of [{ tenantId: 'other' }, { ownerUserId: bob.ownerUserId }, { channelId: 'other' }, { baseUrl: 'https://other.example.com/v1/' }]) {
    assert.equal(openPrivateModelKey({ ...binding, ...replacement }, sealed), undefined)
  }
  assert.equal(openPrivateModelKey(binding, sealed.replace(/^v1/u, 'v2')), undefined)
  await assert.rejects(aliceModels.changePrivate({ ...save(channelId, '', 1), baseUrl: 'https://other.example.com' }, authorize), /invalid_request/u)
  const changes = await Promise.allSettled([
    aliceModels.changePrivate({ ...save(channelId, '', 1), enabled: false }, authorize),
    aliceModels.changePrivate({ ...save(channelId, '', 1), model: 'new-model' }, authorize),
  ])
  assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1)
  assert.match(String(changes.find(result => result.status === 'rejected')?.reason), /Concurrent document change/u)
  assert.deepEqual(await aliceModels.changePrivate({ action: 'private-delete', channelId, expectedRevision: 2 }, authorize), [])
  assert.equal((await aliceModels.changePrivate(save(channelId, aliceKey), authorize))[0]?.revision, 4)
})

test('the directory root still consumes a personal budget after private model access is revoked', async t => {
  let calls = 0
  const f = await fixture(t, async () => {
    calls++
    return Response.json(reply('public result'))
  })
  const caller = await f.open(root, false)
  for (let i = 0; i < 4; i++) assert.equal(await caller.chat('question', f.signal), 'public result')
  await assert.rejects(caller.chat('over budget', f.signal), /budget_exhausted/u)
  assert.equal(calls, 4)
  assert.deepEqual(await f.budgets.budget(root, publicBudget), { limit: 10, held: 0, used: 4 })
  assert.deepEqual(await f.budgets.budget(root, personalBudget), { limit: 4, held: 0, used: 4 })
  await f.budgets.rebuildHourly(root)
  const total = (await f.budgets.hourly(root, 0, Date.now() + 1)).reduce((n, row) => n + row.calls, 0)
  assert.equal(total, 4)
})

test('users race for public capacity while only the caller accrues reservations, hourly usage and projected logs', async t => {
  let callCount = 0
  const f = await fixture(t, async (url, init) => {
    callCount++
    assert.equal(String(url), 'http://127.0.0.1:9999/v1/chat/completions')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + publicKey)
    return Response.json(reply('shared result'))
  }, '1')
  await f.open(root)
  const callers = [await f.open(alice), await f.open(bob)]
  const results = await Promise.allSettled(callers.map(models => models.chat('question', f.signal)))
  assert.equal(callCount, 1)
  const winner = results[0]?.status === 'fulfilled' ? alice : bob
  const other = winner === alice ? bob : alice
  assert.equal(results.find(result => result.status === 'fulfilled')?.value, 'shared result')
  assert.match(String(results.find(result => result.status === 'rejected')?.reason), /budget_exhausted/u)
  assert.deepEqual(await f.budgets.budget(root, publicBudget), { limit: 1, held: 0, used: 1 })
  assert.deepEqual(await f.budgets.budget(winner, personalBudget), { limit: 4, held: 0, used: 1 })
  assert.deepEqual(await f.budgets.budget(other, personalBudget), { limit: 4, held: 0, used: 0 })
  assert.deepEqual(await f.budgets.reservations(other), [])
  await f.budgets.rebuildHourly(root)
  assert.deepEqual(await f.budgets.hourly(root, 0, Date.now()), [])
  assert.deepEqual(await f.budgets.hourly(other, 0, Date.now()), [])
  assert.equal((await f.budgets.hourly(winner, 0, Date.now()))[0]?.units, 1)
  const log = await openDatabase(':memory:')
  t.after(() => log.close())
  await migrateLog(log, 'apply')
  assert.equal(await f.budgets.flushUsage(root, log), 0)
  assert.equal(await f.budgets.flushUsage(winner, log), 1)
  assert.equal((await f.budgets.hourly(winner, 0, Date.now(), log))[0]?.calls, 1)
  assert.deepEqual(await f.budgets.hourly(other, 0, Date.now(), log), [])
})

test('private HTTPS streams incrementally, pins the socket before request and never follows a redirect', { timeout: 15000 }, async t => {
  const statuses = [200, 401, 302]
  let answers = [{ address: '8.8.8.8', family: 4 }]
  let peer = '8.8.8.8'
  let socketCount = 0
  let requestCount = 0
  let publicCalls = 0
  let probeStatus = 401
  let probes = 0
  let finishStream: (() => void) | undefined
  t.after(() => finishStream?.())
  const socket = (event: string) => {
    const connection = new PassThrough()
    Object.defineProperty(connection, 'remoteAddress', { value: peer })
    queueMicrotask(() => connection.emit(event))
    return connection
  }
  t.mock.method(dns, 'lookup', (async (hostname: string, config: { all: boolean }) => {
    assert.equal(hostname, 'private.example.com')
    assert.equal(config.all, true)
    return answers
  }) as typeof dns.lookup)
  t.mock.method(net, 'connect', ((options: net.NetConnectOpts) => {
    socketCount++
    assert.deepEqual(options, { host: '8.8.8.8', family: 4, port: 443, autoSelectFamily: false })
    return socket('connect')
  }) as unknown as typeof net.connect)
  t.mock.method(tls, 'connect', ((options: tls.ConnectionOptions) => {
    assert.equal(options.host, 'private.example.com')
    assert.equal(options.servername, 'private.example.com')
    assert.equal(options.rejectUnauthorized, true)
    return socket('secureConnect')
  }) as unknown as typeof tls.connect)
  t.mock.method(https, 'request', ((url: URL, options: https.RequestOptions, callback: (response: unknown) => void) => {
    const probe = options.method === 'GET'
    if (probe) probes++
    else requestCount++
    assert.equal(url.href, 'https://private.example.com/v1/' + (probe ? 'models' : 'chat/completions'))
    assert.equal(new Headers(options.headers as HeadersInit).get('authorization'), 'Bearer ' + aliceKey)
    const request = new EventEmitter()
    return Object.assign(request, { end(body: string) {
      if (probe) assert.equal(body, undefined)
      else assert.equal(JSON.parse(body).model, 'personal-model')
      const streaming = !probe && JSON.parse(body).stream === true
      const response = new PassThrough()
      Object.assign(response, { statusCode: probe ? probeStatus : statuses.shift(), headers: { location: 'https://elsewhere.example.com/',
        ...(streaming ? { 'content-type': 'text/event-stream' } : {}) } })
      callback(response)
      if (streaming) {
        assert.match(new Headers(options.headers as HeadersInit).get('accept') ?? '', /text\/event-stream/u)
        response.write('data: {"choices":[{"delta":{"content":"private result"}}]}\n\n')
        finishStream = () => response.end('data: [DONE]\n\n')
      } else response.end(JSON.stringify(probe ? { data: [{ id: 'personal-model' }] } : reply('private result')))
    } })
  }) as typeof https.request)
  const f = await fixture(t, async () => { publicCalls++; return Response.json(reply('shared result')) })
  await f.open(root)
  const models = await f.open(alice)
  assert.equal(await models.chat('question', f.signal), 'shared result')
  await models.changePrivate(save('alice-channel', aliceKey), authorize)
  const attempt = () => models.chat('question', f.signal)
  const readiness = async () => models.chatReadiness(await f.pool.snapshot(root), await models.dailyBudgets())
  assert.equal((await readiness()).hasPrivateChat, true)
  let firstDelta!: (delta: string) => void
  const gotDelta = new Promise<string>(resolve => { firstDelta = resolve })
  const privateStream = models.chat('question', f.signal, [], undefined, undefined, [], firstDelta)
  assert.equal(await gotDelta, 'private result')
  assert.ok(finishStream)
  finishStream()
  assert.equal(await privateStream, 'private result')
  await assert.rejects(attempt(), /provider_rejected/u)
  await assert.rejects(attempt(), /no_route/u)
  const [channel] = await models.privateChannels()
  assert.equal(channel?.credentialState, 'disabled')
  assert.equal(channel?.reason, 'unauthorized')
  assert.deepEqual(await readiness(), { hasPrivateChat: false, hasPublicChat: true, privateSelected: true, chatReady: false })
  const testKey = (expectedRevision: number) => models.changePrivate({ action: 'private-test', channelId: 'alice-channel', expectedRevision }, authorize)
  const [rejected] = await testKey(channel!.revision)
  assert.equal(rejected?.credentialState, 'disabled')
  probeStatus = 200
  const [restored] = await testKey(rejected!.revision)
  assert.equal(restored?.credentialState, 'active')
  assert.equal(restored?.reason, '')
  assert.equal((await readiness()).chatReady, true)
  assert.equal(probes, 2)
  await assert.rejects(attempt(), /provider_usage_unknown/u)
  assert.equal(publicCalls, 1)
  assert.equal(requestCount, 3)
  answers = [...answers, { address: '10.0.0.1', family: 4 }]
  await assert.rejects(attempt(), /provider_rejected/u)
  assert.equal(socketCount, 5)
  answers = answers.slice(0, 1)
  peer = '1.1.1.1'
  await assert.rejects(attempt(), /provider_rejected/u)
  assert.equal(socketCount, 6)
  assert.equal(requestCount, 3)
  assert.equal(publicCalls, 1)
  assert.deepEqual(await f.budgets.budget(root, publicBudget), { limit: 10, held: 0, used: 1 })
  assert.deepEqual(await f.budgets.budget(alice, personalBudget), { limit: 4, held: 1, used: 2 })
})

test('private endpoint inputs require credential-free public HTTPS', () => {
  assert.equal(normalizePrivateModelEndpoint('HTTPS://EXAMPLE.COM.:443/v1/models/').href, 'https://example.com/v1/')
  for (const url of [
    'http://example.com/v1', 'https://user:secret@example.com', 'https://@example.com', 'https://example.com/#',
    'https://example.com/?', 'https://127.1', 'https://2130706433', 'https://169.254.169.254', 'https://192.168.1.1',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://[fc00::1]', 'https://[2001:db8::1]', 'https://db.internal',
  ]) assert.throws(() => normalizePrivateModelEndpoint(url), /invalid_request/u)
})
