import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { loadDeviceCredential, saveDeviceCredential } from '../../packages/core/control-plane/devices/infrastructure/deviceCredentialFile.js'
import { createServerOpsNode } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'

const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')

function createOwnerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: 'owner-1', username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === 'phase6b-token' ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
}

async function startRuntimeStack(dataDir: string, nodeReleaseDir: string) {
  let activeFetchCount = 0
  const runtime = createStandaloneJarvisRuntime({
    dataDir,
    nodeReleaseDir,
    agentId: 'shiloh',
    ownerUserId: 'owner-1',
    resolveChatBackend: () => ({ apiUrl: 'http://127.0.0.1:9999/v1', apiKey: 'test-key', model: 'mock-model' }),
    fetch: (async () => {
      activeFetchCount++
      const sse = [
        'data: {"choices":[{"delta":{"content":"已收到跨设备任务并完成巡检。"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch,
  })
  runtime.start()
  const frontendDir = path.join(dataDir, 'fe')
  mkdirSync(frontendDir, { recursive: true })
  writeFileSync(path.join(frontendDir, 'index.html'), '<!doctype html><title>Hespera</title>')
  const host = createStandaloneAgentConsole({
    frontendDir,
    host: '127.0.0.1',
    port: 0,
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    bindings: { list: () => [], resolve: () => undefined },
    auth: createOwnerAuth(),
    services: runtime.services,
    allowsResponse: () => true,
  })
  const detachWs = runtime.wsDeviceServer.attachToHttpServer(host.server)
  const detachOta = runtime.deviceOtaService.attachHttpDownloadRoute(host.server)
  const address = await host.listen()
  const baseUrl = `http://127.0.0.1:${address.port}`
  const wsUrl = `ws://127.0.0.1:${address.port}/ws/devices`
  const api = async (route: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-console-token': 'phase6b-token',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: res.status, json: await res.json() }
  }
  return {
    runtime,
    host,
    baseUrl,
    wsUrl,
    api,
    getFetchCount: () => activeFetchCount,
    async close() {
      detachOta()
      detachWs()
      await host.close()
      await runtime.close()
    },
  }
}

test('Phase 6B E2E: device persists rotated token across hub restart, downloads SHA-256 OTA package, and exchanges cross-device frames', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shiloh-p6b-e2e-'))
  const dataDir = path.join(dir, 'data')
  const releaseDir = path.join(dir, 'node-release')
  const stateFile = path.join(dir, 'device-cred.json')
  mkdirSync(releaseDir, { recursive: true })

  const tarballBytes = Buffer.from('fake-shiloh-node-gzip-payload-v2')
  const tarballFile = 'shiloh-node-rel2.tar.gz'
  writeFileSync(path.join(releaseDir, tarballFile), tarballBytes)
  writeFileSync(path.join(releaseDir, 'node-release-manifest.json'), JSON.stringify({
    schema: 1,
    releaseId: 'rel2',
    version: '2.0.0',
    commit: '1234567890abcdef1234567890abcdef12345678',
    createdAt: Date.now(),
    tarballFile,
    sha256: sha256(tarballBytes),
    sizeBytes: tarballBytes.byteLength,
    files: { 'package.json': sha256(Buffer.from('{}')) },
  }))

  try {
    // 1. First Hub Boot: pair device, connect, rotate token & persist to 0600 file
    const stack1 = await startRuntimeStack(dataDir, releaseDir)
    let rotatedToken = ''
    try {
      const pair = await stack1.api('/api/jarvis/devices/pair', {
        deviceId: 'ops-srv-01', name: 'Main Server', platform: 'linux_server', ttlMs: 60_000,
      })
      assert.equal(pair.status, 200)
      const node1 = createServerOpsNode({
        deviceId: 'ops-srv-01',
        name: 'Main Server',
        platform: 'linux_server',
        agentId: 'shiloh',
        version: '1.0.0',
        token: pair.json.pairingCode,
        onSessionTokenRotated: async token => {
          rotatedToken = token
          await saveDeviceCredential(stateFile, { deviceId: 'ops-srv-01', sessionToken: token })
        },
        connectTransport: handlers => createWsDeviceClientTransport({ url: stack1.wsUrl, ...handlers }),
      })
      assert.equal(await node1.connect(), true)
      assert.ok(rotatedToken.length >= 32)
      node1.disconnect('planned_hub_restart')
    } finally {
      await stack1.close()
    }

    // 2. Second Hub Boot (simulated full production restart): device reconnects WITHOUT re-pairing!
    const saved = await loadDeviceCredential(stateFile, 'ops-srv-01')
    assert.ok(saved)
    assert.equal(saved.sessionToken, rotatedToken)

    const stack2 = await startRuntimeStack(dataDir, releaseDir)
    const receivedUpdates: Array<{ updateId: string; downloadPath: string; otaToken: string; sha256: string }> = []
    const receivedNotifies: Array<{ title: string; message: string }> = []
    const receivedProgress: Array<{ taskId: string; status: string }> = []
    const node2 = createServerOpsNode({
      deviceId: 'ops-srv-01',
      name: 'Main Server',
      platform: 'linux_server',
      agentId: 'shiloh',
      version: '1.0.0',
      token: saved.sessionToken,
      onSessionTokenRotated: async token => {
        await saveDeviceCredential(stateFile, { deviceId: 'ops-srv-01', sessionToken: token })
      },
      onUpdateCommand: async cmd => {
        receivedUpdates.push(cmd)
      },
      onUiNotify: frame => {
        receivedNotifies.push({ title: frame.title, message: frame.message })
      },
      onTaskProgress: frame => {
        receivedProgress.push({ taskId: frame.taskId, status: frame.status })
      },
      connectTransport: handlers => createWsDeviceClientTransport({ url: stack2.wsUrl, ...handlers }),
    })

    try {
      // Before reconnect, offline persisted device is already visible in /api/jarvis/devices
      const beforeList = await stack2.api('/api/jarvis/devices')
      assert.equal(beforeList.status, 200)
      assert.equal(beforeList.json.devices.length, 1)
      assert.equal(beforeList.json.devices[0].online, false)

      // Automatic reconnect using persisted rotated token (zero re-pairing!)
      assert.equal(await node2.connect(), true)

      const afterList = await stack2.api('/api/jarvis/devices')
      assert.equal(afterList.json.devices[0].online, true)
      assert.equal(afterList.json.devices[0].version, '1.0.0')

      // 3. Hosted release + confirmed one-click OTA update + authenticated HTTP tarball download
      const latest = await stack2.api('/api/jarvis/devices/releases/latest')
      assert.equal(latest.status, 200)
      assert.equal(latest.json.available, true)
      assert.equal(latest.json.release.version, '2.0.0')

      const unconfirmed = await stack2.api('/api/jarvis/devices/update', { allOutdated: true, confirmed: false })
      assert.equal(unconfirmed.status, 400)

      const triggered = await stack2.api('/api/jarvis/devices/update', { allOutdated: true, confirmed: true })
      assert.equal(triggered.status, 200)
      assert.equal(triggered.json.dispatched.length, 1)

      // Wait briefly for WS frame delivery
      for (let i = 0; i < 20 && receivedUpdates.length === 0; i++) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.equal(receivedUpdates.length, 1)
      const cmd = receivedUpdates[0]!

      // Download tarball with issued one-time otaToken
      const dlRes = await fetch(`${stack2.baseUrl}${cmd.downloadPath}`, {
        headers: { 'x-shiloh-ota-token': cmd.otaToken },
      })
      assert.equal(dlRes.status, 200)
      assert.equal(dlRes.headers.get('x-shiloh-sha256'), cmd.sha256)
      const dlBuf = Buffer.from(await dlRes.arrayBuffer())
      assert.equal(sha256(dlBuf), cmd.sha256)

      // Unauthorized download rejected
      const badDl = await fetch(`${stack2.baseUrl}${cmd.downloadPath}`, {
        headers: { 'x-shiloh-ota-token': 'wrong-token' },
      })
      assert.equal(badDl.status, 401)

      // Device reports OTA succeeded back over WS -> persisted in SQLite updates list
      await node2.reportUpdateStatus?.({
        updateId: cmd.updateId,
        phase: 'succeeded',
        version: '2.0.0',
        detail: 'switched cleanly',
        ts: Date.now(),
      })
      for (let i = 0; i < 20; i++) {
        const up = await stack2.api('/api/jarvis/devices/updates')
        if (up.json.updates[0]?.status === 'succeeded') break
        await new Promise(r => setTimeout(r, 20))
      }
      const updatesRes = await stack2.api('/api/jarvis/devices/updates')
      assert.equal(updatesRes.json.updates[0]?.status, 'succeeded')

      // 4. Dual-role cross-device task submit & bubble notification
      const taskRes = await stack2.api('/api/jarvis/devices/tasks', {
        targetDeviceId: 'ops-srv-01',
        sourceDeviceId: 'ops-srv-01',
        title: '巡检状态',
        instruction: '汇报服务器健康摘要',
      })
      assert.equal(taskRes.status, 200)
      assert.equal(taskRes.json.task.status, 'unknown')
      assert.ok(stack2.getFetchCount() >= 1)

      const notifyRes = await stack2.api('/api/jarvis/devices/ops-srv-01/notify', {
        title: '桌宠测试',
        message: 'Hespera已就位',
        severity: 'info',
        mood: 'happy',
      })
      assert.equal(notifyRes.status, 200)
      assert.equal(notifyRes.json.delivered, true)

      for (let i = 0; i < 20 && receivedNotifies.length === 0; i++) {
        await new Promise(r => setTimeout(r, 20))
      }
      assert.ok(receivedProgress.some(p => p.status === 'running'))
      assert.ok(!receivedProgress.some(p => p.status === 'completed'))
      assert.ok(receivedNotifies.some(n => n.title === '桌宠测试'))
    } finally {
      node2.disconnect('test_done')
      await stack2.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
