import test from 'node:test'
import assert from 'node:assert/strict'
import { EmbeddingGateway } from '../dist/backend/modules/memory/infrastructure/EmbeddingGateway.js'
import { createDelegatedMemoryStore } from '../dist/backend/modules/memory/infrastructure/delegatedMemoryStore.js'

const logger = { info() {}, warn() {}, error() {} }

function delegated(){const data=new Map();const redis={get:async k=>data.get(k)||null,set:async(k,v)=>{data.set(k,v);return 'OK'},eval:async(_script,{keys,arguments:args})=>{if((data.get(keys[0])||'')!==args[0])return 0;data.set(keys[0],args[1]);return 1}};const ports={redis,logger,loadConfig:()=>({maxPerOwner:2}),now:()=>Date.now()};return {data,ports}}

test('partial embedding responses are retried rather than permanently negative-cached',async()=>{
 let calls=0
 const g=new EmbeddingGateway({apiUrl:'https://fixture.invalid',apiKey:'fixture',model:'fixture',fetchFn:async()=>({ok:true,json:async()=>({data:++calls===1?[]:[{embedding:[1,0],index:0}]})})})
 assert.deepEqual(await g.embedBatch(['retry me']),[null])
 assert.ok((await g.embedBatch(['retry me']))[0] instanceof Float32Array)
 assert.equal(calls,2)
 g.dispose()
})

test('delegated mutations fail closed on malformed documents or missing atomic Redis support',async()=>{
 const {ports,data}=delegated(),store=createDelegatedMemoryStore(ports)
 data.set('shiloh:delegated:20','[{"unexpected":true}]')
 await assert.rejects(store.remove('20','missing'),/数据损坏/)
 assert.equal(data.get('shiloh:delegated:20'),'[{"unexpected":true}]')
 const noAtomic=createDelegatedMemoryStore({...ports,redis:{get:ports.redis.get,set:ports.redis.set}})
 await assert.rejects(noAtomic.remove('20','missing'),/原子更新/)
 assert.equal('save' in store,false,'do not expose a stale whole-document replacement API')
})
