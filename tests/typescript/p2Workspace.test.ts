import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspaceSessions } from '../../apps/server/bootstrap/standaloneWorkspaceSessions.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { openUnifiedSqliteDatabase } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import type { AgentConsoleContext, AgentConsoleRequest } from '../../packages/core/contracts/agentConsole.js'

test('workspace owner, role and focus are authoritative', async t=>{
  const db=openUnifiedSqliteDatabase({filename:':memory:'})
  t.after(()=>db.close())
  applyUnifiedSqliteMigrations(db)
  const owner={tenantId:'primary',ownerUserId:'owner',agentId:'assistant'}
  const service=createWorkspaceSessions(db,owner,Date.now,s=>!s.includes('sensitive'))
  const change=(body:AgentConsoleRequest['body'])=>service.services[1]!.handle!({body} as AgentConsoleRequest,
    {ensureCurrent(){}} as AgentConsoleContext)
  await assert.rejects(change({action:'role',name:'sensitive'}),/invalid_request/)
  await assert.rejects(change({action:'role',name:'ok',ownerUserId:'other'}),/invalid_request/)
  await change({action:'role',name:'Research'})
  await change({action:'role',name:'Review'})
  const [a,b]=service.list().roles.map(row=>String(row.personaId))
  for (const id of [a!,a!,b!]) await change({action:'session',personaId:id,title:'Conversation'})
  const sessions=service.list().sessions
  assert.equal(new Set(sessions.map(s=>s.sessionId)).size,3)
  const id=String(sessions.find(s=>s.personaId===a)!.sessionId)
  assert.throws(()=>service.bind(id,b),/forbidden/)
  assert.throws(()=>service.bind(id,undefined),/forbidden/)
  for (const override of [{tenantId:'other'},{agentId:'other'},{ownerUserId:'other'}]) {
    const other=createWorkspaceSessions(db,{...owner,...override},Date.now,()=>true)
    assert.throws(()=>other.bind(id,a),/forbidden/)
    assert.equal(other.list().sessions.length,0)
  }
  const focus={action:'focus',sessionId:id,personaId:a!,revision:1,focusDeviceId:null}
  await assert.rejects(change({...focus,focusDeviceId:'unknown'}),/forbidden/)
  await assert.rejects(change({...focus,focusDeviceId:['one','two']}),/invalid_request/)
  await change(focus)
  assert.equal(service.bind(id,a)?.revision,2)
  await assert.rejects(change(focus),/conflict/)
  assert.equal(service.bind('default',undefined),undefined)
})
