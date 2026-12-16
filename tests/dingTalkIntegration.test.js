import assert from 'node:assert/strict'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { normalizeDingTalkMessage } from '../dist/backend/adapters/dingTalkConnection.js'
import { openDingTalkMcpBridge } from '../dist/backend/bootstrap/dingTalkMcpBridge.js'
import { readStandaloneMemorySpaces } from '../dist/backend/bootstrap/standaloneMemorySpaces.js'
import { describeStandaloneAgentTopology, prepareStandaloneAgentTopologyChange } from '../dist/backend/bootstrap/standaloneAgentConsoleTopology.js'
import { createStandaloneAgentCandidateValidator } from '../dist/backend/bootstrap/standaloneAgentConfig.js'
import { readDingTalkReplyPolicy } from '../dist/backend/bootstrap/standaloneDingTalkConfig.js'
import { createAgentSharedSpaces } from '../dist/backend/modules/memory/infrastructure/agentSharedSpaces.js'
import { account, callback, connection, group, openLoopbackStream, privateTarget, sendCallback, waitFor } from './helpers/dingTalkStreamFixture.js'

const reply = target => ({ version: 1, kind: 'message.send', target, replyTo: 'callback-1',
  parts: [{ kind: 'text', text: '请以当前源码为准。' }] })

test('DingTalk Stream confirms filtered callbacks and waits for Core admission of a real mention', { timeout: 8000 }, async t => {
  assert.equal(normalizeDingTalkMessage(connection, { ...callback, senderCorpId: 'other' }), undefined)
  assert.equal(normalizeDingTalkMessage(connection, { ...callback, robotCode: 'other-robot' }), undefined)
  const events = []
  let approved = true
  const arrived = Promise.withResolvers(), admission = Promise.withResolvers()
  const { dingtalk, network, connected } = await openLoopbackStream(t, { canUse: target => approved && target.id === group.id })
  await dingtalk.start(async event => {
    events.push(event)
    arrived.resolve()
    await admission.promise
  })
  const client = await connected
  for (const [index, isInAtList] of [false, undefined, 'true'].entries()) {
    const ordinary = { ...callback, msgId: 'ordinary-' + index, isInAtList, text: { content: '@测试助手' } }
    const normalized = normalizeDingTalkMessage(connection, ordinary)
    assert.equal(normalized.directedToAccount, false)
    assert.deepEqual(normalized.mentions, [])
    await sendCallback(client, ordinary)
    assert.equal(events.length, 0)
  }
  let acknowledged = false
  const ack = sendCallback(client, callback).then(() => { acknowledged = true })
  await arrived.promise
  assert.equal(events.length, 1)
  assert.equal(acknowledged, false)
  assert.equal(events[0].message.sender.id, 'employee-1')
  assert.deepEqual(events[0].message.conversation, group)
  assert.equal(events[0].message.directedToAccount, true)
  assert.deepEqual(events[0].message.mentions, [account])
  admission.resolve()
  await ack

  assert.equal((await dingtalk.actions.send(reply(group))).state, 'sent')
  assert.deepEqual(network.at(-1).body, { robotCode: account.id, msgKey: 'sampleText',
    msgParam: '{"content":"请以当前源码为准。"}', openConversationId: group.id })
  approved = false
  assert.equal((await dingtalk.actions.send(reply(group))).state, 'failed')
  assert.equal(network.length, 3)
})

test('DingTalk reply mode and independent user and group lists gate Stream admission and delivery', { timeout: 8000 }, async t => {
  for (const mode of ['both', 'private', 'group']) await t.test(mode, async t => {
    const replyPolicy = readDingTalkReplyPolicy({ mode, requireMention: false, allowUserIds: ['employee-1', 'employee-2'],
      denyUserIds: ['employee-2'], allowGroupIds: [group.id, 'denied-group', 'unbound-group'], denyGroupIds: ['denied-group'] })
    const { dingtalk, network, connected } = await openLoopbackStream(t, { replyPolicy, canUse: target => target.id !== 'unbound-group' })
    const messages = []
    await dingtalk.start(async event => { messages.push(event.message) })
    const client = await connected
    const cases = [
      [{}, mode !== 'private'],
      [{ conversationType: '1' }, mode !== 'group'],
      [{ senderStaffId: 'employee-2', isInAtList: true }, false],
      [{ senderStaffId: 'employee-3' }, false],
      [{ conversationType: '1', senderStaffId: 'employee-2' }, false],
      [{ conversationId: 'denied-group', isInAtList: true }, false],
      [{ conversationId: 'other-group' }, false],
      [{ conversationId: 'unbound-group' }, false],
    ]
    const admitted = []
    for (const [index, [data, allowed]] of cases.entries()) {
      const msgId = 'policy-' + index
      await sendCallback(client, { ...callback, isInAtList: false, ...data, msgId })
      if (allowed) admitted.push(msgId)
      assert.deepEqual(messages.map(row => row.messageId), admitted)
    }
    assert.deepEqual(messages.map(row => row.directedToAccount), messages.map(row => row.conversation.kind === 'private'))
    for (const [target, allowed] of [[group, mode !== 'private'], [privateTarget, mode !== 'group'],
      [{ ...group, id: 'denied-group' }, false], [{ ...privateTarget, id: 'employee-2' }, false]]) {
      const before = network.length
      assert.equal((await dingtalk.actions.send(reply(target))).state, allowed ? 'sent' : 'failed')
      if (!allowed) assert.equal(network.length, before)
    }
    if (mode !== 'group') assert.deepEqual(network.at(-1).body.userIds, [privateTarget.id])
  })
})

test('published MCP invokes only the configured DWS identity, tool and data scope', async t => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const cli = { command: 'dws', profile: 'employee-1', corpId: account.namespace, userId: 'employee-1',
    mcpId: '42', tool: 'read_doc', fixed: { documentId: 'public-for-this-group' }, resultFields: ['title', 'body'] }
  let authorized = true, observed = 0
  const server = await openDingTalkMcpBridge(cli, serverTransport, async (config, args) => {
    if (args[0] === 'auth') return { authenticated: true, corp_id: account.namespace, user_id: authorized ? 'employee-1' : 'someone-else' }
    assert.equal(config.profile, account.namespace + ':employee-1')
    if (args[2] === 'tools') return { tools: [{ name: 'read_doc', inputSchema: { type: 'object', properties: { documentId: { type: 'string' } } },
      annotations: { readOnlyHint: true } }] }
    observed++
    assert.deepEqual(JSON.parse(args[6]), { documentId: 'public-for-this-group' })
    return { mcpId: '42', tool: 'read_doc', result: { structuredContent: { title: '文档', body: '已知事实', privateField: 'hidden' } } }
  })
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(clientTransport)
  t.after(async () => { await client.close(); await server.close() })
  assert.deepEqual((await client.listTools()).tools.map(row => row.name), ['read_doc'])
  await assert.rejects(client.callTool({ name: 'read_doc', arguments: { documentId: 'another-doc' } }))
  const result = await client.callTool({ name: 'read_doc', arguments: {} })
  assert.deepEqual(JSON.parse(result.content[0].text), { title: '文档', body: '已知事实' })
  authorized = false
  await assert.rejects(client.callTool({ name: 'read_doc', arguments: {} }))
  assert.equal(observed, 1)
})

test('shared memory scope uses explicit aliases and never maps a group to a private audience', () => {
  const qq = { id: 'qq-work', account: { platform: 'qq', namespace: 'global', id: '12345' }, memorySpaceId: 'engineering' }
  const spaces = readStandaloneMemorySpaces([{ id: 'engineering', groups: [{ connectionId: connection.id, conversationId: group.id }],
    privateUsers: [{ id: 'person', aliases: [{ connectionId: connection.id, conversationId: 'employee-1' },
      { connectionId: qq.id, conversationId: '56789' }] }] }], [connection, qq], () => true)
  const privateDing = { ...group, kind: 'private', id: 'employee-1' }
  const privateQq = { account: qq.account, kind: 'private', id: '56789' }
  assert.deepEqual(spaces.scope(privateDing, { ...account, id: 'employee-1' }, 'engineering'),
    spaces.scope(privateQq, { ...qq.account, id: '56789' }, 'engineering'))
  assert.notEqual(spaces.scope(group, { ...account, id: 'employee-1' }, 'engineering').audience,
    spaces.scope(privateDing, { ...account, id: 'employee-1' }, 'engineering').audience)
  assert.equal(spaces.scope(privateDing, { ...account, id: 'someone-else' }, 'engineering'), undefined)
  assert.equal(spaces.scope(privateQq, { ...qq.account, id: '56789' }, 'another-space'), undefined)
})

test('console candidate adds a DingTalk group, then configures a neutral persona and shared space', () => {
  const hosts = { host: 'version: 1\ninstance: test\nmodel: {baseUrl: "https://model.example/v1", name: test, apiKeyEnv: MODEL_KEY}\nconnections: [{id: qq, url: "ws://localhost:3001"}]\n',
    bindings: 'version: 1\nagents: [{id: shiloh, personaId: default}]\nconnections: [{id: qq, platform: qq, namespace: global, accountId: "12345"}]\nbindings: []\n',
    personas: undefined }
  const added = prepareStandaloneAgentTopologyChange(hosts, { kind: 'connection.dingtalk.add', agentId: 'shiloh',
    connection: { id: 'work', accountId: account.id, namespace: account.namespace, name: '助手', clientIdEnv: 'DING_KEY', clientSecretEnv: 'DING_SECRET' },
    conversations: [{ kind: 'group', conversationId: group.id }] })
  assert.match(added.sources.host, /transport: dingtalk-stream/)
  const next = prepareStandaloneAgentTopologyChange(added.sources, { kind: 'connection.settings', connectionId: 'work',
    personaId: 'assistant:none', memorySpaceId: 'engineering', sharedGroups: [group.id] })
  assert.match(next.sources.bindings, /personaId: null/)
  assert.match(next.sources.host, /memorySpaces/)
  const validate = createStandaloneAgentCandidateValidator('agent-host.yaml', {}, { requireCredentials: false })
  assert.doesNotThrow(() => validate(next.sources))
  assert.deepEqual(describeStandaloneAgentTopology(next.sources).connections.find(row => row.id === connection.id),
    { id: connection.id, account, transport: 'dingtalk-stream' })
  assert.throws(() => prepareStandaloneAgentTopologyChange(next.sources, { kind: 'connection.dingtalk.reply-policy',
    connectionId: connection.id, replyPolicy: { mode: 'group' } }))
})

test('DingTalk policy rejects unknown modes and fields, malformed IDs, and oversized or duplicate lists', () => {
  for (const policy of [{ mode: 'public' }, { requireMention: 'false' }, { allowUsers: [] }, { denyUserIds: 'someone' },
    { allowGroupIds: [0] }, { allowUserIds: ['0'] }, { denyGroupIds: [' group '] }, { allowUserIds: ['one', 'one'] },
    { denyUserIds: Array.from({ length: 257 }, (_, index) => `user-${index}`) }]) {
    assert.throws(() => readDingTalkReplyPolicy(policy))
  }
})

test('a private follow-up crosses platforms only for the linked person and loses revoked source evidence', async () => {
  const privateDing = { ...group, kind: 'private', id: 'employee-1' }
  const privateQq = { account: { platform: 'qq', namespace: 'global', id: '12345' }, kind: 'private', id: '56789' }
  const known = [privateDing, privateQq]
  const store = new Map(), frames = []
  let revoked = false
  const spaces = createAgentSharedSpaces({
    get: async key => store.get(key), set: async (key, value) => store.set(key, value),
    available: target => known.some(row => row.id === target.id),
    scope: (target, author) => known.some(row => row.id === target.id && row.kind === target.kind) && target.id === author.id
      ? { space: 'engineering', audience: 'private:linked-person' } : undefined,
    binding: target => ({ source: 'configured', id: target.id, revision: 'one', agentId: 'assistant', personaId: 'default',
      connectionId: target.account.platform, target }),
    async sourceAvailable(source, summary) { assert.ok(summary); return !revoked && known.some(target => target.id === source.binding.target.id) },
    allowsText: () => true,
    async model(request, guard) {
      await guard.ensureCurrent()
      const data = JSON.parse(request.messages[1].content)
      frames.push(data)
      const output = 'current' in data ? (data.current.includes('明天') ? { kind: 'topic', memory: '明天下午有一场面试。' } : {}) :
        data.memories.length ? { answer: '面试结束了，聊得怎么样？', refs: [1] } : { answer: '祝你面试顺利。', refs: [] }
      return { choices: [{ message: { content: JSON.stringify(output) } }] }
    },
  })
  const guard = { signal: AbortSignal.timeout(4000), isCurrent: () => true, ensureCurrent: async () => {} }
  const prompt = (conversation, text) => ({ version: 1, conversation, sender: { ...conversation.account, id: conversation.id },
    messageId: 'source-' + conversation.id, occurredAt: Date.now(), text, parts: [{ kind: 'text', text }], mentions: [], directedToAccount: true })
  const first = await spaces.answer(prompt(privateDing, '明天下午要面试，有点紧张。'), {}, guard)
  await first.delivered({ state: 'sent', messageId: 'receipt' })
  assert.equal(store.size, 1)
  assert.doesNotMatch([...store.values()][0], /有点紧张/u)
  const resumed = await spaces.answer(prompt(privateQq, '面完了'), {}, guard)
  assert.match(resumed.text, /面试结束/u)
  assert.equal(await spaces.answer(prompt(group, '面完了'), {}, guard), undefined)
  revoked = true
  await assert.rejects(resumed.ensureCurrent())
  assert.equal(await spaces.answer(prompt(privateQq, '面完了'), {}, guard), undefined)
  assert.ok(frames.some(data => data.memories?.some(row => row.text === '明天下午有一场面试。')))
})
