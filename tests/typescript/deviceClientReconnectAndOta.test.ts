import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocketServer, type WebSocket as WsSocket } from 'ws'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { NodeReleaseManifest } from '../../packages/core/contracts/deviceOta.js'
import { createDeviceAutoUpdater, deriveHubHttpBaseUrl } from '../../packages/core/control-plane/devices/infrastructure/deviceAutoUpdater.js'
import { loadDeviceCredential, saveDeviceCredential } from '../../packages/core/control-plane/devices/infrastructure/deviceCredentialFile.js'
import type { DeviceClientConnectionOptions } from '../../packages/core/control-plane/devices/infrastructure/deviceClientConnection.js'
import { createPcDesktopNode } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createServerOpsNode, createServerOpsWsConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

const deviceId = 'backup-nas'
const pairingToken = 'fixture-pairing-token'
const sessionToken = 'fixture-session-token'
const otaToken = 'fixture-ota-token'
const rootDir = fileURLToPath(new URL('../../../', import.meta.url))
const pcRunner = path.join(rootDir, 'scripts/run-pc-desktop-node.mjs')
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function temporaryDirectory(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-device-test-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the device')
    await delay(5)
  }
}

test('device credentials round trip through atomic replacement and reject corrupt and mismatched records', async t => {
  const directory = await temporaryDirectory(t)
  const parent = path.join(directory, 'state')
  const file = path.join(parent, 'credentials.json')
  assert.equal(await loadDeviceCredential(file, deviceId), null)
  const first = { deviceId, sessionToken: pairingToken, updatedAt: 100 }
  const second = { deviceId, sessionToken, updatedAt: 200 }
  await saveDeviceCredential(file, first)
  assert.deepEqual(await loadDeviceCredential(file, deviceId), { schema: 1, ...first })

  const [, observed] = await Promise.all([saveDeviceCredential(file, second), loadDeviceCredential(file, deviceId)])
  assert.ok(observed && [first.sessionToken, second.sessionToken].includes(observed.sessionToken))
  assert.deepEqual(await loadDeviceCredential(file, deviceId), { schema: 1, ...second })
  assert.deepEqual(await readdir(parent), ['credentials.json'])
  if (process.platform !== 'win32') {
    assert.equal((await stat(parent)).mode & 0o777, 0o700)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  }
  await assert.rejects(loadDeviceCredential(file, 'another-device'), /ID mismatch/u)
  await writeFile(file, '{bad JSON')
  await assert.rejects(loadDeviceCredential(file, deviceId), /Invalid device credential/u)
})

test('credential reads and writes reject symbolic links', async t => {
  const directory = await temporaryDirectory(t)
  const target = path.join(directory, 'target.json')
  const link = path.join(directory, 'credentials.json')
  const record = { deviceId, sessionToken }
  await saveDeviceCredential(target, record)
  if (process.platform === 'win32') await symlink(directory, link, 'junction')
  else await symlink(target, link)
  await assert.rejects(loadDeviceCredential(link, deviceId), /symbolic link/u)
  await assert.rejects(saveDeviceCredential(link, record), /symbolic link/u)
  assert.equal((await loadDeviceCredential(target, deviceId))?.sessionToken, sessionToken)
})

test('PC and Server Ops preserve their connection result when a session drops during credential persistence', async t => {
  for (const platform of ['windows_pc', 'nas'] as const) {
    await t.test(platform, async t => {
      let finishSave!: () => void
      const saving = new Promise<void>(resolve => { finishSave = resolve })
      const connectTransport: DeviceClientConnectionOptions['connectTransport'] = async ({ onFrame }) => ({
        send(frame) {
          if (frame.type === 'auth_hello') onFrame({ type: 'auth_ok', deviceId, sessionToken, heartbeatIntervalMs: 1_000 })
        },
        close() {},
      })
      const options = {
        deviceId, name: 'Fixture', token: pairingToken, connectTransport, onSessionTokenRotated: () => saving,
      }
      const node = platform === 'windows_pc'
        ? createPcDesktopNode({ ...options, platform })
        : createServerOpsNode({ ...options, platform, agentId: 'shiloh' })
      t.after(() => { finishSave(); node.disconnect() })
      let settled = false
      const connecting = node.connect().then(connected => {
        settled = true
        return connected
      })
      await waitFor(() => node.getStatus().connected)
      assert.equal(settled, false)
      node.disconnect()
      assert.equal(node.getStatus().connected, false)
      finishSave()
      assert.equal(await connecting, platform === 'windows_pc')
    })
  }
})

test('Server Ops reconnects over WebSocket with the rotated token and exchanges interactive frames', { timeout: 10_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const sockets: WsSocket[] = []
  const received: DeviceGatewayFrame[] = []
  const tokens: string[] = []
  const reconnectedToken = 'fixture-reconnected-token'
  server.on('connection', socket => {
    sockets.push(socket)
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
      if (frame.type === 'auth_hello') {
        tokens.push(frame.token)
        socket.send(JSON.stringify({
          type: 'auth_ok', deviceId, sessionToken: tokens.length === 1 ? sessionToken : reconnectedToken,
          heartbeatIntervalMs: 30_000,
        }))
      } else received.push(frame)
    })
  })

  const rotated: string[] = []
  const unsolicited: DeviceGatewayFrame[] = []
  const onFrame = (frame: DeviceGatewayFrame) => { unsolicited.push(frame) }
  const node = createServerOpsNode({
    deviceId, name: 'Backup NAS', agentId: 'shiloh', platform: 'nas', token: pairingToken,
    connectTransport: createServerOpsWsConnector(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`),
    autoReconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 40 },
    async onSessionTokenRotated(token) {
      await delay(5)
      rotated.push(token)
    },
    onUiNotify: onFrame, onTaskProgress: onFrame, onPresenceHint: onFrame,
    onUpdateAvailable: onFrame, onUpdateCommand: onFrame,
  })
  t.after(async () => {
    node.disconnect()
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const prompt = { requestId: 'request-1', prompt: 'Check backup status', sessionId: 'ops', targetDeviceId: 'other-nas' }
  assert.equal(await node.sendClientPrompt(prompt), false)
  assert.equal(await node.connect(), true)
  assert.deepEqual(rotated, [sessionToken])
  sockets[0]!.terminate()
  await waitFor(() => tokens.length === 2 && rotated.length === 2 && node.getStatus().connected)
  assert.deepEqual(tokens, [pairingToken, sessionToken])
  assert.deepEqual(rotated, [sessionToken, reconnectedToken])

  const release = { releaseId: 'node-2', targetVersion: '2.0.0', downloadPath: '/release.tar.gz', sha256: 'a'.repeat(64), sizeBytes: 100 }
  const pushed = [
    { type: 'ui_notify', notificationId: 'notify-1', title: 'Backup', message: 'Backup complete', severity: 'info' },
    { type: 'task_progress', taskId: 'task-1', status: 'completed', summary: 'Checked backup', updatedAt: 100 },
    { type: 'presence_hint', state: 'working', ts: 100 },
    { type: 'update_available', ...release },
    { type: 'update_command', ...release, updateId: 'update-1', otaToken },
  ] satisfies DeviceGatewayFrame[]
  for (const frame of pushed) sockets[1]!.send(JSON.stringify(frame))
  const task = { taskId: 'task-2', title: 'Backup status', targetDeviceId: 'other-nas', instruction: 'Inspect backups' }
  const status = { updateId: 'update-1', phase: 'downloading', version: '2.0.0', ts: 101 } as const
  assert.equal(await node.sendClientPrompt(prompt), true)
  assert.equal(await node.submitCrossDeviceTask(task), true)
  assert.equal(await node.reportUpdateStatus(status), true)
  await waitFor(() => received.length === 3 && unsolicited.length === 5)
  assert.deepEqual(unsolicited, pushed)
  assert.deepEqual(received, [{ type: 'client_prompt', ...prompt }, { type: 'task_submit', ...task }, { type: 'update_status', ...status }])

  node.disconnect()
  await delay(60)
  assert.equal(sockets.length, 2)
  assert.equal(await node.connect(), true)
  assert.deepEqual(tokens, [pairingToken, sessionToken, reconnectedToken])
  assert.deepEqual(rotated, [sessionToken, reconnectedToken])
  sockets[2]!.send(JSON.stringify({ type: 'revoke', reason: 'revoked by owner' }))
  await waitFor(() => !node.getStatus().connected)
  assert.equal(await node.connect(), false)
  await delay(60)
  assert.equal(sockets.length, 3)
})

async function makeReleaseTarball(directory: string): Promise<Buffer> {
  const source = path.join(directory, 'archive-source')
  const tarball = path.join(directory, 'release.tar.gz')
  await mkdir(path.join(source, 'scripts'), { recursive: true })
  await writeFile(path.join(source, 'package.json'), JSON.stringify({ name: 'shiloh-node', version: '2.0.0', type: 'module' }))
  await writeFile(path.join(source, 'scripts/run-server-ops-node.mjs'), 'if (!process.argv.includes("--help")) process.exitCode = 1\n')
  execFileSync('tar', ['-czf', tarball, '-C', source, 'package.json', 'scripts'], { shell: false })
  return readFile(tarball)
}

async function activeRelease(installRoot: string): Promise<string> {
  try { return (await readFile(path.join(installRoot, '.current-release'), 'utf8')).trim() } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return realpath(path.join(installRoot, 'current'))
    throw error
  }
}

test('OTA verifies a real HTTP download, switches current atomically, and restores it after failed verification', async t => {
  const directory = await temporaryDirectory(t)
  const archive = await makeReleaseTarball(directory)
  const installRoot = path.join(directory, 'install')
  const previous = path.join(installRoot, 'releases/old')
  await mkdir(previous, { recursive: true })
  await symlink(previous, path.join(installRoot, 'current'), process.platform === 'win32' ? 'junction' : 'dir')

  const requests: Array<{ url: string | undefined; token: string | string[] | undefined }> = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url, token: req.headers['x-shiloh-ota-token'] })
    res.writeHead(200, { 'content-length': archive.byteLength }).end(archive)
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  await once(server, 'listening')
  const hubBaseUrl = deriveHubHttpBaseUrl(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`)
  assert.equal(deriveHubHttpBaseUrl('wss://device.example.test:8443/ws/devices'), 'https://device.example.test:8443')

  const command = {
    type: 'update_command', updateId: 'update-1', targetVersion: '2.0.0', releaseId: 'node-2',
    downloadPath: '/release.tar.gz', otaToken, sizeBytes: archive.byteLength, sha256: sha256(archive).toUpperCase(),
  } as const
  const phases: string[] = []
  const updater = createDeviceAutoUpdater({ installRoot, hubBaseUrl, currentVersion: '1.0.0', onStatus: status => { phases.push(status.phase) } })
  const applying = updater.applyUpdate(command)
  assert.deepEqual(await updater.applyUpdate({ ...command, updateId: 'concurrent' }), {
    ok: false, phase: 'failed', detail: 'An update is already in progress',
  })
  const releaseDir = path.join(installRoot, 'releases/node-2')
  assert.deepEqual(await applying, { ok: true, releaseDir })
  assert.deepEqual(requests, [{ url: command.downloadPath, token: otaToken }])
  assert.deepEqual(phases, ['downloading', 'verifying', 'applying', 'restarting', 'succeeded'])
  assert.equal(await activeRelease(installRoot), releaseDir)

  phases.length = 0
  const bad = await updater.applyUpdate({ ...command, updateId: 'bad-sha', releaseId: 'bad-sha', sha256: '0'.repeat(64) })
  assert.deepEqual(bad, { ok: false, phase: 'failed', detail: 'OTA tarball SHA-256 mismatch' })
  assert.deepEqual(phases, ['downloading', 'verifying', 'failed'])
  assert.equal(await activeRelease(installRoot), releaseDir)

  phases.length = 0
  const checked: string[] = []
  const rollbackUpdater = createDeviceAutoUpdater({
    installRoot, hubBaseUrl, currentVersion: '2.0.0',
    onStatus: status => { phases.push(status.phase) },
    async verifyRelease(dir) {
      checked.push(dir)
      return checked.length === 1
    },
  })
  const brokenRelease = path.join(installRoot, 'releases/node-3')
  const rolledBack = await rollbackUpdater.applyUpdate({ ...command, updateId: 'update-2', releaseId: 'node-3', targetVersion: '3.0.0' })
  assert.deepEqual(rolledBack, { ok: false, phase: 'rolled_back', detail: 'Active release verification failed' })
  assert.equal(checked[0], brokenRelease)
  assert.equal(checked.length, 2)
  assert.deepEqual(phases, ['downloading', 'verifying', 'applying', 'rolled_back'])
  assert.equal(await activeRelease(installRoot), releaseDir)
  assert.deepEqual((await readdir(path.join(installRoot, 'releases'))).sort(), ['node-2', 'old'])
  assert.ok((await readdir(installRoot)).every(name => !name.startsWith('.update-')))
})

test('Server Ops runner loads a saved credential and reports OTA progress before exiting', { timeout: 10_000 }, async t => {
  const directory = await temporaryDirectory(t)
  const archive = await makeReleaseTarball(directory)
  const installRoot = path.join(directory, 'install')
  const stateFile = path.join(directory, 'credentials.json')
  await saveDeviceCredential(stateFile, { deviceId, sessionToken })
  const hub = createServer((req, res) => {
    if (req.headers['x-shiloh-ota-token'] === otaToken) res.end(archive)
    else res.writeHead(403).end()
  })
  const sockets = new WebSocketServer({ server: hub })
  hub.listen(0, '127.0.0.1')
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    await new Promise<void>(resolve => hub.close(() => resolve()))
  })
  await once(hub, 'listening')

  const update = {
    type: 'update_command', updateId: 'cli-update', targetVersion: '2.0.0', releaseId: 'cli-release',
    downloadPath: '/release.tar.gz', otaToken, sha256: sha256(archive), sizeBytes: archive.byteLength,
  } satisfies DeviceGatewayFrame
  const received: DeviceGatewayFrame[] = []
  sockets.on('connection', socket => socket.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
    received.push(frame)
    if (frame.type === 'auth_hello') {
      socket.send(JSON.stringify({ type: 'auth_ok', deviceId, sessionToken: 'cli-rotated-token', heartbeatIntervalMs: 30_000 }))
      socket.send(JSON.stringify(update))
    }
  }))
  const child = spawn(process.execPath, [path.join(rootDir, 'scripts/run-server-ops-node.mjs'),
    '--url', `ws://127.0.0.1:${(hub.address() as AddressInfo).port}/ws/devices`, '--device-id', deviceId,
    '--state-file', stateFile, '--install-root', installRoot, '--version', '1.0.0', '--no-reconnect',
  ], { stdio: ['ignore', 'ignore', 'pipe'], signal: t.signal })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, stderr)
  const hello = received[0]
  assert.ok(hello?.type === 'auth_hello')
  assert.equal(hello.token, sessionToken)
  assert.equal(hello.version, '1.0.0')
  assert.deepEqual(received.flatMap(frame => frame.type === 'update_status' ? [frame.phase] : []), [
    'downloading', 'verifying', 'applying', 'restarting',
  ])
  assert.equal((await loadDeviceCredential(stateFile, deviceId))?.sessionToken, 'cli-rotated-token')
  assert.equal(await activeRelease(installRoot), path.join(installRoot, 'releases/cli-release'))
})

test('PC desktop runner reports disabled OTA and saves the rotated credential for restart', { timeout: 10_000 }, async t => {
  const checked = spawnSync(process.execPath, ['--check', pcRunner], { encoding: 'utf8', timeout: 5_000 })
  assert.ifError(checked.error)
  assert.equal(checked.status, 0, checked.stderr)
  const directory = await temporaryDirectory(t)
  const stateFile = path.join(directory, 'credentials.json')
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await once(server, 'listening')
  const tokens: string[] = []
  const statuses: Extract<DeviceGatewayFrame, { type: 'update_status' }>[] = []
  const update = {
    type: 'update_command', updateId: 'disabled-pc-update', targetVersion: '2.0.0', releaseId: 'pc-release',
    downloadPath: '/release.tar.gz', otaToken, sha256: 'a'.repeat(64), sizeBytes: 100,
  } satisfies DeviceGatewayFrame
  server.on('connection', socket => socket.on('message', raw => {
    const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
    if (frame.type === 'auth_hello') {
      tokens.push(frame.token)
      socket.send(JSON.stringify({ type: 'auth_ok', deviceId, sessionToken, heartbeatIntervalMs: 30_000 }))
      if (tokens.length === 1) socket.send(JSON.stringify(update))
      else socket.close()
    } else if (frame.type === 'update_status') {
      statuses.push(frame)
      socket.close()
    }
  }))

  for (const token of [pairingToken, 'unused-pairing-token']) {
    const child = spawn(process.execPath, [pcRunner,
      '--url', `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`, '--device-id', deviceId,
      '--platform', 'windows_pc', '--token-env', 'SHILOH_TEST_PC_TOKEN', '--state-file', stateFile, '--version', '1.0.0',
    ], { stdio: ['ignore', 'ignore', 'pipe'], signal: t.signal, env: { ...process.env, SHILOH_TEST_PC_TOKEN: token } })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const [code] = await once(child, 'close')
    assert.equal(code, 0, stderr)
    assert.equal((await loadDeviceCredential(stateFile, deviceId))?.sessionToken, sessionToken)
  }
  assert.deepEqual(tokens, [pairingToken, sessionToken])
  assert.deepEqual(statuses.map(({ ts, ...status }) => status), [{
    type: 'update_status', updateId: update.updateId, phase: 'failed', version: '1.0.0', detail: 'ota_disabled_missing_install_root',
  }])
  assert.ok(Number.isSafeInteger(statuses[0]?.ts))
})

test('PC desktop runner retries a pending OTA receipt on reconnect with the companion disabled', { timeout: 10_000 }, async t => {
  const installRoot = await temporaryDirectory(t)
  const stateFile = path.join(installRoot, 'credentials.json')
  const pending = path.join(installRoot, '.pending-ota.json')
  const updateId = 'restarting-pc-update'
  await saveDeviceCredential(stateFile, { deviceId, sessionToken })
  await writeFile(pending, JSON.stringify({ updateId, targetVersion: '2.0.0' }))
  const preload = path.join(installRoot, 'drop-first-status.mjs')
  await writeFile(preload, `
const send = WebSocket.prototype.send
let dropped = false
WebSocket.prototype.send = function (data) {
  if (!dropped && JSON.parse(data).type === 'update_status') {
    dropped = true
    throw new Error('fixture transport failure')
  }
  return send.call(this, data)
}
`)
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await once(server, 'listening')
  const statuses: Array<{ connection: number; frame: Extract<DeviceGatewayFrame, { type: 'update_status' }> }> = []
  let connections = 0
  server.on('connection', socket => {
    const connection = ++connections
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
      if (frame.type === 'auth_hello') {
        socket.send(JSON.stringify({ type: 'auth_ok', deviceId, sessionToken, heartbeatIntervalMs: 30_000 }))
      } else if (frame.type === 'update_status') {
        statuses.push({ connection, frame })
        socket.send(JSON.stringify({ type: 'revoke', reason: 'fixture finished' }))
      }
    })
  })

  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, pcRunner,
    '--url', `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`, '--device-id', deviceId,
    '--platform', 'windows_pc', '--state-file', stateFile, '--install-root', installRoot, '--version', '2.0.0', '--reconnect',
  ], { stdio: ['ignore', 'ignore', 'pipe'], signal: t.signal })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, stderr)
  assert.equal(connections, 2)
  assert.deepEqual(statuses.map(({ connection, frame: { ts, ...status } }) => ({ connection, status })), [{
    connection: 2, status: { type: 'update_status', updateId, phase: 'succeeded', version: '2.0.0' },
  }])
  await assert.rejects(readFile(pending), { code: 'ENOENT' })
})

test('PC desktop node auto-reconnects with rotated token and exchanges interactive frames', { timeout: 10_000 }, async t => {
  const pcDeviceId = 'win-pc-test'
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const sockets: WsSocket[] = []
  const received: DeviceGatewayFrame[] = []
  const tokens: string[] = []
  const reconnectedToken = 'pc-reconnected-token'
  server.on('connection', socket => {
    sockets.push(socket)
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString()) as DeviceGatewayFrame
      if (frame.type === 'auth_hello') {
        tokens.push(frame.token)
        socket.send(JSON.stringify({
          type: 'auth_ok', deviceId: pcDeviceId, sessionToken: tokens.length === 1 ? sessionToken : reconnectedToken,
          heartbeatIntervalMs: 30_000,
        }))
      } else received.push(frame)
    })
  })

  const rotated: string[] = []
  const unsolicited: DeviceGatewayFrame[] = []
  const onFrame = (frame: DeviceGatewayFrame) => { unsolicited.push(frame) }
  const node = createPcDesktopNode({
    deviceId: pcDeviceId, name: 'Test Windows PC', platform: 'windows_pc', token: pairingToken,
    connectTransport: handlers => createWsDeviceClientTransport({
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/devices`,
      ...handlers,
    }),
    autoReconnect: { enabled: true, initialDelayMs: 10, maxDelayMs: 40 },
    async onSessionTokenRotated(nextToken) {
      await delay(5)
      rotated.push(nextToken)
    },
    onUiNotify: onFrame, onTaskProgress: onFrame, onPresenceHint: onFrame,
    onUpdateAvailable: onFrame, onUpdateCommand: onFrame,
  })
  t.after(async () => {
    node.disconnect()
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  assert.equal(await node.connect(), true)
  assert.deepEqual(rotated, [sessionToken])
  sockets[0]!.terminate()
  await waitFor(() => tokens.length === 2 && rotated.length === 2 && node.getStatus().connected)
  assert.deepEqual(tokens, [pairingToken, sessionToken])
  assert.deepEqual(rotated, [sessionToken, reconnectedToken])

  const release = { releaseId: 'node-2', targetVersion: '2.0.0', downloadPath: '/release.tar.gz', sha256: 'a'.repeat(64), sizeBytes: 100 }
  const pushed = [
    { type: 'ui_notify', notificationId: 'notify-pc-1', title: '希洛提醒', message: '任务已完成', severity: 'info' },
    { type: 'task_progress', taskId: 'task-pc-1', status: 'running', summary: '执行中', updatedAt: 100 },
    { type: 'presence_hint', state: 'working', ts: 100 },
    { type: 'update_available', ...release },
    { type: 'update_command', ...release, updateId: 'update-pc-1', otaToken },
  ] satisfies DeviceGatewayFrame[]
  for (const frame of pushed) sockets[1]!.send(JSON.stringify(frame))
  const prompt = { requestId: 'pc-prompt-1', prompt: '查看服务器状态' }
  const task = { taskId: 'task-pc-2', title: '检查磁盘', targetDeviceId: 'prod-shiloh-hub', instruction: 'df -h' }
  const status = { updateId: 'update-pc-1', phase: 'downloading', version: '2.0.0', ts: 101 } as const
  assert.equal(await node.sendClientPrompt(prompt), true)
  assert.equal(await node.submitCrossDeviceTask(task), true)
  assert.equal(await node.reportUpdateStatus(status), true)
  await waitFor(() => received.length === 3 && unsolicited.length === 5)
  assert.deepEqual(unsolicited, pushed)
  assert.deepEqual(received, [{ type: 'client_prompt', ...prompt }, { type: 'task_submit', ...task }, { type: 'update_status', ...status }])

  sockets[1]!.send(JSON.stringify({ type: 'revoke', reason: 'revoked by owner' }))
  await waitFor(() => !node.getStatus().connected)
  assert.equal(await node.connect(), false)
  await delay(60)
  assert.equal(sockets.length, 2)
})

test('pack-node builds a standalone tarball and a manifest covering every bundled file', async t => {
  const directory = await temporaryDirectory(t)
  const packed = spawnSync(process.execPath, [path.join(rootDir, 'scripts/pack-node.mjs'), '--out-dir', directory], {
    encoding: 'utf8', shell: false, timeout: 30_000,
  })
  assert.ifError(packed.error)
  assert.equal(packed.status, 0, packed.stderr)
  const manifest = JSON.parse(await readFile(path.join(directory, 'node-release-manifest.json'), 'utf8')) as NodeReleaseManifest
  assert.equal(manifest.schema, 1)
  assert.match(manifest.commit, /^[a-f0-9]{40}$/u)
  assert.ok(manifest.createdAt > 0)
  assert.equal(manifest.tarballFile, `shiloh-node-${manifest.releaseId}.tar.gz`)
  const archivePath = path.join(directory, manifest.tarballFile)
  const archive = await readFile(archivePath)
  assert.equal(archive.byteLength, manifest.sizeBytes)
  assert.equal(sha256(archive), manifest.sha256)

  const staging = path.join(directory, 'unpacked')
  await mkdir(staging)
  const entries = execFileSync('tar', ['-tzf', archivePath], { shell: false, encoding: 'utf8' })
    .trim().split(/\r?\n/u).filter(name => !name.endsWith('/'))
  assert.deepEqual(entries.sort(), Object.keys(manifest.files).sort())
  execFileSync('tar', ['-xzf', archivePath, '-C', staging], { shell: false })
  assert.deepEqual((await readdir(staging)).sort(), ['dist', 'package.json', 'scripts'])
  assert.deepEqual(JSON.parse(await readFile(path.join(staging, 'package.json'), 'utf8')), {
    name: 'shiloh-node', version: manifest.version, type: 'module', private: true,
  })
  for (const [name, digest] of Object.entries(manifest.files)) {
    assert.equal(sha256(await readFile(path.join(staging, name))), digest, name)
  }
  for (const runtime of [
    'devices/infrastructure/serverOpsNode.js', 'devices/infrastructure/pcDesktopNode.js',
    'smarthome/infrastructure/smartHomeBridgeNode.js', 'smarthome/infrastructure/homeAssistantAdapter.js',
  ]) await import(pathToFileURL(path.join(staging, 'dist/backend/modules', runtime)).href)
})
