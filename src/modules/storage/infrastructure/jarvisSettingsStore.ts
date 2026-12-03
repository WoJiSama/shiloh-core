import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import type {
  JarvisPushChannelSettings, JarvisSettingsData, JarvisSettingsSnapshot, JarvisSettingsStore, JarvisVoiceSettings,
} from '../../../contracts/jarvisSettings.js'
import type { GeofenceZone } from '../../../contracts/mobileCompanion.js'
import type { QqGroupExtensionPolicy, QqKernelSettings } from '../../../contracts/qqKernelChannel.js'
import { validateGeofenceZone } from '../../mobile/domain/mobilePolicy.js'
import { DEFAULT_WAKE_WORDS } from '../../voice/domain/voiceTurnPolicy.js'

export const DEFAULT_QQ_KERNEL_SETTINGS: QqKernelSettings = Object.freeze({
  enabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'addressed_only',
  groupCooldownMs: 15_000,
  wakeAliases: Object.freeze(['希洛', 'shiloh']),
  defaultGroupExtensions: Object.freeze(['qq-media-relay', 'qq-dice']),
  groupPolicies: Object.freeze([]),
})

export const DEFAULT_JARVIS_SETTINGS: JarvisSettingsData = Object.freeze({
  quietHours: Object.freeze({ enabled: true, sleepFrom: 23, sleepTo: 7, timezoneOffsetHours: 8 }),
  voice: Object.freeze({ enabled: false, asrModel: 'whisper-1', ttsModel: 'tts-1', ttsVoice: 'alloy', ttsFormat: 'mp3',
    wakeWords: Object.freeze([...DEFAULT_WAKE_WORDS]), requireWakeWord: false, bargeInEnabled: true }),
  zones: Object.freeze([]),
  pushChannels: Object.freeze([]),
  personaExtensions: Object.freeze({ mood: true, rhythm: true, lifeInterests: true }),
  qqOwnerMemorySync: true,
  qqKernel: DEFAULT_QQ_KERNEL_SETTINGS,
})

const settingsFields = ['quietHours', 'voice', 'zones', 'pushChannels', 'personaExtensions', 'qqOwnerMemorySync', 'qqKernel']
const voiceFields = ['enabled', 'apiUrl', 'apiKeyEnv', 'asrModel', 'ttsModel', 'ttsVoice', 'ttsFormat', 'wakeWords', 'requireWakeWord', 'bargeInEnabled']
const zoneFields = ['id', 'name', 'kind', 'latitude', 'longitude', 'radiusMeters', 'exitHysteresisMeters']
const pushFields = ['id', 'name', 'channel', 'targetId', 'url', 'headerName', 'tokenEnv', 'enabled']
const qqKernelFields = [
  'enabled', 'ownerPrivateEnabled', 'groupChatEnabled', 'retireLegacyPersonaLoop', 'defaultGroupParticipation',
  'groupCooldownMs', 'wakeAliases', 'defaultGroupExtensions', 'groupPolicies',
]
const qqGroupPolicyFields = ['groupId', 'enabled', 'participationMode', 'cooldownMs', 'enabledExtensions', 'disabledExtensions']
const qqParticipationModes = ['addressed_only', 'lightweight_natural'] as const
const maxGroupCooldownMs = 3_600_000
const extensionIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u
const pushKinds = ['web_push', 'apns', 'fcm', 'bark', 'ntfy', 'webhook'] as const
const audioFormats = ['pcm16_16k', 'opus', 'mp3', 'wav'] as const
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/u
const envNamePattern = /^[A-Z_][A-Z0-9_]{0,127}$/u
const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u
const pendingSaves = new Map<string, Promise<void>>()

function invalid(field: string): never {
  throw new TypeError(`Invalid Jarvis settings field ${field}`)
}

function readObject(value: unknown, field: string, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid(field)
  const output: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !fields.includes(key) || !property || !Object.hasOwn(property, 'value')) return invalid(field)
    output[key] = property.value
  }
  return output
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return invalid(field)
  return value
}

function readInteger(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid(field)
  return value
}

function readText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || !value.trim() || controlCharacters.test(value)) return invalid(field)
  return value
}

function readPattern(value: unknown, field: string, maxLength: number, pattern: RegExp): string {
  const text = readText(value, field, maxLength)
  if (!pattern.test(text)) return invalid(field)
  return text
}

function readChoice<T extends string>(value: unknown, field: string, choices: readonly T[]): T {
  return choices.find(candidate => candidate === value) ?? invalid(field)
}

function readUrl(value: unknown, field: string, allowFragment: boolean): string {
  const text = readText(value, field, 2048)
  const authority = /^https?:\/\/([^/?#\s\\]+)/iu.exec(text)?.[1]
  if (!authority || authority.includes('@') || /[\s\\]/u.test(text) || (!allowFragment && text.includes('#'))) return invalid(field)
  const url = URL.parse(text)
  if (!url || url.username || url.password) return invalid(field)
  return text
}

function readArray<T>(value: unknown, field: string, maxLength: number, validate: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) return invalid(field)
  const { length } = value
  if (length > maxLength) return invalid(field)
  const items: T[] = []
  for (let index = 0; index < length; index++) items.push(validate(value[index]))
  return items
}

function requireUniqueIds<T>(values: T[], field: string, idOf: (value: T) => string): T[] {
  if (new Set(values.map(idOf)).size !== values.length) return invalid(field)
  return values
}

function readVoice(input: unknown): JarvisVoiceSettings {
  const voice = readObject(input, 'voice', voiceFields)
  const { apiUrl, apiKeyEnv, asrModel, ttsModel, ttsVoice, ttsFormat } = voice
  return {
    enabled: readBoolean(voice.enabled, 'voice.enabled'),
    ...(apiUrl === undefined ? {} : { apiUrl: readUrl(apiUrl, 'voice.apiUrl', false) }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv: readPattern(apiKeyEnv, 'voice.apiKeyEnv', 128, envNamePattern) }),
    ...(asrModel === undefined ? {} : { asrModel: readText(asrModel, 'voice.asrModel', 160) }),
    ...(ttsModel === undefined ? {} : { ttsModel: readText(ttsModel, 'voice.ttsModel', 160) }),
    ...(ttsVoice === undefined ? {} : { ttsVoice: readText(ttsVoice, 'voice.ttsVoice', 80) }),
    ...(ttsFormat === undefined ? {} : { ttsFormat: readChoice(ttsFormat, 'voice.ttsFormat', audioFormats) }),
    wakeWords: readArray(voice.wakeWords, 'voice.wakeWords', 32, word => readText(word, 'voice.wakeWords', 80)),
    requireWakeWord: readBoolean(voice.requireWakeWord, 'voice.requireWakeWord'),
    bargeInEnabled: readBoolean(voice.bargeInEnabled, 'voice.bargeInEnabled'),
  }
}

function readZone(input: unknown): GeofenceZone {
  const zone = validateGeofenceZone(readObject(input, 'zones', zoneFields) as unknown as GeofenceZone)
  if (controlCharacters.test(zone.name)) return invalid('zones.name')
  return zone
}

function readPushChannel(input: unknown): JarvisPushChannelSettings {
  const push = readObject(input, 'pushChannels', pushFields)
  const { tokenEnv, headerName } = push
  return {
    id: readPattern(push.id, 'pushChannels.id', 64, identifierPattern),
    name: readText(push.name, 'pushChannels.name', 80),
    channel: readChoice(push.channel, 'pushChannels.channel', pushKinds),
    targetId: readText(push.targetId, 'pushChannels.targetId', 256),
    url: readUrl(push.url, 'pushChannels.url', true),
    ...(headerName === undefined ? {} : { headerName: readPattern(headerName, 'pushChannels.headerName', 128, headerNamePattern) }),
    ...(tokenEnv === undefined ? {} : { tokenEnv: readPattern(tokenEnv, 'pushChannels.tokenEnv', 128, envNamePattern) }),
    enabled: readBoolean(push.enabled, 'pushChannels.enabled'),
  }
}

function readExtensionIds(value: unknown, field: string): string[] {
  return readArray(value, field, 32, id => readPattern(id, field, 64, extensionIdPattern))
}

function readQqGroupPolicy(input: unknown): QqGroupExtensionPolicy {
  const field = 'qqKernel.groupPolicies'
  const policy = readObject(input, field, qqGroupPolicyFields)
  const { cooldownMs, enabledExtensions, disabledExtensions } = policy
  return {
    groupId: readText(policy.groupId, `${field}.groupId`, 160),
    enabled: readBoolean(policy.enabled, `${field}.enabled`),
    participationMode: readChoice(policy.participationMode, `${field}.participationMode`, qqParticipationModes),
    ...(cooldownMs === undefined ? {} : { cooldownMs: readInteger(cooldownMs, `${field}.cooldownMs`, 0, maxGroupCooldownMs) }),
    ...(enabledExtensions === undefined ? {} : { enabledExtensions: readExtensionIds(enabledExtensions, `${field}.enabledExtensions`) }),
    ...(disabledExtensions === undefined ? {} : { disabledExtensions: readExtensionIds(disabledExtensions, `${field}.disabledExtensions`) }),
  }
}

function readQqKernelSettings(input: unknown): QqKernelSettings {
  const settings = readObject(input, 'qqKernel', qqKernelFields)
  const groupPolicies = readArray(settings.groupPolicies, 'qqKernel.groupPolicies', 200, readQqGroupPolicy)
  return {
    enabled: readBoolean(settings.enabled, 'qqKernel.enabled'),
    ownerPrivateEnabled: readBoolean(settings.ownerPrivateEnabled, 'qqKernel.ownerPrivateEnabled'),
    groupChatEnabled: readBoolean(settings.groupChatEnabled, 'qqKernel.groupChatEnabled'),
    retireLegacyPersonaLoop: readBoolean(settings.retireLegacyPersonaLoop, 'qqKernel.retireLegacyPersonaLoop'),
    defaultGroupParticipation: readChoice(settings.defaultGroupParticipation, 'qqKernel.defaultGroupParticipation', qqParticipationModes),
    groupCooldownMs: readInteger(settings.groupCooldownMs, 'qqKernel.groupCooldownMs', 0, maxGroupCooldownMs),
    wakeAliases: readArray(settings.wakeAliases, 'qqKernel.wakeAliases', 16, alias => readText(alias, 'qqKernel.wakeAliases', 64)),
    defaultGroupExtensions: readExtensionIds(settings.defaultGroupExtensions, 'qqKernel.defaultGroupExtensions'),
    groupPolicies: requireUniqueIds(groupPolicies, 'qqKernel.groupPolicies.groupId', policy => policy.groupId),
  }
}

export function validateJarvisSettingsData(input: unknown): JarvisSettingsData {
  const data = readObject(input, 'settings', settingsFields)
  const quietHours = readObject(data.quietHours, 'quietHours', ['enabled', 'sleepFrom', 'sleepTo', 'timezoneOffsetHours'])
  const persona = readObject(data.personaExtensions, 'personaExtensions', ['mood', 'rhythm', 'lifeInterests'])
  const { timezoneOffsetHours } = quietHours
  if (typeof timezoneOffsetHours !== 'number' || !Number.isFinite(timezoneOffsetHours) || timezoneOffsetHours < -12 || timezoneOffsetHours > 14) {
    return invalid('quietHours.timezoneOffsetHours')
  }
  return {
    quietHours: {
      enabled: readBoolean(quietHours.enabled, 'quietHours.enabled'),
      sleepFrom: readInteger(quietHours.sleepFrom, 'quietHours.sleepFrom', 0, 24),
      sleepTo: readInteger(quietHours.sleepTo, 'quietHours.sleepTo', 0, 24),
      timezoneOffsetHours,
    },
    voice: readVoice(data.voice),
    zones: requireUniqueIds(readArray(data.zones, 'zones', 32, readZone), 'zones', zone => zone.id),
    pushChannels: requireUniqueIds(readArray(data.pushChannels, 'pushChannels', 16, readPushChannel), 'pushChannels', channel => channel.id),
    personaExtensions: {
      mood: readBoolean(persona.mood, 'personaExtensions.mood'),
      rhythm: readBoolean(persona.rhythm, 'personaExtensions.rhythm'),
      lifeInterests: readBoolean(persona.lifeInterests, 'personaExtensions.lifeInterests'),
    },
    qqOwnerMemorySync: readBoolean(data.qqOwnerMemorySync, 'qqOwnerMemorySync'),
    qqKernel: readQqKernelSettings(data.qqKernel === undefined ? DEFAULT_QQ_KERNEL_SETTINGS : data.qqKernel),
  }
}

export function createFileJarvisSettingsStore(options: { filePath: string; now?: () => number }): JarvisSettingsStore {
  const filePath = resolve(options.filePath)
  const now = options.now ?? Date.now
  const saveKey = sep === '\\' ? filePath.toLowerCase() : filePath

  async function load(): Promise<JarvisSettingsSnapshot> {
    let contents: string
    try {
      contents = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return { schema: 1, version: 0, updatedAt: 0, ...validateJarvisSettingsData(DEFAULT_JARVIS_SETTINGS) }
      }
      throw error
    }
    const { schema, version, updatedAt, ...data } = readObject(JSON.parse(contents), 'snapshot', ['schema', 'version', 'updatedAt', ...settingsFields])
    if (schema !== 1) return invalid('schema')
    return { schema, version: readInteger(version, 'version'), updatedAt: readInteger(updatedAt, 'updatedAt'),
      ...validateJarvisSettingsData(data) }
  }

  return {
    load,
    async save(next, { expectedVersion, now: updatedAt }) {
      const settings = validateJarvisSettingsData(next)
      readInteger(expectedVersion, 'expectedVersion')
      // Serialize the version check and rename for all store instances using this path in the process.
      const operation = (pendingSaves.get(saveKey) ?? Promise.resolve()).then(async (): ReturnType<JarvisSettingsStore['save']> => {
        const current = await load()
        if (current.version !== expectedVersion) return { ok: false, reason: 'version_conflict' }
        const snapshot: JarvisSettingsSnapshot = { schema: 1, version: readInteger(current.version + 1, 'version'),
          updatedAt: readInteger(updatedAt ?? now(), 'updatedAt'), ...settings }

        await mkdir(dirname(filePath), { recursive: true })
        const temporary = `${filePath}.${randomUUID()}.tmp`
        const file = await open(temporary, 'wx', 0o600)
        try {
          try {
            await file.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
            await file.sync()
          } finally {
            await file.close()
          }
          await rename(temporary, filePath)
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
        return { ok: true, snapshot }
      })
      const tail = operation.then(() => undefined, () => undefined)
      pendingSaves.set(saveKey, tail)
      try {
        return await operation
      } finally {
        if (pendingSaves.get(saveKey) === tail) pendingSaves.delete(saveKey)
      }
    },
  }
}
