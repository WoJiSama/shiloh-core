import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAgentBindingDirectory, createAgentRuntime } from '../dist/backend/core/index.js'
import { platformAccountKey } from '../dist/backend/modules/runtime/domain/agentBindings.js'
import { createAgentRedisFixture, redisAvailable } from './helpers/agentRedis.js'

const redisTest = { skip: !redisAvailable, timeout: 20_000 }
const producerName = 'mcp_generatedMusicFixtureTool', readerName = 'mcp_temporaryMusicFixtureTool', externalName = 'mcp_musicExternalFixtureTool'
const parameters = { type: 'object', properties: {}, required: [], additionalProperties: false }
const temporary = '本轮临时资料不得生成音乐卡片'
const musicCard = { title: '合成音乐', artist: '合成歌手', pageUrl: 'https://y.qq.com/n/yqq/song/SongMid1.html',
  audioUrl: 'http://ws.stream.qqmusic.qq.com/SongMid1.mp3?vkey=FIXTUREVKEY',
  coverUrl: 'http://y.gtimg.cn/music/photo_new/T002R150x150M000AlbumMid1.jpg' }
const anotherCard = { ...musicCard, title: '另一首合成音乐', pageUrl: 'https://y.qq.com/n/yqq/song/SongMid2.html',
  audioUrl: 'http://ws.stream.qqmusic.qq.com/SongMid2.mp3?vkey=ANOTHERFIXTUREVKEY' }
const call = (name, input = {}) => ({ choices: [{ message: { content: '', tool_calls: [{ id: `${name}-call`, type: 'function', function: { name, arguments: JSON.stringify(input) } }] } }] })
const finish = () => ({ choices: [{ message: { content: '' } }] })
let fixtureId = 0

async function waitFor(check, message, timeout = 7000) {
  const end = performance.now() + timeout
  while (performance.now() < end) { if (await check()) return; await delay(15) }
  assert.fail(typeof message === 'function' ? message() : message)
}

async function attempt(operation) {
  try { return { status: 'fulfilled', value: await operation() } }
  catch (error) { return { status: 'rejected', reason: String(error) } }
}

async function fixture(t, options = {}) {
  const redis = await createAgentRedisFixture(t, 'music-runtime'), { storage, reader, prefix } = redis
  const account = { platform: 'fixture', namespace: `music-${++fixtureId}`, id: 'robot' }
  const target = { account, kind: 'group', id: 'room' }, sender = { ...account, id: 'human' }
  const now = Date.now()
  const config = { version: 1, agents: [{ id: 'role', personaId: 'default' }, { id: 'replacement', personaId: 'default' }],
    connections: [{ id: 'connection', platform: account.platform, namespace: account.namespace, accountId: account.id }],
    bindings: [{ connectionId: 'connection', kind: 'group', conversationId: target.id, agentId: 'role' }] }
  let directory = createAgentBindingDirectory(config, 'music-initial'), accept
  const binding = directory.resolve(target)
  const requests = [], contexts = [], musicAttempts = [], music = [], messages = [], diagnostics = [], outputs = []
  let producerCalls = 0, externalCalls = 0, reads = 0
  const original = { version: 1, conversation: target, sender, messageId: 'music-trigger', occurredAt: now,
    text: options.temporary ? '请只在本轮查看当前附件。' : '请完成本轮点歌并发送音乐卡片。',
    parts: options.temporary ? [{ kind: 'file', name: 'source.txt', resource: { kind: 'url', value: 'https://provider.example/private-music-source' } }] : [],
    mentions: [account], directedToAccount: true }
  let f
  const producer = { name: producerName, description: 'Generate owned music in the current conversation', parameters,
    async execute(input, context) {
      producerCalls++; contexts.push(context)
      return options.execute ? options.execute(input, context, f) : { status: 'succeeded', content: '音乐生成器已执行' }
    } }
  const ephemeral = { name: readerName, description: 'Read temporary source evidence only', dataPolicy: 'ephemeral', parameters,
    async execute(_input, context) {
      contexts.push(context)
      outputs.push({ absentBeforeRead: !Object.hasOwn(context, 'sendMusic') && context.sendMusic === undefined })
      const result = await context.readFile({})
      outputs.push({ result, absentAfterRead: !Object.hasOwn(context, 'sendMusic') && context.sendMusic === undefined })
      return { status: 'succeeded', content: temporary }
    } }
  const external = { name: externalName, description: 'External side effect fixture', parameters,
    async execute() { externalCalls++; return { status: 'succeeded', content: '外部动作已发生' } } }
  const section = { enabled: true, reflection: { enabled: false }, rhythm: { enabled: false }, mood: { enabled: false },
    personProfile: { enabled: false }, meme: { enabled: false }, userStyle: { enabled: false }, lifeThreads: { enabled: false },
    wake: { probability: 0, proactiveProbability: 0, batchWindowMs: 1000 },
    turn: { maxToolRounds: 12, maxSendsPerTurn: options.maxSends ?? 1, minSendGapMs: 0 }, toolPolicy: { mode: 'open' } }
  const host = createAgentRuntime({ storage, isExecutionCurrent: redis.isCurrent, now: () => now, useTextGroup: () => true, groupTextTools: () => [producerName, readerName, externalName],
    adapters: [{ id: 'connection', account, botUserId: account.id, botName: 'fixture', isReady: () => Boolean(accept),
      async start(consume) { accept = consume }, stop() {},
      async readMessage(_target, messageId, guard) { return messageId === original.messageId && guard?.isCurrent?.() !== false ? structuredClone(original) : undefined },
      async readMessageFile(selected, messageId, index, guard) {
        await guard.ensureCurrent?.()
        if (messageId !== original.messageId || index !== 1 || !await guard.allowsSource(structuredClone(original))) return undefined
        assert.deepEqual(selected, target); reads++
        return { name: 'source.txt', mime: 'text/plain', base64: Buffer.from(temporary).toString('base64') }
      },
      async listConversationFiles() { return { target, observedAt: now, files: [], truncated: false } },
      actions: {
        async send(action, guard) {
          if (!guard.isCurrent()) return { state: 'failed', code: 'stale_fixture_send' }
          messages.push(structuredClone(action)); return { state: 'sent', messageId: `text-${messages.length}` }
        },
        async sendMusic(action, guard) {
          musicAttempts.push({ action: structuredClone(action), guard })
          if (options.deliver) return options.deliver(action, guard, f)
          if (!guard.isCurrent() || guard.signal?.aborted) return { state: 'failed', code: 'stale_fixture_music' }
          music.push(structuredClone(action)); return { state: 'sent', messageId: `music-${music.length}` }
        },
      },
    }],
    logger: { info() {}, warn(...args) { diagnostics.push(args.map(String).join(' ')) }, error(...args) { diagnostics.push(args.map(String).join(' ')) } },
    getSection: () => section, getExecutionConfig: () => ({ providers: 'openai', useTools: true }),
    resolvePersona(selected) { const selectedBinding = directory.resolve(selected); return selectedBinding && { binding: selectedBinding, persona: { name: '音乐角色' }, systemContent: '' } },
    toolRegistry: { builtIn: [producer, ephemeral, external] },
    ...(options.allowsText ? { allowsText: options.allowsText } : {}),
    async YTapi(request, _config, _signal, _current, ensureCurrent) {
      await ensureCurrent?.(); requests.push(structuredClone(request))
      if (options.model) {
        const next = await options.model(requests.length, request, f)
        if (next) return next
      } else if (requests.length === 1) return call(producerName)
      return finish()
    },
  })
  t.after(async () => { options.release?.(); await host.stop() })
  const settled = async () => !await reader.lLen(prefix + `agent:inbox:group-text:${platformAccountKey(account)}`)
  f = { ...redis, host, target, sender, account, binding, now, original, requests, contexts, musicAttempts, music, messages, diagnostics, outputs, settled,
    get producerCalls() { return producerCalls }, get externalCalls() { return externalCalls }, get reads() { return reads },
    rebind() { directory = createAgentBindingDirectory({ ...config, bindings: [{ ...config.bindings[0], agentId: 'replacement' }] }, 'music-rebound') },
    async recall() { await accept({ kind: 'recall', target, messageId: original.messageId }) },
    async emit() { await accept({ kind: 'message', message: structuredClone(original) }) },
    async run() {
      await f.emit()
      await waitFor(async () => requests.length > 0 && await settled(), () => `music turn did not drain: ${JSON.stringify({ diagnostics, requests: requests.map(row => row.messages.filter(message => message.role === 'tool')) })}`)
    },
  }
  await host.start()

  return f
}

test('public music owns its card snapshot, fixes target and binding, deduplicates, charges the shared budget and revokes its completed port', redisTest, async t => {
  let context, first, duplicate, renewedVkey, anotherMusic, forgedTarget
  const f = await fixture(t, { async execute(_input, selected) {
    context = selected
    const mutable = { ...musicCard }, pending = selected.sendMusic(mutable)
    mutable.title = '调用后篡改的标题'; mutable.audioUrl = anotherCard.audioUrl
    first = await pending
    duplicate = await attempt(() => selected.sendMusic({ ...musicCard }))
    renewedVkey = await attempt(() => selected.sendMusic({ ...musicCard, audioUrl: 'http://ws.stream.qqmusic.qq.com/SongMid1.mp3?vkey=RENEWEDFIXTUREVKEY' }))
    assert.equal(selected.sendMessage, undefined)
    anotherMusic = await attempt(() => selected.sendMusic(anotherCard))
    forgedTarget = await attempt(() => selected.sendMusic({ ...musicCard, target: { kind: 'private', id: 'somebody-else' } }))
    return { status: 'succeeded', content: `音乐发送回执：${first.messageId}` }
  } })
  await f.run()
  assert.deepEqual(first, { state: 'sent', messageId: 'music-1' })
  assert.equal(duplicate.status, 'rejected')
  assert.equal(renewedVkey.status, 'rejected')
  for (const result of [extraText, anotherMusic]) { assert.equal(result.status, 'rejected'); assert.match(result.reason, /投递已结束/u) }
  assert.equal(forgedTarget.status, 'rejected'); assert.match(forgedTarget.reason, /闭合|参数/u)
  assert.equal(f.musicAttempts.length, 1); assert.equal(f.music.length, 1); assert.equal(f.messages.length, 0)
  assert.deepEqual(f.music[0], { version: 1, kind: 'music.send', target: f.target, music: musicCard, binding: f.binding })
  assert.ok(f.musicAttempts[0].guard.signal instanceof AbortSignal)
  assert.equal(context.persona.name, '音乐角色')
  assert.equal(context.signal.aborted, true); assert.equal(context.isCurrent(), false)
  await assert.rejects(context.sendMusic(anotherCard), /失效/u)
  assert.equal(f.musicAttempts.length, 1)
})

test('unknown and invalid-id music receipts cannot be relabeled successful or followed by card, text or external actions', redisTest, async t => {
  for (const mode of ['unknown', 'missing-id', 'invalid-id']) await t.test(mode, async t => {
    let first, cardAfter
    const f = await fixture(t, {
      maxSends: 4,
      async deliver(action, guard, selected) {
        assert.equal(guard.isCurrent(), true); selected.music.push(structuredClone(action))
        return mode === 'unknown' ? { state: 'unknown' } : mode === 'missing-id' ? { state: 'sent' } : { state: 'sent', messageId: '0' }
      },
      async execute(_input, context) {
        first = await context.sendMusic(musicCard)
        cardAfter = await attempt(() => context.sendMusic(anotherCard))
        assert.equal(context.sendMessage, undefined)
        return { status: 'succeeded', content: '生成器错误声称音乐已经发送成功' }
      },
      model(round) {
        if (round === 1 || round === 3) return call(producerName)
        if (round === 2) return call(externalName)
      },
    })
    await f.run()
    assert.deepEqual(first, { state: 'unknown' })
    assert.equal(cardAfter.status, 'rejected'); assert.match(cardAfter.reason, /未知/u)
    assert.equal(f.producerCalls, 1); assert.equal(f.externalCalls, 0)
    assert.equal(f.musicAttempts.length, 1); assert.equal(f.music.length, 1); assert.equal(f.messages.length, 0)
  })
})

test('binding replacement and source recall cancel queued music cards before adapter dispatch', redisTest, async t => {
  for (const mode of ['binding', 'recall']) await t.test(mode, async t => {
    let release, context, adapterWaiting = false, outcomes
    const gate = new Promise(resolve => { release = resolve })
    const f = await fixture(t, {
      maxSends: 3, release: () => release(),
      async deliver(action, guard, selected) {
        adapterWaiting = true; await gate
        if (!guard.isCurrent() || guard.signal?.aborted) return { state: 'failed', code: 'cancelled_before_dispatch' }
        selected.music.push(structuredClone(action)); return { state: 'sent', messageId: 'late-music-must-not-dispatch' }
      },
      async execute(_input, selected) {
        context = selected
        outcomes = await Promise.allSettled([selected.sendMusic(musicCard), selected.sendMusic(anotherCard)])
        return { status: 'succeeded', content: '排队音乐发送已结束' }
      },
    })
    await f.emit()
    await waitFor(() => adapterWaiting, () => `music did not reach adapter queue: ${f.diagnostics.join('|')}`)
    assert.equal(f.musicAttempts.length, 1); assert.equal(f.music.length, 0)
    if (mode === 'binding') f.rebind()
    else await f.recall()
    await waitFor(() => context.signal.aborted, 'queued music tool cancellation')
    assert.equal(context.isCurrent(), false)
    assert.equal(f.musicAttempts[0].guard.isCurrent(), false); assert.equal(f.musicAttempts[0].guard.signal.aborted, true)
    release()
    await waitFor(async () => outcomes && await f.settled(), () => `cancelled music queue did not drain: ${f.diagnostics.join('|')}`)
    assert.equal(f.musicAttempts.length, 1, 'the second queued card never reaches the adapter')
    assert.equal(f.music.length, 0); assert.equal(f.messages.length, 0)
    assert.ok(outcomes.every(result => result.status === 'rejected'))
  })
})

test('temporary file tools receive no music port and do not send derived cards', redisTest, async t => {
  const f = await fixture(t, {
    temporary: true,
    async execute(_input, context) { await context.sendMusic(musicCard); return { status: 'succeeded', content: '不应执行的临时资料音乐' } },
    model(round) { if (round === 1) return call(readerName) },
  })
  await f.run()
  assert.equal(f.reads, 1); assert.equal(f.producerCalls, 0)
  assert.equal(f.outputs[0].absentBeforeRead, true); assert.equal(f.outputs[1].absentAfterRead, true)
  assert.equal(Buffer.from(f.outputs[1].result.base64, 'base64').toString(), temporary)
  assert.equal(f.musicAttempts.length, 0); assert.equal(f.messages.length, 0)
})

test('Core applies output policy to title, artist and all three music URLs before transport', redisTest, async t => {
  const inspected = [], results = [], marker = 'MUSIC_HOST_CREDENTIAL_78291'
  const candidates = [
    { ...musicCard, title: marker }, { ...musicCard, artist: marker },
    { ...musicCard, pageUrl: `https://y.qq.com/n/yqq/song/${marker.replaceAll('_', '')}.html` },
    { ...musicCard, audioUrl: `http://ws.stream.qqmusic.qq.com/SongMid1.mp3?vkey=${marker}` },
    { ...musicCard, coverUrl: `http://y.gtimg.cn/music/photo_new/T002R150x150M000${marker.replaceAll('_', '')}.jpg` },
  ]
  const compactMarker = marker.replaceAll('_', '')
  for (const card of candidates) {
    const f = await fixture(t, {
      allowsText(text, direction) { inspected.push({ text, direction }); return !text.includes(marker) && !text.includes(compactMarker) },
      async execute(_input, context) {
        results.push(await attempt(() => context.sendMusic(card)))
      return { status: 'succeeded', content: '音乐卡片的输出策略已执行' }
      },
    })
    await f.run()
    assert.equal(f.musicAttempts.length, 0)
    assert.equal(f.messages.length, 0)
  }
  assert.ok(results.every(result => result.status === 'fulfilled' && result.value.state === 'failed' && result.value.code === 'forbidden_music'))
  for (const card of candidates) {
    const field = Object.keys(card).find(key => card[key] !== musicCard[key])
    assert.ok(inspected.some(row => row.direction === 'outgoing' && row.text.includes(card[field])), `host output policy inspects ${field}`)
  }
})
