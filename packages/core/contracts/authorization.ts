import type { DataScope } from './persistence.js'

export type ResourceKind = 'device' | 'workspace' | 'agent' | 'workflow' | 'session' | 'artifact' | 'account' | 'channel'
export type Permission = 'read' | 'watch' | 'execute' | 'write' | 'approve' | 'export' | 'administer'
export interface AuthorizationContext extends DataScope {
  readonly principalId: string
  readonly agentId: string
  readonly source: 'console' | 'device' | 'channel' | 'mcp' | 'scheduler'
  readonly role: 'owner' | 'member'
  readonly capabilities?: readonly string[]
  readonly deviceAcl?: Readonly<Record<string, readonly string[]>>
  readonly trustDomain: 'owner' | 'public'
  readonly policyRevision: number
  readonly grantGeneration: number
  readonly signal: AbortSignal
}
export interface Authorizer {
  authorize(context: AuthorizationContext, permission: Permission,
    resource: { kind: ResourceKind; id: string }): Promise<void>
}
