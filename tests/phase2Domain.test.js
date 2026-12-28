import { existsSync, readFileSync, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'

// Run against TypeScript sources without producing build artifacts.
const hooks=registerHooks({
  load(url,context,next) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      const source=ts.transpileModule(readFileSync(fileURLToPath(url),'utf8'),{
        compilerOptions:{target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.ESNext},
      }).outputText
      return {format:'module',source,shortCircuit:true}
    }
    return next(url,context)
  },
  resolve(specifier,context,next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
      const file=new URL(specifier.replace(/\.js$/u,'.ts'),context.parentURL)
      if (existsSync(fileURLToPath(file))) return next(file.href,context)
    }
    return next(specifier,context)
  },
})
const {ACCOUNT_POOL_SQL}=await import('../packages/core/storage-sqlite/storage/infrastructure/phase2AccountPool.ts')
const {IDLE_QUOTA_SQL}=await import('../packages/core/storage-sqlite/storage/infrastructure/phase2IdleQuota.ts')
const {EXPERIENCE_SQL}=await import('../packages/core/storage-sqlite/storage/infrastructure/phase2Experience.ts')
const {QUOTA_SQL}=await import('../packages/core/storage-sqlite/storage/infrastructure/sqliteQuotaLedger.ts')
const {createStandaloneQuota}=await import('../apps/server/bootstrap/standaloneQuota.ts')
const {createStandaloneAccountPool}=await import('../apps/server/bootstrap/standaloneAccountPool.ts')
const {createStandaloneIdleQuota}=await import('../apps/server/bootstrap/standaloneIdleQuota.ts')
const {createStandaloneExperience}=await import('../apps/server/bootstrap/standaloneExperience.ts')
const {accountPoolStreamingProvider}=await import('../apps/server/bootstrap/standaloneModelPool.ts')
const {runSqliteTransaction}=await import('../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.ts')
const {applyUnifiedSqliteMigrations}=await import('../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.ts')
const {createExecutionStore}=await import('../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.ts')
const {createStandaloneWorkDispatcher}=await import('../apps/server/bootstrap/standaloneWorkDispatcher.ts')
const {createStandaloneAutomation}=await import('../apps/server/bootstrap/standaloneAutomation.ts')
const {createCliConfigSync}=await import('../apps/server/bootstrap/cliConfigSync.ts')
hooks.deregister()

const scope={tenantId:'tenant',ownerUserId:'owner',agentId:'agent',personaId:'role',subjectId:'owner',scopeKey:''}
const context={ensureCurrent(){},signal:new AbortController().signal}
const epoch=17_995_000
function fixture() {
  const db=new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE memory_redactions (agent_id TEXT,subject_id TEXT,scope_key TEXT,disabled INTEGER);
    CREATE TABLE memory_deletion_generations (agent_id TEXT PRIMARY KEY,deletion_generation INTEGER);
    CREATE TABLE cli_capabilities (tenant_id TEXT,owner_user_id TEXT);
  `)
  db.exec(QUOTA_SQL+ACCOUNT_POOL_SQL+IDLE_QUOTA_SQL+EXPERIENCE_SQL)
  let clock=epoch
  return {db,now:()=>clock,advance:ms=>{clock+=ms}}
}
const invoke=(service,body)=>service.handle({body,params:{}},context)
const windows=[{kind:'5h',anchorMs:0,limit:10},{kind:'weekly',anchorMs:0,limit:100}]
const cli=(deviceId)=>({track:'cli',provider:'codex',deviceId,profileId:'main',quotaSubjectId:'owner-account',modelGroup:'codex',windows})
const idle={kind:'idle_quota_window',provider:'codex',deviceId:'one',profileId:'main',window:'5h',
  withinMs:60_000,minimumRemainingPercent:30,interactiveReserve:2,units:2}

test('multi-window idle admission uses fresh authoritative observations and one account window across devices',()=>{
  const {db,now,advance}=fixture()
  const quota=createStandaloneQuota(db,scope,now,{SHILOH_QUOTA_POLICIES:JSON.stringify([cli('one'),cli('two')])})
  const automated=createStandaloneIdleQuota(db,scope,now,quota)
  assert.equal(automated.eligible('inspect',idle),undefined)
  const report={kind:'quota_windows',provider:'codex',profileId:'main',observedAt:now(),windows:[
    {kind:'5h',limit:10,used:4,resetAt:18_000_000},{kind:'weekly',limit:100,used:20,resetAt:604_800_000},
  ]}
  assert.deepEqual(quota.report('one',report),{ok:true})
  const first=automated.eligible('inspect',idle)
  assert.ok(first)
  runSqliteTransaction(db,()=>automated.claim('inspect',idle,first.key,'local-task'))
  assert.equal(automated.eligible('inspect',{...idle,deviceId:'two'}),undefined)
  assert.equal(quota.cliWindows({...idle,deviceId:'two'})[0].remaining,4)
  quota.ledger.markUnknown('idle:local-task')
  assert.equal(automated.eligible('another',idle),undefined)
  automated.release('local-task')
  assert.ok(automated.eligible('another',idle))
  advance(10_000)
  assert.equal(automated.eligible('another',idle),undefined)
  db.close()
})

test('account settings route scenes on the running model path and preserve in-flight bindings',async()=>{
  const {db,now}=fixture()
  const env={SHILOH_POOL_URL_ONE:'https://one.example',SHILOH_POOL_KEY_ONE:'secret-one',
    SHILOH_POOL_URL_TWO:'https://two.example',SHILOH_POOL_KEY_TWO:'secret-two'}
  const quota=createStandaloneQuota(db,scope,now,env)
  const pool=createStandaloneAccountPool({db,scope,now,env,quota})
  const command=pool.services.find(item=>item.operation==='account-pool.update')
  await invoke(command,{action:'add_api',label:'One',model:'one',provider:'api',quotaSubjectId:'key1',
    urlEnv:'SHILOH_POOL_URL_ONE',keyEnv:'SHILOH_POOL_KEY_ONE'})
  await invoke(command,{action:'add_api',label:'Two',model:'two',provider:'api',quotaSubjectId:'key2',
    urlEnv:'SHILOH_POOL_URL_TWO',keyEnv:'SHILOH_POOL_KEY_TWO'})
  const [one,two]=pool.list().entries
  await invoke(command,{action:'scene',scene:'coding',id:two.id})
  await invoke(command,{action:'scene',scene:'vision',id:one.id})
  assert.doesNotMatch(JSON.stringify(pool.list()),/secret-one|secret-two|SHILOH_POOL_KEY/u)
  const provider=accountPoolStreamingProvider(pool,'coding',{async *streamCompletion(){assert.fail('fallback')}},
    backend=>({async *streamCompletion(){yield {type:'text_delta',delta:backend.model}}}),now)
  const collect=async iterable=>{const values=[];for await (const item of iterable) values.push(item.delta);return values}
  const plain={messages:[]}
  const turn=provider.forTurn({agentId:'agent',sessionId:'session'})
  assert.deepEqual(await collect(turn.streamCompletion(plain)),['two'])
  await invoke(command,{action:'scene',scene:'coding',id:one.id})
  assert.deepEqual(await collect(turn.streamCompletion(plain)),['two'])
  assert.deepEqual(await collect(provider.streamCompletion(plain)),['one'])
  const image={messages:[{attachments:[{kind:'image'}]}]}
  await invoke(command,{action:'scene',scene:'vision',id:two.id})
  assert.deepEqual(await collect(provider.streamCompletion(image)),['two'])
  db.close()
})

test('experience isolates role and project, limits references, and erases concurrently captured writes',async()=>{
  const {db,now}=fixture()
  const service=createStandaloneExperience({db,now,allowsText:()=>true,resolveScope:()=>scope})
  const mutate=service.services.find(item=>item.operation==='experience.update')
  const ticket=service.capture(scope)
  async function save(proposal) {
    const response=await invoke(mutate,{action:'save',proposal})
    const draft=response.value.drafts.find(row=>row.summary===proposal.summary)
    await invoke(mutate,{action:'decision',id:draft.id,approve:true})
  }
  await save({bucket:'global_pref',summary:'Prefer concise changes.',criteria:{}})
  await save({bucket:'global_pref',summary:'Provide reproducible checks.',criteria:{}})
  const error='Build failed: missing module'
  await save({bucket:'repo_lesson',summary:'Restore the local module reference.',error,
    criteria:{repositoryId:'repo',path:'src/lib',keywords:['module']}})
  const matching={repositoryId:'repo',path:'src/lib/index.ts',goal:'fix module'}
  assert.equal(service.briefing(ticket,matching).ids.length,2)
  assert.equal(service.briefing(ticket,{...matching,repositoryId:'other'}).ids.length,1)
  assert.equal(service.briefing(service.capture({...scope,personaId:'other'}),matching).ids.length,0)
  assert.equal(service.exactError(ticket,{executionId:'run',error,query:matching,nextRoundApproved:false}),undefined)
  assert.ok(service.exactError(ticket,{executionId:'run',error,query:matching,nextRoundApproved:true}))
  assert.equal(service.exactError(ticket,{executionId:'run',error,query:matching,nextRoundApproved:true}),undefined)
  const entry=service.list(scope).entries.find(item=>item.bucket==='repo_lesson')
  for (const executionId of ['first','second']) await invoke(mutate,{action:'feedback',id:entry.id,executionId,helpful:false})
  service.maintain()
  assert.equal(service.list(scope).entries.find(item=>item.id===entry.id).bucket,'cold_archive')
  assert.equal(service.briefing(ticket,matching).ids.length,1)
  db.exec("INSERT INTO memory_redactions VALUES ('agent','owner','',1);")
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM experience_entries').get().n,0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM experience_feedback').get().n,0)
  assert.throws(()=>service.suggest(ticket,{bucket:'global_pref',summary:'new',criteria:{}},'manual'))
  db.close()
})

test('task submission reserves one approval and rolls back channel nonce on failed approval',async()=>{
  const db=new DatabaseSync(':memory:')
  applyUnifiedSqliteMigrations(db)
  db.exec('CREATE TABLE approval_nonce (id TEXT PRIMARY KEY)')
  const identity={...scope,principalId:'principal',deviceId:'hub'}
  const executions=createExecutionStore(db)
  const control=new AbortController()
  const work=createStandaloneWorkDispatcher({db,identity,executions,now:Date.now,signal:control.signal,allowsText:()=>true,
    env:{},send:()=>false,online:()=>false,allowed:()=>true,executor:{recover(){}}})
  const key={provider:'codex',deviceId:'device',profileId:'main',workspaceId:'ws',sessionId:'lookup'}
  const submitted={key,capability:'session.index',requestId:'a8386c08-cc3b-4720-89b3-7a188c03875f'}
  const first=work.submit(submitted)
  assert.deepEqual(work.submit(submitted),first)
  assert.throws(()=>work.submit({...submitted,key:{...key,workspaceId:'different'}}),{code:'conflict'})
  assert.equal(executions.listTasks(scope).length,1)
  assert.equal(work.approvalCurrent(first.taskId,first.approvalId),true)
  const claim=()=>db.exec("INSERT INTO approval_nonce VALUES ('nonce')")
  assert.throws(()=>work.approve(first.taskId,first.approvalId,()=>{claim();throw new Error('downstream failure')}))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM approval_nonce').get().count,0)
  assert.equal(work.approvalCurrent(first.taskId,first.approvalId),true)
  assert.ok(work.approve(first.taskId,first.approvalId,claim))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM approval_nonce').get().count,1)
  assert.equal(work.approvalCurrent(first.taskId,first.approvalId),false)
  await work.close()
  db.close()
})

test('versioned idle rules launch the authorized inspection once at background priority', async()=>{
  const db=new DatabaseSync(':memory:')
  applyUnifiedSqliteMigrations(db)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='idle_quota_rules'").get()) db.exec(IDLE_QUOTA_SQL)
  const at=Date.now(), anchor=at+5000-18_000_000
  const now=()=>at
  const identity={...scope,principalId:'principal',deviceId:'hub'}
  const executions=createExecutionStore(db)
  const controller=new AbortController()
  const policies=[{...cli('one'),windows:windows.map(window=>({...window,anchorMs:anchor}))}]
  const quota=createStandaloneQuota(db,scope,now,{SHILOH_QUOTA_POLICIES:JSON.stringify(policies)})
  quota.report('one',{kind:'quota_windows',provider:'codex',profileId:'main',observedAt:at,windows:[
    {kind:'5h',limit:10,used:4,resetAt:at+5000},{kind:'weekly',limit:100,used:20,resetAt:anchor+604_800_000},
  ]})
  const idleQuota=createStandaloneIdleQuota(db,identity,now,quota)
  const work=createStandaloneWorkDispatcher({db,identity,executions,now,signal:controller.signal,allowsText:()=>true,
    env:{},send(){assert.fail('inspection must not send device traffic')},online:()=>false,allowed:()=>true,
    executor:{recover(){}}})
  const automation=createStandaloneAutomation({db,identity,executions,now,signal:controller.signal,allowsText:()=>true,
    env:{},idleQuota,inspect:work.inspect})
  const mutate=automation.services.find(item=>item.operation==='automation.decision')
  const input={id:'night',workspaceId:'workspace',repositoryId:'repo',targetRef:'refs/heads/main',source:idle}
  const proposed=await mutate.handle({body:{action:'propose_idle',rule:input}},{...context,principal:{id:'owner'}})
  const {version}=proposed.value.rules[0]
  automation.tick()
  assert.equal(executions.listTasks(scope).length,0)
  await mutate.handle({body:{ruleId:input.id,version,approve:true}},{...context,principal:{id:'owner'}})
  automation.tick()
  await new Promise(resolve=>setImmediate(resolve))
  const [execution]=executions.listExecutions(scope)
  assert.equal(execution?.status,'succeeded')
  assert.equal(executions.listReceipts(execution).length,1)
  assert.equal(quota.cliWindows(idle)[0].remaining,6)
  automation.tick()
  assert.equal(executions.listTasks(scope).length,1)
  const edited=await mutate.handle({body:{action:'propose_idle',rule:{...input,source:{...idle,units:1}}}},
    {...context,principal:{id:'owner'}})
  assert.equal(edited.value.rules[0].approved,false)
  await assert.rejects(mutate.handle({body:{ruleId:input.id,version,approve:true}},{...context,principal:{id:'owner'}}),{code:'forbidden'})
  await work.close()
  db.close()
})

test('owner promotion requires an inert exact scope and an authenticated managed device revision',async()=>{
  const db=new DatabaseSync(':memory:')
  applyUnifiedSqliteMigrations(db)
  const identity={...scope,principalId:'owner',deviceId:'hub'}
  const entryId='12345678-1234-1234-1234-123456789012'
  const reference='Use project-local reference notes.'
  const controller=new AbortController()
  const deviceId='node'
  const token='A'.repeat(43)
  const env={SHILOH_CLI_CONFIG_SYNC:JSON.stringify({generation:1,version:1,deviceIds:[deviceId],
    items:[{kind:'prompt',id:entryId,text:reference}]})}
  const service=createCliConfigSync({db,identity,env,now:Date.now,signal:controller.signal,allowsText:()=>true,
    authenticate:(id,value)=>id===deviceId && value===token,allowsPromotion:id=>id===deviceId})
  const request={headers:{authorization:'Bearer '+token,'x-shiloh-device':deviceId},
    headersDistinct:{authorization:['Bearer '+token],'x-shiloh-device':[deviceId]}}
  const cursor={deviceId,source:'hub',generation:0,version:0,digest:'',state:'uninitialized'}
  const snapshot=service.receive(request,cursor)
  const input={entryId,reference,deviceId,generation:0}
  await assert.rejects(service.requestPromotion(scope,{...input,reference:'Different text'},controller.signal),{code:'conflict'})
  await assert.rejects(service.requestPromotion({...scope,agentId:'other'},input,controller.signal),{code:'forbidden'})
  const pending=service.requestPromotion(scope,input,controller.signal)
  service.receive(request,{...cursor,generation:snapshot.generation,version:snapshot.version,digest:snapshot.digest,state:'managed'})
  assert.match(await pending,/^[a-f0-9]{64}$/u)
  db.prepare("INSERT INTO memory_redactions VALUES ('agent','owner','',1,?,?)").run(Date.now(),Date.now())
  await assert.rejects(service.requestPromotion(scope,input,controller.signal),{code:'forbidden'})
  db.close()
})

test('idle CLI requires a verified local session and runs the fixed template once',async t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  applyUnifiedSqliteMigrations(db)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='idle_quota_rules'").get()) db.exec(IDLE_QUOTA_SQL)
  const exports=await fs.realpath(await fs.mkdtemp(path.join(tmpdir(),'shiloh-idle-native-')))
  t.after(()=>fs.rm(exports,{recursive:true,force:true}))
  const sessionId='31cc670b-2b77-4dbc-a20a-d9ad87984acf'
  await fs.writeFile(path.join(exports,sessionId+'.jsonl'),'')
  const at=Date.now(),anchor=at+5000-18_000_000,now=()=>at
  const identity={...scope,principalId:'principal',deviceId:'hub'}
  const executions=createExecutionStore(db)
  const controller=new AbortController()
  const policies=[{...cli('hub'),windows:windows.map(window=>({...window,anchorMs:anchor}))}]
  const quota=createStandaloneQuota(db,scope,now,{SHILOH_QUOTA_POLICIES:JSON.stringify(policies)})
  const source={...idle,deviceId:'hub',sessionId,template:'review_pending_work',units:1}
  quota.report('hub',{kind:'quota_windows',provider:'codex',profileId:'main',observedAt:at,windows:[
    {kind:'5h',limit:10,used:4,resetAt:at+5000},{kind:'weekly',limit:100,used:20,resetAt:anchor+604_800_000},
  ]})
  const idleQuota=createStandaloneIdleQuota(db,identity,now,quota)
  const received=[]
  const work=createStandaloneWorkDispatcher({db,identity,executions,now,signal:controller.signal,allowsText:()=>true,
    quota,env:{SHILOH_SESSION_WORKSPACES:JSON.stringify([{workspaceId:'workspace',profileId:'main',provider:'codex',exports,
      cli:{root:exports,executable:'codex',sha256:'a'.repeat(64),version:'codex-cli 1.0.0'}}])},
    send(){ assert.fail('idle CLI must run locally') },online:()=>false,allowed:()=>true,
    executor:{recover(){},async probe(){return {supported:true,reason:'test'}},async run(command) {
      received.push(command)
      return {status:'succeeded',evidenceSha256:'b'.repeat(64),reason:'native_turn_completed'}
    }}})
  const automation=createStandaloneAutomation({db,identity,executions,now,signal:controller.signal,allowsText:()=>true,
    env:{},idleQuota,inspect:work.inspect,idleCliReady:work.idleCliReady})
  const mutate=automation.services.find(item=>item.operation==='automation.decision')
  const input={id:'review',workspaceId:'workspace',repositoryId:'repo',targetRef:'refs/heads/main',source}
  const {value}=await mutate.handle({body:{action:'propose_idle',rule:input}},{...context,principal:{id:'owner'}})
  await mutate.handle({body:{ruleId:input.id,version:value.rules[0].version,approve:true}},{...context,principal:{id:'owner'}})
  automation.tick()
  assert.equal(executions.listTasks(scope).length,0)
  await work.discover()
  await new Promise(resolve=>setImmediate(resolve))
  work.changeConsent({provider:'codex',deviceId:'hub',profileId:'main',workspaceId:'workspace',sessionId},
    {content:true,model:true,expiresAt:at+300_000})
  automation.tick()
  await new Promise(resolve=>setImmediate(resolve))
  automation.tick()
  assert.equal(received.length,1)
  assert.equal(received[0].sessionId,sessionId)
  assert.match(received[0].prompt,/read-only/u)
  const record=executions.listExecutions(scope).find(run=>run.executionId.startsWith('idle-'))
  assert.equal(record?.status,'succeeded')
  assert.equal(executions.listReceipts(record).length,1)
  assert.equal(quota.cliWindows(source)[0].remaining,5)
  await work.close()
})

test('experience rejects forged query scopes, shares only approved base preferences and enforces both briefing limits',async t=>{
  const {db,now,advance}=fixture()
  t.after(()=>db.close())
  const base={...scope,personaId:'default'}
  const role={...scope,scopeKey:'work:role:one'}
  const service=createStandaloneExperience({db,now,allowsText:()=>true,
    resolveScope(_,query) {
      if (!query.sessionId) return base
      if (query.sessionId!=='one' || query.personaId!=='role') throw Error('forbidden')
      return role
    }})
  const [read,write]=service.services
  const bound={sessionId:'one',personaId:'role'}
  const request=(query,body)=>write.handle({query,body},context)
  for (const query of [{tenantId:'other'},{sessionId:'one'},{...bound,ownerUserId:'other'},{...bound,personaId:'other'}]) {
    await assert.rejects(read.handle({query},context))
    await assert.rejects(request(query,{action:'save',proposal:{bucket:'global_pref',summary:'test',criteria:{}}}))
  }
  const save=async(query,proposal)=>{
    const draft=(await request(query,{action:'save',proposal})).value.drafts.find(row=>row.summary===proposal.summary)
    await request(query,{action:'decision',id:draft.id,approve:true})
    return draft.id
  }
  const shared=await save({},{bucket:'global_pref',summary:'Prefer plain language.',criteria:{}})
  const criteria={environment:{os:'windows'}}
  await save({},{bucket:'env_stack',summary:'Owner private note',criteria})
  const ticket=service.capture(role)
  assert.deepEqual(service.briefing(ticket,criteria).ids,[shared])
  assert.equal((await read.handle({query:bound},context)).value.entries.length,0)
  await assert.rejects(request(bound,{action:'feedback',id:shared,helpful:false,executionId:'x'}))
  for (const summary of ['Test the release.','Read the audit log.','Validate versions.','Inspect disk space.','测'.repeat(440)]) {
    await save(bound,{bucket:'env_stack',summary,criteria})
  }
  const result=service.briefing(ticket,criteria,8192)
  assert.equal(result.ids.length,3)
  const {getEncoding}=await import('js-tiktoken')
  assert.ok(getEncoding('cl100k_base').encode(result.reference).length<=400)
  assert.doesNotMatch(result.reference,/Owner private note|测/u)
  advance(60*86_400_000+1)
  service.maintain()
  assert.equal(service.briefing(ticket,criteria).ids.length,0)
  assert.ok(service.list(role).entries.every(row=>row.bucket==='cold_archive'))
})

test('repeated failures produce a fingerprint-only draft that needs an owner remedy',async t=>{
  const {db,now}=fixture()
  t.after(()=>db.close())
  const service=createStandaloneExperience({db,now,allowsText:()=>true,resolveScope:()=>scope})
  const ticket=service.capture(scope)
  const project={repositoryId:'repo',path:'src/library'}
  const error='unique-error-data-7c41081'
  assert.equal(service.observeError(ticket,'first',error,project),false)
  assert.equal(service.observeError(ticket,'first',error,project),false)
  assert.equal(service.observeError(ticket,'other',error,{...project,repositoryId:'two'}),false)
  assert.deepEqual(service.list(scope).drafts,[])
  assert.equal(service.observeError(ticket,'second',error,project),true)
  assert.equal(service.list(scope).entries.length,0)
  const [draft]=service.list(scope).drafts
  assert.equal(draft.source,'repeated_error')
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM experience_drafts').all()).includes(error))
  const action={action:'decision',id:draft.id,approve:true}
  await assert.rejects(invoke(service.services[1],action))
  await invoke(service.services[1],{...action,remedy:'Check the package path.'})
  assert.ok(service.exactError(ticket,{executionId:'third',error,query:project,nextRoundApproved:true}).reference.includes('Check the package path.'))
})

test('concurrent idle claimants share one reset window and a single reservation',async t=>{
  const {db,now}=fixture()
  t.after(()=>db.close())
  const quota=createStandaloneQuota(db,scope,now,{SHILOH_QUOTA_POLICIES:JSON.stringify([cli('one'),cli('two')])})
  quota.report('one',{kind:'quota_windows',provider:'codex',profileId:'main',observedAt:now(),windows:[
    {kind:'5h',limit:10,used:4,resetAt:18_000_000},{kind:'weekly',limit:100,used:20,resetAt:604_800_000},
  ]})
  const rule=createStandaloneIdleQuota(db,scope,now,quota)
  assert.equal(rule.eligible('night',{...idle,interactiveReserve:5}),undefined)
  const contenders=Array.from({length:12},(_,index)=>{
    const spec={...idle,deviceId:index%2?'one':'two'}
    const key=rule.eligible('night',spec).key
    return Promise.resolve().then(()=>runSqliteTransaction(db,()=>rule.claim('night',spec,key,'task-'+index)))
  })
  const result=await Promise.allSettled(contenders)
  assert.equal(result.filter(item=>item.status==='fulfilled').length,1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM idle_quota_claims').get().n,1)
  assert.deepEqual(quota.cliWindows(idle).map(item=>item.remaining),[4,78])
})

test('pool asks before switching, distinguishes desired profile from device confirmation and keeps upstream cooldown',async t=>{
  const {db,now}=fixture()
  t.after(()=>db.close())
  const env={SHILOH_QUOTA_POLICIES:JSON.stringify([cli('one'),cli('two')])}
  const quota=createStandaloneQuota(db,scope,now,env)
  const pool=createStandaloneAccountPool({db,scope,now,env,quota,confirmCli:p=>p.deviceId==='two'})
  const change=body=>invoke(pool.services.find(s=>s.operation==='account-pool.update'),body)
  for (const deviceId of ['one','two']) await change({action:'add_cli',label:deviceId,provider:'codex',deviceId,
    profileId:'main',quotaSubjectId:'owner-account'})
  const [one,two]=pool.list().entries
  assert.equal(one.confirmed,false)
  assert.equal(two.confirmed,true)
  await change({action:'policy',accountSwitch:'ask',cliStrategy:'ordered',apiStrategy:'Balance'})
  assert.equal(pool.selectCli([cli('one'),cli('two')]),undefined)
  await change({action:'current',id:one.id})
  assert.equal(pool.settings().current,one.id)
  assert.equal(pool.list().entries[0].confirmed,false)
  assert.equal(pool.eligibleCli(cli('two')),false)
  await change({action:'move',id:two.id,direction:-1})
  assert.equal(pool.list().entries[0].id,two.id)
  await change({action:'cooldown',id:one.id,until:now()+5000})
  const [window]=quota.cliWindows(cli('one'))
  quota.ledger.report(window,{upstreamNow:now(),cooldownUntil:now()+4000})
  await change({action:'clear_cooldown',id:one.id})
  assert.equal(quota.cliWindows(cli('one'))[0].remaining,0)
  assert.equal(pool.selectCli([cli('one'),cli('two')]),undefined)
  await change({action:'enable',id:one.id,enabled:false})
  assert.equal(pool.eligibleCli(cli('one')),false)
  await change({action:'remove',id:one.id})
  assert.equal(pool.settings().current,undefined)
})
