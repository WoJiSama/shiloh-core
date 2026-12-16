import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { extractQqMediaShare } from '../../src/adapters/qqMediaShare.js'
import { decodeQqIncomingMessage } from '../../src/adapters/qqMessage.js'
import { isQqKernelConversation, routeStandaloneQqMessage } from '../../src/bootstrap/standaloneQqMessageIngress.js'
import type { ConversationAddress } from '../../src/contracts/agentBinding.js'
import type { AgentMediaRelayPlan } from '../../src/contracts/agentMediaRelay.js'
import type { AgentMediaRelayProvider } from '../../src/contracts/agentMediaRelayWorkflow.js'
import type { AgentVideoCard } from '../../src/contracts/agentVideoCard.js'
import type { KernelModelRequest, KernelToolContext, KernelTurnTrace } from '../../src/contracts/agentKernel.js'
import type { AgentToolContext } from '../../src/contracts/agentTool.js'
import type { PlatformConnectionAdapter, PlatformConversationEvent } from '../../src/contracts/platformConnection.js'
import type { IncomingMessage, MessageActionOptions } from '../../src/contracts/platformMessage.js'
import type { QqKernelSettings } from '../../src/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../src/contracts/unifiedStorage.js'
import { createAgentRuntime, type AgentRuntimeOptions } from '../../src/core/agentRuntime.js'
import { createQqExtensionRegistryFromLegacyTools, resolveQqExtensionScopePolicy } from '../../src/modules/extensions/infrastructure/qqExtensionBridge.js'
import { createAgentKernel } from '../../src/modules/kernel/infrastructure/agentKernel.js'
import { agentMediaSharePageUrl } from '../../src/modules/media/infrastructure/agentMediaRelayReference.js'
import { createAgentPixivTools } from '../../src/modules/media/infrastructure/agentPixivTools.js'
import { createAgentVideoSearchTools } from '../../src/modules/media/infrastructure/agentVideoSearchTools.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../src/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter } from '../../src/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { conversationAddressKey, createAgentBindingDirectory } from '../../src/modules/runtime/domain/agentBindings.js'
import { createAgentInbox } from '../../src/modules/runtime/infrastructure/agentInbox.js'
import { createSqliteUnifiedStorage } from '../../src/modules/storage/infrastructure/sqliteUnifiedStorage.js'

const { createAgentRedisFixture, redisAvailable } = await import(new URL('../../../tests/helpers/agentRedis.js', import.meta.url).href) as {
  createAgentRedisFixture(t: TestContext, instance: string): Promise<{ storage: AgentRuntimeOptions['storage']; isCurrent(): boolean }>
  redisAvailable: boolean
}
const redisTest = { skip: !redisAvailable, timeout: 15_000 }
const groupId = '90001', humanId = '123450001', ownerId = '123450002'
const groupScope = { trustDomain: 'public', agentId: 'fixture', scopeKind: 'group', scopeId: groupId } satisfies UnifiedScopeKey
const videoUrl = 'https://www.bilibili.com/video/BV1H7Gq6zEiC'
const douyinUrl = 'https://www.douyin.com/video/7482233445566778899'
const card: AgentVideoCard = { provider: 'bilibili', id: 'BV1H7Gq6zEiC', title: '测试视频', author: '作者', durationSeconds: 32, pageUrl: videoUrl }
const thumbnail = { id: '1'.repeat(32), kind: 'image', mime: 'image/jpeg', sizeBytes: 16, sha256: '2'.repeat(64) } as const
const video = { id: '3'.repeat(32), kind: 'video', mime: 'video/mp4', sizeBytes: 64, sha256: '4'.repeat(64) } as const
const plan: AgentMediaRelayPlan = { version: 1, items: [{ parts: [{ kind: 'image', artifact: thumbnail }] },
  { parts: [{ kind: 'video', artifact: video, thumbnail }] }] }
const image = { mime: 'image/jpeg', base64: '/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKpAB//Z' } as const

async function waitFor(check: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 5_000
  while (Date.now() < end) {
    if (await check()) return
    await delay(15)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

async function fixture(t: TestContext, options: {
  readonly platform?: 'qq' | 'dingtalk'
  readonly settings?: QqKernelSettings
  readonly twoAccounts?: boolean
  readonly privateChat?: boolean
  readonly autoRelay?: boolean
  readonly groupLog?: boolean
  readonly legacyReplies?: boolean
  readonly legacyTextGroups?: boolean
  readonly beforeDownload?: () => Promise<void>
} = {}) {
  let stop: (() => Promise<void>) | undefined
  t.after(() => stop?.())
  const redis = await createAgentRedisFixture(t, 'qq-media-kernel')
  const inbox = createAgentInbox(redis.storage)
  const sqlite = createSqliteUnifiedStorage()
  t.after(() => sqlite.close())
  const settings = options.settings ?? DEFAULT_QQ_KERNEL_SETTINGS
  const signal = new AbortController().signal
  const senders = new Map<string, (event: PlatformConversationEvent) => Promise<void>>()
  const sources = new Map<string, { message: IncomingMessage; segments?: unknown }>()
  const sent: { kind: string; target: ConversationAddress; body: unknown }[] = []
  const preparedPages: string[] = []
  const legacyRequests: unknown[] = []
  const kernelRequests: KernelModelRequest[] = []
  const traces: KernelTurnTrace[] = []
  const contexts: { kernel: KernelToolContext; legacy: AgentToolContext }[] = []
  const replies: string[] = []
  const admissions: string[] = []
  const routerCalls: string[] = []
  const governanceChecks: string[] = []
  const mirrored: string[] = []
  let nextTool: { name: string; args: Record<string, unknown> } | undefined
  let messageSequence = 100
  const logger = { info() {}, warn() {}, error() {} }
  const sourceKey = (target: ConversationAddress, id: string) => JSON.stringify([conversationAddressKey(target), id])
  async function deliver(kind: string, target: ConversationAddress, body: unknown, guard?: MessageActionOptions) {
    assert.ok(guard?.isCurrent?.())
    await guard?.ensureCurrent?.()
    assert.ok(guard?.isCurrent?.())
    sent.push({ kind, target, body })
    return { state: 'sent', messageId: `sent-${sent.length}` } as const
  }

  const targets = (options.twoAccounts ? ['123450003', '123450004'] : ['123450003']).map(id => ({
    account: { platform: options.platform ?? 'qq', namespace: 'global', id },
    kind: options.privateChat ? 'private' : 'group', id: options.privateChat ? ownerId : groupId,
  }) satisfies ConversationAddress)
  const adapters = targets.map(({ account }, index): PlatformConnectionAdapter => ({
    id: `qq-${index}`, account, botUserId: account.id, botName: '希洛',
    isReady: () => senders.has(account.id),
    async start(accept) { senders.set(account.id, accept) },
    stop() { senders.delete(account.id) },
    async readMessage(target, id, guard) {
      if (guard?.isCurrent?.() !== false) return sources.get(sourceKey(target, id))?.message
    },
    async readMediaShare(target, id, guard) {
      const source = sources.get(sourceKey(target, id))
      if (!source || guard.isCurrent?.() === false || !await guard.allowsSource(source.message)) return undefined
      const share = extractQqMediaShare(source.segments ?? [], source.message.text)
      return share && { message: source.message, share }
    },
    actions: {
      send: (action, guard) => deliver('message', action.target, action.parts, guard),
      sendVideoCard: (action, guard) => deliver('video-card', action.target, action.card, guard),
      sendMediaRelay: (action, guard) => deliver('media-relay', action.target, action.plan, guard),
    },
  }))
  const bindings = createAgentBindingDirectory({
    version: 1,
    agents: [{ id: groupScope.agentId, personaId: 'default' }],
    connections: adapters.map(({ id, account }) => ({ id, platform: account.platform, namespace: account.namespace, accountId: account.id })),
    bindings: targets.map(({ kind, id }, index) => ({ connectionId: adapters[index]!.id, kind, conversationId: id, agentId: groupScope.agentId })),
  }, 'fixture-revision')
  const prepare: AgentMediaRelayProvider['prepare'] = async (share, guard) => {
    await guard.ensureCurrent?.()
    return { status: 'ready', pageUrl: agentMediaSharePageUrl(share), infoText: '测试媒体', plan, async release() {} }
  }
  const host = createAgentRuntime({
    storage: redis.storage, adapters, logger, signal, isExecutionCurrent: redis.isCurrent,
    isLegacyAutonomyRetired: () => !options.legacyReplies,
    isConversationOwnedByKernel: (target, senderId) => isQqKernelConversation(target, senderId, settings, ownerId),
    privateChatEnabled: true, unifiedGroupChat: !options.legacyTextGroups, useTextGroup: () => options.legacyTextGroups === true,
    getSection: () => ({ enabled: options.legacyReplies === true, wake: { batchWindowMs: 0 } }), getExecutionConfig: () => ({}),
    resolvePersona(target) {
      const binding = bindings.resolve(target)
      return binding && { binding, persona: { name: '希洛' }, systemContent: '你是希洛。' }
    },
    async YTapi(request) { legacyRequests.push(request); return { choices: [{ message: { content: '旧对话回复' } }] } },
    allowsText: text => !text.includes('RESTRICTED_TEXT'),
    mediaRelay: { enabled: options.autoRelay === true, providers: ['bilibili', 'douyin'] },
    mediaRelayProvider: { async prepare(share, guard) {
      const prepared = await prepare(share, guard)
      preparedPages.push(prepared.pageUrl)
      return prepared
    } },
    chatCommands: { operators: [ownerId], blocked: ['123450005'] },
    dice: { enabled: true }, groupLog: { enabled: options.groupLog === true },
    bilibiliQuality: { enabled: true, masters: [{ platform: 'qq', namespace: 'global', id: ownerId }] },
    bilibiliAuthService: {
      async status() { return { authorized: false } }, async credential() { return undefined },
      async start() { throw new Error('Fixture does not start a login') }, async logout() {}, async close() {},
    },
    bilibiliQualityProviderFor: () => undefined,
    magnetSearch: { enabled: true }, magnetSearchProvider: { async search() { return '测试索引结果' } },
  })
  stop = host.stop
  const legacyIngest = t.mock.method(host.runtime, 'ingest')

  const videoTools = createAgentVideoSearchTools({ enabled: true }, {
    storage: redis.storage, provider: { async search() { return { items: [card] } }, async resolve() { return card } },
    attachmentProvider: { async prepare(share, guard) {
      const result = await prepare(share, guard)
      await options.beforeDownload?.()
      return result
    } },
  })
  const pixivTools = createAgentPixivTools({ enabled: true }, {
    storage: redis.storage, relayProvider: { prepare },
    provider: {
      async search({ keyword }) {
        return { keyword, mode: 'artworks', order: 'newest', orderSource: 'native', total: 1,
          items: [{ id: '123456', title: '测试插画', userName: '画师', pageCount: 1, xRestrict: 0, bookmarkCount: 2 }] }
      },
      async renderList() { return image },
    },
  })
  const registry = createQqExtensionRegistryFromLegacyTools({
    tools: [...(videoTools.builtIn ?? []), ...(pixivTools.builtIn ?? [])],
    buildLegacyContext(kernel) {
      const legacy = host.buildKernelToolContext(kernel)
      assert.ok(legacy, 'QQ extensions receive the live binding')
      contexts.push({ kernel, legacy })
      return legacy
    },
  })
  const kernel = createAgentKernel({
    storage: sqlite, defaultModel: 'fixture', baseSystemPrompt: '你是希洛。',
    toolResolver: ({ platform, scope }) => registry.resolveTools({ platform, scope, policy: resolveQqExtensionScopePolicy(settings, scope) }).tools,
    onTurnTrace(trace) { traces.push(trace) },
    modelProvider: {
      async *streamCompletion(request) {
        kernelRequests.push(request)
        const tool = nextTool
        nextTool = undefined
        if (tool) yield { type: 'tool_call_delta', index: 0, id: 'call', name: tool.name, argumentsDelta: JSON.stringify(tool.args) }
        else yield { type: 'text_delta', delta: 'Kernel 回复' }
      },
    },
  })
  if (!options.twoAccounts) sqlite.qq?.configureLegacyOwner({ accountId: adapters[0]!.account.id, agentId: groupScope.agentId })
  const router = createQqAgentKernelRouter({ agentId: groupScope.agentId, ownerUserId: ownerId, kernel, storage: sqlite, getSettings: () => settings })
  const target = targets[0]!

  function message(text: string, updates: Partial<IncomingMessage> = {}): IncomingMessage {
    const conversation = updates.conversation ?? target
    return { version: 1, conversation, sender: { ...conversation.account, id: conversation.kind === 'private' ? ownerId : humanId },
      messageId: String(++messageSequence), occurredAt: Math.floor(Date.now() / 1_000) * 1_000, text,
      parts: [{ kind: 'text', text }], mentions: [], directedToAccount: false, ...updates }
  }
  async function receive(incoming: IncomingMessage, segments?: unknown) {
    const { conversation, messageId } = incoming
    assert.ok(messageId)
    sources.set(sourceKey(conversation, messageId), { message: incoming, segments })
    const adapter = adapters.find(({ account }) => account.id === conversation.account.id)!
    await routeStandaloneQqMessage({ kind: 'message', message: incoming }, {
      adapter, ownerId, settings, signal,
      async accept(event) { admissions.push(messageId); await senders.get(adapter.account.id)!(event) },
      isExclusiveDeterministicCommand: host.isExclusiveDeterministicCommand, allowsKernelIncoming: host.allowsKernelIncoming,
      async handleGovernance() { governanceChecks.push(messageId); return false },
      allowsSecretText: () => true,
      async sendReply(text) { replies.push(text); return { state: 'sent', messageId: `reply-${replies.length}` } },
      mirrorOwnerMessage() { mirrored.push(messageId) },
      router: { async handleIncomingMessage(input) {
        assert.equal(await inbox.canReply(conversation, messageId), true, 'source is admitted before the QQ router runs')
        routerCalls.push(messageId)
        return router.handleIncomingMessage(input)
      } },
    })
  }
  async function recall(incoming: IncomingMessage) {
    await senders.get(incoming.conversation.account.id)!({ kind: 'recall', target: incoming.conversation, messageId: incoming.messageId! })
  }
  async function drain() {
    await waitFor(async () => {
      for (const { account, kind, id } of targets) {
        for (const queue of ['group-log', 'simulation', 'privacy', 'group'] as const) {
          if (await inbox.next({ account, kind: queue })) return false
        }
        if (kind === 'private' && await inbox.next({ account, kind, conversationId: id })) return false
      }
      return true
    }, 'legacy inbox acknowledgements')
    await host.runtime.drain()
  }
  async function callTool(incoming: IncomingMessage, name: string, args: Record<string, unknown>) {
    const traceCount = traces.length
    nextTool = { name, args }
    await receive(incoming)
    assert.equal(traces.length, traceCount + 1)
    assert.deepEqual(traces.at(-1)?.toolCalls.map(call => call.name), [name])
    return traces.at(-1)!.toolCalls[0]!.status
  }

  await host.start()
  return { host, inbox, sqlite, target, targets, sent, preparedPages, legacyIngest, legacyRequests, kernelRequests, contexts, replies,
    admissions, routerCalls, governanceChecks, mirrored, message, receive, recall, drain, callTool }
}

test('QQ addressed-only groups relay ambient Bilibili and Douyin links and QQ JSON cards', redisTest, async t => {
  const f = await fixture(t, { autoRelay: true })
  const bili = f.message(videoUrl), douyin = f.message(douyinUrl)
  const cardUrl = 'https://www.bilibili.com/video/BV1xx411c7mD'
  const segments = [{ type: 'json', data: { data: JSON.stringify({ app: 'com.tencent.structmsg', meta: { news: { jumpUrl: cardUrl } } }) } }]
  const json = decodeQqIncomingMessage({ self_id: f.target.account.id, message_type: 'group', group_id: groupId,
    user_id: humanId, message_id: '999', time: bili.occurredAt / 1_000, message: segments })
  assert.ok(json)
  assert.ok(json.parts.some(part => part.kind === 'extension' && part.type === 'json'))
  assert.equal(json.text, '')
  await f.receive(bili)
  await f.receive(douyin)
  await f.receive(json, segments)
  await f.drain()
  await waitFor(() => f.sent.length === 3, 'three media outbox deliveries')
  assert.deepEqual(f.preparedPages.sort(), [videoUrl, douyinUrl, cardUrl].sort())
  assert.deepEqual(f.sent.map(row => row.kind), ['media-relay', 'media-relay', 'media-relay'])
  assert.ok(f.sent.every(row => conversationAddressKey(row.target) === conversationAddressKey(f.target)))
  const working = await f.sqlite.working.listRecentMessages(groupScope)
  assert.deepEqual(working.map(({ role, platformMessageId, text }) => [role, platformMessageId, text]),
    [bili, douyin, json].map(({ messageId, text }) => ['user', messageId, text]))
  assert.deepEqual(f.admissions, f.routerCalls)
  assert.deepEqual(f.kernelRequests, [])
  assert.deepEqual(f.legacyRequests, [])
  assert.equal(f.legacyIngest.mock.callCount(), 0)
  assert.deepEqual(f.replies, [])
})

test('group-log admission forwards an ordinary Bilibili link to the media outbox', redisTest, async t => {
  const f = await fixture(t, { groupLog: true, autoRelay: true })
  await f.receive(f.message(videoUrl))
  await f.drain()
  await waitFor(() => f.sent.length === 1, 'media relay after group-log forwarding')
  assert.deepEqual(f.preparedPages, [videoUrl])
  assert.equal(f.sent[0]?.kind, 'media-relay')
  assert.deepEqual(f.replies, [])
  assert.deepEqual(f.legacyRequests, [])
  assert.equal(f.legacyIngest.mock.callCount(), 0)
  assert.deepEqual(f.kernelRequests, [])
})

test('an addressed group message with a link is relayed and receives exactly one model reply', redisTest, async t => {
  const f = await fixture(t, { autoRelay: true, legacyReplies: true })
  const addressed = f.message(`总结一下这个视频 ${videoUrl}`, { mentions: [f.target.account], directedToAccount: true })
  await f.receive(addressed)
  await f.drain()
  await waitFor(() => f.sent.length > 0, 'relay for the addressed source')
  assert.equal(await f.inbox.canReply(f.target, addressed.messageId!), true)
  assert.deepEqual(f.sent.map(row => row.kind), ['media-relay'])
  assert.deepEqual(f.admissions, [addressed.messageId])
  assert.deepEqual(f.replies, ['Kernel 回复'])
  assert.equal(f.kernelRequests.length, 1)
  assert.deepEqual(f.legacyRequests, [])
  assert.equal(f.legacyIngest.mock.callCount(), 0)
})

test('exclusive commands and filtered inputs stay at the host, including privacy without governance', redisTest, async t => {
  const f = await fixture(t, { groupLog: true })
  const privacy = f.message('#清空我的记忆')
  const commands = [privacy, ...['.r 1d20', '#帮助', '.高清搬运 1080P BV1H7Gq6zEiC', '.磁力 测试', '.log status'].map(text => f.message(text))]
  for (const message of commands) assert.equal(f.host.isExclusiveDeterministicCommand(message), true, message.text)
  for (const text of ['普通消息', videoUrl, douyinUrl]) assert.equal(f.host.isExclusiveDeterministicCommand(f.message(text)), false, text)
  const blocked = f.message('普通消息', { sender: { ...f.target.account, id: '123450005' }, directedToAccount: true })
  const forbidden = f.message('RESTRICTED_TEXT', { directedToAccount: true })
  for (const incoming of [...commands, blocked, forbidden]) await f.receive(incoming)
  await f.drain()
  await waitFor(() => f.sent.some(row => JSON.stringify(row.body).includes('已清空你在本群的记忆')), 'privacy confirmation')
  assert.ok(!f.governanceChecks.includes(privacy.messageId!))
  assert.deepEqual(f.admissions, [...commands, blocked, forbidden].map(({ messageId }) => messageId))
  assert.equal(await f.inbox.canReply(f.target, blocked.messageId!), false)
  assert.equal(await f.inbox.canReply(f.target, forbidden.messageId!), false)
  assert.deepEqual(f.routerCalls, [])
  assert.deepEqual(await f.sqlite.working.listRecentMessages(groupScope), [])
  assert.deepEqual(f.legacyRequests, [])
})

test('kernel video and Pixiv tools use the receiving QQ binding and stop when sources are recalled', redisTest, async t => {
  let recallDuringDownload: (() => Promise<void>) | undefined
  const f = await fixture(t, { twoAccounts: true, beforeDownload: async () => recallDuringDownload?.() })
  const receiving = f.targets[1]!
  const author = { ...receiving.account, id: humanId }
  const addressed = (text: string) => f.message(text, { conversation: receiving, mentions: [receiving.account], directedToAccount: true })
  const share = { ...addressed(`分享视频 ${videoUrl}`), quote: { messageId: '51', author, parts: [] } }
  assert.equal(await f.callTool(share, 'videoShareTool', { url: videoUrl }), 'succeeded')
  const { legacy: context, kernel } = f.contexts[0]!
  assert.equal(context.binding.connectionId, 'qq-1')
  assert.equal(context.binding.target.account.id, receiving.account.id)
  assert.equal(context.botUserId, receiving.account.id)
  assert.ok(Object.isFrozen(context.binding) && Object.isFrozen(context.request))
  assert.deepEqual(context.request, { messageId: share.messageId, text: share.text, occurredAt: share.occurredAt,
    mentions: [receiving.account], replyMessageId: '51', replyAuthor: author })
  assert.equal(await context.isSourceAvailable?.({ messageId: share.messageId!, author }), true)
  assert.equal(await context.isSourceAvailable?.({ messageId: share.messageId!, author: { ...author, id: ownerId } }), false)
  assert.equal(f.host.buildKernelToolContext({ ...kernel, accountId: f.target.account.id }), undefined)
  const { accountId: _accountId, ...connectionOnly } = kernel
  assert.equal(f.host.buildKernelToolContext(connectionOnly)?.binding.connectionId, 'qq-1')
  assert.equal(f.host.buildKernelToolContext({ ...kernel, platform: 'web' }), undefined)

  assert.equal(await f.callTool(addressed(`下载视频 ${videoUrl}`), 'videoDownloadTool', { url: videoUrl }), 'succeeded')
  assert.equal(await f.callTool(addressed('搜索 Pixiv 星图'), 'pixivSearchTool', { keyword: '星图' }), 'succeeded')
  assert.deepEqual(f.sent.map(row => [row.kind, row.target.account.id]),
    ['video-card', 'media-relay', 'message'].map(kind => [kind, receiving.account.id]))
  assert.deepEqual(f.sent[0]?.body, card)
  assert.deepEqual(f.sent[1]?.body, plan)
  assert.deepEqual(f.sent[2]?.body, [{ kind: 'image', resource: { kind: 'reference', value: `base64://${image.base64}` } }])

  const listing = addressed('搜索 测试视频')
  assert.equal(await f.callTool(listing, 'searchVideoTool', { keyword: '测试视频' }), 'succeeded')
  await f.recall(listing)
  await f.recall(share)
  assert.equal(await context.isSourceAvailable?.({ messageId: share.messageId!, author }), false)
  assert.equal(await f.callTool(addressed('分享第一个视频'), 'videoShareTool', { index: 1 }), 'failed')

  const download = addressed(`下载 ${videoUrl}`)
  recallDuringDownload = () => f.recall(download)
  assert.equal(await f.callTool(download, 'videoDownloadTool', { url: videoUrl }), 'failed')
  assert.equal(await f.inbox.canReply(receiving, download.messageId!), false)
  assert.equal(f.sent.length, 3)
  await f.drain()
  assert.deepEqual(f.legacyRequests, [])
})

test('a bound QQ owner private turn registers its source while legacy autonomy is retired', redisTest, async t => {
  const f = await fixture(t, { privateChat: true })
  const incoming = f.message('搜索 Pixiv 星图')
  assert.equal(await f.callTool(incoming, 'pixivSearchTool', { keyword: '星图' }), 'succeeded')
  await f.drain()
  assert.deepEqual(f.contexts[0]?.legacy.binding.target, f.target)
  assert.equal(await f.inbox.canReply(f.target, incoming.messageId!), true)
  assert.deepEqual(f.replies, ['Kernel 回复'])
  assert.deepEqual(f.mirrored, [])
  assert.deepEqual(f.legacyRequests, [])
})

for (const [name, platform, settings] of [
  ['DingTalk', 'dingtalk', DEFAULT_QQ_KERNEL_SETTINGS],
  ['disabled QQ kernel', 'qq', { ...DEFAULT_QQ_KERNEL_SETTINGS, enabled: false }],
  ['disabled QQ group policy', 'qq', { ...DEFAULT_QQ_KERNEL_SETTINGS, groupPolicies: [{ groupId, enabled: false,
    participationMode: 'addressed_only', enabledExtensions: [], disabledExtensions: [] }] }],
] as const) {
  test(`${name} still replies through the legacy runtime`, redisTest, async t => {
    const f = await fixture(t, { platform, settings, legacyReplies: true, legacyTextGroups: true })
    await f.receive(f.message('你好希洛', { mentions: [f.target.account], directedToAccount: true }))
    await f.drain()
    assert.deepEqual(f.sent.map(row => row.body), [[{ kind: 'text', text: '旧对话回复' }]])
    assert.equal(f.legacyRequests.length, 1)
    assert.deepEqual(f.replies, [])
    assert.deepEqual(f.routerCalls, [])
  })
}
