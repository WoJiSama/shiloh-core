import { randomUUID } from 'node:crypto'

import type { AgentKernel, KernelStreamEvent, KernelTurnResult } from '../../../contracts/agentKernel.js'
import type {
  AsrTranscriptChunk,
  StreamingAsrProvider,
  StreamingTtsProvider,
  TtsAudioChunk,
  VoiceAudioFrame,
  VoiceSessionController,
  VoiceSessionEvent,
  VoiceSessionState,
  VoiceTurnConfig,
  VoiceTurnInput,
} from '../../../contracts/voiceSession.js'
import { createSentenceSpeechChunker, detectWakeWord, validateVoiceAudioFrame } from '../domain/voiceTurnPolicy.js'

export interface VoiceSessionControllerOptions {
  readonly kernel: AgentKernel
  readonly asrProvider?: StreamingAsrProvider
  readonly ttsProvider?: StreamingTtsProvider
  readonly defaultConfig?: VoiceTurnConfig
  readonly now?: () => number
}

type StateChange = Extract<VoiceSessionEvent, { type: 'state_changed' }>
type TtsChunk = Omit<TtsAudioChunk, 'seq' | 'textSegment'>
type ReplyUpdate =
  | { type: 'kernel'; next: IteratorResult<KernelStreamEvent, KernelTurnResult> }
  | { type: 'tts'; next: IteratorResult<TtsChunk, unknown> }
  | { type: 'error'; error: unknown }

interface ActiveTurn {
  readonly id: string
  readonly cancellation: AbortController
  readonly lifecycleEvents: Array<StateChange | Extract<VoiceSessionEvent, { type: 'barge_in' }>>
  finished: boolean
  idleChange?: StateChange
}

async function waitForSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void
  const result = new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason)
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

function closeStream(iterator: AsyncIterator<unknown> | undefined): void {
  // A provider can still be waiting on a read when its turn is cancelled.
  if (iterator?.return) void Promise.resolve().then(() => iterator.return?.()).catch(() => {})
}

async function* readStream<T>(stream: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  signal.throwIfAborted()
  const iterator = stream[Symbol.asyncIterator]()
  let ended = false
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await waitForSignal(iterator.next(), signal)
      signal.throwIfAborted()
      if (next.done) {
        ended = true
        return
      }
      yield next.value
    }
  } finally {
    if (!ended) closeStream(iterator)
  }
}

async function* validateFrames(frames: AsyncIterable<VoiceAudioFrame>, signal: AbortSignal): AsyncGenerator<VoiceAudioFrame> {
  for await (const frame of readStream(frames, signal)) yield validateVoiceAudioFrame(frame)
}

export function createVoiceSessionController(options: VoiceSessionControllerOptions): VoiceSessionController {
  const { kernel, asrProvider, ttsProvider } = options
  const now = options.now ?? Date.now
  let state: VoiceSessionState = 'idle'
  let activeTurn: ActiveTurn | undefined

  function transition(to: VoiceSessionState): StateChange | undefined {
    if (state === to) return undefined
    const from = state
    state = to
    return { type: 'state_changed', from, to, at: now() }
  }

  function releaseTurn(turn: ActiveTurn): void {
    if (activeTurn !== turn) return
    activeTurn = undefined
    const change = transition('idle')
    if (change) turn.idleChange = change
  }

  function interrupt(reason = 'user_barge_in'): boolean {
    const turn = activeTurn
    if (!turn || turn.finished || turn.cancellation.signal.aborted) return false
    const change = transition('interrupted')
    if (change) turn.lifecycleEvents.push(change)
    turn.lifecycleEvents.push({ type: 'barge_in', reason, interruptedTurnId: turn.id, at: change?.at ?? now() })
    turn.cancellation.abort()
    return true
  }

  function close(): void {
    const turn = activeTurn
    activeTurn = undefined
    const change = transition('closed')
    if (change && turn) turn.lifecycleEvents.push(change)
    if (turn && !turn.finished) turn.cancellation.abort()
  }

  async function* transcribe(input: VoiceTurnInput, config: VoiceTurnConfig, signal: AbortSignal): AsyncGenerator<AsrTranscriptChunk> {
    signal.throwIfAborted()
    if (input.transcript !== undefined) {
      yield { text: input.transcript, isFinal: true }
      return
    }
    if (!asrProvider) throw new Error('Voice input requires an ASR provider')

    const asrOptions = { signal, ...(config.language === undefined ? {} : { language: config.language }) }
    if (input.audioStream) {
      yield* readStream(asrProvider.transcribeStream(validateFrames(input.audioStream, signal), asrOptions), signal)
      return
    }
    if (input.audio && asrProvider.transcribeBuffer) {
      yield await waitForSignal(asrProvider.transcribeBuffer(input.audio.bytes, { ...asrOptions, format: input.audio.format }), signal)
      return
    }
    throw new Error('Voice input requires a transcript, an audio stream, or supported buffered audio')
  }

  async function* streamReply(
    turn: ActiveTurn,
    input: VoiceTurnInput,
    config: VoiceTurnConfig,
    transcript: string,
    occurredAt: number,
  ): AsyncGenerator<VoiceSessionEvent, { result: KernelTurnResult; totalChunks: number }> {
    const signal = turn.cancellation.signal
    const chunker = ttsProvider && createSentenceSpeechChunker(config)
    const ttsOptions = {
      signal,
      ...(config.ttsVoice === undefined ? {} : { voice: config.ttsVoice }),
      ...(config.ttsFormat === undefined ? {} : { format: config.ttsFormat }),
    }
    const segments: string[] = []
    const updates: ReplyUpdate[] = []
    let notify: (() => void) | undefined
    let kernelStream: ReturnType<AgentKernel['streamTurn']> | undefined = kernel.streamTurn({
      turnId: turn.id, clientTurnId: turn.id, platform: 'web', scope: input.scope, senderId: input.senderId, senderName: input.senderName,
      text: transcript, directlyAddressed: true, occurredAt, signal,
    })
    let speech: { iterator: AsyncIterator<TtsChunk, unknown>; text: string } | undefined
    let result: KernelTurnResult | undefined
    let totalChunks = 0

    function publish(update: ReplyUpdate): void {
      if (signal.aborted) return
      updates.push(update)
      notify?.()
    }

    // Keep one read in flight per stream so slow synthesis doesn't stall the model.
    function watch<T>(operation: Promise<T>, update: (next: T) => ReplyUpdate): void {
      void operation.then(next => publish(update(next)), error => publish({ type: 'error', error }))
    }

    function startSpeech(): void {
      if (!ttsProvider || speech) return
      const text = segments.shift()
      if (text === undefined) return
      const iterator = ttsProvider.synthesizeStream(text, ttsOptions)[Symbol.asyncIterator]()
      speech = { iterator, text }
      watch(iterator.next(), next => ({ type: 'tts', next }))
    }

    try {
      watch(kernelStream.next(), next => ({ type: 'kernel', next }))
      while (kernelStream || speech || segments.length) {
        signal.throwIfAborted()
        startSpeech()
        signal.throwIfAborted()
        if (!updates.length) {
          await waitForSignal(new Promise<void>(resolve => { notify = resolve }), signal)
          notify = undefined
          signal.throwIfAborted()
        }
        const update = updates.shift()!
        if (update.type === 'error') throw update.error
        if (update.type === 'kernel') {
          if (update.next.done) {
            kernelStream = undefined
            result = update.next.value ?? result
            if (chunker) segments.push(...chunker.flush())
            continue
          }
          const event = update.next.value
          if (event.type === 'turn_complete') result = event.result
          if (event.type === 'text_delta' && chunker) {
            for (const segment of chunker.push(event.delta)) segments.push(segment)
            startSpeech()
          }
          signal.throwIfAborted()
          yield { type: 'kernel_event', event, turnId: turn.id, at: now() }
          signal.throwIfAborted()
          watch(kernelStream!.next(), next => ({ type: 'kernel', next }))
          continue
        }
        if (update.next.done) {
          speech = undefined
          continue
        }
        if (totalChunks === 0) {
          const change = transition('speaking')
          if (change) yield change
          signal.throwIfAborted()
        }
        const { iterator, text } = speech!
        yield { type: 'tts_audio_chunk', chunk: { ...update.next.value, seq: ++totalChunks, textSegment: text }, at: now() }
        signal.throwIfAborted()
        watch(iterator.next(), next => ({ type: 'tts', next }))
      }
    } finally {
      closeStream(kernelStream)
      closeStream(speech?.iterator)
    }
    if (!result) throw new Error('Kernel stream ended without a turn result')
    return { result, totalChunks }
  }

  async function* executeTurn(turn: ActiveTurn, input: VoiceTurnInput, config: VoiceTurnConfig): AsyncGenerator<VoiceSessionEvent> {
    const signal = turn.cancellation.signal
    const occurredAt = input.occurredAt ?? now()
    const listening = transition('listening')
    if (listening) yield listening

    let transcript: string | undefined
    for await (const chunk of transcribe(input, config, signal)) {
      signal.throwIfAborted()
      if (chunk.isFinal) {
        transcript = chunk.text.trim()
        yield { type: 'asr_final', text: chunk.text, at: now() }
        break
      }
      yield { type: 'asr_partial', text: chunk.text, at: now() }
    }
    signal.throwIfAborted()
    if (!transcript) return
    if (config.requireWakeWord === true) {
      const wake = detectWakeWord(transcript, config.wakeWords)
      if (!wake.matched) return
      yield { type: 'wake_detected', wakeWord: wake.wakeWord, transcript, at: now() }
      signal.throwIfAborted()
      transcript = wake.strippedTranscript
      if (!transcript) return
    }

    const thinking = transition('thinking')
    if (thinking) yield thinking
    signal.throwIfAborted()
    const { result, totalChunks } = yield* streamReply(turn, input, config, transcript, occurredAt)
    signal.throwIfAborted()
    if (ttsProvider) yield { type: 'tts_done', totalChunks, at: now() }
    signal.throwIfAborted()
    turn.finished = true
    yield { type: 'turn_complete', transcript, result, at: now() }
  }

  async function* startTurn(input: VoiceTurnInput, config: VoiceTurnConfig): AsyncGenerator<VoiceSessionEvent> {
    if (input.signal?.aborted) return
    if (activeTurn && !activeTurn.finished && !activeTurn.cancellation.signal.aborted) {
      if (config.bargeInEnabled === false) {
        yield { type: 'error', code: 'voice_turn_active', message: 'A voice turn is already active', at: now() }
        return
      }
      interrupt()
    }
    if (state === 'closed') {
      yield { type: 'error', code: 'voice_session_closed', message: 'Voice session is closed', at: now() }
      return
    }
    if (input.signal?.aborted) return
    if (activeTurn?.finished) releaseTurn(activeTurn)

    const turn: ActiveTurn = {
      id: input.turnId ?? randomUUID(), cancellation: new AbortController(), lifecycleEvents: [], finished: false,
    }
    activeTurn = turn
    const abort = () => turn.cancellation.abort()
    input.signal?.addEventListener('abort', abort, { once: true })
    try {
      try {
        yield* executeTurn(turn, input, config)
        turn.finished = true
      } catch (error) {
        if (!turn.cancellation.signal.aborted) {
          abort()
          const message = error instanceof Error ? error.message : String(error)
          yield { type: 'error', code: 'voice_turn_failed', message, at: now() }
        }
      }
      yield* turn.lifecycleEvents
    } finally {
      input.signal?.removeEventListener('abort', abort)
      releaseTurn(turn)
      if (!turn.finished) abort()
    }
    if (turn.idleChange) yield turn.idleChange
  }

  function runVoiceTurn(input: VoiceTurnInput): AsyncIterable<VoiceSessionEvent> {
    const config = { ...options.defaultConfig, ...input.config }
    if (!input.signal?.aborted && config.bargeInEnabled !== false) interrupt()
    return startTurn(input, config)
  }

  return { getState: () => state, interrupt, runVoiceTurn, close }
}
