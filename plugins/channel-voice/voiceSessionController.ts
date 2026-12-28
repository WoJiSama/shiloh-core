import { randomUUID } from 'node:crypto'

import type { AgentKernel, KernelStreamEvent, KernelTurnResult } from '../../packages/plugin-sdk/contracts/agentKernel.js'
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
} from '../../packages/plugin-sdk/contracts/voiceSession.js'
import { protectKernelText, screenedKernelDeltas } from '../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { createSentenceSpeechChunker, detectWakeWord, validateVoiceAudioFrame } from './modules/voice/domain/voiceTurnPolicy.js'

const FORBIDDEN_INPUT_MESSAGE = '输入内容包含受保护凭据或敏感信息，已拦截'
const VOICE_TURN_FAILED_MESSAGE = '语音回合执行失败，请稍后重试'

export interface VoiceSessionControllerOptions {
  readonly kernel: AgentKernel
  readonly asrProvider?: StreamingAsrProvider
  readonly ttsProvider?: StreamingTtsProvider
  readonly defaultConfig?: VoiceTurnConfig
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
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
  const { kernel, asrProvider, ttsProvider, allowsText, sanitizeText } = options
  const now = options.now ?? Date.now
  const guardOutput = Boolean(allowsText || sanitizeText)
  const screenText = (text: string): string => protectKernelText(text, allowsText)
  const sanitizeReply = (text: string): string => protectKernelText(text, allowsText, sanitizeText)

  function sanitizeTurnResult(rawResult: KernelTurnResult): KernelTurnResult {
    if (!guardOutput) return rawResult
    return {
      ...rawResult,
      replyText: sanitizeReply(rawResult.replyText),
      ...(rawResult.errorMessage === undefined ? {} : { errorMessage: screenText(rawResult.errorMessage) }),
      pendingApprovals: rawResult.pendingApprovals.map(approval => ({
        ...approval,
        argumentsJson: screenText(approval.argumentsJson),
        summary: screenText(approval.summary),
      })),
    }
  }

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
    if (input.ensureCurrent) {
      await input.ensureCurrent()
      signal.throwIfAborted()
    }
    const chunker = ttsProvider && createSentenceSpeechChunker(config)
    const buffer = guardOutput ? { text: [] as string[], reasoning: [] as string[] } : undefined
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
      ...(input.isCurrent ? { isCurrent: input.isCurrent } : {}),
      ...(input.ensureCurrent ? { ensureCurrent: input.ensureCurrent } : {}),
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
      while (segments.length) {
        const candidate = segments.shift()!
        if (allowsText?.(candidate) === false) continue
        const cleanSegment = guardOutput ? sanitizeReply(candidate) : candidate
        if (!cleanSegment || allowsText?.(cleanSegment) === false) continue
        const iterator = ttsProvider.synthesizeStream(cleanSegment, ttsOptions)[Symbol.asyncIterator]()
        speech = { iterator, text: cleanSegment }
        watch(iterator.next(), next => ({ type: 'tts', next }))
        return
      }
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
            result = update.next.value ? sanitizeTurnResult(update.next.value) : result
            if (chunker && !buffer) segments.push(...chunker.flush())
            continue
          }
          let event = update.next.value
          if (buffer) {
            switch (event.type) {
              case 'text_delta':
                buffer.text.push(event.delta)
                signal.throwIfAborted()
                watch(kernelStream!.next(), next => ({ type: 'kernel', next }))
                continue
              case 'reasoning_delta':
                buffer.reasoning.push(event.delta)
                signal.throwIfAborted()
                watch(kernelStream!.next(), next => ({ type: 'kernel', next }))
                continue
              case 'tool_call_result':
                event = { ...event, content: sanitizeReply(event.content) }
                break
              case 'approval_required':
                event = { ...event, summary: screenText(event.summary) }
                break
              case 'skipped':
                event = { ...event, reason: screenText(event.reason) }
                break
              case 'error':
                event = { ...event, message: VOICE_TURN_FAILED_MESSAGE }
                break
              case 'turn_complete': {
                const reasoning = screenText(buffer.reasoning.join(''))
                for (const delta of screenedKernelDeltas('reasoning_delta', buffer.reasoning, reasoning)) {
                  signal.throwIfAborted()
                  yield { type: 'kernel_event', event: delta, turnId: turn.id, at: now() }
                }
                const rawReply = buffer.text.join('')
                const reply = sanitizeReply(rawReply)
                for (const delta of screenedKernelDeltas('text_delta', buffer.text, reply)) {
                  signal.throwIfAborted()
                  yield { type: 'kernel_event', event: delta, turnId: turn.id, at: now() }
                }
                if (chunker && reply && allowsText?.(rawReply) !== false) {
                  segments.push(...chunker.push(reply), ...chunker.flush())
                  startSpeech()
                }
                const sanitizedResult = sanitizeTurnResult(event.result)
                result = sanitizedResult
                event = { ...event, result: sanitizedResult }
                break
              }
            }
          } else {
            if (event.type === 'turn_complete') result = event.result
            if (event.type === 'text_delta' && chunker) {
              for (const segment of chunker.push(event.delta)) segments.push(segment)
              startSpeech()
            }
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
        const trimmed = chunk.text.trim()
        if (allowsText?.(chunk.text) === false || allowsText?.(trimmed) === false) {
          yield { type: 'error', code: 'forbidden_text', message: FORBIDDEN_INPUT_MESSAGE, at: now() }
          return
        }
        transcript = trimmed
        yield { type: 'asr_final', text: chunk.text, at: now() }
        break
      }
      if (allowsText?.(chunk.text) === false) {
        yield { type: 'error', code: 'forbidden_text', message: FORBIDDEN_INPUT_MESSAGE, at: now() }
        return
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
      } catch {
        if (!turn.cancellation.signal.aborted) {
          abort()
          yield { type: 'error', code: 'voice_turn_failed', message: VOICE_TURN_FAILED_MESSAGE, at: now() }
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
