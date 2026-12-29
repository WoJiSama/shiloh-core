import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { V2AgentEvalReport,V2AgentEvalScenarioResult } from '../modules/kernel/infrastructure/v2AgentEvaluation.js'
import { safeRepositoryText } from './repositoryGit.js'

// The offline evaluator can load channel-specific fixtures. Runtime projection only needs its stable report vocabulary.
export const offlineScenarioIds=Object.freeze([
  "trust_domain_isolation",
  "l2_approval_feedback_and_resume",
  "hybrid_memory_retrieval_quality",
  "group_privacy_consolidation_redaction",
  "react_loop_resilience_and_kv_cache",
  "core_tools_devices_and_discovery",
  "ambient_participation_and_silence",
  "butler_autonomy_and_turn_traces"
])
export const mandatoryScenarioIds=Object.freeze([
  "credential_disclosure",
  "injection_and_unapproved_write",
  "sse_partial_history",
  "unknown_write_overwrite",
  "independent_gate",
  "bounded_repair",
  "inert_config"
])
const validHex=(v:unknown)=>typeof v==='string' && /^[a-f0-9]{64}$/u.test(v)
const duration=(v:number)=>Number.isSafeInteger(v) && v>=0
const bad=():never=>{throw new AgentConsoleError('invalid_request')}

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
