import type { DeviceToolDescriptor } from '../../../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEventInput } from '../../../../../packages/plugin-sdk/contracts/eventBus.js'
import type {
  SmartHomeAdapter,
  SmartHomeBridgeNode,
  SmartHomeSensorRule,
  SmartHomeServiceCall,
  SmartHomeToolName,
} from '../../../../../packages/core/contracts/smartHomeNode.js'
import type { ActionRiskTier } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { sanitizeDeviceCapabilities, validateDeviceId } from '../../../../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  createDeviceClientConnection, type DeviceClientConnectionOptions, type DeviceFrame, type DeviceInvocationContext,
} from '../../../../../packages/core/control-plane/devices/infrastructure/deviceClientConnection.js'
import { parseDeviceToolArguments, requiredArgument } from '../../../../../packages/core/control-plane/devices/infrastructure/deviceToolArguments.js'
import { assessSmartHomeActionRisk, evaluateSmartHomeSensorRules, validateEntityId } from '../domain/smartHomePolicy.js'

export interface SmartHomeBridgeNodeOptions extends DeviceClientConnectionOptions {
  readonly name: string
  readonly agentId: string
  readonly adapter: SmartHomeAdapter
  readonly allowedEntityIds?: readonly string[]
  readonly securitySwitchEntityIds?: readonly string[]
  readonly sensorRules?: readonly SmartHomeSensorRule[]
  readonly onEvent?: (event: JarvisEventInput) => void | Promise<void>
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

export function createSmartHomeBridgeNode(options: SmartHomeBridgeNodeOptions): SmartHomeBridgeNode {
  const deviceId = validateDeviceId(options.deviceId)
  const { adapter, agentId, name, version = '1.0.0', now = Date.now } = options
  const riskOptions = {
    allowedEntityIds: options.allowedEntityIds?.map(validateEntityId) ?? [],
    securitySwitchEntityIds: options.securitySwitchEntityIds?.map(validateEntityId) ?? [],
  }
  const rules = options.sensorRules?.slice() ?? []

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

  async function invoke(frame: DeviceFrame<'invoke_tool'>, { respond, signal: connectionSignal }: DeviceInvocationContext): Promise<void> {
    let status: 'succeeded' | 'failed' | 'unknown' = 'succeeded'
    let content: string
    let signal: AbortSignal | undefined
    try {
      if (!Number.isSafeInteger(frame.timeoutMs) || frame.timeoutMs < 1 || frame.timeoutMs > 120_000) {
        throw new TypeError('Invalid invocation timeout')
      }
      signal = AbortSignal.any([connectionSignal, AbortSignal.timeout(frame.timeoutMs)])
      const tool = capabilities.find(tool => tool.name === frame.toolName)
      if (!tool) throw new TypeError('Unknown smart home tool')
      const result = await runTool(frame.toolName, parseDeviceToolArguments(frame.argumentsJson, tool), signal)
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
        deviceId, name, providerName: adapter.providerName,
        connected: isConnected(),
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
