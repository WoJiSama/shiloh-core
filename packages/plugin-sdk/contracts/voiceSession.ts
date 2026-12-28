/**
 * Phase 4 Full-Duplex Streaming Voice Interaction contracts.
 *
 * Orchestrates low-latency Wake-Word / VAD gating, Streaming ASR,
 * sentence-chunked Streaming TTS, and immediate Barge-In interruption
 * against the platform-neutral `AgentKernel`.
 */
import type { KernelStreamEvent, KernelTurnResult } from './agentKernel.js'
import type { UnifiedScopeKey } from './unifiedStorage.js'

export type VoiceSessionState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'closed'

export type VoiceAudioFormat = 'pcm16_16k' | 'opus' | 'mp3' | 'wav'

export interface VoiceAudioFrame {
  readonly format: VoiceAudioFormat
  readonly sampleRateHz: number
  readonly bytes: Uint8Array
  readonly sequence: number
  readonly capturedAt: number
}

export interface VoiceTurnConfig {
  readonly wakeWords?: readonly string[]
  readonly requireWakeWord?: boolean
  readonly bargeInEnabled?: boolean
  readonly silenceTimeoutMs?: number
  readonly maxUtteranceMs?: number
  readonly language?: string
  readonly ttsVoice?: string
  readonly ttsFormat?: VoiceAudioFormat
  readonly minChunkChars?: number
  readonly maxChunkChars?: number
}

export interface AsrTranscriptChunk {
  readonly text: string
  readonly isFinal: boolean
  readonly confidence?: number
  readonly language?: string
}

export interface StreamingAsrProvider {
  transcribeStream(
    audio: AsyncIterable<VoiceAudioFrame>,
    options?: { readonly language?: string; readonly signal?: AbortSignal },
  ): AsyncIterable<AsrTranscriptChunk>
  transcribeBuffer?(
    audio: Uint8Array,
    options: { readonly format: VoiceAudioFormat; readonly language?: string; readonly signal?: AbortSignal },
  ): Promise<AsrTranscriptChunk>
}

export interface TtsAudioChunk {
  readonly seq: number
  readonly format: VoiceAudioFormat
  readonly mime: string
  readonly base64: string
  readonly textSegment: string
}

export interface StreamingTtsProvider {
  synthesizeStream(
    text: string,
    options?: { readonly voice?: string; readonly format?: VoiceAudioFormat; readonly signal?: AbortSignal },
  ): AsyncIterable<Omit<TtsAudioChunk, 'seq' | 'textSegment'>>
}

export type VoiceSessionEvent =
  | { readonly type: 'state_changed'; readonly from: VoiceSessionState; readonly to: VoiceSessionState; readonly at: number }
  | { readonly type: 'wake_detected'; readonly wakeWord: string; readonly transcript: string; readonly at: number }
  | { readonly type: 'asr_partial'; readonly text: string; readonly at: number }
  | { readonly type: 'asr_final'; readonly text: string; readonly at: number }
  | { readonly type: 'barge_in'; readonly reason: string; readonly interruptedTurnId?: string; readonly at: number }
  | { readonly type: 'kernel_event'; readonly event: KernelStreamEvent; readonly turnId?: string; readonly at: number }
  | { readonly type: 'tts_audio_chunk'; readonly chunk: TtsAudioChunk; readonly at: number }
  | { readonly type: 'tts_done'; readonly totalChunks: number; readonly at: number }
  | { readonly type: 'turn_complete'; readonly transcript: string; readonly result: KernelTurnResult; readonly at: number }
  | { readonly type: 'error'; readonly code: string; readonly message: string; readonly at: number }

export interface VoiceTurnInput {
  readonly turnId?: string
  readonly scope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly transcript?: string
  readonly audio?: { readonly bytes: Uint8Array; readonly format: VoiceAudioFormat }
  readonly audioStream?: AsyncIterable<VoiceAudioFrame>
  readonly config?: VoiceTurnConfig
  readonly signal?: AbortSignal
  readonly occurredAt?: number
  readonly isCurrent?: () => boolean
  readonly ensureCurrent?: () => Promise<void>
}

export interface VoiceSessionController {
  getState(): VoiceSessionState
  /** Immediately cancels any in-flight ASR, AgentKernel turn, and TTS playback (full-duplex barge-in). */
  interrupt(reason?: string): boolean
  runVoiceTurn(input: VoiceTurnInput): AsyncIterable<VoiceSessionEvent>
  close(): void
}
