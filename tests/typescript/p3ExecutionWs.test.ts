import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import WebSocket from 'ws'
import type { Job } from '../../packages/core/contracts/deviceProtocolV2.js'
import { createWsDeviceV2Server } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.js'

const { valid } = JSON.parse(readFileSync('protocol/v2/samples.json', 'utf8'))
const hello = valid.find((frame: { type: string }) => frame.type === 'hello')
const job: Job = valid.find((frame: { type: string }) => frame.type === 'job')
const receipt = valid.find((frame: { type: string }) => frame.type === 'receipt')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

test('device queue waits for dispatch and receipt commits and processes duplicate frames in order', { timeout: 5000 }, async t => {
  const server = createServer()
  const startEntered = deferred<void>()
  const dispatch = deferred<boolean>()
  const firstReceipt = deferred<void>()
  const receiptCommit = deferred<void>()
  const arrivals: string[] = []
  let seenReceipts = 0
  const hub = createWsDeviceV2Server({
    now: () => job.expiresAt - 1,
    authenticate: () => true,
    authorizeJob: async () => true,
    startJob: () => { startEntered.resolve(); return dispatch.promise },
    async acceptReceipt() {
      seenReceipts++
      if (seenReceipts === 1) {
        firstReceipt.resolve()
        await receiptCommit.promise
        return 'accepted'
      }
      return 'duplicate'
    },
  })
  hub.attachToHttpServer(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await hub.close(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const address = server.address()
  assert(address && typeof address === 'object')
  const ws = new WebSocket('ws://127.0.0.1:' + address.port + '/ws/devices/v2')
  await once(ws, 'open')
  ws.on('message', frame => arrivals.push(JSON.parse(String(frame)).type))
  const welcome = once(ws, 'message')
  ws.send(JSON.stringify(hello))
  await welcome
  const started = hub.sendJobAsync(hello.deviceId, job)
  await startEntered.promise
  ws.send(JSON.stringify(receipt))
  ws.send(JSON.stringify(receipt))
  await setTimeout(20)
  assert.deepEqual(arrivals, ['welcome'])
  assert.equal(seenReceipts, 0)
  const execution = once(ws, 'message')
  dispatch.resolve(true)
  assert.equal(await started, true)
  await execution
  await firstReceipt.promise
  await setTimeout(20)
  assert.deepEqual(arrivals, ['welcome', 'job'])
  assert.equal(seenReceipts, 1)
  const acks: string[] = []
  const complete = deferred<void>()
  ws.on('message', raw => {
    const frame = JSON.parse(String(raw))
    if (frame.type !== 'receipt_ack') return
    acks.push(frame.disposition)
    if (acks.length === 2) complete.resolve()
  })
  receiptCommit.resolve()
  await complete.promise
  assert.deepEqual(acks, ['accepted', 'duplicate'])
})
