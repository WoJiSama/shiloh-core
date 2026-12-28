import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase6BConsoleServices, type Phase6BConsoleServicePorts } from '../../apps/server/bootstrap/standaloneAgentConsolePhase6B.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type { AgentKernel, KernelTurnInput, KernelTurnResult } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway, DeviceNodeIdentity, KnownDeviceSummary } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceTaskRecord, CrossDeviceTaskStatus, CrossDeviceTaskStore, NodeReleaseManifest } from '../../packages/core/contracts/deviceOta.js'
import { createCrossDeviceOrchestrator } from '../../packages/core/control-plane/devices/infrastructure/crossDeviceOrchestrator.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createDeviceOtaService } from '../../packages/core/control-plane/devices/infrastructure/deviceOtaService.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'

const agentId = 'fixture-phase6b'
const ownerUserId = 'owner-user'
const otherOwner = 'other-owner'
const timestamp = 1_700_000_000_000
const sourceDeviceId = 'source-phone'
const targetDeviceId = 'target-pc'
const currentDeviceId = 'current-pc'
const foreignDeviceId = 'foreign-pc'
const offlineDeviceId = 'offline-pc'
const consoleToken = 'fixture-phase6b-console-token'
const now = () => timestamp

function gatewayFixture() {
  const device = (deviceId: string, version = '1.0.0', owner = ownerUserId): DeviceNodeIdentity => ({
    deviceId, name: deviceId, platform: 'custom', version, ownerUserId: owner,
    connectedAt: timestamp, lastHeartbeatAt: timestamp, capabilities: [],
  })
  const devices = [device(sourceDeviceId), device(targetDeviceId), device(currentDeviceId, '2.0.0'), device(foreignDeviceId, '1.0.0', otherOwner)]
  const offline: KnownDeviceSummary = {
    ...device(offlineDeviceId), online: false, connectedAt: null, lastHeartbeatAt: null, lastSeenAt: timestamp,
  }
  const frames: { deviceId: string; frame: DeviceGatewayFrame }[] = []
  const failDelivery = new Set<string>()
  const gateway: DeviceNodeGateway = {
    ...createDeviceNodeGateway({ now }),
    listConnectedDevices: () => devices,
    listKnownDevices: () => [offline],
    async sendToDevice(deviceId, frame) {
      frames.push({ deviceId, frame })
      return !failDelivery.has(deviceId) && devices.some(device => device.deviceId === deviceId)
    },
  }
  function updateCommands() {
    return frames.flatMap(({ deviceId, frame }) => frame.type === 'update_command' ? [{ deviceId, frame }] : [])
  }
  return { gateway, frames, failDelivery, updateCommands }
}

async function releaseFixture(t: TestContext) {
  const releaseDir = await mkdtemp(join(tmpdir(), 'shiloh-node-release-'))
  const manifestPath = join(releaseDir, 'node-release-manifest.json')
  const tarballFile = 'node-release.tar.gz'
  const tarballPath = join(releaseDir, tarballFile)
  t.after(async () => {
    await rm(manifestPath, { force: true })
    await rm(tarballPath, { force: true })
    await rmdir(releaseDir)
  })
  const bytes = gzipSync('Phase 6B node release fixture')
  const manifest: NodeReleaseManifest = {
    schema: 1, releaseId: 'release-2.0.0', version: '2.0.0', commit: '0123456789abcdef', createdAt: timestamp,
    tarballFile, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, files: {},
  }
  await writeFile(tarballPath, bytes)
  await writeFile(manifestPath, JSON.stringify(manifest))
  return { releaseDir, manifestPath, tarballPath, bytes, manifest }
}

async function listen(t: TestContext, server: Server): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return address.port
}

function httpRequest(port: number, path: string, token?: string, method = 'GET'): Promise<{
  status: number | undefined; headers: IncomingHttpHeaders; bytes: Buffer
}> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method, path, signal: AbortSignal.timeout(5000),
      ...(token === undefined ? {} : { headers: { 'x-shiloh-ota-token': token } }),
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

test('OTA validates and reloads manifests and tolerates absent release files', async t => {
  const { gateway } = gatewayFixture()
  const { releaseDir, manifestPath, tarballPath, manifest, bytes } = await releaseFixture(t)
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir })
  assert.equal(createDeviceOtaService({ gateway, agentId }).getLatestRelease(), null)
  assert.equal(createDeviceOtaService({ gateway, agentId, releaseDir: join(releaseDir, 'missing') }).getLatestRelease(), null)
  assert.deepEqual(ota.getLatestRelease(), manifest)

  for (const invalid of [
    { schema: 2 }, { releaseId: 'two/releases' }, { releaseId: '..' }, { releaseId: 'x'.repeat(65) },
    { version: ' ' }, { version: 200 }, { sha256: 'g'.repeat(64) }, { tarballFile: '../outside.tar.gz' },
    { tarballFile: '..\\outside.tar.gz' }, { tarballFile: 'node..tar.gz' }, { tarballFile: 'missing.tar.gz' },
    { sizeBytes: manifest.sizeBytes + 1 }, { sizeBytes: 1.5 },
  ]) {
    await writeFile(manifestPath, JSON.stringify({ ...manifest, ...invalid }))
    assert.equal(ota.getLatestRelease(), null, JSON.stringify(invalid))
  }
  await writeFile(manifestPath, '{')
  assert.equal(ota.getLatestRelease(), null)
  await unlink(manifestPath)
  assert.equal(ota.getLatestRelease(), null)
  await assert.rejects(ota.triggerUpdate({ ownerUserId, confirmed: true, allOutdated: true }), /no_release_available/u)
  await writeFile(manifestPath, JSON.stringify(manifest))
  await unlink(tarballPath)
  assert.equal(ota.getLatestRelease(), null)
  await writeFile(tarballPath, bytes)
  assert.deepEqual(ota.getLatestRelease(), manifest)
})

test('OTA requires confirmation and selects explicit devices or outdated Owner devices', async t => {
  const { gateway, updateCommands } = gatewayFixture()
  const { releaseDir, manifest } = await releaseFixture(t)
  const eventBus = createJarvisEventBus({ now })
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, eventBus, now })
  await assert.rejects(ota.triggerUpdate({ ownerUserId, confirmed: false, deviceIds: [sourceDeviceId] }), /confirmation_required/u)
  await assert.rejects(ota.triggerUpdate({ ownerUserId, confirmed: true }), /no_target_devices/u)
  assert.equal(updateCommands().length, 0)

  const single = await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId, foreignDeviceId, offlineDeviceId, sourceDeviceId] })
  assert.deepEqual(single.dispatched.map(record => record.deviceId), [sourceDeviceId])
  assert.deepEqual(single.skipped, [foreignDeviceId, offlineDeviceId].map(deviceId => ({ deviceId, reason: 'offline_or_not_found' })))
  const command = updateCommands()[0]?.frame
  assert.ok(command)
  assert.match(command.otaToken, /^[a-f0-9]{64}$/u)
  assert.deepEqual(command, {
    type: 'update_command', updateId: single.dispatched[0]?.updateId, targetVersion: manifest.version,
    releaseId: manifest.releaseId, sha256: manifest.sha256, downloadPath: `/ws/devices/ota/${manifest.releaseId}`,
    otaToken: command.otaToken, sizeBytes: manifest.sizeBytes,
  })
  assert.deepEqual(ota.listUpdates({ ownerUserId }), single.dispatched)
  assert.equal(single.dispatched[0]?.status, 'queued')
  assert.equal(JSON.stringify(single).includes(command.otaToken), false)

  const batch = await ota.triggerUpdate({ ownerUserId, confirmed: true, allOutdated: true })
  assert.deepEqual(batch.dispatched.map(record => record.deviceId), [sourceDeviceId, targetDeviceId])
  assert.deepEqual(batch.skipped, [{ deviceId: currentDeviceId, reason: 'already_up_to_date' }])
  assert.deepEqual(updateCommands().map(entry => entry.deviceId), [sourceDeviceId, sourceDeviceId, targetDeviceId])
  assert.equal(new Set(updateCommands().map(entry => entry.frame.otaToken)).size, 3)
  const latest = eventBus.listRecent({ limit: 1 })[0]
  assert.equal(latest?.trustDomain, 'owner')
  assert.equal(latest?.severity, 'info')
  assert.equal(latest?.payload.dispatched, 2)
})

test('OTA records a failed dispatch and revokes its download grant', async t => {
  const { gateway, failDelivery, updateCommands } = gatewayFixture()
  const { releaseDir } = await releaseFixture(t)
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, now, downloadPathPrefix: '/node-downloads/' })
  failDelivery.add(targetDeviceId)
  const result = await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [targetDeviceId] })
  assert.deepEqual(result.dispatched, [])
  assert.deepEqual(result.skipped, [{ deviceId: targetDeviceId, reason: 'send_failed' }])
  assert.equal(ota.listUpdates()[0]?.status, 'failed')
  assert.equal(ota.listUpdates()[0]?.detail, 'send_failed')
  const command = updateCommands()[0]?.frame
  assert.ok(command)
  assert.equal(command.downloadPath, `/node-downloads/${result.releaseId}`)

  const server = createServer(async (req, res) => {
    if (!await ota.handleDownloadRequest(req, res)) res.end('fallback')
  })
  const port = await listen(t, server)
  assert.equal((await httpRequest(port, command.downloadPath, command.otaToken)).status, 401)
  assert.equal((await httpRequest(port, '/node-downloads-other/release')).bytes.toString(), 'fallback')
})

test('OTA ignores spoofed statuses and publishes Owner events once for terminal updates', async t => {
  const { gateway, updateCommands } = gatewayFixture()
  const { releaseDir, manifest } = await releaseFixture(t)
  const eventBus = createJarvisEventBus({ now })
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, eventBus, now })
  const update = (await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId] })).dispatched[0]
  assert.ok(update)
  const command = updateCommands()[0]?.frame
  assert.ok(command)
  const server = createServer()
  t.after(ota.attachHttpDownloadRoute(server))
  const port = await listen(t, server)
  const status = { updateId: update.updateId, version: manifest.version, ts: timestamp }
  ota.handleUpdateStatus(targetDeviceId, { ...status, phase: 'succeeded' })
  ota.handleUpdateStatus(sourceDeviceId, { ...status, updateId: 'unknown', phase: 'failed' })
  assert.equal(ota.listUpdates()[0]?.status, 'queued')
  assert.equal(eventBus.getStats().published, 1)
  assert.equal((await httpRequest(port, command.downloadPath, command.otaToken)).status, 200)

  for (const phase of ['downloading', 'verifying', 'applying', 'restarting', 'succeeded'] as const) {
    ota.handleUpdateStatus(sourceDeviceId, { ...status, phase })
    assert.equal(ota.listUpdates()[0]?.status, phase)
  }
  ota.handleUpdateStatus(sourceDeviceId, { ...status, phase: 'failed' })
  assert.equal(ota.listUpdates()[0]?.status, 'succeeded')
  assert.equal((await httpRequest(port, command.downloadPath, command.otaToken)).status, 401)
  const successEvent = eventBus.listRecent({ limit: 1 })[0]
  assert.equal(successEvent?.trustDomain, 'owner')
  assert.equal(successEvent?.severity, 'info')
  assert.equal(successEvent?.payload.updateId, update.updateId)
  assert.equal(eventBus.getStats().published, 2)

  for (const phase of ['rolled_back', 'failed'] as const) {
    const attempt = (await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [targetDeviceId] })).dispatched[0]
    assert.ok(attempt)
    ota.handleUpdateStatus(targetDeviceId, { ...status, updateId: attempt.updateId, phase, detail: 'Update did not finish' })
    const stored = ota.listUpdates({ deviceId: targetDeviceId, limit: 1 })[0]
    assert.equal(stored?.status, phase)
    assert.equal(stored?.detail, 'Update did not finish')
    const warning = eventBus.listRecent({ limit: 1 })[0]
    assert.equal(warning?.severity, 'warn')
    assert.equal(warning?.trustDomain, 'owner')
    assert.equal(warning?.payload.status, phase)
  }
})

test('OTA validates the stale update timeout', () => {
  const { gateway } = gatewayFixture()
  for (const staleUpdateTimeoutMs of [0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createDeviceOtaService({ gateway, agentId, staleUpdateTimeoutMs }), /Invalid OTA stale update timeout/u)
  }
})

test('listing OTA updates expires a queued update once it exceeds the token TTL', async t => {
  const { gateway } = gatewayFixture()
  const { releaseDir } = await releaseFixture(t)
  const tokenTtlMs = 100
  let clock = timestamp
  const eventBus = createJarvisEventBus({ now: () => clock })
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, eventBus, tokenTtlMs, now: () => clock })
  const { dispatched: [update] } = await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId] })
  assert.ok(update)

  clock += tokenTtlMs
  assert.deepEqual(ota.listUpdates({ ownerUserId }), [update])
  clock++
  const failed = { ...update, status: 'failed', detail: 'update_timeout', updatedAt: clock }
  assert.deepEqual(ota.listUpdates({ ownerUserId, limit: 1 }), [failed])
  assert.deepEqual(ota.listUpdates({ ownerUserId }), [failed])
  assert.equal(eventBus.getStats().published, 2)
  const warning = eventBus.listRecent({ limit: 1 })[0]
  assert.equal(warning?.category, 'device_alert')
  assert.equal(warning?.severity, 'warn')
  assert.equal(warning?.payload.updateId, update.updateId)
  assert.equal(warning?.payload.detail, 'update_timeout')
})

test('listing OTA updates expires a stalled download and revokes its remaining grant', async t => {
  const { gateway, updateCommands } = gatewayFixture()
  const { releaseDir } = await releaseFixture(t)
  let clock = timestamp
  const staleUpdateTimeoutMs = 150
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, staleUpdateTimeoutMs, tokenTtlMs: 500, now: () => clock })
  const { dispatched: [update] } = await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId] })
  const command = updateCommands()[0]?.frame
  assert.ok(update && command)
  clock += 50
  ota.handleUpdateStatus(sourceDeviceId, { updateId: update.updateId, version: command.targetVersion, phase: 'downloading', ts: clock })
  const server = createServer()
  t.after(ota.attachHttpDownloadRoute(server))
  const port = await listen(t, server)

  clock += staleUpdateTimeoutMs
  assert.equal(ota.listUpdates()[0]?.status, 'downloading')
  assert.equal((await httpRequest(port, command.downloadPath, command.otaToken)).status, 200)
  clock++
  assert.deepEqual(ota.listUpdates(), [{ ...update, status: 'failed', detail: 'update_timeout', updatedAt: clock }])
  assert.equal((await httpRequest(port, command.downloadPath, command.otaToken)).status, 401)
})

test('OTA expires overdue restarts during dispatch and status handling while accepting timely receipts', async t => {
  const { gateway } = gatewayFixture()
  const { releaseDir, manifest } = await releaseFixture(t)
  let clock = timestamp
  const staleUpdateTimeoutMs = 500
  const eventBus = createJarvisEventBus({ now: () => clock })
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, eventBus, staleUpdateTimeoutMs, tokenTtlMs: 100, now: () => clock })
  const request = { ownerUserId, confirmed: true, deviceIds: [sourceDeviceId, targetDeviceId] }
  const { dispatched: [overdue, timely] } = await ota.triggerUpdate(request)
  assert.ok(overdue && timely)
  for (const update of [overdue, timely]) {
    ota.handleUpdateStatus(update.deviceId, { updateId: update.updateId, version: manifest.version, phase: 'restarting', ts: clock })
  }

  clock += staleUpdateTimeoutMs
  ota.handleUpdateStatus(timely.deviceId, { updateId: timely.updateId, version: manifest.version, phase: 'succeeded', ts: clock })
  assert.equal(ota.listUpdates({ deviceId: timely.deviceId })[0]?.status, 'succeeded')
  assert.equal(ota.listUpdates({ deviceId: overdue.deviceId })[0]?.status, 'restarting')

  clock++
  const { dispatched: [retry] } = await ota.triggerUpdate({ ...request, deviceIds: [overdue.deviceId] })
  assert.ok(retry)
  const warning = eventBus.listRecent().find(event => event.payload.updateId === overdue.updateId)
  assert.equal(warning?.severity, 'warn')
  assert.equal(warning?.occurredAt, clock)
  assert.deepEqual(ota.listUpdates({ deviceId: overdue.deviceId }), [
    retry, { ...overdue, status: 'failed', detail: 'update_timeout', updatedAt: clock },
  ])

  ota.handleUpdateStatus(retry.deviceId, { updateId: retry.updateId, version: manifest.version, phase: 'restarting', ts: clock })
  clock += staleUpdateTimeoutMs + 1
  ota.handleUpdateStatus(retry.deviceId, { updateId: retry.updateId, version: manifest.version, phase: 'succeeded', ts: clock })
  assert.deepEqual(ota.listUpdates({ deviceId: retry.deviceId, limit: 1 }), [
    { ...retry, status: 'failed', detail: 'update_timeout', updatedAt: clock },
  ])
})

test('the OTA HTTP route serves verified gzip twice and isolates matching requests from console listeners', async t => {
  const { gateway, updateCommands } = gatewayFixture()
  const { releaseDir, manifest, bytes } = await releaseFixture(t)
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, now })
  await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId] })
  const command = updateCommands()[0]?.frame
  assert.ok(command)
  let consoleRequests = 0
  let laterListenerCalls = 0
  const server = createServer((_req, res) => {
    consoleRequests++
    res.end('console response')
  })
  const originalEmit = server.emit
  const detach = ota.attachHttpDownloadRoute(server)
  server.on('request', () => { laterListenerCalls++ })
  const port = await listen(t, server)
  const path = command.downloadPath
  for (const result of [
    await httpRequest(port, path), await httpRequest(port, path, '0'.repeat(64)),
    await httpRequest(port, '/ws/devices/ota/other-release', command.otaToken),
  ]) {
    assert.equal(result.status, 401)
    assert.equal(result.headers['cache-control'], 'no-store')
  }
  for (const invalid of ['..', '../release', '%2e%2e', '%252e%252e', 'a%2Fb', 'a%5Cb', 'a%00', '%72elease-2.0.0']) {
    assert.equal((await httpRequest(port, `/ws/devices/ota/${invalid}`, command.otaToken)).status, 400, invalid)
  }

  const downloads = await Promise.all(Array.from({ length: 3 }, () => httpRequest(port, path, command.otaToken)))
  assert.deepEqual(downloads.map(result => result.status).sort(), [200, 200, 401])
  for (const result of downloads.filter(result => result.status === 200)) {
    assert.equal(result.headers['content-type'], 'application/gzip')
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.headers['x-shiloh-sha256'], manifest.sha256)
    assert.equal(result.headers['content-length'], String(manifest.sizeBytes))
    assert.deepEqual(result.bytes, bytes)
  }
  assert.equal((await httpRequest(port, path, command.otaToken)).status, 401)
  assert.equal(consoleRequests, 0)
  assert.equal(laterListenerCalls, 0)

  assert.equal((await httpRequest(port, '/api/normal')).bytes.toString(), 'console response')
  assert.equal((await httpRequest(port, path, command.otaToken, 'POST')).bytes.toString(), 'console response')
  detach()
  assert.equal(server.emit, originalEmit)
  assert.equal((await httpRequest(port, path)).bytes.toString(), 'console response')
  assert.equal(consoleRequests, 3)
  assert.equal(laterListenerCalls, 3)
})

test('OTA rejects same-size tarball tampering and expired download tokens', async t => {
  const { gateway, updateCommands } = gatewayFixture()
  const { releaseDir, tarballPath, bytes } = await releaseFixture(t)
  let clock = timestamp
  const ota = createDeviceOtaService({ gateway, agentId, releaseDir, now: () => clock, tokenTtlMs: 100 })
  const update = await ota.triggerUpdate({ ownerUserId, confirmed: true, deviceIds: [sourceDeviceId], now: timestamp - 1000 })
  assert.equal(update.dispatched[0]?.createdAt, timestamp - 1000)
  const command = updateCommands()[0]?.frame
  assert.ok(command)
  const server = createServer()
  t.after(ota.attachHttpDownloadRoute(server))
  const port = await listen(t, server)
  await writeFile(tarballPath, Buffer.alloc(bytes.length))
  const invalid = await httpRequest(port, command.downloadPath, command.otaToken)
  assert.equal(invalid.status, 503)
  assert.equal(invalid.bytes.length, 0)
  await writeFile(tarballPath, bytes)
  assert.deepEqual((await httpRequest(port, command.downloadPath, command.otaToken)).bytes, bytes)
  clock += 100
  const expired = await httpRequest(port, command.downloadPath, command.otaToken)
  assert.equal(expired.status, 401)
  assert.equal(expired.headers['cache-control'], 'no-store')
})

interface TurnScenario {
  readonly deltas?: readonly string[]
  readonly approval?: boolean
  readonly failure?: 'event' | 'exception'
}

function kernelFixture(...scenarios: TurnScenario[]) {
  const calls: KernelTurnInput[] = []
  const kernel: AgentKernel = {
    async *streamTurn(input) {
      const scenario = scenarios[calls.length] ?? { deltas: ['Turn complete.'] }
      calls.push(input)
      if (scenario.failure === 'exception') throw new Error('fixture kernel failure')
      for (const delta of scenario.deltas ?? []) yield { type: 'text_delta', delta }
      if (scenario.approval) yield {
        type: 'approval_required', callId: 'call-1', commitmentId: 'commitment-1', toolName: 'device_operation',
        riskTier: 'L2_CONFIRM_REQUIRED', summary: 'Confirm the task',
      }
      if (scenario.failure === 'event') yield { type: 'error', code: 'turn_failed', message: 'Fixture failure' }
      const result: KernelTurnResult = {
        turnId: input.turnId, status: scenario.failure ? 'failed' : 'completed',
        classification: {
          mode: 'owner_direct', intent: input.forcedIntent ?? 'question', taskFirst: Boolean(input.forcedIntent),
          requiresParticipationPreCheck: false, reason: 'Fixture',
        },
        replyText: (scenario.deltas ?? []).join(''), rounds: 1, toolCallsExecuted: 0,
        pendingApprovals: [], suppressedPersonaExtensions: [], activePersonaExtensions: [],
      }
      yield { type: 'turn_complete', result }
      return result
    },
    runTurn: () => assert.fail('Expected a streamed Owner turn'),
    approvePendingAction: () => assert.fail('Expected the Owner to approve pending actions'),
  }
  return { kernel, calls }
}

const taskInput = { ownerUserId, sourceDeviceId, targetDeviceId, title: 'Check status', instruction: 'Report device status' }

test('a completed model turn without a device receipt leaves the cross-device task unknown', async () => {
  const { gateway, frames } = gatewayFixture()
  const { kernel, calls } = kernelFixture({ deltas: ['Device is ', 'ready.'] })
  const eventBus = createJarvisEventBus({ now })
  const states: CrossDeviceTaskStatus[] = []
  const records = new Map<string, CrossDeviceTaskRecord>()
  const taskStore: CrossDeviceTaskStore = {
    create(record) {
      states.push(record.status)
      records.set(record.taskId, record)
    },
    updateStatus(taskId, status, resultSummary, updatedAt) {
      const record = records.get(taskId)
      assert.ok(record)
      states.push(status)
      records.set(taskId, { ...record, status, updatedAt, ...(resultSummary === undefined ? {} : { resultSummary }) })
      return true
    },
    get: taskId => records.get(taskId) ?? null,
    list: () => [...records.values()],
  }
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, taskStore, eventBus, now })
  const task = await orchestrator.submitTask({ ...taskInput, taskId: 'status-task' })
  assert.deepEqual(states, ['queued', 'running', 'unknown'])
  assert.deepEqual(taskStore.get(task.taskId), task)
  assert.equal(task.status, 'unknown')
  assert.equal(calls[0]?.targetDeviceId, targetDeviceId)
  assert.equal(calls[0]?.taskId, task.taskId)
  assert.equal(task.resultSummary, '会话已结束，外部执行结果待核实，请勿重复派发。')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]?.scope, { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: `device:${sourceDeviceId}` })
  assert.equal(calls[0]?.senderId, ownerUserId)
  assert.equal(calls[0]?.text, `[跨设备任务 #${task.taskId}] 来源设备: ${sourceDeviceId} -> 目标设备: ${targetDeviceId}\n标题: Check status\n指令: Report device status`)
  const source = frames.filter(entry => entry.deviceId === sourceDeviceId).map(entry => entry.frame)
  const target = frames.filter(entry => entry.deviceId === targetDeviceId).map(entry => entry.frame)
  assert.deepEqual(source.map(frame => frame.type), ['task_progress', 'task_progress', 'presence_hint', 'task_progress', 'ui_notify', 'presence_hint'])
  assert.deepEqual(source.flatMap(frame => frame.type === 'task_progress' ? [frame.status] : []), ['queued', 'running', 'running'])
  assert.deepEqual(target.flatMap(frame => frame.type === 'task_progress' ? [frame.status] : []), ['queued', 'running'])
  assert.deepEqual(source.flatMap(frame => frame.type === 'presence_hint' ? [frame.state] : []), ['working', 'idle'])
  assert.deepEqual(source.flatMap(frame => frame.type === 'ui_notify' ? [frame.message] : []), [task.resultSummary])
  const event = eventBus.listRecent({ limit: 1 })[0]
  assert.equal(event?.trustDomain, 'owner')
  assert.equal(event?.payload.status, 'unknown')
})

test('cross-device tasks preserve approval requests and record kernel failures', async () => {
  const { gateway, frames } = gatewayFixture()
  const { kernel } = kernelFixture({ approval: true }, { failure: 'event' }, { failure: 'exception' })
  const eventBus = createJarvisEventBus({ now })
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, eventBus, now })
  const pending = await orchestrator.submitTask(taskInput)
  assert.equal(pending.status, 'awaiting_approval')
  assert.equal(pending.resultSummary, 'Confirm the task')
  const failureFromEvent = await orchestrator.submitTask(taskInput)
  const failureFromException = await orchestrator.submitTask(taskInput)
  assert.equal(failureFromEvent.status, 'failed')
  assert.equal(failureFromException.status, 'failed')
  assert.deepEqual(orchestrator.listTasks({ deviceId: targetDeviceId }).map(task => task.status), ['failed', 'failed', 'awaiting_approval'])
  const source = frames.filter(entry => entry.deviceId === sourceDeviceId).map(entry => entry.frame)
  assert.deepEqual(source.flatMap(frame => frame.type === 'ui_notify' ? [frame.severity] : []), ['info', 'warn', 'warn'])
  assert.deepEqual(source.flatMap(frame => frame.type === 'presence_hint' ? [frame.state] : []), ['working', 'idle', 'working', 'idle', 'working', 'idle'])
  assert.deepEqual(eventBus.listRecent().map(event => event.severity), ['warn', 'warn', 'info'])
})

test('an interrupted device explanation uses the saved approval summary instead of partial text', async () => {
  const { gateway, frames } = gatewayFixture()
  const { kernel } = kernelFixture({ approval: true, deltas: ['The operation is '], failure: 'event' })
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, now })
  const outcome = await orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'approval-interrupted', sessionId: 'default', prompt: 'Check status',
  })
  assert.equal(outcome.reply, 'Confirm the task')
  const reply = frames.find(({ frame }) => frame.type === 'client_reply')?.frame
  assert.ok(reply?.type === 'client_reply')
  assert.equal(reply.status, 'awaiting_approval')
  assert.equal(reply.pendingApprovals?.[0]?.id, 'commitment-1')
  assert.equal(frames.some(({ frame }) => frame.type === 'client_stream_delta'), false)
})

test('cross-device task validation enforces ownership and identical task IDs do not rerun work', async () => {
  const { gateway } = gatewayFixture()
  const { kernel, calls } = kernelFixture()
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, now })
  await assert.rejects(orchestrator.submitTask({ ...taskInput, ownerUserId: otherOwner }), /forbidden/u)
  for (const targetDeviceId of [foreignDeviceId, 'unknown-device']) {
    await assert.rejects(orchestrator.submitTask({ ...taskInput, targetDeviceId }), /target_device_not_found/u)
  }
  for (const invalid of [{ title: 'x'.repeat(161) }, { instruction: 'x'.repeat(8001) }, { sourceDeviceId: 'invalid/id' }, { targetDeviceId: '' }]) {
    await assert.rejects(orchestrator.submitTask({ ...taskInput, ...invalid }), TypeError)
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(orchestrator.listTasks(), [])

  const forHub = { ...taskInput, targetDeviceId: 'hub', taskId: 'repeat-task' }
  const [completed, duplicate] = await Promise.all([orchestrator.submitTask(forHub), orchestrator.submitTask(forHub)])
  assert.equal(completed.status, 'unknown')
  assert.equal(duplicate.taskId, completed.taskId)
  assert.equal(calls.length, 1)
  await assert.rejects(orchestrator.submitTask({ ...forHub, title: 'Other task' }), /task_id_conflict/u)
  const offline = await orchestrator.submitTask({ ...taskInput, targetDeviceId: offlineDeviceId })
  assert.equal(offline.targetDeviceId, offlineDeviceId)
  assert.equal(offline.status, 'failed')
  assert.match(offline.resultSummary ?? '', /离线/u)
  assert.equal(calls.length, 1)
  const prompt = await orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'offline-request', targetDeviceId: offlineDeviceId, prompt: 'Check device',
  })
  assert.match(prompt.reply, /离线/u)
  assert.equal(calls.length, 1)
})

test('device client prompts route to device chat, web sessions, or cross-device tasks', async () => {
  const { gateway, frames } = gatewayFixture()
  const { kernel, calls } = kernelFixture({ deltas: ['Device reply'] }, { deltas: ['Web reply'] }, { deltas: ['Task reply'] })
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, now })
  await assert.rejects(orchestrator.handleClientPrompt(foreignDeviceId, { requestId: 'foreign-prompt', prompt: 'Hello' }), /device_not_found/u)
  assert.deepEqual(await orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'direct-prompt', targetDeviceId: sourceDeviceId, prompt: 'Hello',
  }), { reply: 'Device reply' })
  assert.deepEqual(await orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'session-prompt', sessionId: 'existing-session', prompt: 'Continue the chat',
  }), { reply: 'Web reply' })
  const targeted = await orchestrator.handleClientPrompt(sourceDeviceId, { requestId: 'targeted-prompt', targetDeviceId, prompt: 'Check the PC' })
  assert.match(targeted.reply, /待核实/u)
  assert.deepEqual(await orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'targeted-prompt', targetDeviceId, prompt: 'Check the PC',
  }), targeted)
  await assert.rejects(orchestrator.handleClientPrompt(sourceDeviceId, {
    requestId: 'targeted-prompt', targetDeviceId, prompt: 'Change the request',
  }), /task_id_conflict/u)
  assert.equal(calls.length, 3)
  assert.equal(calls[0]?.scope.scopeId, `device:${sourceDeviceId}`)
  assert.equal(calls[0]?.text, 'Hello')
  assert.equal(calls[1]?.scope.scopeId, 'web:existing-session')
  assert.equal(calls[2]?.scope.scopeId, `device:${sourceDeviceId}`)
  assert.ok(calls[2]?.text.includes(`目标设备: ${targetDeviceId}`))
  assert.equal(calls[0]?.targetDeviceId, sourceDeviceId)
  assert.equal(calls[2]?.targetDeviceId, targetDeviceId)
  const task = orchestrator.listTasks({ deviceId: targetDeviceId })[0]
  assert.ok(task)
  assert.equal(targeted.taskId, task.taskId)
  assert.equal(task.instruction, 'Check the PC')
  const source = frames.filter(entry => entry.deviceId === sourceDeviceId).map(entry => entry.frame)
  assert.deepEqual(source.flatMap(frame => frame.type === 'presence_hint' ? [frame.state] : []), ['thinking', 'idle', 'thinking', 'idle', 'working', 'idle'])
  assert.deepEqual(source.flatMap(frame => frame.type === 'ui_notify' ? [frame.message] : []), ['Device reply', 'Web reply', targeted.reply])
})

async function consoleFixture(t: TestContext, ports: Phase6BConsoleServicePorts) {
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: null, tokenWorks: true, via: 'token' } },
    async authenticate(credentials) {
      return credentials.token === consoleToken ? { id: 'console-owner', username: 'Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent: () => true,
  }
  const services = createStandalonePhase6BConsoleServices(ports)
  assert.equal(services.length, 6)
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth, services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    allowsResponse: (_body, contentType) => contentType === 'application/json',
  })
  t.after(() => app.close())
  const { port } = await app.listen()
  return async (path: string, body?: object, authenticated = true) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/jarvis/devices${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { ...(authenticated ? { 'x-console-token': consoleToken } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
}

test('all six Phase 6B console operations work through the authenticated HTTP server', async t => {
  const { gateway, frames, updateCommands } = gatewayFixture()
  const { releaseDir, manifest } = await releaseFixture(t)
  const { kernel } = kernelFixture()
  const otaService = createDeviceOtaService({ gateway, agentId, releaseDir, now })
  const orchestrator = createCrossDeviceOrchestrator({ agentId, ownerUserId, kernel, gateway, now })
  const consoleRequest = await consoleFixture(t, { ownerUserId, otaService, orchestrator, gateway })
  assert.deepEqual(await consoleRequest('/releases/latest'), { status: 200, body: { available: true, release: manifest } })
  assert.deepEqual(await consoleRequest('/releases/latest', undefined, false), { status: 401, body: { error: 'unauthorized' } })
  for (const body of [{ confirmed: false, allOutdated: true }, { confirmed: true, deviceIds: [1] }, { confirmed: true, allOutdated: 'true' }]) {
    assert.deepEqual(await consoleRequest('/update', body), { status: 400, body: { error: 'invalid_request' } })
  }
  assert.equal(updateCommands().length, 0)

  const update = await consoleRequest('/update', { confirmed: true, deviceIds: [targetDeviceId] })
  assert.equal(update.status, 200)
  assert.equal(update.body.ok, true)
  assert.equal(update.body.releaseId, manifest.releaseId)
  assert.equal(update.body.dispatched[0].deviceId, targetDeviceId)
  assert.equal((await consoleRequest('/update', { confirmed: true, allOutdated: true })).status, 200)
  await otaService.triggerUpdate({ ownerUserId: otherOwner, confirmed: true, deviceIds: [foreignDeviceId] })
  const ownerUpdates = await consoleRequest(`/updates?deviceId=${targetDeviceId}&limit=1`)
  assert.equal(ownerUpdates.status, 200)
  assert.equal(ownerUpdates.body.available, true)
  assert.deepEqual(ownerUpdates.body.updates, otaService.listUpdates({ ownerUserId, deviceId: targetDeviceId, limit: 1 }))
  assert.deepEqual((await consoleRequest(`/updates?deviceId=${foreignDeviceId}`)).body.updates, [])

  const submitted = await consoleRequest('/tasks', { targetDeviceId, title: 'Check device', instruction: 'Report status' })
  assert.equal(submitted.status, 200)
  assert.equal(submitted.body.ok, true)
  assert.equal(submitted.body.task.status, 'unknown')
  assert.equal(submitted.body.task.sourceDeviceId, 'web-console')
  const next = await consoleRequest('/tasks', { targetDeviceId, sourceDeviceId, title: 'Check again', instruction: 'Report status again' })
  assert.equal(next.status, 200)
  assert.deepEqual(await consoleRequest(`/tasks?deviceId=${targetDeviceId}&limit=1`), {
    status: 200, body: { available: true, tasks: [next.body.task] },
  })
  assert.deepEqual((await consoleRequest('/tasks?deviceId=web-console')).body.tasks, [submitted.body.task])
  assert.deepEqual(await consoleRequest('/tasks?limit=1.5'), { status: 400, body: { error: 'invalid_request' } })
  assert.deepEqual(await consoleRequest('/tasks', { targetDeviceId: foreignDeviceId, title: 'Check device', instruction: 'Report status' }), {
    status: 404, body: { error: 'not_found' },
  })

  const notification = { title: 'Console notice', message: 'The task is ready', severity: 'warn', mood: 'busy', ttlMs: 3000 }
  assert.deepEqual(await consoleRequest(`/${targetDeviceId}/notify`, notification), { status: 200, body: { ok: true, delivered: true } })
  const sent = frames.at(-1)
  assert.equal(sent?.deviceId, targetDeviceId)
  assert.ok(sent?.frame.type === 'ui_notify')
  assert.deepEqual(sent.frame, { type: 'ui_notify', notificationId: sent.frame.notificationId, ...notification })
  assert.deepEqual(await consoleRequest(`/${offlineDeviceId}/notify`, { title: 'Test', message: 'Offline notification' }), {
    status: 200, body: { ok: true, delivered: false },
  })
  assert.deepEqual(await consoleRequest(`/${foreignDeviceId}/notify`, notification), { status: 404, body: { error: 'not_found' } })
  assert.deepEqual(await consoleRequest(`/${targetDeviceId}/notify`, { ...notification, ttlMs: -1 }), { status: 400, body: { error: 'invalid_request' } })
})

test('Phase 6B console reads report unavailable ports and mutations return unavailable', async t => {
  const consoleRequest = await consoleFixture(t, { ownerUserId })
  assert.deepEqual(await consoleRequest('/releases/latest'), { status: 200, body: { available: false, release: null } })
  assert.deepEqual(await consoleRequest('/updates'), { status: 200, body: { available: false, updates: [] } })
  assert.deepEqual(await consoleRequest('/tasks'), { status: 200, body: { available: false, tasks: [] } })
  const unavailable = { status: 503, body: { error: 'unavailable' } }
  assert.deepEqual(await consoleRequest('/update', { confirmed: true, allOutdated: true }), unavailable)
  assert.deepEqual(await consoleRequest('/tasks', { targetDeviceId, title: 'Check device', instruction: 'Report status' }), unavailable)
  assert.deepEqual(await consoleRequest(`/${targetDeviceId}/notify`, { title: 'Notice', message: 'Report status' }), unavailable)
})
