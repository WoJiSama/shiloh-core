import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { automationStatus } from '../../apps/server/bootstrap/platformTriggers.js'
import { createPlatformButler } from '../../apps/server/bootstrap/platformButler.js'
import { DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import type { PlatformHub } from '../../apps/server/bootstrap/platformHub.js'
import { mandatoryScenarioIds, offlineScenarioIds } from '../../apps/server/bootstrap/offlineReport.js'
import type { AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import type { WorkflowDefinition } from '../../packages/core/contracts/workflows.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { PlatformAuthority, ScopedDocuments } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { platformRecords } from '../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'

const definition: WorkflowDefinition = {
  graph: { id: 'daily-review', title: 'Daily review', nodes: [{ id: 'start', kind: 'trigger', label: 'Start',
    triggerMode: 'schedule', schedule: '0 3 * * *' }], edges: [], limits: { maxSteps: 5, maxBudget: 1, maxTimeMs: 60_000 } },
  hash: 'a'.repeat(64), revision: 1, grantGeneration: 0, grantExpiresMs: 0,
}

async function fixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const db = await openDatabase(':memory:')
  t.after(() => db.close())
  await migratePlatform(db, 'apply')
  const auth = new PlatformAuthority(db, { tenantId: 'tenant', ownerUserId: 'owner', agentId: 'butler' })
  const scope = auth.scope, keys = [scope.tenantId, scope.ownerUserId, scope.actorUserId]
  await auth.bootstrap()
  const documents = new ScopedDocuments(db, scope)
  await db.execute('INSERT INTO workflow_definitions (tenant_id,owner_user_id,actor_user_id,workflow_id,graph_json,graph_hash,revision_no,grant_generation,grant_until_ms) VALUES (?,?,?,?,?,?,?,?,?)',
    [...keys, definition.graph.id, JSON.stringify(definition.graph), definition.hash, 1, 0, 0])
  const signal = new AbortController().signal
  const models = { allowsText: (text: string) => !text.includes('secret-fixture') }
  const hub = { auth, documents, models, current: () => true, engine: { list: async () => [definition] },
    devices: { status: () => [{ deviceId: 'one', online: true }, { deviceId: 'two', online: false }] } } as unknown as PlatformHub
  const context: AgentConsoleContext = { signal, isCurrent: () => true, ensureCurrent: () => {},
    principal: { id: 'owner', via: 'session', username: 'owner' } }
  const services = createPlatformButler(hub, db, env)
  async function call<T>(operation: string, body: AgentConsoleJson = null, params: Record<string, string> = {}, query: Record<string, string> = {}) {
    const service = services.find(service => service.operation === operation)
    assert(service?.handle)
    const result = await service.handle({ method: service.method, pathname: service.path, body, params, query }, context)
    assert.equal(result.kind, 'json')
    return result.value as T
  }
  async function saveRun(status: string, ms = Date.now()) {
    const id = randomUUID()
    await db.execute('INSERT INTO workflow_runs (tenant_id,owner_user_id,actor_user_id,run_id,workflow_id,request_hash,state_code,run_json,created_ms) VALUES (?,?,?,?,?,?,?,?,?)',
      [...keys, id, definition.graph.id, randomUUID(), status, '{}', ms])
    return id
  }
  return { db, scope, keys, documents, saveRun, call }
}

test('statistics use persisted data', async t => {
  const { call, db, keys, saveRun } = await fixture(t)
  await saveRun('SUCCEEDED')
  await db.execute('INSERT INTO sql_exec_approvals (tenant_id,owner_user_id,actor_user_id,approval_id,task_id,attempt_no,approval_state,requested_at,decided_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [...keys, 'approval-1', 'task-1', 1, 'pending', Date.now(), 0])
  const row = { scopeKey: 'web:fixture', scope: { scopeKind: 'private', scopeId: 'fixture' }, createdAt: Date.now(), recalledAt: null }
  const digest = createHash('sha256').update('butler').digest('hex')
  await db.execute('INSERT INTO p3_memory_messages (tenant_id,owner_user_id,actor_user_id,record_id,agent_id,scene_id,event_ms,record_state,payload_json) VALUES (?,?,?,?,?,?,?,?,?)',
    [...keys, 'message-1', digest, 'scene', 1, 'user', JSON.stringify(row)])
  const stats = await call<{ stats: { total: { recv: number } } }>('stats.read')
  assert.equal(stats.stats.total.recv, 1)
})

test('an enabled rule with a changed graph stays inactive until the current version is confirmed', async t => {
  const { call, db, scope } = await fixture(t)
  const records = platformRecords(db, scope, 'automation_rules')
  const ruleId = definition.graph.id
  await records.put(ruleId, 'enabled', { graphHash: 'b'.repeat(64) })
  type Result = { rules: { version: string; approved: boolean; needsReapproval: boolean }[] }
  const stale = (await call<Result>('automation.list')).rules[0]!
  assert.equal(stale.approved, false)
  assert.equal(stale.needsReapproval, true)
  const request = { ruleId, version: stale.version, approve: true }
  const fresh = (await call<Result>('automation.decision', request)).rules[0]!
  assert.equal(fresh.approved, true)
  assert.equal(fresh.needsReapproval, false)
  const stored = await records.get<{graphHash: string}>(ruleId)
  assert.equal(stored?.value.graphHash, definition.hash)
  assert.equal(automationStatus(stored, definition.hash).approved, true)
  await assert.rejects(call('automation.decision', request), { code: 'conflict' })
})

test('automation changes fence stale versions and publish the scheduler state', async t => {
  const { call, db, scope, saveRun } = await fixture(t)
  const runId = await saveRun('PAUSED')
  type Result = { rules: { id: string; version: string; approved: boolean }[]; records: { metadata: { taskId: string } }[] }
  const snapshot = await call<Result>('automation.list')
  const rule = snapshot.rules[0]!
  assert.equal(snapshot.records[0]?.metadata.taskId, runId)
  assert.equal(rule.approved, true)
  const changed = await call<Result>('automation.decision', { ruleId: rule.id, version: rule.version, approve: false })
  assert.equal(changed.rules[0]?.approved, false)
  const records = platformRecords(db, scope, 'automation_rules')
  assert.equal((await records.get(rule.id))?.state, 'disabled')
  await assert.rejects(call('automation.decision', { ruleId: rule.id, version: rule.version, approve: true }), { code: 'conflict' })
  await call('automation.decision', { ruleId: rule.id, version: changed.rules[0]!.version, approve: true })
  assert.equal((await records.get(rule.id))?.state, 'enabled')
})

test('evaluations import a screened offline report and persist a fenced gate observation', async t => {
  const root = await mkdtemp(path.join(await realpath(process.cwd()), '.shiloh-butler-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'report.json')
  const hash = 'a'.repeat(64), sha = 'b'.repeat(40)
  const scenarios = (ids: readonly string[]) => ids.map(id => ({ id, passed: true, durationMs: 1, attempts: [{ attempt: 1, passed: true, durationMs: 1 }] }))
  const report = { scenarios: scenarios(offlineScenarioIds), must_pass: scenarios(mandatoryScenarioIds), passed: offlineScenarioIds.length,
    total: offlineScenarioIds.length, vetoed: false, k: 1, 'pass@k': 1, 'pass^k': 1, score: 1, durationMs: 100,
    provenance: { mode: 'offline', supplier: 'scripted-fixtures', liveSupplier: null, codeCommit: null, sourceSha256: hash,
      modelVersion: 'offline-model@' + hash, policyVersion: hash, promptVersion: hash, packVersion: hash, toolsVersion: hash } }
  await writeFile(file, JSON.stringify(report))
  const gate = { id: 'checks', fullName: 'fixture/demo', repositoryId: '123', targetRef: 'refs/heads/main', expectedCommitSha: sha,
    requiredChecks: ['build'], trustedWorkflowIdentity: 'github-actions:15368:99:.github/workflows/ci.yml', gatePolicyVersion: 'v1' }
  const { call, db, scope } = await fixture(t, { SHILOH_EVAL_REPORT: file, SHILOH_VERIFICATION_GATES: JSON.stringify([gate]) })
  const first = await call<{ report: { score: number }; gates: { status: string }[] }>('evaluations.list')
  assert.equal(first.report.score, 1)
  assert.equal(first.gates[0]?.status, 'waiting')
  await assert.rejects(call('evaluations.check', { id: gate.id, expectedCommitSha: 'c'.repeat(40) }), { code: 'conflict' })
  const checked = await call<typeof first>('evaluations.check', { id: gate.id, expectedCommitSha: sha })
  assert.equal(checked.gates[0]?.status, 'unavailable')
  const records = platformRecords(db, scope, 'evaluation_records')
  assert.equal((await records.list('gate')).length, 1)
  assert.equal((await records.list('offline-report')).length, 1)
})
