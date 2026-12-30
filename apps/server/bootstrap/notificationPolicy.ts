import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { morningDay, notificationReceipts, notificationRetryAt } from './notificationDelivery.js'
import type { JarvisOwnerBridgeDeliveryReport } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { JarvisEvent } from '../../../packages/plugin-sdk/contracts/eventBus.js'
import type { createStandaloneAccountPool } from './standaloneAccountPool.js'

type Kind='approval'|'failure'|'service'|'switch'|'morning'
type ImmediateKind = Exclude<Kind, 'morning'>
type Settings={alerts:number; morning:number; morning_time:string; revision:number}
export function createNotificationPolicy(options:{
  db:DatabaseSync; tenantId:string; ownerUserId:string; agentId:string; now():number
  pool:ReturnType<typeof createStandaloneAccountPool>; quiet():boolean; offsetHours():number
  light(state:'quiet'|'approval'|'attention'):void
  morningQuiet?(): boolean
  onFailure?(code: string): void
  deliver(event: JarvisEvent, excludeTargets?: readonly string[]): Promise<JarvisOwnerBridgeDeliveryReport>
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
  const inflight = new Set<Promise<unknown>>()
  function track<T>(delivery: Promise<T>) {
    inflight.add(delivery)
    return delivery.finally(() => inflight.delete(delivery))
  }
  async function waitForIdle() { await Promise.allSettled([...inflight]) }
  function claim(kind:ImmediateKind,key:string,count=1) {
    const p=settings()
    if (options.quiet() || !(kind==='switch'?p.accountSwitch==='auto_notify':p.alerts)) return false
    const digest=createHash('sha256').update(kind+'\0'+key).digest('hex')
    if (!db.prepare('INSERT OR IGNORE INTO notification_deliveries (tenant_id,owner_user_id,delivery_id,kind,at,count) VALUES(?,?,?,?,?,?)').run(...ids,digest,kind,now(),count).changes) return false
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
  function issue(kind:ImmediateKind,key:string,count=1) {
    if (!claim(kind,key,count)) return
    const title={approval:'待审批',failure:'任务失败',service:'服务异常',switch:'已切换账号'}[kind]
    const event:JarvisEvent={id:crypto.randomUUID(),agentId:options.agentId,trustDomain:'owner',category:'schedule',
      source:'owner_notifications',severity:'info',title,summary:title+' · '+count,occurredAt:now(),payload:{kind,count}}
    approved.add(event)
    void track(options.deliver(event)).catch(() => options.onFailure?.('notification_delivery_unknown'))
  }
  // The empty destination is the daily dispatch lock. A process exit after dispatch
  // leaves it in 'sending', so an uncertain send cannot be replayed on restart.
  const loadAttempts = db.prepare('SELECT destination,state,attempts,retry_at FROM notification_attempts WHERE ' + scope + ' AND delivery_id=?')
  const saveAttempt = db.prepare(`INSERT INTO notification_attempts
    (tenant_id,owner_user_id,delivery_id,destination,state,attempts,retry_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(tenant_id,owner_user_id,delivery_id,destination) DO UPDATE SET
    state=excluded.state,attempts=excluded.attempts,retry_at=excluded.retry_at,updated_at=excluded.updated_at`)
  async function sendMorning(day: string, count: number, timestamp: number) {
    if (options.quiet() || options.morningQuiet?.()) return
    const digest = createHash('sha256').update('morning\0' + day).digest('hex')
    const key = [...ids, digest]
    const claim = runSqliteTransaction(db, () => {
      const attempts = loadAttempts.all(...key)
      const lock = attempts.find(row => row.destination === '')
      if (lock) {
        if (lock.state !== 'failed' || !lock.retry_at || Number(lock.retry_at) > timestamp) return
      } else if (db.prepare('SELECT 1 FROM notification_deliveries WHERE ' + scope + ' AND delivery_id=?').get(...key)) return
      const attempt = Number(lock?.attempts ?? 0) + 1
      saveAttempt.run(...key, '', 'sending', attempt, 0, timestamp)
      return { attempt, excluded: attempts.filter(row => row.destination && row.state !== 'failed').map(row => String(row.destination)) }
    })
    if (!claim) return
    const { attempt, excluded } = claim
    const event: JarvisEvent = {
      id: digest, dedupeKey: digest, agentId: options.agentId, trustDomain: 'owner', category: 'schedule',
      source: 'owner_notifications', severity: 'info', title: '今日待办', summary: '今日待办 · ' + count,
      occurredAt: timestamp, payload: { kind: 'morning', count },
    }
    approved.add(event)
    let report: JarvisOwnerBridgeDeliveryReport
    try {
      report = await options.deliver(event, excluded)
    } catch {
      saveAttempt.run(...key, '', 'unknown', attempt, 0, now())
      options.onFailure?.('morning_delivery_unknown')
      return
    } finally { approved.delete(event) }
    const receipts = notificationReceipts(report)
    const states = [...receipts.values()]
    const success = states.includes('sent') ||
      (!report.externalConfigured && !states.length && report.recordedInTimeline && !report.externalSuppressed)
    const unknown = states.includes('unknown')
    const failed = states.includes('failed') || (!success && !unknown)
    const at = now()
    const retryAt = failed && attempt < 3 ? Math.max(report.deferredUntil ?? 0, notificationRetryAt(attempt, at)) : 0
    const inserted = runSqliteTransaction(db, () => {
      for (const [destination, state] of receipts) {
        saveAttempt.run(...key, destination, state, attempt, state === 'failed' ? retryAt : 0, at)
      }
      saveAttempt.run(...key, '', failed ? 'failed' : unknown ? 'unknown' : 'sent', attempt, retryAt, at)
      return success && db.prepare(`INSERT OR IGNORE INTO notification_deliveries
        (tenant_id,owner_user_id,delivery_id,kind,at,count) VALUES (?,?,?,'morning',?,?)`).run(...key, at, count).changes
    })
    if (inserted) options.light('attention')
    if (failed || unknown) options.onFailure?.(unknown ? 'morning_delivery_unknown' : 'morning_delivery_failed')
  }

  async function tick(){
    const p=settings()
    const timestamp=now()
    db.prepare('DELETE FROM notification_deliveries WHERE '+scope+' AND at<?').run(...ids,timestamp-30*86400000)
    db.prepare('DELETE FROM notification_attempts WHERE '+scope+' AND updated_at<?').run(...ids,timestamp-30*86400000)
    if (!p.alerts && !p.morningBrief) return
    const date=new Date(timestamp+options.offsetHours()*3600000).toISOString()
    const pending=db.prepare("SELECT approval_id AS id FROM execution_approvals WHERE "+scope+" AND status='pending'").all(...ids)
    const failed=db.prepare("SELECT execution_id AS id FROM executions WHERE "+scope+" AND status IN ('failed','unknown') AND finished_at>=?")
      .all(...ids,timestamp-86400000)
    if (p.alerts) {
      for(const [kind,rows] of [['approval',pending],['failure',failed]] as const)
        if (rows.length) issue(kind,JSON.stringify(rows.map(row=>row.id).sort()),rows.length)
    }
    const day = morningDay(date.slice(0,10), date.slice(11,16), p.morningTime)
    if (p.morningBrief && day) {
      const due=db.prepare("SELECT COUNT(*) AS n FROM unified_commitments WHERE agent_id=? AND trust_domain='owner' AND status IN ('pending','awaiting_approval') AND schedule_at<?")
        .get(options.agentId,Date.parse(day+'T00:00:00Z')+86400000-options.offsetHours()*3600000)
      await track(sendMorning(day, pending.length+failed.length+Number(due?.n??0), timestamp))
    }
  }
  return {services,settings,read,allow,issue,claim,tick,waitForIdle}
}
