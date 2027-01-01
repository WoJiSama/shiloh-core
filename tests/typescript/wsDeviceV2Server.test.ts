import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import WebSocket from 'ws'
import type { Job } from '../../packages/core/contracts/deviceProtocolV2.js'
import {
  DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES,
  deviceProtocolV2ReconnectDelay,
  isDeviceProtocolV2Endpoint,
  parseDeviceProtocolV2Frame,
  validateDeviceProtocolV2Frame,
} from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { createWsDeviceV2Server } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.js'

const samples = JSON.parse(readFileSync('protocol/v2/samples.json', 'utf8'))
const hello = samples.valid.find((frame: { type: string }) => frame.type === 'hello')
const receipt = samples.valid.find((frame: { type: string }) => frame.type === 'receipt')
const receiptAck = samples.valid.find((frame: { type: string }) => frame.type === 'receipt_ack')
const stream = samples.valid.find((frame: { type: string }) => frame.type === 'stream')
const job: Job = samples.valid.find((frame: { type: string }) => frame.type === 'job')

test('shared v2 fixtures enforce strict frame shapes and bounds', () => {
  for (const frame of samples.valid) assert.deepEqual(parseDeviceProtocolV2Frame(JSON.stringify(frame)), frame)
  for (const frame of [...samples.invalidShape, ...samples.invalidValues]) {
    assert.throws(() => validateDeviceProtocolV2Frame(frame), /Invalid device protocol v2 frame/)
  }
  assert.equal(deviceProtocolV2ReconnectDelay(0, () => 0.5), 625)
  assert.equal(deviceProtocolV2ReconnectDelay(999, () => 0.5), 15_125)
  assert.equal(isDeviceProtocolV2Endpoint('ws://127.0.0.1:9000/ws/devices/v2'), true)
  assert.equal(isDeviceProtocolV2Endpoint('wss://example.test/ws/devices/v2'), true)
  assert.equal(isDeviceProtocolV2Endpoint('ws://example.test/ws/devices/v2'), false)
  assert.equal(isDeviceProtocolV2Endpoint('wss://user:token@example.test/ws/devices/v2'), false)
})

type Options = Parameters<typeof createWsDeviceV2Server>[0]

async function fixture(options: Partial<Options> = {}) {
  const server = createServer()
  const hub = createWsDeviceV2Server({
    authenticate: (id, token) => id === hello.deviceId && token === hello.token,
    acceptReceipt: () => 'accepted',
    ...options,
  })
  hub.attachToHttpServer(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const url = 'ws://127.0.0.1:' + address.port + '/ws/devices/v2'

  async function connect() {
    const socket = new WebSocket(url)
    await once(socket, 'open')
    return {
      socket,
      async exchange(frame: unknown) {
        const message = once(socket, 'message')
        socket.send(JSON.stringify(frame))
        const [raw] = await message
        return parseDeviceProtocolV2Frame(String(raw))
      },
    }
  }

  return {
    hub, connect,
    async close() {
      await hub.close()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

test('structured pet replies are sent only to devices that negotiate them', { timeout: 8_000 }, async t => {
  const instance = await fixture()
  t.after(() => instance.close())
  const legacyReply = { type: 'pet_reply', requestId: 'request-one', ok: false, message: 'Already running' } as const
  const reply = { ...legacyReply, errorCode: 'busy' } as const
  for (const supportsStructured of [false, true]) {
    const client = await instance.connect()
    const capabilities = [{ id: 'desktop.pet.v1', riskTier: 'L2_CONFIRM_REQUIRED' }]
    if (supportsStructured) capabilities.push({ id: 'desktop.pet.reply.v1', riskTier: 'L0_READ' })
    await client.exchange({ ...hello, capabilities })
    const next = once(client.socket, 'message')
    assert.equal(instance.hub.sendLive(hello.deviceId, reply), true)
    const [data] = await next
    assert.deepEqual(parseDeviceProtocolV2Frame(String(data)), supportsStructured ? reply : legacyReply)
    const closed = once(client.socket, 'close')
    client.socket.close()
    await closed
  }
})

test('v2 negotiates Hub risk floors, authorizes job claims and acknowledges durable idempotent receipts', { timeout: 8_000 }, async t => {
  const durable = new Map<string, unknown>()
  const instance = await fixture({
    now: () => job.expiresAt - 1,
    authorizeJob: (deviceId, request, riskTier) => deviceId === hello.deviceId && request.workspaceId === job.workspaceId &&
      request.leaseGeneration === job.leaseGeneration && riskTier === 'L2_CONFIRM_REQUIRED',
    acceptReceipt: value => {
      const key = JSON.stringify([value.deviceId, value.executionId, value.leaseGeneration])
      const prior = durable.get(key)
      if (prior) {
        assert.deepEqual(value, prior)
        return 'duplicate'
      }
      durable.set(key, value)
      return 'accepted'
    },
  })
  t.after(() => instance.close())

  const first = await instance.connect()
  const offered = { ...hello, capabilities: [...hello.capabilities, { id: 'shell.exec', riskTier: 'L0_READ' }] }
  assert.deepEqual(await first.exchange(offered), samples.valid[1])
  assert.equal(instance.hub.sendJob(hello.deviceId, { ...job, capability: 'device.status' }), false)
  assert.equal(instance.hub.sendJob(hello.deviceId, { ...job, workspaceId: 'unapproved' }), false)
  const delivered = once(first.socket, 'message')
  assert.equal(instance.hub.sendJob(hello.deviceId, job), true)
  const [raw] = await delivered
  assert.deepEqual(parseDeviceProtocolV2Frame(String(raw)), job)
  assert.deepEqual(await first.exchange(receipt), receiptAck)
  assert.equal(durable.size, 1)

  const replaced = once(first.socket, 'close')
  const reconnect = await instance.connect()
  await reconnect.exchange(hello)
  await replaced
  assert.deepEqual(await reconnect.exchange(receipt), { ...receiptAck, disposition: 'duplicate' })
  assert.equal(durable.size, 1)
})

test('v2 rejects bad negotiation, unauthenticated inactivity, binary and oversized frames', { timeout: 8_000 }, async t => {
  const instance = await fixture({ authenticationTimeoutMs: 100 })
  t.after(() => instance.close())
  for (const [data, code] of [
    [JSON.stringify({ ...hello, versions: [1] }), 4002],
    [JSON.stringify({ ...hello, token: 'bad-token' }), 4003],
    [undefined, 4003],
    [Buffer.from('binary'), 4002],
    ['a'.repeat(DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES + 1), 1009],
  ] as const) {
    const client = await instance.connect()
    const closed = once(client.socket, 'close')
    if (data !== undefined) client.socket.send(data)
    assert.equal((await closed)[0], code)
  }
})

test('v2 fails closed on revoked authentication or receipt storage failure', { timeout: 8_000 }, async t => {
  let valid = true
  let receipts = 0
  const instance = await fixture({
    authenticate: () => valid,
    acceptReceipt: () => { receipts++; throw new Error('durable sink failed') },
  })
  t.after(() => instance.close())
  const first = await instance.connect()
  await first.exchange(hello)
  const firstClosed = once(first.socket, 'close')
  first.socket.once('message', () => assert.fail('acknowledged failed commit'))
  first.socket.send(JSON.stringify(receipt))
  assert.equal((await firstClosed)[0], 4002)

  const second = await instance.connect()
  await second.exchange(hello)
  valid = false
  const secondClosed = once(second.socket, 'close')
  second.socket.send(JSON.stringify(receipt))
  await secondClosed
  assert.equal(receipts, 1)
})

test('v2 rejects out-of-order stream frames and enforces frame and byte queue limits', { timeout: 8_000 }, async t => {
  const delivered: number[] = []
  const instance = await fixture({
    now: () => job.expiresAt - 1,
    authorizeJob: () => true,
    onStream: (_, fragment) => { delivered.push(fragment.sequence); return true },
    maxQueueFrames: 1,
  })
  t.after(() => instance.close())
  const ordered = await instance.connect()
  await ordered.exchange(hello)
  const orderedClosed = once(ordered.socket, 'close')
  ordered.socket.send(JSON.stringify(stream))
  ordered.socket.send(JSON.stringify({ ...stream, sequence: 2 }))
  assert.equal((await orderedClosed)[0], 4002)
  assert.deepEqual(delivered, [0])

  const bounded = await instance.connect()
  await bounded.exchange(hello)
  const boundedClosed = once(bounded.socket, 'close')
  assert.equal(instance.hub.sendJob(hello.deviceId, job), true)
  assert.equal(instance.hub.sendJob(hello.deviceId, job), false)
  assert.equal(instance.hub.sendJob(hello.deviceId, { ...job, executionId: 'another-run' }), false)
  assert.equal((await boundedClosed)[0], 4008)

  const bytes = await fixture({ maxQueueBytes: 8 })
  t.after(() => bytes.close())
  const tooLarge = await bytes.connect()
  const bytesClosed = once(tooLarge.socket, 'close')
  tooLarge.socket.send(JSON.stringify(hello))
  assert.equal((await bytesClosed)[0], 4008)
})
