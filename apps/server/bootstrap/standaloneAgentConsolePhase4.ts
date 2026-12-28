import { randomUUID } from 'node:crypto'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../../../packages/core/contracts/agentConsole.js'
import type { JarvisEventBus } from '../../../packages/plugin-sdk/contracts/eventBus.js'
import { WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'
import type { GeofenceZone } from '../../../packages/plugin-sdk/contracts/mobileCompanion.js'
import type { VoiceAudioFormat, VoiceSessionController, VoiceSessionEvent, VoiceTurnConfig } from '../../../packages/plugin-sdk/contracts/voiceSession.js'
import { buildGeofenceEventInput, validateMobilePushPayload } from '../../../packages/core/control-plane/mobile/domain/mobilePolicy.js'
import { createMobileGeofenceTracker } from '../modules/mobile/infrastructure/mobileCompanionNode.js'
import type { MobilePushRouter } from '../../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'

const audioFormats = ['pcm16_16k', 'opus', 'mp3', 'wav'] as const satisfies readonly VoiceAudioFormat[]
const severities = ['info', 'warn', 'critical'] as const

export interface Phase4ConsoleServicePorts {
  readonly scopedOwner?: boolean
  readonly agentId: string
  readonly ownerUserId: string
  readonly voiceController?: VoiceSessionController
  readonly zones?: readonly GeofenceZone[]
  readonly getZones?: () => readonly GeofenceZone[]
  readonly eventBus?: Pick<JarvisEventBus, 'publish'>
  readonly pushRouter?: MobilePushRouter
  readonly getPushRouter?: () => MobilePushRouter | undefined
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
  readonly now?: () => number
}

function invalidRequest(): never {
  throw new AgentConsoleError('invalid_request')
}

function jsonObject(value: AgentConsoleJson, fields: readonly string[]): Readonly<Record<string, AgentConsoleJson>> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    return invalidRequest()
  }
  return value as Readonly<Record<string, AgentConsoleJson>>
}

function text(value: unknown, maxLength = Infinity): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) return invalidRequest()
  return value
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(candidate => candidate === value) ?? invalidRequest()
}

function validateInput<T>(validate: () => T): T {
  try { return validate() }
  catch (error) {
    if (error instanceof TypeError) return invalidRequest()
    throw error
  }
}

function audioBytes(value: AgentConsoleJson): Uint8Array {
  if (typeof value !== 'string' || !value) return invalidRequest()
  const bytes = Buffer.from(value, 'base64')
  const encoded = bytes.toString('base64')
  if (encoded !== value && encoded.replace(/=+$/u, '') !== value) return invalidRequest()
  return bytes
}

function voiceConfig(value: AgentConsoleJson): VoiceTurnConfig {
  const config = jsonObject(value, ['wakeWords', 'requireWakeWord', 'bargeInEnabled', 'silenceTimeoutMs',
    'maxUtteranceMs', 'language', 'ttsVoice', 'ttsFormat', 'minChunkChars', 'maxChunkChars'])
  const { wakeWords, requireWakeWord, bargeInEnabled, silenceTimeoutMs, maxUtteranceMs,
    language, ttsVoice, ttsFormat, minChunkChars, maxChunkChars } = config
  if (wakeWords !== undefined) {
    if (!Array.isArray(wakeWords)) return invalidRequest()
    for (const word of wakeWords) text(word)
  }
  for (const flag of [requireWakeWord, bargeInEnabled]) {
    if (flag !== undefined && typeof flag !== 'boolean') return invalidRequest()
  }
  for (const size of [silenceTimeoutMs, maxUtteranceMs, minChunkChars, maxChunkChars]) {
    if (size !== undefined && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1)) return invalidRequest()
  }
  if (typeof minChunkChars === 'number' && typeof maxChunkChars === 'number' && minChunkChars > maxChunkChars) return invalidRequest()
  if (language !== undefined) text(language)
  if (ttsVoice !== undefined) text(ttsVoice)
  if (ttsFormat !== undefined) choice(ttsFormat, audioFormats)
  return config as VoiceTurnConfig
}

async function* streamVoice(events: AsyncIterable<VoiceSessionEvent>): AsyncGenerator<AgentConsoleSseEvent> {
  for await (const event of events) {
    yield { event: event.type, data: event as unknown as AgentConsoleJson }
  }
}

export function createStandalonePhase4ConsoleServices(ports: Phase4ConsoleServicePorts): readonly AgentConsoleService[] {
  const { agentId, ownerUserId, voiceController, eventBus, now = Date.now } = ports
  const resolvePushRouter = () => ports.getPushRouter ? ports.getPushRouter() : ports.pushRouter
  let trackedZonesSignature: string | undefined
  let geofences = ports.zones === undefined ? undefined : createMobileGeofenceTracker(ports.zones)
  function currentGeofences() {
    if (!ports.getZones) return geofences
    const nextZones = ports.getZones()
    const signature = JSON.stringify(nextZones)
    if (geofences === undefined || signature !== trackedZonesSignature) {
      geofences = createMobileGeofenceTracker(nextZones)
      trackedZonesSignature = signature
    }
    return geofences
  }

  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.voice.turn'(request, context) {
      if (!voiceController) throw new AgentConsoleError('unavailable')
      const { sessionId = 'default', transcript, audioBase64, audioFormat, config } =
        jsonObject(request.body, ['sessionId', 'transcript', 'audioBase64', 'audioFormat', 'config'])
      if (typeof sessionId !== 'string' || !WEB_SESSION_ID_PATTERN.test(sessionId)) return invalidRequest()
      const spokenText = transcript === undefined ? undefined : text(transcript, 32_000)
      if (spokenText !== undefined && ports.allowsText?.(spokenText) === false) return invalidRequest()
      if (audioBase64 === undefined && (spokenText === undefined || audioFormat !== undefined)) return invalidRequest()
      const audio = audioBase64 === undefined ? undefined : {
        bytes: audioBytes(audioBase64), format: choice(audioFormat === undefined ? 'pcm16_16k' : audioFormat, audioFormats),
      }
      const turnConfig = config === undefined ? undefined : voiceConfig(config)
      const occurredAt = now()
      context.ensureCurrent()
      return { kind: 'sse', stream: streamVoice(voiceController.runVoiceTurn({
        turnId: randomUUID(),
        scope: { trustDomain: 'owner', agentId, ...(ports.scopedOwner ? { ownerUserId } : {}), scopeKind: 'owner', scopeId: `web:${sessionId}` },
        senderId: ownerUserId, senderName: context.principal.username ?? 'Owner', occurredAt, signal: context.signal,
        isCurrent: () => context.isCurrent(), ensureCurrent: async () => { context.ensureCurrent() },
        ...(spokenText === undefined ? {} : { transcript: spokenText }), ...(audio === undefined ? {} : { audio }),
        ...(turnConfig === undefined ? {} : { config: turnConfig }),
      })) }
    },

    async 'jarvis.mobile.zones.read'() {
      const tracker = currentGeofences()
      return { kind: 'json', value: {
        available: tracker !== undefined,
        zones: (tracker?.zones ?? []) as unknown as AgentConsoleJson,
        activeZonesByDevice: tracker?.listActiveZonesByDevice() ?? {},
      } }
    },

    async 'jarvis.mobile.location.ingest'(request, context) {
      const tracker = currentGeofences()
      if (!tracker) throw new AgentConsoleError('unavailable')
      const { deviceId, latitude, longitude, accuracyMeters, recordedAt } =
        jsonObject(request.body, ['deviceId', 'latitude', 'longitude', 'accuracyMeters', 'recordedAt'])
      if (typeof deviceId !== 'string' || typeof latitude !== 'number' || typeof longitude !== 'number' ||
          accuracyMeters !== undefined && typeof accuracyMeters !== 'number' ||
          recordedAt !== undefined && typeof recordedAt !== 'number') return invalidRequest()
      if (ports.allowsText?.(deviceId) === false) return invalidRequest()
      const sample = { deviceId, latitude, longitude, recordedAt: recordedAt ?? now(),
        ...(accuracyMeters === undefined ? {} : { accuracyMeters }) }
      context.ensureCurrent()
      const { transitions, activeZoneIds } = validateInput(() => tracker.ingestLocation(sample))
      if (eventBus) await Promise.all(transitions.map(transition => eventBus.publish(buildGeofenceEventInput({ agentId, transition }))))
      return { kind: 'json', value: { ok: true, transitions: transitions as unknown as AgentConsoleJson, activeZoneIds } }
    },

    async 'jarvis.mobile.push.test'(request, context) {
      const pushRouter = resolvePushRouter()
      if (!pushRouter) throw new AgentConsoleError('unavailable')
      const { title, body, severity = 'info', deepLink, dedupeKey } =
        jsonObject(request.body, ['title', 'body', 'severity', 'deepLink', 'dedupeKey'])
      if (typeof title !== 'string' || typeof body !== 'string' ||
          deepLink !== undefined && typeof deepLink !== 'string' || dedupeKey !== undefined && typeof dedupeKey !== 'string') return invalidRequest()
      const payload = validateInput(() => validateMobilePushPayload({
        title, body, severity: choice(severity, severities),
        ...(deepLink === undefined ? {} : { deepLink }), ...(dedupeKey === undefined ? {} : { dedupeKey }),
      }))
      if (ports.allowsText?.(payload.title) === false || ports.allowsText?.(payload.body) === false) return invalidRequest()
      context.ensureCurrent()
      const receipts = await pushRouter.send(payload, { signal: context.signal })
      return { kind: 'json', value: { ok: true, receipts: receipts as unknown as AgentConsoleJson } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
}
