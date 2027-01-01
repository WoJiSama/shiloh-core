import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import WebSocket from 'ws'
import { shareableWorkflowPlan } from '../dist/backend/modules/jobs/cliLiveWindow.js'
import { createWorkflowDeviceBridge } from '../dist/backend/modules/workflows/infrastructure/workflowDeviceBridge.js'
import { platformServices } from '../dist/backend/bootstrap/platformServices.js'
import { openPlatformHub } from '../dist/backend/bootstrap/platformHub.js'
import { initializeStandardHost, readStandardConfig } from '../dist/backend/bootstrap/standaloneStandardHost.js'
import { freezePlatformState } from '../scripts/lib/platform-recovery.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const token = 'synthetic-workflow-worker-fixture-token'
const cost = 3
const worktreeRunIds = ['detached', 'expired', 'unreleased']
const workspace = runId => 'workspace-' + runId
const plans = JSON.parse(await readFile(new URL('./fixtures/desktopWorkflowPlans.json', import.meta.url), 'utf8'))

test('complete desktop plans distinguish model unit prices from credentials across line breaks and UTF-8 limits', () => {
  for (const value of plans.accepted) assert.equal(shareableWorkflowPlan(value), true, value)
  for (const value of plans.rejected) assert.equal(shareableWorkflowPlan(value), false, value)
  assert.equal(shareableWorkflowPlan('a'.repeat(8192)), true)
  assert.equal(shareableWorkflowPlan('文'.repeat(2731)), false)
})

async function fixture(t) {
  const folder = await mkdtemp(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT || process.cwd(), '.build-hespera-recovery-'))
  const config = path.join(folder, 'config', 'agent-config.sqlite')
  const devices = path.join(folder, 'devices.json')
  initializeStandardHost(config)
  await writeFile(devices, JSON.stringify({ devices: [{
    deviceId: 'worker', tokenSha256: digest(token),
    workspaces: worktreeRunIds.map(runId => ({
      workspaceId: workspace(runId), profileId: 'profile', adapter: 'codex',
      sessionId: '02480000-abcd-1111-aaaa-0123456789ab', allowWrite: true, worktreeId: 'worktree', runId,
    })).concat([{ workspaceId: 'planning', profileId: 'profile', adapter: 'codex', sessionId: 'default' }]),
  }] }), { mode: 0o600 })
  const { identity, instance, dataDir } = readStandardConfig(config, {})
  const signal = new AbortController().signal
  const hubs = []
  t.after(async () => {
    for (const hub of hubs) await hub.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 4 })
  })
  return {
    database: path.join(dataDir, 'shiloh-platform.sqlite'),
    async open(modelKey) {
      const host = modelKey ? { model: { baseUrl: 'https://example.invalid/v1', name: 'test', apiKeyEnv: 'SHILOH_MODEL_FIXTURE' } } : {}
      const hub = await openPlatformHub({ identity, instance, dataDir, host, signal,
        env: { SHILOH_WORKFLOW_UNIT_BUDGET: '20', SHILOH_WORKFLOW_DEVICES_CONFIG: devices, SHILOH_MODEL_FIXTURE: modelKey },
        onLost() { assert.fail('unexpected host lease loss') } })
      hubs.push(hub)
      const actor = await hub.auth.authenticatedOwner('console', 'workflow-test-owner', signal)
      return { hub, actor }
    },
  }
}

async function claimWrite(hub, actor, runId, planning = false) {
  await hub.engine.save(actor, {
    id: runId, title: 'Bounded write', limits: { maxSteps: 5, maxBudget: cost, maxTimeMs: 1000 },
    nodes: [
      { id: 'start', kind: 'trigger', label: 'Start', triggerMode: 'manual' },
      { id: 'write', kind: 'cli', label: 'Write', goal: 'Update the worktree.', cost,
        target: { tool: 'codex', permission: planning ? 'approve-write' : 'worktree',
          workspaceId: planning ? 'planning' : workspace(runId), deviceId: 'worker' } },
      { id: 'finish', kind: 'finish', label: 'Finish' },
    ],
    edges: [{ id: 'begin', from: 'start', to: 'write' }, { id: 'end', from: 'write', to: 'finish' }],
  })
  const run = await hub.engine.trigger(actor, runId, { requestId: runId })
  if (!planning) {
    const waiting = run.steps.find(step => step.state === 'WAITING_APPROVAL')
    assert(waiting)
    await hub.engine.decide(actor, runId, { action: 'approve', stepId: waiting.id })
  }
  const claim = await hub.engine.claim(actor, runId)
  assert(claim)
  return claim
}

async function lockCount(hub, actor, claim) {
  const locks = await hub.db.query('SELECT execution_id FROM sql_exec_write_locks WHERE tenant_id=? AND owner_user_id=? AND execution_id=?',
    [actor.tenantId, actor.ownerUserId, claim.leaseId])
  return locks.length
}

test('stopped, deadline-paused, and offline-recovered unknown writes release their frozen budget and locks', async t => {
  for (const reason of ['stopped', 'deadline', 'offline']) await t.test(reason, async testCase => {
    testCase.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const fixtureData = await fixture(testCase)
    let { hub, actor } = await fixtureData.open()
    const runId = 'run-' + reason
    const claim = await claimWrite(hub, actor, runId)
    assert.equal(await lockCount(hub, actor, claim), 3)
    if (reason === 'stopped') {
      await hub.decide(actor, runId, { action: 'stop' })
      await hub.engine.complete(actor, runId, claim.stepId, { leaseId: claim.leaseId, status: 'unknown' })
    } else if (reason === 'deadline') {
      testCase.mock.timers.tick(1001)
    } else {
      await hub.close()
      const db = new DatabaseSync(fixtureData.database)
      try { assert.equal(freezePlatformState(db).workflow_runs, 1) }
      finally { db.close() }
      const reopened = await fixtureData.open()
      hub = reopened.hub
      actor = reopened.actor
    }
    const frozen = await hub.engine.getRun(actor, runId)
    const expectedStatus = reason === 'deadline' ? 'PAUSED' : 'STOPPED'
    assert.equal(frozen.status, expectedStatus)
    assert.equal(frozen.steps.find(step => step.id === claim.stepId).state, 'UNKNOWN')
    assert.equal(frozen.budgetUsed, cost)
    assert.equal((await hub.budgets.reservations(actor, 'UNKNOWN')).length, 1)
    assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: cost, used: 0 })
    assert.equal(await lockCount(hub, actor, claim), 3)
    await assert.rejects(hub.decide(actor, runId, { action: 'settle_late_success', stepId: claim.stepId }),
      { code: 'conflict', message: 'A successful late device receipt is required' })
    assert.deepEqual(await hub.engine.getRun(actor, runId), frozen)
    const decision = { action: 'mark_not_executed', stepId: claim.stepId }
    const reconciled = await hub.decide(actor, runId, decision)
    assert.equal(reconciled.status, expectedStatus)
    assert.equal(reconciled.pauseReason, frozen.pauseReason)
    assert.equal(reconciled.budgetUsed, 0)
    assert.equal(reconciled.steps.find(step => step.id === claim.stepId).state, 'FAILED')
    assert.equal(await lockCount(hub, actor, claim), 0)
    assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: 0, used: 0 })
    assert.equal((await hub.budgets.reservations(actor, 'REFUNDED')).length, 1)
    assert.equal((await hub.executions.getTask({ ...actor, taskId: claim.stepId })).remainingBudget, cost)
    assert.equal((await hub.executions.getExecution({ ...actor, executionId: claim.leaseId })).status, 'failed')
    const receipts = await hub.executions.listReceipts({ ...actor, executionId: claim.leaseId })
    assert.equal(receipts.find(receipt => receipt.source === 'manual').verifiedBy, actor.actorUserId)
    await assert.rejects(hub.decide(actor, runId, decision), /conflict/)
    await assert.rejects(hub.decide(actor, runId, { action: 'retry', stepId: claim.stepId }), /conflict/)
    await assert.rejects(hub.decide(actor, runId, { action: 'approve', stepId: claim.stepId }), /conflict/)
    assert.equal(await hub.engine.claim(actor, runId), undefined)
  })
})

function frame(socket, type) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('message', receive)
      socket.off('close', disconnected)
    }
    function receive(data) {
      const message = JSON.parse(String(data))
      if (message.type !== type) return
      cleanup()
      resolve(message)
    }
    function disconnected(code, reason) {
      cleanup()
      reject(new Error(`Socket closed before ${type} with ${code} ${reason}`))
    }
    socket.on('message', receive)
    socket.on('close', disconnected)
  })
}

async function deviceServer(t, hub) {
  const server = createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const briefing = await hub.rawDevices.claimBriefing(request, JSON.parse(Buffer.concat(chunks).toString('utf8')))
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(briefing))
    } catch {
      response.writeHead(403).end()
    }
  })
  hub.rawDevices.attachToHttpServer(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = '127.0.0.1:' + server.address().port
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  async function connect() {
    const socket = new WebSocket('ws://' + origin + '/ws/devices/v2')
    sockets.push(socket)
    await once(socket, 'open')
    const welcome = frame(socket, 'welcome')
    const ids = ['cli.workflow.v1', 'cli.turn.v1', 'cli.interrupt.v1', 'task.receipt']
    socket.send(JSON.stringify({ type: 'hello', versions: [2], deviceId: 'worker', token,
      capabilities: ids.map(id => ({ id, riskTier: 'L2_CONFIRM_REQUIRED' })) }))
    await welcome
    return socket
  }
  return { origin, connect }
}

test('reconnected workflow devices archive expired and reconciled receipts without advancing execution', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { hub, actor } = await (await fixture(t)).open()
  const { origin, connect } = await deviceServer(t, hub)
  for (const runId of worktreeRunIds) {
    const socket = await connect()
    const claim = await claimWrite(hub, actor, runId)
    const pendingOffer = frame(socket, 'cli_turn_offer')
    const completion = hub.devices.execute(claim, actor.signal, () => {})
    const offer = await pendingOffer
    const receipt = { type: 'receipt', executionId: claim.leaseId, leaseGeneration: offer.leaseGeneration,
      status: 'succeeded', evidenceSha256: digest(runId + ' output') }
    if (runId === 'unreleased') {
      const denied = await fetch('http://' + origin + '/device/v2/cli-briefing', { method: 'POST',
        headers: { authorization: 'Bearer invalid-device-token', 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: 'worker', briefingId: offer.briefingId }) })
      assert.equal(denied.status, 403)
      const failed = { ...receipt, status: 'failed', evidenceSha256: digest('briefing-not-received') }
      for (let attempt = 0; attempt < 2; attempt++) {
        const pendingAck = frame(socket, 'receipt_ack')
        socket.send(JSON.stringify(failed))
        assert.deepEqual(await pendingAck, { type: 'receipt_ack', executionId: claim.leaseId,
          leaseGeneration: offer.leaseGeneration, disposition: 'duplicate' })
      }
      assert.equal((await completion).notStarted, true)
      const rejected = once(socket, 'close')
      socket.send(JSON.stringify(receipt))
      assert.equal((await rejected)[0], 4002)
      assert.deepEqual(await hub.executions.listReceipts({ ...actor, executionId: claim.leaseId }), [])
      continue
    }
    const briefing = await fetch('http://' + origin + '/device/v2/cli-briefing', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'worker', briefingId: offer.briefingId }) })
    assert.equal(briefing.status, 200)
    assert.deepEqual(await briefing.json(), { prompt: 'Update the worktree.' })
    const disconnected = once(socket, 'close')
    socket.close()
    await disconnected
    const unknown = await completion
    assert.equal(unknown.status, 'unknown')
    assert.deepEqual(unknown.output.errors, ['workflow_device_disconnected'])
    await hub.engine.complete(actor, runId, claim.stepId, unknown)
    if (runId === 'expired') {
      t.mock.timers.tick(1001)
      assert.equal((await hub.engine.getRun(actor, runId)).pauseReason, 'deadline')
    } else {
      await hub.decide(actor, runId, { action: 'stop' })
      await hub.decide(actor, runId, { action: 'mark_not_executed', stepId: claim.stepId })
    }
    const state = await hub.engine.getRun(actor, runId)
    const budget = await hub.budgets.budget(actor, 'workflow-units')
    const locks = await lockCount(hub, actor, claim)
    const execution = { ...actor, executionId: claim.leaseId }
    const prior = await hub.executions.listReceipts(execution)
    assert(prior.some(receipt => receipt.source === 'device' && receipt.status === 'unknown'))
    const reconnect = await connect()
    for (const disposition of ['accepted', 'duplicate']) {
      const acknowledgement = frame(reconnect, 'receipt_ack')
      reconnect.send(JSON.stringify(receipt))
      assert.deepEqual(await acknowledgement, { type: 'receipt_ack', executionId: claim.leaseId,
        leaseGeneration: offer.leaseGeneration, disposition })
    }
    const receipts = await hub.executions.listReceipts(execution)
    assert.equal(receipts.length, prior.length + 1)
    assert(receipts.some(receipt => receipt.source === 'device' && receipt.status === 'succeeded'))
    assert.deepEqual(await hub.engine.getRun(actor, runId), state)
    assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), budget)
    assert.equal(await lockCount(hub, actor, claim), locks)
    assert.equal((await hub.executions.getExecution(execution)).status, runId === 'expired' ? 'unknown' : 'failed')
    assert.equal(await hub.engine.claim(actor, runId), undefined)
    if (runId === 'expired') {
      await assert.rejects(hub.decide(actor, runId, { action: 'mark_not_executed', stepId: claim.stepId }),
        { code: 'conflict', message: 'Late device receipt reports successful execution' })
      assert.deepEqual(await hub.engine.getRun(actor, runId), state)
      assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), budget)
      assert.equal(await lockCount(hub, actor, claim), locks)
    }
    const conflicting = once(reconnect, 'close')
    reconnect.send(JSON.stringify({ ...receipt, evidenceSha256: digest('changed evidence') }))
    assert.equal((await conflicting)[0], 4002)
    assert.deepEqual(await hub.executions.listReceipts(execution), receipts)
    if (runId === 'expired') {
      const guard = { principal: { id: 'workflow-test-owner', via: 'session' }, signal: actor.signal, ensureCurrent() {} }
      const services = platformServices(hub)
      const handle = (op, request) => services.find(s => s.operation === 'workflows.' + op).handle(request, guard)
      const before = await handle('run', { query: { runId } })
      assert.equal(before.value.steps.find(step => step.id === claim.stepId).lateSuccess, true)
      const decision = { action: 'settle_late_success', stepId: claim.stepId }
      const settled = await handle('decide', { body: { runId, decision } })
      assert.equal(settled.value.status, 'PAUSED')
      assert.equal(settled.value.pauseReason, 'deadline')
      assert.equal(settled.value.steps.find(step => step.id === claim.stepId).state, 'SUCCEEDED')
      assert.equal((await hub.executions.getExecution(execution)).status, 'succeeded')
      assert.equal(await lockCount(hub, actor, claim), 0)
      assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: 0, used: cost })
      assert.equal(await hub.engine.claim(actor, runId), undefined)
      await assert.rejects(handle('decide', { body: { runId, decision } }), { code: 'conflict' })
    }
  }
})

async function offerPlan(hub, actor, server, runId, text) {
  const socket = await server.connect()
  const claim = await claimWrite(hub, actor, runId, true)
  const pending = frame(socket, 'cli_turn_offer')
  const completion = hub.devices.execute(claim, actor.signal, () => {})
  const offer = await pending
  assert.equal(offer.workflowPhase, 'plan')
  const briefing = await fetch('http://' + server.origin + '/device/v2/cli-briefing', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId: 'worker', briefingId: offer.briefingId }),
  })
  assert.equal(briefing.status, 200)
  assert.deepEqual(await briefing.json(), { prompt: 'Update the worktree.' })
  const receipt = { type: 'receipt', executionId: claim.leaseId, leaseGeneration: offer.leaseGeneration,
    ...(text === undefined
      ? { status: 'failed', evidenceSha256: digest('workflow_plan_rejected') }
      : { status: 'succeeded', evidenceSha256: digest('completed'), workflowPlan: text, workflowSessionId: 'plan-session' }) }
  return { socket, completion, claim, receipt, expiry: offer.expiresAt }
}

async function deliverPlan(socket, receipt, disposition = 'duplicate') {
  const ack = frame(socket, 'receipt_ack')
  socket.send(JSON.stringify(receipt))
  assert.deepEqual(await ack, { type: 'receipt_ack', executionId: receipt.executionId,
    leaseGeneration: receipt.leaseGeneration, disposition })
  assert.equal(socket.readyState, WebSocket.OPEN)
}

test('plan receipts ACK prices, fail closed on sensitive text and survive lost ACKs throughout the desktop replay window',
  { timeout: 20_000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const store = await fixture(t)
    let { hub, actor } = await store.open()
    let server = await deviceServer(t, hub)
    const prices = await offerPlan(hub, actor, server, 'prices', plans.accepted[0])
    await deliverPlan(prices.socket, prices.receipt, 'accepted')
    const valid = await prices.completion
    assert.equal(valid.status, 'success')
    assert.deepEqual(valid.output.taskBook, { content: plans.accepted[0], sha256: digest(plans.accepted[0]) })
    const approved = await hub.engine.getRun(actor, 'prices')
    assert.equal(approved.steps.find(step => step.id === prices.claim.stepId).state, 'SUCCEEDED')
    assert.equal(approved.steps.find(step => step.phase === 'execute').state, 'WAITING_APPROVAL')
    assert.equal((await hub.executions.getExecution({ ...actor, executionId: prices.claim.leaseId })).status, 'succeeded')

    const rejected = await offerPlan(hub, actor, server, 'rejected', plans.rejected[0])
    await deliverPlan(rejected.socket, rejected.receipt)
    const failed = await rejected.completion
    assert.equal(failed.status, 'failure')
    assert.deepEqual(failed.output.errors, ['workflow_plan_rejected'])
    assert.equal(failed.output.taskBook, undefined)
    assert.equal(failed.output.sessionRef, undefined)
    await deliverPlan(await server.connect(), rejected.receipt)

    const local = await offerPlan(hub, actor, server, 'local')
    await deliverPlan(local.socket, local.receipt)
    assert.deepEqual((await local.completion).output.errors, ['workflow_plan_rejected'])

    const late = []
    for (const delay of [1, 3_600_000, 86_400_000 - 1]) {
      const item = await offerPlan(hub, actor, server, 'late-' + delay, plans.rejected[0])
      const closed = once(item.socket, 'close')
      item.socket.close()
      await closed
      const lost = await item.completion
      assert.equal(lost.status, 'unknown')
      await hub.engine.complete(actor, item.claim.runId, item.claim.stepId, lost)
      late.push({ ...item, delay })
    }
    for (const item of late) {
      // Reopen at the simulated instant so the Hub itself has a fresh host lease.
      await hub.close()
      t.mock.timers.tick(item.expiry + item.delay - Date.now())
      ;({ hub, actor } = await store.open())
      server = await deviceServer(t, hub)
      const socket = await server.connect()
      assert.equal(Date.now() - item.expiry, item.delay)
      await deliverPlan(socket, rejected.receipt)
      await deliverPlan(socket, item.receipt)
      await deliverPlan(socket, item.receipt)
      for (const { claim } of [rejected, local, item]) {
        const run = await hub.engine.getRun(actor, claim.runId)
        const exec = { ...actor, executionId: claim.leaseId }
        const expected = claim === item.claim ? 'UNKNOWN' : 'FAILED'
        assert.equal(run.steps.find(step => step.id === claim.stepId).state, expected)
        assert(!run.steps.some(step => step.phase === 'execute'))
        assert.equal((await hub.executions.getExecution(exec)).status, expected.toLowerCase())
        const intent = await hub.executions.getDispatchIntent(exec)
        assert.equal(intent.payload.rejectionReason, 'workflow_plan_rejected')
        const receipts = await hub.executions.listReceipts(exec)
        assert.equal(receipts.filter(r => r.status === 'failed').length, 1)
        assert(!receipts.some(r => r.status === 'succeeded'))
        assert(!JSON.stringify([run, intent, receipts]).includes('fixture-value'))
      }
    }
  })

test('a rejected plan is not acknowledged on rollback and cannot be archived against a non-plan release',
  { timeout: 10_000 }, async t => {
    const { hub, actor } = await (await fixture(t)).open()
    const server = await deviceServer(t, hub)
    const { socket, receipt, completion, claim } = await offerPlan(hub, actor, server, 'rollback', plans.rejected[0])
    const exec = { ...actor, executionId: claim.leaseId }
    await hub.db.execute("CREATE TEMP TRIGGER fail_plan BEFORE INSERT ON sql_exec_receipts " +
      "WHEN NEW.receipt_state='failed' BEGIN SELECT RAISE(ABORT, 'test storage failure'); END")
    const acked = []
    socket.on('message', value => { if (JSON.parse(String(value)).type === 'receipt_ack') acked.push(value) })
    const closed = once(socket, 'close')
    socket.send(JSON.stringify(receipt))
    await closed
    assert.deepEqual(acked, [])
    assert.deepEqual(await hub.executions.listReceipts(exec), [])
    assert.equal((await hub.executions.getDispatchIntent(exec)).payload.rejectionReason, undefined)
    await hub.db.execute('DROP TRIGGER fail_plan')
    const lost = await completion
    assert.equal(lost.status, 'unknown')
    await hub.engine.complete(actor, claim.runId, claim.stepId, lost)
    await deliverPlan(await server.connect(), receipt)
    assert.equal((await hub.executions.getDispatchIntent(exec)).payload.rejectionReason, 'workflow_plan_rejected')

    const other = await claimWrite(hub, actor, 'detached')
    const binding = { ...actor, executionId: other.leaseId, leaseGeneration: 1, deviceId: 'worker', now: Date.now() }
    await hub.executions.releaseWorkflowBriefing({ ...binding, phase: 'run' })
    await assert.rejects(hub.executions.archiveWorkflowReceipt({ ...binding, status: 'failed', hasPlan: true,
      planRejected: true, evidenceSha256: digest('fixture') }), /no matching briefing release/)
    assert.deepEqual(await hub.executions.listReceipts(binding), [])
  })

test('a permanent plan rejection survives a lost ACK and a change to the Hub text policy', { timeout: 10_000 }, async t => {
  const store = await fixture(t)
  const first = await store.open('fixture-protected-value')
  const server = await deviceServer(t, first.hub)
  const item = await offerPlan(first.hub, first.actor, server, 'rotation', 'Review fixture-protected-value today.')
  await deliverPlan(item.socket, item.receipt)
  assert.equal((await item.completion).status, 'failure')
  await first.hub.close()

  const { hub, actor } = await store.open('fixture-new-value')
  const socket = await (await deviceServer(t, hub)).connect()
  await deliverPlan(socket, item.receipt)
  const conflict = once(socket, 'close')
  socket.send(JSON.stringify({ ...item.receipt, workflowPlan: item.receipt.workflowPlan + ' Changed.' }))
  assert.equal((await conflict)[0], 4002)
  const receipts = await hub.executions.listReceipts({ ...actor, executionId: item.claim.leaseId })
  assert.deepEqual(receipts.map(r => r.status), ['failed'])
})

test('workflow settlement shares the transaction clock across the last millisecond of a lease', async t => {
  for (const boundary of ['last-ms', 'expired', 'previously-frozen', 'revoked']) await t.test(boundary, async tc => {
    tc.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const { hub, actor } = await (await fixture(tc)).open()
    const claim = await claimWrite(hub, actor, boundary)
    const exec = { ...actor, executionId: claim.leaseId }
    const result = { leaseId: claim.leaseId, status: 'success', output: { exitCode: 0 } }
    const last = boundary === 'last-ms'
    tc.mock.timers.tick(last || boundary === 'revoked' ? 999 : 1000)
    if (boundary === 'revoked') {
      assert.equal(await hub.executions.expireLeases({ ...actor, deviceId: 'worker', now: Date.now() }), 1)
      assert.equal((await hub.engine.getRun(actor, boundary)).steps.find(s => s.id === claim.stepId).state, 'RUNNING')
    }
    if (last) {
      const original = hub.engine.options.onCompleteTx
      hub.engine.options.onCompleteTx = (...args) => {
        tc.mock.timers.tick(1)
        assert.equal(args[4], claim.leaseUntilMs - 1)
        return original(...args)
      }
    }
    if (boundary === 'previously-frozen') await hub.engine.getRun(actor, boundary)
    const run = await hub.engine.complete(actor, boundary, claim.stepId, result)
    const row = await hub.executions.getExecution(exec)
    assert.equal(run.steps.find(s => s.id === claim.stepId).state, last ? 'SUCCEEDED' : 'UNKNOWN')
    assert.equal(run.status, last ? 'SUCCEEDED' : 'PAUSED')
    assert.equal(row.status, last ? 'succeeded' : 'unknown')
    if (last) assert.equal(row.finishedAt, claim.leaseUntilMs - 1)
    else {
      assert.equal(run.steps.some(s => s.nodeId === 'finish'), false)
      assert.equal(await lockCount(hub, actor, claim), 3)
      assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: cost, used: 0 })
      await hub.engine.complete(actor, boundary, claim.stepId, result)
      assert.equal((await hub.executions.listReceipts(exec)).filter(r => r.status === 'succeeded').length, 1)
      await assert.rejects(hub.decide(actor, boundary, { action: 'settle_executed_failure', stepId: claim.stepId }), { code: 'conflict' })
      if (boundary === 'revoked') await hub.decide(actor, boundary, { action: 'stop' })
      await hub.decide(actor, boundary, { action: 'settle_late_success', stepId: claim.stepId })
      assert.equal(await hub.engine.claim(actor, boundary), undefined)
    }
    assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: 0, used: cost })
    assert.equal(await lockCount(hub, actor, claim), 0)
  })
})

test('verified executed failures close unknown writes without refunds or successors', async t => {
  for (const runId of ['late-failed', 'operator-verified']) await t.test(runId, async tc => {
    tc.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const { hub, actor } = await (await fixture(tc)).open()
    const claim = await claimWrite(hub, actor, runId)
    const exec = { ...actor, executionId: claim.leaseId, deviceId: 'worker', leaseGeneration: 1, now: Date.now() }
    const guard = { principal: { id: 'workflow-test-owner', via: 'session' }, signal: actor.signal, ensureCurrent() {} }
    const handle = (op, request) => platformServices(hub).find(s => s.operation === 'workflows.' + op).handle(request, guard)
    const decide = action => handle('decide', { body: { runId, decision: { action, stepId: claim.stepId } } })
    if (runId === 'late-failed') await hub.executions.releaseWorkflowBriefing({ ...exec, phase: 'run' })
    await hub.engine.complete(actor, runId, claim.stepId, { leaseId: claim.leaseId, status: 'unknown' })
    if (runId === 'late-failed') {
      await hub.executions.archiveWorkflowReceipt({ ...exec, status: 'failed', evidenceSha256: digest('failed'), hasPlan: false })
      const before = (await handle('run', { query: { runId } })).value
      assert.equal(before.steps.find(s => s.id === claim.stepId).lateFailure, true)
      await assert.rejects(decide('mark_not_executed'), { code: 'conflict' })
      await assert.rejects(decide('settle_late_success'), { code: 'conflict' })
    }
    assert.equal(await lockCount(hub, actor, claim), 3)
    const { value: run } = await decide('settle_executed_failure')
    assert.equal(run.status, 'STOPPED')
    assert.equal(run.steps.find(s => s.id === claim.stepId).state, 'FAILED')
    assert.equal(run.steps.some(s => s.nodeId === 'finish'), false)
    assert.equal((await hub.executions.getExecution(exec)).status, 'failed')
    assert.equal((await hub.executions.listReceipts(exec)).find(r => r.source === 'manual').verifiedBy, actor.actorUserId)
    assert.equal(await lockCount(hub, actor, claim), 0)
    assert.deepEqual(await hub.budgets.budget(actor, 'workflow-units'), { limit: 20, held: 0, used: cost })
    assert.equal(await hub.engine.claim(actor, runId), undefined)
    for (const action of ['retry', 'settle_executed_failure']) await assert.rejects(decide(action), { code: 'conflict' })
  })
})

test('a startup failure racing a pending briefing waits for the release transaction before ACK', { timeout: 10_000 }, async t => {
  const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
  const controller = new AbortController()
  const releasing = Promise.withResolvers(), observed = Promise.withResolvers(), finish = Promise.withResolvers()
  let released = false, completed
  const bridge = createWorkflowDeviceBridge({
    rootScope: scope, signal: controller.signal, allowsText: () => true, enabled: () => true,
    canExecute: () => true, privateDesktop: () => false,
    devices: [{ deviceId: 'worker', tokenSha256: digest(token), workspaces: [
      { workspaceId: 'project', adapter: 'codex', profileId: 'profile', sessionId: 'default' },
    ] }],
    ledger: {
      lease: async () => 1, receiptScope: async () => scope,
      async releaseBriefing() { releasing.resolve(); await finish.promise; released = true },
      async briefingUnreleased() { observed.resolve(); return !released },
      async complete(_claim, result) { assert.equal(released, true); completed = result },
      hasReceipt: async () => !!completed,
      archiveReceipt: async () => assert.fail('unexpected archival'),
    },
  })
  const server = createServer()
  bridge.attachToHttpServer(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = '127.0.0.1:' + server.address().port
  const socket = new WebSocket('ws://' + origin + '/ws/devices/v2')
  t.after(async () => {
    finish.resolve()
    controller.abort()
    socket.terminate()
    await bridge.close()
    await new Promise(resolve => server.close(resolve))
  })
  await once(socket, 'open')
  const welcome = frame(socket, 'welcome')
  const ids = ['cli.workflow.v1', 'cli.turn.v1', 'cli.interrupt.v1', 'task.receipt']
  socket.send(JSON.stringify({ type: 'hello', versions: [2], deviceId: 'worker', token,
    capabilities: ids.map(id => ({ id, riskTier: 'L2_CONFIRM_REQUIRED' })) }))
  await welcome
  const pending = frame(socket, 'cli_turn_offer')
  const done = bridge.execute({
    runId: 'run', stepId: 'step', leaseId: 'claim', leaseUntilMs: Date.now() + 15_000,
    node: { kind: 'cli', goal: 'Read the report.', target: { workspaceId: 'project', deviceId: 'worker', tool: 'codex', permission: 'read-only' } },
    blackboard: { trigger: {}, input: [], shared: [] },
  }, controller.signal, () => {})
  const offer = await pending
  const release = bridge.claimBriefing({ headers: { authorization: 'Bearer ' + token, host: origin },
    socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' } },
  { deviceId: 'worker', briefingId: offer.briefingId })
  await releasing.promise
  const ack = frame(socket, 'receipt_ack')
  socket.send(JSON.stringify({ type: 'receipt', executionId: offer.executionId, leaseGeneration: 1,
    status: 'failed', evidenceSha256: digest('briefing-not-received') }))
  await observed.promise
  finish.resolve()
  assert.equal((await release).prompt, 'Read the report.')
  assert.equal((await ack).disposition, 'accepted')
  assert.equal((await done).status, 'failure')
  assert.equal(completed.notStarted, undefined)
  assert.equal(socket.readyState, WebSocket.OPEN)
})
