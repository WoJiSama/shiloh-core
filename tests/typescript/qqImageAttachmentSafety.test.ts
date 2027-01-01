import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createStandaloneJarvisRuntime } from '../../apps/server/bootstrap/standaloneJarvisRuntime.js'
import { routeStandaloneQqMessage } from '../../apps/server/bootstrap/standaloneQqMessageIngress.js'
import type { ConversationAddress } from '../../packages/plugin-sdk/contracts/agentBinding.js'
import type { KernelModelRequest } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { MessageImage, PlatformConnectionAdapter } from '../../packages/plugin-sdk/contracts/platformConnection.js'
import type { IncomingMessage, MessagePart } from '../../packages/plugin-sdk/contracts/platformMessage.js'
import type { QqIncomingTurnInput } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createOpenAiStreamingProvider } from '../../packages/core/kernel/infrastructure/openaiStreamingProvider.js'
import { DEFAULT_QQ_KERNEL_SETTINGS } from '../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { createQqAgentKernelRouter } from '../../plugins/channel-qq/qqAgentKernelRouter.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const timestamp = 1_800_000_000_000
const endpointUrl = 'https://chat.example.test/v1/chat/completions'
const account = { platform: 'qq', namespace: 'global', id: '123456' }
const sender = { ...account, id: '234567' }
const ownerUserId = '345678'
const conversation = { account, kind: 'group', id: '567890' } satisfies ConversationAddress
const scope = { trustDomain: 'public', agentId: 'shiloh', scopeKind: 'group', scopeId: conversation.id } satisfies UnifiedScopeKey
const qqUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=fixture&rkey=temporary-key'
const qqUrls = [qqUrl, 'http://gchat.qpic.cn/gchatpic_new/fixture', 'https://GXH.VIP.QQ.COM./club/item/parcel/item/fixture']
const publicImageUrl = 'https://images.example.test/photo.png'
const imagePart = { kind: 'image', resource: { kind: 'url', value: qqUrl } } satisfies MessagePart
const tinyGif = { mime: 'image/gif', base64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }
const tinyPng = { mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==' }
const hiddenText = 'fixture-host-secret'
const reply = '收到。'

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
interface WireRequest {
  model: string
  stream: boolean
  thinking?: unknown
  messages: { role: string; content: string | null | Part[] }[]
}

function readRequest(init?: RequestInit): WireRequest {
  return JSON.parse(String(init?.body)) as WireRequest
}

function imageUrls({ messages }: WireRequest): string[] {
  return messages.flatMap(({ content }) => Array.isArray(content)
    ? content.flatMap(part => part.type === 'image_url' ? [part.image_url.url] : []) : [])
}

function sseReply(): Response {
  const delta = JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] })
  return new Response('data: ' + delta + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

function fixture(t: TestContext) {
  const now = () => timestamp
  const storage = createSqliteUnifiedStorage({ now: now() })
  storage.qq?.configureLegacyOwner({ accountId: account.id, agentId: scope.agentId })
  t.after(() => storage.close())
  const requests: WireRequest[] = []
  const kernel = createAgentKernel({
    storage, now, defaultModel: 'fixture', baseSystemPrompt: 'You are Hespera.',
    modelProvider: createOpenAiStreamingProvider({
      endpointUrl,
      async fetch(_url, init) { requests.push(readRequest(init)); return sseReply() },
    }),
  })
  const settings = DEFAULT_QQ_KERNEL_SETTINGS
  const router = createQqAgentKernelRouter({ storage, kernel, agentId: scope.agentId, ownerUserId, getSettings: () => settings, now, naturalDelayEnabled: false })
  const sources = new Map<string, {
    source: IncomingMessage
    download: () => Promise<readonly MessageImage[]>
  }>()
  const lookupIds: string[] = []
  const downloadIds: string[] = []
  const recalled = new Set<string>()
  const admitted = new Set<string>()
  const turns: QqIncomingTurnInput[] = []
  const replies: string[] = []
  const adapter: Pick<PlatformConnectionAdapter, 'id' | 'account' | 'readMessageImages'> = {
    id: 'qq', account,
    async readMessageImages(target, id, guard) {
      assert.deepEqual(target, conversation)
      lookupIds.push(id)
      const entry = sources.get(id)
      if (!entry || !await guard.allowsSource(entry.source) || !guard.isCurrent?.()) return undefined
      downloadIds.push(id)
      return entry.download()
    },
  }
  let lastMessageId = 100

  function message(text: string, overrides: Partial<IncomingMessage> = {}): IncomingMessage & { messageId: string } {
    return { version: 1, conversation, sender, senderName: '群友', occurredAt: now(), text,
      parts: [{ kind: 'text', text }], mentions: [], directedToAccount: false, ...overrides,
      messageId: overrides.messageId ?? String(++lastMessageId) }
  }

  async function receive(incoming: IncomingMessage, signal = new AbortController().signal) {
    await routeStandaloneQqMessage({ kind: 'message', message: incoming }, {
      adapter, ownerId: ownerUserId, settings, signal,
      async accept({ message }) { if (message.messageId) admitted.add(message.messageId) },
      isExclusiveDeterministicCommand: () => false,
      allowsKernelIncoming: () => true,
      async allowsImageSource(request, source) {
        return admitted.has(request.messageId!) && !recalled.has(request.messageId!) && !recalled.has(source.messageId!)
      },
      async handleGovernance() { return false },
      allowsSecretText: text => !text.includes(hiddenText),
      async sendReply(text) { replies.push(text); return { state: 'sent', messageId: `reply-${replies.length}` } },
      mirrorOwnerMessage() {},
      router: { async handleIncomingMessage(input) { turns.push(input); return router.handleIncomingMessage(input) } },
    })
  }

  return { storage, kernel, requests, sources, lookupIds, downloadIds, recalled, turns, replies, message, receive }
}

test('a text QQ turn keeps image placeholders from poisoned SQLite history and sends no image URLs', async t => {
  const f = fixture(t)
  await f.storage.working.appendMessage({
    scope, role: 'user', senderId: sender.id, senderName: '群友', text: '旧图片', createdAt: timestamp - 5 * 60 * 60_000,
    attachmentsJson: JSON.stringify([{ kind: 'image', url: qqUrl }, { kind: 'audio', url: qqUrl }]),
  })
  await f.storage.working.appendMessage({
    scope, role: 'user', senderId: sender.id, senderName: '群友', text: '另一张[图片]', createdAt: timestamp - 4 * 60 * 60_000,
    attachmentsJson: JSON.stringify([{ kind: 'image', url: publicImageUrl, ...tinyPng }]),
  })

  await f.receive(f.message('@Hespera 现在几点了？'))
  assert.deepEqual(f.replies, [reply])
  assert.equal(f.requests.length, 1)
  const request = f.requests[0]!
  assert.deepEqual(imageUrls(request), [])
  assert.ok(request.messages.some(({ content }) => content === '旧图片\n[图片]\n[附件(audio): media]'))
  assert.ok(request.messages.some(({ content }) => content === '另一张[图片]'))
  assert.doesNotMatch(JSON.stringify(request), /multimedia\.nt\.qq\.com\.cn|temporary-key|data:image/u)
})

test('an ambient QQ image and other media are recorded as metadata without a download or model call', async t => {
  const f = fixture(t)
  const incoming = f.message('', { parts: [
    imagePart,
    { kind: 'image', resource: { kind: 'reference', value: 'base64://' + tinyPng.base64 } },
    { kind: 'audio', name: 'note.ogg', resource: imagePart.resource },
    { kind: 'video', resource: imagePart.resource },
    { kind: 'file', name: 'notes.txt', resource: imagePart.resource },
  ] })
  f.sources.set(incoming.messageId, { source: incoming, async download() { return [tinyPng] } })
  await f.receive(incoming)

  assert.ok(f.turns[0]?.loadTurnImages)
  assert.deepEqual(f.lookupIds, [])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.replies, [])
  const metadata = [{ kind: 'image' }, { kind: 'image' }, { kind: 'audio', name: 'note.ogg' }, { kind: 'video' }, { kind: 'file', name: 'notes.txt' }]
  assert.deepEqual(f.turns[0]?.attachments, metadata)
  const [row] = await f.storage.working.listRecentMessages(scope)
  assert.equal(row?.attachmentsJson, JSON.stringify(metadata))
})

test('addressed and quoted QQ images reach only their current turns as inline PNG', async t => {
  const f = fixture(t)
  const direct = f.message('@Hespera 看这张', { parts: [
    imagePart, { kind: 'file', name: 'notes.txt', resource: imagePart.resource },
  ] })
  f.sources.set(direct.messageId, { source: direct, async download() { return [tinyGif] } })
  const original = f.message('', { parts: [imagePart], sender: { ...sender, id: '456789' } })
  f.sources.set(original.messageId, { source: original, async download() { return [tinyPng] } })
  // OneBot normally delivers only the quoted message ID.
  const quoted = f.message('@Hespera 这张呢？', { quote: { messageId: original.messageId, parts: [] } })

  await f.receive(direct)
  await f.receive(quoted)
  await f.receive(f.message('@Hespera 继续说。'))

  assert.deepEqual(f.lookupIds, [direct.messageId, original.messageId])
  assert.deepEqual(f.downloadIds, f.lookupIds)
  assert.deepEqual(f.replies, [reply, reply, reply])
  assert.equal(f.requests.length, 3)
  const [normalized] = imageUrls(f.requests[0]!)
  assert.ok(normalized?.startsWith('data:image/png;base64,'))
  assert.deepEqual(Buffer.from(normalized!.split(',')[1]!, 'base64').subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'))
  assert.deepEqual(imageUrls(f.requests[1]!), ['data:image/png;base64,' + tinyPng.base64])
  assert.deepEqual(imageUrls(f.requests[2]!), [])
  assert.ok(f.requests[2]?.messages.some(({ content }) => typeof content === 'string' && content.includes('[图片]')))
  const rows = await f.storage.working.listRecentMessages(scope)
  assert.equal(rows.find(row => row.platformMessageId === direct.messageId)?.attachmentsJson,
    '[{"kind":"image","mime":"image/png"},{"kind":"file","name":"notes.txt"}]')
  assert.equal(rows.find(row => row.platformMessageId === quoted.messageId)?.attachmentsJson, '[{"kind":"image","mime":"image/png"}]')
  assert.doesNotMatch(JSON.stringify(rows), /temporary-key|base64/u)
})

test('the two-image limit applies across both sources of the same QQ turn', async t => {
  const f = fixture(t)
  const original = f.message('', { parts: [imagePart] })
  const incoming = f.message('@Hespera 对比图片', { parts: [imagePart], quote: { messageId: original.messageId, parts: [imagePart] } })
  f.sources.set(incoming.messageId, { source: incoming, async download() { return [tinyPng] } })
  f.sources.set(original.messageId, { source: original, async download() { return [tinyPng, tinyGif] } })
  await f.receive(incoming)
  assert.deepEqual(f.lookupIds, [incoming.messageId, original.messageId])
  assert.equal(imageUrls(f.requests[0]!).length, 2)
})

test('empty reads, read failures, and invalid GIFs preserve text-only QQ replies', async t => {
  const f = fixture(t)
  const downloads = [
    async () => [],
    async () => { throw new DOMException('image read timed out', 'TimeoutError') },
    async () => [{ ...tinyGif, base64: 'R0lGODlh' }],
  ]
  for (const download of downloads) {
    const incoming = f.message('@Hespera [图片]', { parts: [imagePart] })
    f.sources.set(incoming.messageId, { source: incoming, download })
    await f.receive(incoming)
  }
  assert.equal(f.downloadIds.length, 3)
  assert.deepEqual(f.replies, [reply, reply, reply])
  assert.ok(f.requests.every(request => !imageUrls(request).length && request.messages.at(-1)?.content === '@Hespera [图片]'))
})

test('QQ image downloads reject mismatched, secret, recalled, or privacy-command sources', async t => {
  const f = fixture(t)
  for (const mismatch of [
    { conversation: { ...conversation, id: '999' } }, { messageId: '999' }, { sender: { ...sender, id: '999' } },
    { text: hiddenText }, { text: '#清空我的记忆' },
  ]) {
    const incoming = f.message('@Hespera 看图', { parts: [imagePart] })
    f.sources.set(incoming.messageId, { source: { ...incoming, ...mismatch }, async download() { return [tinyPng] } })
    await f.receive(incoming)
  }
  const original = f.message('', { parts: [imagePart] })
  f.sources.set(original.messageId, { source: original, async download() { return [tinyPng] } })
  f.recalled.add(original.messageId)
  await f.receive(f.message('@Hespera 看引用', { quote: { messageId: original.messageId, parts: [imagePart] } }))
  assert.equal(f.lookupIds.length, 6)
  assert.deepEqual(f.downloadIds, [])
  assert.equal(f.replies.length, 6)
  assert.ok(f.requests.every(request => !imageUrls(request).length && String(request.messages.at(-1)?.content).endsWith('[图片]')))

  const incoming = f.message('@Hespera 看图', { parts: [imagePart] })
  f.sources.set(incoming.messageId, { source: incoming, async download() {
    f.recalled.add(incoming.messageId)
    return [tinyPng]
  } })
  await f.receive(incoming)
  assert.deepEqual(f.downloadIds, [incoming.messageId])
  assert.deepEqual(imageUrls(f.requests.at(-1)!), [])
  assert.equal(f.replies.at(-1), reply)
})

test('cancellation stops a QQ turn even while an image loader is pending', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  const incoming = f.message('@Hespera 看图', { parts: [imagePart] })
  let notifyDownload!: () => void
  const started = new Promise<void>(resolve => { notifyDownload = resolve })
  f.sources.set(incoming.messageId, { source: incoming, download() {
    notifyDownload()
    return new Promise(() => {})
  } })
  const turn = f.receive(incoming, controller.signal)
  await started
  controller.abort()
  await turn
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.replies, [])
})

test('current Web uploads and safe remote images still reach the model while raw QQ links become placeholders', async t => {
  const f = fixture(t)
  const ownerScope = { agentId: scope.agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: 'web:default' } satisfies UnifiedScopeKey
  const result = await f.kernel.runTurn({
    turnId: 'web-upload', platform: 'web', scope: ownerScope, senderId: ownerUserId, senderName: 'Owner',
    text: 'Compare the uploads', directlyAddressed: true, occurredAt: timestamp,
    attachments: [
      ...qqUrls.map(url => ({ kind: 'image' as const, url })),
      { kind: 'image', ...tinyPng },
      { kind: 'image', url: publicImageUrl },
    ],
  })
  assert.equal(result.status, 'completed')
  assert.deepEqual(imageUrls(f.requests[0]!), ['data:image/png;base64,' + tinyPng.base64, publicImageUrl])
  const [userRow] = (await f.storage.working.listRecentMessages(ownerScope)).filter(row => row.role === 'user')
  assert.deepEqual(JSON.parse(userRow!.attachmentsJson!), [
    { kind: 'image' }, { kind: 'image' }, { kind: 'image' }, { kind: 'image', mime: 'image/png' }, { kind: 'image' },
  ])
})

const imageRequest: KernelModelRequest = { model: 'fixture', stream: true, messages: [
  { role: 'user', content: 'First photo', attachments: [{ kind: 'image', url: publicImageUrl }] },
  { role: 'assistant', content: 'Previous answer' },
  { role: 'user', content: 'Second photo', attachments: [{ kind: 'image', ...tinyPng }, { kind: 'file', name: 'record.txt' }] },
] }
const fetchError = { error: { message: 'Cannot fetch content from the provided URL. Please ensure the URL is valid and accessible.' } }
const formatError = { error: { code: '1210', message: '图片输入格式/解析错误' } }

async function complete(provider: ReturnType<typeof createOpenAiStreamingProvider>, request = imageRequest): Promise<string> {
  let text = ''
  for await (const chunk of provider.streamCompletion(request)) {
    if (chunk.type === 'text_delta') text += chunk.delta
  }
  return text
}

for (const [reason, error] of [['photo fetch', fetchError], ['GLM image format', formatError]] as const) {
  test('HTTP 400 ' + reason + ' errors retry once with text replacing all images', async () => {
    const requests: WireRequest[] = []
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(_url, init) {
      requests.push(readRequest(init))
      return requests.length === 1 ? Response.json(error, { status: 400 }) : sseReply()
    } })
    assert.equal(await complete(provider), reply)
    assert.equal(requests.length, 2)
    assert.equal(imageUrls(requests[0]!).length, 2)
    assert.deepEqual(requests[1]?.messages, [
      { role: 'user', content: 'First photo\n[图片：模型接口无法读取原图]' },
      { role: 'assistant', content: 'Previous answer' },
      { role: 'user', content: 'Second photo\n[图片：模型接口无法读取原图]\n[附件文件: record.txt (binary)]' },
    ])
  })
}

test('provider-side QQ URL filtering produces plain text and preserves a single image marker', async () => {
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(_url, init) {
    const request = readRequest(init)
    assert.deepEqual(imageUrls(request), [])
    assert.deepEqual(request.messages.map(message => message.content), ['[图片]', 'caption\n[图片: photo]'])
    return sseReply()
  } })
  assert.equal(await complete(provider, { ...imageRequest, messages: [
    { role: 'user', content: '[图片]', attachments: qqUrls.map(url => ({ kind: 'image', url })) },
    { role: 'user', content: 'caption', attachments: [{ kind: 'image', name: 'photo' }] },
  ] }), reply)
})

test('unrelated HTTP errors and requests without images skip the image retry', async () => {
  const textOnly = { ...imageRequest, messages: [{ role: 'user', content: 'Text only' }] } satisfies KernelModelRequest
  for (const [status, body, request] of [
    [400, { error: { message: 'Invalid tool schema' } }, imageRequest],
    [500, fetchError, imageRequest],
    [400, fetchError, textOnly],
  ] as const) {
    let calls = 0
    const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch() {
      calls++
      return Response.json(body, { status })
    } })
    await assert.rejects(complete(provider, request), { httpStatus: status })
    assert.equal(calls, 1)
  }
})

test('a failed image retry surfaces its final HTTP status and does not retry again', async () => {
  const requests: WireRequest[] = []
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(_url, init) {
    requests.push(readRequest(init))
    return requests.length === 1 ? Response.json(fetchError, { status: 400 }) : new Response('backend overloaded', { status: 503 })
  } })
  await assert.rejects(complete(provider, { ...imageRequest, disableThinking: true }), { httpStatus: 503, message: /backend overloaded/u })
  assert.equal(requests.length, 2)
  assert.deepEqual(imageUrls(requests[1]!), [])
  assert.deepEqual(requests[1]?.thinking, { type: 'disabled' })
})

test('an image retry keeps model controls removed by the existing compatibility retry', async () => {
  const requests: WireRequest[] = []
  const provider = createOpenAiStreamingProvider({ endpointUrl, async fetch(_url, init) {
    requests.push(readRequest(init))
    if (requests.length === 1) return new Response('unsupported thinking parameter', { status: 422 })
    if (requests.length === 2) return Response.json(formatError, { status: 400 })
    return sseReply()
  } })
  assert.equal(await complete(provider, { ...imageRequest, disableThinking: true }), reply)
  assert.equal(requests.length, 3)
  assert.deepEqual(requests.map(request => imageUrls(request).length), [2, 2, 0])
  assert.deepEqual(requests.map(request => request.thinking), [{ type: 'disabled' }, undefined, undefined])
})

test('Jarvis routes participation to the configured backend and screens its API key', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shiloh-participation-'))
  const apiKey = 'fixture-participation-key'
  const seen: { url: string; auth: string | null; request: WireRequest }[] = []
  const runtime = createStandaloneJarvisRuntime({
    dataDir, agentId: scope.agentId, ownerUserId, env: {}, now: () => timestamp,
    resolveChatBackend: () => ({ apiUrl: 'https://chat.example.test/v1', model: 'chat-model', apiKey: 'fixture-chat-key' }),
    resolveParticipationBackend: () => ({ apiUrl: 'https://gate.example.test/v1', model: 'gate-model', apiKey }),
    async fetch(url, init) {
      const request = readRequest(init)
      seen.push({ url: String(url), auth: new Headers(init?.headers).get('Authorization'), request })
      return request.stream ? sseReply() : Response.json({
        choices: [{ message: { content: '{"shouldRespond":true,"reason":"help requested"}' }, finish_reason: 'stop' }],
      })
    },
  })
  t.after(async () => { await runtime.close(); rmSync(dataDir, { recursive: true, force: true }) })
  const turn = { platform: 'qq', scope, senderId: sender.id, senderName: '群友', directlyAddressed: false, occurredAt: timestamp }
  const result = await runtime.kernel.runTurn({ ...turn, turnId: 'ambient-help', text: '有人知道会议几点开始吗？' })
  assert.equal(result.replyText, reply)
  assert.deepEqual(seen.map(({ url, auth, request }) => [url, auth, request.model, request.stream]), [
    ['https://gate.example.test/v1/chat/completions', 'Bearer ' + apiKey, 'gate-model', false],
    [endpointUrl, 'Bearer fixture-chat-key', 'chat-model', true],
  ])

  const blocked = await runtime.kernel.runTurn({ ...turn, turnId: 'ambient-secret', text: '请问这个值是什么 ' + apiKey })
  assert.equal(blocked.status, 'skipped')
  assert.equal(seen.length, 2)
})
