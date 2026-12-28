import type { KernelToolContext } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../packages/plugin-sdk/contracts/agentTool.js'
import type { CapabilityExtensionRegistry, CapabilityScopePolicy } from '../../packages/plugin-sdk/contracts/capabilityExtension.js'
import type { QqKernelSettings } from '../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import type { UnifiedScopeKey } from '../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { adaptLegacyAgentToolsToExtension, createCapabilityExtensionRegistry, normalizeLegacyToolName } from '../../packages/plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'
import { QQ_VERTICAL_MANIFESTS, type QqVerticalId } from './modules/extensions/infrastructure/qqVerticalCatalog.js'

// Prefer moderation and social matches when a name also contains a broader media or game term.
const verticalToolPatterns: readonly [QqVerticalId, RegExp][] = [
  ['qq-group-admin', /\b(?:group ?admin|moderation|(?:un)?mute|kick|group ?log|jinyan|change ?card|recall)\b/u],
  ['qq-social-qzone', /\b(?:qq? ?zone|gift|red ?packet|red ?bag|poke|like ?profile|reaction|emoji ?like)\b|^like(?: tool)?$/u],
  ['qq-torrent-magnet', /\b(?:torrent|magnet)\b/u],
  ['qq-dice', /\b(?:dice|roll|tarot|deck)\b/u],
  ['qq-games', /\b(?:turtle ?soup|games?|uma|delta ?force)\b/u],
  ['qq-media-relay', /\b(?:bili ?bili|dou ?yin|xiao ?hong ?shu|you ?tube|pixiv|video|music|voice|image ?search|local ?emoji|emoji|(?:image|photo|audio|media) ?relay|send ?(?:image|photo|audio|media))\b/u],
]

const publicOnlyExtensionIds = new Set<string>(QQ_VERTICAL_MANIFESTS
  .filter(manifest => !manifest.allowedTrustDomains.some(domain => domain === 'owner'))
  .map(manifest => manifest.id))
const groupOnlyExtensionIds = Object.freeze(QQ_VERTICAL_MANIFESTS
  .filter(manifest => 'allowedScopeKinds' in manifest)
  .map(manifest => manifest.id))

export function categorizeLegacyQqTool(toolName: string): QqVerticalId | null {
  const name = normalizeLegacyToolName(toolName)
  return verticalToolPatterns.find(([, pattern]) => pattern.test(name))?.[0] ?? null
}

export function createQqExtensionRegistryFromLegacyTools(options: {
  tools: readonly AgentTool[]
  buildLegacyContext: (ctx: KernelToolContext) => AgentToolContext
}): CapabilityExtensionRegistry {
  const toolsByVertical = new Map<QqVerticalId, AgentTool[]>()
  for (const tool of options.tools) {
    const id = categorizeLegacyQqTool(tool.name)
    if (id === null) continue
    const tools = toolsByVertical.get(id)
    if (tools) tools.push(tool)
    else toolsByVertical.set(id, [tool])
  }

  const registry = createCapabilityExtensionRegistry()
  for (const manifest of QQ_VERTICAL_MANIFESTS) {
    const tools = toolsByVertical.get(manifest.id)
    if (tools) registry.mount(adaptLegacyAgentToolsToExtension({ manifest, tools, buildLegacyContext: options.buildLegacyContext }))
  }
  return registry
}

export function resolveQqExtensionScopePolicy(settings: QqKernelSettings, scope: UnifiedScopeKey): CapabilityScopePolicy {
  if (scope.trustDomain === 'owner') {
    return {
      enabledExtensions: settings.defaultGroupExtensions.filter(id => !publicOnlyExtensionIds.has(id)),
      disabledExtensions: scope.scopeKind === 'group' ? [] : groupOnlyExtensionIds,
    }
  }
  if (scope.scopeKind !== 'group') return { disabledExtensions: groupOnlyExtensionIds }

  const groupId = /^qq:(?:shared|account:[^:]+):(.+)$/u.exec(scope.scopeId)?.[1] ?? scope.scopeId
  const group = settings.groupPolicies.find(policy => policy.groupId === groupId)
  return {
    enabledExtensions: group?.enabledExtensions ?? settings.defaultGroupExtensions,
    disabledExtensions: group?.disabledExtensions ?? [],
  }
}
