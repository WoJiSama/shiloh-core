import type { DatabaseSync } from 'node:sqlite'
import type { createStandaloneQuota } from './standaloneQuota.js'


export type IdleQuotaSpec = {
  kind:'idle_quota_window'
  provider:'codex'|'claude'|'agy'|'gemini'
  deviceId:string
  profileId:string
  window:'5h'|'weekly'
  withinMs:number
  minimumRemainingPercent:number
  interactiveReserve:number
  units:number
  sessionId?:string
  template?:'review_pending_work'
}
type Scope = {tenantId:string; ownerUserId:string; agentId:string}

export function validIdleQuotaSpec(input:unknown):input is IdleQuotaSpec {
  if (!input || typeof input!=='object' || Array.isArray(input)) return false
  const spec=input as IdleQuotaSpec
  const integer=(value:number,min:number,max:number)=>Number.isSafeInteger(value) && value>=min && value<=max
  const identifier=(value:unknown)=>typeof value==='string' && /^[\w][\w.:-]{0,95}$/u.test(value)
  const native=spec.sessionId!==undefined || spec.template!==undefined
  if (native && (spec.provider!=='codex' || spec.template!=='review_pending_work' || spec.units!==1 ||
    typeof spec.sessionId!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(spec.sessionId))) return false
  return Object.keys(spec).length===(native?11:9) && spec.kind==='idle_quota_window' &&
    ['codex','claude','agy','gemini'].includes(spec.provider) && identifier(spec.deviceId) && identifier(spec.profileId) &&
    (spec.window==='5h' || spec.window==='weekly') && integer(spec.withinMs,60_000,spec.window==='5h'?18_000_000:86_400_000) &&
    integer(spec.minimumRemainingPercent,1,100) && integer(spec.interactiveReserve,1,1_000_000) &&
    integer(spec.units,1,1_000_000)
}

/** Recheck under the task writer transaction, then reserve before a job becomes visible. */
export function createStandaloneIdleQuota(db:DatabaseSync,scope:Scope,now:()=>number,quota:ReturnType<typeof createStandaloneQuota>) {
  const ids=[scope.tenantId,scope.ownerUserId,scope.agentId] as const
  const filter='tenant_id=? AND owner_user_id=? AND agent_id=? AND rule_id=? AND window_key=?'
  function eligible(ruleId:string,spec:IdleQuotaSpec,taskId?:string) {
    const at=now()
    const windows=quota.cliWindows(spec)
    const trigger=windows.find(window=>window.windowKind===spec.window)
    if (!trigger || trigger.resetAt===null || trigger.resetAt-at>spec.withinMs) return undefined
    const observed=db.prepare(`SELECT upstream_now FROM quota_windows
      WHERE tenant_id=? AND owner_user_id=? AND provider=? AND quota_subject_id=? AND model_group=?
      AND window_kind=? AND window_identity=? AND active=1`)
    const unresolved=db.prepare(`SELECT 1 FROM quota_execution_windows JOIN quota_executions
      USING (tenant_id, owner_user_id, execution_id)
      WHERE tenant_id=? AND owner_user_id=? AND provider=? AND quota_subject_id=? AND model_group=?
      AND window_kind=? AND state='unknown' LIMIT 1`)
    for (const window of windows) {
      const family=[...ids.slice(0,2),window.provider,window.quotaSubjectId,window.modelGroup,window.windowKind]
      const upstream=observed.get(...family,window.windowIdentity)?.upstream_now
      const remaining=window.remaining+(taskId?spec.units:0)
      if (typeof upstream!=='number' || upstream>at || at-upstream>15*60_000 ||
          window.officialUsed===null || !window.limit || window.resetAt===null || window.resetAt<=at ||
          (window.cooldownUntil??0)>at || unresolved.get(...family) ||
          remaining<spec.units+spec.interactiveReserve ||
          (remaining-spec.units)*100<window.limit*spec.minimumRemainingPercent) return undefined
    }
    const key=JSON.stringify([trigger.provider,trigger.quotaSubjectId,trigger.modelGroup,trigger.windowKind,trigger.windowIdentity])
    const existing=db.prepare(`SELECT task_id FROM idle_quota_claims WHERE ${filter}`).get(...ids,ruleId,key)
    if (taskId ? existing?.task_id!==taskId : !!existing) return undefined
    return {key,windows,resetAt:trigger.resetAt}
  }
  function claim(ruleId:string,spec:IdleQuotaSpec,expectedKey:string,taskId:string) {
    const admission=eligible(ruleId,spec)
    if (!admission || admission.key!==expectedKey ||
        !quota.ledger.reserve('idle:'+taskId,admission.windows,spec.units)) throw new Error('idle_quota_unavailable')
    db.prepare('INSERT INTO idle_quota_claims VALUES (?,?,?,?,?,?,?)').run(...ids,ruleId,admission.key,taskId,now())
  }
  function release(taskId:string) { quota.ledger.settle('idle:'+taskId,0,'observed') }
  function complete(taskId:string,status:'succeeded'|'failed'|'unknown'|'not_started') {
    const executionId='idle:'+taskId
    if (status==='unknown') quota.ledger.markUnknown(executionId)
    else if (status==='not_started') quota.ledger.settle(executionId,0,'observed')
    else quota.ledger.settle(executionId,1,'estimated')
  }
  return {eligible,claim,release,complete,
    current:(ruleId:string,spec:IdleQuotaSpec,taskId:string)=>!!eligible(ruleId,spec,taskId)}
}
