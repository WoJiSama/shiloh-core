import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat,open,realpath } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { AGENT_CONSOLE_SERVICES,AgentConsoleError,type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { evaluateGate,validateGateTarget,type GateTarget,type GateEvidence,type GateVerdict } from '../../../packages/core/control-plane/automation/verificationGate.js'
import {screenOfflineReport} from './offlineReport.js'
export {screenOfflineReport} from './offlineReport.js'
import { createGitHubChecks } from './githubChecks.js'

interface Options {
  db:DatabaseSync;identity:PlatformIdentity;signal:AbortSignal;now():number;allowsText(text:string):boolean
  env:Readonly<Record<string,string|undefined>>;fetch:typeof fetch
}
type Authority={id:string;fullName:string;target:GateTarget}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const bad=():never=>{throw new AgentConsoleError('invalid_request')}
const denied=():never=>{throw new AgentConsoleError('forbidden')}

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
