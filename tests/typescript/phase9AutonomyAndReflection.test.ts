import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import type { AgentConsoleAuthPort, AgentConsolePrincipal } from '../../packages/core/contracts/agentConsole.js'
import type { KernelToolContext, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { ButlerReflectionReport, GroupGovernanceRule, TrackedGoalDto } from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { UnifiedEmbeddingPort } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { CrossDeviceOrchestratorPort, CrossDeviceTaskRecord } from '../../packages/core/contracts/deviceOta.js'
import type { LongTermMemoryInput, UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { parseGoalTrackingPayload, serializeGoalTrackingPayload } from '../../packages/plugin-sdk/modules/kernel/domain/goalTrackerPolicy.js'
import { createButlerGoalTracker } from '../../packages/core/butler/kernel/infrastructure/butlerGoalTracker.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { analyzeMemoryHealth, areDuplicateMemories } from '../../packages/core/butler/memory/domain/memoryHealthAnalyzer.js'
import { createButlerReflectionService } from '../../packages/core/butler/memory/infrastructure/butlerReflectionService.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import {
  createFileJarvisSettingsStore, DEFAULT_GOAL_TRACKING_SETTINGS, DEFAULT_GROUP_GOVERNANCE_SETTINGS, DEFAULT_JARVIS_SETTINGS,
  DEFAULT_WEEKLY_REFLECTION_SETTINGS, validateJarvisSettingsData,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const day = 86_400_000
const hour = 3_600_000
const sundayEvening = Date.UTC(2026, 11, 6, 12, 5) // Sunday at 20:05 in the Owner timezone.
const ownerScope = { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const publicScope = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: 'qq-group' } satisfies UnifiedScopeKey
const quietHours = DEFAULT_JARVIS_SETTINGS.quietHours
const governanceRule = {
  groupId: '123456', enabled: true, joinVerificationEnabled: true, joinTimeoutSeconds: 180,
  burstEnabled: true, burstMaxMessages: 6, burstWindowSeconds: 10, adGuardEnabled: true, adKeywords: ['促销返利'],
  actionMode: 'warn', muteDurationSeconds: 600, dryRun: true,
} satisfies GroupGovernanceRule

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shiloh-phase9-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: sundayEvening })
  t.after(() => storage.close())
  return storage
}

function writeMemory(storage: UnifiedStoragePort, id: string, content: string, options: Partial<LongTermMemoryInput> = {}) {
  const { scope = ownerScope, now = sundayEvening } = options
  return storage.longTerm.upsertEntry({ id, content, kind: 'knowledge', epistemic: 'reported',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: now }, ...options, scope, now })
}

async function assertPrivateFile(path: string) {
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
}

test('Phase 8 snapshots load with disabled Phase 9 defaults and support a versioned settings round trip', async t => {
  const filePath = join(await tempDir(t), 'jarvis-settings.json')
  const { goalTracking: _goals, weeklyReflection: _reflection, groupGovernance: _governance, ...phase8 } = DEFAULT_JARVIS_SETTINGS
  const legacy = { ...phase8, schema: 1, version: 8, updatedAt: sundayEvening - 1, qqOwnerMemorySync: false }
  await writeFile(filePath, JSON.stringify(legacy))
  const store = createFileJarvisSettingsStore({ filePath, now: () => sundayEvening })
  const loaded = await store.load()
  assert.deepEqual(loaded, { ...legacy, goalTracking: {
    enabled: false, maxRunsPerDay: 4, defaultIntervalHours: 12, respectQuietHours: true, notifyOnFindings: true,
  }, weeklyReflection: { enabled: false, dayOfWeek: 0, hour: 20, respectQuietHours: true, deliverReport: true },
  groupGovernance: { enabled: false, rules: [] } })
  assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), legacy)

  const settings = { ...phase8, qqOwnerMemorySync: false,
    goalTracking: { ...DEFAULT_GOAL_TRACKING_SETTINGS, enabled: true, maxRunsPerDay: 12, defaultIntervalHours: 168 },
    weeklyReflection: { ...DEFAULT_WEEKLY_REFLECTION_SETTINGS, enabled: true, dayOfWeek: 6, hour: 0 },
    groupGovernance: { enabled: true, rules: [governanceRule] } }
  const expected = { ...settings, schema: 1, version: 9, updatedAt: sundayEvening }
  assert.deepEqual(await store.save(settings, { expectedVersion: 8 }), { ok: true, snapshot: expected })
  const reopened = createFileJarvisSettingsStore({ filePath })
  assert.deepEqual(await reopened.load(), expected)
  assert.deepEqual(await reopened.save(settings, { expectedVersion: 8 }), { ok: false, reason: 'version_conflict' })
  await assertPrivateFile(filePath)
})

test('Phase 9 settings validate bounds, booleans, governance defaults, and recognized fields', () => {
  const partialRule = { groupId: '123456', enabled: true, joinVerificationEnabled: true, burstEnabled: true,
    adGuardEnabled: true, adKeywords: ['促销返利'] }
  const governance = { enabled: true, rules: [partialRule] }
  assert.deepEqual(validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, groupGovernance: governance }).groupGovernance,
    { ...governance, rules: [governanceRule] })

  for (const [section, defaults, invalidFields] of [
    ['goalTracking', DEFAULT_GOAL_TRACKING_SETTINGS, { maxRunsPerDay: [0, 13, 1.5], defaultIntervalHours: [0, 169],
      enabled: [1], respectQuietHours: ['true'], notifyOnFindings: [null] }],
    ['weeklyReflection', DEFAULT_WEEKLY_REFLECTION_SETTINGS, { dayOfWeek: [-1, 7, 1.5], hour: [-1, 24],
      enabled: [1], respectQuietHours: ['true'], deliverReport: [null] }],
    ['groupGovernance', DEFAULT_GROUP_GOVERNANCE_SETTINGS, { enabled: ['true'], rules: [null, {}, [governanceRule, governanceRule]] }],
  ] as const) {
    assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, [section]: null }), TypeError)
    for (const [field, values] of Object.entries(invalidFields)) {
      for (const value of values) assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS,
        [section]: { ...defaults, [field]: value } }), TypeError, `${section}.${field} rejected`)
    }
  }
  const invalidRules = { groupId: [''], joinTimeoutSeconds: [29, 1801], burstMaxMessages: [2, 31], burstWindowSeconds: [2, 121],
    muteDurationSeconds: [59, 86_401], actionMode: ['ban'], dryRun: [0], adKeywords: [[''], [1]], rawToken: ['credential-fixture'] }
  for (const [field, values] of Object.entries(invalidRules)) {
    for (const value of values) assert.throws(() => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS,
      groupGovernance: { enabled: true, rules: [{ ...governanceRule, [field]: value }] } }), TypeError, field)
  }
})

test('Goal tracker persists CRUD, local daily budget and Owner findings across instances', async t => {
  const storage = openStorage(t)
  const filePath = join(await tempDir(t), 'butler-goals.json')
  const eventBus = createJarvisEventBus()
  const delivered: string[] = []
  const queries: string[] = []
  let runs = 0
  let at = Date.UTC(2026, 11, 6, 15, 30) // Sunday at 23:30 in the Owner timezone.
  let settings = { ...DEFAULT_GOAL_TRACKING_SETTINGS, defaultIntervalHours: 1, maxRunsPerDay: 2 }
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      assert.equal(request.tools, undefined)
      assert.match(request.messages[1]!.content!, /可用更新/)
      runs++
      yield { type: 'text_delta', delta: JSON.stringify({ changed: true, summary: `发现版本 ${runs}`, keyFact: `事实版本 ${runs}` }) }
    },
  }
  const embeddingPort: UnifiedEmbeddingPort = { configured: true, async embed() { return { vector: [1, 0], model: 'test-vector' } } }
  const options = { filePath, storage, agentId: ownerScope.agentId, getSettings: () => settings, getQuietHours: () => quietHours,
    now: () => at, eventBus, modelProvider, embeddingPort, deliverFinding: async (event: { id: string }) => { delivered.push(event.id) },
    searchWeb: async (query: string) => { queries.push(query); return '可用更新' } }
  const tracker = createButlerGoalTracker(options)
  const reopened = createButlerGoalTracker(options)
  const [first, second, third] = await Promise.all([
    tracker.createGoal({ title: 'Aurora', objective: '追踪 Aurora 项目发布' }),
    reopened.createGoal({ title: 'Beacon', objective: '追踪 Beacon 新功能', notifyOnChange: false }),
    tracker.createGoal({ title: 'Cedar', objective: '追踪 Cedar 维护公告' }),
  ])
  assert.equal(first.intervalHours, 1)
  assert.equal(first.nextRunAt, at)
  assert.equal((await tracker.listGoals()).goals.length, 3)
  await assertPrivateFile(filePath)
  assert.equal(parseGoalTrackingPayload('broken['), null)
  assert.deepEqual(parseGoalTrackingPayload(JSON.stringify(serializeGoalTrackingPayload(first))), serializeGoalTrackingPayload(first))
  assert.deepEqual(await tracker.tick(), [])
  settings = { ...settings, enabled: true }
  assert.deepEqual(await tracker.tick(), [])
  await assert.rejects(tracker.runGoalNow(first.id), { message: 'goal_quiet_hours' })
  const forced = await tracker.runGoalNow(first.id, { force: true })
  assert.equal(forced.finding.changed, true)
  const note = await storage.longTerm.getEntry(forced.finding.memoryId!)
  assert.deepEqual(note?.scope, ownerScope)
  assert.deepEqual(note?.tags, ['goal-tracker', first.id])
  assert.equal(note?.kind, 'knowledge')
  assert.equal(note?.content, '事实版本 1')
  assert.deepEqual(note?.embedding, [1, 0])
  const [event] = eventBus.listRecent({ category: 'feed_update' })
  assert.equal(event?.payload.memoryId, note?.id)
  assert.equal(event?.trustDomain, 'owner')
  assert.equal(event?.payload.suppressedByQuietHours, true)
  assert.deepEqual(delivered, [])
  assert.equal((await reopened.listGoals()).runsToday, 1)

  assert.equal((await tracker.setGoalStatus(third.id, 'paused'))?.status, 'paused')
  at += 9 * hour
  assert.equal((await reopened.listGoals()).runsToday, 0)
  const findings = (await Promise.all([tracker.tick(), reopened.tick()])).flat()
  assert.equal(findings.length, 2)
  const listed = await reopened.listGoals()
  assert.equal(listed.runsToday, 2)
  assert.equal(listed.goals.find(goal => goal.id === third.id)?.runCount, 0)
  assert.equal(delivered.length, 1)
  assert.deepEqual(queries.sort(), ['Aurora', 'Aurora', 'Beacon'])
  assert.equal((await tracker.setGoalStatus(third.id, 'active'))?.status, 'active')
  assert.deepEqual(await tracker.tick(), [])
  await assert.rejects(tracker.runGoalNow(third.id), { message: 'goal_budget_exhausted' })
  assert.equal((await tracker.runGoalNow(third.id, { force: true })).goal.runCount, 1)
  assert.equal((await reopened.listGoals()).runsToday, 3)
  const cancelled = await tracker.setGoalStatus(first.id, 'cancelled')
  assert.equal(cancelled?.runCount, 2)
  assert.equal(cancelled?.status, 'cancelled')
  await assert.rejects(tracker.runGoalNow(first.id, { force: true }), { message: 'goal_inactive' })
  assert.equal(await tracker.setGoalStatus('missing', 'paused'), null)
  assert.deepEqual(await storage.commitments.list(), [])
})

test('Goal tracker falls back to memory evidence when the model fails and exposes only Owner tools', async t => {
  const storage = openStorage(t)
  const filePath = join(await tempDir(t), 'butler-goals.json')
  await writeMemory(storage, 'project-note', 'Aurora 项目已发布测试版本')
  const tracker = createButlerGoalTracker({ filePath, storage, agentId: ownerScope.agentId, getSettings: () => DEFAULT_GOAL_TRACKING_SETTINGS,
    getQuietHours: () => quietHours, now: () => sundayEvening, modelProvider: {
      async *streamCompletion() { throw new Error('fixture-provider-credential') },
    } })
  const tools = createJarvisBuiltinTools({ storage, agentId: ownerScope.agentId, ownerUserId: 'owner', goalTracker: tracker, now: () => sundayEvening })
  const create = tools.find(tool => tool.name === 'shiloh_track_goal')!
  const list = tools.find(tool => tool.name === 'shiloh_list_goals')!
  assert.equal(create.riskTier, 'L1_SAFE_WRITE')
  assert.equal(list.riskTier, 'L0_READ')
  const context = (scope: UnifiedScopeKey): KernelToolContext => ({ scope, trustDomain: scope.trustDomain, senderId: 'owner',
    senderName: 'Owner', turnId: 'turn', platform: 'qq', taskFirst: true, isCurrent: () => true, async ensureCurrent() {} })
  const input = { title: 'Aurora', objective: '持续跟进 Aurora 项目', intervalHours: 2 }
  assert.equal((await create.execute(input, context(publicScope))).status, 'failed')
  assert.equal((await list.execute({}, context(publicScope))).status, 'failed')
  assert.deepEqual((await tracker.listGoals()).goals, [])
  const created = await create.execute(input, context(ownerScope))
  assert.equal(created.status, 'succeeded')
  const { goal } = created.data as { goal: TrackedGoalDto }
  assert.match((await list.execute({}, context(ownerScope))).content, /Aurora/)
  const { finding } = await tracker.runGoalNow(goal.id, { force: true })
  assert.match(finding.summary, /已发布测试版本/)
  assert.equal(finding.error, 'model_evaluation_failed')
  assert.ok(finding.memoryId)
  assert.equal((await tracker.runGoalNow(goal.id, { force: true })).finding.changed, false)
  assert.deepEqual(await tracker.listRecentGoalFindings(), [{ title: goal.title, summary: finding.summary, ranAt: finding.ranAt }])
  assert.doesNotMatch(await readFile(filePath, 'utf8'), /fixture-provider-credential/)
})

test('Memory health groups direct text and cosine matches and identifies stale low-confidence entries', async t => {
  const storage = openStorage(t)
  const old = sundayEvening - 31 * day
  const entries = await Promise.all([
    writeMemory(storage, 'keep', 'Aurora 发布长期维护计划与监控面板', { epistemic: 'confirmed', importance: 0.8 }),
    writeMemory(storage, 'text-match', 'Aurora 发布长期维护计划和监控面板。'),
    writeMemory(storage, 'vector-a', '云服务状态', { importance: 0.9, embedding: [1, 0] }),
    writeMemory(storage, 'vector-b', '部署协调记录', { embedding: [0.99, 0.02] }),
    writeMemory(storage, 'public-copy', 'Aurora 发布长期维护计划与监控面板', { scope: publicScope }),
    writeMemory(storage, 'other-kind', 'Aurora 发布长期维护计划与监控面板', { kind: 'self_note' }),
    writeMemory(storage, 'stale', '旧版预想配置', { now: old, confidence: 0.5, importance: 0.2 }),
    writeMemory(storage, 'recent-access', '仍在使用的临时配置', { now: old, confidence: 0.5, importance: 0.2 }),
    writeMemory(storage, 'confirmed', '已确认的旧备份', { now: old, confidence: 0.5, importance: 0.2, epistemic: 'confirmed' }),
    writeMemory(storage, 'expired', '过期条目', { now: old, expiresAt: sundayEvening }),
  ])
  const input = entries.map(entry => entry.id === 'recent-access' ? { ...entry, lastAccessedAt: sundayEvening - day } : entry)
  const result = analyzeMemoryHealth(input, sundayEvening)
  assert.deepEqual(result.metrics, { totalActive: 9, ownerActive: 8, publicActive: 1, missingEmbeddingCount: 7,
    duplicateCandidatePairs: 2, staleLowConfidenceCount: 1 })
  assert.deepEqual(result.suggestions.filter(item => item.kind === 'merge_duplicate').map(item => item.memoryIds),
    [['keep', 'text-match'], ['vector-a', 'vector-b']])
  assert.deepEqual(result.suggestions.find(item => item.kind === 'archive_stale')?.memoryIds, ['stale'])
  assert.ok(result.suggestions.every(item => item.status === 'pending' && item.id.startsWith('sug-')))
  assert.deepEqual(analyzeMemoryHealth([...input].reverse(), sundayEvening), result)
})

async function commitmentOutcome(storage: UnifiedStoragePort, status: 'completed' | 'failed' | 'unknown' | 'awaiting_approval', at: number) {
  const { record } = await storage.commitments.create({ agentId: ownerScope.agentId, trustDomain: 'owner', target: ownerScope,
    createdBy: 'owner', kind: 'deferred_action', executionClass: 'device_deferred_action', riskTier: status === 'awaiting_approval' ? 'L2_CONFIRM_REQUIRED' : 'L0_READ',
    title: `Fixture ${status}`, payloadJson: '{}', now: at, scheduleAt: at })
  if (status === 'awaiting_approval') return
  const leaseOwner = 'phase9-fixture'
  await storage.commitments.claimDue({ worker: 'device', id: record.id, now: at, leaseOwner, leaseDurationMs: 1000 })
  await storage.commitments.beginExecution({ id: record.id, leaseOwner, now: at, preDispatchProofSha256: 'a'.repeat(64) })
  const outcome = { id: record.id, leaseOwner, now: at, reason: 'fixture' }
  if (status === 'completed') await storage.commitments.complete(outcome)
  else if (status === 'failed') await storage.commitments.fail(outcome)
  else await storage.commitments.markUnknown(outcome)
}

test('reflection does not merge facts across subjects or compare vectors from different models', async t => {
  const storage = openStorage(t)
  const shared = { scope: publicScope, embedding: [1, 0], embeddingModel: 'first' }
  const alice = await writeMemory(storage, 'alice', 'Prefers tea.', { ...shared, subjectId: 'alice' })
  const bob = await writeMemory(storage, 'bob', 'Prefers tea.', { ...shared, subjectId: 'bob' })
  const other = await writeMemory(storage, 'alice-other', 'Usually reads fiction.', {
    ...shared, subjectId: 'alice', embeddingModel: 'second',
  })
  assert.equal(areDuplicateMemories(alice, bob), false)
  assert.equal(areDuplicateMemories(alice, other), false)
  assert.equal(analyzeMemoryHealth([alice, bob, other], sundayEvening).metrics.duplicateCandidatePairs, 0)
})

test('weekly execution figures include every recent outcome and older pending approvals beyond 200 rows', async t => {
  const storage = openStorage(t)
  await commitmentOutcome(storage, 'awaiting_approval', sundayEvening - 8 * day)
  await commitmentOutcome(storage, 'completed', sundayEvening - 7 * day - 1)
  await commitmentOutcome(storage, 'unknown', sundayEvening - 7 * day)
  for (let i = 0; i < 211; i++) await commitmentOutcome(storage, 'completed', sundayEvening - day)
  await commitmentOutcome(storage, 'failed', sundayEvening - hour)
  await commitmentOutcome(storage, 'failed', sundayEvening + 1)
  const reflection = createButlerReflectionService({
    filePath: join(await tempDir(t), 'butler-reflections.json'), storage, agentId: ownerScope.agentId, ownerUserId: 'owner',
    getSettings: () => DEFAULT_WEEKLY_REFLECTION_SETTINGS, getQuietHours: () => quietHours, now: () => sundayEvening,
  })
  const report = await reflection.runReflection('manual')
  assert.equal(report.executionHealth.failedCommitments, 1)
  assert.equal(report.executionHealth.completedCommitments, 211)
  assert.equal(report.executionHealth.pendingApprovals, 1)
  assert.equal(report.executionHealth.unknownCommitments, 1)
})

test('Weekly reflection runs once per Owner ISO week across restarts and retains the latest twelve reports', async t => {
  const filePath = join(await tempDir(t), 'butler-reflections.json')
  const storage = openStorage(t)
  let at = sundayEvening
  const delivered: string[] = []
  const quiet = { ...quietHours, sleepFrom: 20 }
  let quietEnabled = true
  const settings = { ...DEFAULT_WEEKLY_REFLECTION_SETTINGS, enabled: true }
  for (const status of ['completed', 'failed', 'unknown', 'awaiting_approval'] as const) {
    await commitmentOutcome(storage, status, at - day)
  }
  await commitmentOutcome(storage, 'completed', at - 8 * day)
  const task = { ownerUserId: 'owner', sourceDeviceId: 'hub', targetDeviceId: 'pc', title: '任务', instruction: '处理测试资料',
    createdAt: at - day, updatedAt: at - day }
  const tasks: CrossDeviceTaskRecord[] = [
    { ...task, taskId: 'recent-completed', status: 'completed' }, { ...task, taskId: 'recent-failed', status: 'failed' },
    { ...task, taskId: 'older', status: 'completed', updatedAt: at - 8 * day },
    { ...task, taskId: 'other-owner', ownerUserId: 'another-owner', status: 'completed' },
  ]
  const orchestrator: CrossDeviceOrchestratorPort = {
    listTasks: () => tasks, async submitTask() { throw new Error('Unexpected task dispatch') },
    async handleClientPrompt() { throw new Error('Unexpected device call') },
  }
  const options = { filePath, storage, agentId: ownerScope.agentId, ownerUserId: 'owner', getSettings: () => settings,
    getQuietHours: () => ({ ...quiet, enabled: quietEnabled }), getCrossDeviceOrchestrator: () => orchestrator,
    now: () => at, deliverReflection: async (report: ButlerReflectionReport) => { delivered.push(report.id); return true } }
  const reflection = createButlerReflectionService(options)
  const reopened = createButlerReflectionService(options)
  assert.equal(await reflection.tick({ now: at - hour }), null)
  const reports = (await Promise.all([reflection.tick(), reopened.tick()])).filter(Boolean)
  assert.equal(reports.length, 1)
  const report = reports[0]!
  assert.equal(report.kind, 'weekly')
  assert.equal(report.suppressedByQuietHours, true)
  assert.equal(report.delivered, false)
  assert.deepEqual(report.executionHealth, { windowDays: 7, completedCommitments: 1, failedCommitments: 1, unknownCommitments: 1,
    pendingApprovals: 1, recentTasksCompleted: 1, recentTasksFailed: 1 })
  assert.match(report.summary, /近 7 天承诺/)
  assert.deepEqual(await reopened.listReports(), [report])
  assert.deepEqual(delivered, [])
  await assertPrivateFile(filePath)

  const manual = await reopened.runReflection('manual', { deliver: true, force: true })
  assert.deepEqual(delivered, [manual.id])
  assert.equal(manual.delivered, true)
  for (let i = 0; i < 12; i++) await reopened.runReflection('manual')
  const retained = await reflection.listReports()
  assert.equal(retained.length, 12)
  assert.ok(retained.every(item => item.kind === 'manual'))
  assert.equal(await reflection.tick(), null)

  at += 7 * day
  quietEnabled = false
  const next = await reopened.tick()
  assert.equal(next?.kind, 'weekly')
  assert.equal(next?.delivered, true)
  assert.deepEqual(delivered, [manual.id, next?.id])
})

test('Reflection applies only approved redactions, preserves the keeper, and rechecks stale candidates', async t => {
  const filePath = join(await tempDir(t), 'butler-reflections.json')
  const storage = openStorage(t)
  const old = sundayEvening - 40 * day
  const kept = await writeMemory(storage, 'keep', '已经确认的主要部署路径', { epistemic: 'confirmed' })
  await writeMemory(storage, 'merge', '已经确认的主要部署路径。')
  await writeMemory(storage, 'stale', '已过时的备用预案', { now: old, confidence: 0.3, importance: 0.1 })
  await writeMemory(storage, 'dismiss', '一份临时观测结果', { now: old, confidence: 0.3, importance: 0.1 })
  await writeMemory(storage, 'edited', '有待验证的提交顺序', { now: old, confidence: 0.3, importance: 0.1 })
  const options = { filePath, storage, agentId: ownerScope.agentId, ownerUserId: 'owner',
    getSettings: () => DEFAULT_WEEKLY_REFLECTION_SETTINGS, getQuietHours: () => quietHours, now: () => sundayEvening }
  const reflection = createButlerReflectionService(options)
  const report = await reflection.runReflection('manual')
  const merge = report.suggestions.find(item => item.kind === 'merge_duplicate')!
  const suggestion = (id: string) => report.suggestions.find(item => item.kind === 'archive_stale' && item.memoryIds?.includes(id))!
  assert.equal(merge.keepMemoryId, kept.id)
  assert.ok(report.suggestions.every(item => item.status === 'pending'))
  for (const id of ['keep', 'merge', 'stale', 'dismiss', 'edited']) assert.equal((await storage.longTerm.getEntry(id))?.status, 'active')

  const reopened = createButlerReflectionService(options)
  const [applied, dismissed, archived] = await Promise.all([
    reflection.resolveSuggestion(report.id, merge.id, 'apply'),
    reopened.resolveSuggestion(report.id, suggestion('dismiss').id, 'dismiss'),
    reflection.resolveSuggestion(report.id, suggestion('stale').id, 'apply'),
  ])
  assert.ok(applied.ok && dismissed.ok && archived.ok)
  assert.deepEqual(await storage.longTerm.getEntry(kept.id), kept)
  for (const id of ['merge', 'stale']) {
    const removed = await storage.longTerm.getEntry(id)
    assert.equal(removed?.status, 'redacted')
    assert.equal(removed.content, '')
  }
  assert.equal((await storage.longTerm.getEntry('dismiss'))?.status, 'active')
  const [saved] = await reopened.listReports()
  assert.equal(saved?.suggestions.find(item => item.id === merge.id)?.resolvedAt, sundayEvening)
  assert.equal(saved?.suggestions.find(item => item.id === suggestion('dismiss').id)?.status, 'dismissed')
  assert.equal((await reopened.resolveSuggestion(report.id, merge.id, 'apply')).ok, true)

  await writeMemory(storage, 'edited', '已经验收的提交顺序', { epistemic: 'confirmed' })
  const staleResolution = await reopened.resolveSuggestion(report.id, suggestion('edited').id, 'apply')
  assert.equal(staleResolution.detail, 'memory_changed')
  assert.equal((await storage.longTerm.getEntry('edited'))?.status, 'active')
})

test('An approved embedding suggestion backfills up to twenty vectors and preserves memory history', async t => {
  const storage = openStorage(t)
  const filePath = join(await tempDir(t), 'butler-reflections.json')
  await writeMemory(storage, 'older-version', '原始航天任务记录', { now: sundayEvening - day })
  const replacement = await writeMemory(storage, 'replacement', '最新航天任务记录', { supersedesId: 'older-version', importance: 1 })
  for (let i = 0; i < 22; i++) await writeMemory(storage, `unembedded-${i}`, `待索引条目 ${i}`)
  let embedded = 0
  let revokeDuringEmbedding = true
  let current = true
  const embeddingPort: UnifiedEmbeddingPort = { configured: true, async embed(text) {
    assert.ok(text)
    embedded++
    if (revokeDuringEmbedding) current = false
    return { vector: [0.1, 0.9], model: 'fixture-vector' }
  } }
  const service = createButlerReflectionService({ filePath, storage, agentId: ownerScope.agentId, ownerUserId: 'owner',
    getSettings: () => DEFAULT_WEEKLY_REFLECTION_SETTINGS, getQuietHours: () => quietHours, now: () => sundayEvening, embeddingPort })
  const report = await service.runReflection('manual')
  assert.equal(report.memoryHealth.missingEmbeddingCount, 23)
  const suggestion = report.suggestions.find(item => item.kind === 'embed_missing')!
  assert.equal(embedded, 0)
  await assert.rejects(service.resolveSuggestion(report.id, suggestion.id, 'apply', { ensureCurrent() {
    if (!current) throw new Error('Approval expired')
  } }), { message: 'Approval expired' })
  assert.deepEqual(await storage.longTerm.getEntry(replacement.id), replacement)
  assert.equal((await service.listReports())[0]?.suggestions.find(item => item.id === suggestion.id)?.status, 'pending')
  revokeDuringEmbedding = false
  embedded = 0
  assert.equal((await service.resolveSuggestion(report.id, suggestion.id, 'apply')).ok, true)
  assert.equal(embedded, 20)
  assert.deepEqual(await storage.longTerm.getEntry(replacement.id), { ...replacement,
    embedding: [0.1, 0.9], embeddingModel: 'fixture-vector', version: replacement.version + 1 })
  assert.equal((await storage.longTerm.getEntry('older-version'))?.status, 'superseded')
})

function ownerAuth(): AgentConsoleAuthPort {
  const principal: AgentConsolePrincipal = { id: 'owner-phase9', username: 'owner', via: 'token' }
  return {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === 'phase9-console-fixture' ? principal : undefined },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
}

function modelSse(delta: Record<string, unknown>, finishReason: string): Response {
  const chunk = { choices: [{ delta, finish_reason: finishReason }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}

test('Phase 9 console HTTP, live settings, Owner chat tools, briefings and delivery work end to end', async t => {
  const dir = await tempDir(t)
  const frontendDir = join(dir, 'frontend')
  await mkdir(frontendDir)
  await writeFile(join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>')
  const secret = 'phase9-host-credential-fixture'
  const sent: string[] = []
  const toolExposures: string[][] = []
  const mockFetch: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as {
      messages: { role: string; content: string }[]
      tools?: { function: { name: string } }[]
      stream: boolean
    }
    const system = request.messages[0]?.content ?? ''
    if (!request.stream) {
      assert.equal(request.tools, undefined)
      const content = system.includes('只读目标观察员')
        ? JSON.stringify({ changed: true, summary: 'Aurora 公布了新版路线图。' })
        : '- 已检查记忆质量。\n- 已统计近期执行状态。\n- 请确认待处理建议。'
      return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
    }
    toolExposures.push((request.tools ?? []).map(tool => tool.function.name))
    if (request.messages.at(-1)?.role === 'user') {
      return modelSse({ tool_calls: [{ index: 0, id: 'track-call', type: 'function', function: {
        name: 'shiloh_track_goal', arguments: JSON.stringify({ title: 'Beacon', objective: '持续跟进 Beacon 发布公告' }),
      } }] }, 'tool_calls')
    }
    return modelSse({ content: '收到。' }, 'stop')
  }
  const runtime = createStandaloneJarvisRuntime({ dataDir: join(dir, 'data'), agentId: ownerScope.agentId, ownerUserId: 'owner',
    resolveChatBackend: () => ({ apiUrl: 'https://chat.example.test/v1', apiKey: secret, model: 'fixture-model' }),
    fetch: mockFetch, now: () => sundayEvening, sendQqOwnerText: async (text) => { sent.push(text); return true } })
  const authority = new AbortController()
  const server = createStandaloneAgentConsole({ frontendDir, port: 0, services: runtime.services, auth: ownerAuth(),
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    bindings: { list: () => [], resolve: () => undefined }, allowsResponse: () => true })

  try {
    const address = await server.listen()
    const base = `http://${address.address}:${address.port}/api/jarvis`
    const call = async <T = unknown>(method: string, route: string, body?: unknown, authenticated = true) => {
      const response = await fetch(base + route, { method, headers: {
        ...(authenticated ? { 'x-console-token': 'phase9-console-fixture' } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, value: await response.json() as T }
    }
    runtime.start()
    assert.equal((await call('GET', '/goals', undefined, false)).status, 401)
    assert.deepEqual(await call('GET', '/governance/status'), { status: 200, value: { available: true, enabled: false, groups: [], events: [] } })
    assert.deepEqual(await call('GET', '/goals'), { status: 200, value: { goals: [], runsToday: 0, maxRunsPerDay: 4 } })
    assert.equal((await call('GET', '/goals?unexpected=1')).status, 400)
    assert.equal((await call('POST', '/goals', { title: 'x', objective: '   ' })).status, 400)
    assert.equal((await call('POST', '/goals', { title: 'x', objective: 'enough', intervalHours: 169 })).status, 400)
    assert.equal((await call('POST', '/goals', { title: 'x', objective: 'enough', agentId: 'other' })).status, 400)
    assert.equal((await call('POST', '/goals', { title: secret, objective: 'follow releases' })).status, 400)
    assert.equal((await call('POST', '/goals/missing/run', {})).status, 404)
    assert.equal((await call('POST', '/goals/missing/status', { status: 'cancelled' })).status, 404)

    const settings = { ...DEFAULT_JARVIS_SETTINGS,
      goalTracking: { ...DEFAULT_GOAL_TRACKING_SETTINGS, enabled: true, maxRunsPerDay: 2 },
      weeklyReflection: { ...DEFAULT_WEEKLY_REFLECTION_SETTINGS, enabled: true },
      groupGovernance: { enabled: true, rules: [governanceRule] },
    }
    assert.equal((await call('PUT', '/settings', { expectedVersion: 0, settings: { ...settings,
      groupGovernance: { enabled: true, rules: [{ ...governanceRule, adKeywords: [secret] }] } } })).status, 400)
    assert.equal((await call('PUT', '/settings', { expectedVersion: 0, settings })).status, 200)
    assert.deepEqual(runtime.getSettings().goalTracking, settings.goalTracking)
    const challenge = await runtime.groupGovernanceEngine.handleMemberJoin({ groupId: governanceRule.groupId, userId: 'member',
      occurredAt: sundayEvening, async sendGroupText() { assert.fail('dry run must not send a prompt') } })
    assert.match(challenge.code ?? '', /^\d{4}$/u)
    assert.deepEqual(await call('GET', '/governance/status'), { status: 200, value: {
      available: true, ...runtime.groupGovernanceEngine.getStatus(),
    } })
    runtime.groupGovernanceEngine.handleMemberLeave(governanceRule.groupId, 'member', sundayEvening)
    const created = await call<{ goal: TrackedGoalDto }>('POST', '/goals', { title: 'Aurora', objective: '持续追踪 Aurora 更新' })
    assert.equal(created.status, 200)
    const id = created.value.goal.id
    assert.equal((await call('POST', `/goals/${id}/status`, { status: 'broken' })).status, 400)
    assert.equal((await call('POST', `/goals/${id}/run`, { force: 'true' })).status, 400)
    const run = await call<{ goal: TrackedGoalDto }>('POST', `/goals/${id}/run`)
    assert.equal(run.status, 200)
    assert.match(run.value.goal.lastFinding!.summary, /新版路线图/)
    assert.ok(sent.some(text => text.includes('新版路线图')))
    const briefing = await call<{ report: { content: string } }>('POST', '/briefing/run', { kind: 'manual' })
    assert.equal(briefing.status, 200)
    assert.match(briefing.value.report.content, /目标进展「Aurora」：Aurora 公布了新版路线图/)
    assert.equal((await call('POST', `/goals/${id}/status`, { status: 'paused' })).status, 200)
    assert.equal((await call('POST', `/goals/${id}/run`, { force: false })).status, 409)
    assert.equal((await call('POST', `/goals/${id}/status`, { status: 'active' })).status, 200)
    assert.equal((await call('POST', `/goals/${id}/status`, { status: 'cancelled' })).status, 200)

    const turn = { text: '帮我持续追踪 Beacon', directlyAddressed: true, occurredAt: sundayEvening, senderName: 'Owner' }
    const ownerTurn = await runtime.kernel.runTurn({ ...turn, scope: ownerScope, senderId: 'owner', turnId: 'p9-owner', platform: 'web' })
    assert.equal(ownerTurn.toolCallsExecuted, 1)
    assert.deepEqual(toolExposures[0]?.filter(name => name.startsWith('shiloh_')), [
      'shiloh_group_digest', 'shiloh_vibe_feedback', 'shiloh_journal_read',
      'shiloh_list_goals', 'shiloh_manage_goal', 'shiloh_track_goal',
    ])
    toolExposures.length = 0
    const publicTurn = await runtime.kernel.runTurn({ ...turn, scope: publicScope, senderId: 'member', turnId: 'p9-public', platform: 'qq' })
    assert.equal(publicTurn.toolCallsExecuted, 0)
    assert.ok(toolExposures.length > 0 && toolExposures.every(names => names.every(name => !name.startsWith('shiloh_'))))
    const listed = await call<{ goals: TrackedGoalDto[]; runsToday: number; maxRunsPerDay: number }>('GET', '/goals')
    assert.deepEqual(listed.value.goals.map(goal => goal.title), ['Aurora', 'Beacon'])
    assert.equal(listed.value.runsToday, 1)
    assert.equal(listed.value.maxRunsPerDay, 2)

    await writeMemory(runtime.storage, 'stale-http', '过时的升级候选路径', { now: sundayEvening - 35 * day, confidence: 0.4, importance: 0.2 })
    assert.equal((await call('GET', '/reflections?limit=13')).status, 400)
    assert.equal((await call('POST', '/reflections/run', { kind: 'daily' })).status, 400)
    assert.equal((await call('POST', '/reflections/run', { deliver: 1 })).status, 400)
    assert.deepEqual((await call('GET', '/reflections')).value, { reports: [] })
    const reflection = await call<{ report: ButlerReflectionReport }>('POST', '/reflections/run', { deliver: true })
    assert.equal(reflection.status, 200)
    const report = reflection.value.report
    assert.equal(report.delivered, true)
    assert.match(report.summary, /已检查记忆质量/)
    assert.ok(sent.some(text => text.includes('希洛管家自省')))
    const suggestion = report.suggestions.find(item => item.kind === 'archive_stale')!
    const url = `/reflections/${report.id}/suggestions/${suggestion.id}`
    assert.equal((await call('POST', url, { action: 'approve' })).status, 400)
    assert.equal((await call('POST', '/reflections/missing/suggestions/sug-missing', { action: 'apply' })).status, 404)
    assert.equal((await call('POST', `/reflections/${report.id}/suggestions/sug-missing`, { action: 'dismiss' })).status, 404)
    assert.equal((await call('POST', url, { action: 'apply' })).status, 200)
    assert.equal((await runtime.storage.longTerm.getEntry('stale-http'))?.status, 'redacted')
    const reports = await call<{ reports: ButlerReflectionReport[] }>('GET', '/reflections?limit=1')
    assert.equal(reports.value.reports[0]?.suggestions.find(item => item.id === suggestion.id)?.status, 'applied')
    const savedSettings = await readFile(join(dir, 'data', 'jarvis-settings.json'), 'utf8')
    assert.ok(!savedSettings.includes(secret))
  } finally {
    authority.abort()
    await server.close()
    await runtime.close()
  }
})
