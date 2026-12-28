import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisSettingsServices } from '../../apps/server/bootstrap/standaloneAgentConsoleSettings.js'
import type { AgentConsoleAuthPort, AgentConsoleContext, AgentConsoleJson } from '../../packages/core/contracts/agentConsole.js'
import type { KernelStreamEvent } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { JarvisSettingsData, JarvisSettingsSnapshot } from '../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createJarvisBuiltinTools, type JarvisBuiltinToolsOptions } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createFileJarvisSettingsStore, DEFAULT_JARVIS_SETTINGS, validateJarvisSettingsData } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { DEFAULT_WAKE_WORDS } from '../../plugins/channel-voice/modules/voice/domain/voiceTurnPolicy.js'

const timestamp = Date.parse('2026-01-02T20:03:04.000Z')
const now = () => timestamp
const agentId = 'test-jarvis'
const ownerUserId = 'owner-user'
const ownerScope = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
const publicScope = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'public-group' } satisfies UnifiedScopeKey

type ToolResult = Extract<KernelStreamEvent, { type: 'tool_call_result' }>

function toolsFixture(t: TestContext, options: Pick<JarvisBuiltinToolsOptions, 'timezoneOffsetHours' | 'webSearch' | 'embeddingPort'> = {}) {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: timestamp })
  t.after(() => storage.close())
  const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, now, ...options })
  let turnNumber = 0

  async function call(name: string, input: Record<string, unknown> = {}, scope: UnifiedScopeKey = ownerScope, signal?: AbortSignal) {
    const turnId = `turn-${++turnNumber}`
    const kernel = createAgentKernel({
      storage, defaultModel: 'test-model', baseSystemPrompt: 'Jarvis', now, toolResolver: () => tools,
      modelProvider: {
        async *streamCompletion(request) {
          if (request.messages.at(-1)?.role === 'tool') {
            yield { type: 'text_delta', delta: 'Done.' }
            yield { type: 'done', finishReason: 'stop' }
            return
          }
          assert.ok(request.tools?.some(tool => tool.function.name === name))
          yield { type: 'tool_call_delta', index: 0, id: `call-${turnId}`, name, argumentsDelta: JSON.stringify(input) }
          yield { type: 'done', finishReason: 'tool_calls' }
        },
      },
    })
    const results: ToolResult[] = []
    const turn = await kernel.runTurn({
      turnId, scope, platform: 'web', senderId: scope.trustDomain === 'owner' ? ownerUserId : 'public-user',
      senderName: 'Test user', directlyAddressed: true, text: 'Run the requested Jarvis tool.', occurredAt: timestamp,
      ...(signal === undefined ? {} : { signal }),
    }, event => { if (event.type === 'tool_call_result') results.push(event) })
    assert.equal(turn.status, 'completed', turn.errorMessage)
    assert.equal(results.length, 1)
    const result = results[0]
    assert.ok(result)
    assert.equal(result.name, name)
    return result
  }

  return { storage, tools, call }
}

function toolJson<T>(result: ToolResult): T {
  assert.equal(result.status, 'succeeded', result.content)
  return JSON.parse(result.content) as T
}

function putMemory(storage: UnifiedStoragePort, scope: UnifiedScopeKey, content: string, subjectId?: string) {
  return storage.longTerm.upsertEntry({
    scope, content, kind: 'knowledge', epistemic: 'reported', portable: true, now: timestamp,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), occurredAt: timestamp },
    ...(subjectId === undefined ? {} : { subjectId }),
  })
}

test('Jarvis reports UTC and local time with the local weekday', async t => {
  const defaults = toolsFixture(t)
  assert.deepEqual(toolJson(await defaults.call('jarvis_current_time')), {
    utcIso: '2026-01-02T20:03:04.000Z', localTime: '2026-01-03 04:03:04', weekday: 'Saturday',
    timestampMs: timestamp, timezoneOffsetHours: 8,
  })
  const override = toolsFixture(t, { timezoneOffsetHours: () => -3.5 })
  assert.deepEqual(toolJson(await override.call('jarvis_current_time')), {
    utcIso: '2026-01-02T20:03:04.000Z', localTime: '2026-01-02 16:33:04', weekday: 'Friday',
    timestampMs: timestamp, timezoneOffsetHours: -3.5,
  })
  assert.equal(defaults.tools.find(tool => tool.name === 'jarvis_current_time')?.riskTier, 'L0_READ')
})

test('Jarvis remembers, searches by trust domain and forgets an individual Owner memory', async t => {
  const { storage, call } = toolsFixture(t)
  const content = 'Saffron risotto is my favorite dinner'
  const { id } = toolJson<{ id: string }>(await call('jarvis_memory_remember', { content, kind: 'preference', subjectId: ownerUserId }))
  const memory = await storage.longTerm.getEntry(id)
  assert.equal(memory?.epistemic, 'confirmed')
  assert.deepEqual(memory?.provenance, { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), authorId: ownerUserId, occurredAt: timestamp })
  const inGroup = await putMemory(storage, publicScope, 'Saffron is discussed in this group')
  await putMemory(storage, { ...publicScope, scopeId: 'other-group' }, 'Saffron in another group')
  const unrelated = await putMemory(storage, ownerScope, 'I also like fresh bread', ownerUserId)

  const owner = toolJson<{ hits: { score: number }[] }>(await call('jarvis_memory_search', { query: 'saffron', limit: 1 }))
  const score = owner.hits[0]?.score
  assert.ok(typeof score === 'number' && score > 0)
  assert.deepEqual(owner.hits, [{ id, kind: 'preference', content, score, confidence: memory?.confidence }])
  const group = toolJson<{ hits: { id: string }[] }>(await call('jarvis_memory_search', { query: 'saffron' }, publicScope))
  assert.deepEqual(group.hits.map(hit => hit.id), [inGroup.id])

  assert.deepEqual(toolJson(await call('jarvis_memory_forget', { memoryId: id })), { memoryId: id, forgotten: true })
  assert.equal((await storage.longTerm.getEntry(id))?.status, 'redacted')
  assert.equal((await storage.longTerm.getEntry(id))?.content, '')
  assert.deepEqual(toolJson(await call('jarvis_memory_search', { query: 'saffron' })), { hits: [] })
  assert.equal((await storage.longTerm.getEntry(unrelated.id))?.status, 'active')
  assert.equal((await call('jarvis_memory_remember', { content: 'x'.repeat(1001) })).status, 'failed')
})

test('Jarvis remembers with embeddings and searches both lexical and semantic matches', async t => {
  const controller = new AbortController()
  const { signal } = controller
  const embeddingInputs: { text: string; signal?: AbortSignal | undefined }[] = []
  const model = 'memory-embedding'
  const { storage, call } = toolsFixture(t, {
    embeddingPort: {
      configured: true,
      async embed(text, options) {
        embeddingInputs.push({ text, signal: options?.signal })
        if (text.includes('fallback')) throw new Error('Embedding unavailable')
        return { vector: [1, 0], model }
      },
    },
  })
  const content = 'Pear trees will be planted in spring'
  const remembered = toolJson<{ id: string; embedded: boolean }>(
    await call('jarvis_memory_remember', { content }, ownerScope, signal),
  )
  assert.equal(remembered.embedded, true)
  const entry = await storage.longTerm.getEntry(remembered.id)
  assert.deepEqual(entry?.embedding, [1, 0])
  assert.equal(entry?.embeddingModel, model)

  const lexical = await putMemory(storage, ownerScope, 'Orchard watering schedule')
  const noise = await storage.longTerm.upsertEntry({
    scope: ownerScope, kind: 'self_note', content: 'Office parking map', embedding: [0.3, 0.954], embeddingModel: model,
    epistemic: 'confirmed', provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: timestamp }, now: timestamp,
  })
  const { hits } = toolJson<{ hits: { id: string }[] }>(await call('jarvis_memory_search', { query: 'orchard' }, ownerScope, signal))
  assert.deepEqual(new Set(hits.map(hit => hit.id)), new Set([remembered.id, lexical.id]))
  assert.equal((await storage.longTerm.getEntry(noise.id))?.lastAccessedAt, null)
  assert.deepEqual(embeddingInputs.map(input => input.text), [content, 'orchard'])
  controller.abort()
  for (const input of embeddingInputs) {
    assert.notEqual(input.signal, signal)
    assert.equal(input.signal?.aborted, true)
    assert.equal(input.signal?.reason, signal.reason)
  }

  const fallback = toolJson<{ id: string; embedded: boolean }>(await call('jarvis_memory_remember', { content: 'fallback note' }))
  assert.equal(fallback.embedded, false)
  assert.equal((await storage.longTerm.getEntry(fallback.id))?.embedding, null)
  const degraded = toolJson<{ hits: { id: string }[] }>(await call('jarvis_memory_search', { query: 'fallback' }))
  assert.deepEqual(degraded.hits.map(hit => hit.id), [fallback.id])
})

test('Jarvis checks turn authority again after embedding a proposed memory', async t => {
  let current = true
  const { storage, tools } = toolsFixture(t, {
    embeddingPort: {
      configured: true,
      async embed() {
        current = false
        return { vector: [1, 0], model: 'memory-embedding' }
      },
    },
  })
  const remember = tools.find(tool => tool.name === 'jarvis_memory_remember')
  assert.ok(remember)
  await assert.rejects(remember.execute({ content: 'Proposed memory' }, {
    turnId: 'revoked-turn', platform: 'web', scope: ownerScope, trustDomain: 'owner',
    senderId: ownerUserId, senderName: 'Owner', taskFirst: false,
    isCurrent: () => current,
    async ensureCurrent() { if (!current) throw new Error('Turn is no longer current') },
  }), /Turn is no longer current/)
  assert.deepEqual(await storage.longTerm.listEntries({ viewerScope: ownerScope }), [])
})

test('Jarvis can record a scoped redaction for a matching memory subject', async t => {
  const { storage, call } = toolsFixture(t)
  const memory = await putMemory(storage, ownerScope, 'Research preference for this subject', 'subject-user')
  const otherScope = await putMemory(storage, { ...ownerScope, scopeId: 'web:other' }, 'Research notes from another scope', 'subject-user')

  assert.equal((await call('jarvis_memory_forget', { memoryId: memory.id, subjectId: 'another-user' })).status, 'failed')
  assert.deepEqual(toolJson(await call('jarvis_memory_forget', { memoryId: memory.id, subjectId: 'subject-user' })), {
    memoryId: memory.id, forgotten: true,
  })
  assert.deepEqual(await storage.longTerm.getRedactions(agentId, 'subject-user'), [{ agentId, subjectId: 'subject-user',
    scopeKey: serializeUnifiedScopeKey(ownerScope), disabled: true, erasedBeforeAt: timestamp, updatedAt: timestamp }])
  const { hits } = toolJson<{ hits: { id: string }[] }>(await call('jarvis_memory_search', { query: 'research' }))
  assert.deepEqual(hits.map(hit => hit.id), [otherScope.id])
})

test('Jarvis schedules one-shot and recurring reminders, lists active commitments and cancels by ID', async t => {
  const { storage, call } = toolsFixture(t)
  const one = toolJson<{ id: string }>(await call('jarvis_reminder_create', { title: 'Call home', note: 'Use the office phone', delaySeconds: 60 }))
  const reminder = await storage.commitments.get(one.id)
  assert.equal(reminder?.kind, 'reminder')
  assert.equal(reminder?.trustDomain, 'owner')
  assert.equal(reminder?.riskTier, 'L1_SAFE_WRITE')
  assert.deepEqual(reminder?.target, { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: ownerUserId })
  assert.equal(reminder?.scheduleAt, timestamp + 60_000)
  assert.equal(reminder?.payloadJson, '{"note":"Use the office phone"}')

  const cronExpr = '*/15 * * * *'
  const recurring = toolJson<{ id: string }>(await call('jarvis_reminder_create', { title: 'Stretch', cronExpr }))
  const repeated = await storage.commitments.get(recurring.id)
  assert.equal(repeated?.kind, 'recurring_task')
  assert.equal(repeated?.cronExpr, cronExpr)
  assert.equal(repeated?.scheduleAt, Date.parse('2026-01-02T20:15:00.000Z'))

  const scheduled = toolJson<{ id: string; scheduleAt: number }>(await call('jarvis_reminder_create', {
    title: 'Check calendar', scheduleAtIso: '2026-01-03T04:03:04+08:00',
  }))
  assert.equal(scheduled.scheduleAt, timestamp)
  const { record: awaiting } = await storage.commitments.create({
    agentId, target: ownerScope, trustDomain: 'owner', createdBy: ownerUserId, title: 'Pending approval',
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED', payloadJson: '{}', scheduleAt: timestamp + 1, now: timestamp,
  })
  const listed = toolJson<{ commitments: { id: string; status: string }[] }>(await call('jarvis_reminder_list'))
  assert.deepEqual(listed.commitments.map(({ id, status }) => [id, status]), [
    [scheduled.id, 'pending'], [awaiting.id, 'awaiting_approval'], [one.id, 'pending'], [recurring.id, 'pending'],
  ])
  assert.equal(toolJson<{ status: string }>(await call('jarvis_reminder_cancel', { id: one.id })).status, 'cancelled')
  assert.equal((await storage.commitments.get(one.id))?.status, 'cancelled')
  assert.deepEqual(toolJson<{ commitments: { id: string }[] }>(await call('jarvis_reminder_list')).commitments.map(record => record.id),
    [scheduled.id, awaiting.id, recurring.id])

  for (const schedule of [{}, { delaySeconds: -1 }, { scheduleAtIso: '2026-01-02T20:03:03.000Z' },
    { scheduleAtIso: '2026-02-30T12:00:00Z' }, { delaySeconds: 1, cronExpr: '99 * * * *' }]) {
    assert.equal((await call('jarvis_reminder_create', { title: 'Invalid schedule', ...schedule })).status, 'failed')
  }
  assert.equal((await storage.commitments.list({ agentId })).length, 4)
})

test('Public turns cannot mutate Owner memories or reminders or list Owner commitments', async t => {
  const { storage, tools, call } = toolsFixture(t)
  const memory = toolJson<{ id: string }>(await call('jarvis_memory_remember', { content: 'An Owner note' }))
  const reminder = toolJson<{ id: string }>(await call('jarvis_reminder_create', { title: 'Owner reminder', delaySeconds: 0 }))
  const publicCommitment = await storage.commitments.create({
    agentId, target: publicScope, trustDomain: 'public', createdBy: 'public-user', title: 'Group reminder',
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', payloadJson: '{}', scheduleAt: timestamp, now: timestamp,
  })

  for (const [name, inputs] of [
    ['jarvis_memory_remember', { content: 'Denied note' }], ['jarvis_memory_forget', { memoryId: memory.id }],
    ['jarvis_reminder_create', { title: 'Denied reminder', delaySeconds: 0 }], ['jarvis_reminder_cancel', { id: reminder.id }],
  ] as const) {
    assert.equal(tools.find(tool => tool.name === name)?.riskTier, 'L1_SAFE_WRITE')
    const result = await call(name, inputs, publicScope)
    assert.equal(result.status, 'failed')
    assert.match(result.content, /Permission denied/u)
  }
  assert.equal((await storage.longTerm.getEntry(memory.id))?.status, 'active')
  assert.equal((await storage.commitments.get(reminder.id))?.status, 'pending')
  const { commitments } = toolJson<{ commitments: { id: string }[] }>(await call('jarvis_reminder_list', {}, publicScope))
  assert.deepEqual(commitments.map(record => record.id), [publicCommitment.record.id])
  assert.equal((await call('jarvis_reminder_cancel', { id: publicCommitment.record.id })).status, 'failed')
})

test('Jarvis exposes web search only with a provider and bounds its query and result', async t => {
  assert.equal(toolsFixture(t).tools.some(tool => tool.name === 'jarvis_web_search'), false)
  const requests: { query: string; signal: AbortSignal }[] = []
  const providerText = 'Weather result '.repeat(800)
  const { tools, call } = toolsFixture(t, {
    async webSearch(query, signal) {
      requests.push({ query, signal })
      return providerText
    },
  })
  assert.equal(tools.find(tool => tool.name === 'jarvis_web_search')?.riskTier, 'L0_READ')
  const controller = new AbortController()
  const { signal } = controller
  const result = await call('jarvis_web_search', { query: ' local weather ' }, ownerScope, signal)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.content, providerText.slice(0, 8000))
  assert.equal((await call('jarvis_web_search', { query: ' ' })).status, 'failed')
  assert.equal((await call('jarvis_web_search', { query: 'x'.repeat(401) })).status, 'failed')
  assert.deepEqual(requests.map(request => request.query), ['local weather'])
  controller.abort()
  assert.notEqual(requests[0]?.signal, signal)
  assert.equal(requests[0]?.signal.aborted, true)
  assert.equal(requests[0]?.signal.reason, signal.reason)
})

async function settingsPath(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'jarvis-settings-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'nested', 'settings.json')
}

const zone = { id: 'home', name: 'Home', kind: 'home', latitude: 30, longitude: 120, radiusMeters: 200,
  exitHysteresisMeters: 25 } as const
const pushChannel = { id: 'alerts', name: 'Alerts', channel: 'ntfy', targetId: 'jarvis', url: 'https://push.example.test/jarvis',
  headerName: 'Authorization', tokenEnv: 'JARVIS_PUSH_TOKEN', enabled: true } as const
const updatedSettings: JarvisSettingsData = {
  ...DEFAULT_JARVIS_SETTINGS,
  quietHours: { enabled: true, sleepFrom: 22, sleepTo: 8, timezoneOffsetHours: 5.5 },
  voice: { ...DEFAULT_JARVIS_SETTINGS.voice, enabled: true, apiUrl: 'http://localhost:8080/v1', apiKeyEnv: 'JARVIS_VOICE_KEY' },
  zones: [zone],
  pushChannels: [pushChannel],
}

test('File settings load defaults, save atomically, reopen and reject stale versions', async t => {
  const filePath = await settingsPath(t)
  const store = createFileJarvisSettingsStore({ filePath, now })
  const defaults = await store.load()
  assert.deepEqual(defaults, { schema: 1, version: 0, updatedAt: 0, ...DEFAULT_JARVIS_SETTINGS })
  assert.deepEqual(defaults.quietHours, { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 })
  assert.deepEqual(defaults.voice, { enabled: false, asrModel: 'whisper-1', ttsModel: 'tts-1', ttsVoice: 'alloy', ttsFormat: 'mp3',
    wakeWords: [...DEFAULT_WAKE_WORDS], requireWakeWord: false, bargeInEnabled: true })

  const snapshot = { schema: 1, version: 1, updatedAt: timestamp, ...updatedSettings }
  assert.deepEqual(await store.save(updatedSettings, { expectedVersion: 0 }), { ok: true, snapshot })
  assert.deepEqual(await readdir(dirname(filePath)), ['settings.json'])
  const reopened = createFileJarvisSettingsStore({ filePath })
  assert.deepEqual(await reopened.load(), snapshot)
  assert.deepEqual(await reopened.save(DEFAULT_JARVIS_SETTINGS, { expectedVersion: 0 }), { ok: false, reason: 'version_conflict' })
  assert.deepEqual(await store.load(), snapshot)

  const next = { schema: 1, version: 2, updatedAt: timestamp + 1, ...DEFAULT_JARVIS_SETTINGS }
  assert.deepEqual(await reopened.save(DEFAULT_JARVIS_SETTINGS, { expectedVersion: 1, now: timestamp + 1 }), { ok: true, snapshot: next })
  assert.deepEqual(await store.load(), next)
})

test('Concurrent file settings saves across store instances accept one writer for a version', async t => {
  const filePath = await settingsPath(t)
  const first = createFileJarvisSettingsStore({ filePath, now })
  const second = createFileJarvisSettingsStore({ filePath, now })
  const results = await Promise.all([
    first.save(updatedSettings, { expectedVersion: 0 }),
    second.save({ ...updatedSettings, qqOwnerMemorySync: false }, { expectedVersion: 0 }),
  ])
  const winning = results.find(result => result.ok)
  assert.ok(winning?.ok)
  assert.equal(winning.snapshot.version, 1)
  assert.deepEqual(results.filter(result => !result.ok), [{ ok: false, reason: 'version_conflict' }])
  assert.deepEqual(await second.load(), winning.snapshot)
  assert.deepEqual(await readdir(dirname(filePath)), ['settings.json'])
})

test('Jarvis settings reject invalid fields, credentials, raw secrets and duplicate IDs', async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const { voice, quietHours } = updatedSettings
  const invalid: [string, unknown][] = [
    ['raw voice key', { ...updatedSettings, voice: { ...voice, apiKeyEnv: 'sk-fixture-voice' } }],
    ['raw push token', { ...updatedSettings, pushChannels: [{ ...pushChannel, tokenEnv: 'sk-fixture-push' }] }],
    ['voice URL credentials', { ...updatedSettings, voice: { ...voice, apiUrl: 'https://owner:fixture@voice.example.test/v1' } }],
    ['push URL credentials', { ...updatedSettings, pushChannels: [{ ...pushChannel, url: 'https://owner:fixture@push.example.test' }] }],
    ['voice URL fragment', { ...updatedSettings, voice: { ...voice, apiUrl: 'https://voice.example.test/v1#' } }],
    ['unrecognized field', { ...updatedSettings, voice: { ...voice, apiKey: 'fixture-secret' } }],
    ['duplicate zones', { ...updatedSettings, zones: [zone, { ...zone, name: 'Second zone' }] }],
    ['duplicate push channels', { ...updatedSettings, pushChannels: [pushChannel, { ...pushChannel, name: 'Second push channel' }] }],
    ['invalid geofence coordinate', { ...updatedSettings, zones: [{ ...zone, latitude: 91 }] }],
    ['zone count', { ...updatedSettings, zones: Array.from({ length: 33 }, (_, i) => ({ ...zone, id: `zone-${i}` })) }],
    ['channel count', { ...updatedSettings, pushChannels: Array.from({ length: 17 }, (_, i) => ({ ...pushChannel, id: `push-${i}` })) }],
    ['unexpected push type', { ...updatedSettings, pushChannels: [{ ...pushChannel, channel: 'email' }] }],
    ['invalid header name', { ...updatedSettings, pushChannels: [{ ...pushChannel, headerName: 'Invalid:Header' }] }],
    ['fractional sleep time', { ...updatedSettings, quietHours: { ...quietHours, sleepFrom: 23.5 } }],
    ['timezone bound', { ...updatedSettings, quietHours: { ...quietHours, timezoneOffsetHours: 14.1 } }],
    ['unexpected audio format', { ...updatedSettings, voice: { ...voice, ttsFormat: 'aac' } }],
    ['non-string wake word', { ...updatedSettings, voice: { ...voice, wakeWords: [42] } }],
    ['non-boolean sync flag', { ...updatedSettings, qqOwnerMemorySync: 'true' }],
  ]
  for (const [label, data] of invalid) {
    assert.throws(() => validateJarvisSettingsData(data), TypeError, label)
    await assert.rejects(store.save(data as JarvisSettingsData, { expectedVersion: 0 }), TypeError, label)
  }
  assert.equal((await store.load()).version, 0)
})

test('Standalone Console serves authenticated Jarvis settings reads and CAS writes over HTTP', { timeout: 10_000 }, async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const saved: JarvisSettingsSnapshot[] = []
  const token = 'fixture-jarvis-settings-token'
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: null, tokenWorks: true, via: 'token' } },
    async authenticate(credentials) { return credentials.token === token ? { id: ownerUserId, username: 'Owner', via: 'token' } : undefined },
    async run() { return {} },
    async authorize(_principal, operation) { return operation.startsWith('jarvis.settings.') ? 'allowed' : 'denied' },
    isCurrent: () => true,
  }
  const app = createStandaloneAgentConsole({
    frontendDir: tmpdir(), host: '127.0.0.1', port: 0, auth,
    services: createStandaloneJarvisSettingsServices({ store, now: () => timestamp + 1, async onSaved(snapshot) {
      assert.deepEqual(await store.load(), snapshot)
      saved.push(snapshot)
    } }),
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: new AbortController().signal, isCurrent: () => true },
    allowsResponse: () => true,
  })
  t.after(() => app.close())
  const { port } = await app.listen()
  const path = `http://127.0.0.1:${port}/api/jarvis/settings`
  const request = (body?: unknown, authenticated = true) => fetch(path, {
    method: body === undefined ? 'GET' : 'PUT',
    headers: { ...(authenticated ? { 'x-console-token': token } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  })

  const unauthorized = await request(undefined, false)
  assert.equal(unauthorized.status, 401)
  assert.deepEqual(await unauthorized.json(), { error: 'unauthorized' })
  const initial = await request()
  assert.equal(initial.status, 200)
  assert.deepEqual(await initial.json(), { settings: { schema: 1, version: 0, updatedAt: 0, ...DEFAULT_JARVIS_SETTINGS } })

  for (const body of [{ expectedVersion: '0', settings: updatedSettings },
    { expectedVersion: 0, settings: { ...updatedSettings, voice: { ...updatedSettings.voice, apiKeyEnv: 'sk-fixture-voice' } } }]) {
    const invalid = await request(body)
    assert.equal(invalid.status, 400)
    assert.deepEqual(await invalid.json(), { error: 'invalid_request' })
  }
  assert.equal((await store.load()).version, 0)

  const write = await request({ expectedVersion: 0, settings: updatedSettings })
  assert.equal(write.status, 200)
  const snapshot = { schema: 1, version: 1, updatedAt: timestamp + 1, ...updatedSettings }
  assert.deepEqual(await write.json(), { ok: true, settings: snapshot })
  assert.deepEqual(saved, [snapshot])

  const conflict = await request({ expectedVersion: 0, settings: DEFAULT_JARVIS_SETTINGS })
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { error: 'conflict' })
  assert.deepEqual(saved, [snapshot])
  const read = await request()
  assert.equal(read.status, 200)
  assert.deepEqual(await read.json(), { settings: snapshot })
})

test('Settings callbacks apply consecutive saved versions in order', { timeout: 5_000 }, async t => {
  const store = createFileJarvisSettingsStore({ filePath: await settingsPath(t), now })
  const started: number[] = []
  const applied: number[] = []
  let firstCallbackStarted!: () => void
  const firstCallback = new Promise<void>(resolve => { firstCallbackStarted = resolve })
  let finishFirstCallback!: () => void
  const paused = new Promise<void>(resolve => { finishFirstCallback = resolve })
  const services = createStandaloneJarvisSettingsServices({
    store: {
      load: store.load,
      save(next, options) {
        started.push(options.expectedVersion)
        return store.save(next, options)
      },
    },
    async onSaved(snapshot) {
      if (snapshot.version === 1) {
        firstCallbackStarted()
        await paused
      }
      applied.push(snapshot.version)
    },
  })
  const handler = services.find(service => service.operation === 'jarvis.settings.write')?.handle
  assert.ok(handler)
  const context: AgentConsoleContext = { principal: { id: ownerUserId, username: 'Owner', via: 'token' },
    signal: new AbortController().signal, isCurrent: () => true, ensureCurrent() {} }
  const write = (expectedVersion: number) => handler({ method: 'PUT', pathname: '/api/jarvis/settings', params: {}, query: {},
    body: { expectedVersion, settings: updatedSettings as unknown as AgentConsoleJson } }, context)

  const first = write(0)
  await Promise.race([firstCallback, first])
  const second = write(1)
  const writesDuringCallback = [...started]
  finishFirstCallback()
  await Promise.all([first, second])
  assert.deepEqual(writesDuringCallback, [0])
  assert.deepEqual(applied, [1, 2])
})
