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

/** Only the authenticated host can map a transient credential to the one provisioned owner. */
export class PlatformAuthority implements Authorizer {
  readonly scope: DataScope
  constructor(private db: SqlDatabase, identity: { tenantId: string; ownerUserId: string; agentId: string }) {
    this.scope = Object.freeze({ tenantId: id(identity.tenantId), ownerUserId: id(identity.ownerUserId), actorUserId: identity.ownerUserId })
    this.agentId = id(identity.agentId)
  }
  readonly agentId: string

  private row(tx: SqlExecutor) {
    const { tenantId, ownerUserId } = this.scope
    return tx.one<PrincipalRow>('SELECT user_id,user_role,policy_revision,grant_generation FROM platform_users ' +
      'WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + tx.forUpdate, [tenantId, ownerUserId, ownerUserId])
  }

  async bootstrap() {
    const { tenantId, ownerUserId } = this.scope
    await this.db.transaction(async tx => {
      const existing = await this.row(tx)
      if (existing && existing.user_role !== 'owner') throw new Error('Host identity unavailable')
      if (!existing) await tx.execute('INSERT INTO platform_users ' +
        '(tenant_id,owner_user_id,actor_user_id,user_id,user_role,policy_revision,grant_generation) VALUES (?,?,?,?,?,1,1)',
        [tenantId, ownerUserId, ownerUserId, ownerUserId, 'owner'])
    })
  }

  async authenticatedOwner(source: AuthorizationContext['source'], principalId: string, signal: AbortSignal): Promise<AuthorizationContext> {
    signal.throwIfAborted()
    const r = await this.db.transaction(tx => this.row(tx))
    if (!r || r.user_role !== 'owner') throw new Error('Missing host identity')
    return Object.freeze({ ...this.scope, role: 'owner', principalId: id(principalId), agentId: this.agentId,
      source, signal, trustDomain: 'owner', policyRevision: Number(r.policy_revision), grantGeneration: Number(r.grant_generation) })
  }

  async assertCurrent(tx: SqlExecutor, context: AuthorizationContext) {
    context.signal.throwIfAborted()
    const r = await this.row(tx)
    if (!r || context.role !== 'owner' || context.trustDomain !== 'owner' || context.agentId !== this.agentId ||
        context.tenantId !== this.scope.tenantId || context.ownerUserId !== this.scope.ownerUserId ||
        !validRevision(r, context)) throw new Error('Authorization denied')
  }

  async authorize(...[context, , resource]: Parameters<Authorizer['authorize']>) {
    id(resource.id)
    await this.db.transaction(tx => this.assertCurrent(tx, context))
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
