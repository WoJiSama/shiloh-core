import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const { initializeStandardHost, openStandardHost } = await load('bootstrap/standaloneStandardHost.js')
const { readStandaloneAgentConfig } = await load('bootstrap/standaloneAgentConfig.js')

const deviceRoute = '/device/v2/cli-config'
const ownerRoute = '/api/cli-config'
const manifestKey = 'SHILOH_CLI_CONFIG_SYNC'
const sha256 = value => createHash('sha256').update(value).digest('hex')
const items = [
  { kind: 'prompt', id: 'briefing', text: 'Summarize the meeting in three sentences.' },
  { kind: 'skill', id: 'agenda', text: 'List the agenda topics in order.' },
  { kind: 'mcp', id: 'catalog', reference: 'local_catalog_fixture' },
]

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT || '.'), '.build-r9-cli-config-'))
  const previous = process.env[manifestKey]
  delete process.env[manifestKey]
  let host
  let cookie
  t.after(async () => {
    try {
      await host?.close()
    } finally {
      if (previous === undefined) delete process.env[manifestKey]
      else process.env[manifestKey] = previous
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    }
  })
  const file = path.join(root, 'agent-config.sqlite')
  initializeStandardHost(file)
  const call = (url, data, headers = {}) => fetch('http://127.0.0.1:' + host.address.port + url, {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...headers },
    ...(data === undefined ? {} : {
      method: 'POST',
      body: typeof data === 'string' ? data : JSON.stringify(data),
    }),
  })
  async function open(action) {
    const config = readStandaloneAgentConfig(file, {})
    config.console = { ...config.console, host: '127.0.0.1', port: 0 }
    const stop = new AbortController()
    host = await openStandardHost(config, { hostMode: 'compat', signal: stop.signal, onLost: () => stop.abort() })
    const login = await call('/api/auth/' + action, { username: 'operator', password: 'local-cli-config-test-only' })
    await expect(login, 200)
    cookie = login.headers.get('set-cookie').split(';')[0]
    return config.identity.deviceId
  }
  const source = await open('setup')
  const owner = (url, data) => call(url, data, { cookie })
  async function enroll({ approve = true, headless = false } = {}) {
    const { bootstrap } = await expect(owner('/api/enrollment/invite', {
      kind: headless ? 'HostAgent' : 'Desktop', preauthorizeLinux: headless,
    }), 200)
    const token = randomBytes(32).toString('base64url')
    const { deviceId, verificationCode } = await expect(call('/device/v2/enroll', {
      invitationId: bootstrap.invitationId,
      secret: bootstrap.secret,
      tokenSha256: sha256(token),
      platform: headless ? 'linux' : 'windows',
      name: 'CLI config test device',
    }), 200)
    const decide = decision => owner('/api/enrollment/decision', {
      deviceId, decision, ...(decision === 'approve' ? { verificationCode } : {}),
    })
    if (approve && !headless) await expect(decide('approve'), 200)
    const headers = { authorization: 'Bearer ' + token, 'x-shiloh-device': deviceId }
    const initial = { deviceId, source, generation: 0, version: 0, digest: '', state: 'uninitialized' }
    return {
      deviceId, token, headers, initial, decide, invitationId: bootstrap.invitationId,
      send: (report = initial, extraHeaders = {}) => call(deviceRoute, report, { ...headers, ...extraHeaders }),
    }
  }
  return {
    source, call, owner, enroll,
    setManifest: (deviceIds, overrides = {}) => {
      process.env[manifestKey] = JSON.stringify({ generation: 1, version: 2, deviceIds, items, ...overrides })
    },
    restart: async () => { await host.close(); await open('login') },
    expireInvitation: invitationId => {
      // Advance this fixture's enrollment deadline without delaying the test.
      const result = host.runtime.storage.database.prepare('UPDATE device_invitations SET expires_at=0 WHERE id=?')
        .run(invitationId)
      assert.equal(result.changes, 1)
    },
  }
}

async function expect(response, status, error) {
  const res = await response
  const body = await res.text()
  assert.equal(res.status, status, body)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const data = JSON.parse(body)
  if (error) assert.deepEqual(data, { error })
  return data
}

test('CLI config Hub requires an approved and allowlisted device and limits diagnostics to the owner', { timeout: 40_000 }, async t => {
  const { source, call, owner, enroll, setManifest, expireInvitation } = await fixture(t)
  const allowed = await enroll()
  const outside = await enroll()
  const pending = await enroll({ approve: false })
  const headless = await enroll({ headless: true })

  await expect(allowed.send(), 403, 'forbidden')
  assert.deepEqual(await expect(owner(ownerRoute), 200), {
    status: 'disabled', source, generation: null, version: null, devices: [],
  })
  setManifest([allowed.deviceId, pending.deviceId, headless.deviceId])
  await expect(call(ownerRoute), 401, 'unauthorized')
  await expect(call(ownerRoute, undefined, allowed.headers), 401, 'unauthorized')
  await expect(owner(deviceRoute, allowed.initial), 403, 'forbidden')
  await expect(outside.send(), 403, 'forbidden')
  await expect(pending.send(), 403, 'forbidden')
  await expect(headless.send(), 403, 'forbidden')
  await expect(allowed.send(allowed.initial, { authorization: outside.headers.authorization }), 403, 'forbidden')
  await expect(allowed.send(allowed.initial, { origin: 'https://foreign.invalid' }), 403, 'forbidden')

  expireInvitation(pending.invitationId)
  const expired = await expect(call('/device/v2/enrollment-status', {
    deviceId: pending.deviceId,
  }, { authorization: pending.headers.authorization }), 200)
  assert.equal(expired.status, 'expired')
  await expect(pending.decide('approve'), 409, 'conflict')
  await expect(pending.send(), 403, 'forbidden')

  const generation = 1
  const version = 2
  const digest = sha256(JSON.stringify([source, generation, version, [
    ['prompt', 'briefing', 'Summarize the meeting in three sentences.'],
    ['skill', 'agenda', 'List the agenda topics in order.'],
    ['mcp', 'catalog', 'local_catalog_fixture'],
  ]]))
  const snapshot = { protocol: 1, source, generation, version, digest, items }
  assert.deepEqual(await expect(allowed.send(), 200), snapshot)
  const managed = { ...allowed.initial, generation, version, digest, state: 'managed' }
  assert.deepEqual(await expect(allowed.send(managed), 200), snapshot)
  const diagnostic = await expect(owner(ownerRoute), 200)
  const { reportedAt } = diagnostic.devices[0]
  assert.ok(Number.isSafeInteger(reportedAt) && reportedAt > 0)
  assert.deepEqual(diagnostic, {
    status: 'ready', source, generation, version,
    devices: [{ deviceId: allowed.deviceId, generation, version, state: 'managed', reportedAt, drift: 'in_sync' }],
  })

  await expect(allowed.decide('revoke'), 200)
  await expect(allowed.send(managed), 403, 'forbidden')
  setManifest([], { version: 3 })
  assert.equal((await expect(owner(ownerRoute), 200)).devices[0].drift, 'revoked')
})

test('CLI config Hub rejects malformed reports and manifests and preserves the last accepted version on restart', { timeout: 40_000 }, async t => {
  const { call, owner, enroll, setManifest, restart } = await fixture(t)
  const device = await enroll()
  setManifest([device.deviceId])
  await expect(call(deviceRoute, undefined, device.headers), 404, 'not_found')
  await expect(call(deviceRoute + '?test=1', device.initial, device.headers), 404, 'not_found')
  await expect(device.send('{'), 400, 'invalid_request')
  await expect(device.send({ ...device.initial, state: 'managed' }), 400, 'invalid_request')
  await expect(device.send({ ...device.initial, deviceId: 'different-device' }), 400, 'invalid_request')
  await expect(device.send({ ...device.initial, content: 'a'.repeat(2048) }), 413, 'body_too_large')
  await expect(device.send({ ...device.initial, source: 'different-hub' }), 409, 'conflict')
  assert.deepEqual((await expect(owner(ownerRoute), 200)).devices, [])

  const { generation, version, digest } = await expect(device.send(), 200)
  const managed = { ...device.initial, generation, version, digest, state: 'managed' }
  await expect(device.send({ ...managed, digest: '0'.repeat(64) }), 409, 'conflict')
  assert.equal((await expect(owner(ownerRoute), 200)).devices[0].drift, 'diverged')
  await expect(device.send(managed), 200)

  setManifest([device.deviceId], { version: 3, items: [{ kind: 'mcp', id: 'catalog', reference: 'fixture', command: 'local-fixture' }] })
  await expect(device.send(managed), 503, 'unavailable')
  assert.equal((await expect(owner(ownerRoute), 200)).status, 'invalid')
  setManifest([device.deviceId], { items: [] })
  await expect(device.send(managed), 503, 'unavailable')
  assert.equal((await expect(owner(ownerRoute), 200)).status, 'stale')

  setManifest([device.deviceId], { generation: 2, version: 1, items: [] })
  await restart()
  const updated = await expect(device.send(managed), 200)
  assert.deepEqual({ generation: updated.generation, version: updated.version, items: updated.items }, {
    generation: 2, version: 1, items: [],
  })
  assert.equal((await expect(owner(ownerRoute), 200)).devices[0].drift, 'behind')
  setManifest([device.deviceId])
  await restart()
  await expect(device.send(managed), 503, 'unavailable')
  assert.equal((await expect(owner(ownerRoute), 200)).status, 'stale')
})
