import { Buffer } from 'node:buffer'

import type { AsrTranscriptChunk, StreamingAsrProvider, StreamingTtsProvider, VoiceAudioFormat } from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { validateVoiceAudioFrame } from './modules/voice/domain/voiceTurnPolicy.js'

export interface OpenAiVoiceProviderOptions {
  readonly apiKey: string
  readonly baseUrl?: string
  readonly asrModel?: string
  readonly ttsModel?: string
  readonly defaultVoice?: string
  readonly fetch?: typeof fetch
}

const maxAudioBytes = 10 * 1024 * 1024
const audioFormats = {
  pcm16_16k: { extension: 'wav', uploadMime: 'audio/wav', responseFormat: 'pcm', mime: 'audio/pcm' },
  opus: { extension: 'ogg', uploadMime: 'audio/ogg', responseFormat: 'opus', mime: 'audio/ogg' },
  mp3: { extension: 'mp3', uploadMime: 'audio/mpeg', responseFormat: 'mp3', mime: 'audio/mpeg' },
  wav: { extension: 'wav', uploadMime: 'audio/wav', responseFormat: 'wav', mime: 'audio/wav' },
}

function audioFormat(format: VoiceAudioFormat) {
  if (!Object.hasOwn(audioFormats, format)) throw new Error('Unsupported voice audio format')
  return audioFormats[format]
}

function abortError(): DOMException {
  return new DOMException('OpenAI voice request aborted', 'AbortError')
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError()
}

async function withAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation
  let abort: () => void
  const result = new Promise<T>((resolve, reject) => {
    abort = () => reject(abortError())
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject)
    if (signal.aborted) abort()
  })
  try {
    return await result
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

function wavHeader(byteLength: number, sampleRateHz: number): Buffer<ArrayBuffer> {
  if (byteLength % 2 !== 0) throw new Error('PCM16 audio must contain complete samples')
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + byteLength, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRateHz, 24)
  header.writeUInt32LE(sampleRateHz * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(byteLength, 40)
  return header
}

function createPcmResampler() {
  let tail = Buffer.alloc(0)
  return {
    push(bytes: Buffer): Buffer {
      const input = tail.length ? Buffer.concat([tail, bytes]) : bytes
      const groups = Math.floor(input.length / 6)
      const output = Buffer.allocUnsafe(groups * 4)
      // OpenAI streams PCM at 24 kHz. Average each span of 1.5 input samples for 16 kHz output.
      for (let group = 0; group < groups; group++) {
        const start = input.readInt16LE(group * 6)
        const middle = input.readInt16LE(group * 6 + 2)
        const end = input.readInt16LE(group * 6 + 4)
        output.writeInt16LE(Math.round((2 * start + middle) / 3), group * 4)
        output.writeInt16LE(Math.round((middle + 2 * end) / 3), group * 4 + 2)
      }
      tail = Buffer.from(input.subarray(groups * 6))
      return output
    },
    flush(): Buffer {
      if (tail.length % 2 !== 0) throw new Error('OpenAI speech response ended in an incomplete PCM sample')
      if (tail.length < 4) return tail
      const output = Buffer.allocUnsafe(2)
      output.writeInt16LE(Math.round((2 * tail.readInt16LE(0) + tail.readInt16LE(2)) / 3))
      return output
    },
  }
}

export function createOpenAiVoiceProviders(options: OpenAiVoiceProviderOptions): {
  asr: StreamingAsrProvider
  tts: StreamingTtsProvider
} {
  const baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  const fetchImpl = options.fetch ?? fetch
  const authorization = 'Bearer ' + options.apiKey
  const asrModel = options.asrModel ?? 'whisper-1'
  const ttsModel = options.ttsModel ?? 'tts-1'
  const defaultVoice = options.defaultVoice ?? 'alloy'

  function discard(response: Response): void {
    if (response.body && !response.body.locked) void response.body.cancel().catch(() => {})
  }

  async function post(path: 'transcriptions' | 'speech', body: FormData | string, signal: AbortSignal | undefined): Promise<Response> {
    assertNotAborted(signal)
    let received: Response | undefined
    let response: Response
    try {
      const request = fetchImpl(baseUrl + '/audio/' + path, {
        method: 'POST',
        headers: { Authorization: authorization, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
        body, redirect: 'error', signal: signal ?? null,
      }).then(response => {
        received = response
        if (signal?.aborted) {
          discard(response)
          received = undefined
        }
        assertNotAborted(signal)
        return response
      })
      response = await withAbort(request, signal)
    } catch {
      if (received) discard(received)
      assertNotAborted(signal)
      throw new Error('OpenAI audio ' + path + ' request failed')
    }
    if (signal?.aborted || response.redirected || !response.ok) {
      discard(response)
      assertNotAborted(signal)
      throw new Error('OpenAI audio ' + path + ' request failed (HTTP ' + response.status + ')')
    }
    return response
  }

  async function uploadTranscription(
    audio: Uint8Array,
    format: VoiceAudioFormat,
    sampleRateHz: number,
    callOptions?: { readonly language?: string; readonly signal?: AbortSignal },
  ): Promise<AsrTranscriptChunk> {
    const signal = callOptions?.signal
    assertNotAborted(signal)
    if (!(audio instanceof Uint8Array) || !audio.byteLength || audio.byteLength > maxAudioBytes) {
      throw new Error('OpenAI transcription requires between 1 byte and 10 MiB of audio')
    }
    const { extension, uploadMime } = audioFormat(format)
    const bytes = Uint8Array.from(audio)
    const file = new Blob(format === 'pcm16_16k' ? [wavHeader(bytes.length, sampleRateHz), bytes] : [bytes], { type: uploadMime })
    const form = new FormData()
    form.set('file', file, 'audio.' + extension)
    form.set('model', asrModel)
    if (callOptions?.language) form.set('language', callOptions.language)

    const response = await post('transcriptions', form, signal)
    if (signal?.aborted) {
      discard(response)
      throw abortError()
    }
    let data: { text?: unknown; language?: unknown } | null
    try {
      data = await withAbort(response.json(), signal) as typeof data
    } catch {
      assertNotAborted(signal)
      throw new Error('Invalid OpenAI transcription response')
    }
    assertNotAborted(signal)
    if (typeof data?.text !== 'string') throw new Error('OpenAI transcription response is missing text')
    return {
      text: data.text, isFinal: true, ...(typeof data.language === 'string' ? { language: data.language } : {}),
    }
  }

  const asr: StreamingAsrProvider = {
    transcribeBuffer(audio, callOptions) {
      return uploadTranscription(audio, callOptions.format, 16_000, callOptions)
    },
    async *transcribeStream(audio, callOptions) {
      const signal = callOptions?.signal
      assertNotAborted(signal)
      const iterator = audio[Symbol.asyncIterator]()
      let bytes = new Uint8Array()
      let size = 0
      let format: VoiceAudioFormat | undefined
      let sampleRateHz = 16_000
      let ended = false
      try {
        for (;;) {
          assertNotAborted(signal)
          const next = await withAbort(iterator.next(), signal)
          assertNotAborted(signal)
          if (next.done) {
            ended = true
            break
          }
          const frame = validateVoiceAudioFrame(next.value)
          if (format !== undefined && (frame.format !== format || frame.sampleRateHz !== sampleRateHz)) {
            throw new Error('Voice audio format and sample rate must stay consistent throughout transcription')
          }
          format = frame.format
          sampleRateHz = frame.sampleRateHz
          const total = size + frame.bytes.byteLength
          if (total > maxAudioBytes) throw new Error('Voice audio stream exceeds 10 MiB')
          if (total > bytes.length) {
            const expanded = new Uint8Array(Math.min(maxAudioBytes, Math.max(4_096, bytes.length * 2, total)))
            expanded.set(bytes.subarray(0, size))
            bytes = expanded
          }
          bytes.set(frame.bytes, size)
          size = total
        }
      } finally {
        if (!ended && iterator.return) void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
      }
      if (!format) throw new Error('Voice audio stream is empty')
      yield await uploadTranscription(bytes.subarray(0, size), format, sampleRateHz, callOptions)
    },
  }

  const tts: StreamingTtsProvider = {
    async *synthesizeStream(text, callOptions) {
      const signal = callOptions?.signal
      const format = callOptions?.format ?? 'mp3'
      const { responseFormat, mime } = audioFormat(format)
      const response = await post('speech', JSON.stringify({
        model: ttsModel, input: text, voice: callOptions?.voice ?? defaultVoice, response_format: responseFormat,
      }), signal)
      if (!response.body) throw new Error('OpenAI speech response is missing audio')

      const reader = response.body.getReader()
      const cancel = () => { void reader.cancel().catch(() => {}) }
      const pcm = format === 'pcm16_16k' ? createPcmResampler() : undefined
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        for (;;) {
          assertNotAborted(signal)
          let next: ReadableStreamReadResult<Uint8Array>
          try {
            next = await reader.read()
          } catch {
            assertNotAborted(signal)
            throw new Error('OpenAI speech response stream failed')
          }
          assertNotAborted(signal)
          if (next.done) break
          const bytes = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength)
          const output = pcm ? pcm.push(bytes) : bytes
          if (output.length) yield { format, mime, base64: output.toString('base64') }
        }
        const tail = pcm?.flush()
        if (tail?.length) yield { format, mime, base64: tail.toString('base64') }
      } finally {
        signal?.removeEventListener('abort', cancel)
        cancel()
        reader.releaseLock()
      }
    },
  }

  return { asr, tts }
}
