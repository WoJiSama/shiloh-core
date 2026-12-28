import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { createHostStore, enrollHost, runHost } from '../scripts/host-agent.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')

function bundle(hub, overrides = {}) {
  const bootstrap = {
    version: 2, hub, invitationId: randomUUID(), secret: randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + 180_000, ...overrides,
  }
  return { bootstrap, stdin: Buffer.from(JSON.stringify(bootstrap)).toString('base64url') + '\n' }
}

async function loopback(t, handler) {
  const server = createServer(handler)
  const wss = new WebSocketServer({ server, path: '/ws/devices/v2' })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    for (const socket of wss.clients) socket.terminate()
    return Promise.all([
      new Promise(resolve => wss.close(resolve)),
      new Promise(resolve => server.close(resolve)),
    ])
  })
  return { hub: 'http://127.0.0.1:' + server.address().port, wss }
}

function diskState(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shiloh-agent-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, open: () => createHostStore(directory, { checkPermissions: process.platform === 'linux' }) }
}

test('enrolls over loopback HTTP and replays the exact persisted receipt after restart', { timeout: 5000 }, async t => {
  const request = Promise.withResolvers()
  const { hub, wss } = await loopback(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    request.resolve({ method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ deviceId: 'node-test', status: 'approved', verificationCode: '123456' }))
  })
  const { bootstrap, stdin } = bundle(hub)
  const { directory, open } = diskState(t)
  const store = open()
  const identity = await enrollHost(stdin, store, { name: 'test host' })
  assert.match(identity.token, /^[\w-]{43}$/u)
  assert.equal(Buffer.from(identity.token, 'base64url').length, 32)
  assert.deepEqual(await request.promise, {
    method: 'POST', path: '/device/v2/enroll',
    body: { invitationId: bootstrap.invitationId, secret: bootstrap.secret,
      tokenSha256: digest(identity.token), platform: 'linux', name: 'test host' },
  })
  assert.deepEqual(open().identity(), identity)
  const job = {
    type: 'job', capability: 'device.status', taskId: 'task-1', executionId: 'execution-1',
    leaseGeneration: 3, workspaceId: 'workspace-1', profileId: 'profile-1', expiresAt: Date.now() + 60_000,
  }
  const expired = { ...job, executionId: 'expired', expiresAt: Date.now() - 10_000 }
  const invalid = { ...job, executionId: 'invalid', command: 'arbitrary' }
  const cli = { ...job, executionId: 'cli', capability: 'cli.resume' }
  const welcome = {
    type: 'welcome', version: 2,
    capabilities: [{ id: 'device.status', riskTier: 'L0_READ' }, { id: 'task.receipt', riskTier: 'L0_READ' }],
  }
  const send = (socket, frame) => socket.send(JSON.stringify(frame))
  const receive = async socket => JSON.parse((await once(socket, 'message'))[0].toString())
  const expectedHello = {
    type: 'hello', versions: [2], deviceId: identity.deviceId, token: identity.token, capabilities: welcome.capabilities,
  }

  const first = new AbortController()
  t.after(() => first.abort())
  const firstConnection = once(wss, 'connection')
  const firstRun = runHost(store, { signal: first.signal })
  const [firstSocket] = await firstConnection
  assert.deepEqual(await receive(firstSocket), expectedHello)
  send(firstSocket, welcome)
  for (const frame of [expired, invalid, cli, job]) send(firstSocket, frame)
  const receipt = await receive(firstSocket)
  assert.deepEqual(receipt, {
    type: 'receipt', executionId: job.executionId, leaseGeneration: job.leaseGeneration,
    status: 'succeeded', evidenceSha256: digest(JSON.stringify({
      capability: 'device.status', status: 'online', platform: 'linux',
      executionId: job.executionId, leaseGeneration: job.leaseGeneration,
    })),
  })
  assert.equal(readdirSync(directory).filter(name => name.startsWith('receipt-')).length, 1)
  assert.deepEqual(open().pending(), [{ receipt, expiresAt: job.expiresAt }])
  first.abort()
  await firstRun

  const second = new AbortController()
  t.after(() => second.abort())
  const secondConnection = once(wss, 'connection')
  const secondRun = runHost(open(), { signal: second.signal })
  const [secondSocket] = await secondConnection
  assert.deepEqual(await receive(secondSocket), expectedHello)
  send(secondSocket, welcome)
  assert.deepEqual(await receive(secondSocket), receipt)
  send(secondSocket, { type: 'receipt_ack', executionId: job.executionId, leaseGeneration: 4, disposition: 'accepted' })
  send(secondSocket, job)
  assert.deepEqual(await receive(secondSocket), receipt)
  assert.equal(open().pending().length, 1)
  send(secondSocket, { type: 'receipt_ack', executionId: job.executionId, leaseGeneration: 3, disposition: 'duplicate' })
  const following = { ...job, executionId: 'execution-2' }
  send(secondSocket, following)
  assert.equal((await receive(secondSocket)).executionId, following.executionId)
  assert.deepEqual(open().pending().map(entry => entry.receipt.executionId), ['execution-2'])
  second.abort()
  await secondRun
})

test('refuses remote plaintext, expired invitations, redirects, and non-approved enrollment', { timeout: 5000 }, async t => {
  let requests = 0
  const { hub } = await loopback(t, (_req, res) => {
    requests += 1
    if (requests === 1) {
      res.writeHead(307, { Location: '/redirect-target' })
      res.end()
      return
    }
    res.end(JSON.stringify({ deviceId: 'node-test', status: 'pending', verificationCode: '123456' }))
  })
  const { open } = diskState(t)
  const store = open()
  await assert.rejects(enrollHost(bundle('http://192.0.2.1').stdin, store), /origin/)
  await assert.rejects(enrollHost(bundle(hub, { expiresAt: Date.now() - 1 }).stdin, store), /expired/i)
  assert.equal(requests, 0)
  await assert.rejects(enrollHost(bundle(hub).stdin, store), /rejected/)
  await assert.rejects(enrollHost(bundle(hub).stdin, store), /Preauthorized/)
  assert.equal(requests, 2)
  assert.equal(store.identity(), undefined)
})

test('retries transient disconnects with capped jitter and stops on authentication rejection', { timeout: 5000 }, async t => {
  const { hub, wss } = await loopback(t)
  const { open } = diskState(t)
  const store = open()
  store.saveIdentity({ hub, deviceId: 'node-test', token: randomBytes(32).toString('base64url') })
  let connections = 0
  wss.on('connection', socket => {
    connections += 1
    socket.on('message', raw => {
      if (JSON.parse(raw.toString()).type !== 'hello') return
      if (connections === 8) socket.close(4003, 'authentication_failed')
      else socket.terminate()
    })
  })
  const retries = []
  await assert.rejects(runHost(store, { retry: async ms => retries.push(ms) }), /rejected the device identity/)
  assert.equal(connections, 8)
  const maxima = [1000, 2000, 4000, 8000, 16000, 30000, 30000]
  assert.equal(retries.length, maxima.length)
  retries.forEach((value, index) => assert.ok(value >= maxima[index] / 2 && value <= maxima[index]))
})

test('withholds hello credentials when a websocket upgrade redirects', { timeout: 5000 }, async t => {
  const target = await loopback(t)
  let reachedTarget = false
  target.wss.on('connection', socket => {
    reachedTarget = true
    socket.close()
  })
  const server = createServer()
  server.on('upgrade', (_req, socket) => {
    const location = target.hub.replace('http:', 'ws:') + '/ws/devices/v2'
    socket.end('HTTP/1.1 307 Temporary Redirect\r\nConnection: close\r\nContent-Length: 0\r\nLocation: ' + location + '\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { open } = diskState(t)
  const store = open()
  store.saveIdentity({ hub: 'http://127.0.0.1:' + server.address().port, deviceId: 'node-test', token: randomBytes(32).toString('base64url') })
  const controller = new AbortController()
  await runHost(store, { signal: controller.signal, retry: async () => controller.abort() })
  assert.equal(reachedTarget, false)
})
