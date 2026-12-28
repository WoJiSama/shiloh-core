import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandaloneJarvisEventStreamService } from '../../apps/server/bootstrap/standaloneAgentConsoleEvents.js'
import { createStandaloneJarvisConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsoleJarvis.js'
import { createStandalonePhase4ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase4.js'
import { createStandalonePhase6BConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase6B.js'
import { createStandalonePhase8ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase8.js'
import { createStandalonePhase9ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase9.js'
import type { AgentConsoleAuthPort, AgentConsoleService } from '../../packages/core/contracts/agentConsole.js'
import type { StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceNodeGateway } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort } from '../../packages/core/contracts/deviceOta.js'
import type { LivingMemoryStore, ShilohJournalEntry, VibeFeedbackSample } from '../../packages/plugin-sdk/contracts/livingMemory.js'
import type { VoiceSessionEvent } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createShilohJournalService } from '../../plugins/persona-living/modules/memory/infrastructure/shilohJournalService.js'
import { createAgentSecretTextCheck } from '../../plugins/channel-qq/modules/messaging/infrastructure/agentSecretText.js'
import { serveFrontend } from '../../apps/server/modules/platform/infrastructure/console/frontendStatic.js'
import { DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import { createVoiceSessionController } from '../../apps/server/modules/voice/infrastructure/voiceSessionController.js'

const SECRET = 'sk-wave-r1d-host-secret-987654'
const TOKEN = 'wave-r1d-console-token'
const AGENT_ID = 'agent-alpha'
const OWNER_ID = 'owner-1'
const BASE_TIME = Date.UTC(2026, 11, 10, 14, 0, 0) // 22:00 UTC+8

const allowsText = createAgentSecretTextCheck([SECRET])

function createAuthPort(isCurrentRef?: { value: boolean }): AgentConsoleAuthPort {
  return {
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
    isCurrent: () => isCurrentRef ? isCurrentRef.value : true,
  }
}

async function startConsole(
  t: TestContext,
  services: readonly AgentConsoleService[],
  options: { isCurrentRef?: { value: boolean }; strictAllowsResponse?: boolean } = {},
) {
  const frontendDir = mkdtempSync(path.join(tmpdir(), 'shiloh-r1d-fe-'))
  writeFileSync(path.join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>', 'utf8')
  const authority = new AbortController()
  const app = createStandaloneAgentConsole({
    frontendDir,
    host: '127.0.0.1',
    port: 0,
    auth: createAuthPort(options.isCurrentRef),
    services,
    bindings: { list: () => [], resolve: () => undefined },
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    allowsResponse: options.strictAllowsResponse === false
      ? () => true
      : payload => {
        const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
        return allowsText(text)
      },
  })
  const addr = await app.listen()
  t.after(async () => {
    authority.abort()
    await app.close()
    rmSync(frontendDir, { recursive: true, force: true })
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
  return { base, api, frontendDir, port: addr.port }
}

async function readSseEvents<T>(response: Response, stopAfter?: (events: T[]) => boolean): Promise<T[]> {
  assert.equal(response.status, 200)
  assert.ok(response.body)
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  const events: T[] = []
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const chunk = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const dataLine = chunk.split('\n').find(line => line.startsWith('data: '))
        if (dataLine) {
          events.push(JSON.parse(dataLine.slice(6)) as T)
          if (stopAfter?.(events)) {
            await reader.cancel()
            return events
          }
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
  return events
}

test('P0-WEB1: voice turn blocks forbidden transcript, screens cross-chunk secrets before SSE/TTS, enforces ensureCurrent, and hides raw errors', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: BASE_TIME })
  t.after(() => storage.close())

  const partA = SECRET.slice(0, 12)
  const partB = SECRET.slice(12)
  let mode: 'secret' | 'safe' | 'throw' = 'secret'
  let kernelCalls = 0
  let modelProviderSawIsCurrent = false
  let modelProviderSawEnsureCurrent = false

  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(_req, opts) {
      kernelCalls++
      modelProviderSawIsCurrent = typeof opts?.isCurrent === 'function'
      modelProviderSawEnsureCurrent = typeof opts?.ensureCurrent === 'function'
      if (mode === 'throw') {
        throw new Error(`upstream boom with ${SECRET}`)
      }
      if (mode === 'secret') {
        yield { type: 'text_delta', delta: `这里泄露了 ${partA}` }
        yield { type: 'text_delta', delta: `${partB}。下一句正常。` }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      yield { type: 'text_delta', delta: '你好，一切正常。' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }

  const kernel = createAgentKernel({
    storage,
    modelProvider,
    defaultModel: 'test-model',
    baseSystemPrompt: '你是希洛。',
    now: () => BASE_TIME,
  })

  const synthesized: string[] = []
  let ttsShouldThrow = false
  const voiceController = createVoiceSessionController({
    kernel,
    allowsText,
    ttsProvider: {
      async *synthesizeStream(text) {
        if (ttsShouldThrow) throw new Error(`tts boom with ${SECRET}`)
        synthesized.push(text)
        yield { format: 'mp3', mime: 'audio/mpeg', base64: Buffer.from('ok').toString('base64') }
      },
    },
    now: () => BASE_TIME,
  })
  t.after(() => voiceController.close())

  const { api } = await startConsole(t, createStandalonePhase4ConsoleServices({
    agentId: AGENT_ID,
    ownerUserId: OWNER_ID,
    voiceController,
    allowsText,
    now: () => BASE_TIME,
  }))

  // 1a. Phase 4 HTTP rejects forbidden transcript with 400
  const forbiddenHttp = await api('POST', '/voice/turn', { sessionId: 'default', transcript: `帮我记住 ${SECRET}` })
  assert.equal(forbiddenHttp.status, 400)
  assert.equal(kernelCalls, 0)

  // 1b. Direct voiceController rejects forbidden ASR transcript with forbidden_text error
  const asrBlocked: VoiceSessionEvent[] = []
  for await (const event of voiceController.runVoiceTurn({
    scope: { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' },
    senderId: OWNER_ID,
    senderName: 'Owner',
    transcript: `密码是 ${SECRET}`,
  })) {
    asrBlocked.push(event)
  }
  assert.equal(kernelCalls, 0)
  const blockedErr = asrBlocked.find(e => e.type === 'error')
  assert.equal(blockedErr?.code, 'forbidden_text')
  assert.equal(JSON.stringify(asrBlocked).includes(SECRET), false)

  // 1c. Cross-chunk secret is scrubbed from SSE kernel_event + turn_complete and NEVER passed to TTS
  mode = 'secret'
  const secretRes = await api('POST', '/voice/turn', { sessionId: 'default', transcript: '汇报状态' })
  const secretEvents = await readSseEvents<VoiceSessionEvent>(secretRes)
  assert.equal(JSON.stringify(secretEvents).includes(SECRET), false)
  assert.equal(synthesized.length, 0, 'TTS must never synthesize a reply containing a secret')
  assert.ok(secretEvents.some(e => e.type === 'kernel_event' && e.event.type === 'text_delta' && e.event.delta.includes('已拦截')))
  assert.equal(modelProviderSawIsCurrent, true)
  assert.equal(modelProviderSawEnsureCurrent, true)

  // 1d. Safe reply passes through and is synthesized normally
  mode = 'safe'
  const safeRes = await api('POST', '/voice/turn', { sessionId: 'default', transcript: '打个招呼' })
  const safeEvents = await readSseEvents<VoiceSessionEvent>(safeRes)
  assert.ok(safeEvents.some(e => e.type === 'tts_audio_chunk'))
  assert.deepEqual(synthesized, ['你好，一切正常。'])

  // 1e. Upstream model throw masks kernel error text and NEVER leaks raw error/secret
  mode = 'throw'
  const throwRes = await api('POST', '/voice/turn', { sessionId: 'default', transcript: '触发错误' })
  const throwEvents = await readSseEvents<VoiceSessionEvent>(throwRes)
  const kernelErrEvent = throwEvents.find(e => e.type === 'kernel_event' && e.event.type === 'error')
  assert.ok(kernelErrEvent && kernelErrEvent.type === 'kernel_event' && kernelErrEvent.event.type === 'error')
  assert.equal(kernelErrEvent.event.message, '语音回合执行失败，请稍后重试')
  assert.equal(JSON.stringify(throwEvents).includes(SECRET), false)

  // 1e-2. Upstream TTS throw emits fixed voice_turn_failed event, never raw error/secret
  mode = 'safe'
  ttsShouldThrow = true
  const ttsThrowRes = await api('POST', '/voice/turn', { sessionId: 'default', transcript: '触发语音合成错误' })
  const ttsThrowEvents = await readSseEvents<VoiceSessionEvent>(ttsThrowRes)
  ttsShouldThrow = false
  const failEvent = ttsThrowEvents.find(e => e.type === 'error')
  assert.equal(failEvent?.code, 'voice_turn_failed')
  assert.equal(failEvent?.message, '语音回合执行失败，请稍后重试')
  assert.equal(JSON.stringify(ttsThrowEvents).includes(SECRET), false)

  // 1f. ensureCurrent blocks voice turn before calling kernel
  const beforeRevokedCalls = kernelCalls
  const revokedEvents: VoiceSessionEvent[] = []
  for await (const event of voiceController.runVoiceTurn({
    scope: { trustDomain: 'owner', agentId: AGENT_ID, scopeKind: 'owner', scopeId: 'web:default' },
    senderId: OWNER_ID,
    senderName: 'Owner',
    transcript: '已撤销请求',
    isCurrent: () => false,
    ensureCurrent: async () => { throw new Error('authority_revoked') },
  })) {
    revokedEvents.push(event)
  }
  assert.equal(kernelCalls, beforeRevokedCalls)
  const revokedErr = revokedEvents.find(e => e.type === 'error')
  assert.equal(revokedErr?.code, 'voice_turn_failed')
  assert.equal(revokedErr?.message, '语音回合执行失败，请稍后重试')
})

test('P0-WEB2: vibe cross-agent IDOR returns 404/409, delete requires agentId, and journal generate enforces ensureCurrent', async t => {
  const samples = new Map<string, VibeFeedbackSample>([
    ['other-sample', {
      id: 'other-sample',
      agentId: 'agent-beta',
      personaId: 'default',
      scopeKind: 'any',
      scenarioTag: '',
      badExample: '',
      preferredExample: '你好呀',
      note: '',
      enabled: true,
      createdAt: BASE_TIME,
    }],
  ])

  const livingMemory = {
    async createOpenLoop() { throw new Error('unused') },
    async listDueOpenLoops() { return [] },
    async listOpenLoops() { return [] },
    async updateOpenLoopStatus() { return null },
    async expireDueOpenLoops() { return { expiredCount: 0 } },
    async purgeOpenLoopsBySubject() { return { deletedCount: 0 } },
    async saveJournalEntry() { throw new Error('unused') },
    async getJournalEntry() { return null },
    async listJournalEntries() { return [] },
    async saveVibeSample(input) {
      if (input.id) {
        const existing = samples.get(input.id)
        if (existing && existing.agentId !== input.agentId) {
          throw new Error('vibe_sample_agent_mismatch')
        }
      }
      const saved: VibeFeedbackSample = {
        id: input.id ?? 'new-id',
        agentId: input.agentId,
        personaId: input.personaId ?? 'default',
        scopeKind: input.scopeKind ?? 'any',
        scenarioTag: input.scenarioTag ?? '',
        badExample: input.badExample ?? '',
        preferredExample: input.preferredExample,
        note: input.note ?? '',
        enabled: input.enabled ?? true,
        createdAt: input.createdAt,
      }
      samples.set(saved.id, saved)
      return saved
    },
    async listVibeSamples({ agentId }) {
      return [...samples.values()].filter(s => s.agentId === agentId)
    },
    async setVibeSampleEnabled() { return false },
    async deleteVibeSample(id, agentId) {
      const existing = samples.get(id)
      if (!existing || (agentId !== undefined && existing.agentId !== agentId)) return false
      samples.delete(id)
      return true
    },
    async getInnerState() { return null },
    async upsertInnerState() {},
    async updateInnerState() { throw new Error('Unexpected inner state update') },
    async recordOwnerReplied() {},
  } satisfies LivingMemoryStore

  let journalEnsureCurrentPassed = false
  let journalShouldRevoke = true
  const journalService = {
    async generateTodayJournal(options?: { ensureCurrent?: () => void }) {
      journalEnsureCurrentPassed = typeof options?.ensureCurrent === 'function'
      if (journalShouldRevoke) {
        options?.ensureCurrent?.()
      }
      return {
        id: 'j1', agentId: AGENT_ID, dayKey: '2026-12-10', entryText: '今天很踏实。',
        mood: 'cozy', sourceSummaryJson: '{}', createdAt: BASE_TIME,
      } satisfies ShilohJournalEntry
    },
    async getEntry() { return null },
    async listEntries() { return [] },
  }

  const servicesWithoutAgent = createStandalonePhase9ConsoleServices({ livingMemory })
  const deleteWithoutAgent = servicesWithoutAgent.find(s => s.operation === 'jarvis.vibe.delete')!
  await assert.rejects(
    deleteWithoutAgent.handle!(
      { method: 'DELETE', pathname: '/api/jarvis/vibe-samples/other-sample', params: { id: 'other-sample' }, query: {}, body: null },
      { principal: { id: OWNER_ID, username: 'Owner', via: 'token' }, signal: new AbortController().signal, isCurrent: () => true, ensureCurrent: () => {} },
    ),
    { message: 'unavailable' },
  )

  const { api } = await startConsole(t, createStandalonePhase9ConsoleServices({
    agentId: AGENT_ID,
    livingMemory,
    journalService,
    allowsText,
    now: () => BASE_TIME,
  }))

  // Cross-agent delete -> 404 and sample preserved
  const delRes = await api('DELETE', '/vibe-samples/other-sample')
  assert.equal(delRes.status, 404)
  assert.ok(samples.has('other-sample'))

  // Cross-agent save -> 409 conflict
  const saveRes = await api('POST', '/vibe-samples', { id: 'other-sample', preferredExample: '篡改示例' })
  assert.equal(saveRes.status, 409)
  assert.equal(samples.get('other-sample')?.preferredExample, '你好呀')

  // Journal generate passes ensureCurrent
  journalShouldRevoke = true
  const journalRes = await api('POST', '/journal/generate', { force: true })
  assert.equal(journalRes.status, 200)
  assert.equal(journalEnsureCurrentPassed, true)
})

test('P0-WEB2: shilohJournalService enforces ensureCurrent before save and falls back cleanly on JSON missing entry', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: BASE_TIME })
  t.after(() => storage.close())
  const ownerScope = { trustDomain: 'owner' as const, agentId: AGENT_ID, scopeKind: 'owner' as const, scopeId: 'web:default' }
  await storage.working.appendMessage({
    scope: ownerScope,
    role: 'user',
    senderId: OWNER_ID,
    senderName: 'Owner',
    text: '今天一起修好了几个安全问题。',
    createdAt: BASE_TIME - 60_000,
  })

  let modelOutput = JSON.stringify({ mood: 'calm' }) // missing `entry`
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion() {
      yield { type: 'text_delta', delta: modelOutput }
      yield { type: 'done', finishReason: 'stop' }
    },
  }

  let savedCount = 0
  const baseLiving = storage.living!
  const wrappedLiving: LivingMemoryStore = {
    ...baseLiving,
    saveJournalEntry(input) {
      savedCount++
      return baseLiving.saveJournalEntry(input)
    },
  }

  const service = createShilohJournalService({
    livingMemory: wrappedLiving,
    storage,
    agentId: AGENT_ID,
    ownerScope,
    getQuietHours: () => DEFAULT_JARVIS_SETTINGS.quietHours,
    modelProvider,
    resolveModel: () => 'test-model',
    allowsText,
    now: () => BASE_TIME,
  })

  // Malformed JSON missing `entry` must fall back instead of persisting raw JSON
  const fallbackEntry = await service.generateTodayJournal({ force: true, now: BASE_TIME })
  assert.ok(fallbackEntry)
  assert.equal(fallbackEntry.entryText.trim().startsWith('{'), false)
  assert.match(fallbackEntry.entryText, /今天/)

  // Broken JSON string starting with `{` must also fall back
  modelOutput = '{"entry": broken'
  const brokenJsonEntry = await service.generateTodayJournal({ force: true, now: BASE_TIME })
  assert.ok(brokenJsonEntry)
  assert.equal(brokenJsonEntry.entryText.trim().startsWith('{'), false)

  // ensureCurrent throwing before save prevents persistence
  const savedBefore = savedCount
  modelOutput = JSON.stringify({ entry: '今晚很安静，一切顺利。', mood: 'warm' })
  await assert.rejects(
    service.generateTodayJournal({
      force: true,
      now: BASE_TIME,
      ensureCurrent: () => { throw new Error('session_revoked') },
    }),
    /session_revoked/u,
  )
  assert.equal(savedCount, savedBefore)
})

test('P0-WEB2: stored secrets in approvals, memories, and live events are scrubbed per-record and write endpoints reject secrets', async t => {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: BASE_TIME })
  t.after(() => storage.close())
  const ownerScope = { trustDomain: 'owner' as const, agentId: AGENT_ID, scopeKind: 'owner' as const, scopeId: 'web:default' }
  const eventBus = createJarvisEventBus({ storage, now: () => BASE_TIME })

  // Seed tainted + clean approval
  await storage.commitments.create({
    agentId: AGENT_ID, trustDomain: 'owner', target: ownerScope, createdBy: OWNER_ID,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED',
    title: `危险审批 ${SECRET}`, payloadJson: JSON.stringify({ key: SECRET }),
    scheduleAt: BASE_TIME, now: BASE_TIME,
  })
  await storage.commitments.create({
    agentId: AGENT_ID, trustDomain: 'owner', target: ownerScope, createdBy: OWNER_ID,
    kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED',
    title: '正常审批', payloadJson: '{}',
    scheduleAt: BASE_TIME, now: BASE_TIME,
  })

  // Seed tainted + clean memory
  const taintedMem = await storage.longTerm.upsertEntry({
    scope: ownerScope, kind: 'person_fact', content: `用户秘钥是 ${SECRET}`, epistemic: 'reported',
    tags: ['safe', SECRET], provenance: { sourceScopeKey: 'owner:test', occurredAt: BASE_TIME }, now: BASE_TIME,
  })
  await storage.longTerm.upsertEntry({
    scope: ownerScope, kind: 'person_fact', content: '主人喜欢黑咖啡', epistemic: 'confirmed',
    tags: ['饮品'], provenance: { sourceScopeKey: 'owner:test', occurredAt: BASE_TIME }, now: BASE_TIME,
  })

  // Seed tainted + clean event
  await eventBus.publish({
    agentId: AGENT_ID, trustDomain: 'owner', category: 'custom', source: 'fixture', severity: 'info',
    title: `告警 ${SECRET}`, summary: `详情 ${SECRET}`, payload: { nested: { token: SECRET }, ok: true },
    occurredAt: BASE_TIME,
  })
  await eventBus.publish({
    agentId: AGENT_ID, trustDomain: 'owner', category: 'custom', source: 'fixture', severity: 'info',
    title: '正常事件', summary: '无敏感信息', payload: { ok: true },
    occurredAt: BASE_TIME,
  })

  const mockGateway: DeviceNodeGateway = {
    issuePairingTicket() { throw new Error('unused') },
    async authenticateConnection() { return { ok: false, code: 'invalid_token', message: 'invalid' } },
    handleDeviceFrame() {},
    disconnectDevice() {},
    revokeDevice() { return false },
    reapStaleDevices() { return [] },
    listConnectedDevices: () => [{
      deviceId: 'dev-1', name: 'PC', platform: 'windows_pc', ownerUserId: OWNER_ID, version: '1.0.0',
      connectedAt: BASE_TIME, lastHeartbeatAt: BASE_TIME, capabilities: [],
    }],
    projectKernelTools: () => [],
    async sendToDevice() { return true },
    onInteractiveFrame: () => () => {},
  }
  const mockOrchestrator: CrossDeviceOrchestratorPort = {
    listTasks: () => [],
    async submitTask() { throw new Error('should not be called for forbidden text') },
    async handleClientPrompt() { throw new Error('unused') },
  }

  const dummyKernel = createAgentKernel({
    storage,
    modelProvider: { async *streamCompletion() { yield { type: 'done', finishReason: 'stop' } } },
    defaultModel: 'test',
    baseSystemPrompt: 'test',
    now: () => BASE_TIME,
  })

  const { api, base } = await startConsole(t, [
    ...createStandaloneJarvisConsoleServices({
      agentId: AGENT_ID, ownerUserId: OWNER_ID, storage, kernel: dummyKernel, deviceGateway: mockGateway, eventBus, allowsText, now: () => BASE_TIME,
    }),
    createStandaloneJarvisEventStreamService({
      agentId: AGENT_ID, eventBus, deviceGateway: mockGateway, ownerUserId: OWNER_ID, allowsText, now: () => BASE_TIME,
    }),
    ...createStandalonePhase4ConsoleServices({
      agentId: AGENT_ID, ownerUserId: OWNER_ID, zones: [], eventBus, allowsText,
      pushRouter: { async send() { return [] }, getStats: () => ({ sent: 0, failed: 0, deferred: 0 }) } as never,
      now: () => BASE_TIME,
    }),
    ...createStandalonePhase6BConsoleServices({
      ownerUserId: OWNER_ID, orchestrator: mockOrchestrator, gateway: mockGateway, allowsText,
    }),
    ...createStandalonePhase8ConsoleServices({
      agentId: AGENT_ID, ownerUserId: OWNER_ID, storage, allowsText, now: () => BASE_TIME,
    }),
  ])

  // Approvals read returns 200 with per-record redaction
  const approvalsRes = await api('GET', '/approvals')
  assert.equal(approvalsRes.status, 200)
  const approvalsText = await approvalsRes.text()
  assert.equal(approvalsText.includes(SECRET), false)
  assert.ok(approvalsText.includes('正常审批'))
  assert.ok(approvalsText.includes('已拦截'))

  // Memories read returns 200 with per-record redaction on content and tags
  const memRes = await api('GET', '/memories?trustDomain=owner')
  assert.equal(memRes.status, 200)
  const memText = await memRes.text()
  assert.equal(memText.includes(SECRET), false)
  assert.ok(memText.includes('主人喜欢黑咖啡'))
  assert.ok(memText.includes('已拦截'))

  // Events read returns 200 with per-record redaction including nested payload
  const eventsRes = await api('GET', '/events')
  assert.equal(eventsRes.status, 200)
  const eventsText = await eventsRes.text()
  assert.equal(eventsText.includes(SECRET), false)
  assert.ok(eventsText.includes('正常事件'))
  assert.ok(eventsText.includes('已拦截'))

  // Events SSE stream scrubs snapshot AND live event without disconnecting/500ing
  const sseRes = await fetch(`${base}/events/stream`, { headers: { 'x-console-token': TOKEN } })
  const ssePromise = readSseEvents<{ type: string; data: unknown }>(sseRes, list => list.length >= 2)
  await new Promise(resolve => setTimeout(resolve, 50))
  await eventBus.publish({
    agentId: AGENT_ID, trustDomain: 'owner', category: 'custom', source: 'live', severity: 'info',
    title: `实时 ${SECRET}`, summary: '实时安全消息', payload: { leak: SECRET }, occurredAt: BASE_TIME + 1,
  })
  const sseEvents = await ssePromise
  const sseSerialized = JSON.stringify(sseEvents)
  assert.equal(sseSerialized.includes(SECRET), false)
  assert.ok(sseSerialized.includes('实时安全消息'))

  // Write endpoints reject secrets with 400
  assert.equal((await api('PUT', `/memories/${taintedMem.id}`, { content: `secret ${SECRET}` })).status, 400)
  assert.equal((await api('PUT', `/memories/${taintedMem.id}`, { content: 'safe', tags: [SECRET] })).status, 400)
  assert.equal((await api('POST', '/events/webhook/test-src', { title: 't', summary: `s ${SECRET}` })).status, 400)
  assert.equal((await api('POST', '/events/webhook/test-src', { title: 't', summary: 's', payload: { k: SECRET } })).status, 400)
  assert.equal((await api('POST', '/mobile/push/test', { title: SECRET, body: 'ok' })).status, 400)
  assert.equal((await api('POST', '/mobile/location', { deviceId: SECRET, latitude: 1, longitude: 1 })).status, 400)
  assert.equal((await api('POST', '/devices/tasks', { targetDeviceId: 'dev-1', title: 't', instruction: SECRET })).status, 400)
  assert.equal((await api('POST', '/devices/dev-1/notify', { title: SECRET, message: 'hi' })).status, 400)
})

test('P0-WEB2: serveFrontend emits referrer-policy, x-frame-options, and CSP on HTML responses', async t => {
  const distDir = mkdtempSync(path.join(tmpdir(), 'shiloh-r1d-static-'))
  mkdirSync(path.join(distDir, 'assets'), { recursive: true })
  writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
  writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (!serveFrontend(req, res, pathname, distDir)) {
      res.writeHead(404)
      res.end('miss')
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    rmSync(distDir, { recursive: true, force: true })
  })
  const addr = server.address() as { port: number }

  const htmlRes = await fetch(`http://127.0.0.1:${addr.port}/`)
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY')
  const csp = htmlRes.headers.get('content-security-policy') ?? ''
  assert.ok(csp.includes("default-src 'self'"))
  assert.ok(csp.includes("script-src 'self'"))
  assert.ok(csp.includes("frame-ancestors 'none'"))
  assert.ok(csp.includes("base-uri 'none'"))

  const assetRes = await fetch(`http://127.0.0.1:${addr.port}/assets/app.js`)
  assert.equal(assetRes.status, 200)
  assert.equal(assetRes.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(assetRes.headers.get('x-frame-options'), 'DENY')
  assert.equal(assetRes.headers.get('content-security-policy'), null)
})
