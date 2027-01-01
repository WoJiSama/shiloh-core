import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import type { JarvisEventInput } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { MobilePushPayload } from '../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { UnifiedScopeKey, UnifiedStoragePort } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createJarvisOwnerBridge } from '../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { createProactiveScheduler } from '../../packages/core/control-plane/events/infrastructure/proactiveScheduler.js'
import { createMobilePushRouter } from '../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const agentId = 'shiloh'
const ownerUserId = 'owner-qq'
const webScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:default' }
const qqScope: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'private', scopeId: `qq:${ownerUserId}` }
const timestamp = Date.UTC(2026, 11, 3, 4)
const now = () => timestamp
const alert = {
  id: 'disk-warning', category: 'ops_metric', severity: 'warn', source: 'server-ops',
  title: '磁盘空间不足', summary: '备份卷使用率已达 90%。', trustDomain: 'owner', agentId, dedupeKey: 'disk-usage',
} satisfies JarvisEventInput

function openStorage(t: TestContext): UnifiedStoragePort {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: timestamp })
  t.after(() => storage.close())
  return storage
}

async function createReminder(storage: UnifiedStoragePort, payloadJson: string, title = '检查备份') {
  const { record } = await storage.commitments.create({
    agentId, trustDomain: 'owner', target: webScope, createdBy: ownerUserId,
    kind: 'reminder', riskTier: 'L1_SAFE_WRITE', title, payloadJson, scheduleAt: timestamp, now: timestamp,
  })
  return record
}

test('Owner events reach QQ and mobile targets and write one Web timeline entry per event', async t => {
  const storage = openStorage(t)
  const signal = new AbortController().signal
  const qqTexts: string[] = []
  const pushPayloads: MobilePushPayload[] = []
  const pushRouter = createMobilePushRouter({
    now,
    providers: [
      {
        channel: 'webhook', targetId: 'owner-phone', async send(payload, options) {
          assert.equal(options?.signal, signal)
          pushPayloads.push(payload)
          return { ok: true }
        },
      },
      { channel: 'webhook', targetId: 'owner-tablet', async send() { return { ok: false } } },
    ],
  })
  const bridge = createJarvisOwnerBridge({
    storage, agentId, ownerUserId, now, getPushRouter: () => pushRouter,
    async sendQqOwnerText(text, receivedSignal) {
      assert.equal(receivedSignal, signal)
      qqTexts.push(text)
    },
  })
  const { event } = await createJarvisEventBus({ now }).publish({ ...alert, payload: { internal: 'metadata' } })
  assert.deepEqual(await bridge.deliverOwnerEvent(event, signal), {
    deliveredChannels: ['webhook:owner-phone', 'qq_owner'], failedChannels: ['webhook:owner-tablet'], externalConfigured: true, recordedInTimeline: true,
  })
  assert.deepEqual(await bridge.deliverOwnerEvent(event, signal), {
    deliveredChannels: ['webhook:owner-phone', 'qq_owner'], failedChannels: ['webhook:owner-tablet'], externalConfigured: true, recordedInTimeline: true,
  })

  const text = `[警告] ${alert.title}\n${alert.summary}`
  assert.deepEqual(qqTexts, [text])
  assert.deepEqual(pushPayloads, [{
    title: alert.title, body: alert.summary, severity: alert.severity, category: alert.category,
    deepLink: '/#/jarvis', dedupeKey: alert.dedupeKey, occurredAt: timestamp,
  }])
  const timeline = await storage.working.listRecentMessages(webScope)
  assert.deepEqual(timeline.map(entry => [entry.role, entry.text, entry.platformMessageId]), [
    ['assistant', text, `jarvis-event:${alert.id}`],
  ])
})

test('empty event titles and missing persona resolvers use Hespera on Web and mobile', async t => {
  const storage = openStorage(t)
  const titles: string[] = []
  const push = createMobilePushRouter({ now, providers: [
    { channel: 'ntfy', targetId: 'owner', async send(payload) { titles.push(payload.title); return { ok: true } } },
  ] })
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, getPushRouter: () => push })
  const { event } = await createJarvisEventBus({ now }).publish(alert)
  await bridge.deliverOwnerEvent({ ...event, title: '   ' })
  const [entry] = await storage.working.listRecentMessages(webScope)
  assert.equal(entry?.senderName, 'Hespera')
  assert.match(entry!.text, /Hespera 通知/u)
  assert.deepEqual(titles, ['Hespera 通知'])
})

test('a throwing QQ sender leaves mobile delivery and the Web timeline available', async t => {
  const storage = openStorage(t)
  const pushRouter = createMobilePushRouter({ now, providers: [
    { channel: 'ntfy', targetId: 'owner', async send() { return { ok: true } } },
  ] })
  const bridge = createJarvisOwnerBridge({
    storage, agentId, ownerUserId, now, getPushRouter: () => pushRouter,
    sendQqOwnerText() { throw new Error('QQ unavailable') },
  })
  const { event } = await createJarvisEventBus({ now }).publish({ ...alert, summary: '🌙'.repeat(900) })
  assert.deepEqual(await bridge.deliverOwnerEvent(event), {
    deliveredChannels: ['ntfy:owner'], failedChannels: [], pendingChannels: ['qq_owner'],
    unknownChannels: ['qq_owner'], externalConfigured: true, recordedInTimeline: true,
  })
  const [entry] = await storage.working.listRecentMessages(webScope)
  assert.ok(entry)
  assert.ok(entry.text.length <= 1_200)
  assert.doesNotMatch(entry.text, /[\uD800-\uDFFF]/u)
})

test('the scheduler dispatches a quiet-hours event to the Owner at 07:00', async t => {
  const storage = openStorage(t)
  let currentTime = Date.UTC(2026, 11, 3, 17, 30) // 01:30 at UTC+8
  const clock = () => currentTime
  const wakeAt = Date.UTC(2026, 11, 3, 23)
  const quietHours = { sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }
  const qqTexts: string[] = []
  const pushPayloads: MobilePushPayload[] = []
  const pushRouter = createMobilePushRouter({ now: clock, quietHours, providers: [
    { channel: 'webhook', targetId: 'owner', async send(payload) { pushPayloads.push(payload); return { ok: true } } },
  ] })
  const bridge = createJarvisOwnerBridge({
    storage, agentId, ownerUserId, now: clock, getPushRouter: () => pushRouter,
    async sendQqOwnerText(text) { qqTexts.push(text); return true },
  })
  const eventBus = createJarvisEventBus({
    storage, now: clock, getQuietHours: () => quietHours,
    initialRules: [{ id: 'owner-notify', action: 'notify_owner' }],
    async onNotifyOwner(event) { await bridge.deliverOwnerEvent(event) },
  })
  const scheduler = createProactiveScheduler({
    storage, eventBus, agentId, leaseOwner: 'owner-bridge-test', now: clock, dispatchCommitment: bridge.dispatchScheduledCommitment,
  })

  const receipt = await eventBus.publish(alert)
  assert.equal(receipt.deferredForQuietHours, true)
  const [queued] = await storage.commitments.list({ agentId })
  assert.ok(queued)
  assert.equal(queued.scheduleAt, wakeAt)
  currentTime = wakeAt - 1
  assert.equal((await scheduler.tick()).claimedCount, 0)
  assert.deepEqual(qqTexts, [])
  assert.deepEqual(pushPayloads, [])
  assert.deepEqual(await storage.working.listRecentMessages(webScope), [])

  currentTime = wakeAt
  assert.equal((await scheduler.tick()).completedCount, 1)
  const text = `【日程提醒】${alert.title}\n${alert.summary}`
  assert.deepEqual(qqTexts, [text])
  assert.deepEqual(pushPayloads, [{
    title: alert.title, body: alert.summary, severity: alert.severity, category: alert.category,
    deepLink: '/#/jarvis', dedupeKey: `jarvis-commitment:${queued.id}:${wakeAt}`, occurredAt: receipt.event.occurredAt,
  }])
  const timeline = await storage.working.listRecentMessages(webScope)
  assert.deepEqual(timeline.map(entry => [entry.text, entry.platformMessageId, entry.createdAt]), [
    [text, `jarvis-commitment:${queued.id}:${wakeAt}`, wakeAt],
  ])
  const settled = await storage.commitments.get(queued.id)
  assert.equal(settled?.status, 'completed')
  assert.deepEqual(JSON.parse(settled?.resultJson ?? 'null'), {
    occurrenceAt: wakeAt,
    notification: {
      deliveredChannels: ['webhook:owner', 'qq_owner'], failedChannels: [], externalConfigured: true, recordedInTimeline: true,
    },
  })
})

test('quiet hours defer the same occurrence without spending an attempt, then advance a successful recurrence', async t => {
  const storage = openStorage(t)
  let at = Date.UTC(2026, 11, 3, 23, 30)
  const occurrenceAt = at
  const wakeAt = Date.UTC(2026, 11, 4, 7)
  let sends = 0
  const router = createMobilePushRouter({
    now: () => at, quietHours: { sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 0 },
    providers: [{ channel: 'ntfy', targetId: 'phone', async send() { sends++; return { ok: true } } }],
  })
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now: () => at, getPushRouter: () => router })
  const scheduler = createProactiveScheduler({
    storage, agentId, leaseOwner: 'quiet-test', now: () => at, dispatchCommitment: bridge.dispatchScheduledCommitment,
  })
  const { record } = await storage.commitments.create({
    agentId, trustDomain: 'owner', target: webScope, createdBy: ownerUserId, kind: 'recurring_task',
    riskTier: 'L1_SAFE_WRITE', title: 'Review tomorrow', payloadJson: '{}', cronExpr: '0 23 * * *',
    scheduleAt: at, now: at,
  })
  await scheduler.tick()
  const deferred = await storage.commitments.get(record.id)
  assert.equal(deferred?.attempts, 0)
  assert.equal(deferred?.scheduleAt, wakeAt)
  assert.equal(deferred?.occurrenceAt, occurrenceAt)
  const [entry] = await storage.working.listRecentMessages(webScope)
  assert.equal(JSON.parse(entry?.attachmentsJson ?? '').notification.deferredUntil, wakeAt)
  at = wakeAt
  await scheduler.tick()
  assert.equal(sends, 1)
  const advanced = await storage.commitments.get(record.id)
  assert.equal(advanced?.occurrenceAt, Date.UTC(2026, 11, 4, 23))
  const timeline = await storage.working.listRecentMessages(webScope)
  assert.deepEqual(timeline.map(message => message.id), [entry?.id])
  assert.equal(JSON.parse(timeline[0]?.attachmentsJson ?? '').notification.deferredUntil, undefined)
})

test('an event replay retains success and uncertain outcomes on the original timeline receipt', async t => {
  const storage = openStorage(t)
  let unknownSends = 0
  let goodSends = 0
  const router = createMobilePushRouter({ now, providers: [
    { channel: 'ntfy', targetId: 'phone', async send() { goodSends++; return { ok: true } } },
    { channel: 'ntfy', targetId: 'tablet', async send() { unknownSends++; throw new Error('timeout') } },
  ] })
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, getPushRouter: () => router })
  const { event } = await createJarvisEventBus({ now }).publish(alert)
  const first = await bridge.deliverOwnerEvent(event)
  const replay = await bridge.deliverOwnerEvent(event, undefined, true, ['ntfy:phone'])
  assert.deepEqual(replay, first)
  assert.deepEqual([goodSends, unknownSends], [1, 1])
})

test('scheduled reminders accept a note or malformed payload and can complete via Web alone', async t => {
  const storage = openStorage(t)
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, defaultWebSessionId: 'ops' })
  const reminder = await createReminder(storage, JSON.stringify({ title: '检查备份', note: '确认昨晚的快照。' }), '')
  const malformed = await createReminder(storage, '{invalid JSON', '检查磁盘')
  for (const record of [reminder, reminder, { ...reminder, scheduleAt: timestamp + 60_000 }, malformed]) {
    const outcome = await bridge.dispatchScheduledCommitment(record)
    assert.equal(outcome.status, 'completed')
    assert.deepEqual(JSON.parse(outcome.resultJson ?? 'null'), {
      occurrenceAt: record.scheduleAt,
      notification: {
        deliveredChannels: [], failedChannels: [], externalConfigured: false, recordedInTimeline: true,
      },
    })
  }
  const timeline = await storage.working.listRecentMessages({ ...webScope, scopeId: 'web:ops' })
  assert.deepEqual(timeline.map(entry => [entry.text, entry.platformMessageId]), [
    ['【日程提醒】检查备份\n确认昨晚的快照。', `jarvis-commitment:${reminder.id}:${timestamp}`],
    ['【日程提醒】检查备份\n确认昨晚的快照。', `jarvis-commitment:${reminder.id}:${timestamp + 60_000}`],
    ['【日程提醒】检查磁盘', `jarvis-commitment:${malformed.id}:${timestamp}`],
  ])
})

test('commitment outcome reflects the surviving channels when the push router and SQLite fail', async t => {
  const storage = openStorage(t)
  const record = await createReminder(storage, '')
  await storage.close()
  let qqAvailable = false
  const bridge = createJarvisOwnerBridge({
    storage, agentId, ownerUserId, now,
    getPushRouter() { throw new Error('Push configuration unavailable') },
    async sendQqOwnerText() { return qqAvailable },
  })
  const first = await bridge.dispatchScheduledCommitment(record)
  assert.equal(first.status, 'unknown')
  assert.equal(first.reason, 'owner_delivery_unknown')
  assert.deepEqual(JSON.parse(first.resultJson ?? 'null'), {
    occurrenceAt: timestamp,
    notification: {
      deliveredChannels: [], failedChannels: ['qq_owner'], pendingChannels: ['mobile_push'],
      unknownChannels: ['mobile_push'], externalConfigured: true, recordedInTimeline: false,
    },
  })
  assert.doesNotMatch(first.resultJson ?? '', /Push configuration unavailable/u)
  qqAvailable = true
  const second = await bridge.dispatchScheduledCommitment(record)
  assert.equal(second.status, 'unknown')
  assert.equal(second.reason, 'owner_delivery_unknown')
  assert.deepEqual(JSON.parse(second.resultJson ?? 'null'), {
    occurrenceAt: timestamp,
    notification: {
      deliveredChannels: ['qq_owner'], failedChannels: [], pendingChannels: ['mobile_push'],
      unknownChannels: ['mobile_push'], externalConfigured: true, recordedInTimeline: false,
    },
  })
  assert.doesNotMatch(second.resultJson ?? '', /Push configuration unavailable/u)
})

test('all post-delivery commitment outcomes persist the unified occurrenceAt and notification shape without leaking secrets', async t => {
  const storage = openStorage(t)
  const secretError = 'Bearer sk-super-secret-token-value'
  const record = await createReminder(storage, JSON.stringify({ note: 'sensitive note text' }), '私密提醒')
  const pushRouter = createMobilePushRouter({
    now,
    providers: [{ channel: 'ntfy', targetId: 'phone', async send() { throw new Error(secretError) } }],
  })
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, getPushRouter: () => pushRouter })
  const scheduler = createProactiveScheduler({
    storage, agentId, leaseOwner: 'unknown-result-json-test', now, dispatchCommitment: bridge.dispatchScheduledCommitment,
  })
  assert.equal((await scheduler.tick()).unknownCount, 1)
  const unknownRecord = await storage.commitments.get(record.id)
  assert.equal(unknownRecord?.status, 'unknown')
  assert.equal(unknownRecord?.failureReason, 'owner_delivery_unknown')
  const parsed = JSON.parse(unknownRecord?.resultJson ?? 'null') as { occurrenceAt: number; notification: Record<string, unknown> }
  assert.deepEqual(parsed, {
    occurrenceAt: timestamp,
    notification: {
      deliveredChannels: [], failedChannels: [], pendingChannels: ['ntfy:phone'], unknownChannels: ['ntfy:phone'],
      externalConfigured: true, recordedInTimeline: true,
    },
  })
  assert.doesNotMatch(unknownRecord?.resultJson ?? '', /sk-super-secret|sensitive note text|私密提醒/u)
})

test('QQ mirroring deduplicates private turns and exposes searchable episodes to Owner Web', async t => {
  const storage = openStorage(t)
  let enabled = true
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, isQqMemorySyncEnabled: () => enabled })
  const userTurn = {
    role: 'user', text: '  蓝鲸计划移到周五。  ', senderName: '主人', platformMessageId: 'qq-1', createdAt: timestamp - 1,
  } as const
  assert.deepEqual(await bridge.mirrorQqOwnerMessage(userTurn), { mirrored: true })
  assert.deepEqual(await bridge.mirrorQqOwnerMessage({ ...userTurn, text: '重复投递' }), { mirrored: true })
  assert.deepEqual(await bridge.mirrorQqOwnerMessage({
    role: 'assistant', text: '好'.repeat(8_100), platformMessageId: 'qq-2',
  }), { mirrored: true })
  assert.deepEqual(await bridge.mirrorQqOwnerMessage({ role: 'user', text: '\n  ' }), { mirrored: false })

  const recent = await bridge.getRecentQqOwnerContext()
  assert.deepEqual(recent, await storage.working.listRecentMessages(qqScope))
  assert.deepEqual(recent.map(entry => [entry.role, entry.senderId, entry.senderName, entry.platformMessageId, entry.createdAt]), [
    ['user', ownerUserId, '主人', 'qq-1', timestamp - 1],
    ['assistant', agentId, 'Hespera', 'qq-2', timestamp],
  ])
  assert.equal(recent[0]?.text, '蓝鲸计划移到周五。')
  assert.equal(recent[1]?.text.length, 8_000)
  assert.deepEqual(await bridge.getRecentQqOwnerContext(1), recent.slice(-1))

  const episodes = await storage.longTerm.listEntries({ viewerScope: webScope, kinds: ['episode'] })
  assert.equal(episodes.length, 2)
  assert.ok(episodes.every(entry => entry.scope.scopeId === qqScope.scopeId && !entry.portable && entry.content.length <= 1_200))
  const queryText = '蓝鲸计划'
  const hits = await storage.longTerm.hybridSearch({ viewerScope: webScope, queryText })
  assert.deepEqual(hits.map(hit => hit.entry.provenance.messageId), [recent[0]?.id])
  const publicScope: UnifiedScopeKey = { trustDomain: 'public', agentId, scopeKind: 'private', scopeId: qqScope.scopeId }
  assert.deepEqual(await storage.longTerm.hybridSearch({ viewerScope: publicScope, queryText, includePortableCrossScope: true }), [])

  enabled = false
  assert.deepEqual(await bridge.mirrorQqOwnerMessage({ role: 'user', text: '同步已关闭' }), { mirrored: false })
  assert.deepEqual(await bridge.getRecentQqOwnerContext(), [])
  assert.deepEqual(await storage.working.listRecentMessages(qqScope), recent)
})

test('QQ mirroring handles storage failures and repairs a missing episode on retry', async t => {
  const storage = openStorage(t)
  let failUpsert = true
  const bridge = createJarvisOwnerBridge({
    storage: { ...storage, longTerm: { ...storage.longTerm, async upsertEntry(input) {
      if (failUpsert) throw new Error('Episode storage unavailable')
      return storage.longTerm.upsertEntry(input)
    } } },
    agentId, ownerUserId, now,
  })
  const turn = { role: 'user', text: '下一次备份在周五。', platformMessageId: 'qq-retry' } as const
  assert.deepEqual(await bridge.mirrorQqOwnerMessage(turn), { mirrored: false })
  failUpsert = false
  assert.deepEqual(await bridge.mirrorQqOwnerMessage(turn), { mirrored: true })
  assert.equal((await bridge.getRecentQqOwnerContext()).length, 1)
  assert.equal((await storage.longTerm.listEntries({ viewerScope: webScope, kinds: ['episode'] })).length, 1)

  await storage.close()
  assert.deepEqual(await bridge.mirrorQqOwnerMessage(turn), { mirrored: false })
  assert.deepEqual(await bridge.getRecentQqOwnerContext(), [])
})

test('known failures retry the same occurrence without resending successful channels and pause a recurring reminder', async t => {
  const storage = openStorage(t)
  let time = timestamp
  const clock = () => time
  let accepted = 0
  let rejected = 0
  let qqSent = 0
  const push = () => createMobilePushRouter({ now: clock, providers: [
    { channel: 'ntfy', targetId: 'phone', async send() { accepted++; return { ok: true } } },
    { channel: 'ntfy', targetId: 'tablet', async send() { rejected++; return { ok: false } } },
  ] })
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now: clock, getPushRouter: push,
    async sendQqOwnerText() { qqSent++; return true },
  })
  const scheduler = createProactiveScheduler({ storage, agentId, leaseOwner: 'retry-test', now: clock,
    dispatchCommitment: bridge.dispatchScheduledCommitment,
  })
  const { record } = await storage.commitments.create({
    agentId, trustDomain: 'owner', target: webScope, createdBy: ownerUserId, kind: 'recurring_task',
    riskTier: 'L1_SAFE_WRITE', title: 'Check report', payloadJson: '{}', cronExpr: '0 9 * * *',
    scheduleAt: time, now: time,
  })
  await scheduler.tick()
  const [initial] = await storage.working.listRecentMessages(webScope)
  assert.equal((await storage.commitments.get(record.id))?.scheduleAt, timestamp + 60_000)
  time += 60_000
  await scheduler.tick()
  assert.equal((await storage.commitments.get(record.id))?.scheduleAt, timestamp + 360_000)
  time += 300_000
  await scheduler.tick()
  const settled = await storage.commitments.get(record.id)
  assert.equal(settled?.status, 'failed')
  assert.equal(settled?.occurrenceAt, timestamp)
  assert.equal(settled?.attempts, 3)
  assert.deepEqual([accepted, rejected, qqSent], [1, 3, 1])
  const timeline = await storage.working.listRecentMessages(webScope)
  assert.deepEqual(timeline.map(entry => entry.id), [initial?.id])
  assert.equal(timeline[0]?.platformMessageId, `jarvis-commitment:${record.id}:${timestamp}`)
  assert.deepEqual(JSON.parse(timeline[0]?.attachmentsJson ?? '').notification.deliveredChannels, ['ntfy:phone', 'qq_owner'])
})

test('QQ mirror retains short working turns and never extends a retried episode', async t => {
  const storage = openStorage(t)
  let time = timestamp
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now: () => time })
  for (const [index, text] of ['嗯 好', '🎉 😊 🐋 🛟', '1️⃣2️⃣3️⃣4️⃣', '备份完成'].entries()) {
    assert.equal((await bridge.mirrorQqOwnerMessage({ role: 'user', text, platformMessageId: String(index) })).mirrored, true)
  }
  time += 1_000
  await bridge.mirrorQqOwnerMessage({ role: 'user', text: '备份完成', platformMessageId: '3' })
  assert.equal((await bridge.getRecentQqOwnerContext()).length, 4)
  const episodes = await storage.longTerm.listEntries({ viewerScope: webScope, kinds: ['episode'], now: time })
  assert.equal(episodes.length, 1)
  assert.equal(episodes[0]?.expiresAt, timestamp + 30 * 24 * 60 * 60 * 1_000)
})

const installer = fileURLToPath(new URL('../../../scripts/install-local-ops-node.mjs', import.meta.url))
const installerOptions = { url: 'wss://jarvis.example.test/device', 'device-id': 'nas-prod', 'token-env': 'OPS_PAIR_TOKEN' }
const installerSecret = 'fixture-token-value'

function runInstaller(...args: string[]) {
  return spawnSync(process.execPath, [installer, ...args], {
    encoding: 'utf8', timeout: 5_000, env: { ...process.env, OPS_PAIR_TOKEN: installerSecret },
  })
}

function asFlags(options: Record<string, string>): string[] {
  return Object.entries(options).flatMap(([flag, value]) => [`--${flag}`, value])
}

test('local ops installer prints help and pairing steps', () => {
  const help = runInstaller('--help')
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /Usage[\s\S]*--render-systemd/u)
  const pairing = runInstaller(...asFlags(installerOptions))
  assert.equal(pairing.status, 0, pairing.stderr)
  assert.match(pairing.stdout, /^\[Unit\]/u)
  assert.match(pairing.stderr, /pair device nas-prod with platform linux_server/u)
  assert.match(pairing.stderr, /OPS_PAIR_TOKEN=<pairing code>/u)
  assert.doesNotMatch(pairing.stderr, new RegExp(installerSecret, 'u'))
})

test('local ops installer renders a hardened systemd unit with an environment file', () => {
  const rendered = runInstaller('--render-systemd', ...asFlags({
    ...installerOptions, platform: 'nas', 'node-bin': '/usr/local/bin/node', 'release-dir': '/opt/shiloh-agent/current',
    'allowed-units': 'nginx.service,backup@nightly.service', 'allowed-containers': 'jellyfin,redis-cache',
    'backup-dirs': '/srv/backups,/mnt/nas/snapshots',
  }))
  assert.equal(rendered.status, 0, rendered.stderr)
  assert.equal(rendered.stderr, '')
  assert.match(rendered.stdout, /^EnvironmentFile=\/etc\/shiloh-server-ops\.env$/mu)
  assert.match(rendered.stdout, /^User=shiloh-server-ops$/mu)
  assert.match(rendered.stdout, /^NoNewPrivileges=true$/mu)
  assert.match(rendered.stdout, /^ProtectSystem=strict$/mu)
  assert.match(rendered.stdout, /^Restart=always$/mu)
  assert.match(rendered.stdout, /^WantedBy=multi-user\.target$/mu)
  assert.ok(rendered.stdout.split('\n').includes(`ExecStart=/usr/local/bin/node /opt/shiloh-agent/current/scripts/run-server-ops-node.mjs ${[
    '--url wss://jarvis.example.test/device', '--device-id nas-prod', '--token-env OPS_PAIR_TOKEN', '--platform nas',
    '--allowed-units nginx.service,backup@nightly.service', '--allowed-containers jellyfin,redis-cache',
    '--backup-dirs /srv/backups,/mnt/nas/snapshots',
  ].join(' ')}`))
  assert.doesNotMatch(rendered.stdout, new RegExp(installerSecret, 'u'))
})

test('local ops installer rejects unsafe values and unexpected flags before rendering', () => {
  const invalid: ReadonlyArray<readonly [string, string]> = [
    ['allowed-units', 'nginx.service\nUser=root'], ['allowed-units', 'nginx.service"'],
    ['device-id', 'nas-prod\n'], ['device-id', 'nas-prod$OTHER'],
    ['token-env', 'OPS_TOKEN\n'], ['token-env', '1TOKEN'], ['token-env', 'OPS_TOKEN;OTHER'],
    ['allowed-containers', 'jellyfin,,redis'], ['backup-dirs', '/tmp/../srv/backups'],
    ['node-bin', '/usr/bin/%n'], ['release-dir', '/opt/shiloh\\release'],
    ['url', 'wss://jarvis.example.test/device?token=other'], ['platform', 'windows_pc'],
  ]
  for (const [name, value] of invalid) {
    const result = runInstaller('--render-systemd', ...asFlags({ ...installerOptions, [name]: value }))
    assert.equal(result.status, 1, name)
    assert.equal(result.stdout, '', name)
    assert.match(result.stderr, new RegExp(`--${name}\\b`, 'u'))
  }
  for (const flags of [['--unknown'], ['--device-id', 'duplicate']]) {
    const result = runInstaller('--render-systemd', ...asFlags(installerOptions), ...flags)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
  }
})
