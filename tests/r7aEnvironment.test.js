import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { importBilibiliHost as load } from './helpers/bilibiliQualitySource.mjs'

const {readStandaloneAgentConfig}=await load('bootstrap/standaloneAgentConfig.js')
const {nextStandaloneConfigDatabaseContent}=await load('bootstrap/standaloneAgentConfigDatabase.js')
const {publishStandaloneAgentConfigDatabase}=await load('bootstrap/standaloneAgentConfigSources.js')

test('standard binds CacheFirst per session and reads an environment reference at request time',t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT||'.'),'.build-env-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5}))
  const file=path.join(root,'agent-config.sqlite')
  const content=nextStandaloneConfigDatabaseContent({format:'json',personas:undefined,
    host:JSON.stringify({version:1,instance:'home',assembly:'standard',
      identity:{tenantId:'home',ownerUserId:'owner',principalId:'owner',deviceId:'hub',agentId:'home'},
      model:{baseUrl:'https://api.invalid',name:'base',apiKeyEnv:'$TEST_MODEL'}}),
    bindings:JSON.stringify({version:1,agents:[{id:'home',personaId:null}],bindings:[],connections:[]})})
  publishStandaloneAgentConfigDatabase(file,content,()=>{})
  const env={TEST_MODEL:'fixture-before'}
  const config=readStandaloneAgentConfig(file,env)
  assert.deepEqual(config.modelPools.model.routing,{strategy:'CacheFirst',stickiness:'Session'})
  const backend=config.modelPools.model.entries[0].backend
  assert.equal(backend.apiKey,'fixture-before')
  env.TEST_MODEL='fixture-after'
  assert.equal(backend.apiKey,'fixture-after')
  assert.doesNotMatch(fs.readFileSync(file).toString(),/fixture-before|fixture-after/u)
  assert.throws(()=>readStandaloneAgentConfig(file,{...env,SHILOH_API_STRATEGY:'unsupported'}))
  assert.deepEqual(readStandaloneAgentConfig(file,{...env,SHILOH_API_STRATEGY:'PerformanceFirst',SHILOH_API_STICKINESS:'Agent'})
      .modelPools.model.routing,{strategy:'PerformanceFirst',stickiness:'Agent'})
  delete env.TEST_MODEL
  assert.throws(()=>backend.apiKey)
})
