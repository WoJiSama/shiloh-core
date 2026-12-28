import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import type { KernelToolContext, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { ButlerMemoryConsolidationSettings } from '../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { createButlerMemoryConsolidator } from '../../packages/core/butler/memory/infrastructure/butlerMemoryConsolidator.js'
import { normalizeGenericLifeInterests } from '../../packages/plugin-sdk/modules/persona/domain/genericLifeInterests.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const hour = 3_600_000
const day = 86_400_000
const baseAt = Date.UTC(2026, 11, 20, 12, 0, 0)
const agentId = 'shiloh'
const ownerUserId = 'owner-10001'
const ownerScope: UnifiedScopeKey = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' }
const publicGroupA: UnifiedScopeKey = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'group-alpha' }
const publicGroupB: UnifiedScopeKey = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'qq:shared:20002' }
const publicGroupC: UnifiedScopeKey = { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: 'qq:account:bot1:30003' }
const otherAgentScope: UnifiedScopeKey = { agentId: 'other-agent', trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' }

const memorySettings: ButlerMemoryConsolidationSettings = {
  enabled: true,
  idleThresholdMs: hour,
  minMessagesToConsolidate: 1,
  maxMessagesPerPass: 20,
  updateRollingSummary: true,
  extractFacts: true,
  embedNewMemories: false,
}

test('consolidation learns only evidenced group expressions and owner interests and tone', async t => {
  const storage = openStorage(t)
  async function append(scope: UnifiedScopeKey, senderId: string, text: string) {
    return (await storage.working.appendMessage({ scope, senderId, senderName: senderId, role: 'user', text, createdAt: baseAt })).record
  }
  const owner = await append(ownerScope, ownerUserId, '我在看《葬送的芙莉莲》，说话直接点，刚才那句感觉太正式了')
  const forged = await append(ownerScope, 'impostor', '我很喜欢《冒名的书》')
  await append(ownerScope, ownerUserId, '最近关注 https://github.com/openai/codex/issues/123?tab=details 和 https://store.steampowered.com/app/220/HalfLife_2/')
  await append(ownerScope, ownerUserId, 'PRIVATE-TOKEN-123')
  await append(publicGroupA, 'alice', '开门放河狸！')
  await append(publicGroupA, 'bob', '开门放河狸')
  await append(publicGroupA, 'carol', '开门放河狸！')
  await append(publicGroupB, 'alice', '开门放河狸！')
  let refreshes = 0
  const consolidator = createButlerMemoryConsolidator({
    storage, agentId, ownerUserId, getSettings: () => memorySettings,
    allowsText: text => !text.includes('PRIVATE-TOKEN'), onVibeSamplesChanged: () => { refreshes++ },
    modelProvider: {
      async *streamCompletion(request) {
        assert.ok(!JSON.stringify(request).includes('PRIVATE-TOKEN'))
        yield { type: 'text_delta', delta: JSON.stringify({
          memories: [{ kind: 'episode', content: 'Invented culture', tags: ['group_culture'] }],
          groupExpressions: ['从未出现的用语'],
          lifeInterests: [
            { kind: 'anime', title: '葬送的芙莉莲', sourceMessageId: owner.id },
            { kind: 'book', title: '冒名的书', sourceMessageId: forged.id },
            { kind: 'book', title: '编造的书', sourceMessageId: owner.id },
          ],
          vibeFeedback: [
            { sourceMessageId: owner.id, evidenceQuote: '刚才那句感觉太正式了', preferredExample: '我接着看看' },
            { sourceMessageId: owner.id, evidenceQuote: '刚才那句感觉太正式了', preferredExample: 'PRIVATE-TOKEN' },
            { sourceMessageId: forged.id, evidenceQuote: '我很喜欢', preferredExample: '冒名的偏好' },
          ],
        }) }
      },
    },
  })
  for (const scope of [ownerScope, publicGroupA, publicGroupB]) {
    await consolidator.consolidateScope(scope, { now: baseAt, force: true })
  }
  const inScope = (viewerScope: UnifiedScopeKey) => storage.longTerm.listEntries({ viewerScope, exactScopeOnly: true })
  const localMemories = await inScope(publicGroupA)
  assert.equal(localMemories.length, 1)
  assert.equal(localMemories[0]?.kind, 'episode')
  assert.deepEqual(localMemories[0]?.tags, ['group_culture'])
  assert.equal(localMemories[0]?.portable, false)
  assert.deepEqual(await inScope(publicGroupB), [])
  const ownerMemories = await inScope(ownerScope)
  const interests = normalizeGenericLifeInterests(ownerMemories.map(entry => JSON.parse(entry.content)))
  assert.deepEqual(interests.map(interest => interest.kind).sort(), ['anime', 'github', 'steam'])
  assert.equal(interests.find(interest => interest.kind === 'github')?.sourceUrl, 'https://github.com/openai/codex')
  const samples = await storage.living!.listVibeSamples({ agentId })
  assert.deepEqual(samples.map(sample => [sample.scopeKind, sample.preferredExample]), [['owner', '我接着看看']])
  assert.equal(refreshes, 1)
  await append(publicGroupA, 'alice', '开门放河狸。')
  await consolidator.consolidateScope(publicGroupA, { now: baseAt + 1, force: true })
  assert.equal((await inScope(publicGroupA)).length, 1)
  await storage.redactSubject!({ agentId, subjectId: ownerUserId, scope: ownerScope, now: baseAt + 2 })
  assert.deepEqual(await storage.living!.listVibeSamples({ agentId }), [])
  assert.deepEqual(await inScope(ownerScope), [])
})

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: baseAt })
  t.after(() => storage.close())
  return storage
}

function toolContext(scope: UnifiedScopeKey, senderId = ownerUserId): KernelToolContext {
  return {
    scope,
    trustDomain: scope.trustDomain,
    senderId,
    senderName: scope.trustDomain === 'owner' ? 'Owner' : 'Member',
    turnId: 'phase-d-turn',
    platform: scope.trustDomain === 'owner' ? 'web' : 'qq',
    taskFirst: true,
    isCurrent: () => true,
    async ensureCurrent() {},
  }
}

test('createSqliteUnifiedStorage exposes living memory store without altering health() shape', async t => {
  const storage = openStorage(t)
  assert.ok(storage.living)
  assert.deepEqual(await storage.health(), {
    ok: true,
    dialect: 'sqlite',
    schemaVersion: 14,
    workingMessages: 0,
    longTermActiveEntries: 0,
    pendingCommitments: 0,
    unknownCommitments: 0,
  })

  const sample = await storage.living.saveVibeSample({
    agentId,
    preferredExample: '好呀，这就帮你记下来',
    createdAt: baseAt,
  })
  assert.equal((await storage.living.listVibeSamples({ agentId })).length, 1)
  assert.equal((await storage.living.listVibeSamples({ agentId }))[0]?.id, sample.id)
})

test('shiloh_group_digest enforces one-way owner privacy and filters group/keyword/recalled/old messages', async t => {
  const storage = openStorage(t)
  const at = baseAt

  // Group A: recent, keyword, URL highlight, owner mention, recalled, and old messages
  await storage.working.appendMessage({
    scope: publicGroupA, senderId: 'alice', senderName: 'Alice', role: 'user',
    text: 'Old deploy note from last week', createdAt: at - 48 * hour,
  })
  await storage.working.appendMessage({
    scope: publicGroupA, senderId: 'bob', senderName: 'Bob', role: 'user',
    text: `Hey ${ownerUserId}, check out this release post https://example.com/release`, createdAt: at - 2 * hour,
  })
  await storage.working.appendMessage({
    scope: publicGroupA, senderId: 'carol', senderName: 'Carol', role: 'user',
    text: 'Secret recalled deploy message', platformMessageId: 'recalled-1', createdAt: at - hour,
  })
  await storage.working.markRecalled(publicGroupA, 'recalled-1', at - 30 * 60_000)
  await storage.working.appendMessage({
    scope: publicGroupA, senderId: 'dave', senderName: 'Dave', role: 'user',
    text: 'Long release note ' + 'x'.repeat(240), createdAt: at - 10 * 60_000,
  })
  await storage.working.saveSummary({
    scope: publicGroupA, activeSummary: 'Discussing upcoming release', summaryThroughSeq: 1, expectedVersion: 1, now: at,
  })

  // Group B (qq:shared:20002) and Group C (qq:account:bot1:30003)
  await storage.working.appendMessage({
    scope: publicGroupB, senderId: 'eve', senderName: 'Eve', role: 'user',
    text: 'Weekend board game plan', createdAt: at - hour,
  })
  await storage.working.appendMessage({
    scope: publicGroupC, senderId: 'frank', senderName: 'Frank', role: 'user',
    text: 'Patch notes link https://example.org/patch', createdAt: at - hour,
  })

  // Extra groups to verify the 8-group cap
  for (let i = 0; i < 8; i++) {
    await storage.working.appendMessage({
      scope: { agentId, trustDomain: 'public', scopeKind: 'group', scopeId: `extra-group-${i}` },
      senderId: 'user', senderName: 'User', role: 'user',
      text: `Extra chat ${i}`, createdAt: at - 5 * 60_000,
    })
  }

  const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, now: () => at })
  const digest = tools.find(tool => tool.name === 'shiloh_group_digest')!
  assert.equal(digest.riskTier, 'L0_READ')
  assert.equal(digest.readOnly, true)

  // Public trustDomain and other agents MUST be strictly denied
  assert.equal((await digest.execute({}, toolContext(publicGroupA, 'alice'))).status, 'failed')
  assert.equal((await digest.execute({}, toolContext(otherAgentScope))).status, 'failed')

  // Owner reads capped digest across all active groups
  const allResult = await digest.execute({ hours: 24 }, toolContext(ownerScope))
  assert.equal(allResult.status, 'succeeded', allResult.content)
  const allData = allResult.data as { hours: number; groupsScanned: number; groups: Array<{ scopeId: string }> }
  assert.equal(allData.hours, 24)
  assert.equal(allData.groupsScanned, 11)
  assert.equal(allData.groups.length, 8)

  // Filter by groupId and keyword; excludes old and recalled messages; truncates text <= 180 chars
  const filteredResult = await digest.execute({ hours: 12, groupId: 'group-alpha', keyword: 'release' }, toolContext(ownerScope))
  assert.equal(filteredResult.status, 'succeeded', filteredResult.content)
  const filtered = filteredResult.data as {
    groupsScanned: number
    groups: Array<{
      scopeId: string
      activeSummary: string
      messageCount: number
      highlights: Array<{ text: string }>
      recentMessages: Array<{ text: string }>
    }>
  }
  assert.equal(filtered.groupsScanned, 1)
  assert.equal(filtered.groups.length, 1)
  const groupA = filtered.groups[0]!
  assert.equal(groupA.scopeId, 'group-alpha')
  assert.equal(groupA.activeSummary, 'Discussing upcoming release')
  assert.equal(groupA.messageCount, 2)
  assert.equal(groupA.highlights.length, 1)
  assert.match(groupA.highlights[0]!.text, /https:\/\/example\.com\/release/)
  assert.ok(groupA.recentMessages.every(msg => !msg.text.includes('recalled') && !msg.text.includes('last week')))
  assert.ok(groupA.recentMessages.every(msg => msg.text.length <= 180))

  // Matches qq:shared:<groupId> and qq:account:...:<groupId>
  const sharedMatch = await digest.execute({ groupId: '20002' }, toolContext(ownerScope))
  assert.deepEqual((sharedMatch.data as { groups: Array<{ scopeId: string }> }).groups.map(g => g.scopeId), ['qq:shared:20002'])
  const accountMatch = await digest.execute({ groupId: '30003' }, toolContext(ownerScope))
  assert.deepEqual((accountMatch.data as { groups: Array<{ scopeId: string }> }).groups.map(g => g.scopeId), ['qq:account:bot1:30003'])
})

test('shiloh_vibe_feedback and shiloh_journal_read allow owner and deny public scope', async t => {
  const storage = openStorage(t)
  const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, now: () => baseAt })
  const vibeTool = tools.find(tool => tool.name === 'shiloh_vibe_feedback')!
  const journalTool = tools.find(tool => tool.name === 'shiloh_journal_read')!
  assert.equal(vibeTool.riskTier, 'L1_SAFE_WRITE')
  assert.equal(journalTool.riskTier, 'L0_READ')
  assert.equal(journalTool.readOnly, true)

  // Public trustDomain and mismatched agent denied
  assert.equal((await vibeTool.execute({ preferredExample: 'hi' }, toolContext(publicGroupA, 'alice'))).status, 'failed')
  assert.equal((await vibeTool.execute({ preferredExample: 'hi' }, toolContext(otherAgentScope))).status, 'failed')
  assert.equal((await journalTool.execute({}, toolContext(publicGroupA, 'alice'))).status, 'failed')
  assert.equal((await journalTool.execute({}, toolContext(otherAgentScope))).status, 'failed')

  // Owner writes vibe feedback
  const vibeRes = await vibeTool.execute({
    preferredExample: '嗯，这个我帮你盯着啦',
    badExample: '收到，我将为您持续监控该事项。',
    scenarioTag: 'reminder',
    scopeKind: 'owner',
    note: '不要太客服腔',
    personaId: 'cozy',
  }, toolContext(ownerScope))
  assert.equal(vibeRes.status, 'succeeded', vibeRes.content)
  const vibeData = vibeRes.data as { id: string; saved: boolean }
  assert.equal(vibeData.saved, true)
  assert.ok(vibeData.id)

  const samples = await storage.living!.listVibeSamples({ agentId, personaId: 'cozy', scopeKind: 'owner' })
  assert.equal(samples.length, 1)
  assert.equal(samples[0]?.badExample, '收到，我将为您持续监控该事项。')
  assert.equal(samples[0]?.scenarioTag, 'reminder')

  // Owner reads journal entries
  await storage.living!.saveJournalEntry({
    agentId, dayKey: '2026-12-19', entryText: '昨晚一起修了小 bug。', mood: 'calm', createdAt: baseAt - day,
  })
  await storage.living!.saveJournalEntry({
    agentId, dayKey: '2026-12-20', entryText: '今天聊得很开心。', mood: 'warm', createdAt: baseAt,
  })
  const journalRes = await journalTool.execute({ limit: 1 }, toolContext(ownerScope))
  assert.equal(journalRes.status, 'succeeded', journalRes.content)
  const journalData = journalRes.data as { entries: Array<{ dayKey: string; entryText: string }> }
  assert.equal(journalData.entries.length, 1)
  assert.equal(journalData.entries[0]?.dayKey, '2026-12-20')
  assert.equal(journalData.entries[0]?.entryText, '今天聊得很开心。')
})

test('butlerMemoryConsolidator extracts verified open loops, skips redacted/invalid ones, deduplicates, and expires due loops', async t => {
  const storage = openStorage(t)
  const scope = publicGroupA
  const scopeKey = serializeUnifiedScopeKey(scope)

  const aliceMsg = (await storage.working.appendMessage({
    scope, senderId: 'alice', senderName: 'Alice', role: 'user',
    text: 'I have a dentist appointment tomorrow morning', createdAt: baseAt,
  })).record
  const bobMsg = (await storage.working.appendMessage({
    scope, senderId: 'bob', senderName: 'Bob', role: 'user',
    text: 'My job interview is next Monday', createdAt: baseAt + 1000,
  })).record
  const assistantMsg = (await storage.working.appendMessage({
    scope, senderId: agentId, senderName: 'Shiloh', role: 'assistant',
    text: 'Good luck to both of you!', createdAt: baseAt + 2000,
  })).record

  // Redact Bob in this scope so Bob's open loop must NOT be persisted
  await storage.longTerm.recordRedaction({
    agentId, subjectId: 'bob', scopeKey, disabled: true, erasedBeforeAt: 0, updatedAt: baseAt,
  })

  let modelRequests = 0
  let capturedSystemPrompt = ''
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      modelRequests++
      capturedSystemPrompt = request.messages[0]?.content ?? ''
      const response = modelRequests === 1
        ? {
          summary: 'Alice has a dentist visit; Bob has an interview.',
          memories: [],
          openLoops: [
            // Valid (public scope MUST bind to alice, ignoring spoofed subjectId 'bob' / 'owner')
            { topic: 'Dentist appointment tomorrow', contextExcerpt: 'dentist tomorrow morning', followUpHours: 12, expiresInDays: 3, sourceMessageId: aliceMsg.id, subjectId: ownerUserId },
            // Redacted subject -> MUST skip
            { topic: 'Job interview next Monday', sourceMessageId: bobMsg.id, subjectId: 'bob' },
            // Invalid provenance (assistant message) -> MUST skip
            { topic: 'Fake assistant loop', sourceMessageId: assistantMsg.id, subjectId: 'alice' },
          ],
        }
        : {
          summary: 'Alice mentioned dentist again.',
          memories: [],
          openLoops: [
            // Duplicate topic with valid new user message provenance -> MUST deduplicate
            { topic: 'dentist appointment tomorrow!', sourceMessageId: aliceMsg2.id, subjectId: 'alice' },
          ],
        }
      yield { type: 'text_delta', delta: JSON.stringify(response) }
    },
  }

  let currentTime = baseAt + 2 * hour
  const consolidator = createButlerMemoryConsolidator({
    storage,
    agentId,
    getSettings: () => memorySettings,
    modelProvider,
    now: () => currentTime,
  })

  await consolidator.consolidateScope(scope, { force: true, now: currentTime })
  assert.match(capturedSystemPrompt, /openLoops/)
  assert.match(capturedSystemPrompt, /group_lore/)

  const loopsAfterFirst = await storage.living!.listOpenLoops({ agentId, scopeKey })
  assert.equal(loopsAfterFirst.length, 1)
  const loop = loopsAfterFirst[0]!
  assert.equal(loop.subjectId, 'alice')
  assert.equal(loop.trustDomain, 'public')
  assert.equal(loop.sourceMessageId, aliceMsg.id)
  assert.equal(loop.topic, 'Dentist appointment tomorrow')
  assert.equal(loop.followUpAfter, aliceMsg.createdAt + 12 * hour)
  assert.equal(loop.expiresAt, aliceMsg.createdAt + 3 * day)
  assert.equal(loop.status, 'open')

  const aliceMsg2 = (await storage.working.appendMessage({
    scope, senderId: 'alice', senderName: 'Alice', role: 'user',
    text: 'Still nervous about the dentist', createdAt: baseAt + 3 * hour,
  })).record
  currentTime = baseAt + 5 * hour
  await consolidator.consolidateScope(scope, { force: true, now: currentTime })
  assert.equal((await storage.living!.listOpenLoops({ agentId, scopeKey })).length, 1)

  // Advance past expiry and trigger idle retention -> loop transitions to 'expired'
  currentTime = aliceMsg.createdAt + 4 * day
  await consolidator.consolidateScope(scope, { now: currentTime })
  const expiredLoops = await storage.living!.listOpenLoops({ agentId, scopeKey })
  assert.equal(expiredLoops[0]?.status, 'expired')
})

test('butlerMemoryConsolidator stays backwards compatible when model omits openLoops', async t => {
  const storage = openStorage(t)
  const msg = (await storage.working.appendMessage({
    scope: ownerScope, senderId: ownerUserId, senderName: 'Owner', role: 'user',
    text: 'I like oolong tea', createdAt: baseAt,
  })).record
  const consolidator = createButlerMemoryConsolidator({
    storage,
    agentId,
    getSettings: () => memorySettings,
    modelProvider: {
      async *streamCompletion() {
        yield {
          type: 'text_delta',
          delta: JSON.stringify({
            summary: 'Owner likes oolong tea.',
            memories: [{ kind: 'preference', content: 'Owner likes oolong tea', sourceMessageId: msg.id, subjectId: ownerUserId }],
          }),
        }
      },
    },
    now: () => baseAt + 2 * hour,
  })

  const result = await consolidator.consolidateScope(ownerScope)
  assert.equal(result.extractedMemories, 1)
  assert.equal(result.summaryUpdated, true)
  assert.deepEqual(await storage.living!.listOpenLoops({ agentId }), [])
})

test('jarvis_memory_forget redacts plaintext directly and atomically scrubs subject open loops', async t => {
  const storage = openStorage(t)
  const single = await storage.longTerm.upsertEntry({
    id: 'secret-single',
    scope: ownerScope,
    kind: 'self_note',
    subjectId: 'other-subject',
    content: 'Sensitive plaintext to erase',
    epistemic: 'confirmed',
    embedding: [0.2, 0.8],
    embeddingModel: 'embed-model-1',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), authorId: ownerUserId, occurredAt: baseAt },
    now: baseAt,
  })
  const subjectMem = await storage.longTerm.upsertEntry({
    id: 'subject-mem-1',
    scope: ownerScope,
    kind: 'person_fact',
    subjectId: 'guest-42',
    content: 'Guest 42 secret fact',
    epistemic: 'confirmed',
    embedding: [0.4, 0.6],
    embeddingModel: 'embed-model-1',
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(ownerScope), authorId: 'guest-42', occurredAt: baseAt },
    now: baseAt,
  })
  await storage.living!.createOpenLoop({
    id: 'guest-loop-1',
    agentId,
    scope: ownerScope,
    subjectId: 'guest-42',
    topic: 'Guest follow up',
    followUpAfter: baseAt + hour,
    expiresAt: baseAt + day,
    now: baseAt,
  })

  const tools = createJarvisBuiltinTools({ storage, agentId, ownerUserId, now: () => baseAt + 1000 })
  const forget = tools.find(tool => tool.name === 'jarvis_memory_forget')!

  const singleRes = await forget.execute({ memoryId: single.id }, toolContext(ownerScope))
  assert.equal(singleRes.status, 'succeeded', singleRes.content)
  const redactedSingle = await storage.longTerm.getEntry(single.id)
  assert.equal(redactedSingle?.status, 'redacted')
  assert.equal(redactedSingle?.content, '')
  assert.equal(redactedSingle?.embedding, null)
  assert.equal(redactedSingle?.embeddingModel, null)

  const subjectRes = await forget.execute({ memoryId: subjectMem.id, subjectId: 'guest-42' }, toolContext(ownerScope))
  assert.equal(subjectRes.status, 'succeeded', subjectRes.content)
  const redactedSubject = await storage.longTerm.getEntry(subjectMem.id)
  assert.equal(redactedSubject?.status, 'redacted')
  assert.equal(redactedSubject?.content, '[REDACTED]')
  assert.equal(redactedSubject?.embeddingModel, null)
  assert.deepEqual(await storage.living!.listOpenLoops({ agentId, subjectId: 'guest-42' }), [])
  const rules = await storage.longTerm.getRedactions(agentId, 'guest-42')
  assert.equal(rules[0]?.disabled, true)
})

test('butlerMemoryConsolidator uses json_object with 2000 maxTokens, preserves owner open loops with display name, and checks factProgress on active scans', async t => {
  const storage = openStorage(t)
  const msg = (await storage.working.appendMessage({
    scope: ownerScope, senderId: ownerUserId, senderName: 'Owner', role: 'user',
    text: 'I have an eye exam tomorrow morning', createdAt: baseAt,
  })).record

  let capturedMaxTokens: number | undefined
  let capturedResponseFormat: string | undefined
  const consolidator = createButlerMemoryConsolidator({
    storage,
    agentId,
    getSettings: () => memorySettings,
    modelProvider: {
      async *streamCompletion(request) {
        capturedMaxTokens = request.maxTokens
        capturedResponseFormat = request.responseFormat
        yield {
          type: 'text_delta',
          delta: JSON.stringify({
            summary: 'Owner has an eye exam tomorrow.',
            memories: [],
            openLoops: [
              // Model outputs display name "Owner" instead of ownerUserId -> must still bind to source.senderId
              { topic: 'Eye exam tomorrow', contextExcerpt: 'eye exam tomorrow morning', sourceMessageId: msg.id, subjectId: 'Owner' },
            ],
          }),
        }
      },
    },
    now: () => baseAt + 2 * hour,
  })

  await consolidator.consolidateScope(ownerScope, { force: true })
  assert.equal(capturedMaxTokens, 2000)
  assert.equal(capturedResponseFormat, 'json_object')
  const ownerLoops = await storage.living!.listOpenLoops({ agentId, subjectId: ownerUserId })
  assert.equal(ownerLoops.length, 1)
  assert.equal(ownerLoops[0]?.topic, 'Eye exam tomorrow')

  // Fact-only active session caught up on factsProgress must not re-enter model on consolidateIdleSessions
  const activeFactScope: UnifiedScopeKey = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:facts-only' }
  const factOnlySettings: ButlerMemoryConsolidationSettings = {
    ...memorySettings,
    maxMessagesPerPass: 20,
    updateRollingSummary: false,
    extractFacts: true,
  }
  const activeAt = baseAt + 2 * hour
  for (let i = 0; i < 42; i++) {
    await storage.working.appendMessage({
      scope: activeFactScope, senderId: ownerUserId, senderName: 'Owner', role: 'user',
      text: `Message ${i}`, createdAt: activeAt,
    })
  }
  let idleModelCalls = 0
  const factConsolidator = createButlerMemoryConsolidator({
    storage,
    agentId,
    getSettings: () => factOnlySettings,
    modelProvider: {
      async *streamCompletion() {
        idleModelCalls++
        yield { type: 'text_delta', delta: JSON.stringify({ memories: [] }) }
      },
    },
    now: () => activeAt,
  })
  // First 3 passes drain 20 + 20 + 2 messages while summaryThroughSeq stays 0
  await factConsolidator.consolidateScope(activeFactScope, { force: true, now: activeAt })
  await factConsolidator.consolidateScope(activeFactScope, { force: true, now: activeAt })
  await factConsolidator.consolidateScope(activeFactScope, { force: true, now: activeAt })
  assert.equal(idleModelCalls, 3)
  assert.equal((await storage.working.getSession(activeFactScope))?.summaryThroughSeq, 0)
  // Active idle scan must skip it because factsThroughSeq === lastSeq
  assert.deepEqual(await factConsolidator.consolidateIdleSessions({ now: activeAt }), [])
  assert.equal(idleModelCalls, 3)
})
