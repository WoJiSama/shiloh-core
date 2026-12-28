import { useUiPreferences, type MessageKey } from '../shared-ui'
import { jargonPattern } from './publicJargon'

const pluginNames = {
  'core-extensions': 'plugins.coreExtensions',
  'mcp-bridge': 'plugins.mcpBridge',
  'hub-observer': 'plugins.hubObserver',
  'hub-batch-observer': 'plugins.hubBatchObserver',
  inspection: 'pack.inspection.title',
  'batch-inspection': 'pack.batchInspection.title',
  'channel-qq': 'plugins.qqChannel',
  'qq-verticals': 'plugins.qqTools',
  'channel-dingtalk': 'plugins.dingtalk',
  'channel-voice': 'plugins.voice',
  'channel-example': 'plugins.exampleChannel',
  'persona-living': 'plugins.persona',
} as const satisfies Record<string, MessageKey>

const actions = {
  'hub.health': 'plugins.health',
  'hub.health.batch': 'plugins.batchHealth',
  'inspection.count': 'plugins.count',
  'batch-inspection.overview': 'plugins.batchOverview',
} as const satisfies Record<string, MessageKey>

const risks = {
  L0_READ: 'plugins.read',
  L1_SAFE_WRITE: 'plugins.write',
  L2_CONFIRM_REQUIRED: 'plugins.confirm',
} as const satisfies Record<string, MessageKey>

const internal = new RegExp(jargonPattern, 'iu')
const riskSuffix = /(L0_READ|L1_SAFE_WRITE|L2_CONFIRM_REQUIRED)$/iu

// Labels are display-only. Selection, permission checks and submission use the original IDs.
export function usePluginLabels() {
  const { t } = useUiPreferences()

  function publicLabel(value: string, fallback: string) {
    const text = value.trim()
    return text && !internal.test(text) ? text : fallback
  }

  function pluginName(id: string) {
    return Object.hasOwn(pluginNames, id)
      ? t(pluginNames[id as keyof typeof pluginNames])
      : publicLabel(id, t('plugins.unknownName'))
  }

  function riskLabel(tier: string) {
    return Object.hasOwn(risks, tier) ? t(risks[tier as keyof typeof risks]) : t('common.unknown')
  }

  function capabilityName(id: string, title?: string) {
    if (Object.hasOwn(actions, id)) return t(actions[id as keyof typeof actions])
    const tier = riskSuffix.exec(id.trim())?.[1]
    if (tier) return riskLabel(tier.toUpperCase())
    return publicLabel(title ?? id, t('plugins.unknownAction'))
  }

  return { pluginName, capabilityName, riskLabel, publicLabel }
}
