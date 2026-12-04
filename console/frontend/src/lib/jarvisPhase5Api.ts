import type { CapabilityExtensionManifest } from '../../../../src/contracts/capabilityExtension'
import type {
  JarvisLiveStreamEvent,
  JarvisSettingsData as ContractSettingsData,
  JarvisSettingsSnapshot as ContractSettingsSnapshot
} from '../../../../src/contracts/jarvisSettings'
import type { MobilePushDeliveryReceipt } from '../../../../src/contracts/mobileCompanion'
import type { VoiceAudioFormat, VoiceSessionEvent } from '../../../../src/contracts/voiceSession'
import { ApiError } from './api'
import type {
  ButlerBriefingSettings,
  ButlerMemoryConsolidationSettings,
  JarvisMcpServerSetting
} from './jarvisPhase8Api'

export type { CapabilityExtensionManifest } from '../../../../src/contracts/capabilityExtension'
export type {
  JarvisLiveStreamEvent,
  JarvisPersonaBindingSettings
} from '../../../../src/contracts/jarvisSettings'
export type {
  GeofenceZone,
  MobilePushDeliveryReceipt
} from '../../../../src/contracts/mobileCompanion'
export type {
  QqGroupExtensionPolicy,
  QqGroupParticipationMode,
  QqKernelSettings
} from '../../../../src/contracts/qqKernelChannel'
export type { VoiceSessionEvent, VoiceSessionState } from '../../../../src/contracts/voiceSession'
export type {
  ButlerBriefingSettings,
  ButlerMemoryConsolidationSettings,
  JarvisMcpServerSetting
} from './jarvisPhase8Api'

export interface JarvisSettingsData extends ContractSettingsData {
  readonly memoryConsolidation?: ButlerMemoryConsolidationSettings
  readonly briefing?: ButlerBriefingSettings
  readonly mcpServers?: JarvisMcpServerSetting[]
}

export type JarvisSettingsSnapshot = JarvisSettingsData &
  Pick<ContractSettingsSnapshot, 'schema' | 'version' | 'updatedAt'>

interface RequestOptions {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface JarvisVoiceTurnInput {
  sessionId: string
  transcript?: string
  audioBase64?: string
  audioFormat?: VoiceAudioFormat
  config?: Record<string, unknown>
}

function consoleToken(): string {
  try {
    return localStorage.getItem('shiloh-console-token') || ''
  } catch {
    return ''
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function jarvisFetch(
  path: string,
  init: RequestInit,
  { signal, fetchImpl = fetch }: RequestOptions = {}
) {
  const headers = new Headers(init.headers)
  const token = consoleToken()
  if (token) headers.set('x-console-token', token)
  if (!headers.has('accept')) headers.set('accept', 'application/json')
  if (init.body) headers.set('content-type', 'application/json')

  const response = await fetchImpl(path, {
    ...init,
    signal,
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error'
  })
  if (response.ok) return response

  const data: unknown = await response.json().catch(() => undefined)
  if (response.status === 401 && typeof window !== 'undefined' && !signal?.aborted) {
    window.dispatchEvent(new CustomEvent('console:unauthorized'))
  }
  const details = isRecord(data)
    ? { ...data, error: typeof data.error === 'string' ? data.error : undefined }
    : {}
  throw new ApiError(response.status, details)
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
  options?: RequestOptions
): Promise<T> {
  const response = await jarvisFetch(path, init, options)
  return (await response.json()) as T
}

export async function fetchJarvisSettings(
  options?: RequestOptions
): Promise<JarvisSettingsSnapshot> {
  const data = await requestJson<{ settings: JarvisSettingsSnapshot }>(
    '/api/jarvis/settings',
    { method: 'GET' },
    options
  )
  return data.settings
}

export async function fetchMountedExtensions(options?: RequestOptions): Promise<{
  available: boolean
  extensions: CapabilityExtensionManifest[]
}> {
  const data = await requestJson<unknown>('/api/jarvis/extensions', { method: 'GET' }, options)
  if (
    !isRecord(data) ||
    typeof data.available !== 'boolean' ||
    !Array.isArray(data.extensions) ||
    data.extensions.some(
      (extension: unknown) =>
        !isRecord(extension) ||
        typeof extension.id !== 'string' ||
        typeof extension.name !== 'string' ||
        typeof extension.defaultRiskTier !== 'string'
    )
  ) {
    throw new Error('扩展包接口返回格式无效')
  }
  return { available: data.available, extensions: data.extensions as CapabilityExtensionManifest[] }
}

export interface JarvisPersonaOption {
  readonly id: string
  readonly name: string
}

export async function fetchJarvisPersonas(options?: RequestOptions): Promise<{
  available: boolean
  personas: JarvisPersonaOption[]
}> {
  const data = await requestJson<unknown>('/api/jarvis/personas', { method: 'GET' }, options)
  if (
    !isRecord(data) ||
    typeof data.available !== 'boolean' ||
    !Array.isArray(data.personas) ||
    data.personas.some(
      (item: unknown) =>
        !isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string'
    )
  ) {
    throw new Error('人设列表接口返回格式无效')
  }
  return { available: data.available, personas: data.personas as JarvisPersonaOption[] }
}

export async function saveJarvisSettings(input: {
  expectedVersion: number
  settings: JarvisSettingsData
}): Promise<JarvisSettingsSnapshot> {
  const data = await requestJson<{ settings: JarvisSettingsSnapshot }>('/api/jarvis/settings', {
    method: 'PUT',
    body: JSON.stringify(input)
  })
  return data.settings
}

export async function testJarvisMobilePush(input: {
  title: string
  body: string
  severity?: 'info' | 'warn' | 'critical'
  deepLink?: string
}): Promise<readonly MobilePushDeliveryReceipt[]> {
  const data = await requestJson<{ receipts: readonly MobilePushDeliveryReceipt[] }>(
    '/api/jarvis/mobile/push/test',
    { method: 'POST', body: JSON.stringify(input) }
  )
  return data.receipts
}

async function streamSse(
  path: string,
  init: RequestInit,
  onFrame: (eventName: string, payload: Record<string, unknown>) => void,
  options: RequestOptions = {}
): Promise<void> {
  const { signal } = options
  if (signal?.aborted) return
  const decoder = new TextDecoder()
  let eventName = ''
  let dataLines: string[] = []
  let pendingLine = ''
  let skipLeadingLf = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let cancellation: Promise<void> | undefined
  let ended = false

  function cancel() {
    cancellation ??= reader?.cancel().catch(() => {})
  }

  function acceptLine(line: string) {
    if (!line) {
      const data = dataLines.join('\n')
      const name = eventName
      eventName = ''
      dataLines = []
      if (!data) return
      let payload: unknown
      try {
        payload = JSON.parse(data)
      } catch {
        return
      }
      if (isRecord(payload)) onFrame(name, payload)
      return
    }
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '')
    if (field === 'event') eventName = value
    if (field === 'data') dataLines.push(value)
  }

  function acceptChunk(chunk: string) {
    if (!chunk) return
    let from = skipLeadingLf && chunk.startsWith('\n') ? 1 : 0
    skipLeadingLf = chunk.endsWith('\r')
    for (const separator of chunk.matchAll(/\r\n|[\r\n]/g)) {
      if (separator.index < from) continue
      const line = pendingLine + chunk.slice(from, separator.index)
      pendingLine = ''
      from = separator.index + separator[0].length
      acceptLine(line)
      if (signal?.aborted) return
    }
    pendingLine += chunk.slice(from)
  }

  try {
    const response = await jarvisFetch(
      path,
      { ...init, headers: { accept: 'text/event-stream' } },
      options
    )
    reader = response.body?.getReader()
    if (signal?.aborted) return
    if (!reader) throw new Error('贾维斯接口未返回事件流')
    const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    if (mime && mime !== 'text/event-stream') throw new Error('贾维斯接口未返回 SSE 响应')

    signal?.addEventListener('abort', cancel, { once: true })
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (signal?.aborted) break
      if (done) {
        ended = true
        acceptChunk(decoder.decode())
        break
      }
      acceptChunk(decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    if (!signal?.aborted) throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (reader) {
      if (!ended) cancel()
      await cancellation
      reader.releaseLock()
    }
  }
}

const voiceTypes = new Set<unknown>([
  'state_changed',
  'wake_detected',
  'asr_partial',
  'asr_final',
  'barge_in',
  'kernel_event',
  'tts_audio_chunk',
  'tts_done',
  'turn_complete',
  'error'
] satisfies VoiceSessionEvent['type'][])

function frameType(eventName: string, payload: Record<string, unknown>): unknown {
  if (!eventName || eventName === 'message') return payload.type
  if (payload.type === undefined || payload.type === eventName) return eventName
}

export function streamJarvisVoiceTurn(
  input: JarvisVoiceTurnInput,
  callbacks: { onEvent(event: VoiceSessionEvent): void },
  options?: RequestOptions
): Promise<void> {
  return streamSse(
    '/api/jarvis/voice/turn',
    { method: 'POST', body: JSON.stringify(input) },
    (name, payload) => {
      const type = frameType(name, payload)
      if (!voiceTypes.has(type)) return
      if (type === 'error' && typeof payload.error === 'string' && payload.message === undefined) {
        callbacks.onEvent({
          type,
          code: payload.error,
          message: '贾维斯语音请求失败',
          at: Date.now()
        })
        return
      }
      callbacks.onEvent({ ...payload, type } as VoiceSessionEvent)
    },
    options
  )
}

export function streamJarvisLiveEvents(
  callbacks: { onEvent(event: JarvisLiveStreamEvent): void },
  options?: RequestOptions
): Promise<void> {
  return streamSse(
    '/api/jarvis/events/stream',
    { method: 'GET' },
    (name, payload) => {
      const type = frameType(name, payload)
      if (type === 'error') throw new Error('贾维斯实时事件流请求失败')
      if (type !== 'snapshot' && type !== 'jarvis_event' && type !== 'heartbeat') return
      const { at, data, type: _type, ...fields } = payload
      callbacks.onEvent({
        type,
        at: typeof at === 'number' ? at : Date.now(),
        data: isRecord(data) ? data : fields
      })
    },
    options
  )
}
