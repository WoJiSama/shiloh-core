import type { DeviceToolDescriptor } from '../../../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../../../../packages/plugin-sdk/contracts/eventBus.js'
import type {
  GeofenceZone, MobileCalendarEvent, MobileCompanionNode, MobileCompanionToolName, MobileDeviceSnapshot, MobileLocationSample, MobilePlatform,
} from '../../../../../packages/plugin-sdk/contracts/mobileCompanion.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../../../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  createDeviceClientConnection, type DeviceClientConnectionOptions, type DeviceFrame, type DeviceInvocationContext,
} from '../../../../../packages/core/control-plane/devices/infrastructure/deviceClientConnection.js'
import { parseDeviceToolArguments } from '../../../../../packages/core/control-plane/devices/infrastructure/deviceToolArguments.js'
import { buildGeofenceEventInput, evaluateGeofenceTransitions, validateGeofenceZone, validateLocationSample } from '../../../../../packages/core/control-plane/mobile/domain/mobilePolicy.js'

type DeviceStatus = Omit<MobileDeviceSnapshot, 'deviceId' | 'platform' | 'activeZoneIds' | 'updatedAt'>

export interface MobileCompanionAdapters {
  readonly readDeviceStatus?: () => DeviceStatus | Promise<DeviceStatus>
  readonly readCalendar?: (range: { readonly startAt?: number; readonly endAt?: number }) => readonly MobileCalendarEvent[] | Promise<readonly MobileCalendarEvent[]>
  readonly sendNotification?: (notification: { readonly title: string; readonly body: string }) => unknown
  readonly createReminder?: (reminder: { readonly title: string; readonly dueAt?: number }) => unknown
  readonly runShortcut?: (name: string) => unknown
  readonly sendSms?: (message: { readonly to: string; readonly body: string }) => unknown
}

export interface MobileCompanionNodeOptions extends DeviceClientConnectionOptions {
  readonly name: string
  readonly platform: MobilePlatform
  readonly agentId: string
  readonly zones?: readonly GeofenceZone[]
  readonly allowedShortcuts?: readonly string[]
  readonly adapters?: MobileCompanionAdapters
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
}

export function createMobileGeofenceTracker(configuredZones: readonly GeofenceZone[]) {
  const zones = Object.freeze(configuredZones.map(zone => Object.freeze(validateGeofenceZone(zone))))
  if (new Set(zones.map(zone => zone.id)).size !== zones.length) throw new TypeError('Duplicate geofence zone ID')
  const activeZonesByDevice = new Map<string, readonly string[]>()

  return {
    zones,
    getActiveZoneIds: (deviceId: string) => activeZonesByDevice.get(deviceId) ?? [],
    listActiveZonesByDevice: () => Object.fromEntries(activeZonesByDevice),
    ingestLocation(sample: MobileLocationSample) {
      const validated = validateLocationSample(sample)
      const { deviceId } = validated
      const { nextInsideZoneIds, transitions } = evaluateGeofenceTransitions({
        sample: validated, zones, currentlyInsideZoneIds: new Set(activeZonesByDevice.get(deviceId)),
      })
      const activeZoneIds = Object.freeze(nextInsideZoneIds)
      activeZonesByDevice.set(deviceId, activeZoneIds)
      return { activeZoneIds, transitions }
    },
  }
}

function toolDescriptor(
  name: MobileCompanionToolName,
  description: string,
  declaredRiskTier: NonNullable<DeviceToolDescriptor['declaredRiskTier']>,
  properties: Readonly<Record<string, { type: string }>> = {},
  required: readonly string[] = [],
): DeviceToolDescriptor {
  const readOnly = declaredRiskTier === 'L0_READ'
  return {
    name, description, declaredRiskTier, readOnly,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    ...(readOnly ? {} : { reversible: declaredRiskTier === 'L1_SAFE_WRITE' }),
  }
}

const capabilities = Object.freeze(sanitizeDeviceCapabilities([
  toolDescriptor('mobile_device_status', 'Read device status and active geofence zones.', 'L0_READ'),
  toolDescriptor('mobile_read_calendar', 'Read calendar events, optionally within a time range.', 'L0_READ',
    { startAt: { type: 'integer' }, endAt: { type: 'integer' } }),
  toolDescriptor('mobile_send_notification', 'Show a local notification on the mobile device.', 'L1_SAFE_WRITE',
    { title: { type: 'string' }, body: { type: 'string' } }, ['title', 'body']),
  toolDescriptor('mobile_create_reminder', 'Create a mobile reminder with an optional due time.', 'L1_SAFE_WRITE',
    { title: { type: 'string' }, dueAt: { type: 'integer' } }, ['title']),
  toolDescriptor('mobile_run_shortcut', 'Run an allowlisted mobile shortcut by name.', 'L1_SAFE_WRITE',
    { name: { type: 'string' } }, ['name']),
  toolDescriptor('mobile_send_sms', 'Send an SMS after Owner approval.', 'L2_CONFIRM_REQUIRED',
    { to: { type: 'string' }, body: { type: 'string' } }, ['to', 'body']),
]))

function requiredText(value: unknown, field: string, maxLength = Infinity): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new TypeError(`A valid ${field} is required`)
  return value
}

function optionalTimestamp(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new TypeError(`Invalid ${field}`)
  return value
}

function requireAdapter<T>(adapter: T | undefined): T {
  if (adapter === undefined) throw new Error('Mobile adapter is unavailable')
  return adapter
}

export function createMobileCompanionNode(options: MobileCompanionNodeOptions): MobileCompanionNode {
  const deviceId = validateDeviceId(options.deviceId)
  const { agentId, name, platform, adapters = {}, onEvent, version = '1.0.0', now = Date.now } = options
  if (platform !== 'android' && platform !== 'ios') throw new TypeError('Invalid mobile platform')
  const geofences = createMobileGeofenceTracker(options.zones ?? [])
  const allowedShortcuts = new Set(options.allowedShortcuts)

  async function runTool(toolName: string, input: Record<string, unknown>) {
    switch (toolName) {
      case 'mobile_device_status': {
        const status: MobileDeviceSnapshot = {
          ...await adapters.readDeviceStatus?.(), deviceId, platform, activeZoneIds: geofences.getActiveZoneIds(deviceId), updatedAt: now(),
        }
        return status
      }
      case 'mobile_read_calendar': {
        const startAt = optionalTimestamp(input.startAt, 'calendar start')
        const endAt = optionalTimestamp(input.endAt, 'calendar end')
        if (startAt !== undefined && endAt !== undefined && startAt > endAt) throw new TypeError('Invalid calendar range')
        return requireAdapter(adapters.readCalendar)({
          ...(startAt === undefined ? {} : { startAt }), ...(endAt === undefined ? {} : { endAt }),
        })
      }
      case 'mobile_send_notification':
        return requireAdapter(adapters.sendNotification)({
          title: requiredText(input.title, 'notification title', 160), body: requiredText(input.body, 'notification body', 2000),
        })
      case 'mobile_create_reminder': {
        const dueAt = optionalTimestamp(input.dueAt, 'reminder due time')
        return requireAdapter(adapters.createReminder)({
          title: requiredText(input.title, 'reminder title', 160), ...(dueAt === undefined ? {} : { dueAt }),
        })
      }
      case 'mobile_run_shortcut': {
        const shortcut = requiredText(input.name, 'shortcut name')
        if (!allowedShortcuts.has(shortcut)) throw new TypeError('Shortcut is not allowlisted')
        return requireAdapter(adapters.runShortcut)(shortcut)
      }
      case 'mobile_send_sms':
        return requireAdapter(adapters.sendSms)({ to: requiredText(input.to, 'SMS recipient'), body: requiredText(input.body, 'SMS body', 2000) })
      default: throw new TypeError('Unsupported mobile tool')
    }
  }

  async function invoke(frame: DeviceFrame<'invoke_tool'>, { respond }: DeviceInvocationContext): Promise<void> {
    let status: 'succeeded' | 'failed' = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      const tool = capabilities.find(candidate => candidate.name === frame.toolName)
      if (!tool) throw new TypeError('Unknown mobile tool')
      const input = parseDeviceToolArguments(frame.argumentsJson, tool)
      const result = await runTool(frame.toolName, input)
      content = JSON.stringify(result ?? null) ?? 'null'
    } catch (error) {
      status = 'failed'
      content = error instanceof Error ? error.message : 'Mobile tool execution failed'
    }
    await respond(status, content)
  }

  const { connect, disconnect, isConnected } = createDeviceClientConnection(options, {
    deviceId, version, now, capabilities, invoke,
  })

  return {
    connect,
    disconnect,
    getStatus() {
      return {
        deviceId, name, platform, capabilities,
        connected: isConnected(),
        activeZoneIds: geofences.getActiveZoneIds(deviceId),
      }
    },
    async ingestLocation(sample) {
      const { transitions } = geofences.ingestLocation(sample)
      if (onEvent) await Promise.all(transitions.map(async transition => onEvent(buildGeofenceEventInput({ agentId, transition }))))
      return transitions
    },
  }
}
