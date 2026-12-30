import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { DataScope } from '../../../packages/core/contracts/persistence.js'

export type HostActorOptions = {
  readonly actor?: AuthorizationContext
  readonly rootOwnerUserId?: string
}

export function platformHostActor({ actor, rootOwnerUserId }: HostActorOptions, scope?: DataScope) {
  if (!actor) return { rootLayout: true, trusted: true, workspace: true, scan: true, canExecute: () => true }
  const ownScope = actor.actorUserId === actor.ownerUserId && (!scope ||
    actor.tenantId === scope.tenantId && actor.ownerUserId === scope.ownerUserId && actor.actorUserId === scope.actorUserId)
  const rootLayout = ownScope && actor.actorUserId === rootOwnerUserId
  const trusted = rootLayout && actor.role === 'owner'
  const capabilities = new Set(actor.capabilities)
  const executeDevices = new Set(Object.entries(actor.deviceAcl ?? {}).filter(([, permissions]) =>
    permissions.includes('execute')).map(([deviceId]) => deviceId))
  return {
    rootLayout,
    trusted,
    workspace: ownScope && (trusted || capabilities.has('host.workspace')),
    scan: ownScope && (trusted || capabilities.has('host.workspace_scan')),
    canExecute: (deviceId: string) => ownScope && (trusted || executeDevices.has(deviceId)),
  }
}
