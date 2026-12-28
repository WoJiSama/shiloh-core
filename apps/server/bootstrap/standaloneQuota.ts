import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { createQuotaLedger, type QuotaKey } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteQuotaLedger.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { AgentConsoleError, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'

type Scope = { tenantId:string; ownerUserId:string }
type Backend = { apiUrl?:string|undefined; model?:string|undefined; apiKeyEnv?:string|undefined }
type Profile = { deviceId:string; provider:string; profileId:string }
type Window = { kind:'5h'|'weekly'|'minute'; anchorMs:number; limit:number; cumulativeHeaders?:boolean }
type Binding = { provider:string; quotaSubjectId:string; modelGroup:string; windows:Window[] } &
  ({track:'api'; baseUrl:string; model:string; keyEnv:string} | {track:'cli'; deviceId:string; profileId:string})
type Intent = { deviceId:string; provider:'agy'; version:string; profileId:string; revision:number }
type Capability = 'native_resume'|'managedHomePath'|'CLAUDE_CONFIG_DIR'|'agy_single_slot'
type Support = 'supported'|'unsupported'|'unknown'|'temporarily_unavailable'
const periods = { '5h':18_000_000, weekly:604_800_000, minute:60_000 }
const version = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/u
const denied = ():never => { throw new AgentConsoleError('forbidden') }
const bad = ():never => { throw new Error('Invalid local quota or capability policy') }
const id = (s:unknown) => typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/u.test(s)
const semver = (s:unknown):s is string => typeof s==='string' && version.test(s)
const positive = (value:number) => Number.isSafeInteger(value) && value>0
const exact = (row:object,keys:string[]) => row && typeof row==='object' && !Array.isArray(row) &&
   Object.keys(row).every(k=>keys.includes(k)) && keys.every(k=>Object.hasOwn(row,k))
function local<T>(raw:string | undefined):T[] {
  if (!raw) return []
  try {
    const rows: unknown = JSON.parse(raw)
    return Array.isArray(rows) && rows.length<=64 ? rows as T[] : bad()
  } catch { return bad() }
}
function validateBindings(rows: Binding[]) {
  const subjects = new Map<string,string>()
  const bindings = new Set<string>()
  for (const b of rows) {
    if (!b || !['api','cli'].includes(b.track) ||
        !exact(b,['track','provider','quotaSubjectId','modelGroup','windows',...b.track==='api'?['baseUrl','model','keyEnv']:['deviceId','profileId']]) ||
        ![b.provider,b.quotaSubjectId,b.modelGroup].every(id) || !Array.isArray(b.windows) || !b.windows.length || b.windows.length>3) bad()
    if (b.track==='api') {
      if (typeof b.keyEnv!=='string' || !/^(?:[A-Z_][A-Z0-9_]{0,127})?$/u.test(b.keyEnv) ||
          typeof b.model!=='string' || !/^[\w.:-][\w./:-]{0,127}$/u.test(b.model)) bad()
      let url:URL
      try { url=new URL(b.baseUrl) } catch { return bad() }
      if (url.protocol!=='https:' && !(url.protocol==='http:' && ['localhost','[::1]','127.0.0.1'].includes(url.hostname)) ||
        url.username || url.password || url.hash || url.search) bad()
      b.baseUrl=url.href
    } else if (!id(b.profileId)||!id(b.deviceId)||!['codex','claude','agy','gemini'].includes(b.provider)) bad()
    const binding=JSON.stringify(b.track==='api'?[b.track,b.baseUrl,b.model,b.keyEnv]:[b.track,b.provider,b.deviceId,b.profileId])
    if (bindings.has(binding)) bad()
    bindings.add(binding)
    const kinds=new Set<string>()
    for (const w of b.windows) {
      if (!w || !exact(w,['kind','anchorMs','limit',...w.cumulativeHeaders===undefined?[]:['cumulativeHeaders']]) ||
        !Object.hasOwn(periods,w.kind) || kinds.has(w.kind) || !positive(w.limit) || w.limit>1_000_000_000 ||
        !Number.isSafeInteger(w.anchorMs) || w.anchorMs<0 || w.anchorMs>8e15 ||
        w.cumulativeHeaders!==undefined && (typeof w.cumulativeHeaders!=='boolean' || b.track!=='api')) bad()
      kinds.add(w.kind)
    }
    if (b.windows.filter(w=>w.cumulativeHeaders).length>1) bad()
    const key=JSON.stringify([b.provider,b.quotaSubjectId,b.modelGroup])
    const policy=JSON.stringify([b.track,b.windows.map(w=>[w.kind,w.anchorMs,w.limit,!!w.cumulativeHeaders]).sort()])
    if (subjects.has(key) && subjects.get(key)!==policy) bad()
    subjects.set(key,policy)
  }
  return rows
}

const natural = (v:string|null) => v && /^\d{1,10}$/u.test(v) ? Number(v) : undefined
const digest = (x:unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const limited = ():never => { throw Object.assign(new Error('共享配额不足或额度归属未确认'),{httpStatus:429,cooling:true}) }

export function createStandaloneQuota(db:DatabaseSync, scope:Scope, now:()=>number,
  env:Readonly<Record<string,string|undefined>>) {
  const ids=[scope.tenantId,scope.ownerUserId] as const
  const ledger=createQuotaLedger(db,scope,now)
  const policies=validateBindings(local<Binding>(env.SHILOH_QUOTA_POLICIES))
  const intents=local<Intent>(env.SHILOH_AGY_INTENTS)
  const unique=new Set<string>()
  for (const item of intents) {
    if (!exact(item,['deviceId','provider','version','profileId','revision']) || item.provider!=='agy' ||
        !id(item.deviceId) || !semver(item.version) || !/^[a-z0-9-]{1,32}$/u.test(item.profileId) ||
        !positive(item.revision) || unique.has(item.deviceId)) bad()
    unique.add(item.deviceId)
  }
  // This process is the sole execution authority. Never infer provider failure from a Hub restart.
  db.prepare("UPDATE quota_executions SET state='unknown' WHERE tenant_id=? AND owner_user_id=? AND state='reserved'").run(...ids)
  function windows(b:Binding):QuotaKey[] {
    const timestamp=now()
    return b.windows.map(w=>{
      const period=periods[w.kind]
      if (timestamp<w.anchorMs) return limited()
      const start=w.anchorMs+Math.floor((timestamp-w.anchorMs)/period)*period
      const key={provider:b.provider,quotaSubjectId:b.quotaSubjectId,modelGroup:b.modelGroup,
        windowKind:w.kind,windowIdentity:String(start)}
      const current=ledger.get(key)
      if (!current || current.limit===null || current.limit>w.limit) ledger.report(key,{limit:w.limit,resetAt:start+period})
      return key
    })
  }
  function api(backend:Backend) {
    return policies.find(b=>b.track==='api'&&b.baseUrl===backend.apiUrl&&b.model===backend.model&&b.keyEnv===(backend.apiKeyEnv??''))
  }
  const governedApi=policies.some(b=>b.track==='api')
  const governedCli=policies.some(b=>b.track==='cli')
  function eligible(backend:Backend) {
    if (!governedApi || !backend.apiUrl) return true
    const b=api(backend)
    return !!b && b.windows.every(w=>w.anchorMs<=now()) && ledger.available(windows(b),1)
  }
  function cli(profile:Profile) {
    return policies.find(b=>b.track==='cli' && b.deviceId===profile.deviceId && b.profileId===profile.profileId &&
      b.provider===profile.provider)
  }
  function reserveCli(profile:Profile,executionId:string) {
    if (!governedCli) return
    const b=cli(profile)
    if (!b || !ledger.reserve(executionId,windows(b),1)) return limited()
  }
  // Only eligible, independently verified candidates can be proposed. Approval always
  // binds the resulting immutable identity. Never rebind a live task after a quota change.
  function selectCli(candidates:readonly Profile[]) {
    return candidates.flatMap(profile=>{
      const b=cli(profile)
      if (!b || b.windows.some(w=>w.anchorMs>now())) return []
      const remaining=windows(b).map(k=>ledger.get(k)!).map(s=>s.remaining/Math.max(1,s.limit??0))
      const bottleneck=Math.min(...remaining)
      return bottleneck>0?[{...profile,bottleneck}]:[]
    }).sort((a,b)=>b.bottleneck-a.bottleneck)[0]
  }
  function transport(backend:Backend,send:typeof fetch):typeof fetch {
    if (!governedApi) return send
    const binding=api(backend)
    return async (url,init)=>{
      init?.signal?.throwIfAborted()
      if (!binding || binding.track!=='api' || new URL(url instanceof Request?url.url:url).origin!==new URL(binding.baseUrl).origin) return limited()
      const keys=windows(binding)
      const executionId='api-'+randomUUID()
      if (!ledger.reserve(executionId,keys,1)) return limited()
      let response:Response
      try { response=await send(url,{...init,redirect:'error'}) }
      catch (error) {
        // A physical HTTP attempt may have reached the provider. Charge one
        // estimated request, without turning a network failure into a retry.
        ledger.settle(executionId,1,'estimated')
        throw error
      }
      runSqliteTransaction(db,()=>{
        ledger.settle(executionId,1,'observed')
        const received=now()
        const upstream=Date.parse(response.headers.get('date')??'')
        const retryAfter=response.headers.get('retry-after')
        const retrySeconds=natural(retryAfter)
        const epoch=Number.isFinite(upstream) && upstream>=0?upstream:received
        const retryAt=retrySeconds!==undefined?epoch+retrySeconds*1000:Date.parse(retryAfter??'')
        const limit=natural(response.headers.get('x-ratelimit-limit-requests'))
        const left=natural(response.headers.get('x-ratelimit-remaining-requests'))
        const resetSeconds=natural(response.headers.get('x-ratelimit-reset-requests'))
        for (const [i,key] of keys.entries()) {
          const w=binding.windows[i]!
          if (response.status===429) ledger.report(key,{upstreamNow:epoch,cooldownUntil:Math.max(epoch+60_000,Number.isFinite(retryAt)?retryAt:0)})
          // Semantics and reset format are operator-attested for this provider.
          // A date near a boundary alone cannot identify a window.
          const start=Number(key.windowIdentity), end=start+periods[w.kind]
          if (!response.ok || !w.cumulativeHeaders || !Number.isFinite(upstream) || upstream<start || upstream>=end ||
            resetSeconds===undefined || Math.abs(resetSeconds*1000-end)>60_000 || !limit || left===undefined || left>=limit) continue
          const previous=ledger.get(key)!
          if (previous.officialUsed!==null && limit-left<previous.officialUsed) continue
          ledger.report(key,{semantics:'cumulative',limit:Math.min(w.limit,limit),officialUsed:limit-left,upstreamNow:upstream,
            resetAt:Math.max(resetSeconds*1000,end),coveredExecutionIds:[executionId]})
        }
      })
      return response
    }
  }
  const attested=local<{deviceId:string;provider:string;version:string;capability:Capability;support:Support;evidence:string}>(env.SHILOH_CLI_CAPABILITIES)
  const capabilityNames:Record<string,readonly string[]>={codex:['managedHomePath'],claude:['CLAUDE_CONFIG_DIR'],agy:['agy_single_slot']}
  function record(deviceId:string,provider:string,v:string,capability:Capability,support:Support,evidence:string) {
    db.prepare('INSERT OR REPLACE INTO cli_capabilities VALUES (?,?,?,?,?,?,?,?,?)')
      .run(...ids,deviceId,provider,v,capability,support,evidence,now())
  }
  const seen=new Set<string>()
  for (const item of attested) {
    if (!exact(item,['deviceId','provider','version','capability','support','evidence']) ||
      !id(item.deviceId) || !semver(item.version) || !Object.hasOwn(capabilityNames,item.provider) ||
      !capabilityNames[item.provider]!.includes(item.capability) || !['supported','unsupported','unknown','temporarily_unavailable'].includes(item.support) ||
      typeof item.evidence!=='string' || !/^[0-9a-f]{64}$/u.test(item.evidence)) bad()
    const binding=JSON.stringify([item.deviceId,item.provider,item.capability,item.version])
    if (seen.has(binding)) bad()
    seen.add(binding)
  }
  runSqliteTransaction(db,()=>{
    db.prepare('DELETE FROM cli_capabilities WHERE tenant_id=? AND owner_user_id=?').run(...ids)
    for (const item of attested) record(item.deviceId,item.provider,item.version,item.capability,item.support,item.evidence)
  })
  function probe(deviceId:string,rawVersion:string,sha256:string,result:{supported:boolean;reason:string}) {
    const label=/^codex-cli ([0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]{1,64})?)$/u.exec(rawVersion)?.[1]??'unknown'
    record(deviceId,'codex',label,'native_resume',label==='unknown'?'unknown':result.supported?'supported':
      result.reason.startsWith('unsupported_')?'unsupported':'temporarily_unavailable',digest([sha256,result.reason]))
  }
  function reportCliWindows(deviceId:string,data:Record<string,AgentConsoleJson>):AgentConsoleJson {
    const {provider,profileId,observedAt,windows:reports}=data
    const timestamp=now()
    if (!exact(data,['kind','provider','profileId','observedAt','windows']) ||
        typeof provider!=='string' || typeof profileId!=='string' ||
        typeof observedAt!=='number' || !Number.isSafeInteger(observedAt) ||
        observedAt>timestamp+60_000 || observedAt<timestamp-5*60_000 || !Array.isArray(reports)) return denied()
    const binding=cli({deviceId,provider,profileId})
    if (!binding || reports.length!==binding.windows.length) return denied()
    runSqliteTransaction(db,()=>{
      const keys=windows(binding)
      for (const [i,key] of keys.entries()) {
        const rule=binding.windows[i]!
        const value=reports.find(item=>item && typeof item==='object' && !Array.isArray(item) && 'kind' in item && item.kind===rule.kind)
        if (!value || Array.isArray(value) || typeof value!=='object' ||
            !exact(value,['kind','limit','used','resetAt']) || !('limit' in value) || !('used' in value) || !('resetAt' in value) ||
            typeof value.limit!=='number' || !positive(value.limit) || value.limit>rule.limit ||
            typeof value.used!=='number' || !Number.isSafeInteger(value.used) || value.used<0 || value.used>value.limit ||
            value.resetAt!==Number(key.windowIdentity)+periods[rule.kind] ||
            observedAt<Number(key.windowIdentity) || observedAt>=value.resetAt) return denied()
        const previous=ledger.get(key)
        ledger.report(key,{upstreamNow:observedAt,officialUsed:value.used,semantics:'cumulative',
          limit:Math.min(value.limit,previous?.limit??rule.limit),resetAt:value.resetAt})
      }
    })
    return {ok:true}
  }
  function report(deviceId:string,data:Record<string,AgentConsoleJson>):AgentConsoleJson {
    if (data.kind==='quota_windows') return reportCliWindows(deviceId,data)
    const {version:v,provider,processState,configState}=data
    if (provider!=='agy' || typeof v!=='string' || !semver(v) && v!=='unknown' ||
        typeof processState!=='string' || !['idle','running','unknown'].includes(processState) ||
        typeof configState!=='string' || !['managed','drifted','uninitialized','unknown'].includes(configState)) return denied()
    db.prepare('INSERT OR REPLACE INTO device_profile_reports VALUES (?,?,?,?,?,?,?)')
      .run(...ids,deviceId,v,processState,configState,now())
    const intent=intents.find(row=>row.deviceId===deviceId && row.version===v)
    const allowed=intent && processState==='idle' && (configState==='managed'||configState==='uninitialized') &&
      attested.some(row=>row.deviceId===deviceId && row.version===v && row.provider==='agy' &&
        row.capability==='agy_single_slot' && row.support==='supported')
    return {ok:true,intent:allowed && intent ? {provider:'agy',version:v,profileId:intent.profileId,revision:intent.revision}:null}
  }
  function summary() {
    const devices=db.prepare(`SELECT r.device_id AS deviceId,r.version,r.process_state AS processState,
      r.config_state AS configState,r.received_at AS receivedAt FROM device_profile_reports r
      JOIN enrolled_devices d ON d.device_id=r.device_id AND d.tenant_id=r.tenant_id AND d.owner_user_id=r.owner_user_id
      WHERE r.tenant_id=? AND r.owner_user_id=? AND d.status='approved' ORDER BY receivedAt DESC LIMIT 100`).all(...ids)
    const capabilities=db.prepare(`SELECT device_id AS deviceId,provider,version,capability,support,verified_at AS verifiedAt
      FROM cli_capabilities WHERE tenant_id=? AND owner_user_id=? ORDER BY verified_at DESC LIMIT 100`).all(...ids)
    return {devices,capabilities,windows:ledger.list()}
  }
  function bindingWindows(binding:Binding|undefined) {
    if (!binding || binding.windows.some(window=>window.anchorMs>now())) return []
    return windows(binding).flatMap(key=>{
      const snapshot=ledger.get(key)
      return snapshot ? [{...key,...snapshot}] : []
    })
  }
  return {eligible,transport,reserveCli,selectCli,probe,report,summary,ledger,
    cliSubject:(profile:Profile)=>cli(profile)?.quotaSubjectId,
    cliWindows:(profile:Profile)=>bindingWindows(cli(profile)),
    apiWindows:(backend:Backend)=>bindingWindows(api(backend)),
    cliBinding:(profile:Profile)=>digest(cli(profile)??(governedCli?'unbound':'unmanaged'))}
}
