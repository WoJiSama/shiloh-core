import type { KernelToolContext, KernelToolDefinition } from '../../../contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../../contracts/agentTool.js'
import type {
  CapabilityExtension,
  CapabilityExtensionManifest,
  CapabilityExtensionRegistry,
} from '../../../contracts/capabilityExtension.js'
import type { ActionRiskTier, UnifiedScopeKind } from '../../../contracts/unifiedStorage.js'
import { evaluateExtensionAvailability, filterExtensionTools, validateExtensionManifest } from '../domain/extensionPolicy.js'

const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u
const LEGACY_WRITE_CAPABILITIES = new Set([
  'sendImage', 'sendFile', 'sendAudio', 'sendVideo', 'sendMusic', 'sendVideoCard', 'sendMediaRelay',
  'interact', 'runQqAction', 'qzone', 'sendBundle', 'sendMessage',
])
const LEGACY_WRITE_ACTION_RE = /\b(?:send|publish|post|poke|like|(?:un)?mute|kick|recall|upload|update|delete|remove|mutate|write|jinyan)\b/u
const LEGACY_WRITE_NAME_RE = /\b(?:relay|card|share|download|local emoji)\b|^(?:music|voice)(?: tool)?$/u
const LEGACY_READ_NAME_RE = /\b(?:search|read|list|lookup|find|get)\b/u

export type ScopedCapabilityExtensionManifest = CapabilityExtensionManifest & {
  readonly allowedScopeKinds?: readonly UnifiedScopeKind[]
}

export function normalizeLegacyToolName(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
    .replace(/[_-]+/gu, ' ')
    .toLowerCase()
}

function legacyToolWrites({ name, effect }: AgentTool): boolean {
  if (effect === 'read') return false
  if ((effect as unknown) === 'write' || effect === 'sendMusic') return true
  if (effect && typeof effect === 'object' && [...effect.required ?? [], ...effect.optional ?? []]
    .some(capability => LEGACY_WRITE_CAPABILITIES.has(capability))) return true

  const words = normalizeLegacyToolName(name)
  return LEGACY_WRITE_ACTION_RE.test(words) || (LEGACY_WRITE_NAME_RE.test(words) && !LEGACY_READ_NAME_RE.test(words))
}

function captureTool(tool: KernelToolDefinition): KernelToolDefinition {
  const { name, description, parameters, riskTier, deviceTool, deviceId, readOnly, reversible, timeoutMs } = tool
  if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name)) throw new Error('Invalid extension tool name')
  return Object.freeze({
    name, description, parameters, riskTier,
    ...(deviceTool === undefined ? {} : { deviceTool }),
    ...(deviceId === undefined ? {} : { deviceId }),
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(reversible === undefined ? {} : { reversible }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    execute: tool.execute.bind(tool),
  })
}

export function createCapabilityExtensionRegistry(
  initialExtensions: readonly CapabilityExtension[] = [],
): CapabilityExtensionRegistry {
  const extensions = new Map<string, CapabilityExtension & { readonly manifest: ScopedCapabilityExtensionManifest }>()
  const toolNames = new Set<string>()

  const registry: CapabilityExtensionRegistry = {
    mount(extension) {
      const { allowedScopeKinds } = extension.manifest as ScopedCapabilityExtensionManifest
      const manifest = { ...extension.manifest,
        ...(allowedScopeKinds === undefined ? {} : { allowedScopeKinds: Object.freeze([...allowedScopeKinds]) }),
      }
      validateExtensionManifest(manifest)
      if (manifest.allowedPlatforms !== undefined) manifest.allowedPlatforms = Object.freeze([...manifest.allowedPlatforms])
      if (manifest.allowedTrustDomains !== undefined) {
        manifest.allowedTrustDomains = Object.freeze([...manifest.allowedTrustDomains])
      }
      // Capture the fields used by resolution before reserving the ID and tool names.
      const tools = extension.tools.map(captureTool)
      if (extensions.has(manifest.id)) throw new Error(`Duplicate extension id: ${manifest.id}`)
      const names = new Set<string>()
      for (const { name } of tools) {
        if (names.has(name) || toolNames.has(name)) throw new Error(`Duplicate extension tool name: ${name}`)
        names.add(name)
      }
      tools.sort((a, b) => {
        if (a.name < b.name) return -1
        if (a.name > b.name) return 1
        return 0
      })
      extensions.set(manifest.id, Object.freeze({ manifest: Object.freeze(manifest), tools: Object.freeze(tools) }))
      for (const name of names) toolNames.add(name)
    },
    unmount(extensionId) {
      const extension = extensions.get(extensionId)
      if (!extension) return false
      extensions.delete(extensionId)
      for (const { name } of extension.tools) toolNames.delete(name)
      return true
    },
    get(extensionId) {
      return extensions.get(extensionId) ?? null
    },
    listManifests() {
      return [...extensions.keys()].sort().map(id => extensions.get(id)!.manifest)
    },
    resolveTools(context) {
      const tools: KernelToolDefinition[] = []
      const activeExtensionIds: string[] = []
      const skippedExtensions: { id: string; reason: string }[] = []
      for (const id of [...extensions.keys()].sort()) {
        const extension = extensions.get(id)!
        const availability = evaluateExtensionAvailability(extension.manifest, context)
        if (!availability.enabled) {
          skippedExtensions.push({ id, reason: availability.reason })
        } else if (extension.manifest.allowedScopeKinds && !extension.manifest.allowedScopeKinds.includes(context.scope.scopeKind)) {
          skippedExtensions.push({ id, reason: 'scope_kind_not_allowed' })
        } else {
          activeExtensionIds.push(id)
          tools.push(...filterExtensionTools(extension.tools, context.policy?.disabledTools))
        }
      }
      return { tools, activeExtensionIds, skippedExtensions }
    },
  }

  for (const extension of initialExtensions) registry.mount(extension)
  return registry
}

export function adaptLegacyAgentToolsToExtension(options: {
  manifest: CapabilityExtensionManifest
  tools: readonly AgentTool[]
  buildLegacyContext: (kernelCtx: KernelToolContext) => AgentToolContext
  riskTierOverrides?: Readonly<Record<string, ActionRiskTier>>
  readOnlyOverrides?: Readonly<Record<string, boolean>>
  reversibleOverrides?: Readonly<Record<string, boolean>>
}): CapabilityExtension {
  const { manifest, buildLegacyContext, riskTierOverrides, readOnlyOverrides, reversibleOverrides } = options
  const tools = options.tools.map((tool): KernelToolDefinition => {
    const { name, description, timeoutMs } = tool
    const execute = tool.execute.bind(tool)
    const override = riskTierOverrides && Object.hasOwn(riskTierOverrides, name) ? riskTierOverrides[name] : undefined
    const writes = legacyToolWrites(tool)
    let riskTier = override ?? manifest.defaultRiskTier
    if (writes && riskTier !== 'L2_CONFIRM_REQUIRED') {
      riskTier = manifest.defaultRiskTier === 'L2_CONFIRM_REQUIRED' ? 'L2_CONFIRM_REQUIRED' : 'L1_SAFE_WRITE'
    }
    const readOnlyOverride = readOnlyOverrides && Object.hasOwn(readOnlyOverrides, name) ? readOnlyOverrides[name] : undefined
    const readOnly = writes ? false : tool.effect === 'read' ? true : readOnlyOverride ?? (riskTier === 'L0_READ' ? true : undefined)
    const reversible = reversibleOverrides && Object.hasOwn(reversibleOverrides, name) ? reversibleOverrides[name] : undefined
    return {
      name, description,
      parameters: tool.inputSchema ?? tool.parameters,
      riskTier,
      ...(readOnly === undefined ? {} : { readOnly }),
      ...(reversible === undefined ? {} : { reversible }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      async execute(input, context) {
        return execute(input, buildLegacyContext(context))
      },
    }
  })
  return { manifest, tools }
}
