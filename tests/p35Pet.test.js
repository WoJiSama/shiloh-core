import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { initializeStandardHost, openStandardHost, readStandardConfig } from '../dist/backend/bootstrap/standaloneStandardHost.js'

const approvalGraph = {
  id: 'pet-approval-fixture', title: 'Pet approval fixture',
  limits: { maxSteps: 8, maxBudget: 4, maxTimeMs: 600_000 },
  nodes: [
    { id: 'start', kind: 'trigger', label: 'Start', x: 0, y: 0, triggerMode: 'manual' },
    { id: 'approve', kind: 'approval', label: 'Approval', x: 240, y: 0 },
    { id: 'end', kind: 'finish', label: 'End', x: 480, y: 0 },
  ],
  edges: [{ id: 'start-approve', from: 'start', to: 'approve' }, { id: 'approve-end', from: 'approve', to: 'end' }],
}

function waitFrame(socket, matches) {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(7000)
    const cleanup = () => {
      socket.off('message', message)
      socket.off('close', closed)
      signal.removeEventListener('abort', timeout)
    }
    const fail = reason => { cleanup(); reject(new Error(reason)) }
    const message = data => {
      const frame = JSON.parse(data.toString())
      if (matches(frame)) { cleanup(); resolve(frame) }
    }
    const closed = () => fail('Device socket closed before the expected frame')
    const timeout = () => fail('Device socket did not send the expected frame')
    socket.on('message', message)
    socket.once('close', closed)
    signal.addEventListener('abort', timeout, { once: true })
  })
}

test('a paired desktop needs separate pet authority and one current challenge to approve', { timeout: 35_000 }, async t => {
  const folder = mkdtempSync(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT || process.cwd(), '.build-p35-pet-'))
  const file = path.join(folder, 'config', 'agent-config.sqlite')
  const sockets = new Set()
  let host
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await host?.close()
    rmSync(folder, { recursive: true, force: true, maxRetries: 4 })
  })
  initializeStandardHost(file)
  const token = randomUUID()
  const config = readStandardConfig(file, { SHILOH_PET_TEST_TOKEN: token })
  config.console = { ...config.console, tokenEnv: 'SHILOH_PET_TEST_TOKEN', port: 0 }
  const stop = new AbortController()
  host = await openStandardHost(config, { signal: stop.signal, onLost: () => stop.abort() })
  const origin = 'http://127.0.0.1:' + host.address.port
  const request = (route, body, headers = {}) => fetch(origin + route, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
  })
  const setup = await request('/api/auth/setup', { username: 'pet-owner', password: randomUUID() }, { origin })
  assert.equal(setup.status, 200)
  const cookie = setup.headers.get('set-cookie').split(';', 1)[0]
  const consoleRequest = (route, body) => request('/api/' + route, body, { origin, cookie })
  const call = async (route, body) => {
    const response = await consoleRequest(route, body)
    assert.equal(response.status, 200, route + ' ' + await response.clone().text())
    return response.json()
  }
  const { bootstrap } = await call('enrollment/invite', { kind: 'Desktop', preauthorizeLinux: false })
  const deviceToken = randomBytes(32).toString('base64url')
  const claim = await request('/device/v2/enroll', {
    invitationId: bootstrap.invitationId, secret: bootstrap.secret, platform: 'windows', name: 'Pet fixture',
    tokenSha256: createHash('sha256').update(deviceToken).digest('hex'),
  })
  assert.equal(claim.status, 200)
  const { deviceId, verificationCode } = await claim.json()
  await call('enrollment/decision', { deviceId, verificationCode, decision: 'approve' })
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/ws/devices/v2')
  sockets.add(socket)
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) })
  const welcome = waitFrame(socket, frame => frame.type === 'welcome')
  socket.send(JSON.stringify({ type: 'hello', versions: [2], deviceId, token: deviceToken,
    capabilities: [{ id: 'device.status', riskTier: 'L0_READ' }, { id: 'desktop.pet.v1', riskTier: 'L2_CONFIRM_REQUIRED' }] }))
  assert.ok((await welcome).capabilities.some(capability => capability.id === 'desktop.pet.v1'))
  const action = (name, fields = {}) => {
    const requestId = randomUUID()
    const reply = waitFrame(socket, frame => frame.type === 'pet_reply' && frame.requestId === requestId)
    socket.send(JSON.stringify({ type: 'pet_action', requestId, action: name, ...fields }))
    return reply
  }
  const upload = (fields = {}, headers = {}) => request('/device/v2/pet/attachments', {
    deviceId, filename: 'task.md', contentBase64: Buffer.from('Review the synthetic fixture.').toString('base64'), purpose: 'draft',
    ...fields,
  }, { authorization: 'Bearer ' + deviceToken, ...headers })
  assert.equal((await action('status')).ok, false)
  assert.equal((await upload()).status, 403)
  assert.equal((await request('/api/platform/pet', { deviceId, enabled: true }, { 'x-console-token': token })).status, 403)
  assert.deepEqual(await call('platform/pet', { deviceId, enabled: true }), { deviceIds: [deviceId] })
  assert.equal((await action('status')).ok, true)
  await call('workflows/save', { graph: approvalGraph, expectedRevision: 0 })
  const pending = async () => {
    const requestId = randomUUID()
    const state = waitFrame(socket, frame => frame.type === 'pet_state' && frame.reason === 'approval' && frame.runId === requestId)
    await call('workflows/trigger', { workflowId: approvalGraph.id, requestId })
    const challenged = await state
    assert.equal(challenged.title, approvalGraph.title)
    assert.ok(challenged.stepId && challenged.challenge)
    return { runId: challenged.runId, stepId: challenged.stepId, challenge: challenged.challenge }
  }
  const first = await pending()
  assert.equal((await action('approve', { ...first, challenge: randomUUID() })).ok, false)
  assert.equal((await action('approve', first)).ok, true)
  assert.equal((await action('approve', first)).ok, false)
  const second = await pending()
  const [pet, console] = await Promise.all([
    action('approve', second),
    consoleRequest('workflows/decide', { runId: second.runId, decision: { action: 'approve', stepId: second.stepId } }),
  ])
  assert.equal(Number(pet.ok) + Number(console.ok), 1)
  assert.equal((await action('approve', second)).ok, false)

  assert.equal((await upload({ filename: '../task.md' })).status, 400)
  assert.equal((await upload({ contentBase64: 'AAAA!' })).status, 400)
  assert.equal((await upload({}, { origin })).status, 403)
  const accepted = await upload()
  assert.equal(accepted.status, 200)
  const { attachmentId } = await accepted.json()
  assert.equal((await action('chat', { attachmentId })).ok, false)
  assert.equal((await action('draft', { attachmentId })).ok, true)
  assert.equal((await action('draft', { attachmentId })).ok, false)
  assert.equal((await action('draft', { attachmentId: randomUUID() })).ok, false)

  const expiring = await upload()
  assert.equal(expiring.status, 200)
  const expires = await expiring.json()
  const originalNow = Date.now
  let expired
  try {
    Date.now = () => new Error().stack?.includes('platformPet.js') ? originalNow() + 90_001 : originalNow()
    expired = await action('draft', expires)
  } finally { Date.now = originalNow }
  assert.equal(expired.ok, false)
  assert.equal((await action('status')).ok, true)

  assert.deepEqual(await call('platform/pet', { deviceId, enabled: false }), { deviceIds: [] })
  assert.equal((await action('status')).ok, false)
  assert.equal((await upload()).status, 403)
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
  await call('enrollment/decision', { deviceId, decision: 'revoke' })
  await closed
  assert.equal((await upload()).status, 403)
})
