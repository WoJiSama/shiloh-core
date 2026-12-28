export type TrustDomain = 'owner' | 'public'
export type UnifiedScopeKind = 'owner' | 'private' | 'group' | 'channel' | 'device'
export type SqlDialect = 'sqlite' | 'postgres' | 'mysql'

export interface UnifiedScopeKey {
  readonly trustDomain: TrustDomain
  readonly agentId: string
  readonly scopeKind: UnifiedScopeKind
  readonly scopeId: string
  /** Authenticated owner identity for owner-domain memory scopes. */
  readonly ownerUserId?: string
}
