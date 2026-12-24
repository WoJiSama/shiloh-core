/**
 * Phase 5 Jarvis Live Settings, WebSocket Device Server & Owner Bridge contracts.
 *
 * Designed for safe browser configuration without ever persisting plaintext secrets
 * (credentials are always referenced by environment variable name or inherited from host config).
 */
import type { GoalTrackingSettings, GroupGovernanceSettings, WeeklyReflectionSettings } from './butlerAutonomy.js'
import type { ButlerBriefingSettings, ButlerMemoryConsolidationSettings, JarvisMcpServerSetting } from './butlerBrain.js'
import type { GeofenceZone, MobilePushChannelKind } from './mobileCompanion.js'
import type { QqKernelSettings } from './qqKernelChannel.js'
import type { VoiceAudioFormat } from './voiceSession.js'

export interface JarvisQuietHoursSettings {
  readonly enabled: boolean
  readonly sleepFrom: number
  readonly sleepTo: number
  readonly timezoneOffsetHours: number
}

export interface JarvisVoiceSettings {
  readonly enabled: boolean
  readonly apiUrl?: string
  /** Name of the environment variable holding the voice API key (never a raw key). */
  readonly apiKeyEnv?: string
  readonly asrModel?: string
  readonly ttsModel?: string
  readonly ttsVoice?: string
  readonly ttsFormat?: VoiceAudioFormat
  readonly wakeWords: readonly string[]
  readonly requireWakeWord: boolean
  readonly bargeInEnabled: boolean
}

export interface JarvisPushChannelSettings {
  readonly id: string
  readonly name: string
  readonly channel: MobilePushChannelKind
  readonly targetId: string
  readonly url: string
  readonly headerName?: string
  /** Name of the environment variable holding the bearer/header token (never a raw token). */
  readonly tokenEnv?: string
  readonly enabled: boolean
}

export interface JarvisPersonaExtensionSettings {
  readonly mood: boolean
  readonly rhythm: boolean
  readonly lifeInterests: boolean
  readonly groupCulture?: boolean
}

export interface JarvisJournalSettings {
  readonly enabled: boolean
  readonly hour: number
  readonly deliver: boolean
  readonly respectQuietHours: boolean
}

export interface JarvisPersonaBindingSettings {
  /** Default persona ID for Web / Owner direct chats (e.g. 'default' -> 希洛). */
  readonly defaultPersonaId: string
  /** Explicit persona bindings per paired deviceId (`deviceId -> personaId`). */
  readonly devicePersonas: Readonly<Record<string, string>>
  /** Explicit persona overrides per QQ groupId (`groupId -> personaId`), overriding host defaults. */
  readonly groupPersonas: Readonly<Record<string, string>>
  /** Explicit persona bindings per Web sessionId (`sessionId -> personaId`). */
  readonly sessionPersonas?: Readonly<Record<string, string>>
}

export interface JarvisSettingsData {
  readonly doNotDisturb?: boolean
  readonly quietHours: JarvisQuietHoursSettings
  readonly voice: JarvisVoiceSettings
  readonly zones: readonly GeofenceZone[]
  readonly pushChannels: readonly JarvisPushChannelSettings[]
  readonly personaExtensions: JarvisPersonaExtensionSettings
  readonly personaBindings?: JarvisPersonaBindingSettings
  readonly qqOwnerMemorySync: boolean
  readonly qqKernel?: QqKernelSettings
  readonly memoryConsolidation?: ButlerMemoryConsolidationSettings
  readonly briefing?: ButlerBriefingSettings
  readonly mcpServers?: readonly JarvisMcpServerSetting[]
  readonly goalTracking?: GoalTrackingSettings
  readonly weeklyReflection?: WeeklyReflectionSettings
  readonly groupGovernance?: GroupGovernanceSettings
  readonly journal?: JarvisJournalSettings
}

export interface JarvisSettingsSnapshot extends JarvisSettingsData {
  readonly schema: 1
  readonly version: number
  readonly updatedAt: number
}

export interface JarvisSettingsStore {
  load(): Promise<JarvisSettingsSnapshot>
  save(
    next: JarvisSettingsData,
    options: { readonly expectedVersion: number; readonly now?: number },
  ): Promise<{ readonly ok: true; readonly snapshot: JarvisSettingsSnapshot } | { readonly ok: false; readonly reason: 'version_conflict' }>
}

export interface JarvisLiveStreamEvent {
  readonly type: 'snapshot' | 'jarvis_event' | 'heartbeat'
  readonly at: number
  readonly data: Readonly<Record<string, unknown>>
}

export interface JarvisOwnerBridgeDeliveryReport {
  readonly deliveredChannels: readonly string[]
  readonly failedChannels: readonly string[]
  readonly recordedInTimeline: boolean
  readonly pendingChannels?: readonly string[]
}
