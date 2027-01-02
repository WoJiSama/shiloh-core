import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { AgentConsoleError } from '../../../contracts/agentConsole.js'
import type { AuthorizationContext } from '../../../contracts/authorization.js'
import { hasTaskPermission, taskPermissions, type TaskPermission } from '../../../contracts/businessTasks.js'
import type { SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import { type PlatformAuthority, revokeConsoleSessions, ScopedDocuments } from '../../sql/infrastructure/identity.js'

const partition = 'tenant_id=? AND owner_user_id=?'
const builtInRoles = [
  { id: 'builtin:admin', name: 'admin', permissions: ['*'] },
  { id: 'builtin:member', name: 'member', permissions: ['tasks.submit', 'tasks.read.own', 'tasks.edit_workflow'] },
] as const
const clientPermissions: readonly TaskPermission[] = ['tasks.submit', 'tasks.read.own', 'tasks.submit.as_any', 'tasks.read.all', 'tasks.edit_workflow', 'tasks.transition', 'tasks.approve']

type UserRow = { user_id: string; user_role: string; policy_revision: number; disabled_ms: number }
type RoleRow = { role_id: string; role_name: string; permissions_json: string; revision_no: number }
type ClientRow = {
  client_id: string
  client_name: string
  default_submitter_user_id: string
  permissions_json: string
  baseline_ids_json: string
  secret_hash: string
  revision_no: number
  disabled_ms: number
}
export interface ExternalTaskClientIdentity {
  readonly clientId: string
  readonly defaultSubmitterUserId: string
  readonly permissions: readonly TaskPermission[]
  readonly baselineIds: readonly string[]
  readonly revision: number
}
const builtIn = (roleId: string) => builtInRoles.some(role => role.id === roleId)
const fail = (code: ConstructorParameters<typeof AgentConsoleError>[0]): never => { throw new AgentConsoleError(code) }
const hash = (secret: string) => createHash('sha256').update(secret).digest('hex')

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100 || /[\x00-\x1f\x7f]/u.test(value)) return fail('validation_error')
  return value.trim()
}
function identifier(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 128 || /[\x00-\x20\x7f]/u.test(value)) return fail('validation_error')
  return value
}
function revision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return fail('validation_error')
  return value
}
function ids(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) return fail('validation_error')
  const list = value.map(identifier)
  if (new Set(list).size !== list.length) return fail('validation_error')
  return list.sort()
}
function selection(value: unknown, allowed: readonly TaskPermission[] = taskPermissions) {
  if (!Array.isArray(value) || value.length > allowed.length ||
      value.some(item => typeof item !== 'string' || !allowed.some(permission => permission === item)) ||
      new Set(value).size !== value.length) return fail('validation_error')
  return allowed.filter(permission => value.includes(permission))
}
function request(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('validation_error')
  const body = input as Record<string, unknown>
  return { body, only(...keys: string[]) {
    if (Object.keys(body).some(key => key !== 'action' && !keys.includes(key))) fail('validation_error')
  } }
}
function assertGrantable(actor: readonly TaskPermission[], permissions: readonly TaskPermission[]) {
  if (permissions.some(permission => !hasTaskPermission(actor, permission))) fail('forbidden')
}
function roleView(row: RoleRow) {
  return { roleId: row.role_id, name: row.role_name, permissions: selection(JSON.parse(row.permissions_json)),
    builtIn: builtIn(row.role_id), revision: Number(row.revision_no) }
}
function clientIdentity(row: ClientRow): ExternalTaskClientIdentity {
  return Object.freeze({
    clientId: row.client_id, defaultSubmitterUserId: row.default_submitter_user_id,
    permissions: Object.freeze(selection(JSON.parse(row.permissions_json), clientPermissions)),
    baselineIds: Object.freeze(ids(JSON.parse(row.baseline_ids_json))), revision: Number(row.revision_no),
  })
}
function clientView(row: ClientRow) {
  return { ...clientIdentity(row), name: row.client_name, disabled: Number(row.disabled_ms) !== 0 }
}

/** Directory-wide authorization for business tasks. Console capabilities remain in PlatformAuthority. */
export class BusinessTaskAccess {
  private readonly keys: readonly [string, string]
  private readonly docs: ScopedDocuments
  private readonly authenticatedClients = new WeakSet<ExternalTaskClientIdentity>()

  constructor(private readonly db: SqlDatabase, private readonly auth: PlatformAuthority,
    private readonly changed: (userId: string) => void = () => {}) {
    this.keys = [auth.rootScope.tenantId, auth.rootScope.ownerUserId]
    this.docs = new ScopedDocuments(db, auth.rootScope)
  }

  async lockDirectory(tx: SqlExecutor) {
    const root = await tx.one('SELECT user_id FROM platform_users WHERE ' + partition + ' AND user_id=?' + tx.forUpdate,
      [...this.keys, this.keys[1]])
    if (!root) fail('forbidden')
  }

  async initialize(tx?: SqlExecutor): Promise<void> {
    if (!tx) return this.db.transaction(executor => this.initialize(executor))
    await this.lockDirectory(tx)
    const firstSeed = !await this.role(tx, 'builtin:member')
    const now = Date.now()
    for (const role of builtInRoles) {
      if (await this.role(tx, role.id)) continue
      await tx.execute('INSERT INTO platform_roles (tenant_id,owner_user_id,actor_user_id,role_id,role_name,permissions_json,revision_no,created_ms,updated_ms) VALUES (?,?,?,?,?,?,1,?,?)',
        [...this.keys, this.keys[1], role.id, role.name, JSON.stringify(role.permissions), now, now])
    }
    if (!firstSeed) return
    const users = await tx.query<{user_id: string; user_role: string}>(
      'SELECT user_id,user_role FROM platform_users WHERE ' + partition, this.keys)
    for (const user of users) await this.bindDefault(tx, user.user_id, this.keys[1], user.user_role === 'owner')
  }

  private role(tx: SqlExecutor, roleId: string) {
    return tx.one<RoleRow>('SELECT role_id,role_name,permissions_json,revision_no FROM platform_roles WHERE ' + partition + ' AND role_id=?',
      [...this.keys, roleId])
  }

  private async assertUniqueRoleName(tx: SqlExecutor, name: string, roleId: string) {
    const existing = await tx.one('SELECT role_id FROM platform_roles WHERE ' + partition + ' AND role_name=? AND role_id<>?',
      [...this.keys, name, roleId])
    if (existing) fail('conflict')
  }

  private client(tx: SqlExecutor, clientId: string, lock = true) {
    return tx.one<ClientRow>('SELECT client_id,client_name,default_submitter_user_id,permissions_json,baseline_ids_json,secret_hash,revision_no,disabled_ms FROM platform_external_clients WHERE ' +
      partition + ' AND client_id=?' + (lock ? tx.forUpdate : ''), [...this.keys, clientId])
  }

  private insertBinding(tx: SqlExecutor, userId: string, roleId: string, actorId: string) {
    return tx.execute('INSERT INTO platform_user_roles (tenant_id,owner_user_id,actor_user_id,user_id,role_id) VALUES (?,?,?,?,?)',
      [...this.keys, actorId, userId, roleId])
  }

  async bindDefault(tx: SqlExecutor, userId: string, actorId: string, owner: boolean) {
    const roleId = owner ? 'builtin:admin' : 'builtin:member'
    if (!(await this.roleIds(userId, tx)).includes(roleId)) await this.insertBinding(tx, userId, roleId, actorId)
  }

  async roleIds(userId: string, tx: SqlExecutor = this.db): Promise<string[]> {
    const rows = await tx.query<{role_id: string}>('SELECT role_id FROM platform_user_roles WHERE ' + partition + ' AND user_id=? ORDER BY role_id',
      [...this.keys, userId])
    return rows.map(row => row.role_id)
  }

  async taskPermissions(userId: string, tx?: SqlExecutor): Promise<TaskPermission[]> {
    if (!tx) return this.db.transaction(db => this.taskPermissions(userId, db))
    const user = await tx.one<{user_role: string; disabled_ms: number | null}>(
      'SELECT u.user_role,b.disabled_ms FROM platform_users u LEFT JOIN identity_bindings b ON b.tenant_id=u.tenant_id AND b.owner_user_id=u.owner_user_id AND b.user_id=u.user_id ' +
      "AND b.binding_kind='console' WHERE u.tenant_id=? AND u.owner_user_id=? AND u.user_id=?", [...this.keys, userId])
    if (!user || Number(user.disabled_ms) || user.disabled_ms === null && userId !== this.keys[1]) return []
    if (user.user_role === 'owner') return ['*']
    return (await this.rolePermissions(tx, [userId])).get(userId) ?? []
  }

  /** Role permissions for an already checked batch of active members. */
  async rolePermissions(tx: SqlExecutor, userIds: readonly string[]) {
    const result = new Map<string, TaskPermission[]>()
    if (!userIds.length) return result
    const rows = await tx.query<{user_id: string; permissions_json: string}>('SELECT u.user_id,r.permissions_json FROM platform_roles r JOIN platform_user_roles u ' +
      'ON r.tenant_id=u.tenant_id AND r.owner_user_id=u.owner_user_id AND r.role_id=u.role_id WHERE r.tenant_id=? AND r.owner_user_id=? AND u.user_id IN (' +
      userIds.map(() => '?').join(',') + ')', [...this.keys, ...userIds])
    const grants = new Map<string, Set<TaskPermission>>()
    for (const row of rows) {
      const granted = grants.get(row.user_id) ?? new Set<TaskPermission>()
      for (const permission of selection(JSON.parse(row.permissions_json))) granted.add(permission)
      grants.set(row.user_id, granted)
    }
    for (const [id, granted] of grants) result.set(id, granted.has('*') ? ['*'] : taskPermissions.filter(permission => granted.has(permission)))
    return result
  }

  async assertUser(tx: SqlExecutor, actor: AuthorizationContext, permission?: TaskPermission) {
    if (actor.source !== 'console') return fail('forbidden')
    if (permission === 'roles.manage' || permission === 'clients.manage') await this.lockDirectory(tx)
    try {
      await this.auth.forUser(actor.actorUserId).assertCurrent(tx, actor)
    } catch {
      return fail('forbidden')
    }
    const permissions = await this.taskPermissions(actor.actorUserId, tx)
    if (permission && !hasTaskPermission(permissions, permission)) return fail('forbidden')
    return permissions
  }

  async assertActiveUser(tx: SqlExecutor, userId: string, lock = true) {
    const user = await tx.one('SELECT user_id FROM platform_users WHERE ' + partition + ' AND user_id=?' + (lock ? tx.forUpdate : ''),
      [...this.keys, userId])
    const binding = user && await tx.one<{disabled_ms: number}>('SELECT disabled_ms FROM identity_bindings WHERE ' + partition +
      " AND user_id=? AND binding_kind='console'", [...this.keys, userId])
    if (!binding || Number(binding.disabled_ms) !== 0) fail('forbidden')
  }

  async bumpUser(tx: SqlExecutor, userId: string, actorId: string) {
    for (const ownerId of new Set([this.keys[1], userId])) {
      const updated = await tx.execute('UPDATE platform_users SET actor_user_id=?,policy_revision=policy_revision+1,grant_generation=grant_generation+1 ' +
        'WHERE tenant_id=? AND owner_user_id=? AND user_id=?', [actorId, this.keys[0], ownerId, userId])
      if (updated !== 1) fail('conflict')
    }
    await revokeConsoleSessions(tx, this.auth.rootScope, userId)
  }

  private users(tx: SqlExecutor) {
    return tx.query<UserRow>('SELECT u.user_id,u.user_role,u.policy_revision,b.disabled_ms FROM platform_users u JOIN identity_bindings b ' +
      'ON u.tenant_id=b.tenant_id AND u.owner_user_id=b.owner_user_id AND u.user_id=b.user_id WHERE u.tenant_id=? AND u.owner_user_id=? ' +
      "AND b.binding_kind='console' ORDER BY u.user_id", this.keys)
  }

  private async userViews(tx: SqlExecutor) {
    const users = []
    for (const row of await this.users(tx)) {
      const userId = row.user_id
      const profile = await this.docs.read<{username: string}>('user_profile', userId, tx)
      users.push({ userId, username: profile?.value.username ?? userId, revision: Number(row.policy_revision),
        disabled: Number(row.disabled_ms) !== 0, roleIds: await this.roleIds(userId, tx) })
    }
    return users
  }

  async listRoles(actor: AuthorizationContext) {
    return this.db.transaction(async tx => {
      await this.assertUser(tx, actor, 'roles.manage')
      const roles = await tx.query<RoleRow>('SELECT role_id,role_name,permissions_json,revision_no FROM platform_roles WHERE ' +
        partition + ' ORDER BY role_id', this.keys)
      return { roles: roles.map(roleView), users: await this.userViews(tx) }
    })
  }

  async replaceUserRoles(tx: SqlExecutor, actorId: string, userId: string, value: unknown, actorPermissions: readonly TaskPermission[]) {
    const next = ids(value)
    const previous = await this.roleIds(userId, tx)
    const removed = previous.filter(roleId => !next.includes(roleId))
    const added = next.filter(roleId => !previous.includes(roleId))
    for (const roleId of [...removed, ...added]) {
      const role = await this.role(tx, roleId)
      if (!role) return fail('not_found')
      assertGrantable(actorPermissions, roleView(role).permissions)
    }
    for (const roleId of removed) await tx.execute('DELETE FROM platform_user_roles WHERE ' + partition + ' AND user_id=? AND role_id=?',
      [...this.keys, userId, roleId])
    for (const roleId of added) await this.insertBinding(tx, userId, roleId, actorId)
    return removed.length > 0 || added.length > 0
  }

  async manageRoles(actor: AuthorizationContext, input: unknown, guard: () => void) {
    const { body, only } = request(input)
    const result = await this.db.transaction(async tx => {
      const permissions = await this.assertUser(tx, actor, 'roles.manage')
      const actorId = actor.actorUserId
      const now = Date.now()
      guard()
      if (body.action === 'assign') {
        only('userId', 'roleIds', 'expectedRevision')
        const userId = identifier(body.userId)
        const expected = revision(body.expectedRevision)
        const user = (await this.users(tx)).find(row => row.user_id === userId)
        if (!user) return fail('not_found')
        if (Number(user.policy_revision) !== expected) return fail('conflict')
        const changed = await this.replaceUserRoles(tx, actorId, userId, body.roleIds, permissions)
        if (changed) await this.bumpUser(tx, userId, actorId)
        guard()
        return { value: { ok: true }, affected: changed ? [userId] : [] }
      }
      if (body.action === 'create') {
        only('name', 'permissions')
        const role = { roleId: 'role-' + randomUUID(), name: label(body.name), permissions: selection(body.permissions), revision: 1, builtIn: false }
        assertGrantable(permissions, role.permissions)
        await this.assertUniqueRoleName(tx, role.name, role.roleId)
        await tx.execute('INSERT INTO platform_roles (tenant_id,owner_user_id,actor_user_id,role_id,role_name,permissions_json,revision_no,created_ms,updated_ms) VALUES (?,?,?,?,?,?,1,?,?)',
          [...this.keys, actorId, role.roleId, role.name, JSON.stringify(role.permissions), now, now])
        guard()
        return { value: { role }, affected: [] }
      }

      if (body.action !== 'update' && body.action !== 'delete') return fail('validation_error')
      if (body.action === 'update') only('roleId', 'expectedRevision', 'name', 'permissions')
      else only('roleId', 'expectedRevision')
      const roleId = identifier(body.roleId)
      const expected = revision(body.expectedRevision)
      const current = await this.role(tx, roleId)
      if (!current) return fail('not_found')
      if (builtIn(roleId)) return fail('forbidden')
      if (Number(current.revision_no) !== expected) return fail('conflict')
      assertGrantable(permissions, roleView(current).permissions)
      const assigned = await tx.query<{user_id: string}>('SELECT user_id FROM platform_user_roles WHERE ' + partition + ' AND role_id=?',
        [...this.keys, roleId])
      let value
      if (body.action === 'delete') {
        await tx.execute('DELETE FROM platform_user_roles WHERE ' + partition + ' AND role_id=?', [...this.keys, roleId])
        await tx.execute('DELETE FROM platform_roles WHERE ' + partition + ' AND role_id=?', [...this.keys, roleId])
        value = { ok: true }
      } else {
        const role = { roleId, name: label(body.name), permissions: selection(body.permissions), revision: expected + 1, builtIn: false }
        assertGrantable(permissions, role.permissions)
        await this.assertUniqueRoleName(tx, role.name, role.roleId)
        await tx.execute('UPDATE platform_roles SET actor_user_id=?,role_name=?,permissions_json=?,revision_no=revision_no+1,updated_ms=? WHERE ' +
          partition + ' AND role_id=?', [actorId, role.name, JSON.stringify(role.permissions), now, ...this.keys, roleId])
        value = { role }
      }
      for (const { user_id } of assigned) await this.bumpUser(tx, user_id, actorId)
      guard()
      const affected = assigned.map(row => row.user_id)
      return { value: affected.includes(actorId) ? { ok: true } : value, affected }
    })
    for (const userId of result.affected) this.changed(userId)
    return result.value
  }

  async listClients(actor: AuthorizationContext) {
    return this.db.transaction(async tx => {
      await this.assertUser(tx, actor, 'clients.manage')
      const clients = await tx.query<ClientRow>('SELECT client_id,client_name,default_submitter_user_id,permissions_json,baseline_ids_json,revision_no,disabled_ms FROM platform_external_clients WHERE ' +
        partition + ' ORDER BY client_id', this.keys)
      return { clients: clients.map(clientView), users: await this.userViews(tx) }
    })
  }

  private assertClientGrant(actor: AuthorizationContext, allowed: readonly TaskPermission[], client: ExternalTaskClientIdentity) {
    assertGrantable(allowed, client.permissions)
    if (!client.defaultSubmitterUserId || client.defaultSubmitterUserId === actor.actorUserId) return
    if (!hasTaskPermission(allowed, 'tasks.submit.as_any') ||
        client.baselineIds.length > 0 && !allowed.includes('*') ||
        client.permissions.includes('tasks.read.own') && !hasTaskPermission(allowed, 'tasks.read.all')) fail('forbidden')
  }

  private async clientConfig(tx: SqlExecutor, actor: AuthorizationContext, allowed: readonly TaskPermission[],
    body: Record<string, unknown>, clientId: string, version: number, disabled: boolean) {
    const name = label(body.name)
    const permissions = selection(body.permissions, clientPermissions)
    const baselineIds = ids(body.baselineIds)
    const defaultSubmitterUserId = disabled && body.defaultSubmitterUserId === '' ? '' : identifier(body.defaultSubmitterUserId)
    if (!permissions.includes('tasks.submit') || !defaultSubmitterUserId && baselineIds.length) return fail('validation_error')
    this.assertClientGrant(actor, allowed, { clientId, defaultSubmitterUserId, permissions, baselineIds, revision: version })
    if (defaultSubmitterUserId && !disabled) await this.assertActiveUser(tx, defaultSubmitterUserId)
    else if (defaultSubmitterUserId &&
        !await tx.one('SELECT user_id FROM platform_users WHERE ' + partition + ' AND user_id=?' + tx.forUpdate,
          [...this.keys, defaultSubmitterUserId])) return fail('not_found')
    for (const baselineId of baselineIds) {
      if (!await tx.one('SELECT workflow_id FROM workflow_definitions WHERE ' + partition + ' AND workflow_id=?',
        [this.keys[0], defaultSubmitterUserId, baselineId])) return fail('not_found')
    }
    return { clientId, name, defaultSubmitterUserId, permissions, baselineIds, revision: version, disabled }
  }

  async manageClients(actor: AuthorizationContext, input: unknown, guard: () => void) {
    const { body, only } = request(input)
    return this.db.transaction(async tx => {
      const allowed = await this.assertUser(tx, actor, 'clients.manage')
      const now = Date.now()
      const actorId = actor.actorUserId
      guard()
      if (body.action === 'create') {
        only('name', 'defaultSubmitterUserId', 'permissions', 'baselineIds')
        const clientId = 'client-' + randomUUID()
        const client = await this.clientConfig(tx, actor, allowed, body, clientId, 1, false)
        const secret = clientId + '.' + randomBytes(32).toString('base64url')
        await tx.execute('INSERT INTO platform_external_clients (tenant_id,owner_user_id,actor_user_id,client_id,client_name,secret_hash,default_submitter_user_id,permissions_json,baseline_ids_json,revision_no,disabled_ms,created_ms,updated_ms) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,1,0,?,?)',
          [...this.keys, actorId, clientId, client.name, hash(secret), client.defaultSubmitterUserId,
            JSON.stringify(client.permissions), JSON.stringify(client.baselineIds), now, now])
        guard()
        return { client, secret }
      }
      if (body.action !== 'rotate' && body.action !== 'update') return fail('validation_error')
      const clientId = identifier(body.clientId)
      const expected = revision(body.expectedRevision)
      const current = await this.client(tx, clientId)
      if (!current) return fail('not_found')
      if (Number(current.revision_no) !== expected) return fail('conflict')
      this.assertClientGrant(actor, allowed, clientIdentity(current))
      if (body.action === 'rotate') {
        only('clientId', 'expectedRevision')
        if (Number(current.disabled_ms)) return fail('conflict')
        await this.assertActiveUser(tx, current.default_submitter_user_id)
        const secret = clientId + '.' + randomBytes(32).toString('base64url')
        await tx.execute('UPDATE platform_external_clients SET actor_user_id=?,secret_hash=?,revision_no=revision_no+1,updated_ms=? WHERE ' +
          partition + ' AND client_id=?', [actorId, hash(secret), now, ...this.keys, clientId])
        guard()
        return { client: { ...clientView(current), revision: expected + 1 }, secret }
      }
      only('clientId', 'expectedRevision', 'name', 'defaultSubmitterUserId', 'permissions', 'baselineIds', 'disabled')
      if (typeof body.disabled !== 'boolean') return fail('validation_error')
      const client = await this.clientConfig(tx, actor, allowed, body, clientId, expected + 1, body.disabled)
      await tx.execute('UPDATE platform_external_clients SET actor_user_id=?,client_name=?,default_submitter_user_id=?,permissions_json=?,baseline_ids_json=?,disabled_ms=?,revision_no=revision_no+1,updated_ms=? WHERE ' +
        partition + ' AND client_id=?',
        [actorId, client.name, client.defaultSubmitterUserId, JSON.stringify(client.permissions), JSON.stringify(client.baselineIds),
          client.disabled ? Number(current.disabled_ms) || now : 0, now, ...this.keys, clientId])
      guard()
      return { client }
    })
  }

  authenticateClient(secret: string): Promise<ExternalTaskClientIdentity> {
    return this.db.transaction(tx => this.authenticateClientIn(tx, secret, 'read'), { mode: 'read' })
  }

  /** Authenticate on the same transaction as the request. Mutations serialize with directory edits. */
  async authenticateClientIn(tx: SqlExecutor, secret: string, mode: 'read' | 'write'): Promise<ExternalTaskClientIdentity> {
    const match = /^(client-[a-f0-9-]{36})\.[A-Za-z0-9_-]{43}$/u.exec(secret)
    if (!match) return fail('unauthorized')
    const digest = Buffer.from(hash(secret), 'hex')
    if (mode === 'write') await this.lockDirectory(tx)
    const client = await this.client(tx, match[1]!, mode === 'write')
    const expected = Buffer.from(client?.secret_hash ?? '0'.repeat(64), 'hex')
    if (expected.length !== digest.length || !timingSafeEqual(digest, expected) || !client || Number(client.disabled_ms)) return fail('unauthorized')
    const current = clientIdentity(client)
    try {
      await this.assertActiveUser(tx, current.defaultSubmitterUserId, mode === 'write')
    } catch (error) {
      if (error instanceof AgentConsoleError && error.code === 'forbidden') return fail('unauthorized')
      throw error
    }
    this.authenticatedClients.add(current)
    return current
  }

  async assertClient(tx: SqlExecutor, identity: ExternalTaskClientIdentity): Promise<ExternalTaskClientIdentity> {
    if (!this.authenticatedClients.has(identity)) return fail('unauthorized')
    await this.lockDirectory(tx)
    const client = await this.client(tx, identity.clientId)
    if (!client || Number(client.disabled_ms) || Number(client.revision_no) !== identity.revision) return fail('unauthorized')
    try {
      await this.assertActiveUser(tx, client.default_submitter_user_id)
    } catch (error) {
      if (error instanceof AgentConsoleError && error.code === 'forbidden') return fail('unauthorized')
      throw error
    }
    return clientIdentity(client)
  }
}
