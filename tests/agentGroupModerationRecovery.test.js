import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const { createAgentGroupModeration } = await load('modules/groupAdmin/infrastructure/agentGroupModeration.js')
const { defaultAgentGroupPolicy } = await load('modules/groupAdmin/domain/agentGroupPolicy.js')
const { createAgentBindingDirectory } = await load('modules/runtime/domain/agentBindings.js')

test('persisted moderation resumes within its bound account and never repeats an unknown fold', { skip: !redisAvailable && 'local Redis required' }, async t => {
  const redis = await createAgentRedisFixture(t, 'moderation-recovery')
  const directory = createAgentBindingDirectory({
    version: 1, agents: [{ id: 'daily', personaId: 'default' }],
    connections: [{ id: 'one', platform: 'qq', namespace: 'global', accountId: '19006202' },
      { id: 'two', platform: 'qq', namespace: 'global', accountId: '19006203' }],
    bindings: [{ connectionId: 'one', kind: 'group', conversationId: '3106202', agentId: 'daily' },
      { connectionId: 'two', kind: 'group', conversationId: '3106202', agentId: 'daily' }],
  }, 'recovery-fixture')
  const [binding, other] = directory.listBindings()
  const text = '测试长消息原文。'.repeat(750)
  const source = {
    version: 1, conversation: binding.target, messageId: '3381620', occurredAt: Date.now(),
    sender: { ...binding.target.account, id: '3306202' }, text, mentions: [], parts: [{ kind: 'text', text }],
  }
  const signals = [], attempts = []
  const policy = { revision: 'static', values: { ...defaultAgentGroupPolicy, foldLongMessages: true } }
  const ports = {
    redis: redis.storage, loadPolicy: async () => policy, isCurrent: () => true,
    async canModerate() { return true }, allowsText: () => true,
    async model() { throw new Error('unexpected model request') },
    observe(bound, id, state, action) { signals.push({ bound, id, state, action }) },
  }
  let enter
  const entered = new Promise(resolve => { enter = resolve })
  const first = createAgentGroupModeration({
    ...ports,
    async source(_target, _id, guard) {
      enter()
      if (guard.signal.aborted) return undefined
      await new Promise(resolve => guard.signal.addEventListener('abort', resolve, { once: true }))
      return undefined
    },
    async dispatch() { assert.fail('work must stay pending across this stop') },
  })
  t.after(() => first.stop())
  await first.observe(source, binding)
  await entered
  await first.stop()
  const keys = await redis.reader.keys(redis.prefix + 'agent:group-control:v1:moderation:*')
  assert.equal(keys.length, 1)
  assert.doesNotMatch(await redis.reader.get(keys[0]), /测试长消息原文/u)

  const next = createAgentGroupModeration({
    ...ports,
    async source(target, id) {
      assert.deepEqual(target, binding.target)
      return id === source.messageId ? source : undefined
    },
    async dispatch(bound, original, action) {
      attempts.push({ bound, original, action })
      return { state: 'unknown' }
    },
  })
  t.after(() => next.stop())
  await next.recover([other])
  assert.equal(attempts.length, 0)
  await next.recover([other, binding])
  for (let count = 0; count < 50 && !signals.some(row => row.state === 'unknown'); count++) await delay(20)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].action, 'fold')
  assert.ok(signals.some(row => row.state === 'unknown' && row.id === source.messageId))
  await next.recover([binding])
  await next.observe(source, binding)
  await delay(50)
  assert.equal(attempts.length, 1)
})

test('a fold that cannot recall any source leaves the sender unmuted and does not repost their messages', {
  skip: !redisAvailable && 'local Redis required',
}, async t => {
  const redis = await createAgentRedisFixture(t, 'moderation-fold-rejected')
  const account = { platform: 'qq', namespace: 'global', id: '19006402' }
  const target = { kind: 'group', id: '3106402', account }
  const binding = { target, source: 'configured', id: 'group', revision: '1', connectionId: 'main', agentId: 'daily', personaId: 'default' }
  const messages = ['这是第一段普通对话', '这是第二段普通对话'].map((text, i) => ({
    version: 1, conversation: target, sender: { ...account, id: '3306402' }, messageId: '338164' + i, occurredAt: Date.now(),
    mentions: [], text, parts: [{ kind: 'text', text }],
  }))
  const attempts = [], state = {
    revision: '1', values: { ...defaultAgentGroupPolicy, rules: { 'groupModeration.compoundRules': [{
      name: '合成折叠', enabled: true, burstCount: 2, windowSeconds: 5, maxLength: 0, maxLines: 0, totalLength: 0, totalLines: 0,
      recall: true, forward: true, muteSeconds: 30,
    }] } },
  }
  const service = createAgentGroupModeration({
    redis: redis.storage, loadPolicy: async () => state, isCurrent: () => true, allowsText: () => true,
    async source(_target, id) { return messages.find(message => message.messageId === id) },
    async canModerate() { return true },
    async dispatch(_binding, _source, action) { attempts.push(action); return { state: 'failed', code: 'fixture_rejected' } },
    async model() { assert.fail('local rules require no model') },
    async forward() { attempts.push('forward') },
    observe() {},
  })
  t.after(() => service.stop())
  for (const message of messages) await service.observe(message, binding)
  for (let count = 0; count < 50 && attempts.length < 2; count++) await delay(20)
  await service.stop()
  assert.deepEqual(attempts, ['recall', 'recall'])
})
