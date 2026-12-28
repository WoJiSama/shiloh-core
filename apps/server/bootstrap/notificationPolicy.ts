import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import type { JarvisEvent } from '../../../packages/plugin-sdk/contracts/eventBus.js'
import type { createStandaloneAccountPool } from './standaloneAccountPool.js'

type Kind='approval'|'failure'|'service'|'switch'|'morning'
type Settings={alerts:number; morning:number; morning_time:string; revision:number}
export function createNotificationPolicy(options:{
  db:DatabaseSync; tenantId:string; ownerUserId:string; agentId:string; now():number
  pool:ReturnType<typeof createStandaloneAccountPool>; quiet():boolean; offsetHours():number
  light(state:'quiet'|'approval'|'attention'):void
  deliver(event:JarvisEvent):Promise<unknown>
}) {
  const {db,now,pool}=options
  const ids=[options.tenantId,options.ownerUserId]
  const scope='tenant_id=? AND owner_user_id=?'
  db.prepare("INSERT OR IGNORE INTO notification_preferences VALUES(?,?,0,0,'08:00',1)").run(...ids)
  const settings=()=>{
    const row=db.prepare('SELECT * FROM notification_preferences WHERE '+scope).get(...ids) as Settings
    return {alerts:!!row.alerts,morningBrief:!!row.morning,morningTime:row.morning_time,revision:row.revision,
      accountSwitch:pool.settings().accountSwitch}
  }
  const read=()=>({...settings(),items:db.prepare('SELECT kind,at,count FROM notification_deliveries WHERE '+scope+
    ' ORDER BY at DESC LIMIT 50').all(...ids) as unknown as {kind:Kind;at:number;count:number}[]})
  const services:AgentConsoleService[]=[
    {operation:'notifications.read',method:'GET',path:'/api/notifications',scope:'global',async handle(_,context) {
      context.ensureCurrent()
      return {kind:'json',value:read()}
    }},
    {operation:'notifications.change',method:'POST',path:'/api/notifications',scope:'global',maxBodyBytes:1024,
      async handle({body},context){
        if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).length!==5) throw new AgentConsoleError('invalid_request')
        const {alerts,morningBrief,morningTime,accountSwitch,revision}=body as Record<string,unknown>
        if (typeof alerts!=='boolean'||typeof morningBrief!=='boolean'||typeof morningTime!=='string'||
            !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(morningTime) ||
            accountSwitch!=='ask'&&accountSwitch!=='auto_quiet'&&accountSwitch!=='auto_notify') throw new AgentConsoleError('invalid_request')
        runSqliteTransaction(db,()=>{
          context.ensureCurrent()
          if (revision!==settings().revision) throw new AgentConsoleError('conflict')
          pool.setSwitch(accountSwitch)
          db.prepare('UPDATE notification_preferences SET alerts=?,morning=?,morning_time=?,revision=? WHERE '+scope)
            .run(Number(alerts),Number(morningBrief),morningTime,revision+1,...ids)
        })
        if (!alerts) options.light('quiet')
        return {kind:'json',value:read()}
      }}
  ]
  const approved=new WeakSet<JarvisEvent>()
  function claim(kind:Kind,key:string,count=1) {
    const p=settings()
    if (options.quiet() || !(kind==='morning'?p.morningBrief:kind==='switch'?p.accountSwitch==='auto_notify':p.alerts)) return false
    const digest=createHash('sha256').update(kind+'\0'+key).digest('hex')
    if (!db.prepare('INSERT OR IGNORE INTO notification_deliveries VALUES(?,?,?,?,?,?)').run(...ids,digest,kind,now(),count).changes) return false
    options.light(kind==='approval'?'approval':'attention')
    return true
  }
  function allow(event:JarvisEvent) {
    if (event.trustDomain!=='owner'||event.agentId!==options.agentId) return false
    if (approved.delete(event)) return true
    if (event.category==='approval_update' && event.payload.status==='awaiting_approval') return claim('approval',event.id)
    return (event.severity==='critical' || event.severity==='warn') && ['device_alert','ops_metric','webhook'].includes(event.category) &&
      claim('service',event.dedupeKey??event.id)
  }
  function issue(kind:Kind,key:string,count=1) {
    if (!claim(kind,key,count)) return
    const title={approval:'待审批',failure:'任务失败',service:'服务异常',switch:'已切换账号',morning:'今日待办'}[kind]
    const event:JarvisEvent={id:crypto.randomUUID(),agentId:options.agentId,trustDomain:'owner',category:'schedule',
      source:'owner_notifications',severity:'info',title,summary:title+' · '+count,occurredAt:now(),payload:{kind,count}}
    approved.add(event)
    void options.deliver(event).catch(()=>{})
  }
  function tick(){
    const p=settings()
    const timestamp=now()
    db.prepare('DELETE FROM notification_deliveries WHERE '+scope+' AND at<?').run(...ids,timestamp-30*86400000)
    if (!p.alerts && !p.morningBrief) return
    const date=new Date(timestamp+options.offsetHours()*3600000).toISOString()
    const pending=db.prepare("SELECT approval_id AS id FROM execution_approvals WHERE "+scope+" AND status='pending'").all(...ids)
    const failed=db.prepare("SELECT execution_id AS id FROM executions WHERE "+scope+" AND status IN ('failed','unknown') AND finished_at>=?")
      .all(...ids,timestamp-86400000)
    if (p.alerts) {
      for(const [kind,rows] of [['approval',pending],['failure',failed]] as const)
        if (rows.length) issue(kind,JSON.stringify(rows.map(row=>row.id).sort()),rows.length)
    }
    if (p.morningBrief && date.slice(11,16)===p.morningTime) {
      const due=db.prepare("SELECT COUNT(*) AS n FROM unified_commitments WHERE agent_id=? AND trust_domain='owner' AND status IN ('pending','awaiting_approval') AND schedule_at<?")
        .get(options.agentId,Date.parse(date.slice(0,10)+'T00:00:00Z')+86400000-options.offsetHours()*3600000)
      issue('morning',date.slice(0,10),pending.length+failed.length+Number(due?.n??0))
    }
  }
  return {services,settings,read,allow,issue,claim,tick}
}
