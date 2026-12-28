import type { JarvisEventInput } from '../../../../plugin-sdk/contracts/eventBus.js'
import type { GeofenceTransition, GeofenceZone, MobileLocationSample, MobilePushPayload } from '../../../../plugin-sdk/contracts/mobileCompanion.js'
import { validateDeviceId } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { SEVERITY_RANK } from '../../events/domain/eventPolicy.js'

const earthRadiusMeters = 6_371_000
const radiansPerDegree = Math.PI / 180
const defaultExitHysteresisMeters = 25
const zoneIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u

export function haversineDistanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const halfLatitudeDelta = (lat2 - lat1) * radiansPerDegree / 2
  const halfLongitudeDelta = (lon2 - lon1) * radiansPerDegree / 2
  const haversine = Math.sin(halfLatitudeDelta) ** 2 +
    Math.cos(lat1 * radiansPerDegree) * Math.cos(lat2 * radiansPerDegree) * Math.sin(halfLongitudeDelta) ** 2
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(Math.min(1, haversine)))
}

function validateCoordinates(latitude: number, longitude: number): void {
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) throw new TypeError('Invalid latitude')
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw new TypeError('Invalid longitude')
}

export function validateGeofenceZone(zone: GeofenceZone): GeofenceZone {
  const { id, name, kind, latitude, longitude, radiusMeters, exitHysteresisMeters = defaultExitHysteresisMeters } = zone
  if (typeof id !== 'string' || !zoneIdPattern.test(id)) throw new TypeError('Invalid geofence zone ID')
  if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new TypeError('Invalid geofence zone name')
  if (kind !== 'home' && kind !== 'work' && kind !== 'commute' && kind !== 'custom') throw new TypeError('Invalid geofence zone kind')
  validateCoordinates(latitude, longitude)
  if (!Number.isFinite(radiusMeters)) throw new TypeError('Invalid geofence radius')
  if (!Number.isFinite(exitHysteresisMeters)) throw new TypeError('Invalid geofence exit hysteresis')
  return { id, name, kind, latitude, longitude, radiusMeters: Math.max(20, Math.min(50_000, radiusMeters)),
    exitHysteresisMeters: Math.max(0, Math.min(1_000, exitHysteresisMeters)) }
}

export function validateLocationSample(sample: MobileLocationSample): MobileLocationSample {
  const { deviceId, latitude, longitude, accuracyMeters, recordedAt } = sample
  validateDeviceId(deviceId)
  validateCoordinates(latitude, longitude)
  if (accuracyMeters !== undefined && (!Number.isFinite(accuracyMeters) || accuracyMeters < 0)) {
    throw new TypeError('Invalid location accuracy')
  }
  if (!Number.isInteger(recordedAt)) throw new TypeError('Invalid location timestamp')
  return { deviceId, latitude, longitude, recordedAt, ...(accuracyMeters === undefined ? {} : { accuracyMeters }) }
}

export function evaluateGeofenceTransitions(input: {
  sample: MobileLocationSample
  zones: readonly GeofenceZone[]
  currentlyInsideZoneIds: ReadonlySet<string>
}): { nextInsideZoneIds: string[]; transitions: GeofenceTransition[] } {
  const { sample, zones, currentlyInsideZoneIds } = input
  const nextInsideZoneIds: string[] = []
  const transitions: GeofenceTransition[] = []
  for (const zone of zones) {
    const distanceMeters = haversineDistanceMeters(zone.latitude, zone.longitude, sample.latitude, sample.longitude)
    const wasInside = currentlyInsideZoneIds.has(zone.id)
    const isInside = wasInside
      ? distanceMeters <= zone.radiusMeters + (zone.exitHysteresisMeters ?? defaultExitHysteresisMeters)
      : distanceMeters <= zone.radiusMeters
    if (isInside) nextInsideZoneIds.push(zone.id)
    if (isInside !== wasInside) {
      transitions.push({ deviceId: sample.deviceId, zoneId: zone.id, zoneName: zone.name, zoneKind: zone.kind,
        transition: isInside ? 'enter' : 'exit', distanceMeters, occurredAt: sample.recordedAt })
    }
  }
  return { nextInsideZoneIds, transitions }
}

export function buildGeofenceEventInput(input: { agentId: string; transition: GeofenceTransition }): JarvisEventInput {
  const { agentId } = input
  const { deviceId, zoneId, zoneName, zoneKind, transition, distanceMeters, occurredAt } = input.transition
  const action = transition === 'enter' ? 'entered' : 'exited'
  return {
    agentId, trustDomain: 'owner', category: 'device_alert', source: 'mobile_geofence', severity: 'info', occurredAt,
    scope: { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: deviceId },
    title: `Geofence ${transition}: ${zoneName}`,
    summary: `${deviceId} ${action} ${zoneName}`,
    payload: { deviceId, zoneId, zoneName, zoneKind, transition, distanceMeters },
  }
}

function isDeepLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() !== value || /[\\\u0000-\u001f\u007f-\u009f]/u.test(value)) return false
  if (value.startsWith('/')) return !value.startsWith('//')
  if (!/^(?:https|jarvis):\/\/.+/iu.test(value)) return false
  try { new URL(value); return true } catch { return false }
}

export function validateMobilePushPayload(payload: MobilePushPayload): MobilePushPayload {
  const { id, title, body, severity, category, deepLink, dedupeKey, occurredAt } = payload
  if (typeof title !== 'string' || !title.trim() || title.length > 160) throw new TypeError('Invalid push title')
  if (typeof body !== 'string' || !body.trim() || body.length > 2000) throw new TypeError('Invalid push body')
  if (typeof severity !== 'string' || !Object.hasOwn(SEVERITY_RANK, severity)) throw new TypeError('Invalid push severity')
  if (deepLink !== undefined && !isDeepLink(deepLink)) throw new TypeError('Invalid push deep link')
  if (dedupeKey !== undefined && (typeof dedupeKey !== 'string' || !dedupeKey.trim())) throw new TypeError('Invalid push dedupe key')
  return Object.freeze({ title, body, severity,
    ...(id === undefined ? {} : { id }), ...(category === undefined ? {} : { category }),
    ...(deepLink === undefined ? {} : { deepLink }), ...(dedupeKey === undefined ? {} : { dedupeKey }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
  })
}
