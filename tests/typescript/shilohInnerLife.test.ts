import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import { createStandaloneInnerLifeChannels } from '../../apps/server/bootstrap/standaloneInnerLifeChannels.js'
import type { AgentQzoneLedger } from '../../packages/plugin-sdk/contracts/agentQzone.js'
import { createStandalonePhase9ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase9.js'
import type { KernelModelRequest, StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { MAX_DAILY_WAKES, nextWakeDelay, parseLifeDecision, type FocusState } from '../../plugins/persona-living/modules/living/domain/innerLifePolicy.js'
import { createShilohInnerLifeEngine, type InnerLifeTickEvent, type PublicLifeChannel } from '../../apps/server/modules/living/infrastructure/shilohInnerLifeEngine.js'
import { createShilohJournalService } from '../../plugins/persona-living/modules/memory/infrastructure/shilohJournalService.js'
import { createLivingStatePersonaExtension } from '../../apps/server/modules/persona/infrastructure/builtinPersonaExtensions.js'
import { readPersonalFollowFeed } from '../../plugins/persona-living/modules/simulation/infrastructure/agentPersonalFollow.js'
import { serializeUnifiedScopeKey } from '../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { createFileJarvisSettingsStore, DEFAULT_JARVIS_SETTINGS } from '../../apps/server/modules/storage/infrastructure/jarvisSettingsStore.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'life'
const ownerUserId = 'p1'
const owner: UnifiedScopeKey = { agentId, scopeKind: 'owner', trustDomain: 'owner', scopeId: 'web:default' }
const group: UnifiedScopeKey = { agentId, scopeKind: 'group', trustDomain: 'public', scopeId: 'group-1' }
const account = { platform: 'qq', namespace: 'global', id: '100001' }
const binding = { source: 'configured', id: 'binding-room', revision: 'one', agentId, personaId: 'default',
  connectionId: 'qq-main', target: { account, kind: 'group', id: '200001' } } as const
const morning = Date.UTC(2026, 11, 20, 1)
const hour = 3_600_000
const allowsText = (text: string) => !text.includes('blocked-key')
const quietHours = DEFAULT_JARVIS_SETTINGS.quietHours
const contact = { action: 'reach_out_owner', message: '[简报]想听听你的意见' }

function fixture(t: TestContext) {
  const storage = createSqliteUnifiedStorage()
  const living = storage.living!
  const sent: string[] = [], published: string[] = [], requests: KernelModelRequest[] = [], ticks: InnerLifeTickEvent[] = []
  const changes = { focus: 'normal' as FocusState, doNotDisturb: false, at: morning, allowed: true, grant: false }
  const now = () => changes.at
  const queue: unknown[] = []
  const modelProvider: StreamingModelProvider = {
    async *streamCompletion(request) {
      requests.push(request)
      const item = queue.shift()
      const next = typeof item === 'function' ? await item() : item
      if (next === undefined) throw new Error('offline')
      yield { type: 'text_delta', delta: typeof next === 'string' ? next : JSON.stringify(next) }
    },
  }
  const channel: PublicLifeChannel = {
    isCurrent: () => changes.allowed,
    async send(text, _signal, current) { if (!current()) return false; published.push(text); return true },
  }
  const ownerBridge = createJarvisOwnerBridge({ agentId, ownerUserId, storage, now, sendQqOwnerText: async text => {
    sent.push(text)
    return true
  } })
  const journal = createShilohJournalService({ livingMemory: living, storage, agentId, now, getQuietHours: () => quietHours,
    modelProvider, allowsText })
  const engine = createShilohInnerLifeEngine({ agentId, ownerUserId, storage, living, journal, ownerBridge, allowsText,
    now, modelProvider, random: () => 0.5, boundaries: () => ({ ...changes, quietHours }),
    onTick: event => { ticks.push(event) },
    group: () => channel, qzone: () => changes.grant ? channel : undefined,
    sources: { anime: {
      context: signal => ({ signal, isCurrent: () => changes.allowed, async ensureCurrent() {}, binding }),
      provider: {
        async resolve({ title }) { return { ok: true, sourceId: '42', title } },
        async sync({ sourceId }) {
          assert.equal(sourceId, '42')
          return { newNotes: ['〔官方〕今天更新第 3 集', '网友猜测', '〔官方〕blocked-key'] }
        },
      },
    }, readFeed: async () => [{ id: 'real', title: 'Release 12', summary: '', receivedAt: now(),
      url: 'https://github.com/org/test/releases/tag/v12' }] },
  })
  t.after(async () => { engine.stop(); await engine.waitForIdle(); journal.stop(); await journal.waitForIdle(); await storage.close() })
  return { engine, storage, living, changes, requests, sent, published, queue, ticks,
    async run(...answers: unknown[]) { queue.push(...answers); await engine.tick() },
    async state() { return (await living.getInnerState(agentId))! } }
}

test('inner-life decisions receive day phase and elapsed recent slices', async t => {
  const f = fixture(t)
  await f.living.updateInnerState(agentId, morning, state => ({
    ...state, recentSlices: [{ at: morning - 30 * 60_000, text: '之前的生活切片' }],
  }))
  await f.run({ action: 'continue_life', activity: '换个生活切片' })
  const content = f.requests[0]?.messages.at(-1)?.content
  const payload = JSON.parse(typeof content === 'string' ? content : '') as {
    dayPhase: string
    recentSlices: readonly { minutesAgo: number; text: string }[]
  }
  assert.equal(payload.dayPhase, '上午')
  assert.deepEqual(payload.recentSlices, [{ minutesAgo: 30, text: '之前的生活切片' }])
})

test('inner-life does not stack consecutive slices with equivalent whitespace', async t => {
  const f = fixture(t)
  await f.run({ action: 'continue_life', activity: '靠在窗边  看书' })
  f.changes.at += hour
  await f.run({ action: 'continue_life', activity: '靠在窗边 看书' })
  const slices = (await f.state()).recentSlices
  assert.equal(slices.length, 1)
  assert.equal(slices[0]?.at, f.changes.at)
})

test('inner-life accepts fenced JSON for public actions', async t => {
  const f = fixture(t)
  await f.storage.working.appendMessage({ scope: group, role: 'user', senderId: 'u', senderName: 'user',
    text: '同群笑话', createdAt: morning })
  await f.run({ action: 'browse_group' }, '```json\n{"message":"笑到了"}\n```')
  assert.deepEqual(f.published, ['笑到了'])
  f.changes.grant = true
  await f.run({ action: 'publish_qzone' }, '```json\n{"message":"今天晴朗"}\n```')
  assert.deepEqual(f.published, ['笑到了', '今天晴朗'])
})

test('inner-life tick telemetry contains only safe metadata for completed, quiet, skipped and failed wakes', async t => {
  const f = fixture(t)
  await f.run({ action: 'continue_life', activity: '私人活动', thought: '私人念头' })
  await f.run({ action: 'browse_group' })
  await f.run()
  f.changes.at = morning + 14 * hour
  await f.engine.tick()
  const outcomes = f.ticks.map(event => event.outcome)
  assert.ok(outcomes.includes('completed'))
  assert.ok(outcomes.includes('skipped'))
  assert.ok(outcomes.includes('failed'))
  assert.ok(outcomes.includes('quiet'))
  assert.doesNotMatch(JSON.stringify(f.ticks), /私人活动|私人念头/u)
  for (const event of f.ticks) {
    assert.equal(typeof event.action, 'string')
    assert.equal(typeof event.energy, 'number')
    assert.equal(typeof event.wakesToday, 'number')
    assert.equal(typeof event.outreachesToday, 'number')
    assert.equal('activity' in event, false)
    assert.equal('thought' in event, false)
    assert.equal('message' in event, false)
  }
})

test('jitter, independent wake budget, strict model schema, single-flight and quiet overnight sleep', async t => {
  const f = fixture(t)
  assert.equal(nextWakeDelay(0), 45 * 60_000)
  assert.equal(nextWakeDelay(1), 120 * 60_000)
  assert.equal(parseLifeDecision('{"action":"browse_group","message":"private"}', allowsText), null)
  assert.equal(parseLifeDecision('{"action":"continue_life","tool":"exec"}', allowsText), null)
  await f.engine.start()
  await f.engine.tick({ force: false })
  assert.equal(f.requests.length, 0)
  f.queue.push({ action: 'continue_life', activity: '在读诗', thought: '私下的念头', mood: { joy: 1 } })
  await Promise.all([f.engine.tick(), f.engine.tick()])
  const state = await f.state()
  assert.equal(state.dailyWakeCount, 1)
  assert.equal(state.currentActivity, '在读诗')
  assert.equal(state.mood?.axes.joy, 6)
  assert.equal(state.recentSlices.length, 1)
  assert.equal(f.sent.length, 0)
  assert.equal(f.requests[0]?.tools, undefined)
  await f.run('invalid')
  await f.run({ ...contact, message: 'blocked-key' })
  await f.run()
  assert.equal(f.sent.length, 0)
  assert.equal((await f.state()).currentActivity, '在读诗')
  await f.living.updateInnerState(agentId, morning, old => ({ ...old, dailyWakeCount: MAX_DAILY_WAKES }))
  await f.engine.tick()
  assert.equal(f.requests.length, 4)
  f.changes.at = morning + 14 * hour
  await f.engine.tick()
  const sleeping = await f.state()
  assert.ok(sleeping.energy < state.energy)
  assert.equal(sleeping.nextWakeAt, morning + 22 * hour)
  assert.equal(f.requests.length, 4)
  f.changes.at += 8 * hour
  await f.run({ action: 'continue_life' })
  assert.equal((await f.state()).dailyWakeCount, 1)
})

test('deferred thoughts are reconsidered, owner receipts consume a 2.5h / three-per-day budget and only owner replies reset silence', async t => {
  const f = fixture(t)
  for (const focus of ['deep_focus', 'fullscreen_game', 'normal'] as const) {
    f.changes.focus = focus
    f.changes.doNotDisturb = focus === 'normal'
    await f.run(contact)
    assert.equal(f.sent.length, 0)
    assert.equal((await f.state()).deferredThought, '想听听你的意见')
  }
  f.changes.doNotDisturb = false
  await f.run({ action: 'continue_life' })
  assert.equal(f.sent.length, 0)
  assert.match(JSON.stringify(f.requests.at(-1)), /想听听你的意见/u)
  const { record } = await f.living.createOpenLoop({ agentId, scope: owner, subjectId: ownerUserId, topic: '面试怎么样了',
    followUpAfter: morning, expiresAt: morning + 12 * hour, now: morning - 1000 })
  await f.run({ ...contact, loopId: record.id })
  assert.equal((await f.living.listOpenLoops({ agentId }))[0]?.status, 'mentioned')
  assert.equal((await f.state()).deferredThought, null)
  assert.deepEqual(f.sent, ['想听听你的意见'])
  f.changes.at += 2 * hour
  await f.run(contact)
  assert.equal(f.sent.length, 1)
  f.changes.at += hour / 2
  await f.run(contact)
  f.changes.at += 3 * hour
  await f.run(contact)
  assert.equal(f.sent.length, 2)
  await f.living.recordOwnerReplied('elsewhere', f.changes.at)
  await f.run(contact)
  assert.equal(f.sent.length, 2)
  await f.living.recordOwnerReplied(agentId, f.changes.at)
  await f.run(contact)
  assert.equal(f.sent.length, 3)
  f.changes.at += 3 * hour
  await f.living.recordOwnerReplied(agentId, f.changes.at)
  await f.run(contact)
  assert.equal(f.sent.length, 3)
})

test('public outputs use a fresh public-only request, recheck authority and enforce Qzone grants', async t => {
  const f = fixture(t)
  await f.storage.working.appendMessage({ scope: owner, role: 'user', senderId: ownerUserId, senderName: 'owner',
    text: '主人秘密', createdAt: morning })
  await f.storage.working.appendMessage({ scope: group, role: 'user', senderId: 'u', senderName: 'user',
    text: '同群笑话', createdAt: morning })
  await f.run({ action: 'browse_group' }, { message: '笑到了' })
  assert.deepEqual(f.published, ['笑到了'])
  assert.match(JSON.stringify(f.requests[0]), /主人秘密/u)
  assert.doesNotMatch(JSON.stringify(f.requests[1]), /主人秘密/u)
  assert.match(JSON.stringify(f.requests[1]), /同群笑话/u)
  await f.run({ action: 'publish_qzone' })
  assert.equal(f.requests.length, 3)
  f.changes.grant = true
  await f.run({ action: 'publish_qzone' }, { message: '我喜欢晴天' })
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /主人秘密|同群笑话/u)
  await f.run({ action: 'browse_group' }, { message: 'blocked-key' })
  f.changes.allowed = false
  await f.run({ action: 'publish_qzone' })
  assert.deepEqual(f.published, ['笑到了', '我喜欢晴天'])
})

test('exploration persists only real source updates, nightly journal reads the same day slices, no repeat delivery', async t => {
  const f = fixture(t)
  const explore = { action: 'explore_interest', interestId: 'repo' }
  await f.run(explore)
  assert.equal((await f.state()).recentSlices.length, 0)
  await f.storage.longTerm.upsertEntry({ scope: owner, kind: 'self_note', tags: ['life_interest'], epistemic: 'reported',
    content: JSON.stringify({ kind: 'github', title: 'Test', id: 'repo', sourceId: 'org/test', sourceUrl: 'https://github.com/org/test' }),
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(owner), occurredAt: morning - 100 }, now: morning - 100 })
  await f.run(explore)
  assert.match((await f.state()).recentSlices[0]!.text, /Release 12/u)
  f.changes.at += hour
  await f.run(explore)
  assert.equal((await f.state()).recentSlices.length, 1)
  f.changes.at = morning + 13 * hour
  const journal = { action: 'write_journal', message: '晚安呀' }
  await f.run(journal, { entry: '今天看了新版本。', mood: 'calm' })
  assert.match(JSON.stringify(f.requests.at(-1)), /Release 12/u)
  assert.equal((await f.living.listJournalEntries({ agentId }))[0]?.entryText, '今天看了新版本。')
  await f.run(journal)
  assert.deepEqual(f.sent, ['晚安呀'])
})

test('public source reader pins DNS, rejects cross-origin redirects and bounds response bytes', async () => {
  const url = 'https://github.com/org/test'
  const lookup = async () => [{ address: '1.1.1.1', family: 4 }]
  const items = await readPersonalFollowFeed(url, () => true, { lookup, async request(_url, address) {
    assert.equal(address.address, '1.1.1.1')
    return { status: 200, body: JSON.stringify([{ id: 12, name: '新版', html_url: url + '/releases/tag/v12' }]) }
  } })
  assert.equal(items[0]?.title, '新版')
  await assert.rejects(readPersonalFollowFeed(url, () => true, { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }))
  await assert.rejects(readPersonalFollowFeed(url, () => true, { lookup, request: async () =>
    ({ status: 302, body: '', location: 'https://github.com/another/repo' }) }))
  await assert.rejects(readPersonalFollowFeed(url, () => true, { lookup, request: async () => ({ status: 200, body: 'a'.repeat(524289) }) }))
})

test('daytime prompt filters private state for public readers and the console screens each displayed field', async t => {
  const f = fixture(t)
  await f.run({ action: 'continue_life', activity: '只给主人看的活动' })
  const ext = createLivingStatePersonaExtension({ getState: f.state, timezoneOffsetHours: () => 8, allowsText })
  const ctx = { platform: 'web', senderId: ownerUserId, senderName: 'owner', userText: '早', mode: 'owner_direct',
    intent: 'casual_chat', taskFirst: false, now: morning, trustDomain: 'owner', scope: owner } as const
  assert.match((await ext.collectPrompt(ctx))!.content, /只给主人看的活动/u)
  assert.doesNotMatch((await ext.collectPrompt({ ...ctx, scope: group, trustDomain: 'public' }))!.content, /只给主人看的活动/u)
  assert.equal(await ext.collectPrompt({ ...ctx, taskFirst: true }), null)
  await f.living.updateInnerState(agentId, morning, old => ({ ...old, currentThought: 'blocked-key', deferredThought: '不展示' }))
  const services = createStandalonePhase9ConsoleServices({ livingMemory: f.living, agentId, allowsText, tickInnerLife: signal => f.engine.tick({ signal }) })
  const context = { signal: new AbortController().signal, principal: { id: ownerUserId, username: 'me', via: 'token' as const },
    isCurrent: () => true, ensureCurrent() {} }
  const request = { method: 'GET' as const, pathname: '/api/jarvis/inner-life', params: {}, query: {}, body: null }
  const get = services.find(item => item.operation === 'jarvis.inner-life.read')!
  const view = JSON.stringify(await get.handle!(request, context))
  assert.doesNotMatch(view, /blocked-key|不展示/u)
  assert.match(view, /只给主人看的活动/u)
  const tick = services.find(item => item.operation === 'jarvis.inner-life.tick')!
  f.queue.push({ action: 'continue_life', activity: '想了想' })
  await tick.handle!({ ...request, method: 'POST', pathname: request.pathname + '/tick' }, context)
  assert.equal((await f.state()).currentActivity, '想了想')
})

test('legacy settings snapshots remain readable and retired toggles cannot revive v1', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shiloh-v7-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'jarvis-settings.json')
  const { doNotDisturb: _missing, ...legacy } = DEFAULT_JARVIS_SETTINGS
  writeFileSync(filePath, JSON.stringify({ ...legacy, schema: 1, version: 3, updatedAt: morning, retireLegacyPersonaLoop: false,
    personaExtensions: { mood: false }, briefing: { enabled: false }, goalTracking: { enabled: false },
    weeklyReflection: { enabled: false }, journal: { enabled: false },
    qqKernel: { ...legacy.qqKernel, retireLegacyPersonaLoop: false } }))
  const store = createFileJarvisSettingsStore({ filePath })
  const snapshot = await store.load()
  assert.equal(snapshot.doNotDisturb, false)
  assert.equal(snapshot.personaExtensions.mood, false)
  assert.equal(snapshot.journal?.hour, DEFAULT_JARVIS_SETTINGS.journal!.hour)
  assert.equal(snapshot.qqKernel?.defaultGroupParticipation, 'lightweight_natural')
  assert.equal(snapshot.qqKernel?.retireLegacyPersonaLoop, true)
  const { schema, version, updatedAt, ...settings } = snapshot
  await store.save({ ...settings, doNotDisturb: true }, { expectedVersion: version })
  assert.equal((await store.load()).doNotDisturb, true)
})

test('discard stale public replies, resolved follow-ups and revoked console ticks even after inference starts', async t => {
  const f = fixture(t)
  await f.storage.working.appendMessage({ scope: group, role: 'user', senderId: 'u', senderName: 'user',
    platformMessageId: 'p', text: '今天吃火锅', createdAt: morning })
  await f.run({ action: 'browse_group' }, async () => {
    await f.storage.working.markRecalled(group, 'p', morning + 1)
    return { message: '火锅好啊' }
  })
  assert.deepEqual(f.published, [])
  const { record } = await f.living.createOpenLoop({ agentId, scope: owner, subjectId: ownerUserId, topic: '比赛怎么样了',
    followUpAfter: morning, expiresAt: morning + hour, now: morning - 100 })
  await f.run(async () => {
    await f.living.updateOpenLoopStatus(record.id, 'resolved', morning)
    return { ...contact, loopId: record.id }
  })
  assert.equal(await f.living.updateOpenLoopStatus(record.id, 'mentioned', morning), null)
  await f.run({ ...contact, loopId: 'unknown' })
  f.queue.push(() => { f.changes.allowed = false; return contact })
  await f.engine.tick({ isCurrent: () => f.changes.allowed })
  assert.deepEqual(f.sent, [])
  assert.equal((await f.state()).dailyOutreachCount, 0)
  await f.run(() => { f.changes.focus = 'deep_focus'; return contact })
  assert.deepEqual(f.sent, [])
  assert.equal((await f.state()).deferredThought, '想听听你的意见')
})

test('Bilibili updates preserve the originating owner scope and erasure provenance and only keep official observations', async t => {
  const f = fixture(t)
  const scope = { ...owner, scopeKind: 'private' as const, scopeId: 'qq:' + ownerUserId }
  await f.storage.longTerm.upsertEntry({ scope, kind: 'self_note', tags: ['life_interest'], epistemic: 'reported',
    subjectId: ownerUserId, content: JSON.stringify({ kind: 'anime', title: '新番', id: 'show', sourceId: '新番' }),
    provenance: { sourceScopeKey: serializeUnifiedScopeKey(scope), authorId: ownerUserId, messageId: 'episode',
      occurredAt: morning - 1000 }, now: morning - 1000 })
  await f.run({ action: 'explore_interest', interestId: 'show' })
  const list = () => f.storage.longTerm.listEntries({ viewerScope: scope, exactScopeOnly: true, statuses: ['active'] })
  const updates = (await list()).filter(e => e.tags.includes('source_update'))
  assert.equal(updates.length, 1)
  assert.match(updates[0]!.content, /今天更新第 3 集/u)
  assert.doesNotMatch(updates[0]!.content, /网友猜测|blocked-key/u)
  assert.equal(updates[0]!.subjectId, ownerUserId)
  assert.equal(updates[0]!.provenance.messageId, 'episode')
  await f.storage.redactSubject!({ agentId, scope, subjectId: ownerUserId, now: morning + 1 })
  assert.deepEqual(await list(), [])
})

test('standalone channels enforce QQ account binding, Qzone double grant, content checks and ledger reservation', async () => {
  type Input = Parameters<typeof createStandaloneInnerLifeChannels>[0]
  let granted = false, connection = false, live = true, calls = 0
  const identities = new Set<string>()
  const ledger: AgentQzoneLedger = {
    async claim({ identity }) {
      if (identities.has(identity)) return { state: 'failed', code: 'qzone_already_confirmed' }
      identities.add(identity)
      return { state: 'claimed', claim: { key: 'k', token: 't' } }
    },
    async isPending() { return true }, async settle() { return true },
    async readOwnPost() { return undefined }, async readVisit() { return undefined },
  }
  const adapter = { id: binding.connectionId, account, isReady: () => true,
    qzone: { async execute() { calls++; return { state: 'confirmed', postId: 'post' } } } }
  const signal = new AbortController().signal
  const config = {
    get personalSocial() { return [{ agentId, connectionId: binding.connectionId, publishQzone: granted }] },
    get connections() { return [{ connection: { id: binding.connectionId }, qqActions: { qzone: connection } }] },
    loadedBindings: [binding], resolvePersona: () => ({ binding }), observeConfigCurrent: (check: () => boolean) => check(),
  }
  const channels = createStandaloneInnerLifeChannels({ agentId, config: config as unknown as Input['config'],
    adapters: [adapter] as unknown as Input['adapters'], qzoneLedger: ledger, executionSignal: signal, allowsText,
    isCurrent: () => live, buildOwnerWebContext() { throw new Error('not used') } })
  assert.equal(channels.lifeGroup?.(group), undefined)
  assert.ok(channels.lifeGroup?.({ ...group, scopeId: binding.target.id }))
  assert.equal(channels.lifeQzone?.(), undefined)
  connection = true
  assert.equal(channels.lifeQzone?.(), undefined)
  granted = true
  const channel = channels.lifeQzone!()!
  const publish = (text: string) => channel.send(text, signal, () => true, '2026-12-24', async () => true)
  assert.equal(await publish('blocked-key'), false)
  assert.equal(await publish('今天适合散步'), true)
  assert.equal(await publish('再发一条'), false)
  assert.match([...identities][0]!, /^personal:publish:[0-9a-f]{64}$/u)
  assert.equal(calls, 1)
  granted = false
  assert.equal(channel.isCurrent(), false)
  granted = true
  connection = false
  assert.equal(channel.isCurrent(), false)
  connection = true
  live = false
  assert.equal(channel.isCurrent(), false)
})

test('owner deep_focus and fullscreen_game defer owner outreach without muting public browse_group or publish_qzone', async t => {
  const f = fixture(t)
  await f.storage.working.appendMessage({
    scope: group, role: 'user', senderId: 'u', senderName: 'user', text: '今晚下雪了好冷', createdAt: morning,
  })
  f.changes.grant = true

  for (const focus of ['deep_focus', 'fullscreen_game'] as const) {
    f.changes.focus = focus
    // Owner outreach is still deferred while owner is focused/gaming
    await f.run(contact)
    assert.equal(f.sent.length, 0)
    assert.equal((await f.state()).deferredThought, '想听听你的意见')

    // Public group browsing and Qzone remain allowed during owner focus
    await f.run({ action: 'browse_group' }, { message: `下雪真好看-${focus}` })
    await f.run({ action: 'publish_qzone' }, { message: `晴朗的一天-${focus}` })
  }
  assert.deepEqual(f.published, [
    '下雪真好看-deep_focus',
    '晴朗的一天-deep_focus',
    '下雪真好看-fullscreen_game',
    '晴朗的一天-fullscreen_game',
  ])

  // Global doNotDisturb still blocks public actions
  f.changes.focus = 'normal'
  f.changes.doNotDisturb = true
  await f.run({ action: 'browse_group' })
  await f.run({ action: 'publish_qzone' })
  assert.equal(f.published.length, 4)
  assert.equal(f.ticks.at(-1)?.reason, 'channel_unavailable')
})
