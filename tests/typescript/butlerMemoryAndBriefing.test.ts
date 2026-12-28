import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import type { KernelModelRequest, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { ButlerBriefingSettings, ButlerMemoryConsolidationSettings } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { KnownDeviceSummary } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceTaskRecord } from '../../packages/core/contracts/deviceOta.js'
import type { CommitmentCreateInput, UnifiedScopeKey, UnifiedStoragePort, WorkingMessageRole } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createButlerBriefingService, type ButlerBriefingServiceOptions } from '../../packages/core/butler/events/infrastructure/butlerBriefingService.js'
import { createButlerMemoryConsolidator } from '../../packages/core/butler/memory/infrastructure/butlerMemoryConsolidator.js'
import { createUnifiedEmbeddingAdapter, type UnifiedEmbeddingConfig } from '../../apps/server/modules/memory/infrastructure/unifiedEmbeddingAdapter.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const hour = 3_600_000
const at = Date.UTC(2026, 11, 3, 4)
const agentId = 'shiloh'
const ownerUserId = 'owner-1'
const ownerScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: ownerUserId }
const publicScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'group-a' }
const embeddingConfig = { apiUrl: 'https://embeddings.example.test/v1/embeddings', apiKey: 'test-key', model: 'test-embedding' }
const memorySettings: ButlerMemoryConsolidationSettings = {
  enabled: true,
  idleThresholdMs: hour,
  minMessagesToConsolidate: 2,
  maxMessagesPerPass: 10,
  extractFacts: true,
  updateRollingSummary: true,
  embedNewMemories: true,
}

function sqliteStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ now: at })
  t.after(() => storage.close())
  return storage
}

function appendMessage(storage: UnifiedStoragePort, scope: UnifiedScopeKey, text: string, createdAt: number, role: WorkingMessageRole = 'user') {
  return storage.working.appendMessage({
    scope, role, text, createdAt,
    senderId: role === 'assistant' ? agentId : ownerUserId,
    senderName: role === 'assistant' ? '希洛' : '用户',
  })
}

function modelResponse(output: string): StreamingModelProvider {
  return { async *streamCompletion() { yield { type: 'text_delta', delta: output } } }
}

test('embedding adapter reports unavailable configuration and preserves batch positions', async t => {
  let config: UnifiedEmbeddingConfig | null | undefined = null
  let requests = 0
  const adapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => config,
    async fetch() {
      requests++
      return new Response(null, { status: 500 })
    },
  })
  t.after(() => adapter.dispose())
  assert.ok(adapter.embedBatch)

  assert.equal(adapter.configured, false)
  assert.equal(adapter.model, undefined)
  assert.equal(await adapter.embed('tea'), null)
  assert.deepEqual(await adapter.embedBatch(['tea', '', 'coffee']), [null, null, null])
  assert.deepEqual(await adapter.embedBatch([]), [])

  for (const unavailable of [undefined, { ...embeddingConfig, apiKey: 'prefix-sk-xxx' }, { ...embeddingConfig, apiUrl: ' ' },
    { ...embeddingConfig, apiKey: '' }, { ...embeddingConfig, model: ' ' }]) {
    config = unavailable
    assert.equal(adapter.configured, false)
    assert.equal(adapter.model, unavailable?.model)
    assert.equal(await adapter.embed('tea'), null)
  }
  assert.equal(requests, 0)
})

test('disabling embeddings while the provider runs discards late vectors', async t => {
  let config: UnifiedEmbeddingConfig | null = embeddingConfig
  const adapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => config,
    async fetch() {
      config = null
      return Response.json({ data: [{ index: 0, embedding: [1, 0.5] }] })
    },
  })
  t.after(() => adapter.dispose())
  assert.equal(await adapter.embed('cedar'), null)
  assert.equal(adapter.configured, false)
})

test('embedding adapter converts OpenAI vectors and rotates its cache with provider configuration', async t => {
  let config = embeddingConfig
  const requests: { url: string; authorization: string | null; model: string; input: string[] }[] = []
  const adapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => config,
    async fetch(url, init) {
      assert.equal(init?.method, 'POST')
      const body = JSON.parse(String(init?.body)) as { model: string; input: string[] }
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization'), ...body })
      return Response.json({ data: body.input.map((_, index) => ({ index, embedding: [index + 1, 0.5] })).reverse() })
    },
  })
  t.after(() => adapter.dispose())
  assert.ok(adapter.embedBatch)
  assert.equal(adapter.configured, true)
  assert.equal(adapter.model, embeddingConfig.model)

  const result = { vector: [1, 0.5], model: embeddingConfig.model }
  assert.deepEqual(await adapter.embed(' cedar '), result)
  assert.deepEqual(await adapter.embed('cedar'), result)
  assert.equal(await adapter.embed('   '), null)
  assert.deepEqual(await adapter.embedBatch(['pine', '', 'birch']), [result, null, { ...result, vector: [2, 0.5] }])

  config = { apiUrl: 'https://other-embeddings.example.test/v1/embeddings', apiKey: 'rotated-key', model: 'rotated-model' }
  assert.equal(adapter.model, config.model)
  assert.deepEqual(await adapter.embed('cedar'), { ...result, model: config.model })
  assert.deepEqual(requests, [
    { url: embeddingConfig.apiUrl, authorization: 'Bearer test-key', model: embeddingConfig.model, input: ['cedar'] },
    { url: embeddingConfig.apiUrl, authorization: 'Bearer test-key', model: embeddingConfig.model, input: ['pine', 'birch'] },
    { url: config.apiUrl, authorization: 'Bearer rotated-key', model: config.model, input: ['cedar'] },
  ])
})

test('embedding adapter aborts active gateway requests on rotation and disposal', async t => {
  let config = embeddingConfig
  const signals: AbortSignal[] = []
  const adapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => config,
    fetch(_url, init) {
      const signal = init?.signal
      assert.ok(signal)
      signals.push(signal)
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })
  t.after(() => adapter.dispose())

  const previous = adapter.embed('cedar')
  config = { ...config, apiKey: 'rotated-key' }
  assert.equal(adapter.configured, true)
  assert.equal(signals[0]?.aborted, true)
  assert.equal(await previous, null)

  const current = adapter.embed('cedar')
  adapter.dispose()
  assert.equal(signals[1]?.aborted, true)
  assert.equal(await current, null)
  assert.equal(adapter.configured, false)
})

test('embedding adapter degrades to null on HTTP and network failures', async t => {
  let config = embeddingConfig
  let fetches = 0
  const adapter = createUnifiedEmbeddingAdapter({
    resolveConfig: () => config,
    async fetch() {
      fetches++
      if (fetches === 1) return new Response('Upstream failure', { status: 500 })
      throw new TypeError('Connection failed')
    },
  })
  t.after(() => adapter.dispose())
  assert.ok(adapter.embedBatch)
  assert.equal(await adapter.embed('tea'), null)
  assert.equal(adapter.configured, false)
  assert.deepEqual(await adapter.embedBatch(['tea', 'coffee']), [null, null])
  assert.equal(fetches, 1)
  config = { ...config, model: 'next-embedding' }
  assert.deepEqual(await adapter.embedBatch(['tea', 'coffee']), [null, null])
  assert.equal(fetches, 2)
})

test('memory consolidation skips missing, active, disabled and undersized sessions, with a force override', async t => {
  const storage = sqliteStorage(t)
  let settings = memorySettings
  const consolidator = createButlerMemoryConsolidator({ storage, agentId, getSettings: () => settings, now: () => at })

  assert.deepEqual(await consolidator.consolidateScope(ownerScope), {
    scopeKey: serializeUnifiedScopeKey(ownerScope), processedMessages: 0, summaryUpdated: false, newSummaryLength: 0,
    extractedMemories: 0, embeddedMemories: 0, skippedReason: 'no_session',
  })
  await appendMessage(storage, ownerScope, 'I prefer black tea.', at - hour)
  assert.equal((await consolidator.consolidateScope(ownerScope, { now: at - 1 })).skippedReason, 'not_idle')
  assert.equal((await consolidator.consolidateScope(ownerScope)).skippedReason, 'below_threshold')
  settings = { ...settings, enabled: false }
  assert.equal((await consolidator.consolidateScope(ownerScope)).skippedReason, 'disabled')
  assert.deepEqual(await consolidator.consolidateIdleSessions(), [])
  const forced = await consolidator.consolidateScope(ownerScope, { force: true, now: at - 1 })
  assert.equal(forced.processedMessages, 1)
  assert.equal(forced.summaryUpdated, true)
  assert.equal((await consolidator.consolidateScope(ownerScope, { force: true })).skippedReason, 'up_to_date')

  await appendMessage(storage, ownerScope, 'Tool-only activity', at, 'tool')
  assert.equal((await consolidator.consolidateScope(ownerScope, { force: true })).skippedReason, 'no_new_messages')
})

test('memory consolidation persists validated facts, provenance and embeddings once per distinct content', async t => {
  const storage = sqliteStorage(t)
  const { record: userMessage } = await appendMessage(storage, ownerScope, 'I prefer lemon black tea.', at - 2 * hour)
  await appendMessage(storage, ownerScope, 'PRIVATE TOOL OUTPUT', at - 2 * hour + 1, 'tool')
  const { record: lastMessage } = await appendMessage(storage, ownerScope, 'I will remember your drink preference.', at - hour, 'assistant')

  const summary = 'The owner prefers lemon black tea.'
  const fact = { kind: 'preference', content: '  Prefers lemon black tea.  ', importance: 9, confidence: -1, tags: [' beverage ', 42, ' '], portable: true }
  const requests: KernelModelRequest[] = []
  const modelSignals: (AbortSignal | undefined)[] = []
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request, options) {
      requests.push(request)
      modelSignals.push(options?.signal)
      yield { type: 'reasoning_delta', delta: 'Internal reasoning' }
      yield { type: 'text_delta', delta: '```json\n' }
      yield { type: 'text_delta', delta: JSON.stringify({ summary, memories: [
        { kind: 'semantic_chunk', content: 'Unsupported automatic memory kind' },
        { kind: 'knowledge', content: 'abc' },
        { kind: 'episode', content: 'a'.repeat(401) },
        fact,
        { kind: 'person_fact', content: 'PREFERS  LEMON BLACK   TEA.' },
      ] }) }
      yield { type: 'text_delta', delta: '\n```' }
    },
  }
  const embeddedTexts: string[] = []
  const embeddingPort = createUnifiedEmbeddingAdapter({
    resolveConfig: () => embeddingConfig,
    async fetch(_url, init) {
      const body = JSON.parse(String(init?.body)) as { input: string[] }
      embeddedTexts.push(...body.input)
      return Response.json({ data: [{ index: 0, embedding: [1, 0.5] }] })
    },
  })
  t.after(() => embeddingPort.dispose())

  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider, resolveModel: () => 'consolidation-model', embeddingPort,
  })
  const signal = new AbortController().signal
  const scopeKey = serializeUnifiedScopeKey(ownerScope)
  assert.deepEqual(await consolidator.consolidateScope(ownerScope, { signal }), {
    scopeKey, processedMessages: 2, summaryUpdated: true, newSummaryLength: summary.length,
    extractedMemories: 1, embeddedMemories: 1,
  })
  const [request] = requests
  assert.ok(request)
  assert.equal(request.model, 'consolidation-model')
  assert.equal(request.stream, false)
  assert.equal(request.temperature, 0.1)
  assert.equal(request.maxTokens, 2000)
  assert.equal(request.responseFormat, 'json_object')
  assert.deepEqual(request.messages.map(message => message.role), ['system', 'user'])
  assert.match(request.messages[1]?.content ?? '', /I prefer lemon black tea/)
  assert.doesNotMatch(request.messages[1]?.content ?? '', /PRIVATE TOOL OUTPUT/)
  assert.deepEqual(modelSignals, [signal])

  const session = await storage.working.getSession(ownerScope)
  assert.equal(session?.activeSummary, summary)
  assert.equal(session?.summaryThroughSeq, lastMessage.seq)
  const entries = await storage.longTerm.listEntries({ viewerScope: ownerScope, now: at })
  assert.equal(entries.length, 1)
  const [entry] = entries
  assert.ok(entry)
  assert.equal(entry.kind, 'preference')
  assert.equal(entry.content, fact.content.trim())
  assert.equal(entry.importance, 1)
  assert.equal(entry.confidence, 0.1)
  assert.deepEqual(entry.tags, ['beverage'])
  assert.equal(entry.epistemic, 'inferred')
  assert.equal(entry.portable, false)
  assert.equal(entry.subjectId, ownerUserId)
  assert.deepEqual(entry.provenance, {
    sourceScopeKey: scopeKey, messageId: userMessage.id, authorId: ownerUserId, excerpt: userMessage.text, occurredAt: userMessage.createdAt,
  })
  assert.deepEqual(entry.embedding, [1, 0.5])
  assert.equal(entry.embeddingModel, embeddingConfig.model)

  await appendMessage(storage, ownerScope, 'Lemon black tea is still my choice.', at + 1)
  const repeated = await consolidator.consolidateScope(ownerScope, { now: at + hour + 1, force: true })
  assert.equal(repeated.extractedMemories, 0)
  assert.equal(repeated.embeddedMemories, 0)
  assert.deepEqual(embeddedTexts, [entry.content])
  assert.equal((await storage.longTerm.getEntry(entry.id))?.version, entry.version)

  const query = await embeddingPort.embed('favorite drink')
  assert.ok(query)
  const [hit] = await storage.longTerm.hybridSearch({
    viewerScope: ownerScope, queryText: 'favorite drink', queryEmbedding: query.vector, embeddingModel: query.model, now: at,
  })
  assert.ok(hit)
  assert.equal(hit.entry.id, entry.id)
  assert.ok(hit.vectorScore > 0)
})

test('memory consolidation keeps duplicate checks and nonportable writes in their exact scopes', async t => {
  const storage = sqliteStorage(t)
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider: modelResponse(JSON.stringify({ memories: [{ kind: 'knowledge', content: 'The office opens at nine.', portable: true }] })),
  })
  for (const scope of [publicScope, ownerScope]) {
    await appendMessage(storage, scope, 'The office opens at nine.', at - hour)
    const result = await consolidator.consolidateScope(scope, { force: true })
    assert.equal(result.extractedMemories, 1)
    assert.equal(result.summaryUpdated, true)
  }

  const publicEntries = await storage.longTerm.listEntries({ viewerScope: publicScope, includePortableCrossScope: true, now: at })
  assert.equal(publicEntries.length, 1)
  assert.deepEqual(publicEntries[0]?.scope, publicScope)
  assert.deepEqual(await storage.longTerm.listEntries({ viewerScope: { ...publicScope, scopeId: 'group-b' }, includePortableCrossScope: true, now: at }), [])

  const ownerVisible = await storage.longTerm.listEntries({ viewerScope: ownerScope, now: at })
  assert.equal(ownerVisible.length, 2)
  assert.ok(ownerVisible.some(entry => entry.scopeKey === serializeUnifiedScopeKey(ownerScope)))
  for (const entry of ownerVisible) {
    assert.equal(entry.portable, false)
    assert.equal(entry.provenance.sourceScopeKey, entry.scopeKey)
  }
})

test('memory consolidation verifies group provenance and subjects against each message', async t => {
  const storage = sqliteStorage(t)
  const scopeKey = serializeUnifiedScopeKey(publicScope)
  const alice = (await storage.working.appendMessage({
    scope: publicScope, role: 'user', senderId: 'alice', senderName: 'Alice',
    text: `I prefer green tea and booked a garden tour. ${'x'.repeat(160)}`, createdAt: at - hour - 2,
  })).record
  const bob = (await storage.working.appendMessage({
    scope: publicScope, role: 'user', senderId: 'bob', senderName: 'Bob',
    text: 'I live in Kunming.', createdAt: at - hour - 1,
  })).record
  const assistant = (await appendMessage(storage, publicScope, 'The tour meets at the east gate.', at - hour, 'assistant')).record
  const prompts: KernelModelRequest[] = []
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider: {
      async *streamCompletion(request) {
        prompts.push(request)
        const memories = [
          { kind: 'preference', content: 'Alice prefers green tea.', sourceMessageId: alice.id, subjectId: bob.senderId },
          { kind: 'episode', content: 'Alice booked a garden tour.', sourceMessageId: alice.id, subjectId: 'fabricated' },
          { kind: 'person_fact', content: 'Bob lives in Kunming.', sourceMessageId: bob.id, subjectId: 'fabricated' },
          { kind: 'preference', content: 'Would misattribute Alice to the last speaker.', sourceMessageId: 'fabricated' },
          { kind: 'episode', content: 'No verifiable speaker in this group.' },
          { kind: 'knowledge', content: 'The tour meets at the east gate.', sourceMessageId: assistant.id },
        ]
        const output = ['<think>Check each speaker.\nUse the recorded IDs.</think>', '```json', JSON.stringify({ memories }), '```']
        yield { type: 'text_delta', delta: output.join('\n') }
      },
    },
  })
  assert.equal((await consolidator.consolidateScope(publicScope)).extractedMemories, 4)
  const transcript = JSON.parse(prompts[0]?.messages[1]?.content ?? '{}')
  assert.deepEqual(transcript.messages, [alice, bob, assistant].map(({ id, seq, role, senderId, senderName, text }) => ({
    id, seq, role, senderId, senderName, text,
  })))

  const entries = await storage.longTerm.listEntries({ viewerScope: publicScope })
  for (const [kind, source, subjectId] of [
    ['preference', alice, alice.senderId],
    ['episode', alice, null],
    ['person_fact', bob, bob.senderId],
    ['knowledge', assistant, null],
  ] as const) {
    const entry = entries.find(entry => entry.kind === kind)
    assert.ok(entry)
    assert.equal(entry.subjectId, subjectId)
    assert.deepEqual(entry.provenance, {
      sourceScopeKey: scopeKey, messageId: source.id, authorId: source.senderId,
      occurredAt: source.createdAt, excerpt: source.text.slice(0, 160),
    })
  }
  assert.deepEqual(await storage.longTerm.purgeSubject(agentId, alice.senderId, publicScope, at), { redactedEntries: 2 })
  for (const entry of entries.filter(entry => entry.provenance.authorId === alice.senderId)) {
    const redacted = await storage.longTerm.getEntry(entry.id)
    assert.equal(redacted?.status, 'redacted')
    assert.equal(redacted?.content, '')
    assert.equal(redacted?.provenance.excerpt, undefined)
  }
  assert.deepEqual((await storage.longTerm.listEntries({ viewerScope: publicScope })).map(entry => entry.provenance.authorId).sort(),
    [agentId, bob.senderId].sort())
})

test('public consolidation keeps matching preferences for different people and never replaces another participant’s fact', async t => {
  const storage = sqliteStorage(t)
  const prior = await storage.longTerm.upsertEntry({
    scope: publicScope, kind: 'preference', subjectId: 'alice', content: 'Prefers green tea.',
    epistemic: 'reported', embedding: [1, 0], embeddingModel: 'same', now: at - hour,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(publicScope), authorId: 'alice', occurredAt: at - hour },
  })
  const sources = []
  for (const senderId of ['bob', 'carol', 'dave']) {
    const { record } = await storage.working.appendMessage({
      scope: publicScope, role: 'user', senderId, senderName: senderId, createdAt: at - hour,
      text: senderId === 'dave' ? 'I like coffee.' : 'I like green tea.',
    })
    sources.push(record.id)
  }
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider: modelResponse(JSON.stringify({ memories: [
      { kind: 'preference', content: prior.content, sourceMessageId: sources[0] },
      { kind: 'preference', content: 'Likes green tea.', sourceMessageId: sources[1] },
      { kind: 'preference', content: 'Loves green tea.', sourceMessageId: sources[1] },
      { kind: 'preference', content: 'Prefers coffee.', sourceMessageId: sources[2], supersedesId: prior.id },
    ] })),
    embeddingPort: { configured: true, async embed() { return { model: 'same', vector: [1, 0] } } },
  })
  assert.equal((await consolidator.consolidateScope(publicScope)).extractedMemories, 3)
  const active = await storage.longTerm.listEntries({ viewerScope: publicScope })
  assert.deepEqual(active.map(entry => entry.subjectId).sort(), ['alice', 'bob', 'carol', 'dave'])
  assert.ok(active.every(entry => entry.supersedesId === null))
})

test('memory consolidation uses exact-scope context, validates supersedes IDs and deduplicates similar vectors', async t => {
  const storage = sqliteStorage(t)
  const scopeKey = serializeUnifiedScopeKey(ownerScope)
  const model = 'memory-embedding'
  for (const [id, kind, content, embedding, embeddingModel] of [
    ['old-preference', 'preference', 'Takes tea with sugar.', [1, 0], model],
    ['daily-sync', 'knowledge', 'The calendar sync runs at noon.', [0, 1], model],
    ['old-model', 'knowledge', 'Documentation uses a retired embedding model.', [1, 0], 'retired-model'],
  ] as const) {
    await storage.longTerm.upsertEntry({
      id, scope: ownerScope, kind, content, epistemic: 'confirmed', embedding, embeddingModel, now: at - hour,
      provenance: { sourceScopeKey: scopeKey, occurredAt: at - hour },
    })
  }
  for (let index = 0; index < 42; index++) {
    await storage.longTerm.upsertEntry({
      id: `older-note-${index}`, scope: ownerScope, kind: 'self_note', content: `Old journal page ${index}`,
      epistemic: 'confirmed', now: at - 2 * hour, provenance: { sourceScopeKey: scopeKey, occurredAt: at - 2 * hour },
    })
  }
  const outside = await storage.longTerm.upsertEntry({
    id: 'outside-scope', scope: publicScope, kind: 'knowledge', content: 'Other scope memory',
    epistemic: 'reported', now: at - 1, provenance: { sourceScopeKey: serializeUnifiedScopeKey(publicScope), occurredAt: at - 1 },
  })
  const { record: source } = await storage.working.appendMessage({
    scope: ownerScope, role: 'user', senderId: 'owner-device', senderName: 'Owner',
    text: 'I now take unsweetened tea. The calendar sync still runs daily at noon on the office laptop.', createdAt: at - hour,
  })
  const replacement = 'Now takes tea without sugar.'
  const secondUpdate = 'Keeps a separate herbal infusion.'
  const semanticDuplicate = 'Calendar sync runs every day right at noon.'
  const novelKnowledge = 'Sync client runs on the office laptop.'
  const newKind = 'Recorded a calendar sync during the meeting.'
  const vectors = new Map([
    [replacement, [1, 0]], [secondUpdate, [-1, 0]], [semanticDuplicate, [0.1, 0.995]],
    [novelKnowledge, [1, 0]], [newKind, [0, 1]],
  ])
  const prompts: KernelModelRequest[] = []
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider: {
      async *streamCompletion(request) {
        prompts.push(request)
        yield { type: 'text_delta', delta: JSON.stringify({ memories: [
          { kind: 'preference', content: replacement, supersedesId: 'old-preference', subjectId: ownerScope.scopeId },
          { kind: 'preference', content: secondUpdate, supersedesId: 'old-preference' },
          { kind: 'knowledge', content: semanticDuplicate },
          { kind: 'knowledge', content: novelKnowledge, supersedesId: outside.id },
          { kind: 'episode', content: newKind },
        ] }) }
      },
    },
    embeddingPort: {
      configured: true,
      async embed(text) { return { vector: vectors.get(text)!, model } },
    },
  })
  const result = await consolidator.consolidateScope(ownerScope, { force: true })
  assert.equal(result.extractedMemories, 4)
  assert.equal(result.embeddedMemories, 4)
  const context = JSON.parse(prompts[0]?.messages[1]?.content ?? '{}').existingMemories as { id: string; kind: string; content: string }[]
  assert.equal(context.length, 40)
  assert.deepEqual(context.find(({ id }) => id === 'old-preference'), {
    id: 'old-preference', kind: 'preference', content: 'Takes tea with sugar.',
  })
  assert.ok(context.every(entry => entry.id !== outside.id))
  const active = await storage.longTerm.listEntries({ viewerScope: ownerScope, exactScopeOnly: true, limit: 500, now: at })
  assert.equal(active.find(entry => entry.content === replacement)?.supersedesId, 'old-preference')
  assert.equal(active.find(entry => entry.content === replacement)?.subjectId, ownerScope.scopeId)
  assert.equal(active.find(entry => entry.content === secondUpdate)?.subjectId, source.senderId)
  assert.equal(active.find(entry => entry.content === secondUpdate)?.supersedesId, null)
  assert.equal(active.find(entry => entry.content === novelKnowledge)?.supersedesId, null)
  assert.ok(active.some(entry => entry.content === newKind))
  assert.ok(active.every(entry => entry.content !== semanticDuplicate))
  assert.equal((await storage.longTerm.getEntry('old-preference'))?.status, 'superseded')
  assert.equal((await storage.longTerm.getEntry('old-preference'))?.version, 2)
  assert.equal((await storage.longTerm.getEntry(outside.id))?.status, 'active')
})

test('memory consolidation caps extracted facts and preserves BM25 recall if embeddings fail', async t => {
  const storage = sqliteStorage(t)
  await appendMessage(storage, ownerScope, 'The office inventory contains eight tea tins.', at - hour)
  const memories = Array.from({ length: 10 }, (_, index) => ({ kind: 'knowledge', content: `Inventory has tea tin ${index}.` }))
  let attempts = 0
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => ({ ...memorySettings, updateRollingSummary: false }), now: () => at,
    modelProvider: modelResponse(JSON.stringify({ memories })),
    embeddingPort: {
      configured: true,
      async embed() {
        attempts++
        if (attempts % 2 === 0) throw new Error('Embedding service unavailable')
        return null
      },
    },
  })

  const result = await consolidator.consolidateScope(ownerScope, { force: true })
  assert.equal(result.extractedMemories, 8)
  assert.equal(result.embeddedMemories, 0)
  assert.equal(result.summaryUpdated, false)
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, 0)
  assert.equal(attempts, 8)
  const hits = await storage.longTerm.hybridSearch({ viewerScope: ownerScope, queryText: 'tea', now: at })
  assert.equal(hits.length, 8)
  assert.ok(hits.every(hit => hit.bm25Score > 0 && hit.entry.embedding === null && !hit.entry.portable))
})

test('fact-only consolidation resumes across restarts without advancing summaries or bumping Web activity', async t => {
  const storage = sqliteStorage(t)
  const scope = { ...ownerScope, scopeId: 'web:notes' }
  const lastActivity = at - 2 * hour
  for (let i = 1; i <= 4; i++) await appendMessage(storage, scope, 'Note ' + i, lastActivity)
  await storage.working.renameWebSession?.(scope, 'Notes')
  let settings = { ...memorySettings, maxMessagesPerPass: 2, updateRollingSummary: false }
  const batches: number[][] = []
  const createConsolidator = () => createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => settings, now: () => at,
    modelProvider: {
      async *streamCompletion(request) {
        const { messages } = JSON.parse(request.messages[1]?.content ?? '{}') as { messages: { seq: number }[] }
        batches.push(messages.map(message => message.seq))
        yield { type: 'text_delta', delta: JSON.stringify({
          summary: 'Through ' + messages.at(-1)?.seq,
          memories: [{ kind: 'knowledge', content: 'Fact from call ' + batches.length }],
        }) }
      },
    },
  })
  assert.equal((await createConsolidator().consolidateScope(scope)).extractedMemories, 1)
  const restarted = createConsolidator()
  assert.equal((await restarted.consolidateScope(scope)).extractedMemories, 1)
  assert.equal((await restarted.consolidateScope(scope)).skippedReason, 'up_to_date')
  assert.deepEqual(batches, [[1, 2], [3, 4]])
  const session = await storage.working.getSession(scope)
  assert.equal(session?.summaryThroughSeq, 0)
  assert.equal(session.activeSummary, '')
  assert.equal(session.updatedAt, lastActivity)
  assert.equal(JSON.parse(session.metadataJson).webTitle, 'Notes')

  settings = { ...settings, updateRollingSummary: true }
  assert.equal((await restarted.consolidateScope(scope)).extractedMemories, 0)
  assert.equal((await restarted.consolidateScope(scope)).extractedMemories, 0)
  const caughtUp = await storage.working.getSession(scope)
  assert.equal(caughtUp?.summaryThroughSeq, 4)
  assert.equal(caughtUp.activeSummary, 'Through 4')
  assert.equal(caughtUp.updatedAt, lastActivity)
})

test('disabling both consolidation actions skips model calls even on a forced pass', async t => {
  const storage = sqliteStorage(t)
  await appendMessage(storage, ownerScope, 'Idle conversation', at - hour)
  const modelProvider = modelResponse('{"memories":[]}')
  const calls = t.mock.method(modelProvider, 'streamCompletion')
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, now: () => at, modelProvider,
    getSettings: () => ({ ...memorySettings, updateRollingSummary: false, extractFacts: false }),
  })
  await consolidator.consolidateScope(ownerScope, { force: true })
  assert.equal(calls.mock.callCount(), 0)
})

test('memory consolidation falls back to a bounded deterministic summary on malformed or failed model output', async t => {
  const storage = sqliteStorage(t)
  const providers: StreamingModelProvider[] = [
    modelResponse('```json\n{"summary": "unfinished"\n```'),
    modelResponse('{"summary": 42, "memories": [{"kind": "knowledge", "content": "Invalid response"}]}'),
    { async *streamCompletion() {
      yield { type: 'text_delta', delta: '{"summary":"Ignored summary"}' }
      throw new Error('Model interrupted')
    } },
  ]
  for (const [index, modelProvider] of providers.entries()) {
    const scope = { ...publicScope, scopeId: `fallback-${index}` }
    for (let message = 0; message < 6; message++) {
      await appendMessage(storage, scope, `Detail ${message} ${'a'.repeat(230)}`, at - 2 * hour + message)
    }
    await appendMessage(storage, scope, 'Latest detail to retain.', at - hour, 'assistant')
    const consolidator = createButlerMemoryConsolidator({ storage, agentId, getSettings: () => memorySettings, modelProvider, now: () => at })
    const result = await consolidator.consolidateScope(scope)
    assert.equal(result.processedMessages, 7)
    assert.equal(result.extractedMemories, 0)
    assert.equal(result.summaryUpdated, true)
    const session = await storage.working.getSession(scope)
    assert.ok(session)
    assert.equal(session.summaryThroughSeq, 7)
    assert.equal(result.newSummaryLength, session.activeSummary.length)
    assert.ok(session.activeSummary.length <= 1_200)
    assert.match(session.activeSummary, /希洛：Latest detail to retain\.$/)
    assert.deepEqual(await storage.longTerm.listEntries({ viewerScope: scope, now: at }), [])
  }
})

test('memory consolidation coalesces concurrent requests and advances through bounded batches', async t => {
  const storage = sqliteStorage(t)
  await appendMessage(storage, ownerScope, 'First message', at - hour)
  await appendMessage(storage, ownerScope, 'System event', at - hour, 'system')
  await appendMessage(storage, ownerScope, 'Second message', at - hour, 'assistant')
  await appendMessage(storage, ownerScope, 'Third message', at - hour)
  await appendMessage(storage, ownerScope, 'Fourth message', at - hour)
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => ({ ...memorySettings, maxMessagesPerPass: 2 }), now: () => at,
  })
  const first = consolidator.consolidateScope(ownerScope)
  const concurrent = consolidator.consolidateScope({ ...ownerScope })
  assert.equal(concurrent, first)
  assert.equal((await first).processedMessages, 2)
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, 3)

  assert.equal((await consolidator.consolidateScope(ownerScope, { now: at + hour })).processedMessages, 2)
  const session = await storage.working.getSession(ownerScope)
  assert.equal(session?.summaryThroughSeq, 5)
  assert.equal(session?.activeSummary, '用户：First message\n希洛：Second message\n用户：Third message\n用户：Fourth message')
})

test('memory consolidation retries a stale summary version against the newer summary', async t => {
  const sqlite = sqliteStorage(t)
  await appendMessage(sqlite, ownerScope, 'Already covered by the competing write.', at - hour)
  await appendMessage(sqlite, ownerScope, 'Still needs summarizing.', at - hour)
  let saves = 0
  const storage: UnifiedStoragePort = {
    ...sqlite,
    working: {
      ...sqlite.working,
      async saveSummary(input) {
        if (++saves === 1) {
          const competing = await sqlite.working.saveSummary({ ...input, activeSummary: 'Competing summary', summaryThroughSeq: 1 })
          assert.equal(competing.ok, true)
        }
        return sqlite.working.saveSummary(input)
      },
    },
  }
  const consolidator = createButlerMemoryConsolidator({ storage, agentId, getSettings: () => memorySettings, now: () => at })
  const result = await consolidator.consolidateScope(ownerScope)
  assert.equal(result.summaryUpdated, true)
  assert.equal(saves, 2)
  const session = await storage.working.getSession(ownerScope)
  assert.equal(session?.summaryThroughSeq, 2)
  assert.equal(session?.activeSummary, 'Competing summary\n用户：Still needs summarizing.')
})

test('memory consolidation can retry a partial fact write without duplicates', async t => {
  const sqlite = sqliteStorage(t)
  await appendMessage(sqlite, ownerScope, 'I prefer tea in the morning and coffee at lunch.', at - hour)
  const memories = [
    { kind: 'preference', content: 'Prefers tea in the morning.' },
    { kind: 'preference', content: 'Prefers coffee at lunch.' },
  ]
  let writes = 0
  const storage: UnifiedStoragePort = {
    ...sqlite,
    longTerm: {
      ...sqlite.longTerm,
      async upsertEntry(input) {
        if (++writes === 2) throw new Error('Fact storage temporarily unavailable')
        return sqlite.longTerm.upsertEntry(input)
      },
    },
  }
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => memorySettings, now: () => at,
    modelProvider: modelResponse(JSON.stringify({ memories })),
  })

  await assert.rejects(consolidator.consolidateScope(ownerScope, { force: true }), /Fact storage temporarily unavailable/)
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, 0)
  assert.equal((await storage.longTerm.listEntries({ viewerScope: ownerScope, now: at })).length, 1)
  const retry = await consolidator.consolidateScope(ownerScope, { force: true })
  assert.equal(retry.extractedMemories, 1)
  assert.equal(retry.summaryUpdated, true)
  const entries = await storage.longTerm.listEntries({ viewerScope: ownerScope, now: at })
  assert.equal(entries.length, 2)
  assert.deepEqual(new Set(entries.map(entry => entry.content)), new Set(memories.map(memory => memory.content)))
})

test('idle consolidation visits idle owner and public sessions for the requested agent', async t => {
  const storage = sqliteStorage(t)
  const activeScope = { ...publicScope, scopeId: 'active-group' }
  const otherAgentScope = { ...publicScope, agentId: 'shiloh-other' }
  for (const scope of [ownerScope, publicScope, activeScope, otherAgentScope]) {
    const time = scope === activeScope ? at - 1 : at - hour
    await appendMessage(storage, scope, 'Idle candidate one', time)
    await appendMessage(storage, scope, 'Idle candidate two', time)
  }
  const consolidator = createButlerMemoryConsolidator({ storage, agentId, getSettings: () => memorySettings, now: () => at })
  const scan = consolidator.consolidateIdleSessions()
  assert.equal(consolidator.consolidateIdleSessions(), scan)
  const results = await scan
  assert.deepEqual(results.map(result => result.scopeKey), [serializeUnifiedScopeKey(ownerScope), serializeUnifiedScopeKey(publicScope)])
  assert.ok(results.every(result => result.processedMessages === 2 && result.summaryUpdated))
  assert.equal((await storage.working.getSession(activeScope))?.summaryThroughSeq, 0)
  assert.equal((await storage.working.getSession(otherAgentScope))?.summaryThroughSeq, 0)
  assert.deepEqual(await consolidator.consolidateIdleSessions(), [])
})

test('idle scans advance each agent independently past tied activity timestamps on the first page', async t => {
  const storage = sqliteStorage(t)
  for (const id of [agentId, 'secondary']) {
    for (let i = 0; i < 51; i++) {
      const scope = { ...publicScope, agentId: id, scopeId: 'group-' + i }
      await appendMessage(storage, scope, 'First', at - hour)
      await appendMessage(storage, scope, 'Second', at - hour)
    }
  }
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, additionalAgentIds: ['secondary'], now: () => at, getSettings: () => memorySettings,
  })
  const results = [...await consolidator.consolidateIdleSessions(), ...await consolidator.consolidateIdleSessions()]
  assert.equal(new Set(results.map(row => row.scopeKey)).size, 102)
  assert.deepEqual(await consolidator.consolidateIdleSessions(), [])
})

test('consolidation processes an active backlog sequentially and applies retention on idle passes', async t => {
  const storage = sqliteStorage(t)
  const totalMessages = 253
  for (let index = 1; index <= totalMessages; index++) {
    await appendMessage(storage, ownerScope, `Message ${index}`, at - 1)
  }
  const old = await storage.longTerm.upsertEntry({
    scope: ownerScope, kind: 'self_note', content: 'Old inactive account note', epistemic: 'confirmed', now: at - 3 * hour,
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), occurredAt: at - 3 * hour },
  })
  const retention = t.mock.method(storage.longTerm, 'applyRetention')
  const retentionPolicy = { maxActiveEntriesPerScope: 500, archiveAfterMs: hour, purgeArchivedAfterMs: 2 * hour }
  const batches: number[][] = []
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, getSettings: () => ({ ...memorySettings, maxMessagesPerPass: 96 }), retentionPolicy, now: () => at,
    modelProvider: {
      async *streamCompletion(request) {
        const transcript = JSON.parse(request.messages[1]?.content ?? '{}') as { messages: { seq: number }[] }
        batches.push(transcript.messages.map(message => message.seq))
        yield { type: 'text_delta', delta: '{"summary":"Processed the next batch of messages."}' }
      },
    },
  })

  const active = await consolidator.consolidateIdleSessions()
  assert.deepEqual(active.map(result => result.processedMessages), [96])
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, 96)
  assert.equal(retention.mock.callCount(), 0)
  assert.equal((await consolidator.consolidateScope(ownerScope)).skippedReason, 'not_idle')

  const idle = await consolidator.consolidateIdleSessions({ now: at + hour })
  assert.deepEqual(idle.map(result => result.processedMessages), [96])
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, 192)
  assert.deepEqual(retention.mock.calls[0]?.arguments, [ownerScope, retentionPolicy, at + hour])
  assert.equal((await storage.longTerm.getEntry(old.id))?.status, 'archived')

  const final = await consolidator.consolidateIdleSessions({ now: at + 2 * hour })
  assert.deepEqual(final.map(result => result.processedMessages), [61])
  assert.equal((await storage.working.getSession(ownerScope))?.summaryThroughSeq, totalMessages)
  assert.deepEqual(batches.flat(), Array.from({ length: totalMessages }, (_, index) => index + 1))
  assert.equal((await storage.longTerm.getEntry(old.id))?.status, 'archived')

  assert.deepEqual(await consolidator.consolidateIdleSessions({ now: at + 3 * hour }), [])
  assert.equal(await storage.longTerm.getEntry(old.id), null)
})

const briefingSettings: ButlerBriefingSettings = {
  enabled: true,
  morningEnabled: true,
  morningHour: 7,
  eveningEnabled: true,
  eveningHour: 20,
  includeDevices: true,
  includeCommitments: true,
  includeTasks: true,
  respectQuietHours: true,
}
const quietHours = { enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }

function briefingService(storage: UnifiedStoragePort, overrides: Partial<Omit<ButlerBriefingServiceOptions, 'storage'>> = {}) {
  return createButlerBriefingService({
    storage, agentId, ownerUserId, deviceGateway: createDeviceNodeGateway(),
    getSettings: () => briefingSettings, getQuietHours: () => quietHours, now: () => at, ...overrides,
  })
}

function commitment(id: string, title: string, scheduleAt: number, overrides: Partial<CommitmentCreateInput> = {}): CommitmentCreateInput {
  return {
    id, title, scheduleAt, agentId, target: ownerScope, trustDomain: 'owner', createdBy: ownerUserId,
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', payloadJson: '{}', now: at - hour, ...overrides,
  }
}

function knownDevice(deviceId: string, online: boolean, owner = ownerUserId): KnownDeviceSummary {
  return {
    deviceId, name: deviceId, platform: 'nas', ownerUserId: owner, version: '1.0.0', online,
    connectedAt: online ? at : null, lastHeartbeatAt: online ? at : null, lastSeenAt: at, capabilities: [],
  }
}

test('briefing reports live commitments, L2 approvals, devices and cross-device tasks in Chinese', async t => {
  const storage = sqliteStorage(t)
  await storage.commitments.create(commitment('backup', '检查备份', at + hour))
  await storage.commitments.create(commitment('deadline', '提交报告', at + 24 * hour))
  await storage.commitments.create(commitment('far', '下周提醒', at + 24 * hour + 1))
  await storage.commitments.create(commitment('past', '过期提醒', at - 1))
  await storage.commitments.create(commitment('l2', '确认设备更新', at + 48 * hour, { kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED' }))
  const otherScope = { ...ownerScope, agentId: 'shiloh-other' }
  await storage.commitments.create(commitment('other-agent', '其他代理提醒', at + hour, { agentId: otherScope.agentId, target: otherScope }))
  const { record: action } = await storage.commitments.create(commitment('unknown', '核实同步结果', at - 1, { kind: 'deferred_action', executionClass: 'device_deferred_action' }))
  const leaseOwner = 'test-worker'
  await storage.commitments.claimDue({ worker: 'device', id: action.id, now: at, leaseOwner, leaseDurationMs: hour })
  assert.ok(await storage.commitments.beginExecution({ id: action.id, leaseOwner, preDispatchProofSha256: 'a'.repeat(64), now: at }))
  assert.equal((await storage.commitments.markUnknown({ id: action.id, leaseOwner, reason: 'Uncertain result', now: at }))?.status, 'unknown')

  const task: CrossDeviceTaskRecord = {
    taskId: 'sync', title: '同步项目文件', ownerUserId, sourceDeviceId: 'desktop', targetDeviceId: 'nas-a',
    instruction: 'Sync project files', status: 'completed', createdAt: at - hour, updatedAt: at,
  }
  let settings = briefingSettings
  const service = briefingService(storage, {
    getSettings: () => settings,
    deviceGateway: {
      ...createDeviceNodeGateway(),
      listKnownDevices: () => [knownDevice('nas-a', true), knownDevice('nas-b', false), knownDevice('someone-elses-device', true, 'other-owner')],
      listConnectedDevices: () => assert.fail('The known-device inventory is available'),
    },
    getCrossDeviceOrchestrator: () => ({
      submitTask: async () => assert.fail('Briefings read existing tasks'),
      handleClientPrompt: async () => assert.fail('Briefings read existing tasks'),
      listTasks(filter) {
        assert.deepEqual(filter, { ownerUserId, limit: 10 })
        return [task, { ...task, taskId: 'other-task', ownerUserId: 'other-owner', title: '其他人的任务' }]
      },
    }),
  })
  assert.equal(service.getLastReport(), null)
  const report = await service.generateBriefing('manual', { deliver: false })
  assert.equal(service.getLastReport(), report)
  assert.equal(report.generatedAt, at)
  assert.equal(report.title, '希洛即时简报')
  assert.equal(report.delivered, false)
  assert.deepEqual(report.stats, {
    upcomingCommitments: 2, pendingApprovals: 2, onlineDevices: 1, offlineDevices: 1, recentTasks: 1,
  })
  assert.match(report.content, /^希洛即时简报/)
  assert.match(report.content, /未来 24 小时有 2 项提醒与承诺（检查备份、提交报告）/)
  assert.match(report.content, /待审批 1 项（确认设备更新）/)
  assert.match(report.content, /待核实 1 项（核实同步结果）/)
  assert.match(report.content, /1 台在线，1 台离线/)
  assert.match(report.content, /近期跨设备任务 1 项（同步项目文件）/)
  assert.doesNotMatch(report.content, /过期提醒|下周提醒|其他代理提醒|其他人的任务/)

  settings = { ...settings, includeCommitments: false, includeDevices: false, includeTasks: false }
  const quiet = await service.generateBriefing('manual')
  assert.equal(quiet.content, '希洛即时简报\n\n目前暂无需要留意的事项。')
  assert.deepEqual(quiet.stats, report.stats)
})

test('briefing falls back to connected devices when the gateway lacks a known-device inventory', async t => {
  const storage = sqliteStorage(t)
  const gateway = createDeviceNodeGateway()
  const { listKnownDevices, ...connectedOnlyGateway } = gateway
  assert.ok(listKnownDevices)
  const device = {
    deviceId: 'desktop', name: 'Desktop', platform: 'windows_pc', ownerUserId, version: '1.0.0',
    connectedAt: at, lastHeartbeatAt: at, capabilities: [],
  } as const
  const service = briefingService(storage, {
    deviceGateway: {
      ...connectedOnlyGateway,
      listConnectedDevices: () => [device, { ...device, deviceId: 'other', ownerUserId: 'other-owner' }],
    },
  })
  const report = await service.generateBriefing('manual')
  assert.equal(report.stats.onlineDevices, 1)
  assert.equal(report.stats.offlineDevices, 0)
  assert.equal(report.stats.recentTasks, 0)
  assert.match(report.content, /1 台在线，0 台离线/)
})

test('briefing respects wraparound quiet hours, preview and forced delivery', async t => {
  const storage = sqliteStorage(t)
  let window = quietHours
  const deliveries: { title: string; signal: AbortSignal | undefined }[] = []
  const service = briefingService(storage, {
    getQuietHours: () => window,
    async deliverBriefing(report, signal) {
      deliveries.push({ title: report.title, signal })
      return true
    },
  })
  const quietStart = Date.UTC(2026, 11, 3, 15)
  const afterMidnight = Date.UTC(2026, 11, 3, 17)
  const quietEnd = Date.UTC(2026, 11, 3, 23)
  for (const now of [quietStart, afterMidnight]) {
    const report = await service.generateBriefing('manual', { now })
    assert.equal(report.suppressedByQuietHours, true)
    assert.equal(report.delivered, false)
    assert.equal(service.getLastReport(), report)
  }
  const preview = await service.generateBriefing('manual', { now: afterMidnight, deliver: false })
  assert.equal(preview.suppressedByQuietHours, false)
  assert.equal(preview.delivered, false)
  assert.deepEqual(deliveries, [])

  const signal = new AbortController().signal
  const forced = await service.generateBriefing('manual', { now: afterMidnight, force: true, signal })
  assert.equal(forced.suppressedByQuietHours, false)
  assert.equal(forced.delivered, true)
  assert.deepEqual(deliveries, [{ title: '希洛即时简报', signal }])
  assert.equal((await service.generateBriefing('morning', { now: quietEnd })).delivered, true)
  window = { ...quietHours, sleepFrom: 23, sleepTo: 23 }
  assert.equal((await service.generateBriefing('evening', { now: quietStart })).delivered, true)
  assert.equal(deliveries.length, 3)
})

test('tick schedules morning and evening at most once per local day, including concurrent ticks', async t => {
  const storage = sqliteStorage(t)
  let settings = { ...briefingSettings, enabled: false }
  const deliveries: string[] = []
  const service = briefingService(storage, {
    getSettings: () => settings,
    async deliverBriefing(report) {
      deliveries.push(report.title)
      return true
    },
  })
  const morning = Date.UTC(2026, 11, 2, 23)
  const evening = Date.UTC(2026, 11, 3, 12)
  assert.equal(await service.tick({ now: morning }), null)
  settings = { ...settings, enabled: true }
  assert.equal(await service.tick({ now: morning - 1 }), null)
  const [morningReport, concurrent] = await Promise.all([service.tick({ now: morning }), service.tick({ now: morning })])
  assert.equal(morningReport?.kind, 'morning')
  assert.equal(morningReport?.delivered, true)
  assert.equal(concurrent, null)
  assert.equal(await service.tick({ now: morning + hour / 2 }), null)
  assert.equal((await service.tick({ now: evening }))?.kind, 'evening')
  assert.equal(await service.tick({ now: evening + hour / 2 }), null)
  assert.equal((await service.tick({ now: morning + 24 * hour }))?.kind, 'morning')
  assert.equal((await service.tick({ now: evening + 24 * hour }))?.kind, 'evening')
  assert.equal(await service.tick({ now: morning }), null)
  assert.deepEqual(deliveries, ['希洛晨报', '希洛晚间复盘', '希洛晨报', '希洛晚间复盘'])
})

test('tick consumes a quiet-hours slot once with a fractional timezone offset', async t => {
  const storage = sqliteStorage(t)
  let window = { ...quietHours, timezoneOffsetHours: 5.5 }
  let deliveries = 0
  const service = briefingService(storage, {
    getSettings: () => ({ ...briefingSettings, morningHour: 6 }),
    getQuietHours: () => window,
    async deliverBriefing() {
      deliveries++
      return true
    },
  })
  const morning = Date.UTC(2026, 11, 3, 0, 30)
  assert.equal(await service.tick({ now: morning - 1 }), null)
  const suppressed = await service.tick({ now: morning })
  assert.equal(suppressed?.suppressedByQuietHours, true)
  assert.equal(suppressed?.delivered, false)
  assert.equal(await service.tick({ now: morning + 60_000 }), null)
  window = { ...window, enabled: false }
  assert.equal(await service.tick({ now: morning + 120_000 }), null)
  assert.equal(deliveries, 0)
  assert.equal((await service.tick({ now: morning + 24 * hour }))?.delivered, true)
  assert.equal(deliveries, 1)
})
