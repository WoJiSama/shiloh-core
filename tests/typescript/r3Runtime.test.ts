import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KernelToolContext, KernelToolDefinition } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { createStandalonePlugins } from '../../apps/server/bootstrap/standalonePlugins.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { createExecutionStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'

const identity = { tenantId: 't', ownerUserId: 'o', agentId: 'a', principalId: 'p', deviceId: 'd' }
const owner = { agentId: 'a', trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } as const

test('lifecycle stops channel and persona activity without blocking host revocation, memory deletion or lease checks', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'r3-plugins-'))
  const stops: string[] = []
  let fetches = 0
  const runtime = createStandaloneJarvisRuntime({
    ...identity, dataDir, resolveChatBackend: () => ({}), personaLiving: true,
    now: () => 100, channels: { qq: true, voice: true, dingtalk: true },
    stopChannel: p => { stops.push(p) },
    async fetch() { fetches++; throw new Error('no provider') },
  })
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }) })
  await runtime.start()
  const host = runtime.pluginHost
  assert.equal(host.isRunning('qq-verticals'), true)
  for (const id of ['persona-living','channel-qq','channel-dingtalk','channel-voice']) {
    assert.ok(host.isRunning(id))
    await host.stop(id)
    assert.equal(host.isRunning(id), false)
  }
  assert.deepEqual(stops, ['qq','dingtalk'])
  assert.equal(host.isRunning('qq-verticals'), false)
  const before = fetches
  const outcome = await runtime.qqRouter.handleIncomingMessage({
    conversationKind: 'private', conversationId: 'chat', senderId: 'o', senderName: 'owner',
    text: 'hi', occurredAt: 100, sendReply: async () => assert.fail('closed transport'),
  })
  assert.equal(outcome.handled, false)
  assert.equal(runtime.voiceController.getState(), 'closed')
  assert.equal(runtime.getMoodSnapshot().mood, 'idle')
  assert.equal(fetches, before)
  const storage = runtime.storage
  await storage.working.appendMessage({ scope: owner, role: 'user', senderId: 'o', senderName: 'Owner', text: 'sensitive message', createdAt: 100 })
  const task = { ...identity, taskId: 't', workspaceId: 'ws', correlationId: 'corr', policyVersion: 'p',
    subject: 'subject', maxAttempts: 1, deadlineMs: 200, budgetUnits: 1, now: 101 }
  const ledger = runtime.executions
  ledger.createTask(task)
  ledger.requestApproval({ ...task, approvalId: 'approval', expectedAttempt: 1 })
  ledger.approveAndDispatch({ ...task, approvalId: 'approval', executionId: 'e', leaseExpiresAt: 190 })
  ledger.startExecution({ ...task, executionId: 'e', leaseGeneration: 1 })
  assert.equal(ledger.cancelTask({ ...task, now: 107 }), 1)
  await storage.redactSubject!({ agentId: 'a', subjectId: 'o', scope: owner, now: 110 })
  assert.ok(!JSON.stringify(await storage.working.listRecentMessages(owner)).includes('sensitive message'))
  assert.equal(ledger.getTaskStatus(task), 'unknown')
  assert.equal(ledger.getLease({ ...task, executionId: 'e', leaseGeneration: 1 })?.revokedAt, 107)
  assert.equal(ledger.expireLeases({ ...identity, now: 210 }), 0)
})

test('projected tools retain live authority checks, prevent L2 bypass and suppress unsafe output', async t => {
  const storage = createSqliteUnifiedStorage()
  const plugins = createStandalonePlugins({
    identity, db: storage.database, now: Date.now, signal: new AbortController().signal, onlineCount: () => 0,
    audit() {}, executions: createExecutionStore(storage.database), allowsText: s => !s.includes('blocked-value'),
  })
  t.after(async () => { await plugins.host.close(); await storage.close() })
  await plugins.start([{ id: 'channel-qq', stop() {} }], true)
  let count = 0
  const tool: KernelToolDefinition = {
    name: 'perform', description: 'test', riskTier: 'L2_CONFIRM_REQUIRED', parameters: {},
    async execute() { count++; return { status: 'succeeded', content: 'blocked-value' } },
  }
  const context: KernelToolContext = {
    turnId: 'turn', scope: owner, trustDomain: 'owner', senderName: 'owner', senderId: 'o', platform: 'qq',
    taskFirst: true, isCurrent: () => true, async ensureCurrent() {},
  }
  const projected = plugins.project('qq-verticals', [tool], () => [tool])[0]!
  await assert.rejects(projected.execute({}, context), /could not be confirmed/)
  assert.equal(count, 0)
  await assert.rejects(projected.execute({}, { ...context, approvalId: 'approved' }), /could not be confirmed/)
  assert.equal(count, 1)
  await plugins.host.stop('channel-qq')
  assert.equal((await projected.execute({}, { ...context, approvalId: 'approved' })).status, 'failed')
  assert.equal(count, 1)
})
