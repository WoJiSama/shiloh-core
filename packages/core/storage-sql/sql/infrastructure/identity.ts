import { createHash } from 'node:crypto'
import type { AuthorizationContext, Authorizer } from '../../../contracts/authorization.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'

interface PrincipalRow { user_id: string; user_role: string; policy_revision: number; grant_generation: number }
function id(value: string) {
  if (!value || value.length > 128 || /[\x00-\x1f]/u.test(value)) throw new Error('Invalid platform identity')
  return value
}
function validRevision(r: PrincipalRow, context: AuthorizationContext) {
  return r.user_id === context.actorUserId && r.user_role === context.role &&
    Number(r.policy_revision) === context.policyRevision && Number(r.grant_generation) === context.grantGeneration
}

export const capabilities = ['personal.devices','personal.models','host.workspace','host.workspace_scan','host.ssh','host.manage'] as const
export const defaultCapabilities = capabilities.slice(0,3)
export const devicePermissions = ['read','execute','administer'] as const

export interface CapabilityGrant { permissions_json:string; revoked_ms:number; expires_ms:number }
export function effectiveCapabilities(role: string, grant?: CapabilityGrant) {
  const allowed: unknown = role === 'owner' ? capabilities : !grant ? defaultCapabilities :
    Number(grant.revoked_ms) || (Number(grant.expires_ms) && Number(grant.expires_ms) <= Date.now()) ? [] :
    JSON.parse(grant.permissions_json)
  return Object.freeze(capabilities.filter(p => Array.isArray(allowed) && allowed.includes(p)))
}

/** Session documents live in the directory partition, including those of non-root users. */
export function revokeConsoleSessions(tx: SqlExecutor, root: DataScope, userId: string) {
  return tx.execute("DELETE FROM platform_documents WHERE tenant_id=? AND owner_user_id=? AND document_kind='console_session' AND actor_user_id=?",
    [root.tenantId, root.ownerUserId, userId])
}

export function hasCapability(actor: AuthorizationContext, capability: typeof capabilities[number]) {
  return actor.role === 'owner' || actor.capabilities?.includes(capability) === true
}

/** The immutable directory key is independent of the administrator role and of the user's data partition. */
export class PlatformAuthority implements Authorizer {
  readonly scope: DataScope
  readonly rootScope: DataScope
  readonly agentId: string
  constructor(private db: SqlDatabase, identity: { tenantId: string; ownerUserId: string; agentId: string }, userId = identity.ownerUserId) {
    this.rootScope = Object.freeze({ tenantId: id(identity.tenantId), ownerUserId: id(identity.ownerUserId), actorUserId: identity.ownerUserId })
    this.scope = Object.freeze({ tenantId: identity.tenantId, ownerUserId: id(userId), actorUserId: userId })
    this.agentId = id(identity.agentId)
  }

  forUser(userId: string) {
    return new PlatformAuthority(this.db, { ...this.rootScope, agentId: this.agentId }, userId)
  }

  private row(tx: SqlExecutor) {
    return tx.one<PrincipalRow>('SELECT user_id,user_role,policy_revision,grant_generation FROM platform_users ' +
      'WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + tx.forUpdate,
      [this.rootScope.tenantId, this.rootScope.ownerUserId, this.scope.ownerUserId])
  }

  async bootstrap() {
    const { tenantId, ownerUserId } = this.rootScope
    if (this.scope.ownerUserId !== ownerUserId) throw new Error('Only the host can bootstrap')
    await this.db.transaction(async tx => {
      const directory = await tx.one<{ owner_user_id:string }>(
        "SELECT owner_user_id FROM platform_documents WHERE tenant_id=? AND document_kind='console_directory' AND document_id='imported'", [tenantId])
      if (directory && directory.owner_user_id !== ownerUserId) throw new Error('Console directory root does not match the installation')
      const existing = await this.row(tx)
      if (!existing) {
        if (directory) throw new Error('Missing directory anchor')
        await tx.execute('INSERT INTO platform_users ' +
          '(tenant_id,owner_user_id,actor_user_id,user_id,user_role,policy_revision,grant_generation) VALUES (?,?,?,?,?,1,1)',
          [tenantId, ownerUserId, ownerUserId, ownerUserId, 'owner'])
      }
    })
  }

  private async current(tx: SqlExecutor) {
    const row = await this.row(tx)
    const keys = [this.rootScope.tenantId, this.rootScope.ownerUserId, this.scope.ownerUserId]
    const where = ' WHERE tenant_id=? AND owner_user_id=? AND user_id=?'
    const binding = await tx.one<{disabled_ms:number}>('SELECT disabled_ms FROM identity_bindings' + where +
      " AND binding_kind='console'",keys)
    if (!row || (row.user_role !== 'owner' && row.user_role !== 'member') ||
        (binding ? Number(binding.disabled_ms) !== 0 : this.scope.ownerUserId !== this.rootScope.ownerUserId)) {
      throw new Error('Inactive platform identity')
    }
    const grant = await tx.one<CapabilityGrant>(
      'SELECT permissions_json,revoked_ms,expires_ms FROM collaborator_grants' + where + ' AND grant_id=?',
      [...keys,'caps:'+this.scope.ownerUserId])
    const acl = await tx.query<{resource_id:string; permissions_json:string}>(
      'SELECT resource_id,permissions_json FROM resource_acl' + where + " AND resource_kind='device' ORDER BY resource_id",keys)
    const deviceAcl: Record<string,readonly string[]> = Object.create(null)
    for (const item of acl) {
      const permissions: unknown = JSON.parse(item.permissions_json)
      if (Array.isArray(permissions)) deviceAcl[item.resource_id] = Object.freeze(devicePermissions.filter(p=>permissions.includes(p)))
    }
    return { row, role:row.user_role, capabilities:effectiveCapabilities(row.user_role, grant),
      deviceAcl:Object.freeze(deviceAcl) }
  }

  /** Compatibility name. The bound directory user may be an ordinary member. */
  async authenticatedOwner(source: AuthorizationContext['source'], principalId: string, signal: AbortSignal): Promise<AuthorizationContext> {
    signal.throwIfAborted()
    const { row, role, capabilities, deviceAcl } = await this.db.transaction(tx => this.current(tx))
    signal.throwIfAborted()
    return Object.freeze({ ...this.scope, role:role as AuthorizationContext['role'], principalId:id(principalId), agentId:this.agentId,
      source, signal, trustDomain:'owner', capabilities, deviceAcl,
      policyRevision:Number(row.policy_revision), grantGeneration:Number(row.grant_generation) })
  }

  async assertCurrent(tx: SqlExecutor, context: AuthorizationContext) {
    context.signal.throwIfAborted()
    const {row, capabilities, deviceAcl} = await this.current(tx)
    if (context.trustDomain !== 'owner' || context.agentId !== this.agentId ||
        context.tenantId !== this.scope.tenantId || context.ownerUserId !== this.scope.ownerUserId ||
        !validRevision(row,context) || context.role === 'member' && (
          JSON.stringify(context.capabilities) !== JSON.stringify(capabilities) ||
          JSON.stringify(context.deviceAcl) !== JSON.stringify(deviceAcl))) throw new Error('Authorization denied')
  }

  async authorize(...[context, permission, resource]: Parameters<Authorizer['authorize']>) {
    id(resource.id)
    await this.db.transaction(tx => this.assertCurrent(tx, context))
    if (context.role === 'owner') return
    if (resource.kind === 'device') {
      if (context.deviceAcl?.[resource.id]?.includes(permission) ||
          (permission === 'read' || permission === 'administer') && hasCapability(context,'host.manage')) return
      throw new Error('Device authorization required')
    }
    if (resource.kind === 'workspace' && !hasCapability(context,'host.workspace') ||
        permission === 'administer' && !hasCapability(context,'host.manage')) throw new Error('Capability required')
  }
}

export class ScopedDocuments {
  constructor(private db: SqlDatabase, private scope: DataScope) {}
  async read<T>(kind: string, key: string, tx: SqlExecutor = this.db) {
    const row = await tx.one<{ payload_json: string; revision_no: number }>(
      'SELECT payload_json,revision_no FROM platform_documents WHERE tenant_id=? AND owner_user_id=? AND document_kind=? AND document_id=?',
      [this.scope.tenantId, this.scope.ownerUserId, id(kind), id(key)])
    return row && { value: JSON.parse(row.payload_json) as T, revision: Number(row.revision_no) }
  }
  async save(kind: string, key: string, value: unknown, expected: number, tx?: SqlExecutor): Promise<number> {
    if (!tx) return this.db.transaction(session => this.save(kind, key, value, expected, session))
    const { tenantId, ownerUserId, actorUserId } = this.scope
    const payload = JSON.stringify(value)
    if (!payload || Buffer.byteLength(payload) > 1048576 || !Number.isSafeInteger(expected) || expected < 0) throw new RangeError('Invalid document')
    const keys = [tenantId, ownerUserId, id(kind), id(key)]
    const n = expected === 0
      ? await tx.execute('INSERT INTO platform_documents (tenant_id,owner_user_id,document_kind,document_id,actor_user_id,revision_no,payload_json,updated_ms) VALUES (?,?,?,?,?,1,?,?)',
        [...keys, actorUserId, payload, Date.now()])
      : await tx.execute('UPDATE platform_documents SET payload_json=?,updated_ms=?,actor_user_id=?,revision_no=revision_no+1 ' +
        'WHERE tenant_id=? AND owner_user_id=? AND document_kind=? AND document_id=? AND revision_no=?',
        [payload, Date.now(), actorUserId, ...keys, expected])
    if (n !== 1) throw new Error('Concurrent document change')
    return expected + 1
  }
  static fingerprint(bytes: Uint8Array) { return createHash('sha256').update(bytes).digest('hex') }
}
