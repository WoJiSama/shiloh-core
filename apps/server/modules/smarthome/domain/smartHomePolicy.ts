import type { JarvisEventInput } from '../../../../../packages/plugin-sdk/contracts/eventBus.js'
import type {
  SmartHomeEntity,
  SmartHomeRiskAssessment,
  SmartHomeSensorRule,
  SmartHomeServiceCall,
} from '../../../../../packages/core/contracts/smartHomeNode.js'

const entityIdPattern = /^[a-z][a-z0-9_]{0,31}\.[a-z0-9_]{1,64}$/u
const serviceIdentifierPattern = /^[a-z][a-z0-9_]{0,47}$/u

const securityDomains = new Set(['lock', 'alarm', 'alarm_control_panel', 'cover'])
const comfortServices = new Map<string, readonly string[]>([
  ['light', ['turn_on', 'turn_off', 'toggle']],
  ['fan', ['turn_on', 'turn_off', 'toggle', 'set_percentage']],
  ['climate', ['set_temperature', 'set_hvac_mode', 'turn_on', 'turn_off']],
  ['media_player', ['media_play', 'media_pause', 'media_stop', 'volume_set', 'turn_on', 'turn_off']],
  ['scene', ['turn_on']],
  ['vacuum', ['start', 'pause', 'return_to_base']],
  ['switch', ['turn_on', 'turn_off', 'toggle']],
])
const serviceDataTargets = ['entity_id', 'device_id', 'area_id', 'floor_id', 'label_id', 'target']

export function validateEntityId(entityId: string): string {
  if (typeof entityId !== 'string' || !entityIdPattern.test(entityId)) throw new TypeError('Invalid entity ID')
  return entityId
}

export function validateServiceIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || !serviceIdentifierPattern.test(value)) throw new TypeError(`Invalid ${label}`)
  return value
}

export function validateSmartHomeServiceCall(call: SmartHomeServiceCall): void {
  const domain = validateServiceIdentifier(call.domain, 'service domain')
  validateServiceIdentifier(call.service, 'service name')
  if (call.entityId === undefined) return
  const entityId = validateEntityId(call.entityId)
  if (domain !== 'homeassistant' && !entityId.startsWith(`${domain}.`)) {
    throw new TypeError('Entity ID must match the service domain')
  }
}

export function assessSmartHomeActionRisk(
  call: SmartHomeServiceCall,
  options?: { allowedEntityIds?: readonly string[]; securitySwitchEntityIds?: readonly string[] },
): SmartHomeRiskAssessment {
  validateSmartHomeServiceCall(call)
  const { domain, service, entityId, data } = call
  const { allowedEntityIds, securitySwitchEntityIds } = options ?? {}
  // Home Assistant can resolve targets from service data independently of entityId.
  const hasIndirectTarget = data !== undefined && serviceDataTargets.some(key => Object.hasOwn(data, key))
  if (allowedEntityIds?.length && (entityId === undefined || !allowedEntityIds.includes(entityId) || hasIndirectTarget)) {
    return { allowed: false, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'entity_not_allowlisted' }
  }
  if (securityDomains.has(domain)) {
    return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'security_domain' }
  }
  if (domain === 'switch' && securitySwitchEntityIds?.length &&
      (entityId === undefined || securitySwitchEntityIds.includes(entityId))) {
    return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'security_switch' }
  }
  if (hasIndirectTarget) return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'indirect_target' }
  if (comfortServices.get(domain)?.includes(service)) {
    return { allowed: true, riskTier: 'L1_SAFE_WRITE', reason: 'reversible_comfort_action' }
  }
  return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', reason: 'unclassified_service' }
}

export function evaluateSmartHomeSensorRules(input: {
  agentId: string
  deviceId: string
  entities: readonly SmartHomeEntity[]
  rules: readonly SmartHomeSensorRule[]
  checkedAt: number
}): JarvisEventInput[] {
  const { agentId, deviceId, entities, rules, checkedAt } = input
  const entitiesById = new Map(entities.map(entity => [entity.entityId, entity]))
  const base = {
    category: 'device_alert',
    source: 'smart_home',
    trustDomain: 'owner',
    agentId,
    scope: { trustDomain: 'owner', agentId, scopeKind: 'device', scopeId: deviceId },
    occurredAt: checkedAt,
  } as const
  const alerts: JarvisEventInput[] = []
  for (const rule of rules) {
    const entity = entitiesById.get(rule.entityId)
    if (!entity) continue
    const { entityId, name, state } = entity
    const matchesState = rule.equalsState !== undefined && state.trim().toLowerCase() === rule.equalsState.trim().toLowerCase()
    const numeric = Number(state)
    const crossesBound = Number.isFinite(numeric) &&
      ((rule.minNumeric !== undefined && numeric < rule.minNumeric) || (rule.maxNumeric !== undefined && numeric > rule.maxNumeric))
    if (!matchesState && !crossesBound) continue

    const fields = { entityId, name, state }
    const summary = rule.summaryTemplate?.replace(/\{(entityId|name|state)\}/gu, (_, field: keyof typeof fields) => fields[field])
      ?? `${name} is ${state}`
    alerts.push({
      ...base,
      severity: rule.severity,
      title: rule.title.slice(0, 160),
      summary: summary.slice(0, 2000),
      dedupeKey: `home:${deviceId}:${rule.id}:${entityId}`,
      payload: { ruleId: rule.id, entityId, state },
    })
  }
  return alerts
}
