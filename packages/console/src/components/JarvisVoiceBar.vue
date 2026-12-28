<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { NButton, NInput, NTag } from 'naive-ui'
import { Mic, Square } from 'lucide-vue-next'
import {
  streamJarvisVoiceTurn,
  type JarvisVoiceTurnInput,
  type VoiceSessionEvent,
  type VoiceSessionState
} from '../lib/jarvisPhase5Api'
import { errorText } from '../lib/operations'

const props = defineProps<{ sessionId: string; disabled?: boolean }>()
const emit = defineEmits<{
  'voice-event': [event: VoiceSessionEvent]
  'turn-finished': []
}>()

interface VoiceTurn {
  sessionId: string
  controller: AbortController
  streaming: boolean
  stopRecording?: () => void
}

const badges = {
  idle: { label: '待机', type: 'default' },
  listening: { label: '聆听中', type: 'info' },
  thinking: { label: '思考中', type: 'warning' },
  speaking: { label: '播报中', type: 'success' },
  interrupted: { label: '已打断', type: 'warning' },
  closed: { label: '待机', type: 'default' }
} as const

const microphoneSupported =
  typeof window !== 'undefined' &&
  window.isSecureContext &&
  typeof navigator.mediaDevices?.getUserMedia === 'function' &&
  typeof MediaRecorder !== 'undefined'

const state = ref<VoiceSessionState>('idle')
const turn = shallowRef<VoiceTurn>()
const holding = ref(false)
const playing = ref(false)
const transcript = ref('')
const debugOpen = ref(false)
const error = ref('')
const active = computed(() => Boolean(turn.value) || playing.value)
const visibleState = computed(() => (playing.value ? 'speaking' : state.value))
const badge = computed(() => badges[visibleState.value] ?? badges.idle)

const audioQueue: string[] = []
let currentAudio: HTMLAudioElement | undefined
const maxAudioBytes = ((2 * 1024 * 1024 - 1024) / 4) * 3

function playNext() {
  if (currentAudio) return
  const source = audioQueue.shift()
  playing.value = Boolean(source)
  if (!source) {
    if (!turn.value?.streaming) turn.value = undefined
    return
  }

  const audio = new Audio(source)
  currentAudio = audio
  function advance(failed: boolean) {
    if (currentAudio !== audio) return
    audio.onended = null
    audio.onerror = null
    currentAudio = undefined
    if (failed) error.value = '无法播放语音。请检查浏览器的声音播放权限。'
    playNext()
  }
  audio.onended = () => advance(false)
  audio.onerror = () => advance(true)
  void audio.play().catch(() => advance(true))
}

function stopAudio() {
  audioQueue.length = 0
  const audio = currentAudio
  currentAudio = undefined
  playing.value = false
  if (audio) {
    audio.onended = null
    audio.onerror = null
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
  }
}

function receive(event: VoiceSessionEvent) {
  if (event.type === 'state_changed' && state.value !== 'interrupted') state.value = event.to
  if (event.type === 'barge_in' || state.value === 'interrupted') {
    state.value = 'interrupted'
    stopAudio()
  } else if (
    event.type === 'tts_audio_chunk' &&
    typeof window !== 'undefined' &&
    typeof Audio !== 'undefined'
  ) {
    const { mime, base64 } = event.chunk
    if (/^audio\/[\w.+-]+(?:;\s*codecs=[\w.-]+)?$/i.test(mime) && base64) {
      audioQueue.push(`data:${mime};base64,${base64}`)
      playNext()
    }
  } else if (event.type === 'error') {
    error.value = event.message
  }
  emit('voice-event', event)
}

function finish(current: VoiceTurn) {
  if (turn.value !== current) return
  if (!playing.value) turn.value = undefined
  holding.value = false
  if (state.value !== 'interrupted') state.value = 'idle'
  if (current.streaming) {
    current.streaming = false
    emit('turn-finished')
  }
}

function stopVoice(interrupted: boolean) {
  const current = turn.value
  const from = visibleState.value
  current?.controller.abort()
  stopAudio()
  holding.value = false
  state.value = interrupted ? 'interrupted' : 'idle'
  if (interrupted && current) {
    if (current.streaming) {
      emit('voice-event', { type: 'state_changed', from, to: 'interrupted', at: Date.now() })
    }
    finish(current)
  } else {
    turn.value = undefined
  }
}

async function runTurn(
  initialState: VoiceSessionState,
  input: (
    current: VoiceTurn
  ) => Omit<JarvisVoiceTurnInput, 'sessionId'> | Promise<Omit<JarvisVoiceTurnInput, 'sessionId'>>
) {
  if (props.disabled || active.value) return
  const current: VoiceTurn = {
    sessionId: props.sessionId,
    controller: new AbortController(),
    streaming: false
  }
  turn.value = current
  error.value = ''
  state.value = initialState
  const { signal } = current.controller
  try {
    const payload = await input(current)
    if (signal.aborted) return
    current.streaming = true
    await streamJarvisVoiceTurn(
      { sessionId: current.sessionId, ...payload },
      {
        onEvent: (event) => {
          if (!signal.aborted) receive(event)
        }
      },
      { signal }
    )
  } catch (cause) {
    if (!signal.aborted) error.value = errorText(cause)
  } finally {
    finish(current)
  }
}

async function captureClip(current: VoiceTurn) {
  const { signal } = current.controller
  const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
  let abortRecording: (() => void) | undefined
  try {
    signal.throwIfAborted()
    const mime = ['audio/ogg;codecs=opus', 'audio/wav'].find((value) =>
      MediaRecorder.isTypeSupported?.(value)
    )
    const recorder = new MediaRecorder(microphone, mime ? { mimeType: mime } : undefined)
    const clip = await new Promise<Blob>((resolve, reject) => {
      const chunks: Blob[] = []
      current.stopRecording = () => {
        if (recorder.state !== 'inactive') recorder.stop()
      }
      abortRecording = () => {
        current.stopRecording?.()
        reject(signal.reason)
      }
      signal.addEventListener('abort', abortRecording, { once: true })
      recorder.ondataavailable = ({ data }) => chunks.push(data)
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }))
      recorder.onerror = () => reject(new Error('录音失败，请重试。'))
      recorder.start()
    })
    return { clip, mime }
  } finally {
    if (abortRecording) signal.removeEventListener('abort', abortRecording)
    current.stopRecording?.()
    current.stopRecording = undefined
    for (const track of microphone.getTracks()) track.stop()
  }
}

function checkAudioSize(size: number) {
  if (size > maxAudioBytes) throw new Error('录音超出上传限制，请缩短录音后重试。')
}

async function encodeWav(clip: Blob) {
  // The ASR endpoint accepts Ogg Opus and WAV. Some browsers record in WebM or MP4.
  const context = new AudioContext({ sampleRate: 16000 })
  try {
    const decoded = await context.decodeAudioData(await clip.arrayBuffer())
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) =>
      decoded.getChannelData(index)
    )
    const sampleBytes = decoded.length * 2
    checkAudioSize(44 + sampleBytes)
    const buffer = new ArrayBuffer(44 + sampleBytes)
    const header = new Uint8Array(buffer)
    const encoder = new TextEncoder()
    header.set(encoder.encode('RIFF'), 0)
    header.set(encoder.encode('WAVEfmt '), 8)
    header.set(encoder.encode('data'), 36)
    const view = new DataView(buffer)
    view.setUint32(4, 36 + sampleBytes, true)
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, decoded.sampleRate, true)
    view.setUint32(28, decoded.sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    view.setUint32(40, sampleBytes, true)
    for (let index = 0; index < decoded.length; index += 1) {
      const mono = channels.reduce((sum, channel) => sum + channel[index], 0) / channels.length
      const sample = Math.max(-1, Math.min(1, mono))
      view.setInt16(44 + index * 2, sample * (sample < 0 ? 32768 : 32767), true)
    }
    return new Blob([buffer], { type: 'audio/wav' })
  } finally {
    await context.close()
  }
}

async function audioInput(current: VoiceTurn): Promise<Omit<JarvisVoiceTurnInput, 'sessionId'>> {
  const { clip, mime } = await captureClip(current)
  const { signal } = current.controller
  signal.throwIfAborted()
  if (!clip.size) throw new Error('未录到声音，请按住按钮说话。')
  const audio = mime ? clip : await encodeWav(clip)
  signal.throwIfAborted()
  checkAudioSize(audio.size)
  const audioBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    const abort = () => reader.abort()
    signal.addEventListener('abort', abort, { once: true })
    reader.onloadend = () => signal.removeEventListener('abort', abort)
    reader.onabort = () => reject(signal.reason)
    reader.onerror = () => reject(reader.error ?? new Error('读取录音失败'))
    reader.onload = () => {
      const url = String(reader.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.readAsDataURL(audio)
  })
  return { audioBase64, audioFormat: mime === 'audio/ogg;codecs=opus' ? 'opus' : 'wav' }
}

function startRecording() {
  if (!microphoneSupported || props.disabled || active.value) return
  holding.value = true
  void runTurn('listening', audioInput)
}

function releaseRecording() {
  const current = turn.value
  if (!holding.value || !current) return
  holding.value = false
  if (current.stopRecording) {
    state.value = 'thinking'
    current.stopRecording()
  } else {
    current.controller.abort()
    finish(current)
    error.value = '请授权麦克风后，按住按钮说话。'
  }
}

function cancelRecording() {
  if (holding.value) stopVoice(false)
}

function pointerDown(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) return
  startRecording()
  if (holding.value) (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
}

function recordKey(event: KeyboardEvent) {
  if (event.key !== ' ' && event.key !== 'Enter') return
  event.preventDefault()
  if (event.type === 'keyup') releaseRecording()
  else if (!event.repeat) startRecording()
}

function activateMicrophone(event: MouseEvent) {
  if (event.detail !== 0) return
  if (holding.value) releaseRecording()
  else startRecording()
}

function submitTranscript() {
  const text = transcript.value.trim()
  if (!text || props.disabled || active.value) return
  transcript.value = ''
  void runTurn('thinking', () => ({ transcript: text }))
}

function transcriptKey(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  submitTranscript()
}

watch(
  () => props.sessionId,
  () => {
    stopVoice(false)
    transcript.value = ''
    error.value = ''
  }
)
onBeforeUnmount(() => stopVoice(false))
</script>

<template>
  <section class="voice-bar" aria-label="语音输入">
    <div class="voice-controls">
      <NTag size="small" round :type="badge.type" role="status">{{ badge.label }}</NTag>
      <NButton
        class="push-to-talk"
        size="small"
        secondary
        :type="holding ? 'primary' : 'default'"
        :disabled="!microphoneSupported || (active && !holding) || (disabled && !holding)"
        :aria-pressed="holding"
        @pointerdown="pointerDown"
        @pointerup="releaseRecording"
        @pointercancel="cancelRecording"
        @lostpointercapture="cancelRecording"
        @keydown="recordKey"
        @keyup="recordKey"
        @blur="cancelRecording"
        @click="activateMicrophone"
      >
        <template #icon><Mic :size="15" /></template>
        {{ holding ? '松开发送' : '按住说话' }}
      </NButton>
      <NButton size="small" secondary type="warning" :disabled="!active" @click="stopVoice(true)">
        <template #icon><Square :size="13" /></template>
        打断
      </NButton>
      <NButton
        class="voice-debug"
        size="tiny"
        quaternary
        aria-controls="voice-debug-controls"
        :aria-expanded="debugOpen"
        @click="debugOpen = !debugOpen"
      >
        调试模拟
      </NButton>
    </div>
    <div v-if="debugOpen" id="voice-debug-controls" class="voice-test">
      <NInput
        v-model:value="transcript"
        size="small"
        :maxlength="32000"
        :disabled="disabled || active"
        :input-props="{ 'aria-label': '语音测试文本' }"
        placeholder="输入语音测试文本"
        @keydown="transcriptKey"
      />
      <NButton
        size="small"
        tertiary
        :disabled="disabled || active || !transcript.trim()"
        @click="submitTranscript"
      >
        语音播报模拟
      </NButton>
    </div>
    <small v-if="!microphoneSupported" class="voice-hint">
      浏览器麦克风需要 HTTPS 或 localhost 和录音支持。
    </small>
    <small v-if="error" class="danger-text" role="alert">{{ error }}</small>
  </section>
</template>

<style scoped>
.voice-bar {
  display: grid;
  gap: var(--sp-2);
  min-width: 0;
  padding: var(--sp-2) var(--sp-3);
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-soft);
}
.voice-controls,
.voice-test {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
}
.voice-controls {
  flex-wrap: wrap;
}
.voice-test {
  min-width: 0;
}
.voice-debug {
  margin-inline-start: auto;
}
.push-to-talk {
  touch-action: none;
  user-select: none;
}
.voice-hint {
  color: var(--c-muted);
}
</style>
