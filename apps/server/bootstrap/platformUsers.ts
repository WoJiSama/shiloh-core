import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import { AgentConsoleError, type ConsoleIdentity } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import { PlatformAuthority, ScopedDocuments, capabilities, defaultCapabilities, devicePermissions } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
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
  readonly keys:readonly [string,string]
  private readonly listeners = new Set<(userId:string)=>void>()
  constructor(private db:SqlDatabase, readonly auth:PlatformAuthority, private readonly resources:()=>string[]) {
    const {tenantId,ownerUserId}=auth.rootScope
    this.keys=[tenantId,ownerUserId]
    this.docs=new ScopedDocuments(db,auth.rootScope)
  }
  subscribe(listener:(userId:string)=>void) {
    this.listeners.add(listener)
    return ()=>this.listeners.delete(listener)
  }
  private changed(userId:string) { for (const listener of this.listeners) listener(userId) }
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
      policyRevision:actor.policyRevision,grantGeneration:actor.grantGeneration}
  }
  private async insert(tx:SqlExecutor,user:ConsoleCredential,actorId:string,first=false) {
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
  }
  async password(identity:ConsoleIdentity,credential:ConsoleCredential,revision:number,guard:()=>void) {
    await this.db.transaction(async tx=>{
      await this.lock(tx)
      const row=(await this.rows(tx)).find(r=>r.user_id===identity.userId)
      if (identity.tenantId!==this.keys[0] || !row || Number(row.disabled_ms) || Number(row.policy_revision)!==identity.policyRevision) return denied()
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
          revision:Number(row.policy_revision),capabilities:!grant?defaultCapabilities:Number(grant.revoked_ms) ||
          (Number(grant.expires_ms)>0 && Number(grant.expires_ms)<=Date.now())?[]:JSON.parse(grant.permissions_json),
          deviceAcl:Object.fromEntries(acl.map(item=>[item.resource_id,JSON.parse(item.permissions_json)]))})
      }
      return {tenantId:this.keys[0],users,devices:this.resources()}
    })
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
      if (reset) {
        only('userId','expectedRevision','password')
        const old=await this.docs.read<ConsoleCredential>('console_credential',userId,tx)
        if (!old) return conflict()
        await this.docs.save('console_credential',userId,{...old.value,salt:reset.salt,hash:reset.hash,updatedAt:reset.createdAt},old.revision,tx)
      } else if (action==='update') {
        only('userId','expectedRevision','role','disabled','capabilities','deviceAcl')
        const {role,disabled,deviceAcl}=body
        if ((role!=='owner'&&role!=='member')||typeof disabled!=='boolean'||!deviceAcl||typeof deviceAcl!=='object'||Array.isArray(deviceAcl)) return invalid()
        if ((disabled||role!=='owner') && !rows.some(r=>r.user_id!==userId&&r.user_role==='owner'&&!Number(r.disabled_ms))) return conflict()
        await tx.execute('UPDATE platform_users SET user_role=? WHERE '+partition+' AND user_id=?',[role,...this.keys,userId])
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
    if ('ok' in result && typeof userId==='string') this.changed(userId)
    return result
  }
}
