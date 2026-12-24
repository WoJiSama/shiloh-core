import assert from 'node:assert/strict'
import test from 'node:test'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'
import { commitmentRedis } from './helpers/commitmentRedis.js'

const { createCommitmentRuntime } = await load('modules/commitments/infrastructure/commitmentTool.js')
const { createCommitmentStore, COMMITMENT_PENDING_KEY, COMMITMENT_LOCK_KEY, commitmentDetailKey } = await load('modules/commitments/infrastructure/commitmentStore.js')
const { createGroupTextTools } = await load('modules/conversation/infrastructure/groupTextTools.js')
const { agentBindingIdentity, conversationAddressKey } = await load('modules/runtime/domain/agentBindings.js')
const at = Date.parse('2026-11-17T12:00:00+08:00'), logger = { info() {}, warn() {}, error() {} }
const account = { platform: 'fixture', namespace: 'legacy-guard', id: 'bot' }, target = { account, kind: 'group', id: 'room' }
const binding = { source: 'configured', id: conversationAddressKey(target), revision: 'v1', agentId: 'daily', personaId: 'default', connectionId: 'main', target }
const params = { action: 'create', intent: '提醒喝水', schedule_kind: 'once', schedule_time: '2026-11-17T12:10:00+08:00', deliver: 'static', static_message: '喝水' }
const call = (name, input) => ({ id: 'legacy-guard', type: 'function', function: { name, arguments: JSON.stringify(input) } })
const textContext = (userText, ensureCurrent) => ({ binding, userText, actor: { kind: 'user', user: { ...account, id: 'human' } },
  request: { messageId: 'source', text: userText, mentions: [] }, signal: new AbortController().signal,
  isCurrent: () => true, ensureCurrent, allowsText: () => true, claimAction: async () => true })
const commitment = id => ({ id, group_id: 'room', creator_id: 'human', creator_name: '真人', intent: '提醒喝水', schedule: { kind: 'once', time: at + 600_000 },
  deliver: 'static', static_message: '喝水', expiry_at: at + 86400_000, next_run_at: at + 600_000, status: 'active', last_run_at: 0, last_result: '', retry_count: 0, created_at: at, bot_id: 'bot', scope: { agentId: binding.agentId, target }, bindingIdentity: agentBindingIdentity(binding) })

function sourceGuard() {
  let live = true, calls = 0
  const ensure = async () => { calls++; if (!live) throw Error('source revoked') }
  return { ensure, revoke() { live = false }, get calls() { return calls }, event: { _agentBinding: binding, _isAgentBindingCurrent: () => true, _ensureAgentToolCurrent: ensure, group_id: 'room', user_id: 'human', self_id: 'bot' } }
}
function commitments(settings = {}) {
  const data = new Map(), operations = [], guard = sourceGuard(), base = commitmentRedis(data), redis = { ...base,
    async get(key) { operations.push(['get', key]); const result = await base.get(key); await settings.get?.(key, guard); return result },
    async set(key, value, options) { operations.push(['set', key]); const result = await base.set(key, value, options); await settings.set?.(key, guard); return result },
    async eval(script, options) {
      const reading = script.includes('commitment-cleanup-read-v1')
      operations.push([reading ? 'get' : script.includes('commitment-state-v2') ? 'write' : 'unlock', options.keys[0]])
      const result = await base.eval(script, options)
      if (reading) await settings.get?.(options.keys[0], guard)
      return result
    } }
  const ports = { redis, logger, now: () => at, getBot: () => null, loadConfig: () => ({}) }
  const runtime = createCommitmentRuntime(ports)
  return { data, operations, guard, ports, runtime, store: createCommitmentStore({ redis, logger }), tool: new runtime.CommitmentTool() }
}

test('static commitment create stops after source revocation in the index read', async () => {
  const f = commitments({ get(key, guard) { if (key === COMMITMENT_PENDING_KEY) guard.revoke() } })
  await assert.rejects(f.tool.executeWithReceipt(params, f.guard.event))
  assert.equal(f.operations.some(row => row[0] === 'write'), false)
})

test('commitment list stops after a revoked index read without fetching private task details', async () => {
  const f = commitments({ get(key, guard) { if (key === COMMITMENT_PENDING_KEY) guard.revoke() } })
  f.data.set(COMMITMENT_PENDING_KEY, JSON.stringify([{ id: 'secret', next_run_at: at + 600_000 }]))
  await assert.rejects(f.tool.executeWithReceipt({ action: 'list' }, f.guard.event))
  assert.equal(f.operations.some(row => row[1] === commitmentDetailKey('secret')), false)
})

test('commitment lock acquisition rechecks async source before detail reads or CAS and releases its lock', async () => {
  const f = commitments({ set(key, guard) { if (key === COMMITMENT_LOCK_KEY) guard.revoke() } })
  await assert.rejects(f.store.createCommitment(commitment('one'), undefined, () => true, f.guard.ensure))
  assert.equal(f.operations.some(row => row[0] === 'get'), false); assert.equal(f.operations.some(row => row[0] === 'write'), false)
  assert.equal(f.data.has(COMMITMENT_LOCK_KEY), false)
})

test('commitment final index read cannot authorize the following atomic write after revocation', async () => {
  let reads = 0
  const f = commitments({ get(key, guard) { if (key === COMMITMENT_PENDING_KEY && ++reads === 2) guard.revoke() } })
  await assert.rejects(f.store.createCommitment(commitment('one'), () => {}, () => true, f.guard.ensure))
  assert.equal(f.operations.some(row => row[0] === 'write'), false); assert.equal(f.data.has(COMMITMENT_LOCK_KEY), false)
})

test('commitment async mutation callback rechecks before its index read or atomic write', async () => {
  const f = commitments(); await f.store.createCommitment(commitment('one')); f.operations.length = 0
  await assert.rejects(f.store.updateActive('one', async current => { await Promise.resolve(); f.guard.revoke(); return { ...current, intent: 'changed' } }, () => true, f.guard.ensure))
  assert.equal(f.operations.some(row => row[0] === 'write'), false)
  assert.equal(f.operations.some(row => row[1] === COMMITMENT_PENDING_KEY), false)
})

for (const action of ['cancel', 'renew']) test(`commitment ${action} rechecks the async source after its fresh locked detail read`, async () => {
  let detailReads = 0
  const f = commitments({ get(key, guard) { if (key === commitmentDetailKey('one') && ++detailReads === 2) guard.revoke() } })
  await f.store.createCommitment(commitment('one')); f.operations.length = 0; detailReads = 0
  await assert.rejects(f.tool.executeWithReceipt({ action, commitment_id: 'one' }, f.guard.event))
  assert.equal(f.operations.some(row => row[0] === 'write'), false)
  assert.equal(f.data.has(COMMITMENT_LOCK_KEY), false)
})

test('group knowledge passes the original async source fence into nested operations', async () => {
  const guard = sourceGuard(), effects = []
  const base = { parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list'] } }, required: ['action'] }, validateParameters: () => true, description: 'fixture' }
  const registry = createGroupTextTools({ knowledge: { ...base, async executeForRequest(_input, context) {
    guard.revoke(); await context.ensureCurrent(); effects.push('private-read'); return '资料'
  } } })
  const result = await registry.execute(call('groupKnowledgeTool', { action: 'list' }), ['groupKnowledgeTool'], textContext('查看资料', guard.ensure))
  assert.equal(result, undefined); assert.deepEqual(effects, [])
})
