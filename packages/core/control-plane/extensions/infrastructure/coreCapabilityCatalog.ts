import type { KernelToolContext } from '../../../../plugin-sdk/contracts/agentKernel.js'
import type { AgentTool, AgentToolContext } from '../../../../plugin-sdk/contracts/agentTool.js'
import type { CapabilityExtensionManifest, CapabilityExtensionRegistry } from '../../../../plugin-sdk/contracts/capabilityExtension.js'
import { adaptLegacyAgentToolsToExtension } from '../../../../plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'

const defaults = {
  version: '1.0.0',
  allowedTrustDomains: Object.freeze(['owner', 'public'] as const),
  enabledByDefault: true,
} as const

export const CORE_CAPABILITY_MANIFESTS = Object.freeze(([
  {
    ...defaults,
    id: 'core-web-reading',
    name: 'Web Reading',
    category: 'productivity',
    description: 'Read and extract information from public web pages.',
    defaultRiskTier: 'L0_READ',
  },
  {
    ...defaults,
    id: 'core-documents',
    name: 'Documents',
    category: 'productivity',
    description: 'Extract text from documents and query Excel workbooks.',
    defaultRiskTier: 'L0_READ',
  },
  {
    ...defaults,
    id: 'core-knowledge',
    name: 'Knowledge',
    category: 'productivity',
    description: 'Look up public GitHub repositories and Modrinth projects.',
    defaultRiskTier: 'L0_READ',
  },
  {
    ...defaults,
    id: 'core-creative',
    name: 'Creative',
    category: 'media',
    description: 'Render text and mind maps, analyze images, and generate or edit images.',
    defaultRiskTier: 'L1_SAFE_WRITE',
  },
] as const satisfies readonly CapabilityExtensionManifest[]).map(manifest => Object.freeze(manifest)))

type CoreCapabilityId = typeof CORE_CAPABILITY_MANIFESTS[number]['id']

const toolNamesByPack: Readonly<Record<CoreCapabilityId, readonly string[]>> = {
  'core-web-reading': ['webParserTool'],
  'core-documents': ['fileTextTool', 'excelWorkbookTool'],
  'core-knowledge': ['githubRepoTool', 'modrinthTool'],
  'core-creative': ['textImageTool', 'aiMindMapTool', 'bananaTool', 'googleImageEditTool', 'googleImageAnalysisTool'],
}

export function mountCoreCapabilityExtensionsFromLegacyTools(options: {
  registry: CapabilityExtensionRegistry
  tools: readonly AgentTool[]
  buildLegacyContext: (kernelCtx: KernelToolContext) => AgentToolContext
}): readonly CoreCapabilityId[] {
  const { registry, buildLegacyContext } = options
  const mountedToolNames = new Set(registry.listManifests().flatMap(({ id }) =>
    registry.get(id)?.tools.map(({ name }) => name) ?? []))
  const mountedIds: CoreCapabilityId[] = []
  try {
    for (const manifest of CORE_CAPABILITY_MANIFESTS) {
      if (registry.get(manifest.id)) continue
      const tools = options.tools.filter(({ name }) => {
        if (mountedToolNames.has(name) || !toolNamesByPack[manifest.id].includes(name)) return false
        mountedToolNames.add(name)
        return true
      })
      if (!tools.length) continue
      registry.mount(adaptLegacyAgentToolsToExtension({
        manifest, tools, buildLegacyContext,
        riskTierOverrides: { googleImageAnalysisTool: 'L0_READ' },
        readOnlyOverrides: { googleImageAnalysisTool: true },
      }))
      mountedIds.push(manifest.id)
    }
  } catch (error) {
    for (const id of mountedIds) registry.unmount(id)
    throw error
  }
  return mountedIds
}
