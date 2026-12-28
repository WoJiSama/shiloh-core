import { createHash, createPrivateKey, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { Capability, DeviceNode } from '../../../packages/core/contracts/deviceProtocolV2.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import type { ExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { type createDeviceEnrollment } from './deviceEnrollment.js'
import { validateSshTarget, pinnedSsh, type SshTransport, type SshOperation } from './pinnedSsh.js'
import { loadHeadlessRelease } from './headlessRelease.js'
import { safeRepositoryText } from './repositoryGit.js'
import { sshVault } from './sshVault.js'

type Options = {
  db:DatabaseSync
  directory:string
  identity:PlatformIdentity
  enrollment:ReturnType<typeof createDeviceEnrollment>
  executions:ExecutionStore
  negotiated(id:string):readonly Capability[]
  signal:AbortSignal
  env:Readonly<Record<string,string|undefined>>
  allowsText(text:string):boolean
  now():number
  transport?:SshTransport
}
type NodeRow = {
  id:string; name:string; fingerprint:string; binding:string; state:string; invite:string|null
}
type Intent = Exclude<SshOperation,{kind:'install'}> | {kind:'upgrade';sha256:string;origin:string}
type Pending = {taskId:string;approvalId:string;expiresAt:number;intent:Intent}
type Uncertain = {taskId:string;executionId:string;operation:string;path:string|null;digest:string|null}
const sshCapabilities:Capability[] = ['exec','sftp_file_read','sftp_file_write','repo_diff'].map(id=>({id,riskTier:'L2_CONFIRM_REQUIRED'}))
const fail = (code:ConstructorParameters<typeof AgentConsoleError>[0]='invalid_request'):never=>{ throw new AgentConsoleError(code) }
const digest=(input:string|Buffer)=>createHash('sha256').update(input).digest('hex')
function exact(value:Record<string,unknown>,...fields:string[]) {
  if (Object.keys(value).length!==fields.length || fields.some(f=>!Object.hasOwn(value,f))) fail()
}
function validKey(key:Buffer) {
  if (!key.length || key.length>32768) return false
  const prefix=key.subarray(0,40).toString('ascii')
  if (prefix.startsWith('-----BEGIN PRIVATE KEY-----')) {
    try { return createPrivateKey(key).asymmetricKeyType==='ed25519' } catch { return false }
  }
  const pem=/^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([a-zA-Z0-9+/=\r\n]+)\r?\n-----END OPENSSH PRIVATE KEY-----\s*$/.exec(key.toString('utf8'))
  if (!pem) return false
  const bytes=Buffer.from(pem[1]!,'base64')
  try {
    const magic=Buffer.from('openssh-key-v1\0')
    if (!bytes.subarray(0,magic.length).equals(magic)) return false
    let offset=magic.length
    const u32=()=>{const n=bytes.readUInt32BE(offset);offset+=4;return n}
    const part=()=>{const n=u32();offset+=n;if(offset>bytes.length)throw new Error();return bytes.subarray(offset-n,offset)}
    if (part().toString()!=='none'||part().toString()!=='none'||part().length||u32()!==1) return false
    const pub=part()
    return pub.length===51 && pub.toString('ascii',4,15)==='ssh-ed25519' && part().length>=128 && offset===bytes.length
  } catch { return false } finally { bytes.fill(0) }
}
export function createStandaloneDeviceNodes(options:Options) {
  const {db,identity,now,enrollment,executions,env,signal,allowsText}=options
  const {tenantId,ownerUserId,agentId,principalId}=identity
  const scope={tenantId,ownerUserId}, ids=[tenantId,ownerUserId] as const
  const vault=sshVault(options.directory,env.SHILOH_SSH_VAULT_KEY_FILE)
  const transport=options.transport??pinnedSsh
  const pending=new Map<string,Pending>()
  const running=new Map<string,AbortController>()
  const active=new Set<Promise<unknown>>()
  const ready=()=>!!(options.transport||process.platform==='linux') && vault.ready()
  const live=()=>!signal.aborted && !db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''")
    .get(agentId,principalId,ownerUserId)
  function rows() {
    return db.prepare(`SELECT device_id id,name,fingerprint,binding,state,invitation_id invite FROM ssh_nodes
      WHERE tenant_id=? AND owner_user_id=? AND agent_id=? AND principal_id=? AND state!='retired'`)
      .all(...ids,agentId,principalId) as unknown as NodeRow[]
  }
  function audit(id:string,actor:string,action:string) {
    db.prepare('INSERT INTO ssh_audit VALUES (?,?,?,?)').run(id,digest(actor),action,now())
  }
  function uncertain(id:string) {
    return db.prepare(`SELECT t.task_id taskId,e.execution_id executionId,o.operation,o.path,o.digest
      FROM ssh_operations o JOIN execution_tasks t ON t.task_id=o.task_id AND t.device_id=o.device_id
      JOIN executions e ON e.tenant_id=t.tenant_id AND e.owner_user_id=t.owner_user_id AND e.task_id=t.task_id
      WHERE t.tenant_id=? AND t.owner_user_id=? AND t.device_id=? AND e.status='unknown' LIMIT 1`)
      .get(...ids,id) as unknown as Uncertain|undefined
  }
  function upgrade(row:NodeRow) {
    if (!row.invite) return 'idle'
    const link=db.prepare(`SELECT i.expires_at,d.status FROM device_invitations i LEFT JOIN enrolled_devices d
      ON d.invitation_id=i.id AND d.tenant_id=i.tenant_id AND d.owner_user_id=i.owner_user_id AND d.device_id=?
      WHERE i.id=? AND i.tenant_id=? AND i.owner_user_id=? AND i.kind='HostAgent' AND i.preauthorized=1`).get(row.id,row.invite,...ids)
    if (!link) return 'revoked'
    if (link.status==null) return Number(link.expires_at)<=now()?'expired':'pending'
    if (link.status!=='approved') return 'revoked'
    const caps=options.negotiated(row.id)
    return caps.length===2 && ['device.status','task.receipt'].every(id=>caps.some(c=>c.id===id && c.riskTier==='L0_READ'))?'online':'pending'
  }
  function expire() {
    for(const [id,entry] of pending) if(entry.expiresAt<=now() ||
        executions.getApproval({...scope,approvalId:entry.approvalId})?.status!=='pending'){
      executions.cancelTask({...scope,taskId:entry.taskId,now:now()})
      pending.delete(id)
    }
  }
  function origin() {
    const url=enrollment.upgradeOrigin()
    if (!url || !url.startsWith('https:') && !options.transport) return fail('unavailable')
    return url
  }
  function list() {
    expire()
    const ssh=rows().filter(row=>row.state==='active')
    const nodes:(DeviceNode & {online:boolean;status:string})[]=enrollment.list().devices
      .filter(d=>!ssh.some(n=>n.id===d.deviceId)).map(d=>({
        deviceId:d.deviceId,name:d.name,transport:d.kind==='Desktop'?'desktop-tauri':'headless-daemon',
        platform:d.platform,status:d.status,online:d.online,capabilities:d.online?options.negotiated(d.deviceId):[],
      }))
    for (const row of ssh) {
      const {id}=row, item=pending.get(id), op=item?.intent, u=uncertain(id), state=upgrade(row)
      const view={
        deviceId:id, name:row.name,platform:'linux',transport:'ssh' as const,online:false,
        status:running.has(id)?'running':u?'unknown':'on_demand',capabilities:sshCapabilities,
        fingerprint:row.fingerprint,upgrade:state,
        ...item && op?{pending:{taskId:item.taskId,approvalId:item.approvalId,operation:op.kind,expiresAt:item.expiresAt,
          ...'path' in op?{path:op.path}:{},...op.kind==='sftp_file_write'?{contentSha256:digest(op.content)}:{},
          ...op.kind==='upgrade'?{artifactSha256:op.sha256}:{}}}:{},
        ...u?{unknown:{taskId:u.taskId,executionId:u.executionId,operation:u.operation}}:{},
      }
      nodes.push(view)
    }
    let upgradeReady=false
    if(ready() && env.SHILOH_HEADLESS_RELEASE_DIR) {
      try { origin();loadHeadlessRelease(env);upgradeReady=true } catch { /* unsigned and unavailable are both closed */ }
    }
    return {nodes,sshReady:ready(),upgradeReady}
  }
  function add(body:Record<string,unknown>,actor:string) {
    exact(body,'action','name','target','privateKey','confirmed')
    const {name,privateKey}=body
    if (!ready()) return fail('unavailable')
    if (body.confirmed!==true || typeof name!=='string' || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) ||
        !name.trim() || !allowsText(name) || typeof privateKey!=='string' || rows().length>=128) return fail()
    let target
    try {target=validateSshTarget(body.target)} catch {return fail()}
    const id='ssh-'+randomUUID(), key=Buffer.from(privateKey)
    const binding=digest(JSON.stringify([tenantId,ownerUserId,agentId,principalId,id,target]))
    try {
      if(!validKey(key)) return fail()
      // Reserve the erasure tombstone first. A crash before activation cannot leave an untracked key.
      db.prepare("INSERT INTO ssh_nodes VALUES (?,?,?,?,?,?,?,?,NULL,'erasing',?)")
        .run(id,...ids,agentId,principalId,name.trim(),target.fingerprint,binding,now())
      try {
        vault.store(id,binding,target,key)
        runSqliteTransaction(db,()=>{
          db.prepare("UPDATE ssh_nodes SET state='active' WHERE device_id=?").run(id)
          audit(id,actor,'registered')
        })
      } catch { purgePending(); return fail('unavailable') }
    } finally {key.fill(0)}
    return {status:'registered',deviceId:id}
  }
  function purgePending() {
    for(const row of rows().filter(r=>r.state==='erasing')){
      pending.delete(row.id)
      running.get(row.id)?.abort()
      if (running.has(row.id)) continue
      vault.erase(row.id)
      runSqliteTransaction(db,()=>{
        db.prepare("UPDATE ssh_nodes SET state='retired',name='',invitation_id=NULL WHERE device_id=?").run(row.id)
        db.prepare('UPDATE ssh_operations SET path=NULL WHERE device_id=?').run(row.id)
        audit(row.id,principalId,'key_erased')
      })
    }
  }
  purgePending()
  function intent(body:Record<string,unknown>):Intent {
    const operation=body.operation
    exact(body,'action','operation','deviceId',...operation==='sftp_file_write'?['path','content']:operation==='sftp_file_read'?['path']:[])
    if(operation==='upgrade') return {kind:'upgrade',origin:origin(),sha256:loadHeadlessRelease(env).sha256}
    if(operation==='exec'||operation==='repo_diff')return {kind:operation}
    const {path,content}=body
    if(typeof path!=='string'||path.length>240||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,79}){0,11}$/u.test(path) ||
      /(?:^|\/)(?:credentials?|id_(?:ed25519|rsa)|secrets?|passwd|auth|tokens?)(?:\.|\/|$)|\.(?:pem|key|p12|pfx|kdbx|sqlite|db)$/iu.test(path) ||
      !allowsText(path))return fail()
    if(operation==='sftp_file_read')return {kind:operation,path}
    if(operation!=='sftp_file_write' || typeof content!=='string' || Buffer.byteLength(content)>8192 ||
      !allowsText(content)||!safeRepositoryText(content)||content.includes('\0'))return fail()
    return {kind:operation,path,content}
  }
  const subject=(row:NodeRow,op:Intent)=>'ssh-l2:'+digest(JSON.stringify([row.binding,op]))
  function request(row:NodeRow,body:Record<string,unknown>,actor:string) {
    if(pending.has(row.id)||uncertain(row.id)||!['idle','expired','revoked'].includes(upgrade(row)))return fail('conflict')
    const op=intent(body),at=now(),taskId=randomUUID(),approvalId=randomUUID(),expiresAt=at+300000
    if (op.kind==='upgrade' && upgrade(row)==='revoked') return fail('conflict')
    executions.createTask({...identity,deviceId:row.id,taskId,workspaceId:'shiloh-workspace',correlationId:taskId,
      policyVersion:'ssh-owner-l2-v1',subject:subject(row,op),budgetUnits:1,maxAttempts:1,now:at,deadlineMs:expiresAt},()=>{
      db.prepare('INSERT INTO ssh_operations VALUES (?,?,?,?,?,?,?)').run(taskId,row.id,op.kind,approvalId,'path' in op?op.path:null,
        op.kind==='sftp_file_write'?digest(op.content):op.kind==='upgrade'?op.sha256:null,expiresAt)
      audit(row.id,actor,'requested:'+op.kind)
    })
    executions.requestApproval({...scope,taskId,approvalId,expectedAttempt:1,now:at})
    pending.set(row.id,{taskId,approvalId,expiresAt,intent:op})
    return {status:'pending'}
  }
  async function action(body:Record<string,unknown>,ctx:AgentConsoleContext) {
    ctx.ensureCurrent()
    if(!live())return fail('forbidden')
    const actor=ctx.principal.id
    expire()
    if(body.action==='add')return add(body,actor)
    const row=rows().find(n=>n.id===body.deviceId && n.state==='active')
    if(!row || running.has(row.id))return fail('conflict')
    const id=row.id
    if(body.action==='retire-unknown'){
      exact(body,'action','deviceId','executionId')
      const frozen=uncertain(id)
      if(!frozen || body.executionId!==frozen.executionId || pending.has(id))return fail('conflict')
      if(row.invite) enrollment.revokeUpgrade(id)
      runSqliteTransaction(db,()=>{
        ctx.ensureCurrent()
        if(row.invite) db.prepare('UPDATE device_invitations SET secret_hash=NULL,expires_at=? WHERE id=?').run(now(),row.invite)
        db.prepare("UPDATE ssh_nodes SET state='erasing' WHERE device_id=?").run(id)
        audit(id,actor,'retire_unknown')
      })
      purgePending()
      return {status:'retired'}
    }
    if(body.action==='erase'){
      exact(body,'action','deviceId')
      const state=upgrade(row)
      if (pending.has(id)||uncertain(id)||state==='pending')return fail('conflict')
      runSqliteTransaction(db,()=>{
        ctx.ensureCurrent()
        if(upgrade(row)!==state)return fail('conflict')
        db.prepare("UPDATE ssh_nodes SET state='erasing' WHERE device_id=?").run(id)
        if(row.invite)db.prepare('UPDATE device_invitations SET secret_hash=NULL WHERE id=?').run(row.invite)
        audit(id,actor,state==='online'?'handover':'retire')
      })
      purgePending()
      return {status:state==='online'?'headless-daemon':'retired'}
    }
    if(!ready())return fail('unavailable')
    if(body.action==='request')return request(row,body,actor)
    const controller=new AbortController()
    const abort=AbortSignal.any([controller.signal,signal,ctx.signal])
    function ensure(){
      ctx.ensureCurrent()
      if(abort.aborted || !live() || !rows().some(n=>n.id===id && n.state==='active' && n.binding===row!.binding)) return fail('forbidden')
    }
    async function invoke(op:SshOperation,timeout=90000) {
      const stop=AbortSignal.any([abort,AbortSignal.timeout(timeout)])
      return vault.use(id,row!.binding,async (target,key)=>{
        if(target.fingerprint!==row!.fingerprint ||
            digest(JSON.stringify([tenantId,ownerUserId,agentId,principalId,id,target]))!==row!.binding)return fail('forbidden')
        ensure()
        const answer=await transport(target,key,op,stop)
        ensure()
        if(stop.aborted)return {status:'unknown' as const}
        const out=answer.output
        if (answer.status!=='succeeded'||typeof out!=='string'||Buffer.byteLength(out)>8192||
          out.includes('PRIVATE KEY') || out.includes('\0') || !safeRepositoryText(out) || !allowsText(out) ||
          Buffer.from(out).includes(key))return {status:answer.status}
        return {status:answer.status,output:out}
      })
    }
    running.set(id,controller)
    try {
      const u=uncertain(id)
      if(body.action==='reconcile'){
        exact(body,'action','deviceId','taskId','executionId')
        if(!u || u.taskId!==body.taskId||u.executionId!==body.executionId)return fail('conflict')
        // A new diagnostic can never prove an earlier command ran. Only attest the bound end condition.
        let evidence:string|undefined
        if(u.operation==='upgrade' && upgrade(row)==='online')evidence=digest(JSON.stringify([id,row.invite,u.digest]))
        if(u.operation==='sftp_file_write' && u.path && u.digest){
          const observed=await invoke({kind:'sftp_file_read',path:u.path})
          if(observed.status==='succeeded' && observed.output!==undefined && digest(observed.output)===u.digest)evidence=u.digest
        }
        if(!evidence)return {status:'unknown'}
        ensure()
        executions.reconcile({...scope,executionId:u.executionId,source:'read_only',verifiedBy:digest(actor),
          now:now(),status:'succeeded',evidenceSha256:evidence})
        audit(id,actor,'reconciled')
        return {status:'succeeded'}
      }
      if(body.action==='status'){
        exact(body,'action','deviceId')
        audit(id,actor,'status')
        return await invoke({kind:'status'})
      }
      if(body.action!=='approve' && body.action!=='deny')return fail()
      exact(body,'action','deviceId','taskId','approvalId')
      const p=pending.get(id)
      if(u || !p || p.approvalId!==body.approvalId || p.taskId!==body.taskId || p.expiresAt<=now())return fail('conflict')
      const {intent:op,taskId,approvalId}=p
      if(body.action==='deny'){
        executions.cancelTask({...scope,taskId,now:now()})
        pending.delete(id)
        audit(id,actor,'denied')
        return {status:'denied'}
      }
      const task=executions.getTask({...scope,taskId})
      if(!task || task.subject!==subject(row,op) || task.deviceId!==id || task.agentId!==agentId ||
          task.principalId!==principalId || !['idle','expired','revoked'].includes(upgrade(row)))return fail('conflict')
      const release=op.kind==='upgrade'?loadHeadlessRelease(env):undefined
      if(op.kind==='upgrade' && (release?.sha256!==op.sha256 || origin()!==op.origin))return fail('conflict')
      ensure()
      const run=executions.approveAndDispatch({...scope,approvalId,executionId:randomUUID(),leaseExpiresAt:p.expiresAt,now:now()},()=>{
        audit(id,actor,'approved:'+op.kind)
      })
      pending.delete(id)
      const lease={...scope,deviceId:id,executionId:run.executionId,leaseGeneration:run.leaseGeneration}
      if(executions.startExecution({...lease,now:now()})!=='started')return fail('conflict')
      let result:Awaited<ReturnType<SshTransport>>={status:'failed'}
      try {
        let operation:SshOperation
        if(op.kind==='upgrade' && release){
          const invitation=runSqliteTransaction(db,()=>{
            const value=enrollment.issueUpgrade()
            db.prepare('UPDATE ssh_nodes SET invitation_id=? WHERE device_id=?').run(value.id,id)
            return value
          })
          operation={kind:'install',...release,bundle:invitation.bundle}
        } else if(op.kind!=='upgrade')operation=op
        else return fail('conflict')
        result=await invoke(operation,Math.max(1,Math.min(90000,p.expiresAt-now())))
        if(op.kind==='upgrade' && result.status==='succeeded') {
          // Preserve an uncertain installation across restart until the pinned invitation's WS identity is online.
          const updated=rows().find(n=>n.id===id)
          if (!updated || upgrade(updated)!=='online')result={status:'unknown'}
        }
      } catch { result={status:'unknown'} }
      const current=executions.getExecution(lease)
      if (current?.status!=='running' || now()>=p.expiresAt){
        executions.expireLeases({...scope,now:now()})
        return {status:'unknown'}
      }
      if(result.status==='failed' && op.kind==='upgrade') {
        db.prepare(`UPDATE device_invitations SET secret_hash=NULL,expires_at=?
          WHERE id=(SELECT invitation_id FROM ssh_nodes WHERE device_id=?) AND claimed_at IS NULL`).run(now(),id)
      }
      executions.acceptReceipt({...lease,status:result.status,now:now(),
        evidenceSha256:digest(JSON.stringify([task.subject,result.status,result.output??null]))},()=>{
        audit(id,actor,result.status)
      })
      return result
    } finally {running.delete(id);purgePending()}
  }
  const services:AgentConsoleService[]=AGENT_CONSOLE_SERVICES.filter(s=>s.operation.startsWith('nodes.')).map(s=>({
    ...s,...s.method==='POST'?{maxBodyBytes:65536}:{},
    async handle(req,ctx) {
      ctx.ensureCurrent()
      if(!live())return fail('forbidden')
      const promise=s.method==='GET'?Promise.resolve(list()):action(req.body as Record<string,unknown>,ctx)
      active.add(promise)
      try {
        const value=await promise
        ctx.ensureCurrent()
        return {kind:'json',value:JSON.parse(JSON.stringify(value)) as AgentConsoleJson}
      } catch(error) {
        if(error instanceof AgentConsoleError)throw error
        return fail('unavailable')
      } finally { active.delete(promise) }
    },
  }))
  return {services,purgePending,async idle(){await Promise.allSettled([...active])}}
}
