import test from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { PlatformUsers } from '../../apps/server/bootstrap/platformUsers.js'
import { newConsoleCredential } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'

test('directory serializes invites, tenant grants and the last active administrator',async t=>{
  const db=await openDatabase(':memory:')
  t.after(()=>db.close())
  await migratePlatform(db,'apply')
  const setup=async(tenantId:string)=>{
    const auth=new PlatformAuthority(db,{tenantId,ownerUserId:'root',agentId:'agent'})
    await auth.bootstrap()
    const users=new PlatformUsers(db,auth,()=>['hub','static'])
    await users.initialize([await newConsoleCredential('First','password-one')])
    const actor=await auth.authenticatedOwner('console','owner',new AbortController().signal)
    return {auth,users,actor}
  }
  const {auth,users,actor}=await setup('tenant')
  const other=await setup('other')
  const guard=()=>{}
  const invite=await users.manage(actor,{action:'invite'},guard)
  assert.ok('code' in invite)
  const user=await newConsoleCredential('Member','password-two')
  await assert.rejects(other.users.register(user,guard,invite.code))
  const results=await Promise.allSettled([users.register(user,guard,invite.code),users.register({...user,username:'Another'},guard,invite.code)])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const result=results.find(r=>r.status==='fulfilled')!
  assert.equal(result.status,'fulfilled')
  const {userId,capabilities}=result.value
  assert.deepEqual(capabilities,['personal.devices','personal.models','host.workspace'])
  const member=auth.forUser(userId)
  const request=()=>member.authenticatedOwner('console','session',actor.signal)
  const initial=await request()
  await assert.rejects(users.list(initial))
  await assert.rejects(other.auth.authorize(initial,'read',{kind:'agent',id:'agent'}))
  await assert.rejects(users.manage(actor,{action:'create',username:'FIRST',password:'other-password'},guard))
  const update={action:'update',userId,expectedRevision:1,disabled:false,role:'member',capabilities:['host.manage'],
    deviceAcl:{static:['administer']}}
  await users.manage(actor,update,guard)
  await assert.rejects(member.authorize(initial,'read',{kind:'workflow',id:'a'}))
  const manager=await request()
  await member.authorize(manager,'administer',{kind:'device',id:'static'})
  await assert.rejects(member.authorize(manager,'execute',{kind:'device',id:'static'}))
  await assert.rejects(users.manage(manager,{...update,role:'owner'},guard))
  await users.manage(actor,{...update,expectedRevision:2,role:'owner'},guard)
  const promoted=await request()
  const changes=await Promise.allSettled([
    users.manage(actor,{...update,userId:'root',disabled:true},guard),
    users.manage(promoted,{...update,expectedRevision:3,disabled:true},guard),
  ])
  assert.equal(changes.filter(r=>r.status==='fulfilled').length,1)
  assert.equal((await other.users.list(other.actor)).users.length,1)
  await auth.bootstrap()
  assert.equal(auth.rootScope.ownerUserId,'root')
  await assert.rejects(new PlatformAuthority(db,{tenantId:'tenant',ownerUserId:userId,agentId:'agent'}).bootstrap(), /directory root/)
  await db.execute("DELETE FROM identity_bindings WHERE tenant_id=? AND binding_kind='console'",['tenant'])
  await assert.rejects(users.hasUsers(),/binding is missing/)
  await assert.rejects(users.register(user,guard))
})
