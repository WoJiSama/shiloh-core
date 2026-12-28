/**
 * Phase 4 Smart Home & IoT Bridge (Home Assistant / MiHome / HomeKit MCP) contracts.
 *
 * Bridges home automation entities into `DeviceNodeGateway` with strict domain-level
 * risk classification (L0 read, L1 reversible comfort controls, L2 locks/alarms/covers/unknown)
 * and contextual sensor alerting into `JarvisEventBus`.
 */
import type { DeviceToolDescriptor } from '../../plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput, JarvisEventSeverity } from '../../plugin-sdk/contracts/eventBus.js'
import type { ActionRiskTier } from '../../plugin-sdk/contracts/unifiedStorage.js'

export type SmartHomeDomain =
  | 'light'
  | 'switch'
  | 'climate'
  | 'cover'
  | 'lock'
  | 'alarm'
  | 'sensor'
  | 'binary_sensor'
  | 'media_player'
  | 'scene'
  | 'fan'
  | 'vacuum'

export type SmartHomeToolName =
  | 'home_list_entities'
  | 'home_get_state'
  | 'home_list_scenes'
  | 'home_call_service'
  | 'home_activate_scene'
  | 'home_security_action'

export interface SmartHomeEntity {
  readonly entityId: string
  readonly domain: SmartHomeDomain | string
  readonly name: string
  readonly state: string
  readonly area?: string
  readonly attributes: Readonly<Record<string, unknown>>
  readonly lastChangedAt?: number
}

export interface SmartHomeServiceCall {
  readonly domain: string
  readonly service: string
  readonly entityId?: string
  readonly data?: Readonly<Record<string, unknown>>
}

export interface SmartHomeServiceResult {
  readonly ok: boolean
  readonly entityId?: string
  readonly newState?: string
  readonly message?: string
}

export interface SmartHomeAdapter {
  readonly providerName: string
  listEntities(filter?: { readonly domain?: string; readonly area?: string }): Promise<readonly SmartHomeEntity[]>
  getEntityState(entityId: string): Promise<SmartHomeEntity | null>
  callService(call: SmartHomeServiceCall, options?: { readonly signal?: AbortSignal }): Promise<SmartHomeServiceResult>
}

export interface SmartHomeSensorRule {
  readonly id: string
  readonly entityId: string
  /** Trigger when `entity.state` matches `equalsState`, or numeric state crosses min/max bounds. */
  readonly equalsState?: string
  readonly minNumeric?: number
  readonly maxNumeric?: number
  readonly severity: JarvisEventSeverity
  readonly title: string
  readonly summaryTemplate?: string
}

export interface SmartHomeRiskAssessment {
  readonly allowed: boolean
  readonly riskTier: ActionRiskTier
  readonly reason: string
}

export interface SmartHomeBridgeStatus {
  readonly deviceId: string
  readonly name: string
  readonly providerName: string
  readonly connected: boolean
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface SmartHomeBridgeNode {
  connect(): Promise<boolean>
  disconnect(reason?: string): void
  getStatus(): SmartHomeBridgeStatus
  evaluateSensors(now?: number): Promise<{ readonly entities: readonly SmartHomeEntity[]; readonly alerts: readonly JarvisEventInput[] }>
}
