import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeQqIncomingMessage } from '../dist/backend/adapters/qqMessage.js'
import { createAgentGroupModeration } from '../dist/backend/modules/groupAdmin/infrastructure/agentGroupModeration.js'
import { createCommitmentRuntime } from '../dist/backend/modules/commitments/infrastructure/commitmentTool.js'
import { agentBindingIdentity } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { commitmentRedis } from './helpers/commitmentRedis.js'

const account = { platform: 'qq', namespace: 'global', id: '985300001' }
const group = { account, kind: 'group', id: '984220001' }
const peer = { account, kind: 'private', id: '984220002' }
const logger = { info() {}, warn() {}, error() {} }
const response = content => ({ model: 'synthetic', choices: [{ message: { role: 'assistant', content } }] })
const bindingFor = (target, agentId = 'shiloh') => ({ source: 'configured',
  id: target.id, revision: 'r1', agentId, personaId: 'initial', connectionId: 'qq', target })
function messages(target, now) {
  let id = 870020000
  return (body, { who = peer.id, mention, quote } = {}) => {
    const segments = [{ type: 'text', data: { text: body } }]
    if (mention) segments.unshift({ type: 'at', data: { qq: mention } })
    if (quote) segments.unshift({ type: 'reply', data: { id: '870019990' } })
    const incoming = decodeQqIncomingMessage({ group_id: target.id, self_id: account.id,
      user_id: who, message_id: String(++id), message_type: 'group', message: segments,
      ...(quote && { source: { message_id: '870019990', user_id: account.id } }) }, { now: now() })
    assert.ok(incoming)
    return incoming
  }
}

test('私聊跨群固定托付只发送获准文字并保留原委托身份', async () => {
  const start = Date.UTC(2026, 10, 20, 4), map = new Map()
  let now = start
  const origin = bindingFor(peer), destination = bindingFor(group), delivered = []
  const service = createCommitmentRuntime({
    redis: commitmentRedis(map, () => now), logger, now: () => now, getBot: () => null,
    resolveBinding: target => target.kind === 'group' ? destination : origin,
    resolvePrivatePeer: target => target.id,
    async authorizePrivateSchedule(binding, request) {
      assert.deepEqual(binding, origin)
      assert.equal(request.messageId, '870000001')
      return request.groupId === group.id && request.text === '活动改到十点' ? { destinationBindingIdentity: agentBindingIdentity(destination) } : undefined
    },
    messageActions: { async send(action) {
      delivered.push(action)
      return { state: 'sent', messageId: '870000010' }
    } },
    loadConfig: () => ({}),
  })
  const tool = new service.CommitmentTool()
  const args = { action: 'create', schedule_kind: 'once', schedule_time: new Date(start + 60_000).toISOString(),
    target_group_id: group.id, static_message: '活动改到十点' }
  const result = await tool.managePrivateReminder(args, { _agentBinding: origin, user_id: peer.id,
    _agentToolRequest: { occurredAt: now } }, '870000001')
  assert.match(result.confirmation, /已登记/u)
  assert.equal(delivered.length, 0)
  now += 60_001
  await service.commitmentTick(account)
  assert.deepEqual(delivered.map(action => [action.target, action.parts]), [[group, [{ kind: 'text', text: '活动改到十点' }]]])
})

test('群管理拒绝踢人提议，已判断的群消息才可执行短时处置', async () => {
  const at = Date.UTC(2026, 10, 20), redis = commitmentRedis()
  let selected = messages(group, () => at)('兼职返利，免费领取')
  let next = 'kick'
  let processed = Promise.withResolvers()
  const dispatched = []
  const receipts = []
  const service = createAgentGroupModeration({
    redis, now: () => at, isCurrent: () => true, source: async () => selected,
    canModerate: async () => true, allowsText: () => true,
    model: async () => response(JSON.stringify({ action: next })),
    async withScope(_binding, _id, run) { try { await run() } finally { processed.resolve() } },
    dispatch: async (_binding, _source, action) => { dispatched.push(action); return { state: 'confirmed' } },
    observe: (_binding, id, state, action) => receipts.push([id, state, action]),
  })
  await service.observe(selected, bindingFor(group))
  await processed.promise
  assert.deepEqual(dispatched, [])
  next = 'mute'
  processed = Promise.withResolvers()
  selected = { ...selected, messageId: '870000123' }
  await service.observe(selected, bindingFor(group))
  await processed.promise
  assert.deepEqual(dispatched, ['mute'])
  assert.deepEqual(receipts, [['870000123', 'confirmed', 'mute']])
  await service.stop()
})

test('群管理复核查不到机器人角色时，不发出提醒并保留原因', async () => {
  const at = Date.UTC(2026, 10, 20), redis = commitmentRedis()
  const source = messages(group, () => at)('兼职返利，免费领取')
  let checks = 0
  const processed = Promise.withResolvers()
  const reports = []
  const service = createAgentGroupModeration({
    redis, now: () => at, isCurrent: () => true, source: async () => source, allowsText: () => true,
    canModerate: async () => ++checks === 1 ? true : 'moderation_bot_role_unverified',
    model: async () => response(JSON.stringify({ action: 'warn' })),
    async withScope(_binding, _id, run) { try { await run() } finally { processed.resolve() } },
    dispatch: async () => { assert.fail('failed preflight must not dispatch') },
    observe: (_binding, id, state, action, evidence) => reports.push({ id, state, action, ...evidence }),
  })
  await service.observe(source, bindingFor(group))
  await processed.promise
  await service.stop()
  assert.equal(checks, 2)
  assert.deepEqual(reports, [{ id: source.messageId, state: 'failed', action: 'warn', step: 'moderation_role_recheck', code: 'moderation_bot_role_unverified' }])
})
