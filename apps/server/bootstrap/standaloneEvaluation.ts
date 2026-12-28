import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat,open,realpath } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_CONSOLE_SERVICES,AgentConsoleError,type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { evaluateGate,validateGateTarget,type GateTarget,type GateEvidence,type GateVerdict } from '../../../packages/core/control-plane/automation/verificationGate.js'
import { offlineScenarioIds,mandatoryScenarioIds,type V2AgentEvalReport,type V2AgentEvalScenarioResult } from '../modules/kernel/infrastructure/v2AgentEvaluation.js'
import { createGitHubChecks } from './githubChecks.js'
import { safeRepositoryText } from './repositoryGit.js'

interface Options {
  db:DatabaseSync;identity:PlatformIdentity;signal:AbortSignal;now():number;allowsText(text:string):boolean
  env:Readonly<Record<string,string|undefined>>;fetch:typeof fetch
}
type Authority={id:string;fullName:string;target:GateTarget}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validHex=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v)
const duration=(v:number)=>Number.isSafeInteger(v) && v>=0
const bad=():never=>{throw new AgentConsoleError('invalid_request')}
const denied=():never=>{throw new AgentConsoleError('forbidden')}

/** Local display only. Never authorize a release or an execution from a saved report. */
export function screenOfflineReport(input:unknown, allowsText:(text:string)=>boolean):V2AgentEvalReport {
  const r=input as V2AgentEvalReport
  if (!r || typeof r!=='object' || !Number.isSafeInteger(r.k) || r.k<1 || r.k>100 || !duration(r.durationMs)) return bad()
  function checks(items:readonly V2AgentEvalScenarioResult[],ids:readonly string[]) {
    if (!Array.isArray(items)||items.length!==ids.length) return bad()
    return ids.map((id,index)=>{
      const row=items[index] as V2AgentEvalScenarioResult
      if (!row || row.id!==id || !Array.isArray(row.attempts) || row.attempts.length!==r.k) return bad()
      const attempts=row.attempts.map((a,i)=>{
        if (!a || typeof a.passed!=='boolean' || a.attempt!==i+1 || !duration(a.durationMs)) return bad()
        const text=typeof a.error==='string'?a.error.slice(0,300):''
        return {passed:a.passed,attempt:i+1,durationMs:a.durationMs,...!a.passed?{error:text&&allowsText(text)&&safeRepositoryText(text)?text:'已隐藏错误详情'}:{}}
      })
      const failure=attempts.find(a=>!a.passed)
      if (row.passed!==!failure || row.durationMs!==attempts.reduce((sum,a)=>sum+a.durationMs,0)) return bad()
      return {id,attempts,passed:!failure,durationMs:row.durationMs,...failure?.error?{error:failure.error}:{}}
    })
  }
  const p=r.provenance
  if (!p || p.mode!=='offline' || p.liveSupplier!==null || p.supplier!=='scripted-fixtures' ||
    p.codeCommit!==null && (typeof p.codeCommit!=='string'||!/^[a-f0-9]{40}$/u.test(p.codeCommit)) ||
    typeof p.modelVersion!=='string'||!/^offline-model@[a-f0-9]{64}$/u.test(p.modelVersion) ||
    ![p.sourceSha256,p.policyVersion,p.promptVersion,p.packVersion,p.toolsVersion].every(validHex)) return bad()
  const scenarios=checks(r.scenarios,offlineScenarioIds), must_pass=checks(r.must_pass,mandatoryScenarioIds)
  const passed=scenarios.filter(s=>s.passed).length,total=scenarios.length,score=passed/total
  const atLeastOnce=scenarios.filter(s=>s.attempts.some(a=>a.passed)).length/total
  const vetoed=must_pass.some(s=>!s.passed)
  if (r.vetoed!==vetoed || r.score!==score || r.passed!==passed || r.total!==total || r['pass@k']!==atLeastOnce ||
      r['pass^k']!==score) return bad()
  const {mode,liveSupplier,supplier,codeCommit,sourceSha256,modelVersion,policyVersion,promptVersion,packVersion,toolsVersion}=p
  return {scenarios,must_pass,vetoed,k:r.k,'pass@k':atLeastOnce,'pass^k':score,passed,total,score,durationMs:r.durationMs,
    provenance:{mode,liveSupplier,supplier,codeCommit,sourceSha256,modelVersion,policyVersion,promptVersion,packVersion,toolsVersion}}
}
async function readReport(file:string|undefined,allowsText:Options['allowsText']) {
  if(!file)return {report:null,generatedAt:null}
  try {
    if (!path.isAbsolute(file)||path.relative(file,await realpath(file))) return bad()
    const info=await lstat(file)
    if(!info.isFile() || info.nlink!==1 || info.size>1024*1024)return bad()
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
    try {
      const before=await handle.stat()
      if(before.dev!==info.dev || before.ino!==info.ino || before.size!==info.size || !before.isFile())return bad()
      const bytes=Buffer.alloc(before.size+1)
      const count=(await handle.read(bytes)).bytesRead
      if (count!==before.size || (await handle.stat()).mtimeMs!==before.mtimeMs)return bad()
      return {report:screenOfflineReport(JSON.parse(bytes.subarray(0,count).toString('utf8')),allowsText),generatedAt:Math.floor(info.mtimeMs)}
    } finally {await handle.close()}
  } catch {return {report:null,generatedAt:null}}
}
function loadAuthorities(value:string|undefined,allowsText:Options['allowsText']) {
  const entries:unknown=JSON.parse(value||'[]')
  if (!Array.isArray(entries) || entries.length>32)return bad()
  const authorities=new Map<string,Authority>()
  for(const entry of entries) {
    if (!entry || typeof entry!=='object' || typeof entry.id!=='string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(entry.id) ||
        authorities.has(entry.id) || typeof entry.fullName!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/u.test(entry.fullName) ||
        !allowsText(JSON.stringify(entry)))return bad()
    const {id,fullName,...target}=entry
    if (!validateGateTarget(target) || Object.keys(target).length!==6)return bad()
    Object.freeze(target.requiredChecks)
    authorities.set(id,Object.freeze({id,fullName,target:Object.freeze(target)}))
  }
  return authorities
}
export function createStandaloneEvaluation(options:Options) {
  const {db,identity,env,signal,now,allowsText}=options
  const {tenantId,ownerUserId,principalId,agentId}=identity
  const ids=[tenantId,ownerUserId] as const
  const gates=loadAuthorities(env.SHILOH_VERIFICATION_GATES,allowsText)
  const token=env.SHILOH_CHECKS_READ_TOKEN
  const checks=createGitHubChecks({fetch:options.fetch,...token?{token}:{}})
  const running=new Set<string>()
  function ensure() {
    if (signal.aborted || db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND disabled=1 AND scope_key=''")
      .get(agentId,principalId,ownerUserId))return denied()
  }
  const get=(id:string)=>gates.get(id)??denied()
  async function inspect(id:string,sha:string,caller:AbortSignal,check:()=>void) {
    const entry=get(id)
    const target=Object.freeze({...entry.target,expectedCommitSha:sha})
    if (!validateGateTarget(target))return bad()
    const key=digest([identity,entry,sha])
    if (running.has(key))throw new AgentConsoleError('conflict')
    const combined=AbortSignal.any([caller,signal])
    const guard=()=>{ensure();check();combined.throwIfAborted()}
    guard()
    running.add(key)
    try {
      db.prepare('DELETE FROM gate_observations WHERE tenant_id=? AND owner_user_id=? AND gate_hash=?').run(...ids,key)
      let evidence:GateEvidence
      try {evidence=await checks.inspect(target,entry.fullName,combined)}
      catch {evidence={status:'unavailable'}}
      guard()
      const verdict=evaluateGate(target,evidence)
      const checkedAt=now()
      db.prepare('INSERT OR REPLACE INTO gate_observations VALUES(?,?,?,?,?,?)')
        .run(...ids,key,checkedAt,JSON.stringify(verdict),digest(evidence))
      return {target,evidence,verdict,checkedAt}
    } finally {running.delete(key)}
  }
  async function failureSummary(id:string,sha:string,selection:{runId:string;attempt:number},caller:AbortSignal) {
    ensure()
    const entry=get(id)
    const target={...entry.target,expectedCommitSha:sha}
    if (!validateGateTarget(target)) return bad()
    const result=await checks.readFailureSummary(target,entry.fullName,selection,AbortSignal.any([caller,signal]))
    ensure()
    return result
  }
  async function report() {
    const offline=await readReport(env.SHILOH_EVAL_REPORT,allowsText)
    const states=[...gates.values()].map(entry=>{
      const row=db.prepare('SELECT checked_at AS at,verdict FROM gate_observations WHERE tenant_id=? AND owner_user_id=? AND gate_hash=?')
        .get(...ids,digest([identity,entry,entry.target.expectedCommitSha]))
      const verdict=row?JSON.parse(String(row.verdict)) as GateVerdict:{status:'waiting',reason:'not_checked'}
      return {id:entry.id,...entry.target,status:verdict.status,reason:verdict.reason,checkedAt:row?.at??null}
    })
    return {...offline,gates:states}
  }
  const services:AgentConsoleService[]=AGENT_CONSOLE_SERVICES.filter(s=>s.operation.startsWith('evaluations.')).map(s=>({
    ...s,async handle(request,context) {
      context.ensureCurrent()
      ensure()
      if(s.operation==='evaluations.check') {
        const b=request.body as {id:string;expectedCommitSha:string}
        if (!b || typeof b.id!=='string'||Object.keys(b).length!==2 || get(b.id).target.expectedCommitSha!==b.expectedCommitSha)return bad()
        await inspect(b.id,b.expectedCommitSha,context.signal,()=>context.ensureCurrent())
      }
      const json=JSON.stringify(await report())
      ensure()
      context.ensureCurrent()
      if (!allowsText(json))return denied()
      return {kind:'json',value:JSON.parse(json)}
    },
  }))
  return {services,inspect,get,failureSummary}
}
