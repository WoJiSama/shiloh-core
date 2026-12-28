import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import type { createStandaloneQuota } from './standaloneQuota.js'


export const accountPoolScenes = ['reasoning','coding','vision','compression'] as const
export type AccountPoolScene = typeof accountPoolScenes[number]
type CliProfile = {provider:string; deviceId:string; profileId:string}
type ApiBackend = {apiUrl:string; model:string; apiKeyEnv:string; apiKey:string}
type Settings = {
  current?:string
  cliStrategy:'ordered'|'most_remaining'
  apiStrategy:'CacheFirst'|'Balance'|'PerformanceFirst'
  accountSwitch:'auto_quiet'|'auto_notify'|'ask'
  scenes:Partial<Record<AccountPoolScene,string>>
}
type Row = {
  id:string; track:'cli'|'api'; label:string; provider:string; subject_id:string
  position:number; enabled:number; local_cooldown:number|null; config:string
}
interface Options {
  db:DatabaseSync
  scope:{tenantId:string; ownerUserId:string}
  now():number
  env:Readonly<Record<string,string|undefined>>
  quota:ReturnType<typeof createStandaloneQuota>
  confirmCli?(profile:CliProfile):boolean
  onSwitch?(current:string):void
  allowsText?(text:string):boolean
  send?:typeof fetch
}

function invalid():never { throw new AgentConsoleError('invalid_request') }
function conflict():never { throw new AgentConsoleError('conflict') }
function missing():never { throw new AgentConsoleError('not_found') }
const identifier = (value:unknown):value is string => typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/u.test(value)
function shape(value:unknown, keys:readonly string[]):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value) && keys.length===Object.keys(value).length &&
    keys.every(key=>Object.hasOwn(value,key))
}

export function createStandaloneAccountPool(options:Options) {
  const {db,scope,now,quota,env}=options
  const ids=[scope.tenantId,scope.ownerUserId] as const
  const filter='tenant_id=? AND owner_user_id=?'
  const rows=()=>db.prepare(`SELECT * FROM account_pool_entries WHERE ${filter} ORDER BY position,id`).all(...ids) as unknown as Row[]
  const active=(row:Row)=>row.enabled===1 && (row.local_cooldown===null || row.local_cooldown<=now())
  const settings=():Settings=>{
    const saved=db.prepare(`SELECT settings FROM account_pool_settings WHERE ${filter}`).get(...ids)
    return saved ? JSON.parse(String(saved.settings)) as Settings :
      {cliStrategy:'ordered',apiStrategy:'Balance',accountSwitch:'auto_quiet',scenes:{}}
  }
  function save(value:Settings) {
    db.prepare('INSERT INTO account_pool_settings VALUES (?,?,?) ON CONFLICT(tenant_id,owner_user_id) DO UPDATE SET settings=excluded.settings').run(...ids,JSON.stringify(value))
  }
  const cli=(row:Row):CliProfile=>({provider:row.provider,...JSON.parse(row.config)})
  function api(row:Row):ApiBackend|undefined {
    const {urlEnv,model,keyEnv}=JSON.parse(row.config) as {urlEnv:string; model:string; keyEnv:string}
    const apiKey=env[keyEnv]
    const address=env[urlEnv]
    if (!apiKey || !address) return
    try {
      const url=new URL(address)
      if ((url.protocol!=='https:' && !(url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) ||
          url.username || url.password || url.search || url.hash) return
      return {apiUrl:url.href,model,apiKey,apiKeyEnv:keyEnv}
    } catch { return undefined }
  }
  function list() {
    const configuration=settings()
    const items=rows().map(row=>{
      const backend=row.track==='api'?api(row):undefined
      const profile=row.track==='cli'?cli(row):undefined
      return {id:row.id,track:row.track,label:row.label,provider:row.provider,quotaSubjectId:row.subject_id,
        enabled:row.enabled===1,position:row.position,localCooldownUntil:row.local_cooldown,
        ...profile ? {deviceId:profile.deviceId,profileId:profile.profileId,confirmed:options.confirmCli?.(profile)===true} : {},
        ...backend ? {model:backend.model} : {},
        ...row.track==='api' ? {configured:!!backend,monthlyBudget:null} : {},
        windows:profile?quota.cliWindows(profile):backend?quota.apiWindows(backend):[]}
    })
    const rings=['codex','gemini','claude','api'].map(provider=>{
      const subjects=new Map<string,number>()
      for (const item of items) {
        if (!item.enabled || (item.localCooldownUntil??0)>now() || item.provider!==provider || item.track!=='cli') continue
        for (const window of item.windows) {
          if (!window.limit || window.officialUsed===null || window.resetAt===null || window.resetAt<=now()) continue
          const subject=window.quotaSubjectId
          subjects.set(subject,Math.min(subjects.get(subject)??1,window.remaining/window.limit))
        }
      }
      return {provider,remainingFraction:subjects.size?Math.max(...subjects.values()):null}
    })
    return {settings:configuration,entries:items,rings}
  }
  function selectCli(candidates:readonly CliProfile[]) {
    const configuration=settings()
    const entries=rows().filter(row=>row.track==='cli')
    if (!entries.length) return quota.selectCli(candidates)
    const matched=entries.filter(row=>active(row) && candidates.some(c=>{
      const profile=cli(row)
      return c.provider===profile.provider && c.deviceId===profile.deviceId && c.profileId===profile.profileId
    }))
    const eligible=matched.flatMap(row=>{
      const profile=cli(row)
      const windows=quota.cliWindows(profile)
      if (!windows.length || windows.some(window=>window.remaining<1 || !window.limit)) return []
      return [{row,profile,bottleneck:Math.min(...windows.map(window=>window.remaining/window.limit!))}]
    })
    const current=eligible.find(entry=>entry.row.id===configuration.current)
    if (current) return {...current.profile,bottleneck:current.bottleneck}
    if (configuration.accountSwitch==='ask') return undefined
    if (configuration.cliStrategy==='most_remaining') eligible.sort((a,b)=>b.bottleneck-a.bottleneck)
    const picked=eligible[0]
    return picked && {...picked.profile,bottleneck:picked.bottleneck}
  }
  function eligibleCli(profile:CliProfile) {
    const all=rows().filter(row=>row.track==='cli')
    if (!all.length) return true
    const config=settings()
    return all.some(row=>{
      if (!active(row) || (config.accountSwitch==='ask' && row.id!==config.current)) return false
      const candidate=cli(row)
      return candidate.provider===profile.provider && candidate.deviceId===profile.deviceId && candidate.profileId===profile.profileId
    })
  }
  function apiEntries(scene?:AccountPoolScene) {
    const config=settings()
    const preferred=scene && config.scenes[scene]
    const all=rows().filter(row=>row.track==='api')
    const entries=all.filter(active).flatMap(row=>{
      const backend=api(row)
      return backend ? [{id:row.id,backend,weight:1}] : []
    })
    const pinned=preferred && entries.find(row=>row.id===preferred)
    return {managed:all.length>0, strategy:config.apiStrategy,
      entries:pinned?[pinned,...entries.filter(row=>row!==pinned)]:entries, preferred:preferred||undefined}
  }
  function eligibleApi(backend:ApiBackend) {
    const all=rows().filter(row=>row.track==='api')
    if (!all.length) return quota.eligible(backend)
    return all.some(row=>{
      const current=api(row)
      return active(row) && current?.apiUrl===backend.apiUrl && current.model===backend.model &&
        current.apiKeyEnv===backend.apiKeyEnv && current.apiKey===backend.apiKey
    }) && quota.eligible(backend)
  }
  function mutate(input:unknown,ensureCurrent:()=>void) {
    if (!input || typeof input!=='object' || Array.isArray(input) || !Object.hasOwn(input,'action')) return invalid()
    const body=input as Record<string,unknown>
    const changed=runSqliteTransaction(db,()=>{
      ensureCurrent()
      const config=settings(), entries=rows()
      if (body.action==='add_cli' || body.action==='add_api') {
        const cliTrack=body.action==='add_cli'
        if (!shape(body,['action','label','provider','quotaSubjectId',...cliTrack?['deviceId','profileId']:['urlEnv','keyEnv','model']]) ||
            typeof body.label!=='string' || !body.label.trim() || body.label.length>96 ||
            /[\p{Cc}]/u.test(body.label) || options.allowsText?.(body.label)===false ||
            !identifier(body.provider) || !identifier(body.quotaSubjectId)) return invalid()
        if (entries.filter(row=>row.track===(cliTrack?'cli':'api')).length>=(cliTrack?64:8)) return conflict()
        let binding:object
        if (cliTrack) {
          if (!identifier(body.deviceId) || !identifier(body.profileId) || !['codex','agy','claude','gemini'].includes(body.provider)) return invalid()
          binding={deviceId:body.deviceId,profileId:body.profileId}
          const subject=quota.cliSubject({provider:body.provider,deviceId:body.deviceId,profileId:body.profileId})
          if (subject && subject!==body.quotaSubjectId) return conflict()
        } else {
          if (typeof body.urlEnv!=='string' || !/^SHILOH_POOL_URL_[A-Z0-9_]{1,64}$/u.test(body.urlEnv) ||
              typeof body.keyEnv!=='string' || !/^SHILOH_POOL_KEY_[A-Z0-9_]{1,64}$/u.test(body.keyEnv) ||
              typeof body.model!=='string' || !/^[\w.:-][\w./:-]{0,127}$/u.test(body.model)) return invalid()
          binding={urlEnv:body.urlEnv,keyEnv:body.keyEnv,model:body.model}
        }
        const json=JSON.stringify(binding)
        const track=cliTrack?'cli':'api'
        if (entries.some(row=>row.track===track && row.provider===body.provider && row.config===json)) return conflict()
        db.prepare('INSERT INTO account_pool_entries VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(...ids,randomUUID(),track,body.label.trim(),body.provider,body.quotaSubjectId,
            (entries.at(-1)?.position??0)+1,1,null,json)
        return undefined
      }
      if (body.action==='policy') {
        if (!shape(body,['action','cliStrategy','apiStrategy','accountSwitch']) ||
          (body.cliStrategy!=='ordered' && body.cliStrategy!=='most_remaining') ||
          (body.apiStrategy!=='CacheFirst' && body.apiStrategy!=='Balance' && body.apiStrategy!=='PerformanceFirst') ||
          (body.accountSwitch!=='auto_quiet' && body.accountSwitch!=='auto_notify' && body.accountSwitch!=='ask')) return invalid()
        save({...config,cliStrategy:body.cliStrategy,apiStrategy:body.apiStrategy,accountSwitch:body.accountSwitch})
        return undefined
      }
      if (body.action==='scene') {
        if (!shape(body,['action','scene','id']) || !accountPoolScenes.some(scene=>scene===body.scene)) return invalid()
        const scene=body.scene as AccountPoolScene
        if (body.id===null) delete config.scenes[scene]
        else {
          if (!identifier(body.id) || !entries.some(row=>row.id===body.id && row.track==='api')) return missing()
          config.scenes[scene]=body.id
        }
        save(config)
        return undefined
      }
      const keys=body.action==='enable'?['enabled']:body.action==='move'?['direction']:body.action==='cooldown'?['until']:[]
      if (!shape(body,['action','id',...keys]) || !identifier(body.id)) return invalid()
      const row=entries.find(entry=>entry.id===body.id)
      if (!row) return missing()
      switch (body.action) {
        case 'current':
          if (row.track!=='cli' || !active(row)) return conflict()
          save({...config,current:row.id})
          return config.accountSwitch==='auto_notify' && config.current!==row.id ? row.id : undefined
        case 'enable':
          if (typeof body.enabled!=='boolean') return invalid()
          db.prepare(`UPDATE account_pool_entries SET enabled=? WHERE ${filter} AND id=?`).run(+body.enabled,...ids,row.id)
          break
        case 'move': {
          if (body.direction!==-1 && body.direction!==1) return invalid()
          const same=entries.filter(entry=>entry.track===row.track)
          const other=same[same.indexOf(row)+body.direction]
          if (!other) break
          const update=db.prepare(`UPDATE account_pool_entries SET position=? WHERE ${filter} AND id=?`)
          update.run(other.position,...ids,row.id)
          update.run(row.position,...ids,other.id)
          break
        }
        case 'cooldown':
          if (typeof body.until!=='number' || !Number.isSafeInteger(body.until) || body.until<=now()) return invalid()
          db.prepare(`UPDATE account_pool_entries SET local_cooldown=? WHERE ${filter} AND id=?`).run(body.until,...ids,row.id)
          break
        case 'clear_cooldown':
          db.prepare(`UPDATE account_pool_entries SET local_cooldown=NULL WHERE ${filter} AND id=?`).run(...ids,row.id)
          break
        case 'remove':
          db.prepare(`DELETE FROM account_pool_entries WHERE ${filter} AND id=?`).run(...ids,row.id)
          if (config.current===row.id) delete config.current
          for (const scene of accountPoolScenes) if (config.scenes[scene]===row.id) delete config.scenes[scene]
          save(config)
          break
        default: return invalid()
      }
      return undefined
    })
    if (changed) options.onSwitch?.(changed)
    return list()
  }
  async function probe(id:string,signal:AbortSignal) {
    const row=rows().find(entry=>entry.track==='api' && entry.id===id)
    if (!row) return missing()
    const backend=api(row)
    if (!backend || !active(row)) return conflict()
    const endpoint=new URL(backend.apiUrl)
    const path=endpoint.pathname.replace(/\/$/u,'').replace(/\/chat\/completions$/u,'')
    endpoint.pathname=(path.endsWith('/v1')?path:path+'/v1')+'/models'
    const start=now()
    try {
      const response=await quota.transport(backend,options.send??fetch)(endpoint,{method:'GET',redirect:'error',
        headers:{authorization:'Bearer '+backend.apiKey},signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])})
      await response.body?.cancel()
      return {reachable:response.ok,status:response.status,latencyMs:Math.max(0,now()-start)}
    } catch {
      signal.throwIfAborted()
      return {reachable:false,status:null,latencyMs:null}
    }
  }
  const services:AgentConsoleService[]=[
    {operation:'account-pool.read',path:'/api/account-pool',scope:'global',method:'GET',async handle(_request,context) {
      context.ensureCurrent()
      return {kind:'json',value:list()}
    }},
    {operation:'account-pool.update',path:'/api/account-pool',scope:'global',method:'POST',body:'json',maxBodyBytes:4096,async handle(request,context) {
      return {kind:'json',value:mutate(request.body,()=>context.ensureCurrent())}
    }},
    {operation:'account-pool.probe',path:'/api/account-pool/:id/probe',scope:'global',method:'POST',async handle(request,context) {
      context.ensureCurrent()
      const value=await probe(request.params.id??'',context.signal)
      context.ensureCurrent()
      return {kind:'json',value}
    }},
  ]
  return {services,setSwitch:(accountSwitch:Settings['accountSwitch'])=>save({...settings(),accountSwitch}),selectCli,eligibleCli,apiEntries,eligibleApi,list,settings}
}
