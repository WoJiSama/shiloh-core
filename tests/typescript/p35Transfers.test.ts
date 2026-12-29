import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import WebSocket from 'ws'
import { createWsDeviceV2Server } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.js'
import path from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { createPlatformTransfers } from '../../apps/server/bootstrap/platformTransfers.js'
import type { AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const scope = { tenantId: 'native', ownerUserId: 'owner', actorUserId: 'owner' }
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const secret = (id: string) => id.padEnd(43, '_')

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(await realpath(process.cwd()), '.shiloh-transfer-test-'))
  const db = await openDatabase(':memory:')
  const shutdown = new AbortController()
  const known = new Set(['alpha', 'beta', 'gamma'])
  const options = { db, scope, directory, signal: shutdown.signal, env: {}, allowsText: () => true, devices: {
    authenticate: (id: string, token: string) => known.has(id) && secret(id) === token,
    secure: () => true,
    status: () => [...known].map(deviceId => ({ deviceId })),
  } }
  t.after(async () => { shutdown.abort(); await db.close(); await rm(directory, { force: true, recursive: true }) })
  await migratePlatform(db, 'apply')
  const host = createPlatformTransfers(options)
  type Input = {
    method?: string; body?: Record<string, AgentConsoleJson>; actor?: string; data?: Buffer
    ticket?: string; web?: boolean; token?: string
  }
  async function request<T = Record<string, unknown>>(
    path: string, { method = 'POST', body = {}, actor = 'alpha', data, ticket, web = false, token = secret(actor) }: Input = {},
  ) {
    const stream = Readable.from(data ? [data] : [])
    const req = Object.assign(stream, {
      method, complete: true,
      headers: {
        ...web ? {} : { 'x-shiloh-device': actor, authorization: 'Bearer ' + token },
        ...data ? { 'content-type': 'application/octet-stream', 'content-length': String(data.length) } : {},
        ...ticket ? { 'x-shiloh-ticket': ticket } : {},
      },
    }) as unknown as IncomingMessage
    let status = 200
    let headers: Record<string, unknown> = {}
    let response: unknown
    const streamChunks: Buffer[] = []
    const responseState = {
      destroyed: false, headersSent: false,
      writeHead(code: number, values: Record<string, unknown>) { status = code; headers = values; responseState.headersSent = true },
      write(chunk: Uint8Array) { streamChunks.push(Buffer.from(chunk)); return true },
      end(data?: string) { if (data) response = JSON.parse(data) },
      destroy() { responseState.destroyed = true },
    }
    const res = responseState as unknown as ServerResponse
    await host.handle({
      req, res, path, guard: { signal: shutdown.signal, isCurrent: () => !shutdown.signal.aborted, ensureCurrent: () => shutdown.signal.throwIfAborted() },
      read: async () => body, reply(value) { response = value },
      ...web ? { consoleId: actor } : {},
    })
    return { status, body: response as T, headers, bytes: Buffer.concat(streamChunks) }
  }
  return { request, known, db, options }
}

test('platform direct tickets bind both devices, route generations, and are redeemable once', async t => {
  const { request, db } = await fixture(t)
  const route = (fingerprint: string, port: number) => ({
    action: 'register', fingerprint, publicEnabled: false, endpoints: [{ kind: 'lan', host: '192.168.4.10', port }],
  })
  const sourcePin = '1'.repeat(64)
  const destinationPin = '2'.repeat(64)
  assert.equal((await request('/direct', { body: route(sourcePin, 9400) })).status, 200)
  assert.equal((await request('/direct', { actor: 'beta', body: route(destinationPin, 9401) })).status, 200)
  assert.equal((await request('/direct', { actor: 'gamma', body: route(sourcePin, 9402) })).status, 403)
  const issue = async () => request<{ header: Record<string, AgentConsoleJson>; peerFingerprint: string }>('/direct', {
    body: { action: 'issue', toDeviceId: 'beta', transferId: randomUUID(), purpose: 'probe', size: 0, sha256: '0'.repeat(64) },
  })
  const grant = await issue()
  assert.equal(grant.status, 200)
  assert.equal(grant.body.peerFingerprint, destinationPin)
  const redeem = (header: Record<string, AgentConsoleJson>, actor: string) =>
    request('/direct', { actor, body: { action: 'redeem', header, peerFingerprint: sourcePin } })
  assert.equal((await redeem(grant.body.header, 'gamma')).status, 403)
  assert.equal((await redeem(grant.body.header, 'beta')).status, 200)
  assert.equal((await redeem(grant.body.header, 'beta')).status, 403)
  const stale = await issue()
  assert.equal((await request('/direct', { body: route(sourcePin, 9403) })).status, 200)
  assert.equal((await redeem(stale.body.header, 'beta')).status, 403)
  const stored = await db.query<{ payload_json: string }>('SELECT payload_json FROM attachment_records WHERE owner_user_id=?', [scope.ownerUserId])
  assert.equal(stored.some(row => row.payload_json.includes(String(stale.body.header.ticket))), false)
})

test('relay publishes verified bytes only to the intended recipient and seals one receipt', async t => {
  const { request, known } = await fixture(t)
  const bytes = Buffer.from('clean room upload')
  const transferId = randomUUID(), hash = sha(bytes)
  const file = { transferId, sha256: hash, size: bytes.length }
  const fallback = await request<{ objectId: string; ticket: string; status: string }>('/direct',
    { body: { action: 'fallback', toDeviceId: 'beta', ...file } })
  assert.equal(fallback.status, 200)
  assert.equal(fallback.body.status, 'relay')
  const { objectId, ticket } = fallback.body
  assert.equal((await request('/files/' + objectId, { actor: 'gamma', method: 'PUT', data: bytes, ticket })).status, 403)
  assert.equal((await request('/files/' + objectId, { method: 'PUT', data: bytes, ticket })).status, 200)
  assert.equal((await request('/files/' + objectId, { method: 'PUT', data: bytes, ticket })).status, 403)
  const list = async (actor: string) => (await request<{ objects: unknown[] }>('/files', { actor, method: 'GET' })).body.objects
  assert.equal((await list('gamma')).length, 0)
  assert.equal((await list('beta')).length, 1)
  const download = await request<{ ticket: string }>('/files/ticket', { actor: 'beta', body: { operation: 'download', objectId } })
  const saved = await request('/files/' + objectId, { actor: 'beta', method: 'GET', ticket: download.body.ticket })
  assert.deepEqual(saved.bytes, bytes)
  assert.equal(saved.headers['content-type'], 'application/octet-stream')
  assert.equal((await request('/files/' + objectId, { actor: 'beta', method: 'GET', ticket: download.body.ticket })).status, 403)
  assert.equal((await request('/direct', { actor: 'beta', body: { action: 'receipt', ...file } })).status, 409)
  for (const action of ['seal', 'receipt', 'receipt']) {
    assert.equal((await request('/direct', { actor: 'beta', body: { action, ...file } })).status, 200)
  }
  assert.equal((await list('beta')).length, 0)
  known.delete('beta')
  assert.equal((await request('/files', { actor: 'beta', method: 'GET' })).status, 403)
})

test('web uploads and desktop clipboard share the owner partition with existing preferences', async t => {
  const { request, db } = await fixture(t)
  const documents = new ScopedDocuments(db, scope)
  const entryId = randomUUID()
  await documents.save('preferences', 'clipboard', { cursor: 1,
    entries: [{ entryId, seq: 1, deviceId: 'console', sourceApp: 'Browser', text: 'existing note', createdAt: Date.now() }] }, 0)
  const first = await request<{ entries: unknown[]; auto: boolean }>('/clipboard', { body: { action: 'pull', cursor: 0 } })
  assert.equal(first.body.entries.length, 1)
  assert.equal(first.body.auto, false)
  assert.equal((await request('/clipboard', { web: true, body: { action: 'setAuto', enabled: true } })).status, 403)
  assert.equal((await request('/clipboard', { body: { action: 'setAuto', enabled: true } })).status, 200)
  const next = await request<{ auto: boolean }>('/clipboard', { body: { action: 'pull', cursor: 1 } })
  assert.equal(next.body.auto, true)
  const upload = Buffer.from('browser upload')
  const grant = await request<{ objectId: string; ticket: string }>('/files/ticket', {
    web: true, actor: 'owner', body: { operation: 'upload', name: 'read me.txt', sha256: sha(upload), size: upload.length },
  })
  assert.equal(grant.status, 200)
  const { objectId, ticket } = grant.body
  assert.equal((await request('/files/' + objectId, { web: true, actor: 'owner', method: 'PUT', data: upload, ticket })).status, 200)
  const result = await request<{ objects: { name: string }[] }>('/files', { web: true, actor: 'owner', method: 'GET' })
  assert.deepEqual(result.body.objects.map(object => object.name), ['read me.txt'])
  assert.equal((await request('/files', { method: 'GET', token: 'wrong' })).status, 403)
})

test('synthetic desktop receives pet state and can act only while the capability is allowed', { timeout: 8000 }, async t => {
  let permission = true
  const observed: unknown[] = []
  const endpoint = createServer()
  const hub = createWsDeviceV2Server({
    authenticate: (device, token) => (device === 'alpha' || device === 'beta') && token === secret(device),
    allowCapability: (device, capability) => device === 'alpha' && permission && capability === 'desktop.pet.v1',
    acceptReceipt: () => 'accepted',
    onLive(device, frame) {
      if (frame.type !== 'pet_action') return
      observed.push({ device, frame })
      hub.sendLive(device, { type: 'pet_reply', requestId: frame.requestId, ok: true, message: 'accepted', runId: 'run-1' })
    },
  })
  hub.attachToHttpServer(endpoint)
  await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await hub.close()
    await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()))
  })
  const address = endpoint.address()
  assert(address && typeof address !== 'string')
  const port = address.port
  const capability = { id: 'desktop.pet.v1', riskTier: 'L2_CONFIRM_REQUIRED' }
  async function connect(deviceId: string) {
    const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws/devices/v2')
    await once(socket, 'open')
    const welcome = once(socket, 'message')
    socket.send(JSON.stringify({ type: 'hello', versions: [2], deviceId, token: secret(deviceId), capabilities: [capability] }))
    const [frame] = await welcome
    return { socket, welcome: JSON.parse(String(frame)) }
  }
  const alpha = await connect('alpha')
  assert.deepEqual(alpha.welcome.capabilities, [capability])
  const beta = await connect('beta')
  assert.deepEqual(beta.welcome.capabilities, [])
  const state = { type: 'pet_state', revision: 4, enabled: true, state: 'alert', reason: 'approval', runId: 'run-1',
    stepId: 'step-1', challenge: 'one-use-challenge', title: 'Approve changes' } as const
  const incoming = once(alpha.socket, 'message')
  assert.equal(hub.sendLive('beta', state), false)
  assert.equal(hub.sendLive('alpha', state), true)
  assert.deepEqual(JSON.parse(String((await incoming)[0])), state)
  const action = { type: 'pet_action', requestId: randomUUID(), action: 'approve', runId: state.runId,
    stepId: state.stepId, challenge: state.challenge }
  const reply = once(alpha.socket, 'message')
  alpha.socket.send(JSON.stringify(action))
  assert.equal(JSON.parse(String((await reply)[0])).requestId, action.requestId)
  assert.deepEqual(observed[0], { device: 'alpha', frame: action })
  const attachment = { type: 'pet_action', requestId: randomUUID(), action: 'chat', attachmentId: 'preview-1' }
  const attached = once(alpha.socket, 'message')
  alpha.socket.send(JSON.stringify(attachment))
  assert.equal(JSON.parse(String((await attached)[0])).requestId, attachment.requestId)
  assert.deepEqual(observed[1], { device: 'alpha', frame: attachment })
  permission = false
  const revoked = once(alpha.socket, 'close')
  alpha.socket.send(JSON.stringify({ ...action, requestId: randomUUID() }))
  assert.equal((await revoked)[0], 4002)
  assert.equal(observed.length, 2)
})
