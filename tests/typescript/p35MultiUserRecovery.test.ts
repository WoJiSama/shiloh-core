import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { migratePlatform } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { PlatformAuthority } from '../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { PlatformUsers } from '../../apps/server/bootstrap/platformUsers.js'
import { newConsoleCredential, openStandaloneAgentConsoleAuth } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'

test('one-time legacy import, frozen recovery, offline one-owner reactivation',async t=>{
  const dir=await mkdtemp(path.join(process.cwd(),'.build-recovery-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=path.join(dir,'old.sqlite'),target=path.join(dir,'restored.sqlite')
  const userFile=path.join(dir,'users.json'), snapshot=path.join(dir,'backup.json')
  const legacy=await newConsoleCredential('Owner','legacy-password')
  const raw=JSON.stringify({users:[legacy]})
  await writeFile(userFile,raw,{mode:0o600})
  const authority={isCurrent:()=>true,signal:new AbortController().signal}
  const start=async(file:string)=>{
    const db=await openDatabase(file)
    await migratePlatform(db,'apply')
    const auth=new PlatformAuthority(db,{tenantId:'one',ownerUserId:'original',agentId:'agent'})
    await auth.bootstrap()
    const users=new PlatformUsers(db,auth,()=>['hub'])
    const port=await openStandaloneAgentConsoleAuth({authority,userFile,directoryStore:users,allowSetup:true})
    return {db,auth,users,port,close:async()=>{await port.close();await db.close()}}
  }
  const old=await start(file)
  assert.equal(await readFile(userFile,'utf8'),raw)
  assert.equal((await old.users.credential('owner'))?.credential.hash,legacy.hash)
  const actor=await old.auth.authenticatedOwner('console','session',authority.signal)
  const invite=await old.users.manage(actor,{action:'invite'},()=>{})
  assert.ok('code' in invite)
  await old.db.execute("INSERT INTO resource_acl VALUES (?,?,?,?,?,?,?,?)",['one','original','original','device','hub','original','["execute"]',1])
  await old.close()
  await writeFile(userFile,'invalid')
  const root=existsSync('scripts/recover-platform.mjs')?process.cwd():path.dirname(process.cwd())
  const {runPlatformRecovery}=await import(pathToFileURL(path.join(root,'scripts/recover-platform.mjs')).href)
  const recover=(...args:string[])=>runPlatformRecovery(args,{env:{},backendDirectory:path.join(root,'dist/backend')})
  assert.equal((await recover('backup','--offline','--file',file,'--snapshot',snapshot)).tables,63)
  await recover('restore','--offline','--file',target,'--snapshot',snapshot)
  const frozen=await start(target)
  assert.equal(await frozen.users.hasUsers(),true)
  assert.equal(await frozen.users.credential('Owner'),undefined)
  await assert.rejects(frozen.users.register(legacy,()=>{}))
  assert.equal((await frozen.db.one('SELECT permissions_json FROM resource_acl'))?.permissions_json,'[]')
  await frozen.close()
  const activate=()=>recover('reactivate-owner','--offline','--file',target,'--tenant','one','--owner','original')
  await activate()
  await assert.rejects(activate())
  const recovered=await start(target)
  try {
    assert.equal((await recovered.users.credential('Owner'))?.userId,'original')
    await assert.rejects(recovered.users.register({...legacy,username:'new-user'},()=>{},invite.code))
  } finally { await recovered.close() }
})
