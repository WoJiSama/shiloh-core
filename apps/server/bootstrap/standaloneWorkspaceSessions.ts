import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'

type Owner = { tenantId:string; ownerUserId:string; agentId:string }
type Session = { personaId:string; sessionId:string; title:string; revision:number; focusDeviceId:string|null }
const invalid = ():never => { throw new AgentConsoleError('invalid_request') }
const denied = ():never => { throw new AgentConsoleError('forbidden') }
const conflict = ():never => { throw new AgentConsoleError('conflict') }

export function createWorkspaceSessions(db:DatabaseSync, owner:Owner, now:()=>number, allows:(s:string)=>boolean) {
  const ids = [owner.tenantId,owner.ownerUserId,owner.agentId]
  const scope = 'tenant_id=? AND owner_user_id=? AND agent_id=?'
  const sessions = 'SELECT persona_id AS personaId, session_id AS sessionId, title,revision,focus_device_id AS focusDeviceId FROM workspace_sessions WHERE '+scope
  const label = (value:unknown, max:number) => typeof value==='string' && value.trim() && value.length<=max &&
    !/[\p{Cc}\p{Cf}]/u.test(value) && allows(value) ? value.trim() : invalid()
  function role(id:unknown) {
    if (typeof id!=='string') return denied()
    const row = db.prepare('SELECT name FROM workspace_roles WHERE '+scope+' AND persona_id=?').get(...ids,id)
    if (!row) return denied()
    return {personaId:id,name:String(row.name)}
  }
  function bind(id:string, persona:unknown, revision?:unknown) {
    const row = db.prepare(sessions+' AND session_id=?').get(...ids,id) as Session | undefined
    if (!row) {
      if (id.startsWith('ws-') || persona!==undefined || revision!==undefined) return denied()
      return undefined
    }
    if (row.personaId!==persona) return denied()
    if (revision!==undefined && revision!==row.revision) return conflict()
    return row
  }
  function list() {
    return {
      roles:db.prepare('SELECT persona_id AS personaId,name FROM workspace_roles WHERE '+scope+' ORDER BY created_at').all(...ids),
      sessions:db.prepare(sessions+' ORDER BY created_at DESC').all(...ids),
      devices:db.prepare("SELECT device_id AS deviceId FROM enrolled_devices WHERE tenant_id=? AND owner_user_id=? AND status='approved'")
        .all(owner.tenantId,owner.ownerUserId)
    }
  }
  const services:AgentConsoleService[]=[
    {operation:'workspace.sessions.read',method:'GET',path:'/api/workspace-sessions',scope:'global',
      async handle(_,context){context.ensureCurrent();return {kind:'json',value:list() as unknown as AgentConsoleJson}}},
    {operation:'workspace.sessions.change',method:'POST',path:'/api/workspace-sessions',scope:'global',body:'json',maxBodyBytes:4096,
      async handle({body},context) {
        if (!body || typeof body!=='object' || Array.isArray(body)) return invalid()
        const data = body as Record<string,unknown>
        const exact = (...keys:string[]) => {
          if (Object.keys(data).length!==keys.length+1 || keys.some(k=>!Object.hasOwn(data,k))) invalid()
        }
        const result = runSqliteTransaction(db,()=>{
          context.ensureCurrent()
          if (data.action==='role') {
            exact('name')
            const name=label(data.name,64)
            if (db.prepare('SELECT 1 FROM workspace_roles WHERE '+scope+' AND name=?').get(...ids,name) ||
              Number(db.prepare('SELECT count(*) AS n FROM workspace_roles WHERE '+scope).get(...ids)?.n)>=64) return conflict()
            db.prepare('INSERT INTO workspace_roles VALUES(?,?,?,?,?,?)').run(...ids,randomUUID(),name,now())
          } else if (data.action==='session') {
            exact('personaId','title')
            const {personaId}=role(data.personaId)
            if (Number(db.prepare('SELECT count(*) AS n FROM workspace_sessions WHERE '+scope).get(...ids)?.n)>=1024) return conflict()
            db.prepare('INSERT INTO workspace_sessions VALUES(?,?,?,?,?,?,NULL,1,?)')
              .run(...ids,personaId,'ws-'+randomUUID(),label(data.title,96),now())
          } else if (data.action==='focus') {
            exact('personaId','sessionId','focusDeviceId','revision')
            const session=bind(label(data.sessionId,128),data.personaId,data.revision)
            if (!session || data.revision!==session.revision) return denied()
            const device=data.focusDeviceId===null ? null : label(data.focusDeviceId,128)
            if (device && !db.prepare("SELECT 1 FROM enrolled_devices WHERE tenant_id=? AND owner_user_id=? AND device_id=? AND status='approved'")
              .get(owner.tenantId,owner.ownerUserId,device)) return denied()
            if (!db.prepare('UPDATE workspace_sessions SET focus_device_id=?, revision=revision+1 WHERE '+scope+' AND session_id=? AND revision=?')
              .run(device,...ids,session.sessionId,session.revision).changes) return conflict()
          } else return invalid()
          return list()
        })
        return {kind:'json',value:result as unknown as AgentConsoleJson}
      }}
  ]
  return {services,role,bind,list}
}
