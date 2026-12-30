import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { createOneBotConnection } from '../../apps/server/adapters/oneBotConnection.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { createStandalonePhase9ConsoleServices } from '../../apps/server/bootstrap/standaloneAgentConsolePhase9.js'
import type { AgentConsoleAuthPort } from '../../packages/core/contracts/agentConsole.js'
import type {
  GroupGovernanceAuditEvent, GroupGovernanceRule, GroupGovernanceSettings, GroupGovernanceStatusSnapshot,
  QqGroupJoinEventInput, QqGroupMessageGovernanceInput,
} from '../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { JarvisEvent } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { IncomingMessage } from '../../packages/plugin-sdk/contracts/platformMessage.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import {
  evaluateGroupMessageGovernance, findEnabledGovernanceRule, matchesAdKeyword, normalizeGovernanceCode, pruneBurstTimestamps,
} from '../../plugins/channel-qq/modules/qqChannel/domain/qqGroupGovernancePolicy.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createSqliteGroupGovernanceStore } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteGroupGovernanceStore.js'
import { createQqGroupGovernanceEngine } from '../../plugins/channel-qq/qqGroupGovernanceEngine.js'

const startAt = Date.parse('2026-12-04T02:00:00.000Z')
const groupId = '10001'
const senderId = '20002'
const ownerUserId = '20001'
const baseRule: GroupGovernanceRule = {
  groupId, enabled: true, dryRun: true, joinVerificationEnabled: true, joinTimeoutSeconds: 30,
  burstEnabled: true, burstMaxMessages: 3, burstWindowSeconds: 5, adGuardEnabled: true, adKeywords: ['  Promo  ', '   '],
  actionMode: 'warn', muteDurationSeconds: 600,
}

function fixture(t: TestContext, rules: readonly GroupGovernanceRule[] = [baseRule], enabled = true) {
  let settings: GroupGovernanceSettings = { enabled, rules }
  const messages: string[] = []
  const actions: Array<readonly [action: string, seconds: number | undefined]> = []
  const notices: JarvisEvent[] = []
  const timeouts: GroupGovernanceAuditEvent[] = []
  const eventBus = createJarvisEventBus({
    initialRules: [{ id: 'owner-alerts', categories: ['device_alert'], action: 'notify_owner' }],
    onNotifyOwner(event) { notices.push(event) },
  })
  const engine = createQqGroupGovernanceEngine({
    agentId: 'jarvis', ownerUserId, eventBus, getSettings: () => settings, generateCode: () => 4321,
    onTimeout(event) { timeouts.push(event) },
  })
  t.after(() => engine.close())

  async function sendGroupText(text: string) { messages.push(text) }
  function memberJoin(overrides: Partial<QqGroupJoinEventInput> = {}) {
    return engine.handleMemberJoin({ groupId, userId: senderId, userName: 'Member', occurredAt: Date.now(), sendGroupText, ...overrides })
  }
  function message(overrides: Partial<QqGroupMessageGovernanceInput> = {}) {
    return engine.handleGroupMessage({ groupId, senderId, senderName: 'Member', occurredAt: Date.now(), isOwner: false, text: 'hello',
      sendGroupText, async moderateMessage(action, seconds) { actions.push([action, seconds]) }, ...overrides })
  }
  return { engine, memberJoin, message, messages, actions, notices, timeouts, updateSettings(next: GroupGovernanceSettings) {
    settings = next
    engine.refreshSettings()
  } }
}

function trackTimers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: startAt })
  const schedule = globalThis.setTimeout
  const cancel = globalThis.clearTimeout
  const active = new Set<NodeJS.Timeout>()
  let unrefCount = 0
  const scheduled = t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
    const timer = schedule(() => { active.delete(timer); callback() }, delay)
    const unref = timer.unref.bind(timer)
    timer.unref = () => { unrefCount++; return unref() }
    active.add(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', (timer: NodeJS.Timeout) => { active.delete(timer); cancel(timer) })
  return { active, scheduled: () => scheduled.mock.callCount(), unrefed: () => unrefCount, tick: (ms: number) => t.mock.timers.tick(ms) }
}

test('governance isolates voice concurrency and minute tokens per engine instance', async () => {
  const rule = { ...baseRule, dryRun: false }
  const firstWaiting: Array<() => void> = []
  const secondWaiting: Array<() => void> = []
  let firstCalls = 0
  let secondCalls = 0
  const settings = { enabled: true, rules: [rule] }
  const makeOptions = (onCall: (resolve: () => void) => void) => ({
    agentId: 'jarvis', ownerUserId, getSettings: () => settings, generateCode: () => 4321,
    eventBus: createJarvisEventBus({}),
    voiceRenderer: {
      async render() {
        await new Promise<void>(resolve => { onCall(resolve) })
        return { text: '模型提示 4321', renderedByModel: true }
      },
    },
  })
  const first = createQqGroupGovernanceEngine(makeOptions(resolve => { firstCalls++; firstWaiting.push(resolve) }))
  const second = createQqGroupGovernanceEngine(makeOptions(resolve => { secondCalls++; secondWaiting.push(resolve) }))
  const firstSent: string[] = []
  const secondSent: string[] = []
  const join = (engine: typeof first, sent: string[], userId: string) => engine.handleMemberJoin({
    groupId, userId, occurredAt: startAt, async sendGroupText(text) { sent.push(text) },
  })
  try {
    // First engine hits its own concurrency cap of 2 and falls back locally
    const f1 = join(first, firstSent, 'f-1')
    const f2 = join(first, firstSent, 'f-2')
    await join(first, firstSent, 'f-3')
    assert.equal(firstCalls, 2)
    assert.match(firstSent[0]!, /欢迎入群/u)
    // Second engine has an independent concurrency cap of 2 and is unaffected by the first
    const s1 = join(second, secondSent, 's-1')
    const s2 = join(second, secondSent, 's-2')
    await join(second, secondSent, 's-3')
    assert.equal(secondCalls, 2)
    assert.match(secondSent[0]!, /欢迎入群/u)
    firstWaiting.splice(0).forEach(resolve => resolve())
    secondWaiting.splice(0).forEach(resolve => resolve())
    await Promise.all([f1, f2, s1, s2])
    // Exhaust first engine's 10-token minute bucket
    for (let index = 0; index < 8; index++) {
      const pending = join(first, firstSent, `f-next-${index}`)
      firstWaiting.shift()?.()
      await pending
    }
    assert.equal(firstCalls, 10)
    await join(first, firstSent, 'f-over-budget')
    assert.match(firstSent.at(-1)!, /欢迎入群/u)
    assert.equal(firstCalls, 10)
    // Second engine still retains its own remaining 8 tokens
    for (let index = 0; index < 8; index++) {
      const pending = join(second, secondSent, `s-next-${index}`)
      secondWaiting.shift()?.()
      await pending
    }
    assert.equal(secondCalls, 10)
    await join(second, secondSent, 's-over-budget')
    assert.match(secondSent.at(-1)!, /欢迎入群/u)
    assert.equal(secondCalls, 10)
  } finally {
    first.close()
    second.close()
  }
})

test('policy uses only opted-in group rules and accepts standalone verification codes', () => {
  const settings = { enabled: true, rules: [baseRule, { ...baseRule, groupId: 'disabled', enabled: false }] }
  assert.equal(findEnabledGovernanceRule(settings, groupId), baseRule)
  assert.equal(findEnabledGovernanceRule(settings, 'disabled'), undefined)
  assert.equal(findEnabledGovernanceRule(settings, 'missing'), undefined)
  assert.equal(findEnabledGovernanceRule({ ...settings, enabled: false }, groupId), undefined)
  assert.equal(normalizeGovernanceCode('  0042\n'), '0042')
  assert.equal(normalizeGovernanceCode(' Ab12 '), 'AB12')
  assert.equal(normalizeGovernanceCode('buy now 4321'), '')
  assert.equal(normalizeGovernanceCode('43 21'), '')

  const input = { rule: baseRule, senderId, text: ' aB12 ', hasPendingChallenge: true, expectedCode: 'Ab12',
    recentTimestamps: [startAt, startAt, startAt], now: startAt, isOwner: false }
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, isOwner: true, text: 'promo' }), { kind: 'allow' })
  assert.deepEqual(evaluateGroupMessageGovernance(input), { kind: 'verify_passed', shortCircuitLlm: true })
  // Pending joiners cannot bypass burst_flood or ad_guard
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, text: 'promo' }), {
    kind: 'violation', trigger: 'burst_flood', detail: 'At least 3 messages in 5 seconds', shortCircuitLlm: false,
  })
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, text: 'promo', recentTimestamps: [startAt] }), {
    kind: 'violation', trigger: 'ad_guard', matchedKeyword: 'Promo', detail: 'Matched a configured advertising keyword', shortCircuitLlm: false,
  })
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, text: '', expectedCode: '', recentTimestamps: [startAt] }), { kind: 'verify_pending', shortCircuitLlm: false })
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, text: '1234', recentTimestamps: [startAt], rule: { ...baseRule, dryRun: false } }),
    { kind: 'verify_pending', shortCircuitLlm: true })
})

test('policy prunes timestamps and detects burst and case-insensitive advertising at the configured thresholds', () => {
  const recentTimestamps = [startAt - 5_001, startAt - 5000, startAt - 1, startAt]
  assert.deepEqual(pruneBurstTimestamps([...recentTimestamps, startAt + 1], 5000, startAt), recentTimestamps.slice(1))
  assert.equal(matchesAdKeyword('  A pRoMoTiOn  ', ['  ', ' Promo ']), 'Promo')
  assert.equal(matchesAdKeyword('anything', [' ', '']), undefined)
  const input = { rule: baseRule, senderId, text: 'PROMO', hasPendingChallenge: false, recentTimestamps, now: startAt, isOwner: false }
  assert.deepEqual(evaluateGroupMessageGovernance(input), {
    kind: 'violation', trigger: 'burst_flood', detail: 'At least 3 messages in 5 seconds', shortCircuitLlm: false,
  })
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, recentTimestamps: recentTimestamps.slice(0, 3) }), {
    kind: 'violation', trigger: 'ad_guard', matchedKeyword: 'Promo', detail: 'Matched a configured advertising keyword', shortCircuitLlm: false,
  })
  assert.deepEqual(evaluateGroupMessageGovernance({ ...input, text: 'hello', now: startAt + 5001 }), { kind: 'allow' })
})

test('exact and restricted regex advertising keywords work with a verification-safe whitelist', () => {
  assert.equal(matchesAdKeyword('promo code', ['exact:promo']), undefined)
  assert.equal(matchesAdKeyword(' PROMO ', ['exact:promo']), 'exact:promo')
  assert.equal(matchesAdKeyword('deal 042!', ['regex:deal [0-9]{3}!']), 'regex:deal [0-9]{3}!')
  assert.equal(matchesAdKeyword('aaaa!', ['regex:^(a+)+$']), undefined)
  assert.equal(matchesAdKeyword('aaabbb', ['regex:a{1,4}b{1,4}']), undefined)
  const pending = { rule: { ...baseRule, dryRun: false, whitelistUserIds: [senderId] }, senderId,
    text: 'promo', hasPendingChallenge: true, expectedCode: '4321', recentTimestamps: [startAt, startAt, startAt],
    now: startAt, isOwner: false }
  assert.deepEqual(evaluateGroupMessageGovernance(pending), { kind: 'verify_pending', shortCircuitLlm: true })
  assert.equal(evaluateGroupMessageGovernance({ ...pending, text: '4321' }).kind, 'verify_passed')
  assert.equal(evaluateGroupMessageGovernance({ ...pending, hasPendingChallenge: false }).kind, 'allow')
})

test('SQLite restores timed verifications and scopes audit and atomic resolution to the active binding', async t => {
  const timers = trackTimers(t)
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  applyUnifiedSqliteMigrations(db, startAt)
  const persistence = createSqliteGroupGovernanceStore(db)
  const a = { accountId: '100', agentId: 'secondary', ownerUserId, bindingId: 'binding-a' }
  const b = { accountId: '200', agentId: 'jarvis', ownerUserId, bindingId: 'binding-b' }
  const rules = [baseRule, { ...baseRule, groupId: 'other' }]
  let active = [a, b]
  const options = {
    agentId: 'jarvis', ownerUserId, persistence, resolveBindings: () => active,
    getSettings: () => ({ enabled: true, rules }), generateCode: () => '4321',
    eventBus: createJarvisEventBus({}),
  }
  const first = createQqGroupGovernanceEngine(options)
  const join = { groupId, userId: senderId, occurredAt: startAt, async sendGroupText() {} }
  assert.equal((await first.handleMemberJoin(join)).handled, false)
  assert.equal((await first.handleMemberJoin({ ...join, binding: a })).handled, true)
  assert.equal((await first.handleMemberJoin({ ...join, binding: b })).handled, true)
  assert.equal((await first.handleMemberJoin({ ...join, groupId: 'other', binding: a })).handled, true)
  const [one, two] = first.getStatus(groupId).pendingVerifications!
  assert.ok(one && two)
  assert.notEqual(one.challengeId, two.challengeId)
  assert.ok(first.getStatus(groupId).events.every(event => event.groupId === groupId))
  assert.equal(JSON.stringify(first.getStatus()).includes('4321'), false)
  first.close()
  assert.equal(timers.active.size, 0)

  const recovered = createQqGroupGovernanceEngine(options)
  const duplicateWorker = createQqGroupGovernanceEngine(options)
  t.after(() => { recovered.close(); duplicateWorker.close() })
  assert.equal(recovered.getStatus(groupId).pendingVerifications?.length, 2)
  assert.equal(recovered.resolveChallenge({ ...one, action: 'allow' }), true)
  assert.equal(duplicateWorker.resolveChallenge({ ...one, action: 'cancel' }), false)
  assert.equal(recovered.getStatus(groupId).events.filter(event => event.outcome === 'allowed').length, 1)
  active = [a]
  recovered.refreshSettings()
  assert.equal(recovered.resolveChallenge({ ...two, action: 'allow' }), false)
  active = [a, b]
  recovered.refreshSettings()
  assert.equal(recovered.getStatus(groupId).pendingVerifications?.length, 0)
  timers.tick(30_000)
  assert.equal(recovered.getStatus('other').events.filter(event => event.trigger === 'join_timeout').length, 1)
  timers.tick(31 * 24 * 60 * 60 * 1000)
  assert.deepEqual(recovered.getStatus(groupId).events, [])
})

test('reconciliation physically clears a challenge from a binding detached while the engine was stopped', async t => {
  trackTimers(t)
  const db = openUnifiedSqliteDatabase({ filename: ':memory:' })
  t.after(() => db.close())
  applyUnifiedSqliteMigrations(db, startAt)
  const persistence = createSqliteGroupGovernanceStore(db)
  const binding = { accountId: '100', agentId: 'jarvis', ownerUserId, bindingId: 'old' }
  let bound = true
  const options = {
    agentId: 'jarvis', ownerUserId, persistence, resolveBindings: () => bound ? [binding] : [],
    getSettings: () => settings, eventBus: createJarvisEventBus({}),
  }
  const settings = { enabled: true, rules: [baseRule] }
  const first = createQqGroupGovernanceEngine(options)
  assert.equal((await first.handleMemberJoin({ groupId, userId: senderId, occurredAt: startAt,
    binding, async sendGroupText() {} })).handled, true)
  first.close()
  bound = false
  const restarted = createQqGroupGovernanceEngine(options)
  t.after(() => restarted.close())
  restarted.refreshSettings()
  assert.deepEqual(persistence.listPending(binding, groupId), [])
  assert.equal(persistence.listAudit(binding, groupId, startAt)[0]?.outcome, 'cancelled')
  bound = true
  restarted.refreshSettings()
  assert.deepEqual(restarted.getStatus(groupId).pendingVerifications, [])
})

test('disabled settings, unconfigured groups, and the verified Owner have no timer or moderation activity', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [baseRule, { ...baseRule, groupId: 'disabled', enabled: false }], false)
  const ignored = { handled: false, shortCircuitLlm: false }
  assert.deepEqual(await f.memberJoin(), { handled: false })
  assert.deepEqual(await f.message({ text: 'Promo' }), ignored)
  assert.equal(f.engine.handleMemberLeave(groupId, senderId, startAt), false)
  f.updateSettings({ enabled: true, rules: [{ ...baseRule, dryRun: false }, { ...baseRule, groupId: 'disabled', enabled: false }] })
  for (const id of ['disabled', 'unknown']) {
    assert.deepEqual(await f.memberJoin({ groupId: id }), { handled: false })
    assert.deepEqual(await f.message({ groupId: id, text: 'Promo' }), ignored)
  }
  assert.deepEqual(await f.memberJoin({ userId: ownerUserId }), { handled: false })
  for (let count = 0; count < 6; count++) {
    assert.deepEqual(await f.message({ senderId: ownerUserId, text: 'Promo', isOwner: false }), ignored)
    assert.deepEqual(await f.message({ isOwner: true, text: 'Promo' }), ignored)
  }
  assert.equal(timers.scheduled(), 0)
  assert.deepEqual(f.engine.getStatus().events, [])
  assert.deepEqual(f.messages, [])
  assert.deepEqual(f.actions, [])
})

test('a matching reply verifies the joining member and cancels the unrefed timer', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [{ ...baseRule, dryRun: false }])
  assert.deepEqual(await f.memberJoin(), { handled: true, dryRun: false, code: '4321' })
  assert.deepEqual(await f.memberJoin(), { handled: false })
  assert.equal(timers.active.size, 1)
  assert.equal(timers.unrefed(), 1)
  assert.equal(f.engine.getStatus().groups[0]?.pendingVerifications, 1)
  assert.match(f.messages[0] ?? '', /30 秒内回复验证码 4321/u)
  assert.equal((await f.message({ text: 'hello 4321' })).shortCircuitLlm, true)
  assert.equal(f.messages.length, 1)
  // Advertising during pending verification is still moderated (not bypassed)
  const pendingAd = await f.message({ text: 'promo 4321' })
  assert.equal(pendingAd.trigger, 'ad_guard')
  assert.equal(pendingAd.shortCircuitLlm, true)
  assert.equal(f.messages.length, 2)
  assert.deepEqual(await f.message({ text: ' 4321 ' }), {
    handled: true, shortCircuitLlm: true, trigger: 'join_verified', outcome: 'verified',
  })
  assert.equal(timers.active.size, 0)
  assert.equal(f.engine.getStatus().groups[0]?.pendingVerifications, 0)
  assert.equal(f.engine.getStatus().groups[0]?.recentTriggerCount, 3)
  assert.equal(f.messages[2], '入群验证通过。')
  timers.tick(30_000)
  assert.deepEqual(f.engine.getStatus().events.map(event => [event.trigger, event.outcome, event.dryRun]), [
    ['join_verified', 'verified', false], ['ad_guard', 'warned', false], ['join_challenge', 'prompted', false],
  ])
  assert.ok(f.engine.getStatus().events.every(event => !event.detail.includes('4321') && !Object.hasOwn(event, 'code')))
  assert.deepEqual(f.notices, [])
})

test('dry-run verification observes the challenge and reply without posting in the group', async t => {
  const timers = trackTimers(t)
  const f = fixture(t)
  assert.deepEqual(await f.memberJoin(), { handled: true, code: '4321', dryRun: true })
  assert.equal((await f.message({ text: 'wrong' })).shortCircuitLlm, false)
  assert.deepEqual(await f.message({ text: '4321' }), {
    handled: true, shortCircuitLlm: false, trigger: 'join_verified', outcome: 'verified',
  })
  assert.deepEqual(f.engine.getStatus().events.map(event => [event.trigger, event.outcome, event.dryRun]), [
    ['join_verified', 'verified', true], ['join_challenge', 'dry_run', true],
  ])
  assert.deepEqual(f.messages, [])
  assert.equal(timers.active.size, 0)
})

test('join timeout flags enforce-mode cases to the Owner and dry-run cases only to audit', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [baseRule, { ...baseRule, groupId: '10002', dryRun: false }])
  await f.memberJoin()
  await f.memberJoin({ groupId: '10002' })
  assert.equal(timers.active.size, 2)
  timers.tick(30_000)
  assert.equal(timers.active.size, 0)
  const status = f.engine.getStatus()
  assert.deepEqual(status.groups.map(group => group.pendingVerifications), [0, 0])
  assert.deepEqual(status.events.filter(event => event.trigger === 'join_timeout').map(event => [event.groupId, event.outcome, event.occurredAt]), [
    ['10002', 'timeout_flagged', startAt + 30_000], [groupId, 'dry_run', startAt + 30_000],
  ])
  assert.equal(f.timeouts.length, 1)
  assert.equal(f.timeouts[0]?.groupId, '10002')
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0]?.category, 'device_alert')
  assert.equal(f.notices[0]?.trustDomain, 'owner')
  assert.equal(f.notices[0]?.scope?.scopeId, `qq:${ownerUserId}`)
  assert.deepEqual(f.notices[0]?.payload, { groupId: '10002', userId: senderId, trigger: 'join_timeout', outcome: 'timeout_flagged' })
  assert.equal(f.messages.length, 1)
  assert.deepEqual(f.actions, [])
})

test('leave, settings changes, unconfirmed prompts, and close remove pending timers', async t => {
  const timers = trackTimers(t)
  const f = fixture(t)
  await f.memberJoin()
  assert.equal(f.engine.handleMemberLeave(groupId, senderId, startAt - 1), false)
  assert.equal(f.engine.handleMemberLeave(groupId, senderId, startAt), true)
  assert.equal(f.engine.handleMemberLeave(groupId, senderId, startAt), false)
  assert.equal(timers.active.size, 0)

  await f.memberJoin()
  f.updateSettings({ enabled: true, rules: [{ ...baseRule, dryRun: false }] })
  assert.equal(timers.active.size, 0)
  assert.equal((await f.message({ text: '4321' })).shortCircuitLlm, false)
  await f.memberJoin({ async sendGroupText() { return { state: 'failed', code: 'rejected' } } })
  assert.equal(timers.active.size, 0)
  assert.equal(f.engine.getStatus().events[0]?.outcome, 'error')

  await f.memberJoin()
  f.updateSettings({ enabled: false, rules: [baseRule] })
  assert.equal(timers.active.size, 0)
  f.updateSettings({ enabled: true, rules: [baseRule] })
  await f.memberJoin()
  await f.memberJoin({ userId: 'other' })
  assert.equal(timers.active.size, 2)
  f.engine.close()
  assert.equal(timers.active.size, 0)
  assert.deepEqual(await f.memberJoin(), { handled: false })
  timers.tick(30_000)
  assert.equal(f.engine.getStatus().groups[0]?.pendingVerifications, 0)
  assert.deepEqual(f.engine.getStatus().events, [])
  assert.deepEqual(f.timeouts, [])
  assert.deepEqual(f.notices, [])
})

test('dry-run floods and ads record audits while preserving normal message routing', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [{ ...baseRule, actionMode: 'kick' }])
  assert.equal((await f.message()).handled, false)
  assert.equal((await f.message()).handled, false)
  assert.deepEqual(await f.message(), { handled: true, shortCircuitLlm: false, trigger: 'burst_flood', outcome: 'dry_run' })
  assert.deepEqual(await f.message({ senderId: 'another', text: 'a pROMO offer' }),
    { handled: true, shortCircuitLlm: false, trigger: 'ad_guard', outcome: 'dry_run' })
  assert.ok(f.engine.getStatus().events.every(event => event.dryRun && event.outcome === 'dry_run'))
  assert.equal(timers.scheduled(), 0)
  assert.deepEqual(f.actions, [])
  assert.deepEqual(f.messages, [])
  assert.deepEqual(f.notices, [])
})

test('warning mode short-circuits violations and rate limits group warnings per member', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [{ ...baseRule, dryRun: false }])
  await f.message()
  await f.message()
  assert.deepEqual(await f.message(), { handled: true, shortCircuitLlm: true, trigger: 'burst_flood', outcome: 'warned' })
  timers.tick(29_999)
  assert.deepEqual(await f.message({ text: 'promo' }), { handled: true, shortCircuitLlm: true, trigger: 'ad_guard', outcome: 'warned' })
  assert.equal(f.messages.length, 1)
  assert.match(f.engine.getStatus().events[0]?.detail ?? '', /suppressed/u)
  await f.message({ senderId: 'other', text: 'promo' })
  assert.equal(f.messages.length, 2)
  timers.tick(1)
  assert.equal((await f.message({ text: 'promo' })).shortCircuitLlm, true)
  assert.equal(f.messages.length, 3)
  assert.deepEqual(f.actions, [])
  assert.equal(timers.scheduled(), 0)
})

test('mute confirms actions, kick escalates to the Owner, and failures are audited', async t => {
  trackTimers(t)
  const f = fixture(t, [{ ...baseRule, dryRun: false, actionMode: 'mute' }, { ...baseRule, groupId: '10002', dryRun: false, actionMode: 'kick' }])
  await f.message()
  await f.message()
  assert.deepEqual(await f.message(), { handled: true, shortCircuitLlm: true, trigger: 'burst_flood', outcome: 'muted' })
  assert.deepEqual(f.actions, [['mute', 600]])
  assert.deepEqual(await f.message({ senderId: 'advertiser', text: 'promo' }), {
    handled: true, shortCircuitLlm: true, trigger: 'ad_guard', outcome: 'recalled_and_muted',
  })
  assert.deepEqual(f.actions.slice(1), [['mute', 600], ['recall', undefined]])
  assert.deepEqual(await f.message({ groupId: '10002', text: 'promo' }), {
    handled: true, shortCircuitLlm: true, trigger: 'ad_guard', outcome: 'recalled_and_muted',
  })
  assert.deepEqual(f.actions.slice(3), [['mute', 600], ['recall', undefined]])
  assert.equal(f.notices.length, 1)
  assert.equal(f.notices[0]?.severity, 'critical')
  assert.equal(f.notices[0]?.payload.groupId, '10002')

  const failed = await f.message({ senderId: 'failed', text: 'promo', async moderateMessage(action) {
    if (action === 'mute') throw new Error('private-adapter-error')
    return { state: 'unknown' }
  } })
  assert.deepEqual(failed, { handled: true, shortCircuitLlm: true, trigger: 'ad_guard', outcome: 'error' })
  assert.match(f.engine.getStatus().events[0]?.detail ?? '', /Mute unconfirmed/u)
  assert.doesNotMatch(JSON.stringify(f.engine.getStatus()), /private-adapter-error/u)
  assert.deepEqual(f.messages, [])
})

test('a live switch to dry run revokes recall and escalation after an in-flight mute', async t => {
  const rule = { ...baseRule, dryRun: false, actionMode: 'kick' } as const
  const f = fixture(t, [rule])
  const actions: string[] = []
  const outcome = await f.message({ text: 'promo', async moderateMessage(action) {
    actions.push(action)
    f.updateSettings({ enabled: true, rules: [{ ...rule, dryRun: true }] })
    return { state: 'confirmed' }
  } })
  assert.equal(outcome.outcome, 'muted')
  assert.deepEqual(actions, ['mute'])
  assert.deepEqual(f.notices, [])
  assert.deepEqual(await f.message({ text: 'promo' }), {
    handled: true, shortCircuitLlm: false, trigger: 'ad_guard', outcome: 'dry_run',
  })
  assert.deepEqual(f.actions, [])
})

test('challenge capacity, audit retention, and per-group burst users are bounded', async t => {
  const timers = trackTimers(t)
  const f = fixture(t, [baseRule, { ...baseRule, groupId: '10002' }])
  for (let user = 0; user < 501; user++) {
    const result = await f.memberJoin({ groupId: user % 2 ? '10002' : groupId, userId: `join-${user}`, occurredAt: startAt + user })
    assert.equal(result.handled, user < 500)
  }
  assert.equal(timers.active.size, 500)
  assert.equal(timers.unrefed(), 500)
  const status = f.engine.getStatus()
  assert.deepEqual(status.groups.map(group => group.pendingVerifications), [250, 250])
  assert.deepEqual(status.groups.map(group => group.recentTriggerCount), [50, 50])
  assert.equal(status.events.length, 100)
  assert.equal(status.events[0]?.userId, 'join-500')
  assert.equal(status.events.at(-1)?.userId, 'join-401')

  await f.message()
  await f.message()
  for (let user = 0; user < 256; user++) await f.message({ senderId: `burst-${user}` })
  assert.equal((await f.message()).handled, false)
  assert.equal((await f.message({ groupId: '10002' })).handled, false)
  assert.equal((await f.message()).handled, false)
  assert.equal((await f.message()).trigger, 'burst_flood')
  f.engine.close()
  assert.equal(timers.active.size, 0)
})

test('OneBot verifies an ad source and applies a rule-authorized mute before recalling it', { timeout: 10_000 }, async t => {
  const rule = { ...baseRule, dryRun: false, actionMode: 'mute' } as const
  const f = fixture(t, [rule])
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const account = { platform: 'qq', namespace: 'global', id: '20003' }
  const message = { self_id: account.id, message_type: 'group', group_id: groupId, user_id: senderId, time: startAt / 1000,
    message_id: 37, sender: { user_id: senderId }, message: [{ type: 'text', data: { text: 'promo' } }] }
  const effects: { action: string; params: unknown }[] = []
  let recalled = false
  const connection = once(server, 'connection') as Promise<[WebSocket]>
  server.on('connection', peer => peer.on('message', frame => {
    const { action, params, echo } = JSON.parse(String(frame))
    if (action === 'get_msg' && recalled) {
      peer.send(JSON.stringify({ echo, status: 'failed', retcode: 100 }))
      return
    }
    let data: unknown
    if (action === 'get_login_info') data = { user_id: account.id, nickname: 'Bot' }
    if (action === 'get_group_member_info') data = { group_id: groupId, user_id: params.user_id,
      role: String(params.user_id) === account.id ? 'admin' : 'member' }
    if (action === 'get_msg') data = message
    if (action === 'set_group_ban' || action === 'delete_msg') effects.push({ action, params })
    if (action === 'delete_msg') recalled = true
    peer.send(JSON.stringify({ echo, status: 'ok', retcode: 0, data }))
  }))

  let governanceActive = false
  const adapter = createOneBotConnection({ connection: { id: 'test-qq', account }, url: `ws://127.0.0.1:${address.port}`,
    allowsGovernanceMute: (source, seconds) => governanceActive && source.conversation.id === groupId && seconds === rule.muteDurationSeconds,
    onDisconnect() {}, onReconnect() {}, onError() {}, onEventError() {},
  })
  t.after(async () => {
    adapter.stop()
    for (const peer of server.clients) peer.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  let receive!: (value: IncomingMessage) => void
  const incoming = new Promise<IncomingMessage>(resolve => { receive = resolve })
  await adapter.start(async event => { if (event.kind === 'message') receive(event.message) })
  const [peer] = await connection
  peer.send(JSON.stringify({ ...message, post_type: 'message' }))
  const source = await incoming
  const guard = { signal: new AbortController().signal, isCurrent: () => true, async ensureCurrent() {} }
  assert.deepEqual(await adapter.moderateMessage!(source, 'mute', guard, 600), { state: 'failed', code: 'moderation_scope_invalid' })
  governanceActive = true
  const outcome = await f.message({ text: source.text, occurredAt: source.occurredAt,
    moderateMessage: (action, seconds) => adapter.moderateMessage!(source, action, guard, seconds),
  })
  assert.equal(outcome.outcome, 'recalled_and_muted')
  assert.deepEqual(effects, [
    { action: 'set_group_ban', params: { group_id: groupId, user_id: senderId, duration: 600 } },
    { action: 'delete_msg', params: { message_id: '37' } },
  ])
})

test('the authenticated governance status route returns live availability, rules, and events', async t => {
  const f = fixture(t)
  await f.memberJoin()
  const frontendDir = await mkdtemp(join(tmpdir(), 'shiloh-governance-console-'))
  const auth: AgentConsoleAuthPort = {
    async state() { return { hasUser: true, username: 'owner', tokenWorks: true, via: 'token' } },
    async authenticate(credentials) {
      if (credentials.token === 'console-governance-test') return { id: ownerUserId, username: 'owner', via: 'token' }
    },
    async run() { return {} },
    async authorize() { return 'allowed' },
    isCurrent() { return true },
  }
  const authority = new AbortController()
  const consoleHost = createStandaloneAgentConsole({ frontendDir, port: 0, auth,
    authority: { signal: authority.signal, isCurrent: () => !authority.signal.aborted },
    bindings: { list: () => [], resolve: () => undefined }, allowsResponse: () => true,
    services: createStandalonePhase9ConsoleServices({
      getGovernanceStatus: groupId => f.engine.getStatus(groupId),
      resolveGovernanceChallenge: input => f.engine.resolveChallenge(input),
    }),
  })
  t.after(async () => { await consoleHost.close(); await rm(frontendDir, { recursive: true, force: true }) })
  await writeFile(join(frontendDir, 'index.html'), '<!doctype html><title>Shiloh</title>')
  const address = await consoleHost.listen()
  const base = `http://${address.address}:${address.port}/api/jarvis/governance`
  const url = `${base}/status`
  assert.equal((await fetch(url)).status, 401)
  const response = await fetch(url, { headers: { 'x-console-token': 'console-governance-test' } })
  assert.equal(response.status, 200)
  const status = await response.json() as GroupGovernanceStatusSnapshot & { readonly available: boolean }
  assert.deepEqual(status, { available: true, ...f.engine.getStatus() })
  assert.equal(status.enabled, true)
  assert.equal(status.groups[0]?.pendingVerifications, 1)
  assert.equal(status.events[0]?.trigger, 'join_challenge')
  const challengeId = status.pendingVerifications?.[0]?.challengeId
  assert.ok(challengeId)
  const body = JSON.stringify({ groupId, userId: senderId, challengeId, action: 'cancel' })
  const headers = { 'content-type': 'application/json', 'x-console-token': 'console-governance-test' }
  assert.equal((await fetch(`${base}/challenges/resolve`, { method: 'POST', body })).status, 401)
  const resolution = await fetch(`${base}/challenges/resolve`, { method: 'POST', headers, body })
  assert.equal(resolution.status, 200)
  assert.equal((await fetch(`${base}/challenges/resolve`, { method: 'POST', headers, body })).status, 404)
  const otherGroup = await fetch(`${url}?groupId=elsewhere`, { headers })
  assert.deepEqual((await otherGroup.json() as GroupGovernanceStatusSnapshot).events, [])
  assert.equal(f.engine.getStatus().events[0]?.outcome, 'cancelled')
})

test('governance sources have no Redis or polling and Core has no legacy group-control tick', async () => {
  const sources = await Promise.all([
    readFile('plugins/channel-qq/modules/qqChannel/domain/qqGroupGovernancePolicy.ts', 'utf8'),
    readFile('plugins/channel-qq/qqGroupGovernanceEngine.ts', 'utf8'),
  ])
  for (const source of sources) assert.doesNotMatch(source, /redis|\b(?:scanIterator|setInterval)\b/iu)
  assert.doesNotMatch(await readFile('apps/server/core/agentRuntime.ts', 'utf8'), /group_control_tick/u)
  assert.doesNotMatch(await readFile('apps/server/modules/groupAdmin/infrastructure/agentGroupControl.ts', 'utf8'), /scanIterator/u)
})
