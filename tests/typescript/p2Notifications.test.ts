import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { createStandaloneAccountPool } from '../../apps/server/bootstrap/standaloneAccountPool.js'
import { createStandaloneQuota } from '../../apps/server/bootstrap/standaloneQuota.js'
import { createNotificationPolicy } from '../../apps/server/bootstrap/notificationPolicy.js'
import type { AgentConsoleContext, AgentConsoleRequest } from '../../packages/core/contracts/agentConsole.js'

test('all background destinations are silent by default, preferences are revisioned and morning delivery survives restart once', async t=>{
  const db=openUnifiedSqliteDatabase({filename:':memory:'})
  t.after(()=>db.close())
  applyUnifiedSqliteMigrations(db)
  const scope={tenantId:'tenant',agentId:'agent',ownerUserId:'owner'}
  const now=()=>Date.UTC(2026,11,28,0,0,0)
  const quota=createStandaloneQuota(db,scope,now,{})
  const pool=createStandaloneAccountPool({db,scope,now,env:{},quota})
  const lights:string[]=[], deliveries:string[]=[]
  let muted=false
  const open=()=>createNotificationPolicy({db,...scope,now,pool,offsetHours:()=>8,quiet:()=>muted,
    light:state=>lights.push(state),deliver:async e=>{
      deliveries.push(String(e.payload.kind))
      return { deliveredChannels: [], failedChannels: [], recordedInTimeline: true }
    }})
  const policy=open()
  const save=(body:AgentConsoleRequest['body'])=>policy.services[1]!.handle!({body} as AgentConsoleRequest,
    {ensureCurrent(){}} as AgentConsoleContext)
  for(const kind of ['failure','approval','switch','service'] as const) policy.issue(kind,kind)
  await policy.tick()
  assert.deepEqual([policy.read().items,lights,deliveries],[[],[],[]])
  const initial=policy.settings()
  assert.deepEqual(initial,{alerts:false,morningBrief:false,morningTime:'08:00',accountSwitch:'auto_quiet',revision:1})
  await assert.rejects(save({...initial,morningTime:'24:00'}),/invalid_request/)
  await save({...initial,alerts:true,morningBrief:true,accountSwitch:'ask'})
  assert.equal(pool.settings().accountSwitch,'ask')
  await assert.rejects(save(initial),/conflict/)
  await policy.tick()
  await open().tick()
  policy.issue('switch','sw1')
  policy.issue('approval','one')
  policy.issue('approval','one')
  muted=true
  policy.issue('failure','error')
  assert.deepEqual(deliveries,['morning','approval'])
  assert.deepEqual(lights,['attention','approval'])
  assert.equal(policy.read().items.length,2)
})
