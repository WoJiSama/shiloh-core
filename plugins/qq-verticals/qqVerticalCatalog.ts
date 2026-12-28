import type { KernelToolDefinition } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { CapabilityExtensionRegistry } from '../../packages/plugin-sdk/contracts/capabilityExtension.js'
import type { ScopedCapabilityExtensionManifest } from '../../packages/plugin-sdk/modules/extensions/infrastructure/capabilityExtensionRegistry.js'

const QQ_ONLY = Object.freeze(['qq'] as const)
const GROUP_ONLY = Object.freeze(['group'] as const)
const PUBLIC_ONLY = Object.freeze(['public'] as const)
const PUBLIC_AND_OWNER = Object.freeze(['public', 'owner'] as const)

export const QQ_VERTICAL_MANIFESTS = Object.freeze(([
  {
    id: 'qq-dice',
    name: 'QQ Dice',
    version: '1.0.0',
    category: 'dice',
    description: 'Dice rolls and tabletop game aids for QQ conversations.',
    allowedPlatforms: QQ_ONLY,
    allowedTrustDomains: PUBLIC_AND_OWNER,
    defaultRiskTier: 'L1_SAFE_WRITE',
    enabledByDefault: true,
  },
  {
    id: 'qq-games',
    name: 'QQ Games',
    version: '1.0.0',
    category: 'games',
    description: 'Turtle Soup, UmaRace, and Delta Force for QQ groups.',
    allowedPlatforms: QQ_ONLY,
    allowedScopeKinds: GROUP_ONLY,
    allowedTrustDomains: PUBLIC_ONLY,
    defaultRiskTier: 'L1_SAFE_WRITE',
    enabledByDefault: true,
  },
  {
    id: 'qq-media-relay',
    name: 'QQ Media Relay',
    version: '1.0.0',
    category: 'media',
    description: 'Bilibili, Douyin, Xiaohongshu, YouTube, and Pixiv media relay.',
    allowedPlatforms: QQ_ONLY,
    allowedTrustDomains: PUBLIC_AND_OWNER,
    defaultRiskTier: 'L0_READ',
    enabledByDefault: true,
  },
  {
    id: 'qq-torrent-magnet',
    name: 'QQ Torrent and Magnet',
    version: '1.0.0',
    category: 'media',
    description: 'Torrent and magnet-link tools for QQ conversations.',
    allowedPlatforms: QQ_ONLY,
    allowedTrustDomains: PUBLIC_AND_OWNER,
    defaultRiskTier: 'L1_SAFE_WRITE',
    enabledByDefault: false,
  },
  {
    id: 'qq-group-admin',
    name: 'QQ Group Administration',
    version: '1.0.0',
    category: 'channel_vertical',
    description: 'Moderation and administration tools for QQ groups.',
    allowedPlatforms: QQ_ONLY,
    allowedScopeKinds: GROUP_ONLY,
    allowedTrustDomains: PUBLIC_ONLY,
    defaultRiskTier: 'L2_CONFIRM_REQUIRED',
    enabledByDefault: false,
  },
  {
    id: 'qq-group-governance',
    name: 'QQ Event-Driven Group Governance',
    version: '1.0.0',
    category: 'channel_vertical',
    description: 'Join verification, flood detection, and ad guard for opted-in QQ groups.',
    allowedPlatforms: QQ_ONLY,
    allowedScopeKinds: GROUP_ONLY,
    allowedTrustDomains: PUBLIC_ONLY,
    defaultRiskTier: 'L1_SAFE_WRITE',
    enabledByDefault: false,
  },
  {
    id: 'qq-social-qzone',
    name: 'QQ Social and Qzone',
    version: '1.0.0',
    category: 'channel_vertical',
    description: 'Qzone, gifts, and red packets for QQ conversations.',
    allowedPlatforms: QQ_ONLY,
    allowedTrustDomains: PUBLIC_AND_OWNER,
    defaultRiskTier: 'L2_CONFIRM_REQUIRED',
    enabledByDefault: false,
  },
] as const satisfies readonly ScopedCapabilityExtensionManifest[]).map(manifest => Object.freeze(manifest)))

export type QqVerticalId = typeof QQ_VERTICAL_MANIFESTS[number]['id']

export function mountQqVerticalExtensions(
  registry: CapabilityExtensionRegistry,
  bindings: Partial<Record<QqVerticalId, readonly KernelToolDefinition[]>>,
): readonly string[] {
  const mountedIds: QqVerticalId[] = []
  try {
    for (const manifest of QQ_VERTICAL_MANIFESTS) {
      if (!Object.hasOwn(bindings, manifest.id)) continue
      const tools = bindings[manifest.id]
      if (tools === undefined) continue
      registry.mount({ manifest, tools })
      mountedIds.push(manifest.id)
    }
  } catch (error) {
    for (const id of mountedIds) registry.unmount(id)
    throw error
  }
  return mountedIds
}
