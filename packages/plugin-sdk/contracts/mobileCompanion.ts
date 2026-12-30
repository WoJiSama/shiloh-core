/**
 * Phase 4 Mobile Companion (Android / iOS) & Multi-Device Push contracts.
 *
 * Supports Owner-private geofence enter/exit transitions, mobile system calendar/reminders,
 * L2-guarded outbound communications, and multi-channel push delivery with quiet-hours parity.
 */
import type { DevicePlatformKind, DeviceToolDescriptor } from './deviceGateway.js'
import type { JarvisEventSeverity } from './eventBus.js'

export type MobilePlatform = Extract<DevicePlatformKind, 'android' | 'ios'>

export type MobileCompanionToolName =
  | 'mobile_device_status'
  | 'mobile_read_calendar'
  | 'mobile_send_notification'
  | 'mobile_create_reminder'
  | 'mobile_run_shortcut'
  | 'mobile_send_sms'

export interface GeofenceZone {
  readonly id: string
  readonly name: string
  readonly kind: 'home' | 'work' | 'commute' | 'custom'
  readonly latitude: number
  readonly longitude: number
  /** Activation radius in meters (clamped between 20m and 50,000m). */
  readonly radiusMeters: number
  /** Exit hysteresis buffer in meters to prevent GPS boundary flapping (default 25m). */
  readonly exitHysteresisMeters?: number
}

export interface MobileLocationSample {
  readonly deviceId: string
  readonly latitude: number
  readonly longitude: number
  readonly accuracyMeters?: number
  readonly recordedAt: number
}

export interface GeofenceTransition {
  readonly deviceId: string
  readonly zoneId: string
  readonly zoneName: string
  readonly zoneKind: GeofenceZone['kind']
  readonly transition: 'enter' | 'exit'
  readonly distanceMeters: number
  readonly occurredAt: number
}

export interface MobileCalendarEvent {
  readonly id: string
  readonly title: string
  readonly startAt: number
  readonly endAt: number
  readonly location?: string
  readonly allDay?: boolean
}

export interface MobileDeviceSnapshot {
  readonly deviceId: string
  readonly platform: MobilePlatform
  readonly batteryPercent?: number
  readonly charging?: boolean
  readonly networkType?: 'wifi' | 'cellular' | 'offline' | 'unknown'
  readonly doNotDisturb?: boolean
  readonly activeZoneIds: readonly string[]
  readonly updatedAt: number
}

export type MobilePushChannelKind = 'web_push' | 'apns' | 'fcm' | 'bark' | 'ntfy' | 'webhook'

export interface MobilePushPayload {
  readonly id?: string
  readonly title: string
  readonly body: string
  readonly severity: JarvisEventSeverity
  readonly category?: string
  readonly deepLink?: string
  readonly dedupeKey?: string
  readonly occurredAt?: number
}

export interface MobilePushDeliveryReceipt {
  readonly channel: MobilePushChannelKind
  readonly targetId: string
  readonly delivered: boolean
  readonly status?: 'delivered' | 'rejected' | 'unknown' | 'deferred' | 'cancelled'
  readonly wakeAt?: number
  readonly deferredForQuietHours?: boolean
  readonly deduplicated?: boolean
  readonly error?: string
}

export interface MobilePushProvider {
  readonly channel: MobilePushChannelKind
  readonly targetId: string
  send(payload: MobilePushPayload, options?: { readonly signal?: AbortSignal }): Promise<{ readonly ok: boolean; readonly error?: string; readonly unknown?: boolean }>
}

export interface MobileCompanionNodeStatus {
  readonly deviceId: string
  readonly name: string
  readonly platform: MobilePlatform
  readonly connected: boolean
  readonly activeZoneIds: readonly string[]
  readonly capabilities: readonly DeviceToolDescriptor[]
}

export interface MobileCompanionNode {
  connect(): Promise<boolean>
  disconnect(reason?: string): void
  getStatus(): MobileCompanionNodeStatus
  ingestLocation(sample: MobileLocationSample): Promise<readonly GeofenceTransition[]>
}
