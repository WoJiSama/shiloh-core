import type { KernelToolDefinition } from '../../../contracts/agentKernel.js'
import type {
  CapabilityCategory,
  CapabilityExtensionManifest,
  CapabilityResolutionContext,
} from '../../../contracts/capabilityExtension.js'
import type { ActionRiskTier, TrustDomain } from '../../../contracts/unifiedStorage.js'

const EXTENSION_ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,63}$/u
const CATEGORIES = new Set<CapabilityCategory>([
  'dice', 'games', 'media', 'channel_vertical', 'productivity', 'device_mcp', 'system',
])
const RISK_TIERS = new Set<ActionRiskTier>(['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED'])
const TRUST_DOMAINS = new Set<TrustDomain>(['public', 'owner'])

export function validateExtensionManifest(manifest: CapabilityExtensionManifest): CapabilityExtensionManifest {
  if (typeof manifest.id !== 'string' || !EXTENSION_ID_PATTERN.test(manifest.id)) {
    throw new Error('Invalid extension manifest id')
  }
  for (const field of ['name', 'version', 'description'] as const) {
    const value = manifest[field]
    if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid extension manifest ${field}`)
  }
  if (!CATEGORIES.has(manifest.category)) throw new Error('Invalid extension manifest category')
  if (!RISK_TIERS.has(manifest.defaultRiskTier)) throw new Error('Invalid extension manifest defaultRiskTier')

  const { allowedPlatforms, allowedTrustDomains, enabledByDefault } = manifest
  if (allowedPlatforms !== undefined &&
      (!Array.isArray(allowedPlatforms) || !allowedPlatforms.every(platform => typeof platform === 'string'))) {
    throw new Error('Invalid extension manifest allowedPlatforms')
  }
  if (allowedTrustDomains !== undefined &&
      (!Array.isArray(allowedTrustDomains) || !allowedTrustDomains.every(domain => TRUST_DOMAINS.has(domain)))) {
    throw new Error('Invalid extension manifest allowedTrustDomains')
  }
  if (enabledByDefault !== undefined && typeof enabledByDefault !== 'boolean') {
    throw new Error('Invalid extension manifest enabledByDefault')
  }
  return manifest
}

export function evaluateExtensionAvailability(
  manifest: CapabilityExtensionManifest,
  context: CapabilityResolutionContext,
): { enabled: true } | { enabled: false; reason: string } {
  const { id, allowedPlatforms, allowedTrustDomains, enabledByDefault } = manifest
  const { platform, scope, policy } = context
  if (policy?.disabledExtensions?.includes(id)) return { enabled: false, reason: 'disabled_by_policy' }
  if (allowedPlatforms && !allowedPlatforms.includes(platform)) return { enabled: false, reason: 'platform_not_allowed' }
  if (allowedTrustDomains && !allowedTrustDomains.includes(scope.trustDomain)) {
    return { enabled: false, reason: 'trust_domain_not_allowed' }
  }
  if (enabledByDefault === false && !policy?.enabledExtensions?.includes(id)) {
    return { enabled: false, reason: 'opt_in_required' }
  }
  return { enabled: true }
}

export function filterExtensionTools(
  tools: readonly KernelToolDefinition[],
  disabledTools?: readonly string[],
): KernelToolDefinition[] {
  const disabled = new Set(disabledTools)
  return tools.filter(tool => !disabled.has(tool.name))
}
