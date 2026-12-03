import type { DeviceGatewayFrame, DeviceToolDescriptor, DeviceTransportConnection } from '../../../contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../../contracts/eventBus.js'
import type {
  GeofenceZone, MobileCalendarEvent, MobileCompanionNode, MobileCompanionToolName, MobileDeviceSnapshot, MobileLocationSample, MobilePlatform,
} from '../../../contracts/mobileCompanion.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../devices/domain/deviceProtocol.js'
import { buildGeofenceEventInput, evaluateGeofenceTransitions, validateGeofenceZone, validateLocationSample } from '../domain/mobilePolicy.js'

type TransportHandlers = {
  readonly onFrame: (frame: DeviceGatewayFrame) => void
  readonly onClose: (reason?: string) => void
}

type ConnectionAttempt = {
  readonly ready: Promise<boolean>
  readonly resolve: (connected: boolean) => void
  authenticated: boolean
  helloDelivered: boolean
  transport?: DeviceTransportConnection
  authTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
}

type DeviceStatus = Omit<MobileDeviceSnapshot, 'deviceId' | 'platform' | 'activeZoneIds' | 'updatedAt'>

export interface MobileCompanionAdapters {
  readonly readDeviceStatus?: () => DeviceStatus | Promise<DeviceStatus>
  readonly readCalendar?: (range: { readonly startAt?: number; readonly endAt?: number }) => readonly MobileCalendarEvent[] | Promise<readonly MobileCalendarEvent[]>
  readonly sendNotification?: (notification: { readonly title: string; readonly body: string }) => unknown
  readonly createReminder?: (reminder: { readonly title: string; readonly dueAt?: number }) => unknown
  readonly runShortcut?: (name: string) => unknown
  readonly sendSms?: (message: { readonly to: string; readonly body: string }) => unknown
}

export interface MobileCompanionNodeOptions {
  readonly deviceId: string
  readonly name: string
  readonly platform: MobilePlatform
  readonly agentId: string
  readonly version?: string
  readonly token: string
  readonly zones?: readonly GeofenceZone[]
  readonly allowedShortcuts?: readonly string[]
  readonly adapters?: MobileCompanionAdapters
  readonly connectTransport: (handlers: TransportHandlers) => Promise<DeviceTransportConnection>
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
  readonly now?: () => number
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

function parseToolArguments(frame: Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>): Record<string, unknown> {
  const tool = capabilities.find(candidate => candidate.name === frame.toolName)
  if (!tool) throw new TypeError('Unknown mobile tool')
  let value: unknown
  try { value = JSON.parse(frame.argumentsJson) } catch { throw new TypeError('Invalid tool arguments JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Tool arguments must be an object')
  if (Object.keys(value).some(key => !Object.hasOwn(tool.parameters.properties as object, key))) {
    throw new TypeError('Unexpected tool argument')
  }
  return value as Record<string, unknown>
}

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

async function closeTransport(transport: DeviceTransportConnection, reason?: string): Promise<void> {
  try { await transport.close(reason) } catch { /* Transport cleanup is best effort. */ }
}

export function createMobileCompanionNode(options: MobileCompanionNodeOptions): MobileCompanionNode {
  const deviceId = validateDeviceId(options.deviceId)
  const { agentId, name, platform, adapters = {}, onEvent, version = '1.0.0', now = Date.now } = options
  if (platform !== 'android' && platform !== 'ios') throw new TypeError('Invalid mobile platform')
  const geofences = createMobileGeofenceTracker(options.zones ?? [])
  const allowedShortcuts = new Set(options.allowedShortcuts)
  let token = options.token
  let active: ConnectionAttempt | undefined
  let revoked = false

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

  function endAttempt(attempt: ConnectionAttempt, reason?: string, close = true): void {
    if (active !== attempt) return
    active = undefined
    clearTimeout(attempt.authTimeout)
    clearInterval(attempt.heartbeat)
    attempt.resolve(false)
    if (close && attempt.transport) void closeTransport(attempt.transport, reason)
  }

  function completeAuthentication(attempt: ConnectionAttempt): void {
    if (!attempt.authenticated || !attempt.helloDelivered) return
    clearTimeout(attempt.authTimeout)
    attempt.resolve(true)
  }

  async function send(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): Promise<void> {
    if (active !== attempt || !attempt.transport) return
    try { await attempt.transport.send(frame) }
    catch { endAttempt(attempt, 'device_transport_error') }
  }

  async function invoke(attempt: ConnectionAttempt, frame: Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>): Promise<void> {
    let status: 'succeeded' | 'failed' = 'succeeded'
    let content: string
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1) throw new TypeError('Invalid invocation timeout')
      const input = parseToolArguments(frame)
      const result = await runTool(frame.toolName, input)
      content = JSON.stringify(result ?? null) ?? 'null'
    } catch (error) {
      status = 'failed'
      content = error instanceof Error ? error.message : 'Mobile tool execution failed'
    }
    await send(attempt, { type: 'tool_result', requestId: frame.requestId, status, content })
  }

  function handleFrame(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): void {
    if (active !== attempt || !attempt.transport) return
    switch (frame.type) {
      case 'auth_ok':
        if (attempt.authenticated || frame.deviceId !== deviceId || !frame.sessionToken ||
            !Number.isSafeInteger(frame.heartbeatIntervalMs) || frame.heartbeatIntervalMs < 1) {
          endAttempt(attempt, 'invalid_auth_response')
          return
        }
        token = frame.sessionToken
        attempt.authenticated = true
        attempt.heartbeat = setInterval(() => {
          void send(attempt, { type: 'heartbeat_ping', ts: now() })
        }, Math.min(frame.heartbeatIntervalMs, 2_147_483_647))
        attempt.heartbeat.unref()
        completeAuthentication(attempt)
        break
      case 'auth_error':
        endAttempt(attempt, 'device_authentication_rejected')
        break
      case 'revoke':
        revoked = true
        token = ''
        endAttempt(attempt, frame.reason)
        break
      case 'heartbeat_ping':
        if (attempt.authenticated) void send(attempt, { type: 'heartbeat_pong', ts: frame.ts })
        break
      case 'invoke_tool':
        if (attempt.authenticated) void invoke(attempt, frame)
        break
    }
  }

  async function openConnection(attempt: ConnectionAttempt): Promise<void> {
    try {
      const transport = await options.connectTransport({
        onFrame: frame => handleFrame(attempt, frame),
        onClose: reason => endAttempt(attempt, reason, false),
      })
      if (active !== attempt) {
        await closeTransport(transport, 'connection_cancelled')
        return
      }
      attempt.transport = transport
      await transport.send({ type: 'auth_hello', deviceId, token, version, capabilities })
      attempt.helloDelivered = true
      completeAuthentication(attempt)
    } catch {
      endAttempt(attempt, 'device_connection_failed')
    }
  }

  return {
    connect() {
      if (revoked) return Promise.resolve(false)
      if (active) return active.ready
      let resolve!: ConnectionAttempt['resolve']
      const ready = new Promise<boolean>(settle => { resolve = settle })
      const attempt: ConnectionAttempt = { ready, resolve, authenticated: false, helloDelivered: false }
      active = attempt
      attempt.authTimeout = setTimeout(() => endAttempt(attempt, 'device_authentication_timeout'), 15_000)
      void openConnection(attempt)
      return ready
    },
    disconnect(reason = 'node_disconnected') {
      if (active) endAttempt(active, reason)
    },
    getStatus() {
      return {
        deviceId, name, platform, capabilities,
        connected: active?.authenticated === true && active.helloDelivered,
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
