import assert from 'node:assert/strict'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,realpathSync,writeFileSync,rmSync} from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {createStandaloneEvaluation,screenOfflineReport} from '../../apps/server/bootstrap/standaloneEvaluation.js'
import {runV2AgentEvaluation} from '../../apps/server/modules/kernel/infrastructure/v2AgentEvaluation.js'
import {applyUnifiedSqliteMigrations} from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import type {AgentConsoleRequest,AgentConsoleContext} from '../../packages/core/contracts/agentConsole.js'

test('the report viewer checks every offline attempt and cannot turn saved or forged data into gate authority',async t=>{
 const dir=mkdtempSync(path.join(realpathSync(tmpdir()),'evaluation-test-'))
 const db=new DatabaseSync(':memory:')
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})})
 applyUnifiedSqliteMigrations(db)
 const report=await runV2AgentEvaluation({k:2})
 const file=path.join(dir,'report.json')
 writeFileSync(file,JSON.stringify(report))
 const allowsText=(value:string)=>!value.includes('forbidden-value')
 const copy=JSON.parse(JSON.stringify(report))
 copy.must_pass[0].attempts[0].passed=false
 assert.throws(()=>screenOfflineReport(copy,allowsText))
 copy.must_pass[0].passed=false
 copy.must_pass[0].attempts[0].error='forbidden-value'
 copy.vetoed=true
 assert.doesNotMatch(JSON.stringify(screenOfflineReport(copy,allowsText)),/forbidden-value/)
 assert.throws(()=>screenOfflineReport({...report,must_pass:[]},allowsText))
 const gate={id:'verify',fullName:'sample/project',repositoryId:'44',targetRef:'refs/heads/main',
 expectedCommitSha:'a'.repeat(40),requiredChecks:['test'],trustedWorkflowIdentity:'github-actions:15368:12:.github/workflows/check.yml',gatePolicyVersion:'v1'}
 const env={SHILOH_EVAL_REPORT:file,SHILOH_VERIFICATION_GATES:JSON.stringify([gate])}
 const signal=new AbortController().signal
 const identity={tenantId:'t',ownerUserId:'o',principalId:'p',agentId:'a',deviceId:'hub'}
 let network=0
 const options={db,identity,now:Date.now,env,signal,allowsText,fetch:async()=>{network++;throw Error('network disabled')}}
 const app=createStandaloneEvaluation(options)
 const context={signal,ensureCurrent(){}} as AgentConsoleContext
 const request=async(op:string,body:unknown={})=>{
  const result=await app.services.find(s=>s.operation==='evaluations.'+op)!.handle!({body} as AgentConsoleRequest,context)
  return JSON.parse(JSON.stringify(result)).value
 }
 const initial=await request('list')
 assert.equal(initial.report.provenance.sourceSha256,report.provenance.sourceSha256)
 assert.equal(initial.gates[0].status,'waiting')
 const expected={id:gate.id,expectedCommitSha:gate.expectedCommitSha}
 for(const override of [{requiredChecks:[]},{expectedCommitSha:'b'.repeat(40)},{status:'passed'}]){
   await assert.rejects(request('check',{...expected,...override}))
 }
 const next=await request('check',expected)
 assert.equal(next.gates[0].status,'unavailable')
 assert.equal(network,0)
 assert.equal((await request('list')).gates[0].status,'unavailable')
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM gate_observations').get()?.n,1)
 assert.throws(()=>createStandaloneEvaluation({...options,env:{SHILOH_VERIFICATION_GATES:JSON.stringify([{...gate,requiredChecks:[]}])}}))
 writeFileSync(file,JSON.stringify({...report,vetoed:true}))
 assert.equal((await request('list')).report,null)
})
