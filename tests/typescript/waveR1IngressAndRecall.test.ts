import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { type TestContext } from 'node:test'
import WebSocket from 'ws'
import { createOneBotConnection } from '../../apps/server/adapters/oneBotConnection.js'
import { routeStandaloneQqMessage, routeStandaloneQqNudge } from '../../apps/server/bootstrap/standaloneQqMessageIngress.js'
import type { KernelModelRequest, KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { QqKernelRouterPort, QqKernelSettings } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import { createJarvisEventBus } from '../../packages/core/control-plane/events/infrastructure/jarvisEventBus.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter } from '../../apps/server/modules/qqChannel/infrastructure/qqAgentKernelRouter.js'
import { mergeQqIncomingBatch } from '../../plugins/channel-qq/modules/qqChannel/infrastructure/qqMessageCoalescer.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const account = { platform: 'qq', namespace: 'global', id: '123456789' } as const
const ownerUserId = '222222222'
const groupId = '315320'
const token = 'wave-r1-test-token'
const baseNow = Date.UTC(2026, 11, 24, 5, 0, 0)

async function freeReverseUrl(t: TestContext): Promise<string> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  void t
  return `ws://127.0.0.1:${port}/onebot`
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

async function connectReversePeer(t: TestContext, url: string) {
  const peer = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Self-ID': account.id,
      'X-Client-Role': 'Universal',
    },
  })
  t.after(() => { if (peer.readyState !== WebSocket.CLOSED) peer.terminate() })
  let loginRequest: { echo: string } | undefined
  peer.on('message', frame => {
    const req = JSON.parse(String(frame)) as { action?: string; echo: string }
    if (req.action === 'get_login_info') {
      loginRequest = req
      peer.send(JSON.stringify({
        status: 'ok',
        retcode: 0,
        echo: req.echo,
        data: { user_id: Number(account.id), nickname: '希洛测试' },
      }))
    } else {
      peer.send(JSON.stringify({
        status: 'ok',
        retcode: 0,
        echo: req.echo,
        data: { message_id: `sent-${req.echo}` },
      }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    peer.once('open', () => resolve())
    peer.once('error', reject)
  })
  await waitFor(() => Boolean(loginRequest), 'get_login_info')
  return peer
}

function groupMessageFrame(messageId: string, text: string, userId = ownerUserId, timeSec = Math.floor(baseNow / 1000)) {
  return JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    self_id: Number(account.id),
    group_id: Number(groupId),
    user_id: Number(userId),
    message_id: messageId,
    time: timeSec,
    raw_message: text,
    sender: { user_id: Number(userId), nickname: 'Tester' },
    message: [{ type: 'text', data: { text } }],
  })
}

function nudgeFrame(userId = ownerUserId, timeSec = Math.floor(baseNow / 1000)) {
  return JSON.stringify({
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    self_id: Number(account.id),
    group_id: Number(groupId),
    user_id: Number(userId),
    target_id: Number(account.id),
    time: timeSec,
  })
}

test('P0-QQ1: concurrentInConversation deferMessageWork lets 2 rapid messages enter coalescer and merge into 1 turn', async t => {
  const url = await freeReverseUrl(t)
  const storage = createSqliteUnifiedStorage({ now: baseNow })
  t.after(() => storage.close())
  const eventBus = createJarvisEventBus({ now: () => Date.now() })
  const llmRequests: KernelModelRequest[] = []
  const replies: string[] = []
  const settings: QqKernelSettings = {
    ...DEFAULT_QQ_KERNEL_SETTINGS,
    enabled: true,
    groupChatEnabled: true,
    defaultGroupParticipation: 'addressed_only',
  }

  const kernel = createAgentKernel({
    storage,
    defaultModel: 'test-model',
    baseSystemPrompt: 'You are Shiloh.',
    now: () => Date.now(),
    modelProvider: {
      async *streamCompletion(request) {
        llmRequests.push(request)
        yield { type: 'text_delta', delta: '收到啦，一起看！' }
      },
    },
  })
  const router = createQqAgentKernelRouter({
    naturalDelayEnabled: false,
    agentId: 'shiloh-r1',
    ownerUserId,
    kernel,
    storage,
    eventBus,
    now: () => Date.now(),
    getSettings: () => settings,
    coalesce: { enabled: true, wakeWindowMs: 120, normalWindowMs: 180 },
  })
  t.after(() => router.close?.())

  const adapter = createOneBotConnection({
    connection: { id: 'qq-r1', account },
    url,
    transport: 'reverse-websocket',
    accessToken: token,
    onDisconnect() {},
    onReconnect() {},
    onError() {},
    onEventError() {},
  })
  t.after(() => adapter.stop())

  const abort = new AbortController()
  t.after(() => abort.abort())
  const started = adapter.start(async (event, deferMessageWork) => {
    if (event.kind !== 'message') return
    await routeStandaloneQqMessage(event, {
      adapter,
      settings,
      ownerId: ownerUserId,
      router,
      signal: abort.signal,
      ...(deferMessageWork ? { deferMessageWork } : {}),
      accept: async () => {},
      isExclusiveDeterministicCommand: () => false,
      allowsKernelIncoming: () => true,
      handleGovernance: async () => false,
      allowsSecretText: () => true,
      allowsOutputText: () => true,
      sendReply: async text => {
        replies.push(text)
        return { state: 'sent', messageId: `r-${replies.length}` }
      },
      mirrorOwnerMessage: () => {},
    })
  })
  const peer = await connectReversePeer(t, url)
  await started

  const nowSec = Math.floor(Date.now() / 1000)
  // Message 1 mentions bot; message 2 arrives 20ms later from the same sender.
  // Without concurrentInConversation, message 2 would sit in OneBot lane.pending until message 1 finishes.
  peer.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    sub_type: 'normal',
    self_id: Number(account.id),
    group_id: Number(groupId),
    user_id: Number(ownerUserId),
    message_id: 'm-1',
    time: nowSec,
    raw_message: `[CQ:at,qq=${account.id}] 第一句`,
    sender: { user_id: Number(ownerUserId), nickname: 'Owner' },
    message: [
      { type: 'at', data: { qq: account.id } },
      { type: 'text', data: { text: ' 第一句' } },
    ],
  }))
  await new Promise(resolve => setTimeout(resolve, 20))
  peer.send(groupMessageFrame('m-2', '第二句补充', ownerUserId, nowSec))

  await waitFor(() => replies.length === 1, 'merged reply')
  assert.equal(llmRequests.length, 1, 'both messages should coalesce into a single LLM turn')
  const userContent = llmRequests[0]!.messages.filter(m => m.role === 'user').map(m => m.content).join('\n')
  assert.match(userContent, /第一句/)
  assert.match(userContent, /第二句补充/)
})

test('P0-QQ5: deferred nudge work does not block subsequent message admission on messages.tail', async t => {
  const url = await freeReverseUrl(t)
  const adapter = createOneBotConnection({
    connection: { id: 'qq-r1-nudge', account },
    url,
    transport: 'reverse-websocket',
    accessToken: token,
    onDisconnect() {},
    onReconnect() {},
    onError() {},
    onEventError() {},
  })
  t.after(() => adapter.stop())

  let resolveNudge!: () => void
  const releaseNudge = new Promise<void>(resolve => { resolveNudge = resolve })
  let nudgeStarted = false
  let messageAdmittedWhileNudgePending = false
  let nudgeFinished = false

  const started = adapter.start(async (event, deferMessageWork) => {
    if (event.kind === 'nudge') {
      assert.ok(deferMessageWork, 'nudge event must receive deferMessageWork')
      deferMessageWork(async () => {
        nudgeStarted = true
        await releaseNudge
        nudgeFinished = true
      })
      return
    }
    if (event.kind === 'message') {
      messageAdmittedWhileNudgePending = nudgeStarted && !nudgeFinished
    }
  })

  const peer = await connectReversePeer(t, url)
  await started

  peer.send(nudgeFrame())
  await waitFor(() => nudgeStarted, 'deferred nudge to start')

  peer.send(groupMessageFrame('after-nudge', '你好呀'))
  await waitFor(() => messageAdmittedWhileNudgePending, 'message admission while nudge is still running')
  assert.equal(nudgeFinished, false)

  resolveNudge()
  await waitFor(() => nudgeFinished, 'deferred nudge to finish')
})

test('P1-QQ4: routeStandaloneQqMessage and routeStandaloneQqNudge block forbiddenWords via allowsOutputText', async () => {
  const forbidden = '禁忌词'
  const allowsOutputText = (text: string) => !text.includes(forbidden)
  const delivered: string[] = []
  const receipts: string[] = []

  const router: QqKernelRouterPort = {
    async handleIncomingMessage(input) {
      const blocked = await input.sendReply(`这里包含${forbidden}`)
      receipts.push(`msg-blocked:${blocked && 'code' in blocked ? blocked.code : blocked?.state}`)
      const allowed = await input.sendReply('正常回复')
      receipts.push(`msg-ok:${allowed?.state}`)
      return { handled: true, replied: true, reason: 'ok' }
    },
    async handleIncomingNudge(input) {
      const blocked = await input.sendReply(`戳一戳${forbidden}`)
      receipts.push(`nudge-blocked:${blocked && 'code' in blocked ? blocked.code : blocked?.state}`)
      const allowed = await input.sendReply('别戳啦')
      receipts.push(`nudge-ok:${allowed?.state}`)
      return { handled: true, replied: true, reason: 'nudge_ok' }
    },
    getStats: () => ({ ownerTurns: 0, groupTurns: 0, ambientRecorded: 0, approvalsHandled: 0, bypassedAdminCommands: 0 }),
  }

  const adapter = { id: 'qq-1', account } as const
  const signal = new AbortController().signal

  await routeStandaloneQqMessage({
    kind: 'message',
    message: {
      version: 1,
      conversation: { account, kind: 'group', id: groupId },
      sender: { platform: 'qq', namespace: 'global', id: ownerUserId },
      senderName: 'Owner',
      messageId: 'm-fw',
      occurredAt: baseNow,
      text: 'hi',
      parts: [{ kind: 'text', text: 'hi' }],
      mentions: [],
      directedToAccount: true,
    },
  }, {
    adapter,
    settings: DEFAULT_QQ_KERNEL_SETTINGS,
    ownerId: ownerUserId,
    router,
    signal,
    accept: async () => {},
    isExclusiveDeterministicCommand: () => false,
    allowsKernelIncoming: () => true,
    handleGovernance: async () => false,
    allowsSecretText: () => true,
    allowsOutputText,
    sendReply: async text => {
      delivered.push(text)
      return { state: 'sent', messageId: `d-${delivered.length}` }
    },
    mirrorOwnerMessage: () => {},
  })

  await routeStandaloneQqNudge({
    kind: 'nudge',
    target: { account, kind: 'group', id: groupId },
    sender: { platform: 'qq', namespace: 'global', id: ownerUserId },
    senderName: 'Owner',
    occurredAt: baseNow,
  }, {
    adapter,
    settings: DEFAULT_QQ_KERNEL_SETTINGS,
    ownerId: ownerUserId,
    router,
    signal,
    allowsKernelNudge: () => true,
    allowsOutputText,
    sendReply: async text => {
      delivered.push(text)
      return { state: 'sent', messageId: `d-${delivered.length}` }
    },
  })

  assert.deepEqual(delivered, ['正常回复', '别戳啦'])
  assert.deepEqual(receipts, [
    'msg-blocked:forbidden_text',
    'msg-ok:sent',
    'nudge-blocked:forbidden_text',
    'nudge-ok:sent',
  ])
})

test('P0-CORE2: coalesced turn preserves sourceMessageText for tool source verification', async t => {
  const { merged } = mergeQqIncomingBatch([
    {
      conversationKind: 'group',
      conversationId: groupId,
      senderId: ownerUserId,
      senderName: 'Owner',
      text: '帮我查一下今天天气',
      platformMessageId: 'src-1',
      occurredAt: baseNow,
      mentionedBot: true,
      sendReply: async () => ({ state: 'sent', messageId: 'r-1' }),
    },
    {
      conversationKind: 'group',
      conversationId: groupId,
      senderId: ownerUserId,
      senderName: 'Owner',
      text: '顺便看明天',
      platformMessageId: 'src-2',
      occurredAt: baseNow + 200,
      mentionedBot: false,
      sendReply: async () => ({ state: 'sent', messageId: 'r-2' }),
    },
  ])

  assert.equal(merged.sourceMessageText, '顺便看明天')
  assert.equal(merged.platformMessageId, 'src-2')
  assert.equal(merged.sourceOccurredAt, baseNow + 200)
  assert.notEqual(merged.text, merged.sourceMessageText)

  const storage = createSqliteUnifiedStorage({ now: baseNow })
  t.after(() => storage.close())
  let observedToolContext: KernelToolContext | undefined
  let call = 0
  const kernel = createAgentKernel({
    storage,
    defaultModel: 'test-model',
    baseSystemPrompt: 'You are Shiloh.',
    now: () => baseNow,
    toolResolver: () => [{
      name: 'echo_source',
      description: 'Reads the current message source context.',
      parameters: { type: 'object', properties: {} },
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(_args, ctx) {
        observedToolContext = ctx
        return { status: 'succeeded', content: 'ok' }
      },
    }],
    modelProvider: {
      async *streamCompletion() {
        call++
        if (call === 1) {
          yield { type: 'tool_call_delta', index: 0, id: 'tc-1', name: 'echo_source', argumentsDelta: '{}' }
        } else {
          yield { type: 'text_delta', delta: '查好啦。' }
        }
      },
    },
  })

  const result = await kernel.runTurn({
    turnId: 'turn-coalesced-source',
    platform: 'qq',
    scope: { trustDomain: 'public', agentId: 'shiloh-r1', scopeKind: 'group', scopeId: groupId },
    conversationId: groupId,
    senderId: ownerUserId,
    senderName: 'Owner',
    text: merged.text,
    sourceMessageText: merged.sourceMessageText!,
    sourceOccurredAt: merged.sourceOccurredAt!,
    platformMessageId: merged.platformMessageId!,
    directlyAddressed: true,
    occurredAt: merged.occurredAt,
  })

  assert.equal(result.status, 'completed')
  assert.equal(observedToolContext?.platformMessageId, 'src-2')
  assert.equal(observedToolContext?.messageText, '顺便看明天')
  assert.equal(observedToolContext?.occurredAt, baseNow + 200)
})
