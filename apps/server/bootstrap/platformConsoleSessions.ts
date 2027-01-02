import { isDeepStrictEqual } from 'node:util'
import { AgentConsoleError, type ConsoleIdentity } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { effectiveCapabilities, type CapabilityGrant, type PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { BusinessTaskAccess } from '../../../packages/core/storage-sql/tasks/infrastructure/businessTaskAccess.js'
import { maxConsoleSessions, type ConsoleSessionStore, type CookiePolicy, type StoredConsoleSession } from './standaloneAgentConsoleAuth.js'

const partition = "tenant_id=? AND owner_user_id=? AND document_kind='console_session'"
const newest = ' ORDER BY updated_ms DESC,document_id DESC'
const batchSize = 128
const placeholders = (ids: readonly string[]) => ids.map(() => '?').join(',')
type SessionRow = { document_id: string; actor_user_id: string; updated_ms: number; payload_json: string }
type UserRow = {
  user_id: string; user_role: string; policy_revision: number; grant_generation: number
  binding_id: string; disabled_ms: number; revision_no: number; payload_json: string
}
type Profile = { username: string; credentialRevision: number; identity: ConsoleIdentity }

function matches(record: StoredConsoleSession, profile?: Profile): profile is Profile {
  return !!profile && record.username === profile.username && record.credentialRevision === profile.credentialRevision &&
    isDeepStrictEqual(record.identity, profile.identity)
}

/** The directory anchor serializes login, eviction, logout and all changes to account authority. */
export class PlatformConsoleSessions implements ConsoleSessionStore {
  private readonly keys: readonly [string,string]
  constructor(private db: SqlDatabase, private auth: PlatformAuthority, private tasks: BusinessTaskAccess) {
    this.keys = [auth.rootScope.tenantId, auth.rootScope.ownerUserId]
  }

  private async profiles(tx: SqlExecutor, ids: string[]) {
    const result = new Map<string, Profile>()
    if (!ids.length) return result
    // Unlike the host scheduler, a cookie always requires a live binding, even for the directory root.
    const rows = await tx.query<UserRow>(
      'SELECT u.user_id,u.user_role,u.policy_revision,u.grant_generation,b.binding_id,b.disabled_ms,d.revision_no,d.payload_json ' +
      'FROM platform_users u JOIN identity_bindings b ON b.tenant_id=u.tenant_id AND b.owner_user_id=u.owner_user_id AND b.user_id=u.user_id ' +
      'JOIN platform_documents d ON d.tenant_id=u.tenant_id AND d.owner_user_id=u.owner_user_id AND d.document_id=u.user_id ' +
      "WHERE u.tenant_id=? AND u.owner_user_id=? AND b.binding_kind='console' AND d.document_kind='console_credential' AND u.user_id IN (" +
      placeholders(ids) + ')', [...this.keys, ...ids])
    const members = rows.filter(row => row.user_role === 'member').map(row => row.user_id)
    const permissions = await this.tasks.rolePermissions(tx, members)
    const grants = new Map<string, CapabilityGrant>()
    if (members.length) {
      const values = await tx.query<CapabilityGrant & {user_id:string; grant_id:string}>(
        'SELECT user_id,grant_id,permissions_json,revoked_ms,expires_ms FROM collaborator_grants WHERE tenant_id=? AND owner_user_id=? AND grant_id IN (' +
        placeholders(members) + ')', [...this.keys, ...members.map(id => 'caps:' + id)])
      for (const grant of values) if (grant.grant_id === 'caps:' + grant.user_id) grants.set(grant.user_id, grant)
    }
    const seen = new Set<string>()
    for (const row of rows) {
      const userId = row.user_id, role = row.user_role
      if (seen.has(userId)) { result.delete(userId); continue }
      seen.add(userId)
      if (Number(row.disabled_ms) !== 0 || (role !== 'owner' && role !== 'member')) continue
      const username: unknown = JSON.parse(row.payload_json)?.username
      if (typeof username !== 'string' || !/^[A-Za-z0-9_.-]{2,32}$/u.test(username) || row.binding_id !== 'console:' + username.toLowerCase()) continue
      const credentialRevision = Number(row.revision_no), policyRevision = Number(row.policy_revision), grantGeneration = Number(row.grant_generation)
      if (![credentialRevision, policyRevision, grantGeneration].every(n => Number.isSafeInteger(n) && n > 0)) continue
      result.set(userId, { username, credentialRevision, identity: {
        tenantId: this.keys[0], userId, role, policyRevision, grantGeneration,
        capabilities: effectiveCapabilities(role, grants.get(userId)),
        taskPermissions: role === 'owner' ? ['*'] : permissions.get(userId) ?? [],
      } })
    }
    return result
  }

  private async discard(tx: SqlExecutor, hashes: string[]) {
    for (let i = 0; i < hashes.length; i += batchSize) {
      const batch = hashes.slice(i, i + batchSize)
      await tx.execute('DELETE FROM platform_documents WHERE ' + partition + ' AND document_id IN (' + placeholders(batch) + ')',
        [...this.keys, ...batch])
    }
  }

  private async trim(tx: SqlExecutor, limit: number, cutoff: number) {
    // updated_ms is the original issue time. Cookie expiry never slides.
    await tx.execute('DELETE FROM platform_documents WHERE ' + partition + ' AND updated_ms<=?', [...this.keys, cutoff])
    const evicted: string[] = []
    for (;;) {
      const extra = await tx.query<{document_id:string}>('SELECT document_id FROM platform_documents WHERE ' + partition +
        newest + ' LIMIT ' + batchSize + ' OFFSET ' + limit, this.keys)
      const hashes = extra.map(row => row.document_id)
      await this.discard(tx, hashes)
      evicted.push(...hashes)
      if (extra.length < batchSize) return evicted
    }
  }

  restore(policy: CookiePolicy, now: number) {
    return this.db.transaction(async tx => {
      await this.tasks.lockDirectory(tx)
      await this.trim(tx, maxConsoleSessions, now - policy.sessionTtlMs)
      const rows = await tx.query<SessionRow>('SELECT document_id,actor_user_id,updated_ms,payload_json FROM platform_documents WHERE ' +
        partition + newest + ' LIMIT ' + maxConsoleSessions, this.keys)
      const ids = [...new Set(rows.map(row => row.actor_user_id))]
      const profiles = new Map<string, Profile>()
      for (let i = 0; i < ids.length; i += batchSize) {
        for (const [id, profile] of await this.profiles(tx, ids.slice(i, i + batchSize))) profiles.set(id, profile)
      }
      const valid: StoredConsoleSession[] = [], invalid: string[] = []
      for (const row of rows) {
        let record: (StoredConsoleSession & {agentId:string}) | undefined
        try { record = JSON.parse(row.payload_json) } catch { /* Remove a corrupt cookie without affecting other users. */ }
        const profile = profiles.get(row.actor_user_id)
        if (!record || !/^[a-f0-9]{64}$/u.test(row.document_id) || record.sidHash !== row.document_id ||
            record.agentId !== this.auth.agentId || record.secure !== policy.secure || record.sessionTtlMs !== policy.sessionTtlMs ||
            !Number.isSafeInteger(record.issuedAt) || record.issuedAt < 0 || record.issuedAt > now || record.issuedAt !== Number(row.updated_ms) ||
            !Number.isSafeInteger(record.expiresAt) || record.expiresAt !== record.issuedAt + policy.sessionTtlMs ||
            record.expiresAt <= now || !matches(record, profile)) {
          invalid.push(row.document_id)
          continue
        }
        valid.push({ ...record, identity: profile.identity })
      }
      await this.discard(tx, invalid)
      return valid
    })
  }

  save(record: StoredConsoleSession, guard: () => void) {
    return this.db.transaction(async tx => {
      await this.tasks.lockDirectory(tx)
      guard()
      const userId = record.identity.userId
      const profile = (await this.profiles(tx, [userId])).get(userId)
      if (!matches(record, profile)) throw new AgentConsoleError('conflict')
      const evicted = await this.trim(tx, maxConsoleSessions - 1, record.issuedAt - record.sessionTtlMs)
      await tx.execute('INSERT INTO platform_documents (tenant_id,owner_user_id,actor_user_id,document_kind,document_id,revision_no,payload_json,updated_ms) ' +
        "VALUES (?,?,?,'console_session',?,1,?,?)", [...this.keys, userId, record.sidHash,
          JSON.stringify({ ...record, agentId:this.auth.agentId }), record.issuedAt])
      guard()
      return evicted
    })
  }

  remove(sidHash: string) {
    return this.db.transaction(async tx => {
      await this.tasks.lockDirectory(tx)
      await this.discard(tx, [sidHash])
    })
  }
}
