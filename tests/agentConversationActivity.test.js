import test from 'node:test'
import assert from 'node:assert/strict'
import { commitmentRedis } from './helpers/commitmentRedis.js'
import { createCommitmentRuntime } from '../dist/backend/modules/commitments/infrastructure/commitmentTool.js'
import { createAgentConversationActivity } from '../dist/backend/modules/runtime/infrastructure/agentConversationActivity.js'

const target = { account: { platform: 'qq', namespace: 'global', id: '200' }, kind: 'group', id: '20' }
const quietLogger = { info() {}, warn() {}, error() {} }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
test('conversation activity isolates every address dimension and revokes old captures through reopen', () => {
  const activity = createAgentConversationActivity()
  const alternatives = [
    { ...target, account: { ...target.account, platform: 'feishu' } },
    { ...target, account: { ...target.account, namespace: 'other' } },
    { ...target, account: { ...target.account, id: '201' } },
    { ...target, kind: 'private' }, { ...target, id: '21' },
  ]
  const old = activity.capture(target), others = alternatives.map(other => activity.capture(other))
  activity.set(target, true); assert.equal(old.isCurrent(), true)
  activity.set(target, false)
  assert.equal(old.signal.aborted, true); assert.equal(old.isCurrent(), false)
  assert.ok(others.every(permit => permit.isCurrent()))
  assert.equal(activity.capture(target).signal.aborted, true)
  activity.set(target, true); assert.equal(old.isCurrent(), false)
  const fresh = activity.capture(target); assert.equal(fresh.isCurrent(), true)
  fresh.release(); fresh.release(); assert.equal(fresh.isCurrent(), false); assert.equal(fresh.signal.aborted, true)
  activity.close(); assert.ok(others.every(permit => permit.signal.aborted))
})

test('blockAll denies existing and unknown conversations until explicitly opened, and close is final', () => {
  const activity = createAgentConversationActivity(), old = activity.capture(target)
  activity.blockAll(); assert.equal(old.signal.aborted, true)
  assert.equal(activity.allows(target), false); assert.equal(activity.allows({ ...target, id: 'new' }), false)
  activity.set(target, true); const fresh = activity.capture(target); assert.equal(fresh.isCurrent(), true)
  activity.blockAll(); assert.equal(fresh.signal.aborted, true)
  activity.close(); activity.set(target, true)
  assert.equal(activity.allows(target), false); assert.equal(activity.capture(target).isCurrent(), false)
})

function commitmentFixture() {
  const data = new Map(), clock = { value: Date.parse('2026-11-11T12:00:00+08:00') }, activity = createAgentConversationActivity(), sends = []
  const ports = { redis: commitmentRedis(data, () => clock.value), logger: quietLogger, now: () => clock.value,
    getBot: () => ({ uin: '200', async sendApi(...args) { sends.push(args); return { retcode: 0, data: { message_id: 'sent' } } } }),
    loadConfig: () => ({}),
    allowsExecution: activity.allows, captureExecution: activity.capture,
  }
  const runtime = createCommitmentRuntime(ports)
  return { ...runtime, ports, data, clock, activity, sends,
    async create() {
      const tool = new runtime.CommitmentTool()
      assert.match(await tool.execute({ action: 'create', intent: '提醒喝水', schedule_kind: 'once', schedule_time: '2026-11-11T12:10:00+08:00', static_message: '喝水' }, { group_id: '20', user_id: '10', self_id: '200', sender: { nickname: 'tester' } }), /已记下/u)
      const [entry] = await runtime.store.listActiveCommitments(); clock.value += 11 * 60_000; return entry
    },
  }
}

test('muted static commitments retain their schedule without retries and execute once after reopen', async () => {
  const h = commitmentFixture(), task = await h.create(); h.activity.set(target, false)
  await h.commitmentTick(); const waiting = await h.store.getCommitment(task.id)
  assert.equal(waiting.status, 'active'); assert.equal(waiting.run_id, undefined); assert.equal(waiting.retry_count, 0)
  assert.equal(waiting.next_run_at, task.next_run_at); assert.equal(h.sends.length, 0)
  h.activity.set(target, true); await h.commitmentTick()
  assert.equal((await h.store.getCommitment(task.id)).status, 'completed'); assert.equal(h.sends.length, 1)
})

test('static delivery interrupted after transport starts becomes unknown and never replays', async () => {
  const h = commitmentFixture(), task = await h.create(), entered = deferred(), late = deferred()
  let sends = 0
  h.ports.getBot = () => ({ uin: '200', async sendApi() { sends++; entered.resolve(); return late.promise } })
  const tick = h.commitmentTick(); await entered.promise; h.activity.set(target, false); await tick
  assert.equal((await h.store.getCommitment(task.id)).status, 'unknown')
  late.resolve({ retcode: 0, data: { message_id: 'late' } }); h.activity.set(target, true); h.clock.value += 200_000
  await h.commitmentTick(); assert.equal(sends, 1); assert.equal((await h.store.getCommitment(task.id)).status, 'unknown')
})
