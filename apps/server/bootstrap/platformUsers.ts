import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import { AgentConsoleError, type ConsoleIdentity } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import { PlatformAuthority, ScopedDocuments, capabilities, defaultCapabilities, devicePermissions, revokeConsoleSessions } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { PlatformConsoleSessions } from './platformConsoleSessions.js'
import { BusinessTaskAccess } from '../../../packages/core/storage-sql/tasks/infrastructure/businessTaskAccess.js'
import { newConsoleCredential, type ConsoleCredential } from './standaloneAgentConsoleAuth.js'

type Invite = { expiresMs:number; issuedBy:string; generation:number; consumedMs:number }
type UserRow = { user_id:string; user_role:string; policy_revision:number; grant_generation:number; disabled_ms:number }
const partition = 'tenant_id=? AND owner_user_id=?'
const denied = ():never=>{ throw new AgentConsoleError('forbidden') }
const invalid = ():never=>{ throw new AgentConsoleError('invalid_request') }
const conflict = ():never=>{ throw new AgentConsoleError('conflict') }
const hash = (text:string)=>createHash('sha256').update(text).digest('hex')
const binding = (name:string)=>'console:'+name.toLowerCase()
function selection(value:unknown, allowed:readonly string[]) {
  if (!Array.isArray(value) || value.length>allowed.length || value.some(v=>typeof v!=='string'||!allowed.includes(v))) return invalid()
  return allowed.filter(p=>value.includes(p))
}

export class PlatformUsers {
  private readonly docs:ScopedDocuments
  readonly taskAccess:BusinessTaskAccess
  readonly sessions:PlatformConsoleSessions
  readonly keys:readonly [string,string]
  private readonly listeners = new Set<(userId:string, inactive?:boolean)=>void>()
  constructor(private db:SqlDatabase, readonly auth:PlatformAuthority, private readonly resources:()=>string[]) {
    const {tenantId,ownerUserId}=auth.rootScope
    this.keys=[tenantId,ownerUserId]
    this.docs=new ScopedDocuments(db,auth.rootScope)
    this.taskAccess=new BusinessTaskAccess(db,auth,userId=>this.changed(userId))
    this.sessions=new PlatformConsoleSessions(db,auth,this.taskAccess)
  }
  subscribe(listener:(userId:string, inactive?:boolean)=>void) {
    this.listeners.add(listener)
    return ()=>this.listeners.delete(listener)
  }
  private changed(userId:string,inactive=false) { for (const listener of this.listeners) listener(userId,inactive) }
  private async lock(tx:SqlExecutor) {
    if (!await tx.one('SELECT user_id FROM platform_users WHERE '+partition+' AND user_id=?'+tx.forUpdate,
      [...this.keys,this.keys[1]])) return denied()
  }
  private rows(tx:SqlExecutor) {
    return tx.query<UserRow>('SELECT u.user_id,u.user_role,u.policy_revision,u.grant_generation,b.disabled_ms FROM platform_users u '+
      'JOIN identity_bindings b ON b.tenant_id=u.tenant_id AND b.owner_user_id=u.owner_user_id AND b.user_id=u.user_id '+
      "WHERE u.tenant_id=? AND u.owner_user_id=? AND b.binding_kind='console' ORDER BY u.user_id",this.keys)
  }
  async initialized() { return !!await this.docs.read('console_directory','imported') }
  async initialize(legacy:readonly ConsoleCredential[]) {
    if (legacy.length>1) throw new Error('Expected exactly one legacy console owner')
    await this.db.transaction(async tx=>{
      await this.lock(tx)
      if (await this.docs.read('console_directory','imported',tx)) return
      if ((await this.rows(tx)).length) return conflict()
      if (legacy[0]) await this.insert(tx,legacy[0],this.keys[1],true)
      await this.docs.save('console_directory','imported',{version:1,source:legacy.length?'legacy':'new'},0,tx)
    })
  }
  async hasUsers() {
    if (await this.db.one("SELECT 1 FROM identity_bindings WHERE "+partition+" AND binding_kind='console' LIMIT 1",this.keys)) return true
    // A broken binding must never re-open first-time setup.
    if (await this.docs.read('console_credential',this.keys[1])) throw new Error('Console owner binding is missing')
    return false
  }
  async credential(name:string):Promise<{userId:string;revision:number;credential:ConsoleCredential}|undefined> {
    const row=await this.db.one<{user_id:string}>("SELECT user_id FROM identity_bindings WHERE "+partition+
      " AND binding_kind='console' AND binding_id=? AND disabled_ms=0",[...this.keys,binding(name)])
    if (!row) return
    const doc=await this.docs.read<ConsoleCredential>('console_credential',row.user_id)
    if (!doc || binding(doc.value.username)!==binding(name)) return
    return {userId:row.user_id,revision:doc.revision,credential:doc.value}
  }
  async identity(userId:string,revision?:number):Promise<ConsoleIdentity> {
    const actor=await this.auth.forUser(userId).authenticatedOwner('console','directory',new AbortController().signal)
    if (revision!==undefined && (await this.docs.read('console_credential',userId))?.revision!==revision) return conflict()
    return {tenantId:this.keys[0],userId,role:actor.role,capabilities:actor.capabilities??[],
      policyRevision:actor.policyRevision,grantGeneration:actor.grantGeneration,taskPermissions:await this.taskAccess.taskPermissions(userId)}
  }
  private async insert(tx:SqlExecutor,user:ConsoleCredential,actorId:string,first=false) {
    await this.taskAccess.initialize(tx)
    const key=binding(user.username)
    if (await tx.one('SELECT 1 FROM identity_bindings WHERE '+partition+' AND binding_id=?',[...this.keys,key])) return conflict()
    const userId=first?this.keys[1]:'u-'+randomUUID()
    if (!first) {
      for (const owner of [this.keys[1],userId]) await tx.execute(
        'INSERT INTO platform_users (tenant_id,owner_user_id,actor_user_id,user_id,user_role,policy_revision,grant_generation) VALUES (?,?,?,?,?,1,1)',
        [this.keys[0],owner,actorId,userId,'member'])
      await this.grant(tx,userId,actorId,defaultCapabilities)
    }
    await tx.execute('INSERT INTO identity_bindings (tenant_id,owner_user_id,actor_user_id,binding_id,user_id,binding_kind,disabled_ms) VALUES (?,?,?,?,?,?,0)',
      [...this.keys,actorId,key,userId,'console'])
    await this.docs.save('console_credential',userId,user,0,tx)
    await this.docs.save('user_profile',userId,{username:user.username},0,tx)
    await this.taskAccess.bindDefault(tx,userId,actorId,first)
    return userId
  }
  private async grant(tx:SqlExecutor,userId:string,actorId:string,allowed:readonly string[]) {
    const grantId='caps:'+userId
    await tx.execute('DELETE FROM collaborator_grants WHERE '+partition+' AND grant_id=?',[...this.keys,grantId])
    await tx.execute('INSERT INTO collaborator_grants (tenant_id,owner_user_id,actor_user_id,grant_id,user_id,permissions_json,expires_ms,revoked_ms) VALUES (?,?,?,?,?,?,0,0)',
      [...this.keys,actorId,grantId,userId,JSON.stringify(allowed)])
  }
  async register(user:ConsoleCredential,guard:()=>void,code?:string) {
    const userId=await this.db.transaction(async tx=>{
      await this.lock(tx)
      const rows=await this.rows(tx)
      let issuer=this.keys[1]
      if (code===undefined) {
        if (rows.length || await this.docs.read('console_credential',this.keys[1],tx)) return conflict()
      } else {
        if (!/^[A-Za-z0-9_-]{43}$/u.test(code)) return denied()
        const key=hash(code)
        const invite=await this.docs.read<Invite>('user_invite',key,tx)
        if (!invite || invite.value.consumedMs || invite.value.expiresMs<=Date.now() ||
          !rows.some(r=>r.user_id===invite.value.issuedBy && r.user_role==='owner' && !Number(r.disabled_ms) &&
            Number(r.grant_generation)===invite.value.generation)) return denied()
        issuer=invite.value.issuedBy
        await this.docs.save('user_invite',key,{...invite.value,consumedMs:Date.now()},invite.revision,tx)
      }
      const result=await this.insert(tx,user,issuer,code===undefined)
      guard()
      return result
    })
    return this.identity(userId,1)
  }
  private async bump(tx:SqlExecutor,userId:string,actorId:string) {
    if (await tx.execute('UPDATE platform_users SET actor_user_id=?,policy_revision=policy_revision+1,grant_generation=grant_generation+1 WHERE '+
      partition+' AND user_id=?',[actorId,...this.keys,userId])!==1) return conflict()
    await revokeConsoleSessions(tx,this.auth.rootScope,userId)
  }
  async password(identity:ConsoleIdentity,credential:ConsoleCredential,revision:number,guard:()=>void) {
    await this.db.transaction(async tx=>{
      await this.lock(tx)
      const row=(await this.rows(tx)).find(r=>r.user_id===identity.userId)
      if (identity.tenantId!==this.keys[0] || !row || Number(row.disabled_ms) || Number(row.policy_revision)!==identity.policyRevision ||
          row.user_role!==identity.role || Number(row.grant_generation)!==identity.grantGeneration) return denied()
      await this.docs.save('console_credential',identity.userId,credential,revision,tx)
      await this.bump(tx,identity.userId,identity.userId)
      guard()
    })
    this.changed(identity.userId)
  }
  async list(actor:AuthorizationContext) {
    if (actor.role!=='owner'||actor.source!=='console') return denied()
    return this.db.transaction(async tx=>{
      await this.lock(tx)
      await this.auth.forUser(actor.actorUserId).assertCurrent(tx,actor)
      const users=[]
      for (const row of await this.rows(tx)) {
        const id=row.user_id
        const profile=await this.docs.read<{username:string}>('user_profile',id,tx)
        const grant=await tx.one<{permissions_json:string;revoked_ms:number;expires_ms:number}>(
          'SELECT permissions_json,revoked_ms,expires_ms FROM collaborator_grants WHERE '+partition+' AND grant_id=?',[...this.keys,'caps:'+id])
        const acl=await tx.query<{resource_id:string;permissions_json:string}>('SELECT resource_id,permissions_json FROM resource_acl WHERE '+
          partition+" AND resource_kind='device' AND user_id=?",[...this.keys,id])
        users.push({userId:id,username:profile?.value.username,role:row.user_role,disabled:!!Number(row.disabled_ms),
          revision:Number(row.policy_revision),roleIds:await this.taskAccess.roleIds(id,tx),capabilities:!grant?defaultCapabilities:Number(grant.revoked_ms) ||
          (Number(grant.expires_ms)>0 && Number(grant.expires_ms)<=Date.now())?[]:JSON.parse(grant.permissions_json),
          deviceAcl:Object.fromEntries(acl.map(item=>[item.resource_id,JSON.parse(item.permissions_json)]))})
      }
      return {tenantId:this.keys[0],rootUserId:this.keys[1],users,devices:this.resources()}
    })
  }
  private async delete(tx:SqlExecutor,actor:AuthorizationContext,userId:string,rows:UserRow[]) {
    await tx.one('SELECT user_id FROM platform_users WHERE '+partition+' AND user_id=?'+tx.forUpdate,[...this.keys,userId])
    if (await tx.one('SELECT 1 FROM platform_tasks WHERE '+partition+' AND submitter_user_id=? LIMIT 1'+tx.forUpdate,[...this.keys,userId])) {
      throw new AgentConsoleError('user_has_tasks')
    }
    if (await tx.one('SELECT 1 FROM platform_external_clients WHERE '+partition+' AND default_submitter_user_id=? LIMIT 1'+tx.forUpdate,[...this.keys,userId])) {
      throw new AgentConsoleError('user_is_submitter')
    }
    if (userId===this.keys[1] || userId===actor.actorUserId ||
        !rows.some(row=>row.user_id!==userId && row.user_role==='owner' && !Number(row.disabled_ms))) return conflict()

    const scope=[this.keys[0],userId]
    const has = (table:string, condition='') => tx.one(
      'SELECT 1 FROM '+table+' WHERE '+partition+condition+' LIMIT 1'+tx.forUpdate,scope)
    if (await has('workflow_runs'," AND state_code IN ('RUNNING','PAUSED')") ||
        await has('sql_exec_runs'," AND execution_state IN ('queued','running','unknown')") ||
        await has('sql_exec_write_locks') ||
        await has('p3_memory_commitments'," AND record_state IN ('pending','awaiting_approval','claimed','executing','unknown')")) {
      throw new AgentConsoleError('user_has_unresolved_work')
    }
    const stopped = await tx.query<{run_json:string}>(
      "SELECT run_json FROM workflow_runs WHERE "+partition+" AND state_code='STOPPED'"+
      ' AND (run_json LIKE ? OR run_json LIKE ?)'+tx.forUpdate,
      [...scope,'%"state":"RUNNING"%','%"state":"UNKNOWN"%'])
    if (stopped.some(({run_json}) => (JSON.parse(run_json) as WorkflowRun).steps.some(
      step => step.state==='RUNNING' || step.state==='UNKNOWN'))) {
      throw new AgentConsoleError('user_has_unresolved_work')
    }

    await revokeConsoleSessions(tx,this.auth.rootScope,userId)
    for (const ownerId of [this.keys[1],userId]) {
      const keys=[this.keys[0],ownerId,userId]
      await tx.execute('DELETE FROM platform_user_roles WHERE '+partition+' AND user_id=?',keys)
      await tx.execute('DELETE FROM identity_bindings WHERE '+partition+' AND user_id=?',keys)
      await tx.execute('DELETE FROM collaborator_grants WHERE '+partition+' AND user_id=?',keys)
      await tx.execute('DELETE FROM resource_acl WHERE '+partition+' AND user_id=?',keys)
      await tx.execute("DELETE FROM platform_documents WHERE "+partition+" AND document_id=? AND document_kind IN ('console_credential','user_profile')",keys)
    }
    await tx.execute('DELETE FROM resource_acl WHERE '+partition+" AND resource_kind='device' AND resource_id IN (SELECT device_id FROM platform_devices WHERE "+partition+')',
      [...this.keys,this.keys[0],userId])
    await tx.execute('DELETE FROM platform_devices WHERE '+partition,[this.keys[0],userId])
    await tx.execute('DELETE FROM platform_users WHERE tenant_id=? AND user_id=? AND (owner_user_id=? OR owner_user_id=?)',
      [this.keys[0],userId,this.keys[1],userId])
  }

  async manage(actor:AuthorizationContext,input:unknown,guard:()=>void) {
    if (actor.role!=='owner'||actor.source!=='console') return denied()
    if (!input||typeof input!=='object'||Array.isArray(input)) return invalid()
    const body=input as Record<string,unknown>
    const only=(...keys:string[])=>{if (Object.keys(body).some(key=>key!=='action'&&!keys.includes(key))) return invalid()}
    const {action,userId,expectedRevision}=body
    const created=action==='create'?await newConsoleCredential(body.username,body.password):undefined
    const reset=action==='reset'?await newConsoleCredential('reset',body.password):undefined
    const code=randomBytes(32).toString('base64url')
    const result=await this.db.transaction(async tx=>{
      await this.lock(tx)
      await this.auth.forUser(actor.actorUserId).assertCurrent(tx,actor)
      guard()
      if (action==='invite') {
        only()
        const expiresMs=Date.now()+86400000
        await this.docs.save('user_invite',hash(code),{expiresMs,issuedBy:actor.actorUserId,generation:actor.grantGeneration,consumedMs:0},0,tx)
        return {code,expiresMs}
      }
      if (created) {
        only('username','password')
        return {userId:await this.insert(tx,created,actor.actorUserId)}
      }
      if (typeof userId!=='string'||!Number.isSafeInteger(expectedRevision)) return invalid()
      const rows=await this.rows(tx)
      const row=rows.find(r=>r.user_id===userId)
      if (!row) throw new AgentConsoleError('not_found')
      if (Number(row.policy_revision)!==expectedRevision) return conflict()
      if (action==='delete') {
        only('userId','expectedRevision')
        await this.delete(tx,actor,userId,rows)
        guard()
        return {ok:true}
      }
      if (reset) {
        only('userId','expectedRevision','password')
        const old=await this.docs.read<ConsoleCredential>('console_credential',userId,tx)
        if (!old) return conflict()
        await this.docs.save('console_credential',userId,{...old.value,salt:reset.salt,hash:reset.hash,updatedAt:reset.createdAt},old.revision,tx)
      } else if (action==='update') {
        only('userId','expectedRevision','role','disabled','capabilities','deviceAcl','roleIds')
        const {role,disabled,deviceAcl}=body
        if ((role!=='owner'&&role!=='member')||typeof disabled!=='boolean'||!deviceAcl||typeof deviceAcl!=='object'||Array.isArray(deviceAcl)) return invalid()
        if ((disabled||role!=='owner') && !rows.some(r=>r.user_id!==userId&&r.user_role==='owner'&&!Number(r.disabled_ms))) return conflict()
        if (body.roleIds!==undefined) await this.taskAccess.replaceUserRoles(tx,actor.actorUserId,userId,body.roleIds,['*'])
        else if (row.user_role==='owner' && role==='member') {
          // The migration's compatibility role must not preserve legacy owner power after demotion.
          const roleIds=(await this.taskAccess.roleIds(userId,tx)).filter(id=>id!=='builtin:admin')
          if (!roleIds.length) roleIds.push('builtin:member')
          await this.taskAccess.replaceUserRoles(tx,actor.actorUserId,userId,roleIds,['*'])
        }
        for (const ownerId of new Set([this.keys[1],userId])) {
          await tx.execute('UPDATE platform_users SET user_role=? WHERE tenant_id=? AND owner_user_id=? AND user_id=?',
            [role,this.keys[0],ownerId,userId])
        }
        await tx.execute("UPDATE identity_bindings SET disabled_ms=? WHERE "+partition+" AND user_id=? AND binding_kind='console'",
          [disabled?Date.now():0,...this.keys,userId])
        await this.grant(tx,userId,actor.actorUserId,selection(body.capabilities,capabilities))
        await tx.execute("DELETE FROM resource_acl WHERE "+partition+" AND user_id=? AND resource_kind='device'",[...this.keys,userId])
        for (const [deviceId,requested] of Object.entries(deviceAcl)) {
          const allowed=selection(requested,devicePermissions)
          if (!allowed.length) continue
          if (!this.resources().includes(deviceId)) return invalid()
          await tx.execute('INSERT INTO resource_acl (tenant_id,owner_user_id,actor_user_id,resource_kind,resource_id,user_id,permissions_json,revision_no) VALUES (?,?,?,?,?,?,?,?)',
            [...this.keys,actor.actorUserId,'device',deviceId,userId,JSON.stringify(allowed),Number(expectedRevision)+1])
        }
      } else return invalid()
      await this.bump(tx,userId,actor.actorUserId)
      guard()
      return {ok:true}
    })
    if ('ok' in result && typeof userId==='string') this.changed(userId,action==='delete' || body.disabled===true)
    return result
  }
}
