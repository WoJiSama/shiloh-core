/**
 * Pluggable Capability Extension & QQ Vertical Decoupling contracts.
 *
 * Moves QQ-specific vertical capabilities (dice, games, media relay, torrent/magnet,
 * QQ admin/social) and future MCP packs cleanly out of the platform-neutral Core kernel
 * into mountable, policy-scoped extensions.
 */
import type { KernelToolDefinition } from './agentKernel.js'
import type { ActionRiskTier, TrustDomain, UnifiedScopeKey } from './unifiedStorage.js'

export type CapabilityCategory =
  | 'dice'
  | 'games'
  | 'media'
  | 'channel_vertical'
  | 'productivity'
  | 'device_mcp'
  | 'system'

export interface CapabilityExtensionManifest {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly category: CapabilityCategory
  readonly description: string
  /** Optional platform allowlist (e.g. `['qq']` for QQ verticals). Omit for cross-platform capabilities. */
  readonly allowedPlatforms?: readonly string[]
  /** Optional trust domain allowlist (e.g. `['owner']` for personal device/ops tools). */
  readonly allowedTrustDomains?: readonly TrustDomain[]
  readonly defaultRiskTier: ActionRiskTier
  readonly enabledByDefault?: boolean
}

export interface CapabilityExtension {
  readonly manifest: CapabilityExtensionManifest
  readonly tools: readonly KernelToolDefinition[]
}

export interface CapabilityScopePolicy {
  readonly enabledExtensions?: readonly string[]
  readonly disabledExtensions?: readonly string[]
  readonly disabledTools?: readonly string[]
}

export interface CapabilityResolutionContext {
  readonly platform: string
  readonly scope: UnifiedScopeKey
  readonly policy?: CapabilityScopePolicy
}

export interface CapabilityResolutionResult {
  readonly tools: readonly KernelToolDefinition[]
  readonly activeExtensionIds: readonly string[]
  readonly skippedExtensions: readonly { readonly id: string; readonly reason: string }[]
}

export interface CapabilityExtensionRegistry {
  mount(extension: CapabilityExtension): void
  unmount(extensionId: string): boolean
  get(extensionId: string): CapabilityExtension | null
  listManifests(): readonly CapabilityExtensionManifest[]
  resolveTools(context: CapabilityResolutionContext): CapabilityResolutionResult
}
