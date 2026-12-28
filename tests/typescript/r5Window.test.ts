import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createStandaloneDeviceV2, v2JobSubject } from '../../apps/server/bootstrap/standaloneDeviceV2.js'
import type { Job } from '../../packages/core/contracts/deviceProtocolV2.js'
import { parseDeviceProtocolV2Frame } from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createWsDeviceServer } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceServer.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createSqliteDeviceStores } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDeviceStore.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'

const ownerUserId = 'owner-1'
const tenantId = 'tenant-1'
const deviceId = 'device-1'
const token = 'example-session-token'
let clock = 1500
const now = () => clock
const v1Path = '/ws/devices'
const v2Path = '/ws/devices/v2'
const scope = { tenantId, ownerUserId }
const job: Job = {
  type: 'job', taskId: 'task-1', executionId: 'run-1', leaseGeneration: 1,
  workspaceId: 'workspace-1', profileId: 'profile-1', expiresAt: 3000,
  capability: 'session.collect', sessionId: 'session-1',
}
const hello = {
  type: 'hello', versions: [2], deviceId, token, capabilities: [
    { id: 'session.collect', riskTier: 'L0_READ' },
    { id: 'session.index', riskTier: 'L0_READ' },
    { id: 'task.receipt', riskTier: 'L0_READ' },
  ],
}
const receipt = {
  type: 'receipt', executionId: job.executionId, leaseGeneration: job.leaseGeneration,
  status: 'succeeded', evidenceSha256: 'a'.repeat(64),
}

async function readFrame(ws: WebSocket) {
  const [raw] = await once(ws, 'message')
  return parseDeviceProtocolV2Frame(String(raw))
}

test('device cursor ACK requires a complete window and atomic durable evidence even after reconnect', { timeout: 15_000 }, async t => {
  let ready = false
  const database = openUnifiedSqliteDatabase({ filename: ':memory:' })
  applyUnifiedSqliteMigrations(database, now())
  const { registry } = createSqliteDeviceStores(database)
  const record = {
    deviceId, ownerUserId, sessionTokenHashHex: createHash('sha256').update(token).digest('hex'),
    name: 'Device', platform: 'windows_pc', version: '1.0.0', createdAt: now(), updatedAt: now(), lastSeenAt: now(),
  } as const
  registry.upsert(record)
  const ledger = createExecutionStore(database)
  ledger.createTask({
    ...scope, deviceId, agentId: 'agent-1', principalId: 'principal-1', taskId: job.taskId, workspaceId: job.workspaceId,
    subject: v2JobSubject(job, 'L2_CONFIRM_REQUIRED'), correlationId: 'corr-1', policyVersion: 'policy-1',
    deadlineMs: 3100, budgetUnits: 1, maxAttempts: 1, now: now(),
  })

  const v1 = createWsDeviceServer({ gateway: createDeviceNodeGateway({ now }), path: v1Path })
  const v2 = createStandaloneDeviceV2({ ...scope, now, v1Path, database, registry, persistWindow(id, collected, wire) {
    assert.equal(id, deviceId)
    assert.equal(collected.sessionId, job.sessionId)
    database.prepare('INSERT INTO collected VALUES (?)').run(wire)
    if (!ready) throw new Error('writer unavailable')
  } })
  const server = createServer()
  v1.attachToHttpServer(server)
  v2.attachToHttpServer(server)
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  t.after(async () => {
    await Promise.all([v1.close(), v2.close()])
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    database.close()
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = 'ws://127.0.0.1:' + address.port
  const legacy = new WebSocket(baseUrl + v1Path)
  await once(legacy, 'open')
  assert.equal(v1.getConnectedCount(), 1)
  const unclaimed = new WebSocket(baseUrl + '/ws/unclaimed')
  const [error] = await once(unclaimed, 'error')
  assert.match(String(error), /404/)

  async function connect() {
    const socket = new WebSocket(baseUrl + v2Path)
    await once(socket, 'open')
    const first = readFrame(socket)
    socket.send(JSON.stringify(hello))
    const welcome = await first
    assert.equal(welcome.type, 'welcome')
    return socket
  }

  database.exec('CREATE TABLE collected (wire TEXT NOT NULL)')
  const socket = await connect()
  ledger.requestApproval({ ...scope, taskId: job.taskId, approvalId: 'approval-1', expectedAttempt: 1, now: now() })
  ledger.approveAndDispatch({ ...scope, approvalId: 'approval-1', executionId: job.executionId, leaseExpiresAt: job.expiresAt, now: now() })
  const outgoing = readFrame(socket)
  assert.ok(v2.sendJob(deviceId, job))
  assert.deepEqual(await outgoing, job)
  const wire = JSON.stringify({ epoch: 1, count: 1, start: 0, end: 42, messages: [{ role: 'user', content: 'hello' }] })
  function submit(ws: WebSocket, end: boolean, correct = true) {
    const stream = { type: 'stream', executionId: job.executionId, leaseGeneration: 1, streamId: 'collect-a' }
    ws.send(JSON.stringify({ ...stream, sequence: 0, kind: 'delta', text: wire }))
    if (end) ws.send(JSON.stringify({ ...stream, sequence: 1, kind: 'end' }))
    ws.send(JSON.stringify({ ...receipt, evidenceSha256: createHash('sha256').update(correct ? wire : 'wrong').digest('hex') }))
  }
  const rows = () => database.prepare('SELECT wire FROM collected').all().map(row => row.wire)
  for (const reason of ['no-end','digest','writer']) {
    const ws = reason === 'no-end' ? socket : await connect()
    const stopped = once(ws,'close')
    submit(ws,reason !== 'no-end',reason !== 'digest')
    assert.equal((await stopped)[0],4002)
    assert.deepEqual(rows(),[])
    assert.equal(ledger.getExecution({ ...scope, executionId: job.executionId })?.status,'running')
  }
  ready = true
  for (const disposition of ['accepted','duplicate']) {
    const ws = await connect()
    const ack = readFrame(ws)
    submit(ws,true)
    assert.deepEqual(await ack,{ type: 'receipt_ack', executionId: job.executionId, leaseGeneration: 1, disposition })
    assert.deepEqual(rows(),[wire])
    ws.terminate()
  }
})
