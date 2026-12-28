import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

import type { JarvisEvent, JarvisEventInput, JarvisEventRule } from '../../packages/plugin-sdk/contracts/eventBus.js'
import type { CommitmentCreateInput, UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import {
  SEVERITY_RANK, computeNextRecurringSchedule, matchesEventRule, shouldDeferForQuietHours, validateJarvisEventInput,
} from '../../packages/core/control-plane/events/domain/eventPolicy.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createProactiveScheduler } from '../../packages/core/control-plane/events/infrastructure/proactiveScheduler.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const hour = 3_600_000
const minute = 60_000
const night = Date.UTC(2026, 11, 2, 18)
const wakeAt = Date.UTC(2026, 11, 2, 23)
const quietHours = { sleepFrom: 23, sleepTo: 7 }
const agentId = 'shiloh'
const owner: UnifiedScopeKey = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'owner' }
const alert: JarvisEventInput = {
  category: 'device_alert', source: 'nas', severity: 'info', title: 'Backup finished',
  summary: 'The nightly backup completed.', trustDomain: 'owner', agentId,
}
const notifyRule: JarvisEventRule = { id: 'notify-owner', action: 'notify_owner' }

function memoryStorage(t: TestContext) {
  const storage = createSqliteUnifiedStorage()
  t.after(() => storage.close())
  return storage
}

function commitment(id: string, overrides: Partial<CommitmentCreateInput> = {}): CommitmentCreateInput {
  return {
    id, agentId, target: owner, trustDomain: 'owner', createdBy: 'owner', kind: 'reminder',
    riskTier: 'L1_SAFE_WRITE', title: 'Check backup', payloadJson: '{"content":"Check backup"}',
    scheduleAt: night, now: night, ...overrides,
  }
}

test('event validation fills defaults and keeps a shallow frozen payload snapshot', () => {
  const nested = { fileCount: 12 }
  const payload = { nested, state: 'finished' }
  const event = validateJarvisEventInput({ ...alert, payload }, 'generated-id', night)

  assert.equal(event.id, 'generated-id')
  assert.equal(event.occurredAt, night)
  assert.notEqual(event.payload, payload)
  assert.equal(event.payload.nested, nested)
  assert.ok(Object.isFrozen(event.payload))
  payload.state = 'changed'
  assert.equal(event.payload.state, 'finished')

  const explicit = validateJarvisEventInput({ ...alert, id: 'explicit-id', occurredAt: 0, scope: owner, dedupeKey: 'backup' }, 'fallback', night)
  assert.deepEqual(explicit, { ...alert, id: 'explicit-id', occurredAt: 0, scope: owner, dedupeKey: 'backup', payload: {} })
  assert.doesNotThrow(() => validateJarvisEventInput({
    ...alert, source: 'a'.repeat(120), title: 'b'.repeat(160), summary: 'c'.repeat(2000),
  }, 'fallback', night))
})

test('event validation rejects unsupported values and overlong fields', () => {
  const invalidValues: readonly [keyof JarvisEventInput, unknown][] = [
    ['category', 'unknown'], ['severity', 'constructor'], ['severity', ['info']],
    ['source', '  '], ['source', 'a'.repeat(121)], ['title', 42], ['title', 'b'.repeat(161)],
    ['summary', 'c'.repeat(2001)], ['summary', null], ['agentId', '  '], ['agentId', 42],
    ['trustDomain', 'private'], ['occurredAt', 1.5], ['occurredAt', Infinity], ['occurredAt', NaN], ['occurredAt', null],
  ]
  for (const [field, value] of invalidValues) {
    assert.throws(() => validateJarvisEventInput({ ...alert, [field]: value }, 'fallback', night), new RegExp(field))
  }
  assert.throws(() => validateJarvisEventInput(alert, 'fallback', NaN), /occurredAt/)
})

test('event matching combines category, source, and severity filters', () => {
  const event = validateJarvisEventInput({ ...alert, severity: 'warn' }, 'test', night)
  const rule: JarvisEventRule = { ...notifyRule, categories: ['device_alert'], sources: ['nas'], minSeverity: 'warn' }
  assert.deepEqual(SEVERITY_RANK, { info: 1, warn: 2, critical: 3 })
  assert.equal(matchesEventRule(notifyRule, event), true)
  assert.equal(matchesEventRule(rule, event), true)
  assert.equal(matchesEventRule(rule, { ...event, severity: 'critical' }), true)
  assert.equal(matchesEventRule(rule, { ...event, severity: 'info' }), false)
  assert.equal(matchesEventRule(rule, { ...event, category: 'webhook' }), false)
  assert.equal(matchesEventRule(rule, { ...event, source: 'laptop' }), false)
  assert.equal(matchesEventRule({ ...rule, categories: [] }, event), false)
})

test('quiet-hours policy finds the exact local wake time across midnight', () => {
  const morning = { now: night + 17 * minute + 321, quietHours }
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'info' }), { defer: true, wakeAt })
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'warn', now: night - 3 * hour }), { defer: true, wakeAt })
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'critical' }), { defer: false })
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'info', respectQuietHours: false }), { defer: false })
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'info', now: wakeAt }), { defer: false })
  assert.deepEqual(shouldDeferForQuietHours({ ...morning, severity: 'info', quietHours: null }), { defer: false })
  assert.deepEqual(shouldDeferForQuietHours({
    ...morning, severity: 'info', quietHours: { sleepFrom: 7, sleepTo: 7 },
  }), { defer: false })
})

test('quiet-hours policy supports daytime windows, fractional offsets, and sleepTo 24', () => {
  assert.deepEqual(shouldDeferForQuietHours({
    severity: 'warn', now: Date.UTC(2026, 11, 3, 6, 45),
    quietHours: { sleepFrom: 12, sleepTo: 14, timezoneOffsetHours: 5.5 },
  }), { defer: true, wakeAt: Date.UTC(2026, 11, 3, 8, 30) })
  assert.deepEqual(shouldDeferForQuietHours({
    severity: 'info', now: Date.UTC(2026, 11, 3, 2, 30),
    quietHours: { sleepFrom: 22, sleepTo: 24, timezoneOffsetHours: -4 },
  }), { defer: true, wakeAt: Date.UTC(2026, 11, 3, 4) })
})

test('recurring schedules advance intervals and find the next strict UTC cron match', () => {
  const at = Date.UTC(2026, 11, 3, 9)
  assert.equal(computeNextRecurringSchedule('@hourly', at), at + hour)
  assert.equal(computeNextRecurringSchedule('@daily', at), at + 24 * hour)
  assert.equal(computeNextRecurringSchedule('@weekly', at), at + 7 * 24 * hour)
  assert.equal(computeNextRecurringSchedule('@every 30m', at + 546), at + 546 + 30 * minute)
  assert.equal(computeNextRecurringSchedule('@every 6h', at), at + 6 * hour)
  assert.equal(computeNextRecurringSchedule('@every 2d', at), at + 48 * hour)
  assert.equal(computeNextRecurringSchedule('0 9 * * *', at - 1), at)
  assert.equal(computeNextRecurringSchedule('0 9 * * *', at), at + 24 * hour)
  assert.equal(computeNextRecurringSchedule('5 * * * *', at), at + 5 * minute)
  assert.equal(computeNextRecurringSchedule('*/15 * * * *', at), at + 15 * minute)
  assert.equal(computeNextRecurringSchedule('*/15 * * * *', at + 45 * minute + 1), at + hour)
  assert.equal(computeNextRecurringSchedule('*/15 9 * * *', at + 45 * minute), at + 24 * hour)

  assert.equal(computeNextRecurringSchedule('0 9 * * 1', at), Date.UTC(2026, 11, 7, 9))

  for (const unsupported of [null, '', '@monthly', '@every 0m', '@every 10s', '60 9 * * *', '0 24 * * *', '*/0 * * * *', '0 9 * * 8']) {
    assert.equal(computeNextRecurringSchedule(unsupported, at), undefined)
  }
})

test('event bus suppresses duplicates until the dedupe window expires', async t => {
  const storage = memoryStorage(t)
  let now = night
  const notified: string[] = []
  const bus = createJarvisEventBus({
    storage, now: () => now,
    initialRules: [notifyRule, { id: 'queue', action: 'enqueue_commitment' }],
    onNotifyOwner(event) { notified.push(event.id) },
  })
  const seen: string[] = []
  bus.subscribe(event => { seen.push(event.id) })
  const input = { ...alert, dedupeKey: 'nas-backup', occurredAt: night - hour }
  const first = await bus.publish(input)
  now += 59_999
  const duplicate = await bus.publish(input)
  assert.deepEqual(duplicate, {
    event: duplicate.event, deduplicated: true, matchedRuleIds: [], deferredForQuietHours: false, deliveredActions: [],
  })
  now++
  const next = await bus.publish(input)

  assert.equal(first.deduplicated, false)
  assert.equal(next.deduplicated, false)
  assert.deepEqual(notified, [first.event.id, next.event.id])
  assert.deepEqual(seen, notified)
  assert.equal((await storage.commitments.list()).length, 2)
  assert.deepEqual(bus.getStats(), { published: 2, deduplicated: 1, deferred: 0, ruleErrors: 0 })
})

test('deduplication isolates agents and trust domains and admits critical escalation', async () => {
  const bus = createJarvisEventBus({ now: () => night })
  const input = { ...alert, dedupeKey: 'disk-usage' }
  assert.equal((await bus.publish(input)).deduplicated, false)
  assert.equal((await bus.publish({ ...input, agentId: 'other' })).deduplicated, false)
  assert.equal((await bus.publish({ ...input, trustDomain: 'public' })).deduplicated, false)
  assert.equal((await bus.publish({ ...input, severity: 'critical' })).deduplicated, false)
  assert.equal((await bus.publish({ ...input, severity: 'critical' })).deduplicated, true)
})

test('event bus schedules an Owner reminder during quiet hours and sends disk-full alerts immediately', async t => {
  const storage = memoryStorage(t)
  const notified: JarvisEvent[] = []
  const notify = (event: JarvisEvent) => { notified.push(event) }
  let quietHoursReads = 0
  const bus = createJarvisEventBus({
    storage, now: () => night, initialRules: [notifyRule], onNotifyOwner: notify,
    async getQuietHours() { quietHoursReads++; return quietHours },
  })
  const info = await bus.publish({ ...alert, id: 'backup-finished' })
  assert.equal(info.deferredForQuietHours, true)
  assert.deepEqual(info.matchedRuleIds, [notifyRule.id])
  assert.deepEqual(info.deliveredActions, [])
  assert.deepEqual(notified, [])

  const critical = await bus.publish({ ...alert, id: 'disk-full', severity: 'critical', title: 'NAS disk full' })
  assert.equal(critical.deferredForQuietHours, false)
  assert.deepEqual(critical.deliveredActions, ['notify_owner'])
  assert.deepEqual(notified, [critical.event])
  assert.equal(quietHoursReads, 1)
  assert.deepEqual(bus.getStats(), { published: 2, deduplicated: 0, deferred: 1, ruleErrors: 0 })

  await bus.publish(info.event)
  const reminders = await storage.commitments.list()
  assert.equal(reminders.length, 1)
  const [reminder] = reminders
  assert.ok(reminder)
  assert.deepEqual(reminder.target, owner)
  assert.equal(reminder.kind, 'reminder')
  assert.equal(reminder.riskTier, 'L1_SAFE_WRITE')
  assert.equal(reminder.scheduleAt, wakeAt)
  assert.ok(reminder.idempotencyKey)

  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'morning-worker',
    async dispatchCommitment(record) {
      const { event, action } = JSON.parse(record.payloadJson) as { event: JarvisEvent; action: string }
      assert.equal(action, 'notify_owner')
      notify(event)
      return { status: 'completed' }
    },
  })
  assert.equal((await scheduler.tick(wakeAt - 1)).claimedCount, 0)
  assert.deepEqual(notified, [critical.event])
  assert.equal((await scheduler.tick(wakeAt)).completedCount, 1)
  assert.deepEqual(notified, [critical.event, info.event])
})

test('event bus lists the bounded recent history newest first with exact filters', async () => {
  const bus = createJarvisEventBus({ maxRecentEvents: 4, now: () => night })
  await bus.publish({ ...alert, id: 'evicted' })
  await bus.publish({ ...alert, id: 'nas-info' })
  await bus.publish({ ...alert, id: 'other-warn', agentId: 'other', severity: 'warn' })
  await bus.publish({ ...alert, id: 'webhook-warn', category: 'webhook', severity: 'warn' })
  await bus.publish({ ...alert, id: 'nas-critical', severity: 'critical' })

  assert.deepEqual(bus.listRecent().map(event => event.id), ['nas-critical', 'webhook-warn', 'other-warn', 'nas-info'])
  assert.deepEqual(bus.listRecent({ category: 'device_alert' }).map(event => event.id), ['nas-critical', 'other-warn', 'nas-info'])
  assert.deepEqual(bus.listRecent({ severity: 'warn' }).map(event => event.id), ['webhook-warn', 'other-warn'])
  assert.deepEqual(bus.listRecent({ agentId: 'other' }).map(event => event.id), ['other-warn'])
  assert.deepEqual(bus.listRecent({ severity: 'warn', limit: 1 }).map(event => event.id), ['webhook-warn'])
  assert.deepEqual(bus.listRecent({ severity: 'warn', category: 'device_alert', agentId: 'other', limit: 1 }).map(event => event.id), ['other-warn'])
  assert.deepEqual(bus.listRecent({ limit: 0 }), [])
})

test('subscriber and rule failures are isolated and rule registration stays editable', async () => {
  const observed: string[] = []
  const triggered: string[] = []
  const bus = createJarvisEventBus({
    initialRules: [notifyRule],
    now: () => night,
    getQuietHours: () => quietHours,
    onNotifyOwner() { throw new Error('delivery failed') },
    async onTriggerTurn(event) { triggered.push(event.id) },
  })
  bus.subscribe(() => { throw new Error('broken sync listener') })
  bus.subscribe(async () => { throw new Error('broken async listener') })
  const unsubscribe = bus.subscribe(async event => { observed.push(event.id) })
  bus.registerRule({ id: 'turn', action: 'trigger_turn' })
  bus.registerRule({ id: 'turn', action: 'trigger_turn', categories: ['device_alert'] })
  bus.registerRule({ id: 'log', action: 'log_only' })
  assert.deepEqual(bus.listRules().map(rule => rule.id), ['notify-owner', 'turn', 'log'])

  const published = await bus.publish({ ...alert, id: 'first' })
  assert.deepEqual(published.matchedRuleIds, ['notify-owner', 'turn', 'log'])
  assert.deepEqual(published.deliveredActions, ['trigger_turn', 'log_only'])
  assert.equal(published.deferredForQuietHours, false)
  assert.equal(bus.getStats().ruleErrors, 1)
  unsubscribe()
  assert.equal(bus.removeRule('turn'), true)
  assert.equal(bus.removeRule('turn'), false)
  await bus.publish({ ...alert, id: 'second' })
  assert.deepEqual(observed, ['first'])
  assert.deepEqual(triggered, ['first'])
})

test('enqueue rules write one safe deferred action per event and rule', async t => {
  const storage = memoryStorage(t)
  const scope: UnifiedScopeKey = { agentId, scopeKind: 'group', scopeId: 'example', trustDomain: 'public' }
  const bus = createJarvisEventBus({
    storage, now: () => night, initialRules: [{ id: 'enqueue', action: 'enqueue_commitment' }],
  })
  const input = { ...alert, id: 'queue-this-event', scope, trustDomain: scope.trustDomain }
  const receipt = await bus.publish(input)
  await bus.publish(input)

  const rows = await storage.commitments.list()
  assert.equal(rows.length, 1)
  const [row] = rows
  assert.ok(row)
  assert.deepEqual(receipt.deliveredActions, ['enqueue_commitment'])
  assert.deepEqual(row.target, scope)
  assert.equal(row.kind, 'deferred_action')
  assert.equal(row.riskTier, 'L1_SAFE_WRITE')
  assert.equal(row.scheduleAt, night)
  assert.deepEqual(JSON.parse(row.payloadJson), { event: receipt.event, ruleId: 'enqueue', action: 'enqueue_commitment' })
})

test('scheduler persists proof before dispatching an L1 reminder and stores its result', async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('reminder'))
  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'worker', now: () => night,
    async dispatchCommitment(record) {
      assert.equal(record.status, 'executing')
      assert.equal(record.leaseOwner, 'worker')
      assert.match(record.preDispatchProofSha256 ?? '', /^[a-f0-9]{64}$/)
      assert.deepEqual(await storage.commitments.get(record.id), record)
      return { status: 'completed', resultJson: '{"delivered":true}' }
    },
  })

  assert.deepEqual(await scheduler.tick(), {
    reaped: { requeued: 0, markedUnknown: 0 }, claimedCount: 1, completedCount: 1, failedCount: 0, unknownCount: 0,
  })
  const settled = await storage.commitments.get('reminder')
  assert.equal(settled?.status, 'completed')
  assert.equal(settled?.resultJson, '{"delivered":true}')
  assert.match(settled?.preDispatchProofSha256 ?? '', /^[a-f0-9]{64}$/)
})

test('scheduler reschedules recurring work and leaves awaiting approval commitments unclaimed', async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('hourly', { kind: 'recurring_task', cronExpr: '@hourly' }))
  await storage.commitments.create(commitment('custom-next', { kind: 'recurring_task', cronExpr: '@hourly' }))
  await storage.commitments.create(commitment('approval', { kind: 'deferred_action', riskTier: 'L2_CONFIRM_REQUIRED' }))
  const dispatched: string[] = []
  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'worker',
    async dispatchCommitment(record) {
      dispatched.push(record.id)
      return record.id === 'custom-next'
        ? { status: 'completed', nextScheduleAt: night + 2 * hour }
        : { status: 'completed' }
    },
  })

  const report = await scheduler.tick(night)
  assert.equal(report.claimedCount, 2)
  assert.equal(report.completedCount, 2)
  assert.deepEqual(dispatched.sort(), ['custom-next', 'hourly'])
  const recurring = await storage.commitments.get('hourly')
  assert.equal(recurring?.status, 'pending')
  assert.equal(recurring?.scheduleAt, night + hour)
  assert.equal(recurring?.attempts, 0)
  assert.equal(recurring?.preDispatchProofSha256, null)
  assert.equal((await storage.commitments.get('custom-next'))?.scheduleAt, night + 2 * hour)
  const approval = await storage.commitments.get('approval')
  assert.equal(approval?.status, 'awaiting_approval')
  assert.equal(approval?.attempts, 0)
})

test('scheduler settles an explicit failure and honors its retry timestamp', async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('retry'))
  const retryAt = night + minute
  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'worker',
    async dispatchCommitment(record) {
      return record.attempts === 1
        ? { status: 'failed', reason: 'Receiver unavailable', retryAt }
        : { status: 'failed', reason: 'Receiver rejected the request' }
    },
  })

  assert.equal((await scheduler.tick(night)).failedCount, 1)
  const pending = await storage.commitments.get('retry')
  assert.equal(pending?.status, 'pending')
  assert.equal(pending?.scheduleAt, retryAt)
  assert.equal(pending?.attempts, 1)
  assert.equal((await scheduler.tick(retryAt - 1)).claimedCount, 0)
  assert.equal((await scheduler.tick(retryAt)).failedCount, 1)
  assert.equal((await storage.commitments.get('retry'))?.status, 'failed')
})

test('recurring work that finishes across a cron boundary waits for the next future slot', async t => {
  const storage = memoryStorage(t)
  let time = night + minute - 1
  await storage.commitments.create(commitment('minute-boundary', { kind: 'recurring_task', cronExpr: '*/1 * * * *' }))
  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'worker', now: () => time,
    async dispatchCommitment() {
      time += 2
      return { status: 'completed' }
    },
  })

  assert.equal((await scheduler.tick()).completedCount, 1)
  assert.equal((await storage.commitments.get('minute-boundary'))?.scheduleAt, night + 2 * minute)
  assert.equal((await scheduler.tick()).claimedCount, 0)
})

test('scheduler reaps an expired execution into unknown and alerts the Owner during quiet hours', async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('expired'))
  await storage.commitments.claimDue({ now: night, leaseOwner: 'original-worker', leaseDurationMs: 20 })
  const executing = await storage.commitments.beginExecution({
    id: 'expired', leaseOwner: 'original-worker', now: night, preDispatchProofSha256: 'ab'.repeat(32),
  })
  assert.equal(executing?.status, 'executing')

  const notified: JarvisEvent[] = []
  const bus = createJarvisEventBus({
    storage, now: () => night + 21, getQuietHours: () => quietHours, initialRules: [notifyRule],
    onNotifyOwner(event) { notified.push(event) },
  })
  const scheduler = createProactiveScheduler({
    storage, eventBus: bus, agentId, leaseOwner: 'next-worker',
    async dispatchCommitment() { assert.fail('Expired executions must never be dispatched again') },
  })
  const report = await scheduler.tick(night + 21)
  assert.deepEqual(report, {
    reaped: { requeued: 0, markedUnknown: 1 }, claimedCount: 0, completedCount: 0, failedCount: 0, unknownCount: 0,
  })
  const expired = await storage.commitments.get('expired')
  assert.equal(expired?.status, 'unknown')
  assert.equal(expired?.failureReason, 'execution_lease_expired')
  const [event] = bus.listRecent({ category: 'approval_update', severity: 'critical' })
  assert.equal(event?.title, '检测到执行超时进入 unknown 状态的承诺')
  assert.equal(event?.source, 'proactive-scheduler')
  assert.equal(event?.payload.markedUnknown, 1)
  assert.deepEqual(notified, [event])
  assert.equal((await scheduler.tick(night + 22)).claimedCount, 0)
})

test('scheduler marks uncertain and throwing dispatches unknown and emits critical alerts', async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('throws'))
  await storage.commitments.create(commitment('uncertain'))
  const notified: JarvisEvent[] = []
  const bus = createJarvisEventBus({
    storage, now: () => night, getQuietHours: () => quietHours, initialRules: [notifyRule],
    onNotifyOwner(event) { notified.push(event) },
  })
  const scheduler = createProactiveScheduler({
    storage, eventBus: bus, leaseOwner: 'worker', now: () => night,
    async dispatchCommitment(record) {
      if (record.id === 'throws') throw new Error('Transport lost its connection')
      return { status: 'unknown', reason: 'Acknowledgement never arrived' }
    },
  })

  assert.deepEqual(await scheduler.tick(), {
    reaped: { requeued: 0, markedUnknown: 0 }, claimedCount: 2, completedCount: 0, failedCount: 0, unknownCount: 2,
  })
  const unknown = await storage.commitments.list({ statuses: ['unknown'] })
  assert.deepEqual(unknown.map(record => [record.id, record.failureReason, record.attempts]), [
    ['throws', 'Transport lost its connection', 1], ['uncertain', 'Acknowledgement never arrived', 1],
  ])
  assert.deepEqual(notified.map(event => [event.category, event.severity, event.payload.commitmentId]), [
    ['approval_update', 'critical', 'throws'], ['approval_update', 'critical', 'uncertain'],
  ])
  assert.equal((await scheduler.tick(night + hour)).claimedCount, 0)
})

test('scheduler interval and manual ticks share one in-flight dispatch and can restart', { timeout: 5000 }, async t => {
  const storage = memoryStorage(t)
  await storage.commitments.create(commitment('first'))
  await storage.commitments.create(commitment('second'))
  t.mock.timers.enable({ apis: ['setInterval'] })
  let startDispatch!: () => void
  let finishDispatch!: () => void
  const started = new Promise<void>(resolve => { startDispatch = resolve })
  const release = new Promise<void>(resolve => { finishDispatch = resolve })
  const dispatched: string[] = []
  const scheduler = createProactiveScheduler({
    storage, leaseOwner: 'worker', batchLimit: 1, now: () => night,
    async dispatchCommitment(record) {
      dispatched.push(record.id)
      if (record.id === 'first') {
        startDispatch()
        await release
      }
      return { status: 'completed' }
    },
  })
  t.after(() => { scheduler.stop(); finishDispatch() })

  scheduler.start()
  scheduler.start()
  t.mock.timers.tick(5000)
  await started
  const active = scheduler.tick()
  assert.equal(scheduler.tick(), active)
  t.mock.timers.tick(5000)
  await nextTurn()
  assert.deepEqual(dispatched, ['first'])

  scheduler.stop()
  finishDispatch()
  assert.equal((await active).completedCount, 1)
  t.mock.timers.tick(5000)
  await nextTurn()
  assert.deepEqual(dispatched, ['first'])

  scheduler.start()
  t.mock.timers.tick(5000)
  await nextTurn()
  assert.deepEqual(dispatched, ['first', 'second'])
  assert.equal((await storage.commitments.get('second'))?.status, 'completed')
})
