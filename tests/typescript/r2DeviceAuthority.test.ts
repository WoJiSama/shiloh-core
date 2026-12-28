import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createStandaloneDeviceV2, v2JobSubject } from '../../apps/server/bootstrap/standaloneDeviceV2.js'
import type { Cancel, Job } from '../../packages/core/contracts/deviceProtocolV2.js'
import { parseDeviceProtocolV2Frame } from '../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createWsDeviceServer } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceServer.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteArtifactService } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteArtifactService.js'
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
  capability: 'cli.resume', sessionId: 'session-1',
}
const hello = {
  type: 'hello', versions: [2], deviceId, token, capabilities: [
    { id: 'cli.resume', riskTier: 'L0_READ' },
    { id: 'cli.cancel', riskTier: 'L0_READ' },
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

test('standalone v1 and v2 coexist while v2 enforces the durable scoped execution authority', { timeout: 8_000 }, async t => {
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
  const v2 = createStandaloneDeviceV2({ ...scope, now, v1Path, database, registry })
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

  const lookup = { ...scope, executionId: job.executionId }
  const socket = await connect()
  assert.equal(v2.sendJob(deviceId, job), false)
  ledger.requestApproval({ ...scope, taskId: job.taskId, approvalId: 'approval-1', expectedAttempt: 1, now: now() })
  assert.equal(v2.sendJob(deviceId, job), false)
  ledger.approveAndDispatch({
    ...scope, approvalId: 'approval-1', executionId: job.executionId, leaseExpiresAt: job.expiresAt, now: now(),
  })
  for (const unauthorised of [
    { ...job, sessionId: 'session-other' },
    { ...job, profileId: 'profile-other' },
    { ...job, workspaceId: 'workspace-other' },
    { ...job, expiresAt: job.expiresAt - 1 },
    { ...job, leaseGeneration: 2 },
  ]) assert.equal(v2.sendJob(deviceId, unauthorised), false)
  assert.equal(ledger.getExecution(lookup)?.status, 'queued')

  const outgoing = readFrame(socket)
  assert.equal(v2.sendJob(deviceId, job), true)
  assert.equal(v2.sendJob(deviceId, job), false)
  assert.deepEqual(await outgoing, job)
  assert.equal(ledger.getExecution(lookup)?.status, 'running')

  const missingArtifact = once(socket, 'close')
  socket.send(JSON.stringify({ ...receipt, artifactId: 'unowned' }))
  assert.equal((await missingArtifact)[0], 4002)
  assert.equal(ledger.getExecution(lookup)?.status, 'running')

  const cancel: Cancel = {
    ...job, type: 'cancel', capability: 'cli.cancel', jobCapability: job.capability, jobRiskTier: 'L2_CONFIRM_REQUIRED',
  }
  const reconnect = await connect()
  assert.equal(v2.sendJob(deviceId, { ...cancel, profileId: 'profile-other' }), false)
  const cancelling = readFrame(reconnect)
  assert.equal(v2.sendJob(deviceId, cancel), true)
  assert.deepEqual(await cancelling, cancel)

  const artifacts = createSqliteArtifactService(database, { now, authorize: () => true })
  const artifact = artifacts.put({
    ...scope, taskId: job.taskId, executionId: job.executionId, agentId: 'agent-1', principalId: 'principal-1',
    scopeKey: serializeUnifiedScopeKey({ trustDomain: 'owner', scopeKind: 'owner', scopeId: ownerUserId, agentId: 'agent-1' }),
    artifactId: 'artifact-1', source: 'device', text: 'Screened results', expiresAt: now() + 1,
  })
  const withArtifact = { ...receipt, artifactId: artifact.artifactId }
  const accepted = readFrame(reconnect)
  reconnect.send(JSON.stringify(withArtifact))
  assert.deepEqual(await accepted, {
    type: 'receipt_ack', executionId: job.executionId, leaseGeneration: job.leaseGeneration, disposition: 'accepted',
  })
  assert.equal(ledger.getExecution(lookup)?.status, 'succeeded')
  assert.equal(ledger.listReceipts(lookup).length, 1)

  clock += 2
  const duplicate = readFrame(reconnect)
  reconnect.send(JSON.stringify(withArtifact))
  assert.deepEqual(await duplicate, {
    type: 'receipt_ack', executionId: job.executionId, leaseGeneration: job.leaseGeneration, disposition: 'duplicate',
  })
  assert.equal(ledger.listReceipts(lookup).length, 1)

  const revoked = once(reconnect, 'close')
  assert.equal(registry.markRevoked(deviceId, now() + 1), true)
  reconnect.send(JSON.stringify(withArtifact))
  assert.equal((await revoked)[0], 1006)
  const stale = new WebSocket(baseUrl + v2Path)
  await once(stale, 'open')
  const staleClosed = once(stale, 'close')
  stale.send(JSON.stringify(hello))
  assert.equal((await staleClosed)[0], 4003)
})
