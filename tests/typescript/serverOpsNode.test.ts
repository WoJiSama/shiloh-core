import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { ServerOpsHealthSnapshot, ServerOpsToolName } from '../../packages/core/contracts/serverOpsNode.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  clampJournalLines,
  evaluateServerHealthAlerts,
  parseDfPosixOutput,
  parseDockerPsOutput,
  validateContainerName,
  validateUnitName,
} from '../../packages/core/control-plane/devices/domain/serverOpsPolicy.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createLoopbackDeviceConnector, createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { attachWsSocketToGateway, createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const device = { deviceId: 'nas-01', name: 'Backup NAS', platform: 'nas', ownerUserId: 'owner-01' } as const
const agentId = 'shiloh'
const systemInfo = {
  hostname: 'storage-01', platform: 'linux', uptimeSeconds: 3600, cpuCount: 4,
  loadAvg1m: 1.5, memoryTotalBytes: 8_000, memoryFreeBytes: 4_000,
}
const ownerContext: KernelToolContext = {
  turnId: 'ops-turn',
  scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: device.ownerUserId },
  platform: 'console',
  senderId: device.ownerUserId,
  senderName: 'Owner',
  trustDomain: 'owner',
  taskFirst: true,
  isCurrent: () => true,
  ensureCurrent: async () => {},
}
const diskOutput = [
  'Filesystem 1024-blocks Used Available Capacity Mounted on',
  '/dev/sda1 1000 120 880 12% /',
  '/dev/mapper/array 1000 960 40 96% /mnt/Backup Archive',
  'tmpfs 1000 0 1000 0% /run',
  '',
].join('\n')
const dockerOutput = 'web\trunning\tUp 2 hours (healthy)\tnginx:latest\nworker\texited\tExited (1) 10 minutes ago\tworker:1\n'

function deviceTool(gateway: DeviceNodeGateway, name: ServerOpsToolName) {
  const projected = gateway.projectKernelTools({ ownerUserId: device.ownerUserId })
  const tool = projected.find(tool => tool.name === buildDeviceKernelToolName(device.deviceId, name))
  assert.ok(tool, `Expected projected tool ${name}`)
  return tool
}

function commandFixture() {
  const calls: { command: string; args: readonly string[]; timeoutMs: number }[] = []
  return {
    calls,
    async runCommand(command: string, args: readonly string[], timeoutMs: number) {
      calls.push({ command, args: [...args], timeoutMs })
      let stdout: string
      switch (command) {
        case 'df': stdout = diskOutput; break
        case 'docker': stdout = args[0] === 'ps' ? dockerOutput : 'web\n'; break
        case 'journalctl': stdout = '2026-12-03 started\n'; break
        case 'systemctl': stdout = ''; break
        default: throw new Error('Unexpected test command')
      }
      return { stdout, stderr: '' }
    },
  }
}

test('unit and container names require exact allowlist membership and safe syntax', () => {
  assert.equal(validateUnitName('backup@daily.service', ['backup@daily.service']), 'backup@daily.service')
  assert.equal(validateContainerName('web.1-prod', ['web.1-prod']), 'web.1-prod')
  for (const validate of [validateUnitName, validateContainerName]) {
    assert.throws(() => validate('backup'), /allowlisted/u)
    assert.throws(() => validate('backup', []), /allowlisted/u)
    assert.throws(() => validate('backup', ['other']), /allowlisted/u)
    for (const name of ['with..dots', 'name;other', 'name|other', 'name\n', '../name', 'with spaces', '--flag', 'a'.repeat(65)]) {
      assert.throws(() => validate(name, [name]), /Invalid/u)
    }
  }
  assert.throws(() => validateContainerName('name@other', ['name@other']), /Invalid/u)
})

test('journal line counts default to 40 and respect both limits', () => {
  assert.equal(clampJournalLines(undefined), 40)
  assert.equal(clampJournalLines('20'), 40)
  assert.equal(clampJournalLines(NaN, 10), 10)
  assert.equal(clampJournalLines(12.8), 12)
  assert.equal(clampJournalLines(-9), 1)
  assert.equal(clampJournalLines(180), 100)
  assert.equal(clampJournalLines(999, 500), 200)
})

test('df and Docker parsers preserve mount paths and structured health data', () => {
  assert.deepEqual(parseDfPosixOutput(diskOutput + 'nas:/space export 100 102 -2 102% /mnt/Media Files\r\ninvalid row'), [
    { filesystem: '/dev/sda1', mount: '/', sizeKb: 1000, usedKb: 120, availableKb: 880, usePercent: 12 },
    { filesystem: '/dev/mapper/array', mount: '/mnt/Backup Archive', sizeKb: 1000, usedKb: 960, availableKb: 40, usePercent: 96 },
    { filesystem: 'nas:/space export', mount: '/mnt/Media Files', sizeKb: 100, usedKb: 102, availableKb: -2, usePercent: 102 },
  ])
  assert.deepEqual(parseDockerPsOutput(dockerOutput.replaceAll('\n', '\r\n') + 'invalid row'), [
    { name: 'web', state: 'running', status: 'Up 2 hours (healthy)', image: 'nginx:latest' },
    { name: 'worker', state: 'exited', status: 'Exited (1) 10 minutes ago', image: 'worker:1' },
  ])
})

test('health evaluation applies defaults and overrides with stable Owner-scoped alert keys', () => {
  const [root, archive] = parseDfPosixOutput(diskOutput)
  assert.ok(root && archive)
  const containers = parseDockerPsOutput(dockerOutput)
  const snapshot: ServerOpsHealthSnapshot = {
    ...systemInfo, memoryUsedPercent: 50, disks: [root], containers: containers.slice(0, 1), checkedAt: 100,
  }
  const input = { agentId, deviceId: device.deviceId }
  assert.deepEqual(evaluateServerHealthAlerts({ ...input, snapshot }), [])
  const unhealthy: ServerOpsHealthSnapshot = {
    ...snapshot,
    memoryUsedPercent: 95,
    loadAvg1m: 8,
    disks: [{ ...root, usePercent: 86 }, archive],
    containers: [
      ...containers,
      { name: 'dead', state: 'dead', status: 'Dead' },
      { name: 'db', state: 'running', status: 'Up 1 hour (UNHEALTHY)' },
    ],
  }
  const alerts = evaluateServerHealthAlerts({ ...input, snapshot: unhealthy })
  assert.deepEqual(alerts.map(alert => [alert.dedupeKey, alert.severity]), [
    ['ops:nas-01:disk:/', 'warn'],
    ['ops:nas-01:disk:/mnt/Backup Archive', 'critical'],
    ['ops:nas-01:memory', 'critical'],
    ['ops:nas-01:load', 'warn'],
    ['ops:nas-01:container:worker', 'critical'],
    ['ops:nas-01:container:dead', 'critical'],
    ['ops:nas-01:container:db', 'critical'],
  ])
  for (const alert of alerts) {
    assert.equal(alert.category, 'device_alert')
    assert.equal(alert.trustDomain, 'owner')
    assert.equal(alert.occurredAt, snapshot.checkedAt)
    assert.deepEqual(alert.scope, { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: device.deviceId })
  }
  assert.deepEqual(evaluateServerHealthAlerts({ ...input, snapshot: { ...snapshot, memoryUsedPercent: 88 } })
    .map(alert => [alert.dedupeKey, alert.severity]), [['ops:nas-01:memory', 'warn']])
  assert.deepEqual(evaluateServerHealthAlerts({
    ...input,
    snapshot: { ...unhealthy, containers: [] },
    thresholds: { diskWarnPercent: 90, diskCriticalPercent: 98, memoryWarnPercent: 90, memoryCriticalPercent: 98, loadPerCpuWarn: 3 },
  }).map(alert => [alert.dedupeKey, alert.severity]), [
    ['ops:nas-01:disk:/mnt/Backup Archive', 'warn'],
    ['ops:nas-01:memory', 'warn'],
  ])
})

test('loopback Ops tools project to the Owner and validate monitoring arguments before use', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'phase3-server-ops-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const backups = path.join(root, 'Nightly backups')
  const missing = path.join(root, 'missing')
  const outside = path.join(root, 'outside')
  const alias = path.join(root, 'alias')
  await Promise.all([mkdir(backups), mkdir(outside)])
  await symlink(outside, alias, 'junction')
  const olderFile = path.join(backups, 'old.tar')
  const latestFile = path.join(backups, 'latest.tar')
  await Promise.all([writeFile(olderFile, 'old'), writeFile(latestFile, 'latest'), mkdir(path.join(backups, 'subdir'))])
  await Promise.all([utimes(olderFile, 100, 100), utimes(latestFile, 200, 200)])

  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const { calls, runCommand } = commandFixture()
  const published: JarvisEventInput[] = []
  const node = createServerOpsNode({
    ...device, agentId, token, runCommand, readSystemInfo: () => systemInfo, now: () => 1000,
    onEvent: async alert => { published.push(alert) },
    allowlist: { allowedUnits: ['backup.service'], allowedBackupDirs: [backups, missing, alias], maxJournalLines: 25 },
    connectTransport: createLoopbackDeviceConnector(gateway, device.deviceId),
  })
  t.after(() => node.disconnect())
  assert.equal(node.getStatus().connected, false)
  const connecting = node.connect()
  assert.equal(node.connect(), connecting)
  assert.equal(await connecting, true)
  assert.equal(node.getStatus().connected, true)
  assert.equal(gateway.projectKernelTools({ ownerUserId: device.ownerUserId }).length, 7)
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'other-owner' }), [])

  for (const name of ['system_health', 'disk_usage', 'docker_ps', 'journal_tail', 'backup_status'] as const) {
    assert.equal(deviceTool(gateway, name).riskTier, 'L0_READ')
    assert.equal(deviceTool(gateway, name).readOnly, true)
  }
  for (const name of ['docker_restart', 'service_restart'] as const) {
    assert.equal(deviceTool(gateway, name).riskTier, 'L2_CONFIRM_REQUIRED')
    assert.equal(deviceTool(gateway, name).reversible, false)
  }

  const invoke = (name: ServerOpsToolName, args: Record<string, unknown> = {}) => deviceTool(gateway, name).execute(args, ownerContext)
  const health = await invoke('system_health')
  assert.equal(health.status, 'succeeded')
  assert.deepEqual(JSON.parse(health.content), {
    ...systemInfo, memoryUsedPercent: 50, disks: parseDfPosixOutput(diskOutput),
    containers: parseDockerPsOutput(dockerOutput), checkedAt: 1000,
  })
  assert.deepEqual(published, [])
  assert.deepEqual(JSON.parse((await invoke('disk_usage')).content), parseDfPosixOutput(diskOutput))
  assert.deepEqual(JSON.parse((await invoke('docker_ps')).content), parseDockerPsOutput(dockerOutput))
  assert.deepEqual(calls.slice(0, 2), [
    { command: 'df', args: ['-P', '-k'], timeoutMs: 30_000 },
    { command: 'docker', args: ['ps', '-a', '--format', '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Image}}'], timeoutMs: 30_000 },
  ])

  const journal = await invoke('journal_tail', { unit: 'backup.service', lines: 300 })
  assert.equal(journal.status, 'succeeded')
  assert.deepEqual(JSON.parse(journal.content), { unit: 'backup.service', lines: 25, output: '2026-12-03 started\n' })
  assert.deepEqual(calls.at(-1)?.args, ['-u', 'backup.service', '-n', '25', '--no-pager', '--output=short-iso'])
  const commandCount = calls.length
  const denied = await invoke('journal_tail', { unit: 'sshd.service' })
  assert.equal(denied.status, 'failed')
  assert.match(denied.content, /allowlisted/u)
  assert.equal((await invoke('journal_tail', { unit: 'backup.service', extra: true })).status, 'failed')
  assert.equal(calls.length, commandCount)

  const backup = await invoke('backup_status', { dir: backups })
  assert.equal(backup.status, 'succeeded')
  assert.deepEqual(JSON.parse(backup.content), {
    dir: backups, exists: true, fileCount: 2, latestFile: 'latest.tar', latestMtimeMs: 200_000, latestSizeBytes: 6,
  })
  assert.deepEqual(JSON.parse((await invoke('backup_status', { dir: missing })).content), { dir: missing, exists: false, fileCount: 0 })
  for (const dir of [outside, alias, path.join(backups, 'subdir')]) {
    const result = await invoke('backup_status', { dir })
    assert.equal(result.status, 'failed')
    assert.match(result.content, /allowlisted/u)
  }

  const { snapshot, alerts } = await node.runHealthCheck(2000)
  assert.equal(snapshot.checkedAt, 2000)
  assert.deepEqual(published, alerts)
  assert.deepEqual(alerts.map(alert => [alert.dedupeKey, alert.severity]), [
    ['ops:nas-01:disk:/mnt/Backup Archive', 'critical'],
    ['ops:nas-01:container:worker', 'critical'],
  ])

  node.disconnect()
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.equal(await node.connect(), true)
  assert.equal(gateway.listConnectedDevices().length, 1)
  assert.equal(gateway.revokeDevice(device.deviceId, 'owner_revoked'), true)
  assert.equal(node.getStatus().connected, false)
  assert.equal(await node.connect(), false)
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('Owner approval dispatches only allowlisted restarts through the real kernel and gateway', async t => {
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const { calls, runCommand } = commandFixture()
  const node = createServerOpsNode({
    ...device, agentId, token, runCommand,
    allowlist: { allowedUnits: ['backup.service'], allowedContainers: ['web'] },
    connectTransport: createLoopbackDeviceConnector(gateway, device.deviceId),
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())

  const storage = createSqliteUnifiedStorage({ now: 1000 })
  t.after(() => storage.close())
  let invocation: { name: string; argumentsDelta: string }
  const kernel = createAgentKernel({
    storage,
    modelProvider: {
      async *streamCompletion() {
        yield { type: 'tool_call_delta', index: 0, id: 'restart', ...invocation }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    },
    defaultModel: 'test-model',
    baseSystemPrompt: 'Test server operations.',
    maxToolRounds: 1,
    now: () => 1000,
    toolResolver: () => gateway.projectKernelTools({ ownerUserId: device.ownerUserId }),
  })
  let turnNumber = 0
  async function approveRestart(tool: 'docker_restart' | 'service_restart', args: Record<string, unknown>) {
    invocation = { name: deviceTool(gateway, tool).name, argumentsDelta: JSON.stringify(args) }
    const existingCalls = calls.length
    const turn = await kernel.runTurn({
      turnId: `ops-turn-${++turnNumber}`, platform: ownerContext.platform, scope: ownerContext.scope,
      senderId: ownerContext.senderId, senderName: ownerContext.senderName,
      text: 'Restart the selected service or container.', directlyAddressed: true, occurredAt: 1000,
    })
    assert.equal(turn.status, 'awaiting_approval')
    assert.equal(calls.length, existingCalls)
    assert.equal(turn.pendingApprovals.length, 1)
    const pending = turn.pendingApprovals[0]
    assert.ok(pending)
    return kernel.approvePendingAction(pending.commitmentId, { approvedBy: device.ownerUserId })
  }

  assert.equal((await approveRestart('docker_restart', { name: 'web' })).status, 'executed')
  const rejectedContainer = await approveRestart('docker_restart', { name: 'worker' })
  assert.equal(rejectedContainer.status, 'failed')
  assert.match(rejectedContainer.output ?? '', /allowlisted/u)
  assert.equal((await approveRestart('service_restart', { unit: 'backup.service' })).status, 'executed')
  const rejectedUnit = await approveRestart('service_restart', { unit: 'other.service' })
  assert.equal(rejectedUnit.status, 'failed')
  assert.match(rejectedUnit.output ?? '', /allowlisted/u)
  assert.deepEqual(calls, [
    { command: 'docker', args: ['restart', '--', 'web'], timeoutMs: 30_000 },
    { command: 'systemctl', args: ['restart', '--', 'backup.service'], timeoutMs: 30_000 },
  ])
})

class MockSocket extends EventTarget {
  peer?: MockSocket
  closed = false
  readonly frames: DeviceGatewayFrame[] = []

  send(data: string): void {
    const peer = this.peer
    if (!peer || this.closed) throw new Error('Socket closed')
    try { this.frames.push(JSON.parse(data) as DeviceGatewayFrame) } catch { /* Forward malformed wire data. */ }
    queueMicrotask(() => peer.dispatchEvent(new MessageEvent('message', { data })))
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    const peer = this.peer
    if (peer) peer.closed = true
    queueMicrotask(() => {
      this.dispatchEvent(new CloseEvent('close', { code, reason }))
      peer?.dispatchEvent(new CloseEvent('close', { code, reason }))
    })
  }
}

function pairedSockets(gateway: DeviceNodeGateway) {
  const sockets: { client: MockSocket; server: MockSocket }[] = []
  const WebSocketImpl = class extends MockSocket {
    constructor(_url: string) {
      super()
      const server = new MockSocket()
      this.peer = server
      server.peer = this
      sockets.push({ client: this, server })
      attachWsSocketToGateway({ gateway, socket: server, now: () => 1000 })
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
  } as unknown as typeof WebSocket
  return { sockets, WebSocketImpl, url: 'wss://gateway.example.test/devices' }
}

test('reverse WebSocket authenticates, invokes a real projected tool, handles ping, and disconnects on close', async t => {
  const gateway = createDeviceNodeGateway({ now: () => 1000 })
  const { token } = gateway.issuePairingTicket(device)
  const { sockets, WebSocketImpl, url } = pairedSockets(gateway)
  const node = createServerOpsNode({
    ...device, agentId, token, runCommand: commandFixture().runCommand,
    connectTransport: handlers => createWsDeviceClientTransport({ url, WebSocketImpl, ...handlers }),
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())
  const pair = sockets[0]
  assert.ok(pair)
  assert.equal(pair.client.frames[0]?.type, 'auth_hello')
  assert.equal(pair.server.frames[0]?.type, 'auth_ok')
  const result = await deviceTool(gateway, 'disk_usage').execute({}, ownerContext)
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(JSON.parse(result.content), parseDfPosixOutput(diskOutput))
  assert.equal(pair.server.frames[1]?.type, 'invoke_tool')
  assert.equal(pair.client.frames[1]?.type, 'tool_result')

  pair.server.send(JSON.stringify({ type: 'heartbeat_ping', ts: 10 }))
  await setImmediate()
  assert.deepEqual(pair.client.frames[2], { type: 'heartbeat_pong', ts: 10 })
  pair.client.close()
  await setImmediate()
  assert.equal(node.getStatus().connected, false)
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('WebSocket rejects non-WebSocket URLs, a missing hello, and malformed gateway messages', async () => {
  const gateway = createDeviceNodeGateway()
  const { sockets, WebSocketImpl, url } = pairedSockets(gateway)
  const received: DeviceGatewayFrame[] = []
  const closes: (string | undefined)[] = []
  const handlers = {
    WebSocketImpl,
    onFrame: (frame: DeviceGatewayFrame) => { received.push(frame) },
    onClose: (reason?: string) => { closes.push(reason) },
  }
  await assert.rejects(createWsDeviceClientTransport({ url: 'https://gateway.example.test/', ...handlers }), /WebSocket URL/u)
  assert.equal(sockets.length, 0)

  const connection = await createWsDeviceClientTransport({ url, ...handlers })
  await connection.send({ type: 'heartbeat_pong', ts: 1 })
  await setImmediate()
  assert.deepEqual(closes, ['invalid_device_frame'])

  await createWsDeviceClientTransport({ url, ...handlers })
  const pair = sockets[1]
  assert.ok(pair)
  pair.server.send('{"type":')
  await setImmediate()
  assert.equal(pair.client.closed, true)
  assert.deepEqual(closes, ['invalid_device_frame', 'invalid_gateway_frame'])
  assert.deepEqual(received, [])
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('late socket events from a superseded connection leave its replacement connected', async t => {
  const gateway = createDeviceNodeGateway({ now: () => 1000 })
  const { sockets, WebSocketImpl, url } = pairedSockets(gateway)
  const makeNode = () => createServerOpsNode({
    ...device, agentId, token: gateway.issuePairingTicket(device).token,
    connectTransport: handlers => createWsDeviceClientTransport({ url, WebSocketImpl, ...handlers }),
  })
  const first = makeNode()
  t.after(() => first.disconnect())
  assert.ok(await first.connect())
  const replacement = makeNode()
  t.after(() => replacement.disconnect())
  assert.ok(await replacement.connect())
  await setImmediate()
  assert.equal(first.getStatus().connected, false)
  assert.equal(replacement.getStatus().connected, true)
  assert.equal(gateway.listConnectedDevices().length, 1)

  const activePair = sockets[1]
  assert.ok(activePair)
  activePair.server.dispatchEvent(new Event('error'))
  await setImmediate()
  assert.equal(replacement.getStatus().connected, false)
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('Server Ops CLI prints usage with --help', () => {
  const help = spawnSync(process.execPath, ['scripts/run-server-ops-node.mjs', '--help'], { encoding: 'utf8', timeout: 5000 })
  assert.ifError(help.error)
  assert.equal(help.status, 0, help.stderr)
  for (const text of ['Usage', '--url', '--device-id', '--name', '--platform', '--token-env', '--allowed-units', '--allowed-containers', '--backup-dirs']) {
    assert.ok(help.stdout.includes(text))
  }
})
