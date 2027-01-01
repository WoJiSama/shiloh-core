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
  return {
    rootLayout,
    trusted,
    get workspace() { return ownScope && (trusted || actor.capabilities?.includes('host.workspace') === true) },
    get scan() { return ownScope && (trusted || actor.capabilities?.includes('host.workspace_scan') === true) },
    canExecute: (deviceId: string) => ownScope && (trusted || actor.deviceAcl?.[deviceId]?.includes('execute') === true),
  }
}
