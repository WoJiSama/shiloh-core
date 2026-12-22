import type { CapabilityExtensionManifest } from '../../../../src/contracts/capabilityExtension'
import type {
  JarvisLiveStreamEvent,
  JarvisSettingsData as ContractSettingsData,
  JarvisSettingsSnapshot as ContractSettingsSnapshot
} from '../../../../src/contracts/jarvisSettings'
import type { MobilePushDeliveryReceipt } from '../../../../src/contracts/mobileCompanion'
import type { VoiceAudioFormat, VoiceSessionEvent } from '../../../../src/contracts/voiceSession'
import { isRecord, jarvisTransport } from './jarvisTransport'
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

function requestJson<T>(path: string, init: RequestInit, { signal, fetchImpl }: RequestOptions = {}) {
  return jarvisTransport.requestJson<T>(path, { ...init, signal }, fetchImpl)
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


const voiceTypes = new Set<string>([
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

export function streamJarvisVoiceTurn(
  input: JarvisVoiceTurnInput,
  callbacks: { onEvent(event: VoiceSessionEvent): void },
  options?: RequestOptions
): Promise<void> {
  return jarvisTransport.streamSse(
    '/api/jarvis/voice/turn',
    { method: 'POST', body: JSON.stringify(input), signal: options?.signal },
    (type, payload) => {
      if (!voiceTypes.has(type)) return
      if (type === 'error' && typeof payload.error === 'string' && payload.message === undefined) {
        callbacks.onEvent({
          type,
          code: payload.error,
          message: '语音请求失败',
          at: Date.now()
        })
        return
      }
      callbacks.onEvent({ ...payload, type } as VoiceSessionEvent)
    },
    { fetchImpl: options?.fetchImpl }
  )
}

export function streamJarvisLiveEvents(
  callbacks: { onEvent(event: JarvisLiveStreamEvent): void },
  options?: RequestOptions
): Promise<void> {
  return jarvisTransport.streamSse(
    '/api/jarvis/events/stream',
    { method: 'GET', signal: options?.signal },
    (type, payload) => {
      if (type === 'error') throw new Error('实时事件流请求失败')
      if (type !== 'snapshot' && type !== 'jarvis_event' && type !== 'heartbeat') return
      const { at, data, type: _type, ...fields } = payload
      callbacks.onEvent({
        type,
        at: typeof at === 'number' ? at : Date.now(),
        data: isRecord(data) ? data : fields
      })
    },
    { fetchImpl: options?.fetchImpl }
  )
}
