import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import test from 'node:test'
import { createPlatformTriggers, workflowQuotaEvidenceId, type WorkflowQuotaEvidence } from '../../apps/server/bootstrap/platformTriggers.js'
import type { WorkflowGraph } from '../../packages/core/contracts/workflows.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { WorkflowEngine } from '../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'

const clock = 1_798_000_000_000
const key = 'synthetic-hook-key'
const quota = { provider: 'codex', deviceId: 'desktop', profileId: 'profile', window: '5h' } as const
function request(raw: Buffer, deliveryId: string, signature = createHmac('sha256', key).update(raw).digest('hex')) {
  return { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, rawHeaders: ['host','localhost','content-type','application/json',
    'x-hub-signature-256','sha256=' + signature,'x-github-event','push','x-github-delivery',deliveryId] } as IncomingMessage
}
function graph(id: string, mode: 'github' | 'idle-quota'): WorkflowGraph {
  return { id, title: id, limits: { maxSteps: 5, maxBudget: 1, maxTimeMs: 60_000 },
    nodes: [{ id: 'start', kind: 'trigger', label: 'start', triggerMode: mode },
      { id: 'inspect', kind: 'cli', label: 'inspect', goal: 'inspect changes',
        target: { tool: 'codex', deviceId: 'desktop', workspaceId: 'work', permission: 'read-only' } },
      { id: 'end', kind: 'finish', label: 'end' }],
    edges: [{ id: 'first', from: 'start', to: 'inspect' }, { id: 'last', from: 'inspect', to: 'end' }] }
}
function payload(after: string, ref = 'refs/heads/main') {
  return Buffer.from(JSON.stringify({ repository: { id: 1200, private: true }, ref, after }))
}

test('signed webhook binds repository, ref, delivery and stable body replay to one durable run', async () => {
  const db = await openDatabase(':memory:')
  try {
    await migratePlatform(db, 'apply')
    const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
    await auth.bootstrap()
    const scheduler = await auth.authenticatedOwner('scheduler', 'scheduler', new AbortController().signal)
    const documents = new ScopedDocuments(db, auth.scope)
    const engine = new WorkflowEngine(db, { authorizer: auth, now: () => clock })
    await engine.save(scheduler, graph('github-flow', 'github'), 0)
    const scheduled: string[] = []
    const service = createPlatformTriggers({ engine, scheduler, schedule: id => scheduled.push(id), current: () => true, documents, now: () => clock,
      env: { SHILOH_HOOK_FIXTURE: key, SHILOH_WORKFLOW_GITHUB: JSON.stringify([{ workflowId: 'github-flow', repositoryId: '1200',
        targetRef: 'refs/heads/main', secretEnv: 'SHILOH_HOOK_FIXTURE', hosts: ['localhost'], events: ['push'] }]) } })
    const raw = payload('a'.repeat(40))
    await assert.rejects(service.github(request(raw, 'forged', 'f'.repeat(64)), raw, 'github-flow'), /signature/u)
    const wrong = payload('a'.repeat(40), 'refs/heads/other')
    await assert.rejects(service.github(request(wrong, 'wrong'), wrong, 'github-flow'), /rejected/u)
    await service.github(request(raw, 'first'), raw, 'github-flow')
    await service.github(request(raw, 'copied-header'), raw, 'github-flow')
    assert.equal(new Set(scheduled).size, 1)
    assert.equal((await engine.listRuns(scheduler, 'github-flow')).length, 1)
    const changed = payload('b'.repeat(40))
    await assert.rejects(service.github(request(changed, 'first'), changed, 'github-flow'), /rejected/u)
  } finally { await db.close() }
})

test('idle trigger waits for scoped fresh official evidence and admits one run per provider window', async () => {
  const db = await openDatabase(':memory:')
  try {
    await migratePlatform(db, 'apply')
    const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'agent' })
    await auth.bootstrap()
    const scheduler = await auth.authenticatedOwner('scheduler', 'scheduler', new AbortController().signal)
    const documents = new ScopedDocuments(db, auth.scope)
    const engine = new WorkflowEngine(db, { authorizer: auth, now: () => clock })
    await engine.save(scheduler, graph('idle-flow', 'idle-quota'), 0)
    const scheduled: string[] = []
    const service = createPlatformTriggers({ engine, scheduler, schedule: id => scheduled.push(id), current: () => true, documents, now: () => clock,
      env: { SHILOH_QUOTA_OBSERVER_KEY:'x'.repeat(32),SHILOH_WORKFLOW_IDLE_QUOTA: JSON.stringify([{ ...quota, workflowId: 'idle-flow', withinMs: 300_000,
        minimumRemainingPercent: 30, interactiveReserve: 4, units: 1 }]) } })
    await service.idle()
    const evidence: WorkflowQuotaEvidence = { ...quota, source: 'provider_official', windowId: 'window-1',
      observedMs: clock - 1_000_000, resetMs: clock + 180_000, limit: 10, remaining: 8, unresolved: false, cooldownUntilMs: 0 }
    const key = workflowQuotaEvidenceId(quota)
    await documents.save('workflow_quota_evidence', key, evidence, 0)
    await service.idle()
    assert.deepEqual(scheduled, [])
    const raw=Buffer.from(JSON.stringify({...evidence,observedMs:clock-100}))
    const signature=createHmac('sha256','x'.repeat(32)).update('shiloh:quota:v1\n').update(raw).digest('hex')
    await assert.rejects(service.observe(raw,'0'.repeat(64)))
    await service.observe(raw,signature)
    await assert.rejects(service.observe(raw,signature))
    await service.idle()
    await service.idle()
    assert.equal(new Set(scheduled).size, 1)
    assert.equal((await engine.listRuns(scheduler, 'idle-flow')).length, 1)
  } finally { await db.close() }
})
