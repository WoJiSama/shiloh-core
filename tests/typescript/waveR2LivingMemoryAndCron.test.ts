import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase9ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase9.js'
import type { AgentConsoleAuthPort, AgentConsoleService } from '../../packages/core/contracts/agentConsole.js'
import type { KernelToolContext, KernelTurnTrace, KernelTurnTraceStats, KernelTurnTraceStorePort, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisQuietHoursSettings, JarvisSettingsData } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { ShilohJournalEntry } from '../../packages/plugin-sdk/contracts/livingMemory.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { computeNextRecurringSchedule } from '../../packages/core/control-plane/events/domain/eventPolicy.js'
import { createProactiveScheduler } from '../../packages/core/control-plane/events/infrastructure/proactiveScheduler.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { createShilohJournalService } from '../../plugins/persona-living/modules/memory/infrastructure/shilohJournalService.js'
import { createAgentSecretTextCheck } from '../../plugins/channel-qq/modules/messaging/infrastructure/agentSecretText.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import {
  createFileJarvisSettingsStore,
  DEFAULT_JARVIS_SETTINGS,
  DEFAULT_JOURNAL_SETTINGS,
  validateJarvisSettingsData,
} from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteLongTermMemoryStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteLongTermMemoryStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const AGENT_ID = 'shiloh-r2b'
const OTHER_AGENT_ID = 'agent-foreign'
const OWNER_ID = 'owner-r2b'
const SECRET = 'sk-wave-r2b-secret-token-998877'
const TOKEN = 'wave-r2b-console-token'
const allowsText = createAgentSecretTextCheck([SECRET])
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function startConsole(t: TestContext, services: readonly AgentConsoleService[]) {
  const frontendDir = tempDir(t, 'shiloh-r2b-fe-')
  writeFileSync(path.join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>', 'utf8')
  const authority = new AbortController()
  const auth: AgentConsoleAuthPort = {
    async state(credentials, guard) {
      guard.ensureCurrent()
      const ok = credentials.token === TOKEN
      return { hasUser: true, username: 'Owner', tokenWorks: ok, via: ok ? 'token' : null }
    },
    async authenticate(credentials, guard) {
      guard.ensureCurrent()
      return credentials.token === TOKEN ? { id: OWNER_ID, username: 'Owner', via: 'token' } : undefined
    },
    async run() { return {} },
    async authorize(_principal, _op, _binding, guard) {
      guard.ensureCurrent()
      return 'allowed'
    },
    isCurrent: () => true,
  }

  const app = createStandaloneAgentConsole({
    frontendDir,
    host: '127.0.0.1',
    port: 0,
    auth,
    services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: payload => allowsText(typeof payload === 'string' ? payload : Buffer.from(payload).toString('utf8')),
  })
  const addr = await app.listen()
  t.after(async () => {
    authority.abort()
    await app.close()
  })
  const base = `http://127.0.0.1:${addr.port}/api/jarvis`
  const api = (method: string, route: string, body?: unknown) => fetch(`${base}${route}`, {
    method,
    headers: {
      'x-console-token': TOKEN,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { api, base }
}

test('jarvisSettingsStore validates journal, personaExtensions.groupCulture, quietHours bounds, and legacy JSON defaults', async t => {
  assert.deepEqual(DEFAULT_JOURNAL_SETTINGS, { enabled: true, hour: 22, deliver: false, respectQuietHours: true })
  assert.ok(Object.isFrozen(DEFAULT_JOURNAL_SETTINGS))
  assert.equal(DEFAULT_JARVIS_SETTINGS.personaExtensions.groupCulture, true)
  assert.equal(DEFAULT_JARVIS_SETTINGS.journal, DEFAULT_JOURNAL_SETTINGS)

  // Valid explicit journal & groupCulture
  const custom = validateJarvisSettingsData({
    ...DEFAULT_JARVIS_SETTINGS,
    personaExtensions: { mood: true, rhythm: false, lifeInterests: true, groupCulture: false },
    journal: { enabled: true, hour: 21, deliver: true, respectQuietHours: false },
  })
  assert.equal(custom.personaExtensions.groupCulture, false)
  assert.deepEqual(custom.journal, { enabled: true, hour: 21, deliver: true, respectQuietHours: false })

  // quietHours rejects 24 and sleepFrom === sleepTo when enabled
  const baseQuiet = DEFAULT_JARVIS_SETTINGS.quietHours
  for (const quietHours of [
    { ...baseQuiet, sleepFrom: 24, sleepTo: 7 },
    { ...baseQuiet, sleepFrom: 23, sleepTo: 24 },
    { ...baseQuiet, enabled: true, sleepFrom: 22, sleepTo: 22 },
    { ...baseQuiet, sleepFrom: -1, sleepTo: 7 },
  ]) {
    assert.throws(
      () => validateJarvisSettingsData({ ...DEFAULT_JARVIS_SETTINGS, quietHours }),
      TypeError,
    )
  }

  // quietHours allows sleepFrom === sleepTo when disabled (as long as 0..23)
  const disabledSame = validateJarvisSettingsData({
    ...DEFAULT_JARVIS_SETTINGS,
    quietHours: { enabled: false, sleepFrom: 8, sleepTo: 8, timezoneOffsetHours: 8 },
  })
  assert.equal(disabledSame.quietHours.enabled, false)
  assert.equal(disabledSame.quietHours.sleepFrom, 8)
  assert.equal(disabledSame.quietHours.sleepTo, 8)

  // Invalid journal & groupCulture fields rejected
  for (const invalidData of [
    { ...DEFAULT_JARVIS_SETTINGS, personaExtensions: { mood: true, rhythm: true, lifeInterests: true, groupCulture: 'yes' } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: null },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, enabled: 1 } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, hour: 24 } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, hour: -1 } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, hour: 21.5 } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, deliver: 'true' } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, respectQuietHours: null } },
    { ...DEFAULT_JARVIS_SETTINGS, journal: { ...DEFAULT_JOURNAL_SETTINGS, extra: true } },
  ]) {
    assert.throws(() => validateJarvisSettingsData(invalidData), TypeError)
  }

  // Backwards compatibility: persisted legacy JSON missing `journal` and `personaExtensions.groupCulture`
  const filePath = path.join(tempDir(t, 'shiloh-r2b-settings-'), 'jarvis-settings.json')
  const { journal: _ignoredJournal, personaExtensions: fullPersona, ...restDefaults } = DEFAULT_JARVIS_SETTINGS
  const legacyPayload = {
    schema: 1,
    version: 3,
    updatedAt: 1_700_000_000_000,
    ...restDefaults,
    personaExtensions: {
      mood: fullPersona.mood,
      rhythm: fullPersona.rhythm,
      lifeInterests: fullPersona.lifeInterests,
    },
  }
  writeFileSync(filePath, JSON.stringify(legacyPayload), 'utf8')

  const store = createFileJarvisSettingsStore({ filePath, now: () => 1_700_000_001_000 })
  const loaded = await store.load()
  assert.equal(loaded.version, 3)
  assert.equal(loaded.personaExtensions.groupCulture, true)
  assert.deepEqual(loaded.journal, DEFAULT_JOURNAL_SETTINGS)

  const { schema: _schema, version: _version, updatedAt: _updatedAt, ...loadedData } = loaded
  const saved = await store.save(
    {
      ...loadedData,
      journal: { enabled: true, hour: 20, deliver: true, respectQuietHours: false },
      personaExtensions: { ...loadedData.personaExtensions, groupCulture: false },
    } satisfies JarvisSettingsData,
    { expectedVersion: 3 },
  )
  assert.equal(saved.ok, true)
  const reopened = await createFileJarvisSettingsStore({ filePath }).load()
  assert.equal(reopened.version, 4)
  assert.equal(reopened.personaExtensions.groupCulture, false)
  assert.deepEqual(reopened.journal, { enabled: true, hour: 20, deliver: true, respectQuietHours: false })
})

test('shilohJournalService aggregates multi-session owner messages, respects dynamic hour/quiet hours, and delivers safely', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  t.after(() => storage.close())

  const webDefaultScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' }
  const webProjectScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:project-alpha' }
  const qqOwnerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'private', scopeId: 'qq:owner:10001' }
  const publicGroupScope: UnifiedScopeKey = { trustDomain: 'public', agentId: AGENT_ID, scopeKind: 'group', scopeId: 'group-public' }

  // 2026-06-15 21:00 UTC+8 = 2026-06-15T13:00:00Z
  const hour21Ms = Date.parse('2026-06-15T13:00:00Z')
  // 2026-06-15 23:30 UTC+8 = 2026-06-15T15:30:00Z (quiet hours 23..7)
  const quietHourMs = Date.parse('2026-06-15T15:30:00Z')

  // Seed messages across 3 owner sessions + 1 public group + 1 secret message + 25 messages to verify latest-24 cap
  await storage.working.appendMessage({
    scope: webDefaultScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
    text: '最早的一条默认会话记录', createdAt: hour21Ms - 6 * HOUR_MS,
  })
  for (let i = 1; i <= 22; i++) {
    await storage.working.appendMessage({
      scope: webDefaultScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
      text: `默认会话进展 ${i}`, createdAt: hour21Ms - 5 * HOUR_MS + i * 60_000,
    })
  }
  await storage.working.appendMessage({
    scope: webProjectScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
    text: '在项目会话里完成了数据库索引优化', createdAt: hour21Ms - 2 * HOUR_MS,
  })
  await storage.working.appendMessage({
    scope: qqOwnerScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
    text: 'QQ私聊说晚饭吃了牛肉面', createdAt: hour21Ms - HOUR_MS,
  })
  await storage.working.appendMessage({
    scope: qqOwnerScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
    text: `QQ里的敏感秘钥 ${SECRET}`, createdAt: hour21Ms - 30 * 60_000,
  })
  await storage.working.appendMessage({
    scope: publicGroupScope, senderId: 'stranger', senderName: 'Stranger', role: 'user',
    text: '群聊里的外部消息不应进入主人日记', createdAt: hour21Ms - 10 * 60_000,
  })

  const capturedPayloads: string[] = []
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      const userPrompt = request.messages.find(msg => msg.role === 'user')?.content ?? ''
      capturedPayloads.push(userPrompt)
      yield {
        type: 'text_delta',
        delta: JSON.stringify({
          entry: '今天在项目会话里完成了数据库索引优化，晚饭还吃了牛肉面，真踏实。',
          mood: 'warm',
        }),
      }
      yield { type: 'done', finishReason: 'stop' }
    },
  }

  let enabled = true
  let journalHour = 21
  let deliver = true
  let respectQuietHours = true
  let deliverShouldThrow = false
  const delivered: ShilohJournalEntry[] = []
  const quietHours: JarvisQuietHoursSettings = { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }

  const service = createShilohJournalService({
    livingMemory: storage.living!,
    storage,
    agentId: AGENT_ID,
    ownerScope: webDefaultScope,
    getQuietHours: () => quietHours,
    getEnabled: () => enabled,
    getJournalHour: () => journalHour,
    getDeliver: () => deliver,
    getRespectQuietHours: () => respectQuietHours,
    deliverJournal: async entry => {
      delivered.push(entry)
      if (deliverShouldThrow) throw new Error('push channel offline')
      return true
    },
    modelProvider,
    resolveModel: () => 'test-model',
    allowsText,
    now: () => hour21Ms,
  })

  // Wrong hour (20:00 != 21:00) skips scheduled tick
  assert.equal(await service.tick({ now: hour21Ms - HOUR_MS }), null)
  assert.equal(delivered.length, 0)

  // Scheduled tick at 21:00 generates journal from all owner sessions and delivers once
  const scheduled = await service.tick({ now: hour21Ms })
  assert.ok(scheduled)
  assert.equal(scheduled.dayKey, '2026-06-15')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0]?.id, scheduled.id)

  const promptEvidence = capturedPayloads[0] ?? ''
  assert.match(promptEvidence, /项目会话里完成了数据库索引优化/u)
  assert.match(promptEvidence, /牛肉面/u)
  assert.equal(promptEvidence.includes(SECRET), false)
  assert.equal(promptEvidence.includes('群聊里的外部消息不应进入主人日记'), false)
  // Capped to latest 24 messages (the earliest message among 25 clean owner messages was trimmed)
  assert.equal(promptEvidence.includes('最早的一条默认会话记录'), false)
  const summary = JSON.parse(scheduled.sourceSummaryJson) as { messageCount: number }
  assert.equal(summary.messageCount, 24)

  // Second scheduled tick same day is idempotent and does NOT re-deliver
  assert.equal(await service.tick({ now: hour21Ms + 60_000 }), null)
  assert.equal(delivered.length, 1)

  // Delivery failure must NOT fail persistence on manual deliver=true
  deliverShouldThrow = true
  const forcedWithFailedDelivery = await service.generateTodayJournal({ force: true, deliver: true, now: hour21Ms })
  assert.ok(forcedWithFailedDelivery)
  assert.equal(delivered.length, 2)
  assert.equal((await service.getEntry('2026-06-15'))?.id, forcedWithFailedDelivery.id)

  // Dynamic journalHour + respectQuietHours = false allows scheduled tick during quiet hours (23:30)
  const nextDayQuietMs = quietHourMs + DAY_MS
  await storage.working.appendMessage({
    scope: webProjectScope, senderId: OWNER_ID, senderName: 'Owner', role: 'user',
    text: '第二天深夜也在写代码', createdAt: nextDayQuietMs - 10 * 60_000,
  })
  journalHour = 23
  deliver = false
  deliverShouldThrow = false
  respectQuietHours = true
  assert.equal(await service.tick({ now: nextDayQuietMs }), null)

  respectQuietHours = false
  const quietEntry = await service.tick({ now: nextDayQuietMs })
  assert.ok(quietEntry)
  assert.equal(quietEntry.dayKey, '2026-06-16')
  // deliver=false -> no additional delivery call
  assert.equal(delivered.length, 2)
  enabled = false
  assert.equal(await service.tick({ now: nextDayQuietMs + DAY_MS }), null)
})

test('computeNextRecurringSchedule supports 5-field cron in local timezone, scheduler, and builtin reminder tool', async t => {
  // Friday 2026-12-04 09:00 UTC+8 = 2026-12-04T01:00:00Z
  const friday9AmUtc8 = Date.UTC(2026, 11, 4, 1, 0, 0)
  // Monday 2026-12-07 09:00 UTC+8 = 2026-12-07T01:00:00Z
  const monday9AmUtc8 = Date.UTC(2026, 11, 7, 1, 0, 0)

  // Before 09:00 local on Friday -> hits Friday 09:00 local
  assert.equal(computeNextRecurringSchedule('0 9 * * 1-5', friday9AmUtc8 - 60_000, 8), friday9AmUtc8)
  // At 09:00 local on Friday -> skips Saturday & Sunday, hits Monday 09:00 local
  assert.equal(computeNextRecurringSchedule('0 9 * * 1-5', friday9AmUtc8, 8), monday9AmUtc8)

  // Comma list in local timezone (09:00 and 18:00 UTC+8)
  assert.equal(
    computeNextRecurringSchedule('0 9,18 * * *', friday9AmUtc8, 8),
    Date.UTC(2026, 11, 4, 10, 0, 0), // 18:00 UTC+8
  )
  assert.equal(
    computeNextRecurringSchedule('0 9,18 * * *', Date.UTC(2026, 11, 4, 10, 0, 0), 8),
    Date.UTC(2026, 11, 5, 1, 0, 0), // Next day 09:00 UTC+8
  )

  // Stepped hours (0 */4 * * * in UTC+8 -> 00, 04, 08, 12, 16, 20 local)
  assert.equal(
    computeNextRecurringSchedule('0 */4 * * *', friday9AmUtc8, 8),
    Date.UTC(2026, 11, 4, 4, 0, 0), // 12:00 UTC+8
  )

  // Combined dow including 7 as Sunday (2026-12-06 is Sunday)
  assert.equal(
    computeNextRecurringSchedule('30 10 * * 7', friday9AmUtc8, 8),
    Date.UTC(2026, 11, 6, 2, 30, 0), // Sunday 10:30 UTC+8
  )
  assert.equal(
    computeNextRecurringSchedule('0 10 * * 1-5,0', Date.UTC(2026, 11, 5, 1, 0, 0), 8), // Saturday 09:00 UTC+8
    Date.UTC(2026, 11, 6, 2, 0, 0), // Sunday 10:00 UTC+8
  )

  // Default 2-arg form preserves UTC semantics
  assert.equal(
    computeNextRecurringSchedule('0 9 * * 1-5', Date.UTC(2026, 11, 4, 9, 0, 0)),
    Date.UTC(2026, 11, 7, 9, 0, 0),
  )

  // Invalid cron expressions rejected cleanly without infinite loops
  for (const invalidExpr of [
    '60 * * * *',
    '0 24 * * *',
    '*/0 * * * *',
    '0 9 32 * *',
    '0 9 0 * *',
    '0 9 * 13 *',
    '0 9 * 0 *',
    '0 9 * * 8',
    '0 9 * * 5-2',
    '0 9 31 2 *',
    '0 9 * *',
    '0 9 * * * *',
    '0 9, * * *',
  ]) {
    assert.equal(computeNextRecurringSchedule(invalidExpr, friday9AmUtc8, 8), undefined, invalidExpr)
  }

  // ProactiveScheduler passes getTimezoneOffsetHours to computeNextRecurringSchedule
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: friday9AmUtc8 })
  t.after(() => storage.close())
  const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: OWNER_ID }
  await storage.commitments.create({
    id: 'weekday-standup',
    agentId: AGENT_ID,
    trustDomain: 'owner',
    target: ownerScope,
    createdBy: OWNER_ID,
    kind: 'recurring_task',
    riskTier: 'L1_SAFE_WRITE',
    title: 'Weekday standup',
    payloadJson: '{}',
    scheduleAt: friday9AmUtc8,
    cronExpr: '0 9 * * 1-5',
    now: friday9AmUtc8,
  })
  const scheduler = createProactiveScheduler({
    storage,
    leaseOwner: 'tz-worker',
    getTimezoneOffsetHours: () => 8,
    async dispatchCommitment() {
      return { status: 'completed' }
    },
  })
  const tickReport = await scheduler.tick(friday9AmUtc8)
  assert.equal(tickReport.completedCount, 1)
  assert.equal((await storage.commitments.get('weekday-standup'))?.scheduleAt, monday9AmUtc8)

  // jarvis_reminder_create validates and computes first scheduleAt in owner timezone
  const tools = createJarvisBuiltinTools({
    storage,
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    getTimezoneOffsetHours: () => 8,
    now: () => friday9AmUtc8,
  })
  const reminderCreate = tools.find(tool => tool.name === 'jarvis_reminder_create')!
  const toolCtx: KernelToolContext = {
    scope: ownerScope,
    trustDomain: 'owner',
    senderId: OWNER_ID,
    senderName: 'Owner',
    turnId: 'turn-cron-tz',
    platform: 'web',
    taskFirst: true,
    isCurrent: () => true,
    async ensureCurrent() {},
  }
  const created = await reminderCreate.execute({ title: '工作日晨会', cronExpr: '0 9 * * 1-5' }, toolCtx)
  assert.equal(created.status, 'succeeded', created.content)
  assert.equal((created.data as { scheduleAt: number }).scheduleAt, monday9AmUtc8)
  await assert.rejects(
    reminderCreate.execute({ title: '非法 Cron', cronExpr: '0 24 * * *' }, toolCtx),
    /Invalid cronExpr/u,
  )
})

test('sqliteLongTermMemoryStore skips embeddings when includeEmbeddings=false, avoids write lock during search/ranking, bounds FTS5 tokens, and exposes shared DB handle', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  t.after(() => storage.close())

  // Shared DatabaseSync handle exposed cleanly
  assert.ok(storage.database)
  assert.equal(storage.getDatabase(), storage.database)

  const db = storage.getDatabase()
  const store = createSqliteLongTermMemoryStore(db)
  const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' }
  const scopeKey = serializeUnifiedScopeKey(ownerScope)

  await store.upsertEntry({
    id: 'mem-vec',
    scope: ownerScope,
    kind: 'knowledge',
    content: 'Starlight observatory telescope calibration notes',
    epistemic: 'confirmed',
    embedding: [0.6, 0.8],
    embeddingModel: 'embed-v1',
    provenance: { sourceScopeKey: scopeKey, occurredAt: 1_000 },
    now: 1_000,
  })
  await store.upsertEntry({
    id: 'mem-tail',
    scope: ownerScope,
    kind: 'knowledge',
    content: 'Rarekeyword55 only appears at tail token',
    epistemic: 'confirmed',
    provenance: { sourceScopeKey: scopeKey, occurredAt: 1_000 },
    now: 1_000,
  })

  // 1. includeEmbeddings: false returns embedding: null without JSON.parsing embedding_json
  const originalParse = JSON.parse
  let vectorParses = 0
  t.mock.method(JSON, 'parse', (text: string) => {
    if (text === '[0.6,0.8]') vectorParses++
    return originalParse(text)
  })

  const withoutEmbeddings = await store.listEntries({ viewerScope: ownerScope, includeEmbeddings: false })
  const vecMeta = withoutEmbeddings.find(entry => entry.id === 'mem-vec')
  assert.ok(vecMeta)
  assert.equal(vecMeta.embedding, null)
  assert.equal(vecMeta.embeddingModel, 'embed-v1')
  assert.equal(vectorParses, 0)

  const withEmbeddings = await store.listEntries({ viewerScope: ownerScope })
  assert.deepEqual(withEmbeddings.find(entry => entry.id === 'mem-vec')?.embedding, [0.6, 0.8])
  assert.equal(vectorParses, 1)

  // 2. hybridSearch runs read/ranking in deferred BEGIN, only touches stale rows in separate BEGIN IMMEDIATE
  const execLog: string[] = []
  const originalExec = db.exec.bind(db)
  t.mock.method(db, 'exec', (sql: string) => {
    execLog.push(sql)
    return originalExec(sql)
  })

  // First search (lastAccessedAt === null): deferred read transaction followed by separate immediate touch transaction
  const firstHits = await store.hybridSearch({
    viewerScope: ownerScope,
    queryText: 'telescope',
    queryEmbedding: [0.6, 0.8],
    now: 10_000,
  })
  assert.equal(firstHits[0]?.entry.id, 'mem-vec')
  assert.equal(firstHits[0]?.entry.lastAccessedAt, 10_000)
  assert.deepEqual(execLog, ['BEGIN', 'COMMIT', 'BEGIN IMMEDIATE', 'COMMIT'])

  // Second search within 60s staleness window: ZERO write locks acquired!
  execLog.length = 0
  const rapidHits = await store.hybridSearch({
    viewerScope: ownerScope,
    queryText: 'telescope',
    queryEmbedding: [0.6, 0.8],
    now: 30_000,
  })
  assert.equal(rapidHits[0]?.entry.lastAccessedAt, 10_000)
  assert.deepEqual(execLog, ['BEGIN', 'COMMIT'])

  // Third search after >= 60s staleness window: updates lastAccessedAt in separate short write transaction
  execLog.length = 0
  const staleHits = await store.hybridSearch({
    viewerScope: ownerScope,
    queryText: 'telescope',
    queryEmbedding: [0.6, 0.8],
    now: 70_000,
  })
  assert.equal(staleHits[0]?.entry.lastAccessedAt, 70_000)
  assert.equal((await store.getEntry('mem-vec'))?.lastAccessedAt, 70_000)
  assert.deepEqual(execLog, ['BEGIN', 'COMMIT', 'BEGIN IMMEDIATE', 'COMMIT'])

  // 3. Long 60-token query is bounded to <= 12 FTS5 OR tokens and succeeds cleanly
  let observedFtsMatch: string | undefined
  const originalPrepare = db.prepare.bind(db)
  t.mock.method(db, 'prepare', (sql: string) => {
    const stmt = originalPrepare(sql)
    if (sql.includes('long_term_memories_fts MATCH ?')) {
      const origIterate = stmt.iterate.bind(stmt)
      stmt.iterate = ((...args: Parameters<typeof stmt.iterate>) => {
        if (typeof args[0] === 'string') observedFtsMatch = args[0]
        return origIterate(...args)
      }) as typeof stmt.iterate
    }
    return stmt
  })
  const longPromptTokens = [
    'telescope',
    ...Array.from({ length: 58 }, (_, i) => `fillerword${i}`),
    'rarekeyword55',
  ]
  const longQueryHits = await store.hybridSearch({
    viewerScope: ownerScope,
    queryText: longPromptTokens.join(' '),
    now: 80_000,
  })
  assert.deepEqual(longQueryHits.map(hit => hit.entry.id), ['mem-vec'])
  assert.ok(observedFtsMatch)
  assert.equal(observedFtsMatch.split(' OR ').length, 12)
})

test('Console Phase 9 supports open-loops status mutation with ownership enforcement and scrubbed traces read', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: 1_000 })
  t.after(() => storage.close())
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0)

  const ownedScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' }
  const foreignScope: UnifiedScopeKey = { trustDomain: 'owner', agentId: OTHER_AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' }

  const ownedLoop = (await storage.living!.createOpenLoop({
    id: 'loop-owned-1',
    agentId: AGENT_ID,
    scope: ownedScope,
    subjectId: OWNER_ID,
    topic: `核对账单 ${SECRET}`,
    contextExcerpt: `备注 ${SECRET}`,
    followUpAfter: nowMs + HOUR_MS,
    expiresAt: nowMs + DAY_MS,
    now: nowMs,
  })).record
  const foreignLoop = (await storage.living!.createOpenLoop({
    id: 'loop-foreign-1',
    agentId: OTHER_AGENT_ID,
    scope: foreignScope,
    subjectId: OWNER_ID,
    topic: 'Foreign agent topic',
    followUpAfter: nowMs + HOUR_MS,
    expiresAt: nowMs + DAY_MS,
    now: nowMs,
  })).record

  const storedTraces: KernelTurnTrace[] = [
    {
      turnId: 'trace-recent-web',
      agentId: AGENT_ID,
      scopeKey: `owner:${AGENT_ID}:owner:web:default`,
      trustDomain: 'owner',
      platform: 'web',
      mode: 'owner_direct',
      intent: 'explicit_task',
      taskFirst: true,
      status: 'failed',
      errorCode: 'tool_error',
      errorSummary: `Upstream failed with ${SECRET}`,
      startedAt: nowMs - 2_000,
      completedAt: nowMs - 1_000,
      durationMs: 1_000,
      rounds: 1,
      toolCallsExecuted: 1,
      usage: { inputTokens: 100, cachedTokens: 40, outputTokens: 20 },
      recalledMemories: [{ id: `mem-${SECRET}`, rrfScore: 0.5, vectorScore: 0.8, bm25Score: 0.2 }],
      toolCalls: [{
        name: `tool_${SECRET}`,
        riskTier: 'L0_READ',
        status: 'failed',
        durationMs: 50,
        errorSummary: `Secret leaked ${SECRET}`,
      }],
      pendingApprovalIds: [],
      activePersonaExtensions: ['mood'],
      suppressedPersonaExtensions: [],
    },
    {
      turnId: 'trace-old-qq',
      agentId: AGENT_ID,
      scopeKey: `public:${AGENT_ID}:group:g1`,
      trustDomain: 'public',
      platform: 'qq',
      mode: 'public_addressed',
      intent: 'casual_chat',
      taskFirst: false,
      status: 'completed',
      startedAt: nowMs - 10 * HOUR_MS,
      completedAt: nowMs - 10 * HOUR_MS + 200,
      durationMs: 200,
      rounds: 1,
      toolCallsExecuted: 0,
      recalledMemories: [],
      toolCalls: [],
      pendingApprovalIds: [],
      activePersonaExtensions: [],
      suppressedPersonaExtensions: [],
    },
    {
      turnId: 'trace-foreign',
      agentId: OTHER_AGENT_ID,
      scopeKey: `owner:${OTHER_AGENT_ID}:owner:web:default`,
      trustDomain: 'owner',
      platform: 'web',
      mode: 'owner_direct',
      intent: 'explicit_task',
      taskFirst: true,
      status: 'completed',
      startedAt: nowMs - 500,
      completedAt: nowMs - 400,
      durationMs: 100,
      rounds: 1,
      toolCallsExecuted: 0,
      recalledMemories: [],
      toolCalls: [],
      pendingApprovalIds: [],
      activePersonaExtensions: [],
      suppressedPersonaExtensions: [],
    },
  ]

  const mockTraceStore: KernelTurnTraceStorePort = {
    async record() {},
    async listTraces(filter = {}) {
      return storedTraces
        .filter(trace =>
          (filter.agentId === undefined || trace.agentId === filter.agentId)
          && (filter.platform === undefined || trace.platform === filter.platform)
          && (filter.status === undefined || trace.status === filter.status)
          && (filter.sinceMs === undefined || trace.completedAt >= filter.sinceMs),
        )
        .slice(0, filter.limit ?? 50)
    },
    async listRecentTurnFailures() { return [] },
    async summarizeStats(filter = {}): Promise<KernelTurnTraceStats> {
      const matching = storedTraces.filter(trace =>
        (filter.agentId === undefined || trace.agentId === filter.agentId)
        && (filter.sinceMs === undefined || trace.completedAt >= filter.sinceMs),
      )
      return {
        totalTurns: matching.length,
        byStatus: {
          completed: matching.filter(t => t.status === 'completed').length,
          skipped: 0,
          awaiting_approval: 0,
          aborted: 0,
          failed: matching.filter(t => t.status === 'failed').length,
        },
        avgDurationMs: 600,
        p50DurationMs: 200,
        p95DurationMs: 1_000,
        totalInputTokens: 100,
        totalCachedTokens: 40,
        cacheHitRatio: 0.4,
        topFailedTools: [{ name: `tool_${SECRET}`, count: 1 }],
      }
    },
  }

  const { api } = await startConsole(t, createStandalonePhase9ConsoleServices({
    livingMemory: storage.living!,
    turnTraceStore: mockTraceStore,
    agentId: AGENT_ID,
    allowsText,
    now: () => nowMs,
  }))

  // 1. Open loops status: resolves, dismisses, reopens owned loop; scrubs stored secrets
  const resolveRes = await api('POST', `/open-loops/${ownedLoop.id}/status`, { status: 'resolved' })
  assert.equal(resolveRes.status, 200)
  const resolvedRaw = await resolveRes.text()
  assert.equal(resolvedRaw.includes(SECRET), false)
  assert.ok(resolvedRaw.includes('已拦截'))
  const resolvedJson = JSON.parse(resolvedRaw) as { ok: boolean; openLoop: { id: string; status: string } }
  assert.equal(resolvedJson.ok, true)
  assert.equal(resolvedJson.openLoop.status, 'resolved')

  const dismissRes = await api('POST', `/open-loops/${ownedLoop.id}/status`, { status: 'dismissed' })
  assert.equal(dismissRes.status, 200)
  const dismissedJson = await dismissRes.json() as { ok: boolean; openLoop: { status: string } }
  assert.equal(dismissedJson.ok, true)
  assert.equal(dismissedJson.openLoop.status, 'expired')

  const reopenRes = await api('POST', `/open-loops/${ownedLoop.id}/status`, { status: 'open' })
  assert.equal(reopenRes.status, 200)
  assert.equal((await reopenRes.json() as { openLoop: { status: string } }).openLoop.status, 'open')

  // Foreign-agent loop returns 404 and remains untouched
  const foreignRes = await api('POST', `/open-loops/${foreignLoop.id}/status`, { status: 'resolved' })
  assert.equal(foreignRes.status, 404)
  assert.equal((await storage.living!.listOpenLoops({ agentId: OTHER_AGENT_ID }))[0]?.status, 'open')

  // Invalid status / body rejected with 400
  assert.equal((await api('POST', `/open-loops/${ownedLoop.id}/status`, { status: 'invalid' })).status, 400)
  assert.equal((await api('POST', `/open-loops/${ownedLoop.id}/status`, { status: 'resolved', extra: true })).status, 400)

  // ensureCurrent revocation after ownership lookup blocks mutation
  const statusService = createStandalonePhase9ConsoleServices({
    livingMemory: storage.living!,
    agentId: AGENT_ID,
    allowsText,
    now: () => nowMs,
  }).find(service => service.operation === 'jarvis.open-loops.status')!
  let ensureCalls = 0
  await assert.rejects(
    statusService.handle!(
      {
        method: 'POST',
        pathname: `/api/jarvis/open-loops/${ownedLoop.id}/status`,
        params: { id: ownedLoop.id },
        query: {},
        body: { status: 'resolved' },
      },
      {
        principal: { id: OWNER_ID, username: 'Owner', via: 'token' },
        signal: new AbortController().signal,
        isCurrent: () => ensureCalls < 2,
        ensureCurrent() {
          ensureCalls++
          if (ensureCalls >= 2) throw new Error('authority_revoked')
        },
      },
    ),
    /authority_revoked/u,
  )
  assert.equal((await storage.living!.listOpenLoops({ agentId: AGENT_ID }))[0]?.status, 'open')

  // 2. Traces read: returns scrubbed traces + stats filtered by agentId and query parameters
  const allTracesRes = await api('GET', '/traces')
  assert.equal(allTracesRes.status, 200)
  const allTracesText = await allTracesRes.text()
  assert.equal(allTracesText.includes(SECRET), false)
  assert.ok(allTracesText.includes('已拦截'))
  const allTracesJson = JSON.parse(allTracesText) as {
    available: boolean
    traces: KernelTurnTrace[]
    stats: KernelTurnTraceStats
  }
  assert.equal(allTracesJson.available, true)
  assert.deepEqual(allTracesJson.traces.map(trace => trace.turnId), ['trace-recent-web', 'trace-old-qq'])
  assert.equal(allTracesJson.stats.totalTurns, 2)
  assert.equal(allTracesJson.stats.topFailedTools[0]?.name.includes(SECRET), false)

  // Filter by platform, status, sinceHours, limit
  const filteredRes = await api('GET', '/traces?platform=web&status=failed&sinceHours=2&limit=5')
  assert.equal(filteredRes.status, 200)
  const filteredJson = await filteredRes.json() as { traces: KernelTurnTrace[]; stats: KernelTurnTraceStats }
  assert.deepEqual(filteredJson.traces.map(trace => trace.turnId), ['trace-recent-web'])
  assert.equal(filteredJson.stats.totalTurns, 1)

  // Invalid trace query params -> 400
  for (const query of ['?limit=0', '?limit=101', '?sinceHours=0', '?sinceHours=721', '?status=bogus', '?unexpected=1']) {
    assert.equal((await api('GET', `/traces${query}`)).status, 400, query)
  }

  // Unavailable trace store returns available: false
  const { api: apiWithoutTraces } = await startConsole(t, createStandalonePhase9ConsoleServices({
    agentId: AGENT_ID,
    allowsText,
  }))
  const unavailableRes = await apiWithoutTraces('GET', '/traces')
  assert.equal(unavailableRes.status, 200)
  assert.deepEqual(await unavailableRes.json(), { available: false, traces: [], stats: null })
})
