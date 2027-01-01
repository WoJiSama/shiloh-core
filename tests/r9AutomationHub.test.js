import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac,randomBytes } from 'node:crypto'
import { request } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import {importBilibiliHost as load} from './helpers/bilibiliQualitySource.mjs'
const {initializeStandardHost,openStandardHost}=await load('bootstrap/standaloneStandardHost.js')
const {readStandaloneAgentConfig}=await load('bootstrap/standaloneAgentConfig.js')

test('real console binds owner-approved raw GitHub requests and recurring deliveries across restarts',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT||'.'),'.build-automation-'))
  let host,cookie
  const names=['SHILOH_AUTOMATION_RULES','SHILOH_HOOK_FIXTURE']
  const previous=names.map(k=>process.env[k])
  t.after(async()=>{
    await host?.close()
    names.forEach((name,i)=>{if(previous[i]===undefined)delete process.env[name];else process.env[name]=previous[i]})
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  const file=path.join(root,'agent-config.sqlite')
  initializeStandardHost(file)
  const secret=randomBytes(32).toString('hex')
  const base={workspaceId:'work',repositoryId:'123',targetRef:'refs/heads/main'}
  const rules=[{...base,id:'hook',source:{kind:'github',hosts:['localhost'],secretEnv:names[1],events:['push']}},
    {...base,id:'clock',source:{kind:'cron',expression:'* * * * *',timezone:'Asia/Shanghai',missed:'skip',retrigger:'queue_one',concurrency:1}}]
  process.env.SHILOH_AUTOMATION_RULES=JSON.stringify(rules)
  process.env.SHILOH_HOOK_FIXTURE=secret
  const call=(url,body,headers={})=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:host.address.port,path:url,method:body?'POST':'GET',
      headers:{host:'localhost','content-type':'application/json',...(cookie?{cookie}:{}),...headers}},res=>{
      let data=''
      res.on('data',chunk=>{data+=chunk})
      res.on('end',()=>resolve({code:res.statusCode,data:JSON.parse(data),headers:res.headers}))
    })
    req.on('error',reject)
    req.end(typeof body==='string'?body:body?JSON.stringify(body):undefined)
  })
  async function open(setup){
    const config=readStandaloneAgentConfig(file,{})
    config.console={...config.console,port:0}
    const stop=new AbortController()
    host=await openStandardHost(config, { hostMode: 'compat', signal:stop.signal,onLost:()=>stop.abort()})
    cookie=undefined
    const login=await call('/api/auth/'+(setup?'setup':'login'),{username:'operator',password:'local-automation-only'})
    assert.equal(login.code,200)
    cookie=login.headers['set-cookie'][0].split(';')[0]
  }
  await open(true)
  const raw=JSON.stringify({repository:{id:123,private:false},ref:base.targetRef,after:'a'.repeat(40),message:'UNTRUSTED_INSTRUCTIONS'})
  const sign=text=>'sha256='+createHmac('sha256',secret).update(text).digest('hex')
  const hook=(value=raw,headers={})=>call('/hooks/hook',value,{cookie:'','x-hub-signature-256':sign(raw),'x-github-delivery':'d1','x-github-event':'push',...headers})
  assert.equal((await hook()).code,404)
  const read=async()=>{const res=await call('/api/automation');assert.equal(res.code,200);return res.data}
  const {rules:bound}=await read()
  for(const rule of bound){
    assert.equal(rule.approved,false)
    assert.equal((await call('/api/automation',{ruleId:rule.id,version:'forged',approve:true})).code,403)
    assert.equal((await call('/api/automation',{ruleId:rule.id,version:rule.version,approve:true})).code,200)
  }
  assert.equal((await hook(raw+' ')).code,401)
  assert.equal((await hook(raw,{host:'example.invalid'})).code,403)
  const other=raw.replace('/main','/dev')
  assert.equal((await hook(other,{'x-hub-signature-256':sign(other)})).code,403)
  assert.deepEqual((await Promise.all([hook(),hook(),hook(raw,{'x-github-delivery':'d2'})])).map(r=>r.code),[202,202,202])
  const changed=raw.replace('INSTRUCTIONS','EXTERNAL')
  assert.equal((await hook(changed,{'x-hub-signature-256':sign(changed)})).code,409)
  host.runtime.automation.tick()
  host.runtime.automation.tick()
  const report=await read()
  assert.ok(!JSON.stringify(report).includes(secret) && !JSON.stringify(report).includes('UNTRUSTED_INSTRUCTIONS'))
  assert.equal(report.records.filter(r=>r.metadata.ruleId==='hook').length,1)
  assert.ok(report.records.some(r=>r.metadata.ruleId==='clock'))
  assert.ok(report.records.every(r=>r.metadata.untrusted && r.result==='succeeded' && r.acceptance==='not_evaluated'))
  const key=report.records.find(r=>r.metadata.ruleId==='hook').metadata
  const db=host.runtime.storage.database
  const sha='b'.repeat(40)
  db.prepare("INSERT INTO automation_expected_events VALUES (?,?,?,?,?,?)").run(
    ...Object.values(db.prepare('SELECT tenant_id,owner_user_id FROM execution_tasks WHERE task_id=?').get(key.taskId)),
    '123',base.targetRef,sha,key.taskId)
  const ci=raw.replace('a'.repeat(40),sha)
  assert.equal((await hook(ci,{'x-github-delivery':'ci-related','x-hub-signature-256':sign(ci)})).code,202)
  assert.ok((await read()).records.some(r=>r.result==='associated'&&r.metadata.taskId===key.taskId))
  await host.close()
  await open(false)
  assert.equal((await hook()).code,202)
  assert.equal((await read()).records.filter(r=>r.metadata.ruleId==='hook').length,2)
  assert.equal((await call('/api/automation',{ruleId:'hook',version:bound.find(r=>r.id==='hook').version,approve:false})).code,200)
  assert.equal((await hook()).code,404)
})
