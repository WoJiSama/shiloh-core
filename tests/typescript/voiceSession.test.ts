import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test, { type TestContext } from 'node:test'

import type { StreamingModelProvider } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import type { VoiceAudioFormat, VoiceAudioFrame, VoiceSessionEvent, VoiceTurnInput } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'
import {
  createSentenceSpeechChunker,
  DEFAULT_WAKE_WORDS,
  detectWakeWord,
  estimatePcm16RmsEnergy,
  sanitizeTextForSpeech,
  validateVoiceAudioFrame,
} from '../../plugins/channel-voice/modules/voice/domain/voiceTurnPolicy.js'
import { createOpenAiVoiceProviders } from '../../apps/server/modules/voice/infrastructure/openaiVoiceProviders.js'
import { createVoiceSessionController } from '../../apps/server/modules/voice/infrastructure/voiceSessionController.js'

const scope = { trustDomain: 'owner', agentId: 'shiloh', scopeKind: 'private', scopeId: 'owner-voice' } satisfies UnifiedScopeKey
const now = () => 2_000
const baseUrl = 'https://voice.example.test/v1'
const apiKey = 'voice-secret-key'

function input(overrides: Partial<VoiceTurnInput> = {}): VoiceTurnInput {
  return { scope, senderId: 'owner', senderName: 'Lin', ...overrides }
}

function audioFrame(overrides: Partial<VoiceAudioFrame> = {}): VoiceAudioFrame {
  return { format: 'pcm16_16k', sampleRateHz: 16_000, bytes: Uint8Array.of(0, 0), sequence: 0, capturedAt: 0, ...overrides }
}

async function* frames(...audio: VoiceAudioFrame[]): AsyncGenerator<VoiceAudioFrame> {
  yield* audio
}

function audioChunk(value: string) {
  return { format: 'mp3' as const, mime: 'audio/mpeg', base64: Buffer.from(value).toString('base64') }
}

function gate() {
  let open!: () => void
  const ready = new Promise<void>(resolve => { open = resolve })
  return { ready, open }
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const item of stream) result.push(item)
  return result
}

function setupKernel(context: TestContext, modelProvider: StreamingModelProvider) {
  const storage = createSqliteUnifiedStorage({ filename: ':memory:', now: now() })
  context.after(() => storage.close())
  return createAgentKernel({ storage, modelProvider, defaultModel: 'test-model', baseSystemPrompt: 'You are Shiloh.', now })
}

test('matches Chinese and English wake words at the start of the utterance', () => {
  assert.deepEqual(DEFAULT_WAKE_WORDS, ['希洛', '贾维斯', 'jarvis', 'hey jarvis'])
  assert.ok(Object.isFrozen(DEFAULT_WAKE_WORDS))
  assert.deepEqual(detectWakeWord('  「希洛」，请告诉我时间。 '), {
    matched: true, wakeWord: '希洛', strippedTranscript: '请告诉我时间。',
  })
  assert.deepEqual(detectWakeWord('贾维斯帮我记下来'), {
    matched: true, wakeWord: '贾维斯', strippedTranscript: '帮我记下来',
  })
  assert.deepEqual(detectWakeWord('... HEY Jarvis:  set a timer.'), {
    matched: true, wakeWord: 'hey jarvis', strippedTranscript: 'set a timer.',
  })
  assert.deepEqual(detectWakeWord('jarvis!'), { matched: true, wakeWord: 'jarvis', strippedTranscript: '' })
  assert.deepEqual(detectWakeWord('Jarvis, /status'), { matched: true, wakeWord: 'jarvis', strippedTranscript: '/status' })
  assert.deepEqual(detectWakeWord('assistant status', ['Assistant']), {
    matched: true, wakeWord: 'Assistant', strippedTranscript: 'status',
  })
  for (const transcript of ['It is Jarvis', 'jarvisian', ' ', 'Hello, 希洛']) {
    assert.deepEqual(detectWakeWord(transcript), { matched: false })
  }
})

test('removes Markdown noise while keeping spoken content', () => {
  assert.equal(
    sanitizeTextForSpeech('## **Answer**\n\n__Use__  `this` and [the guide](https://example.test/a_(b)).\n```ts\nconst value = 1\n```\n'),
    'Answer Use this and the guide. const value = 1',
  )
})

test('chunks incremental Chinese and English sentences and flushes the remaining words', () => {
  const chunker = createSentenceSpeechChunker()
  assert.deepEqual(chunker.push('**Hello'), [])
  assert.deepEqual(chunker.push(' world.** Read [the gui'), ['Hello world.'])
  assert.deepEqual(chunker.push('de](https://example.'), [])
  assert.deepEqual(chunker.push('test/path); 这个句子还没'), ['Read the guide;'])
  assert.deepEqual(chunker.push('结束！\nAnd one last thought'), ['这个句子还没结束！'])
  assert.deepEqual(chunker.flush(), ['And one last thought'])
  assert.deepEqual(chunker.flush(), [])

  const short = createSentenceSpeechChunker()
  assert.deepEqual(short.push('Hi.'), [])
  assert.deepEqual(short.push(' Here is the rest.\n'), ['Hi. Here is the rest.'])
})

test('uses secondary boundaries and hard splits long stretches of speech', () => {
  const chunker = createSentenceSpeechChunker({ minChunkChars: 4, maxChunkChars: 10 })
  assert.deepEqual(chunker.push('Alpha, beta'), ['Alpha,'])
  assert.deepEqual(chunker.push(' gamma delta'), ['beta gamma'])
  assert.deepEqual(chunker.flush(), ['delta'])
  assert.deepEqual(chunker.push('1234567890123'), ['1234567890'])
  assert.deepEqual(chunker.flush(), ['123'])
  const emoji = createSentenceSpeechChunker({ minChunkChars: 1, maxChunkChars: 3 })
  assert.deepEqual(emoji.push('ab😀cd'), ['ab', '😀c'])
  assert.deepEqual(emoji.flush(), ['d'])
})

test('measures signed little-endian PCM16 energy and ignores incomplete samples', () => {
  assert.equal(estimatePcm16RmsEnergy(new Uint8Array()), 0)
  assert.equal(estimatePcm16RmsEnergy(Uint8Array.of(255)), 0)
  assert.equal(estimatePcm16RmsEnergy(new Uint8Array(16)), 0)
  const bytes = Uint8Array.of(0xff, 0, 0x80, 0, 0x40, 0xff).subarray(1)
  assert.ok(Math.abs(estimatePcm16RmsEnergy(bytes) - Math.sqrt((1 + 0.25) / 2)) < 1e-12)
})

test('validates audio frame format, size, sample rate, sequence and capture time', () => {
  const frame = audioFrame()
  assert.equal(validateVoiceAudioFrame(frame), frame)
  assert.doesNotThrow(() => validateVoiceAudioFrame(audioFrame({ sampleRateHz: 8_000, bytes: new Uint8Array(1024 * 1024) })))
  assert.doesNotThrow(() => validateVoiceAudioFrame(audioFrame({ sampleRateHz: 48_000 })))
  const invalid: Array<[Partial<VoiceAudioFrame>, RegExp]> = [
    [{ format: 'aac' as VoiceAudioFormat }, /format/],
    [{ sampleRateHz: 7_999 }, /sample rate/],
    [{ sampleRateHz: 48_001 }, /sample rate/],
    [{ sampleRateHz: 16_000.5 }, /sample rate/],
    [{ bytes: new Uint8Array() }, /1 MiB/],
    [{ bytes: new Uint8Array(1024 * 1024 + 1) }, /1 MiB/],
    [{ sequence: -1 }, /sequence/],
    [{ sequence: 0.5 }, /sequence/],
    [{ capturedAt: -1 }, /capture time/],
    [{ capturedAt: Number.NaN }, /capture time/],
  ]
  for (const [overrides, message] of invalid) assert.throws(() => validateVoiceAudioFrame(audioFrame(overrides)), message)
})

test('pipelines ASR, kernel text and ordered sentence audio', { timeout: 5_000 }, async context => {
  const kernelContinued = gate()
  const firstAudio = gate()
  const modelDone = gate()
  let secondSentenceProduced = false
  const firstSentence = 'Here is the first sentence.'
  const secondSentence = 'Now for the second sentence!'
  const tail = 'One last thought'
  const segments: string[] = []
  const frame = audioFrame()
  const kernel = setupKernel(context, {
    async *streamCompletion(request) {
      assert.equal(request.messages.at(-1)?.content, 'Tell me a story')
      yield { type: 'text_delta', delta: '**Here is the first' }
      yield { type: 'text_delta', delta: ' sentence.**' }
      kernelContinued.open()
      await firstAudio.ready
      secondSentenceProduced = true
      yield { type: 'text_delta', delta: ' ' + secondSentence + ' ' + tail }
      modelDone.open()
      yield { type: 'done', finishReason: 'stop' }
    },
  })
  const controller = createVoiceSessionController({
    kernel,
    now,
    defaultConfig: { requireWakeWord: true, language: 'en', ttsVoice: 'alloy', ttsFormat: 'mp3' },
    asrProvider: {
      async *transcribeStream(audio, options) {
        assert.equal(options?.language, 'en')
        assert.ok(options?.signal)
        assert.deepEqual(await collect(audio), [frame])
        yield { text: 'Hey Jarvis', isFinal: false }
        yield { text: 'Hey Jarvis, Tell me a story', isFinal: true }
      },
    },
    ttsProvider: {
      async *synthesizeStream(text, options) {
        segments.push(text)
        assert.equal(options?.voice, 'alloy')
        assert.equal(options?.format, 'mp3')
        assert.ok(options?.signal)
        if (text === firstSentence) {
          await kernelContinued.ready
          yield audioChunk('first')
          await modelDone.ready
          yield audioChunk('continued')
        } else {
          yield audioChunk(text)
        }
      },
    },
  })

  const events: VoiceSessionEvent[] = []
  for await (const event of controller.runVoiceTurn(input({ turnId: 'story', audioStream: frames(frame) }))) {
    events.push(event)
    if (event.type === 'tts_audio_chunk' && event.chunk.seq === 1) {
      assert.equal(controller.getState(), 'speaking')
      assert.equal(secondSentenceProduced, false)
      firstAudio.open()
    }
  }
  assert.deepEqual(events.slice(0, 4), [
    { type: 'state_changed', from: 'idle', to: 'listening', at: now() },
    { type: 'asr_partial', text: 'Hey Jarvis', at: now() },
    { type: 'asr_final', text: 'Hey Jarvis, Tell me a story', at: now() },
    { type: 'wake_detected', wakeWord: 'hey jarvis', transcript: 'Hey Jarvis, Tell me a story', at: now() },
  ])
  assert.deepEqual(segments, [firstSentence, secondSentence, tail])
  assert.deepEqual(events.filter(event => event.type === 'tts_audio_chunk').map(event => [
    event.chunk.seq, event.chunk.textSegment, Buffer.from(event.chunk.base64, 'base64').toString(),
  ]), [[1, firstSentence, 'first'], [2, firstSentence, 'continued'], [3, secondSentence, secondSentence], [4, tail, tail]])
  assert.deepEqual(events.filter(event => event.type === 'state_changed').map(event => event.to), ['listening', 'thinking', 'speaking', 'idle'])
  const [ttsDone, complete, idle] = events.slice(-3)
  assert.deepEqual(ttsDone, { type: 'tts_done', totalChunks: 4, at: now() })
  assert.equal(complete?.type, 'turn_complete')
  assert.equal(complete.transcript, 'Tell me a story')
  assert.equal(complete.result.turnId, 'story')
  assert.equal(complete.result.status, 'completed')
  assert.deepEqual(idle, { type: 'state_changed', from: 'speaking', to: 'idle', at: now() })
  assert.equal(controller.getState(), 'idle')
})

test('rejects buffered speech without the required wake word before reaching the kernel', async context => {
  let requests = 0
  const kernel = setupKernel(context, {
    async *streamCompletion() { requests++ },
  })
  const audio = audioFrame()
  const controller = createVoiceSessionController({
    kernel,
    now,
    defaultConfig: { language: 'en' },
    asrProvider: {
      async *transcribeStream() { assert.fail('expected buffered transcription') },
      async transcribeBuffer(bytes, options) {
        assert.equal(bytes, audio.bytes)
        assert.equal(options.format, audio.format)
        assert.equal(options.language, 'en')
        assert.ok(options.signal)
        return { text: 'Tell me the time', isFinal: true }
      },
    },
  })
  const events = await collect(controller.runVoiceTurn(input({ audio, config: { requireWakeWord: true } })))
  assert.deepEqual(events, [
    { type: 'state_changed', from: 'idle', to: 'listening', at: now() },
    { type: 'asr_final', text: 'Tell me the time', at: now() },
    { type: 'state_changed', from: 'listening', to: 'idle', at: now() },
  ])
  assert.equal(requests, 0)
})

test('a follow-up started from turn_complete begins from idle', async context => {
  const kernel = setupKernel(context, {
    async *streamCompletion() { yield { type: 'text_delta', delta: 'Done.' } },
  })
  const controller = createVoiceSessionController({ kernel, now })
  const events: VoiceSessionEvent[] = []
  for await (const event of controller.runVoiceTurn(input({ transcript: 'first' }))) {
    events.push(event)
    if (event.type === 'turn_complete') {
      const next = await collect(controller.runVoiceTurn(input({ transcript: 'second' })))
      assert.deepEqual(next[0], { type: 'state_changed', from: 'idle', to: 'listening', at: now() })
      assert.equal(next.some(event => event.type === 'barge_in'), false)
    }
  }
  assert.deepEqual(events.at(-1), { type: 'state_changed', from: 'thinking', to: 'idle', at: now() })
})

test('barge-in aborts pending kernel and TTS reads immediately and allows a fresh turn', { timeout: 5_000 }, async context => {
  const kernelWaiting = gate()
  const ttsWaiting = gate()
  const releaseOldReads = gate()
  const kernelStopped = gate()
  const ttsStopped = gate()
  context.after(releaseOldReads.open)
  let kernelSignal: AbortSignal | undefined
  let ttsSignal: AbortSignal | undefined
  const kernel = setupKernel(context, {
    async *streamCompletion(request, options) {
      if (request.messages.at(-1)?.content === 'old request') {
        kernelSignal = options?.signal
        try {
          yield { type: 'text_delta', delta: 'The old answer starts here.' }
          kernelWaiting.open()
          await releaseOldReads.ready
          yield { type: 'text_delta', delta: 'Stale kernel output.' }
        } finally {
          kernelStopped.open()
        }
      } else {
        yield { type: 'text_delta', delta: 'Here is a fresh answer.' }
      }
    },
  })
  const controller = createVoiceSessionController({
    kernel,
    ttsProvider: {
      async *synthesizeStream(text, options) {
        if (text === 'The old answer starts here.') {
          ttsSignal = options?.signal
          try {
            yield audioChunk('old audio')
            ttsWaiting.open()
            await releaseOldReads.ready
            yield audioChunk('stale audio')
          } finally {
            ttsStopped.open()
            throw new Error('late TTS rejection')
          }
        } else {
          yield audioChunk(text)
        }
      },
    },
  })
  const old = collect(controller.runVoiceTurn(input({ turnId: 'old', transcript: 'old request' })))
  await Promise.all([kernelWaiting.ready, ttsWaiting.ready])
  assert.equal(controller.getState(), 'speaking')
  assert.ok(kernelSignal)
  assert.ok(ttsSignal)
  assert.equal(controller.interrupt('owner_spoke'), true)
  assert.equal(kernelSignal.aborted, true)
  assert.equal(ttsSignal.aborted, true)
  assert.equal(controller.getState(), 'interrupted')
  assert.equal(controller.interrupt(), false)

  const oldEvents = await old
  assert.deepEqual(oldEvents.filter(event => event.type === 'barge_in').map(event => [event.reason, event.interruptedTurnId]), [['owner_spoke', 'old']])
  const oldAudioIndex = oldEvents.findIndex(event => event.type === 'tts_audio_chunk')
  assert.ok(oldAudioIndex >= 0)
  assert.deepEqual(oldEvents.slice(oldAudioIndex + 1).map(event => event.type), ['state_changed', 'barge_in', 'state_changed'])
  assert.equal(controller.getState(), 'idle')

  const fresh = await collect(controller.runVoiceTurn(input({ turnId: 'fresh', transcript: 'new request' })))
  assert.deepEqual(fresh.filter(event => event.type === 'tts_audio_chunk').map(event => [
    event.chunk.seq, event.chunk.textSegment,
  ]), [[1, 'Here is a fresh answer.']])
  assert.equal(fresh.find(event => event.type === 'turn_complete')?.result.turnId, 'fresh')
  releaseOldReads.open()
  await Promise.all([kernelStopped.ready, ttsStopped.ready])
  assert.equal(controller.getState(), 'idle')
  assert.equal(controller.interrupt(), false)
})

test('a new turn immediately barges in unless automatic barge-in is disabled', { timeout: 5_000 }, async context => {
  const asrWaiting = gate()
  const releaseAsr = gate()
  context.after(releaseAsr.open)
  let asrSignal: AbortSignal | undefined
  const kernel = setupKernel(context, {
    async *streamCompletion(request) {
      assert.equal(request.messages.at(-1)?.content, 'replacement')
      yield { type: 'text_delta', delta: 'New turn.' }
    },
  })
  const controller = createVoiceSessionController({
    kernel,
    asrProvider: {
      async *transcribeStream(_audio, options) {
        asrSignal = options?.signal
        asrWaiting.open()
        await releaseAsr.ready
        yield { text: 'stale transcript', isFinal: true }
      },
    },
  })
  const old = collect(controller.runVoiceTurn(input({ turnId: 'listening', audioStream: frames(audioFrame()) })))
  await asrWaiting.ready
  const blocked = await collect(controller.runVoiceTurn(input({ transcript: 'blocked', config: { bargeInEnabled: false } })))
  assert.equal(blocked.find(event => event.type === 'error')?.code, 'voice_turn_active')
  assert.equal(asrSignal?.aborted, false)

  const replacement = controller.runVoiceTurn(input({ transcript: 'replacement' }))
  assert.equal(asrSignal?.aborted, true)
  const [oldEvents, newEvents] = await Promise.all([old, collect(replacement)])
  assert.equal(oldEvents.find(event => event.type === 'barge_in')?.reason, 'user_barge_in')
  assert.equal(oldEvents.some(event => event.type === 'asr_final' || event.type === 'kernel_event'), false)
  assert.equal(newEvents.find(event => event.type === 'turn_complete')?.result.status, 'completed')
  assert.equal(controller.getState(), 'idle')
})

test('closing during listening aborts ASR and leaves the session closed', async context => {
  const asrWaiting = gate()
  const releaseAsr = gate()
  context.after(releaseAsr.open)
  let asrSignal: AbortSignal | undefined
  const kernel = setupKernel(context, { async *streamCompletion() { assert.fail('unexpected model call') } })
  const controller = createVoiceSessionController({
    kernel,
    now,
    asrProvider: {
      async *transcribeStream(_audio, options) {
        asrSignal = options?.signal
        asrWaiting.open()
        await releaseAsr.ready
      },
    },
  })
  const pending = collect(controller.runVoiceTurn(input({ audioStream: frames(audioFrame()) })))
  await asrWaiting.ready
  controller.close()
  assert.equal(asrSignal?.aborted, true)
  assert.equal(controller.getState(), 'closed')
  assert.deepEqual((await pending).at(-1), { type: 'state_changed', from: 'listening', to: 'closed', at: now() })
  assert.equal(controller.interrupt(), false)
  assert.equal((await collect(controller.runVoiceTurn(input({ transcript: 'closed' })))).find(event => event.type === 'error')?.code, 'voice_session_closed')
})

test('OpenAI ASR uploads multipart buffered audio and wraps streamed PCM16 as WAV', async () => {
  const requests: Request[] = []
  const { asr } = createOpenAiVoiceProviders({
    baseUrl: baseUrl + '/', apiKey, asrModel: 'transcription-model',
    async fetch(url, init) {
      requests.push(new Request(url, init))
      return Response.json({ text: 'recognized speech', language: 'en' })
    },
  })
  assert.ok(asr.transcribeBuffer)
  const transcript = { text: 'recognized speech', language: 'en', isFinal: true }
  assert.deepEqual(await asr.transcribeBuffer(Uint8Array.of(1, 2, 3), { format: 'mp3', language: 'en' }), transcript)
  assert.deepEqual(await collect(asr.transcribeStream(frames(
    audioFrame({ bytes: Uint8Array.of(1, 2) }),
    audioFrame({ bytes: Uint8Array.of(3, 4), sequence: 1 }),
  ))), [transcript])

  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.url, baseUrl + '/audio/transcriptions')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.get('authorization'), 'Bearer ' + apiKey)
    assert.equal(request.redirect, 'error')
    assert.match(request.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/)
  }
  const bufferForm = await requests[0]!.formData()
  assert.equal(bufferForm.get('model'), 'transcription-model')
  assert.equal(bufferForm.get('language'), 'en')
  const bufferFile = bufferForm.get('file')
  assert.ok(bufferFile instanceof File)
  assert.equal(bufferFile.name, 'audio.mp3')
  assert.equal(bufferFile.type, 'audio/mpeg')
  assert.deepEqual(new Uint8Array(await bufferFile.arrayBuffer()), Uint8Array.of(1, 2, 3))

  const streamForm = await requests[1]!.formData()
  assert.equal(streamForm.get('language'), null)
  const wav = streamForm.get('file')
  assert.ok(wav instanceof File)
  assert.equal(wav.type, 'audio/wav')
  const bytes = Buffer.from(await wav.arrayBuffer())
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.readUInt32LE(24), 16_000)
  assert.equal(bytes.readUInt32LE(40), 4)
  assert.deepEqual(bytes.subarray(44), Buffer.from([1, 2, 3, 4]))
})

test('OpenAI ASR bounds captured audio before posting and cancels a pending frame read', async () => {
  let requests = 0
  const { asr } = createOpenAiVoiceProviders({
    apiKey,
    async fetch() {
      requests++
      return Response.json({ text: 'unexpected' })
    },
  })
  const fullFrame = new Uint8Array(1024 * 1024)
  const overLimit = frames(...Array.from({ length: 11 }, (_, sequence) => audioFrame({ sequence, bytes: fullFrame })))
  await assert.rejects(collect(asr.transcribeStream(overLimit)), /exceeds 10 MiB/)

  const abort = new AbortController()
  const readStarted = gate()
  let returned = false
  const audio: AsyncIterable<VoiceAudioFrame> = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          readStarted.open()
          return new Promise(() => {})
        },
        async return() {
          returned = true
          return { done: true, value: undefined }
        },
      }
    },
  }
  const pending = collect(asr.transcribeStream(audio, { signal: abort.signal }))
  await readStarted.ready
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(returned, true)
  assert.equal(requests, 0)
})

test('OpenAI TTS posts JSON and yields each audio chunk before the body ends', async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller } })
  let request: Request | undefined
  const { tts } = createOpenAiVoiceProviders({
    baseUrl, apiKey, ttsModel: 'speech-model',
    async fetch(url, init) {
      request = new Request(url, init)
      return new Response(body)
    },
  })
  const iterator = tts.synthesizeStream('Speak now.', { voice: 'nova', format: 'wav' })[Symbol.asyncIterator]()
  try {
    const first = iterator.next()
    writer.enqueue(Uint8Array.of(1, 2))
    assert.deepEqual(await first, { done: false, value: { format: 'wav', mime: 'audio/wav', base64: 'AQI=' } })
    assert.ok(request)
    assert.equal(request.url, baseUrl + '/audio/speech')
    assert.equal(request.method, 'POST')
    assert.equal(request.redirect, 'error')
    assert.equal(request.headers.get('authorization'), 'Bearer ' + apiKey)
    assert.equal(request.headers.get('content-type'), 'application/json')
    assert.deepEqual(await request.json(), { model: 'speech-model', input: 'Speak now.', voice: 'nova', response_format: 'wav' })
    writer.enqueue(Uint8Array.of(3, 4, 5))
    writer.close()
    const next = await iterator.next()
    assert.equal(next.done, false)
    assert.deepEqual(Buffer.from(next.value.base64, 'base64'), Buffer.from([3, 4, 5]))
    assert.equal((await iterator.next()).done, true)
  } finally {
    await iterator.return?.()
  }
  assert.equal(body.locked, false)
})

test('OpenAI TTS resamples PCM across byte boundaries for pcm16_16k output', async () => {
  const pcm = Buffer.alloc(8)
  for (const [index, value] of [3_000, 0, -3_000, 1_200].entries()) pcm.writeInt16LE(value, index * 2)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(pcm.subarray(0, 3))
      controller.enqueue(pcm.subarray(3))
      controller.close()
    },
  })
  let requestedFormat: unknown
  const { tts } = createOpenAiVoiceProviders({
    apiKey,
    async fetch(_url, init) {
      requestedFormat = JSON.parse(String(init?.body)).response_format
      return new Response(body)
    },
  })
  const audio = await collect(tts.synthesizeStream('Speak.', { format: 'pcm16_16k' }))
  assert.equal(requestedFormat, 'pcm')
  assert.ok(audio.every(chunk => chunk.format === 'pcm16_16k' && chunk.mime === 'audio/pcm'))
  const bytes = Buffer.concat(audio.map(chunk => Buffer.from(chunk.base64, 'base64')))
  assert.equal(bytes.length, 6)
  assert.deepEqual([bytes.readInt16LE(0), bytes.readInt16LE(2), bytes.readInt16LE(4)], [2_000, -2_000, 1_200])
})

test('OpenAI TTS cancels its reader immediately on abort and suppresses further audio', async () => {
  let cancelled = false
  const responseBody = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(Uint8Array.of(1, 2)) },
    cancel() { cancelled = true },
  })
  const abort = new AbortController()
  let fetchSignal: AbortSignal | null | undefined
  const { tts } = createOpenAiVoiceProviders({
    apiKey,
    async fetch(_url, init) {
      fetchSignal = init?.signal
      return new Response(responseBody)
    },
  })
  const iterator = tts.synthesizeStream('Speak now.', { signal: abort.signal })[Symbol.asyncIterator]()
  try {
    assert.equal((await iterator.next()).done, false)
    assert.equal(fetchSignal, abort.signal)
    const pending = iterator.next()
    abort.abort(new Error(apiKey))
    assert.equal(cancelled, true)
    await assert.rejects(pending, { name: 'AbortError', message: 'OpenAI voice request aborted' })
  } finally {
    await iterator.return?.()
  }
  assert.equal(responseBody.locked, false)
})

test('OpenAI TTS disposes of a response received after the request was aborted', async () => {
  const abort = new AbortController()
  const requestStarted = gate()
  const releaseResponse = gate()
  const responseCancelled = gate()
  const { tts } = createOpenAiVoiceProviders({
    apiKey,
    async fetch() {
      requestStarted.open()
      await releaseResponse.ready
      return new Response(new ReadableStream({ cancel: responseCancelled.open }))
    },
  })
  const pending = collect(tts.synthesizeStream('Speak now.', { signal: abort.signal }))
  await requestStarted.ready
  abort.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  releaseResponse.open()
  await responseCancelled.ready
})

test('OpenAI voice errors do not expose API keys echoed by servers or transports', async () => {
  const { asr, tts } = createOpenAiVoiceProviders({
    apiKey,
    async fetch(url) {
      const status = String(url).endsWith('/speech') ? 503 : 429
      return new Response('echoed authorization: Bearer ' + apiKey, { status, statusText: 'echoed ' + apiKey })
    },
  })
  const checkError = (pattern: RegExp) => (error: Error) => {
    assert.match(error.message, pattern)
    assert.ok(!error.stack?.includes(apiKey))
    assert.equal(error.cause, undefined)
    return true
  }
  assert.ok(asr.transcribeBuffer)
  await assert.rejects(asr.transcribeBuffer(Uint8Array.of(1), { format: 'mp3' }), checkError(/HTTP 429/))
  await assert.rejects(collect(tts.synthesizeStream('test')), checkError(/HTTP 503/))

  const failing = createOpenAiVoiceProviders({ apiKey, async fetch() { throw new Error('Transport error ' + apiKey) } })
  await assert.rejects(collect(failing.tts.synthesizeStream('test')), checkError(/request failed/))
})
