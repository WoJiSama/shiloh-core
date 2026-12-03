import type { DeviceGatewayFrame, DeviceToolDescriptor, DeviceTransportConnection } from '../../../contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../../contracts/eventBus.js'
import type {
  SmartHomeAdapter,
  SmartHomeBridgeNode,
  SmartHomeSensorRule,
  SmartHomeServiceCall,
  SmartHomeToolName,
} from '../../../contracts/smartHomeNode.js'
import type { ActionRiskTier } from '../../../contracts/unifiedStorage.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../devices/domain/deviceProtocol.js'
import { assessSmartHomeActionRisk, evaluateSmartHomeSensorRules, validateEntityId } from '../domain/smartHomePolicy.js'

const authTimeoutMs = 15_000
type InvocationFrame = Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>

type TransportHandlers = {
  onFrame(frame: DeviceGatewayFrame): void
  onClose(reason?: string): void
}

type ConnectionAttempt = {
  readonly ready: Promise<boolean>
  readonly resolve: (connected: boolean) => void
  readonly abort: AbortController
  authenticated: boolean
  helloDelivered: boolean
  transport?: DeviceTransportConnection
  authTimeout?: NodeJS.Timeout
  heartbeat?: NodeJS.Timeout
}

export interface SmartHomeBridgeNodeOptions {
  readonly deviceId: string
  readonly name: string
  readonly agentId: string
  readonly token: string
  readonly version?: string
  readonly adapter: SmartHomeAdapter
  readonly allowedEntityIds?: readonly string[]
  readonly securitySwitchEntityIds?: readonly string[]
  readonly sensorRules?: readonly SmartHomeSensorRule[]
  readonly connectTransport: (handlers: TransportHandlers) => Promise<DeviceTransportConnection>
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
  readonly now?: () => number
}

function toolDescriptor(
  name: SmartHomeToolName,
  description: string,
  declaredRiskTier: ActionRiskTier,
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

const entityProperties = { entityId: { type: 'string' } }
const serviceProperties = { ...entityProperties, domain: { type: 'string' }, service: { type: 'string' }, data: { type: 'object' } }
const capabilities = Object.freeze(sanitizeDeviceCapabilities([
  toolDescriptor('home_list_entities', 'List Home Assistant entities, optionally filtered by domain and area.', 'L0_READ',
    { domain: { type: 'string' }, area: { type: 'string' } }),
  toolDescriptor('home_get_state', 'Read the current state of a Home Assistant entity.', 'L0_READ', entityProperties, ['entityId']),
  toolDescriptor('home_list_scenes', 'List Home Assistant scenes.', 'L0_READ'),
  toolDescriptor('home_activate_scene', 'Activate a Home Assistant scene by entity ID.', 'L1_SAFE_WRITE', entityProperties, ['entityId']),
  toolDescriptor('home_call_service', 'Run a reversible comfort action. Use entityId to select the target.', 'L1_SAFE_WRITE',
    serviceProperties, ['domain', 'service']),
  toolDescriptor('home_security_action', 'Run a security-sensitive or unclassified service after Owner approval.', 'L2_CONFIRM_REQUIRED',
    serviceProperties, ['domain', 'service']),
]))

function parseToolArguments(frame: InvocationFrame): Record<string, unknown> {
  const tool = capabilities.find(tool => tool.name === frame.toolName)
  if (!tool) throw new TypeError('Unknown smart home tool')
  let value: unknown
  try { value = JSON.parse(frame.argumentsJson) } catch { throw new TypeError('Invalid tool arguments JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Tool arguments must be an object')
  }
  if (Object.keys(value).some(key => !Object.hasOwn(tool.parameters.properties as object, key))) {
    throw new TypeError('Unexpected tool argument')
  }
  return value as Record<string, unknown>
}

function requiredArgument(input: Record<string, unknown>, field: string): string {
  const value = input[field]
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`A valid ${field} is required`)
  return value
}

function optionalArgument(input: Record<string, unknown>, field: string): string | undefined {
  return input[field] === undefined ? undefined : requiredArgument(input, field)
}

function serviceCall(input: Record<string, unknown>): SmartHomeServiceCall {
  const entityId = optionalArgument(input, 'entityId')
  const { data } = input
  if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) {
    throw new TypeError('Service data must be an object')
  }
  return {
    domain: requiredArgument(input, 'domain'),
    service: requiredArgument(input, 'service'),
    ...(entityId === undefined ? {} : { entityId }),
    ...(data === undefined ? {} : { data: data as Record<string, unknown> }),
  }
}

async function closeTransport(transport: DeviceTransportConnection, reason?: string): Promise<void> {
  try { await transport.close(reason) } catch { /* Transport cleanup is best effort. */ }
}

export function createSmartHomeBridgeNode(options: SmartHomeBridgeNodeOptions): SmartHomeBridgeNode {
  const deviceId = validateDeviceId(options.deviceId)
  const { adapter, agentId, name, version = '1.0.0', now = Date.now } = options
  const riskOptions = {
    allowedEntityIds: options.allowedEntityIds?.map(validateEntityId) ?? [],
    securitySwitchEntityIds: options.securitySwitchEntityIds?.map(validateEntityId) ?? [],
  }
  const rules = options.sensorRules?.slice() ?? []
  let token = options.token
  let active: ConnectionAttempt | undefined
  let revoked = false

  async function executeService(toolName: string, call: SmartHomeServiceCall, signal: AbortSignal) {
    const risk = assessSmartHomeActionRisk(call, riskOptions)
    if (!risk.allowed) {
      const message = 'The target must be a single allowlisted entity.'
      throw new Error(toolName === 'home_security_action' ? message :
        `${message} Use home_security_action for security actions on allowlisted entities.`)
    }
    if (toolName !== 'home_security_action' && risk.riskTier === 'L2_CONFIRM_REQUIRED') {
      throw new Error('Use home_security_action to request Owner approval for this action.')
    }
    signal.throwIfAborted()
    const result = await adapter.callService(call, { signal })
    if (!result.ok) throw new Error('Smart home service call failed')
    return result
  }

  async function runTool(toolName: string, input: Record<string, unknown>, signal: AbortSignal) {
    switch (toolName) {
      case 'home_list_entities': {
        const domain = optionalArgument(input, 'domain')
        const area = optionalArgument(input, 'area')
        return adapter.listEntities({
          ...(domain === undefined ? {} : { domain }),
          ...(area === undefined ? {} : { area }),
        })
      }
      case 'home_get_state':
        return adapter.getEntityState(validateEntityId(requiredArgument(input, 'entityId')))
      case 'home_list_scenes':
        return adapter.listEntities({ domain: 'scene' })
      case 'home_activate_scene':
        return executeService(toolName, { domain: 'scene', service: 'turn_on', entityId: requiredArgument(input, 'entityId') }, signal)
      case 'home_call_service':
      case 'home_security_action':
        return executeService(toolName, serviceCall(input), signal)
      default: throw new TypeError('Unsupported smart home tool')
    }
  }

  function endAttempt(attempt: ConnectionAttempt, reason?: string, close = true): void {
    if (active !== attempt) return
    active = undefined
    clearTimeout(attempt.authTimeout)
    clearInterval(attempt.heartbeat)
    attempt.abort.abort()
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

  async function invoke(attempt: ConnectionAttempt, frame: InvocationFrame): Promise<void> {
    let status: 'succeeded' | 'failed' | 'unknown' = 'succeeded'
    let content: string
    let signal: AbortSignal | undefined
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1 || frame.timeoutMs > 120_000) {
        throw new TypeError('Invalid invocation timeout')
      }
      signal = AbortSignal.any([attempt.abort.signal, AbortSignal.timeout(frame.timeoutMs)])
      const result = await runTool(frame.toolName, parseToolArguments(frame), signal)
      signal.throwIfAborted()
      content = JSON.stringify(result)
    } catch (error) {
      if (signal?.aborted) {
        status = 'unknown'
        content = 'Smart home invocation was interrupted'
      } else {
        status = 'failed'
        content = error instanceof Error ? error.message : 'Smart home tool execution failed'
      }
    }
    await send(attempt, { type: 'tool_result', requestId: frame.requestId, status, content })
  }

  function handleFrame(attempt: ConnectionAttempt, frame: DeviceGatewayFrame): void {
    if (active !== attempt || !attempt.transport) return
    switch (frame.type) {
      case 'auth_ok': {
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
      }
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
      const attempt: ConnectionAttempt = { ready, resolve, abort: new AbortController(), authenticated: false, helloDelivered: false }
      active = attempt
      attempt.authTimeout = setTimeout(() => endAttempt(attempt, 'device_authentication_timeout'), authTimeoutMs)
      void openConnection(attempt)
      return ready
    },
    disconnect(reason = 'node_disconnected') {
      if (active) endAttempt(active, reason)
    },
    getStatus() {
      return {
        deviceId, name, providerName: adapter.providerName,
        connected: active?.authenticated === true && active.helloDelivered,
        capabilities,
      }
    },
    async evaluateSensors(at = now()) {
      const entities = await adapter.listEntities()
      const alerts = evaluateSmartHomeSensorRules({ agentId, deviceId, entities, rules, checkedAt: at })
      const publish = options.onEvent
      if (publish) await Promise.all(alerts.map(async alert => publish(alert)))
      return { entities, alerts }
    },
  }
}
