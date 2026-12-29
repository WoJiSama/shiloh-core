import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createPlatformDevices } from '../../apps/server/bootstrap/platformDevices.js'
import type { CliTurnOffer } from '../../packages/core/contracts/deviceProtocolV2.js'
import type { WorkflowClaim } from '../../packages/core/contracts/workflows.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { createSqlExecutionStore } from '../../packages/core/storage-sql/execution/infrastructure/execution.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'

const scope = { tenantId: 'fixture-tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const sessionId = '02480000-abcd-1111-aaaa-0123456789ab'
const token = 'synthetic-token-with-at-least-32-characters'
const second = 'synthetic-second-token-with-at-least-32-characters'
const capabilities = ['cli.turn.v1', 'cli.interrupt.v1', 'session.watch.v1', 'session.live.v1', 'task.receipt']
const riskTier = 'L2_CONFIRM_REQUIRED'
const prompt = 'Review the changes.\r\nKeep this line.\n'
function claim(): WorkflowClaim {
  return { runId: 'run', stepId: 'step', leaseId: 'workflow-lease', leaseUntilMs: Date.now() + 5000,
    node: { id: 'cli', kind: 'cli', label: 'Review', target: { workspaceId: 'workspace', tool: 'codex', deviceId: 'new', permission: 'read-only' } },
    blackboard: { trigger: { taskBook: { content: prompt, sha256: digest(prompt) } }, input: [], shared: [] } }
}

test('workflow device enforces negotiation and identity, commits before release, and acknowledges idempotently', { timeout: 10000 }, async t => {
  const db = await openDatabase(':memory:')
  const dir = await mkdtemp(path.join(tmpdir(), 'shiloh-device-'))
  const file = path.join(dir, 'fixture.json')
  await writeFile(file, JSON.stringify({ devices: [
    { deviceId: 'new', tokenSha256: digest(token), workspaces: [{ workspaceId: 'workspace', profileId: 'review', adapter: 'codex', sessionId }] },
    { deviceId: 'old', tokenSha256: digest(second), workspaces: [{ workspaceId: 'workspace', profileId: 'review', adapter: 'codex', sessionId }] },
  ] }), { mode: 0o600 })
  await migratePlatform(db, 'apply')
  const host = new AbortController()
  const executions = createSqlExecutionStore(db)
  const devices = createPlatformDevices({ db, scope, signal: host.signal,
    env: { SHILOH_WORKFLOW_DEVICES_CONFIG: file }, allowsText: () => true,
    async complete(input, result) {
      await executions.acceptReceipt({ ...scope, deviceId: 'new', executionId: input.leaseId, leaseGeneration: 1,
        now: Date.now(), status: result.status === 'success' ? 'succeeded' : 'failed',
        evidenceSha256: digest(JSON.stringify(result)) })
    },
  })
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = await devices.claimBriefing(req, JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
    } catch (error) {
      const code = (error as { code?: string }).code
      res.writeHead(code === 'unauthorized' ? 401 : 403).end()
    }
  })
  devices.attachToHttpServer(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await devices.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await db.close()
    await rm(dir, { force: true, recursive: true })
  })
  const address = server.address()
  assert(address && typeof address === 'object')
  const base = '127.0.0.1:' + address.port

  function wait(ws: WebSocket, kind: string): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
      const listener = (raw: WebSocket.RawData) => {
        const frame = JSON.parse(String(raw))
        if (frame.type === kind) { ws.off('message', listener); resolve(frame) }
      }
      ws.on('message', listener)
    })
  }
  async function connect(id: string, secret: string, modern: boolean) {
    const ws = new WebSocket('ws://' + base + '/ws/devices/v2')
    await once(ws, 'open')
    const welcome = wait(ws, 'welcome')
    const names = [...capabilities, ...(modern ? ['cli.workflow.v1'] : [])]
    ws.send(JSON.stringify({ type: 'hello', versions: [2], deviceId: id, token: secret,
      capabilities: names.map(name => ({ id: name, riskTier })) }))
    await welcome
    return ws
  }
  const self = { deviceId: 'hub', name: 'Hub', kind: 'HubSelfNode', environment: 'process' } as const
  const configured = devices.enrollmentList(self)
  assert.deepEqual(configured.devices.map(device => [device.deviceId, device.online]), [['new', false], ['old', false]])
  const publicJson = JSON.stringify(configured)
  assert(!publicJson.includes(token) && !publicJson.includes(digest(token)) && !publicJson.includes(sessionId))
  const old = await connect('old', second, false)
  assert.deepEqual(devices.online(), [])
  const olderNode = devices.nodesList().nodes.find(device => device.deviceId === 'old')!
  assert.equal(olderNode.status, 'online')
  assert.equal(olderNode.workflowReady, false)
  assert(olderNode.capabilities.some(cap => cap.id === 'cli.turn.v1'))
  const oldClaim = claim()
  oldClaim.node.target!.deviceId = 'old'
  assert.equal(devices.eligible(oldClaim), false)

  const ws = await connect('new', token, true)
  assert.deepEqual(devices.online(), ['new'])
  const input = { ...claim(), phase: 'plan' as const }
  assert.equal(devices.eligible(input), true)
  const denied = await devices.execute(input, host.signal, () => {})
  assert.equal(denied.status, 'failure')
  const now = Date.now()
  await executions.createTask({ ...scope, deviceId: 'new', taskId: input.stepId, subject: 'approved', workspaceId: 'workspace',
    agentId: 'agent', principalId: 'owner', correlationId: input.runId, policyVersion: 'codex',
    deadlineMs: input.leaseUntilMs, budgetUnits: 0, maxAttempts: 1, now })
  await executions.requestApproval({ ...scope, taskId: input.stepId, approvalId: input.stepId, expectedAttempt: 1, now })
  await executions.approveAndDispatch({ ...scope, approvalId: input.stepId, executionId: input.leaseId,
    leaseExpiresAt: input.leaseUntilMs, dispatchPayload: { taskId: input.stepId }, now })
  await executions.startExecution({ ...scope, deviceId: 'new', executionId: input.leaseId, leaseGeneration: 1, now })
  const controller = new AbortController()
  const pendingOffer = wait(ws, 'cli_turn_offer')
  const events: string[] = []
  const completion = devices.execute(input, controller.signal, text => events.push(text))
  const offer = await pendingOffer as unknown as CliTurnOffer
  assert.equal(offer.executionId, input.leaseId)
  assert.equal(offer.taskId, input.stepId)
  assert.equal(devices.nodesList().nodes.find(device => device.deviceId === 'new')?.status, 'running')
  assert.equal(offer.workflowPhase, 'plan')
  assert.equal((await db.query('SELECT * FROM sql_exec_approvals')).length, 1)
  assert.equal((await db.one('SELECT execution_state FROM sql_exec_runs WHERE execution_id=?', [offer.executionId]))?.execution_state, 'running')
  assert.equal(devices.eligible(input), false)
  const request = (deviceId: string, secret: string) => fetch('http://' + base + '/device/v2/cli-briefing', {
    method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
    body: JSON.stringify({ deviceId, briefingId: offer.briefingId }),
  })
  assert.equal((await request('new', second)).status, 401)
  assert.equal((await request('old', second)).status, 403)
  const credit = wait(ws, 'live_credit')
  const response = await request('new', token)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { prompt })
  assert.equal((await db.one('SELECT execution_state FROM sql_exec_runs WHERE execution_id=?', [offer.executionId]))?.execution_state, 'running')
  assert.equal((await request('new', token)).status, 403)
  await credit

  const binding = { executionId: offer.executionId, leaseGeneration: offer.leaseGeneration }
  const delta = (seq: number, text: string) => JSON.stringify({ ...binding, type: 'cli_live', kind: 'output', seq, text })
  ws.send(delta(1, 'api_'))
  ws.send(delta(2, 'key: split-data'))
  ws.send(delta(3, 'review complete'))
  const plan = 'Review the diff before approval.'
  const receipt = { ...binding, type: 'receipt', status: 'succeeded', evidenceSha256: digest('fixture'),
    workflowPlan: plan, workflowSessionId: sessionId }
  const ack = wait(ws, 'receipt_ack')
  ws.send(JSON.stringify(receipt))
  assert.equal((await ack).disposition, 'accepted')
  const result = await completion
  assert.equal(result.status, 'success')
  assert.deepEqual(result.output?.taskBook, { content: plan, sha256: digest(plan) })
  assert(result.output?.sessionRef?.endsWith(':' + sessionId))
  const continued = claim()
  continued.node.target!.continueSession = true
  assert.equal(devices.eligible(continued), false)
  continued.sessionRef = result.output!.sessionRef!
  assert.equal(devices.eligible(continued), true)
  assert.equal(devices.eligible({ ...continued, sessionRef: continued.sessionRef.replace(sessionId, 'wrong') }), false)
  assert.equal(devices.eligible({ ...continued, sessionRef: 'different-device:' + sessionId }), false)
  assert.deepEqual(events, ['review complete'])
  assert.equal((await db.one('SELECT execution_state FROM sql_exec_runs WHERE execution_id=?', [offer.executionId]))?.execution_state, 'succeeded')
  const duplicate = wait(ws, 'receipt_ack')
  ws.send(JSON.stringify(receipt))
  assert.equal((await duplicate).disposition, 'duplicate')
  assert.equal((await db.query('SELECT * FROM sql_exec_receipts')).length, 1)
  old.close()
  const disconnected = once(ws, 'close')
  ws.close()
  await disconnected
  for (let retry = 0; retry < 20 && devices.status().find(device => device.deviceId === 'new')?.online; retry++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  const offline = devices.status().find(device => device.deviceId === 'new')!
  assert.equal(offline.online, false)
  assert.equal(offline.busy, false)
  assert.deepEqual(offline.capabilities, [])
  assert(offline.connectedAt !== null && offline.disconnectedAt !== null)
})
