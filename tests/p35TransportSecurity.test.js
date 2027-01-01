import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createHostStore, enrollHost } from '../scripts/host-agent.mjs'

const { initializeStandardHost, openStandardHost, readStandardConfig } = await import('../dist/backend/bootstrap/standaloneStandardHost.js')

test('platform transport security switch defaults off, enforces explicit confirmation, and updates live without restart', async () => {
  const dir = mkdtempSync(join(process.env.SHILOH_TEST_PRIVATE_ROOT || tmpdir(), 'shiloh-transport-'))
  const abort = new AbortController()
  let host
  try {
    const configFile = join(dir, 'standard.sqlite')
    initializeStandardHost(configFile)
    const config = readStandardConfig(configFile, {})
    config.console = { ...config.console, host: '127.0.0.1', port: 0, frontendDir: resolve('console/frontend/dist') }
    host = await openStandardHost(config, { signal: abort.signal, onLost: () => abort.abort() })
    const base = `http://127.0.0.1:${host.address.port}`

    const setupRes = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'Password-' + randomUUID() }),
    })
    assert.equal(setupRes.status, 200)
    const cookie = setupRes.headers.get('set-cookie').split(';')[0]
    const req = async (path, body) => {
      const res = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return { status: res.status, json: await res.json().catch(() => ({})) }
    }

    // 1. Default OFF
    const initial = await req('/api/platform/transport')
    assert.equal(initial.status, 200)
    assert.equal(initial.json.allowInsecureHttp, false)
    assert.equal(initial.json.publicOrigin, '')
    assert.equal(initial.json.revision, 0)

    const wsInitial = await req('/api/workspace')
    assert.equal(wsInitial.status, 200)
    assert.equal(wsInitial.json.allowInsecureHttp, undefined)

    // 2. Rejects non-loopback HTTP origin when switch is OFF
    const rejectHttp = await req('/api/platform/transport', {
      allowInsecureHttp: false,
      publicOrigin: 'http://203.0.113.10:8787',
      expectedRevision: 0,
    })
    assert.equal(rejectHttp.status, 400)

    // 3. Rejects enabling HTTP without explicit confirmInsecureHttp: true
    const rejectUnconfirmed = await req('/api/platform/transport', {
      allowInsecureHttp: true,
      publicOrigin: 'http://203.0.113.10:8787',
      expectedRevision: 0,
    })
    assert.equal(rejectUnconfirmed.status, 403)

    // 4. Enabling with explicit confirmation updates live immediately
    const enabled = await req('/api/platform/transport', {
      allowInsecureHttp: true,
      publicOrigin: 'http://203.0.113.10:8787',
      expectedRevision: 0,
      confirmInsecureHttp: true,
    })
    assert.equal(enabled.status, 200)
    assert.equal(enabled.json.allowInsecureHttp, true)
    assert.equal(enabled.json.publicOrigin, 'http://203.0.113.10:8787')
    assert.equal(enabled.json.revision, 1)

    const wsEnabled = await req('/api/workspace')
    assert.equal(wsEnabled.json.allowInsecureHttp, true)

    const enrollEnabled = await req('/api/enrollment')
    assert.equal(enrollEnabled.status, 200)
    assert.equal(enrollEnabled.json.allowInsecureHttp, true)
    assert.equal(enrollEnabled.json.endpoint, 'http://203.0.113.10:8787')

    const invite = await req('/api/enrollment/invite', { kind: 'HostAgent', preauthorizeLinux: true })
    assert.equal(invite.status, 200)
    assert.equal(invite.json.bootstrap.hub, 'http://203.0.113.10:8787')
    assert.match(invite.json.command, /--allow-insecure-http/)

    // 5. host-agent.mjs rejects plaintext public HTTP bundle by default
    const bundle = Buffer.from(JSON.stringify(invite.json.bootstrap)).toString('base64url')
    const agentStore = createHostStore(join(dir, 'agent'), { checkPermissions: false })
    await assert.rejects(() => enrollHost(bundle, agentStore), /Invalid Hub origin/)

    // 6. Switching to HTTPS and disabling HTTP updates immediately
    const switchedHttps = await req('/api/platform/transport', {
      allowInsecureHttp: false,
      publicOrigin: 'https://203.0.113.10:8788',
      expectedRevision: 1,
    })
    assert.equal(switchedHttps.status, 200)
    assert.equal(switchedHttps.json.allowInsecureHttp, false)
    assert.equal(switchedHttps.json.publicOrigin, 'https://203.0.113.10:8788')
    assert.equal(switchedHttps.json.revision, 2)

    const wsAfter = await req('/api/workspace')
    assert.equal(wsAfter.json.allowInsecureHttp, undefined)
    const enrollAfter = await req('/api/enrollment')
    assert.equal(enrollAfter.json.endpoint, 'https://203.0.113.10:8788')
    assert.equal(enrollAfter.json.allowInsecureHttp, undefined)

    // 7. Loopback HTTPS reverse proxy succeeds with allowInsecureHttp OFF
    const proxiedNodes = await new Promise((resolveReq, rejectReq) => {
      import('node:http').then(({ request }) => {
        const clientReq = request({
          hostname: '127.0.0.1',
          port: host.address.port,
          path: '/api/device-nodes',
          method: 'GET',
          headers: {
            cookie,
            host: '203.0.113.10:8788',
            origin: 'https://203.0.113.10:8788',
            'x-forwarded-proto': 'https',
          },
        }, res => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', chunk => { raw += chunk })
          res.on('end', () => resolveReq({ status: res.statusCode, json: JSON.parse(raw) }))
        })
        clientReq.on('error', rejectReq)
        clientReq.end()
      })
    })
    assert.equal(proxiedNodes.status, 200)
    assert.ok(Array.isArray(proxiedNodes.json.nodes))

    // 8. Task center session discovery succeeds for owner console session instead of 403
    const discoverRes = await req('/api/task-center/action', { action: 'discover' })
    assert.equal(discoverRes.status, 200)
    assert.equal(discoverRes.json.ok, true)
    assert.equal(discoverRes.json.discovered, 0)
    assert.equal(discoverRes.json.onlineDevices, 0)
  } finally {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
