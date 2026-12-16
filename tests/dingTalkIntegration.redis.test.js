import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeDingTalkMessage } from '../dist/backend/adapters/dingTalkConnection.js'
import { openStandaloneDingTalkReplyPolicies } from '../dist/backend/bootstrap/standaloneDingTalkReplyPolicies.js'
import { readDingTalkReplyPolicy } from '../dist/backend/bootstrap/standaloneDingTalkConfig.js'
import { resolveAgentTextTriggerConfig } from '../dist/backend/modules/conversation/infrastructure/agentTextTriggerConfig.js'
import { agentBindingToken } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { createAgentInbox } from '../dist/backend/modules/runtime/infrastructure/agentInbox.js'
import { createAgentBindingDirectory, createAgentRuntime } from '../dist/backend/core/index.js'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'
import { account, callback, connection, group, openLoopbackStream, privateTarget, sendCallback, waitFor } from './helpers/dingTalkStreamFixture.js'

test('normal Core ingress claims and delivers one scoped answer per account and message', { skip: !redisAvailable, timeout: 12_000 }, async t => {
  const redis = await createAgentRedisFixture(t, 'ding-repo-inbox')
  const qq = { platform: 'qq', namespace: 'global', id: '12345' }
  const accounts = [account, qq], routes = [group, { account: qq, kind: 'group', id: '67890' }]
  const bindings = createAgentBindingDirectory({ version: 1, agents: [{ id: 'assistant', personaId: 'default' }],
    connections: accounts.map((row, i) => ({ id: 'conn' + i, platform: row.platform, namespace: row.namespace, accountId: row.id })),
    bindings: routes.map((row, i) => ({ connectionId: 'conn' + i, agentId: 'assistant', kind: row.kind, conversationId: row.id })),
  }, 'test-v1')
  const receive = [], sent = [], observed = []
  const adapters = accounts.map((row, i) => ({ id: 'conn' + i, account: row, botUserId: row.id, botName: '测试机器人',
    async start(accept) { receive[i] = accept }, isReady: () => !!receive[i], stop() { receive[i] = undefined },
    actions: { async send(action, guard) {
      await guard.ensureCurrent?.()
      assert.equal(guard.isCurrent(), true)
      sent.push(action)
      return { state: 'sent', messageId: 'reply-' + sent.length }
    } },
  }))
  const host = createAgentRuntime({ storage: redis.storage, adapters, unifiedGroupChat: true, isExecutionCurrent: redis.isCurrent,
    logger: { info() {}, warn() {}, error() {} }, getExecutionConfig: () => ({}), YTapi: async () => ({ error: 'unused' }),
    getSection: () => ({ enabled: true, allGroups: true, reflection: { enabled: false }, rhythm: { enabled: false },
      wake: { probability: 0, proactiveProbability: 0 }, turn: { minSendGapMs: 0, maxTurnsPerDay: 100 } }),
    resolvePersona(target) { const binding = bindings.resolve(target); return binding ? { binding, persona: { name: '测试助手' }, systemContent: '' } : undefined },
    repositoryKnowledge: { available: () => true, async answer(incoming, _persona, guard) {
      await guard.ensureCurrent()
      observed.push(incoming.conversation.account.platform)
      return { text: '依据当前源码，研发自测默认关闭。', isCurrent: guard.isCurrent, delivered() {} }
    } },
  })
  try {
    await host.start()
    for (const [i, target] of routes.entries()) {
      const text = '研发自测默认开吗'
      const message = { version: 1, conversation: target, sender: { ...target.account, id: i === 0 ? 'employee-1' : '99887' },
        messageId: 'same-native-id', occurredAt: Date.now(), text, parts: [{ kind: 'text', text }],
        mentions: [target.account], directedToAccount: true }
      await receive[i]({ kind: 'message', message })
      await receive[i]({ kind: 'message', message })
    }
    for (let i = 0; sent.length < 2 && i < 200; i++) await delay(20)
    assert.deepEqual(sent.map(row => row.target.account.platform).sort(), ['dingtalk', 'qq'])
    assert.deepEqual(observed.sort(), ['dingtalk', 'qq'])
    assert.ok(sent.every(row => row.replyTo === 'same-native-id' && row.parts[0].text.includes('研发自测')))
  } finally { await host.stop() }
})

test('DingTalk Core rechecks queued and in-flight replies when policies change on the same Stream', { skip: !redisAvailable, timeout: 15_000 }, async t => {
  const redis = await createAgentRedisFixture(t, 'ding-reply-policy')
  const inbox = createAgentInbox(redis.storage)
  const bindings = createAgentBindingDirectory({ version: 1, agents: [{ id: 'assistant', personaId: 'default' }],
    connections: [{ id: connection.id, platform: account.platform, namespace: account.namespace, accountId: account.id }],
    bindings: [group, privateTarget].map(target => ({ connectionId: connection.id, agentId: 'assistant', kind: target.kind, conversationId: target.id })),
  }, 'reply-policy-v1')
  const replyPolicy = readDingTalkReplyPolicy({ requireMention: false, denyUserIds: ['employee-2'] })
  const policyOptions = { storage: redis.storage, connections: [{ connection, replyPolicy }], privateChatEnabled: true }
  const policies = await openStandaloneDingTalkReplyPolicies(policyOptions)
  const { dingtalk, network, connected } = await openLoopbackStream(t, {
    getReplyPolicy: () => policies.current(connection.id), canUse: target => !!bindings.resolve(target),
  })
  const textTrigger = { mode: 'strict' }
  const queue = { account, kind: 'group' }
  const stale = normalizeDingTalkMessage(connection, { ...callback, senderStaffId: 'employee-2', msgId: 'stale-queued',
    text: { content: '旧规则允许的消息' } })
  const bindingToken = JSON.stringify([agentBindingToken(bindings.resolve(group)), '', 'text-trigger-v1',
    JSON.stringify(resolveAgentTextTriggerConfig(textTrigger))])
  await inbox.accept({ event: { kind: 'message', message: stale }, bindingToken }, queue)
  assert.equal((await inbox.next(queue)).entry.event.message.messageId, stale.messageId)

  const repositoryRequests = [], ordinaryRequests = []
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const inFlightText = '模型处理中修改成员名单'
  const host = createAgentRuntime({ storage: redis.storage, adapters: [dingtalk], isExecutionCurrent: redis.isCurrent,
    textTrigger, unifiedGroupChat: true, privateChatEnabled: true,
    logger: { info() {}, warn() {}, error() {} }, getExecutionConfig: () => ({}),
    memorySystem: { enabled: false }, midtermMemory: { enabled: false }, episodicMemory: { enabled: false }, groupMemory: { enabled: false },
    getSection: () => ({ enabled: true, allGroups: true, reflection: { enabled: false }, rhythm: { enabled: false },
      wake: { probability: 0, proactiveProbability: 0 }, turn: { minSendGapMs: 0, maxTurnsPerDay: 100 } }),
    resolvePersona(target) { const binding = bindings.resolve(target); return binding && { binding, persona: { name: '测试助手' }, systemContent: '' } },
    async YTapi(request) {
      const prompt = JSON.stringify(request.messages)
      ordinaryRequests.push(prompt)
      if (prompt.includes(inFlightText)) { entered.resolve(); await release.promise }
      return { choices: [{ message: { content: '这是普通文字回复。' } }] }
    },
    repositoryKnowledge: { available: target => target.kind === 'group', async answer(incoming, _persona, guard) {
      await guard.ensureCurrent()
      repositoryRequests.push(incoming.messageId)
      if (incoming.messageId === 'repo') {
        assert.equal(incoming.directedToAccount, false)
        assert.deepEqual(incoming.mentions, [])
        return { text: '这是依据仓库的回答。', isCurrent: guard.isCurrent, delivered() {} }
      }
    } },
  })
  try {
    await host.start()
    const client = await connected
    await waitFor(dingtalk.isReady, 'Stream readiness')
    await host.resumePendingWork()
    await waitFor(async () => !await inbox.next(queue), 'recovered inbox to drain')
    assert.deepEqual(repositoryRequests, [])
    assert.deepEqual(ordinaryRequests, [])
    await sendCallback(client, { ...callback, senderStaffId: 'employee-2', msgId: 'blocked-live' })
    assert.equal(await inbox.canReply(group, 'blocked-live'), false)

    for (const [target, msgId, content] of [[group, 'repo', '当前实现是什么？'],
      [group, 'chat', '这是一句没有点名的群聊。'], [privateTarget, 'direct', '这是一句普通私聊。']]) {
      await sendCallback(client, { ...callback, msgId, isInAtList: false, text: { content }, conversationType: target.kind === 'group' ? '2' : '1' })
      await waitFor(() => inbox.isTextReplyConfirmed(target, msgId), msgId + ' reply confirmation')
    }
    assert.deepEqual(repositoryRequests, ['repo', 'chat'])
    assert.equal(ordinaryRequests.length, 2)
    assert.match(ordinaryRequests[0], /没有点名的群聊/u)
    assert.match(ordinaryRequests[1], /普通私聊/u)
    assert.deepEqual(network.filter(request => request.url.includes('/robot/')).map(({ body }) => ({
      target: body.openConversationId ?? body.userIds[0], text: JSON.parse(body.msgParam).content,
    })), [{ target: group.id, text: '这是依据仓库的回答。' }, { target: group.id, text: '这是普通文字回复。' },
      { target: privateTarget.id, text: '这是普通文字回复。' }])

    await sendCallback(client, { ...callback, msgId: 'in-flight', text: { content: inFlightText } })
    await entered.promise
    const request = { params: { connectionId: connection.id }, query: {} }
    const context = { ensureCurrent() { assert.equal(redis.isCurrent(), true) } }
    const readRule = policies.services.find(service => service.method === 'GET')
    const writeRule = policies.services.find(service => service.method === 'PUT')
    const { value: before } = await readRule.handle(request, context)
    const revised = { ...replyPolicy, denyUserIds: ['employee-1', 'employee-2'] }
    const { value: saved } = await writeRule.handle({ ...request, body: { revision: before.revision, replyPolicy: revised } }, context)
    assert.deepEqual(saved.replyPolicy, revised)
    release.resolve()
    await waitFor(async () => !await inbox.next(queue), 'live policy to block in-flight reply')
    assert.equal(await inbox.isTextReplyConfirmed(group, 'in-flight'), false)
    assert.equal(network.filter(request => request.url.includes('/robot/')).length, 3)
    await sendCallback(client, { ...callback, msgId: 'blocked-by-save' })
    assert.equal(await inbox.canReply(group, 'blocked-by-save'), false)
    await sendCallback(client, { ...callback, msgId: 'allowed-by-save', senderStaffId: 'employee-3', isInAtList: false })
    await waitFor(() => inbox.isTextReplyConfirmed(group, 'allowed-by-save'), 'reply on the existing Stream')
    assert.equal(network.filter(request => request.url.endsWith('/connections/open')).length, 1)
    assert.deepEqual((await openStandaloneDingTalkReplyPolicies(policyOptions)).current(connection.id), revised)
  } finally { release.resolve(); await host.stop() }
})
