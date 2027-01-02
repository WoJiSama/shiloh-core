import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import type { ConnectionOptions } from 'node:tls'
import { platformMemoryOperations } from '../../apps/server/bootstrap/platformMemoryOperations.js'
import { modelBudgetWindow, openPlatformModels, ownerChatAlias } from '../../apps/server/bootstrap/platformModels.js'
import { normalizePrivateModelEndpoint } from '../../apps/server/bootstrap/platformPrivateModelTransport.js'
import { SharedModelRegistry, sharedCredential, sharedEndpoint, sharedKeyId, type SharedModelBinding } from '../../apps/server/bootstrap/platformSharedModelRegistry.js'
import { AsyncAccountControlPlane } from '../../packages/core/storage-sql/accounts/infrastructure/accountControlPlane.js'
import { AccountRepository } from '../../packages/core/storage-sql/accounts/infrastructure/accounts.js'
import { AccountPoolRepository, type AccountChannel } from '../../packages/core/storage-sql/accounts/infrastructure/accountPool.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const root = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const member = { ...root, ownerUserId: 'member', actorUserId: 'member' }
const instance = 'shared-fixture'
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
type ApiChannel = Extract<AccountChannel, { track: 'api' }>

async function directory(t: TestContext) {
  const location = await mkdtemp(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT ?? process.cwd(), '.build-shared-runtime-'))
  t.after(() => rm(location, { recursive: true, force: true, maxRetries: 4 }))
  return location
}

function rowFor(registry: SharedModelRegistry, slot: string, baseUrl: string, key: string, enabled = true): SharedModelBinding {
  const target = { channelId: 'shared-v1:' + randomUUID(), slot, baseUrl: registry.normalize(baseUrl) }
  return { ...target, model: slot.replaceAll('.', '-') + '-fixture', revision: 1, credentialGeneration: 1,
    enabled, sealed: registry.seal(target, key), createdMs: 1000, updatedMs: 1000 }
}

function channelFor(row: SharedModelBinding): ApiChannel {
  return { channelId: row.channelId, track: 'api', provider: 'openai', endpointRef: sharedEndpoint(row), enabled: row.enabled,
    priority: 0, weight: 1, aliases: { model: row.model, [row.slot]: row.model, [ownerChatAlias]: row.model } }
}

async function fixture(t: TestContext, handler?: (req: IncomingMessage, res: ServerResponse) => void) {
  const location = await directory(t)
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const pool = new AccountPoolRepository(db)
  const budgets = new AccountRepository(db)
  const accounts = new AsyncAccountControlPlane(pool, budgets)
  const port = handler ? await listen() : 17777
  const signal = new AbortController().signal
  const env = { SHILOH_SHARED_MODEL_LOOPBACK_PORTS: String(port), SHILOH_MODEL_CALL_BUDGET: '20', SHILOH_PERSONAL_MODEL_CALL_BUDGET: '10' }
  const registry = new SharedModelRegistry({ directory: location, instance, scope: root, env })
  registry.publish(0, [])
  const unexpectedFetch: typeof fetch = async () => { throw new Error('Shared egress must use the pinned connection') }
  const open = (host: Record<string, unknown> = {}, scope = root, send = unexpectedFetch, extraEnv: NodeJS.ProcessEnv = {}) =>
    openPlatformModels({ db, scope, accounts, env: { ...env, ...extraEnv }, host, instance, dataDir: location,
      shared: registry, publicScope: root, personalEnabled: true, signal, fetch: send })
  async function write(row: SharedModelBinding, channel = channelFor(row)) {
    await pool.saveChannel(root, channel)
    await pool.saveKey(root, row.channelId, sharedKeyId, sharedCredential(row), Date.now())
  }
  async function route(row: SharedModelBinding) {
    const { keys, channels } = await pool.snapshot(root)
    const key = keys.find(item => item.channelId === row.channelId)
    const channel = channels.find(item => item.channelId === row.channelId)
    assert.ok(channel?.track === 'api' && key)
    return { channel, key, model: row.model }
  }
  return { location, db, pool, budgets, signal, registry, open, write, route, port }

  async function listen() {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return address.port
  }
}

test('hot shared routes use their exact slot, actor budgets, and current embedding policy', { timeout: 20_000 }, async t => {
  const observed: string[] = []
  const auth = new Map<string, string>()
  const f = await fixture(t, (req, res) => {
    const buffers: Buffer[] = []
    req.on('data', (chunk: Buffer) => buffers.push(chunk))
    req.on('end', () => {
      const url = req.url ?? ''
      const body = Buffer.concat(buffers)
      observed.push(url)
      const [, slot] = url.split('/')
      if (!slot || req.headers.authorization !== 'Bearer ' + auth.get(slot) || req.method !== 'POST') {
        res.writeHead(401).end()
        return
      }
      if (slot === 'edit') {
        const multipart = body.toString('latin1')
        if (!req.headers['content-type']?.startsWith('multipart/form-data; boundary=') ||
          !multipart.includes('name="model"\r\n\r\ntools-images-edit-fixture\r\n') ||
          !multipart.includes('name="image"; filename="input.png"') || !body.includes(Buffer.from(png, 'base64'))) {
          res.writeHead(400).end()
          return
        }
      }
      const data = slot === 'embedding' ? { data: [{ embedding: [0.5, -1] }], model: JSON.parse(body.toString()).model } :
        slot === 'chat' || slot === 'search' ? { choices: [{ message: { content: 'Fixture ' + slot } }] } : { data: [{ b64_json: png }] }
      res.end(JSON.stringify(data))
    })
  })
  const { registry, signal } = f
  const policy = { semanticMemory: { enabled: true, groupOnly: false } }
  const ownerView = await f.open(policy)
  const memberView = await f.open(policy, member)
  const groupOnly = await f.open({ semanticMemory: { enabled: true, groupOnly: true } })
  const disabled = await f.open({ semanticMemory: { enabled: false, groupOnly: false } })
  const memory = platformMemoryOperations({ models: ownerView, storage: {working: {}, longTerm: {}},
    actor: { ...root, agentId: 'agent', signal },
    auth: { authorize: async () => {} }, ensureCurrent: () => {} } as unknown as Parameters<typeof platformMemoryOperations>[0])
  assert.equal(ownerView.hasChatEndpoint(), false)
  assert.equal(ownerView.ownerEmbeddingConfigured, false)
  assert.equal(memory.embeddingPort.configured, false)
  assert.deepEqual(await memberView.builtInTools(), [])
  const names = [ ['model', 'chat', 'chat/completions'], ['tools.search', 'search', 'chat/completions'],
    ['tools.images.generation', 'generation', 'images/generations'], ['tools.images.edit', 'edit', 'images/edits'],
    ['semanticMemory.embedding', 'embedding', 'embeddings'], ['vision', 'vision', 'chat/completions'] ] as const
  const rows = await Promise.all(names.map(async ([slot, name, suffix]) => {
    const key = randomUUID()
    auth.set(name, key)
    const row = rowFor(registry, slot, `http://localhost:${f.port}/${name}/v1/${suffix}`, key)
    await f.write(row)
    return row
  }))
  registry.publish(1, rows)
  assert.equal(ownerView.hasChatEndpoint(), true)
  assert.equal(ownerView.ownerEmbeddingConfigured, true)
  assert.equal(memory.embeddingPort.configured, true)
  assert.equal(memberView.ownerEmbeddingConfigured, false)
  assert.equal(groupOnly.ownerEmbeddingConfigured, false)
  assert.equal(disabled.ownerEmbeddingConfigured, false)
  assert.deepEqual(ownerView.endpointRefs, [])
  assert.equal(ownerView.hasEndpoint(sharedEndpoint(rows[0]!)), false)
  assert.deepEqual(await memberView.builtInTools(), ['tools.search', 'tools.images.generation', 'tools.images.edit'])
  const readiness = await memberView.chatReadiness(await f.pool.snapshot(root), await memberView.dailyBudgets())
  assert.equal(readiness.chatReady, true)
  assert.equal(await memberView.chat('Question', signal), 'Fixture chat')
  assert.deepEqual(await memberView.tool('tools.search', 'Search', undefined, signal), { text: 'Fixture search' })
  assert.deepEqual(await memberView.tool('tools.images.generation', 'Draw', undefined, signal), { image: 'data:image/png;base64,' + png })
  assert.deepEqual(await memberView.tool('tools.images.edit', 'Edit', { name: 'fixture.png', base64: png }, signal), { image: 'data:image/png;base64,' + png })
  assert.deepEqual(await memory.embeddingPort.embed('Vector'), { vector: [0.5, -1], model: 'semanticMemory-embedding-fixture' })
  await assert.rejects(memberView.chat('Try vision', signal, [], undefined, 'vision'), { code: 'no_route' })
  await assert.rejects(memberView.tool('tools.search', auth.get('embedding'), undefined, signal), /unavailable/u)
  for (const view of [memberView, groupOnly, disabled]) assert.equal(await view.ownerQueryEmbedding('Blocked', signal), undefined)
  const privateRoute = { action: 'private-save', channelId: 'owner-private', model: 'private', enabled: true,
    baseUrl: 'https://example.org/v1', apiKey: randomUUID(), expectedRevision: 0 }
  await ownerView.changePrivate(privateRoute, async () => {})
  assert.equal(await ownerView.ownerQueryEmbedding('Private', signal), undefined)
  assert.deepEqual(observed, names.slice(0, 5).map(([, name, suffix]) => `/${name}/v1/${suffix}`))
  const window = modelBudgetWindow(Date.now())
  assert.deepEqual(await f.budgets.budget(root, window.publicId), { limit: 20, held: 0, used: 5 })
  assert.deepEqual(await f.budgets.budget(member, window.personalId), { limit: 10, held: 0, used: 4 })
  assert.deepEqual(await f.budgets.budget(root, window.personalId), { limit: 10, held: 0, used: 1 })

  const calls: string[] = []
  const restarted = await f.open({ tools: { search: { name: 'static-search', baseUrl: 'https://fixture.invalid/v1' } } }, root,
    async input => { calls.push(String(input)); return Response.json({ choices: [{ message: { content: 'Static search' } }] }) },
    { SHILOH_MODEL_V8_TOOLS_SEARCH_0: randomUUID() })
  assert.equal(restarted.staticSlot('config:tools.search:0'), 'tools.search')
  assert.deepEqual(await restarted.tool('tools.search', 'Search', undefined, signal), { text: 'Static search' })
  assert.deepEqual(calls, ['https://fixture.invalid/v1/chat/completions'])
  assert.equal(observed.length, 5)

  registry.publish(2, [])
  registry.publish(1, rows)
  assert.equal(ownerView.hasChatEndpoint(), false)
  assert.equal(ownerView.ownerEmbeddingConfigured, false)
  assert.equal(memory.embeddingPort.configured, false)
  await assert.rejects(memberView.chat('Old channel', signal), { code: 'no_route' })
})

test('shared inspection uses the saved route and leaves unsupported model listings unknown', { timeout: 20_000 }, async t => {
  let status = 200
  let result: unknown
  const requests: string[] = []
  const other = createServer((_req, res) => { requests.push('redirected'); res.end() })
  other.listen(0, '127.0.0.1')
  await once(other, 'listening')
  t.after(async () => { await new Promise<void>(resolve => other.close(() => resolve())) })
  const target = other.address()
  assert.ok(target && typeof target !== 'string')
  const f = await fixture(t, (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(status, { location: `http://127.0.0.1:${target.port}/redirect` }).end(JSON.stringify(result))
  })
  const actor = await f.open()
  const enabled = rowFor(f.registry, 'vision', `http://127.0.0.1:${f.port}/v1`, randomUUID())
  const row = { ...enabled, enabled: false }
  await f.write(row)
  f.registry.publish(1, [row])
  const route = await f.route(row)
  result = { data: [{ id: row.model }] }
  assert.equal(actor.credentialAvailable(route.channel, route.key), true)
  assert.deepEqual(await actor.inspectShared(route, f.signal), { reachable: true, modelListed: true })
  assert.equal(await actor.probe(route, f.signal), 'unauthorized')
  for (const forged of [
    { ...route, model: 'other-model' },
    { ...route, channel: { ...route.channel, enabled: true } },
    { ...route, channel: { ...route.channel, endpointRef: sharedEndpoint({ ...row, revision: 2 }) } },
    { ...route, channel: { ...route.channel, aliases: { ...route.channel.aliases, vision: 'other-model' } } },
    { ...route, key: { ...route.key, keyId: 'some-key' } },
    { ...route, key: { ...route.key, channelId: 'some-channel' } },
    { ...route, key: { ...route.key, credentialRef: sharedCredential({ ...row, credentialGeneration: 2 }) } },
  ]) assert.equal((await actor.inspectShared(forged, f.signal)).failure, 'unauthorized')
  assert.deepEqual(requests, ['GET /v1/models'])
  result = { data: [] }
  assert.deepEqual(await actor.inspectShared(route, f.signal), { reachable: true, modelListed: false })
  result = { provider: 'fixture' }
  assert.deepEqual(await actor.inspectShared(route, f.signal), { reachable: true, modelListed: null })
  for (const unsupported of [404, 405, 302]) {
    status = unsupported
    assert.deepEqual(await actor.inspectShared(route, f.signal), { reachable: false, modelListed: null })
  }
  assert.deepEqual(new Set(requests), new Set(['GET /v1/models']))
  status = 401
  assert.deepEqual(await actor.inspectShared(route, f.signal), { reachable: false, modelListed: null, failure: 'unauthorized' })
  const replacement = { ...enabled, revision: 2 }
  await f.write(replacement)
  f.registry.publish(2, [replacement])
  status = 405
  assert.equal(await actor.probe(await f.route(replacement), f.signal), 'unavailable')
})

test('shared credentials are sealed per scope and destination and invalid endpoints fail closed', async t => {
  const location = await directory(t)
  const env = { SHILOH_SHARED_MODEL_LOOPBACK_PORTS: '17777' }
  const registry = new SharedModelRegistry({ directory: location, instance, scope: root, env })
  const key = 'fixture-shared-secret-with-percent%'
  assert.equal(registry.normalize('HTTPS://Example.org.:443/v1/images/edits/'), 'https://example.org/v1/')
  assert.equal(registry.normalize('http://[::1]:17777/v1/models'), 'http://[::1]:17777/v1/')
  assert.equal(registry.normalize('https://example.org//other.example/v1'), 'https://example.org/other.example/v1/')
  for (const url of ['http://localhost:9/v1', 'http://127.1:17777/v1', 'http://localhost.:17777/v1',
    'http://2130706433:17777/v1', 'http://[::ffff:127.0.0.1]:17777/v1', 'http://@localhost:17777/v1', 'http://example.org:17777/v1',
    'https://localhost:17777/v1', 'https://127.0.0.1:17777/v1', 'https://10.0.0.1/v1', 'https://[::1]:17777/v1',
    'https://service.internal/v1', 'https://example.org/v1#', 'https://example.org/v1?test=1', 'https://example.org/v1/%0a',
  ]) assert.throws(() => registry.normalize(url), /invalid_request/u)
  assert.throws(() => normalizePrivateModelEndpoint('http://localhost:17777/v1'), /invalid_request/u)
  const row = rowFor(registry, 'model', 'https://example.org/v1', key)
  assert.throws(() => registry.seal(row, 'short'), /invalid_request/u)
  const original = { ...row }
  registry.publish(1, [row])
  assert.equal(registry.configured(row), true)
  row.model = 'caller-mutation'
  assert.equal(registry.configured(row), false)
  assert.equal(registry.configured(original), true)
  for (const changed of [
    { ...original, channelId: 'shared-v1:' + randomUUID() }, { ...original, baseUrl: 'https://other.example.org/v1/' },
    { ...original, slot: 'vision' },
  ]) {
    const candidate = new SharedModelRegistry({ directory: location, instance, scope: root, env })
    candidate.publish(1, [changed])
    assert.equal(candidate.configured(changed), false)
    assert.equal(candidate.hasEndpoint(changed.slot), false)
  }
  for (const [otherScope, otherInstance] of [[member, instance], [{ ...root, tenantId: 'other' }, instance], [root, 'other']] as const) {
    const candidate = new SharedModelRegistry({ directory: location, instance: otherInstance, scope: otherScope, env })
    candidate.publish(1, [original])
    assert.equal(candidate.configured(original), false)
  }
  assert.equal(registry.allowsText(encodeURIComponent(key)), false)
  const release = registry.reserveSecret('fixture-pending-secret')
  const releaseAgain = registry.reserveSecret('fixture-pending-secret')
  release()
  assert.equal(registry.allowsText('fixture-pending-secret'), false)
  releaseAgain()
  assert.equal(registry.allowsText('fixture-pending-secret'), true)
  await writeFile(path.join(location, '.shiloh-model-key'), Buffer.alloc(32))
  registry.publish(2, [original])
  assert.equal(registry.configured(original), false)
  assert.equal(registry.hasEndpoint('model'), false)
})

test('shared SSE holds a split secret through hot rotation and releases it when the turn finishes', { timeout: 20_000 }, async t => {
  const key = 'fixture-original-shared-key'
  const replacement = 'fixture-rotated-shared-key'
  let finish!: () => void
  const resume = new Promise<void>(resolve => { finish = resolve })
  t.after(finish)
  const chunk = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'
  const f = await fixture(t, (req, res) => {
    req.resume()
    if (req.headers.authorization === 'Bearer ' + key) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(chunk('Safe ' + key.slice(0, 15)))
      void resume.then(() => res.end(chunk(key.slice(15)) + 'data: [DONE]\n\n'))
    } else {
      assert.equal(req.headers.authorization, 'Bearer ' + replacement)
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'Rotated' } }] }))
    }
  })
  const actor = await f.open({}, member)
  const rootView = await f.open()
  const row = rowFor(f.registry, 'model', `http://localhost:${f.port}/v1`, key)
  await f.write(row)
  f.registry.publish(1, [row])
  const chunks: string[] = []
  let received!: () => void
  const first = new Promise<void>(resolve => { received = resolve })
  const failed = assert.rejects(actor.chat('Question', f.signal, [], undefined, undefined, [], delta => {
    chunks.push(delta)
    received()
  }), { code: 'provider_usage_unknown' })
  await first
  assert.deepEqual(chunks, ['Safe '])
  const rotated = { ...row, revision: 2, credentialGeneration: 2, sealed: f.registry.seal(row, replacement) }
  await f.write(rotated)
  f.registry.publish(2, [rotated])
  for (const view of [actor, rootView]) {
    assert.equal(view.allowsText(key), false)
    assert.equal(view.allowsPublicText(replacement), false)
  }
  const direct = await actor.chat('New turn', f.signal)
  assert.equal(direct, 'Rotated')
  finish()
  await failed
  assert.deepEqual(chunks, ['Safe '])
  assert.equal(actor.allowsPublicText(key), true)
  assert.equal(actor.allowsPublicText(replacement), false)
})

test('shared HTTPS rejects mixed DNS, invalid peers and superseded routes before sending credentials', { timeout: 20_000 }, async t => {
  const f = await fixture(t)
  const actor = await f.open()
  const row = rowFor(f.registry, 'model', 'https://provider.example.org/v1', randomUUID())
  await f.write(row)
  f.registry.publish(1, [row])
  const route = await f.route(row)
  const answers = [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]
  let peer = '1.1.1.1'
  let connects = 0
  let supersede = false
  t.mock.method(dns, 'lookup', (() => Promise.resolve(answers)) as unknown as typeof dns.lookup)
  t.mock.method(net, 'connect', ((options: net.NetConnectOpts) => {
    connects++
    assert.deepEqual(options, { host: '8.8.8.8', family: 4, port: 443, autoSelectFamily: false })
    const socket = new PassThrough()
    Object.defineProperty(socket, 'remoteAddress', { value: peer })
    queueMicrotask(() => socket.emit('connect'))
    return socket
  }) as unknown as typeof net.connect)
  const tls = (await import('node:tls')).default
  t.mock.method(tls, 'connect', ((options: ConnectionOptions) => {
    assert.equal(options.servername, 'provider.example.org')
    assert.equal(options.rejectUnauthorized, true)
    const socket = new PassThrough()
    Object.defineProperty(socket, 'remoteAddress', { value: peer })
    queueMicrotask(() => {
      if (supersede) f.registry.publish(2, [])
      socket.emit('secureConnect')
    })
    return socket
  }) as unknown as typeof tls.connect)
  const https = (await import('node:https')).default
  const send = t.mock.method(https, 'request', () => { throw new Error('Should not dispatch') })
  assert.equal(await actor.probe(route, f.signal), 'unavailable')
  assert.equal(connects, 0)
  answers.pop()
  assert.equal(await actor.probe(route, f.signal), 'unavailable')
  assert.equal(connects, 1)
  peer = '8.8.8.8'
  supersede = true
  assert.equal(await actor.probe(route, f.signal), 'unavailable')
  assert.equal(connects, 2)
  assert.equal(send.mock.callCount(), 0)
})
