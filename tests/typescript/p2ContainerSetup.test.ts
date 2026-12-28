import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { readContainerSetupTicket } from '../../apps/server/bootstrap/containerSetupTicket.js'
import { createStandaloneAgentConsole } from '../../apps/server/bootstrap/standaloneAgentConsole.js'
import { openStandaloneAgentConsoleAuth } from '../../apps/server/bootstrap/standaloneAgentConsoleAuth.js'

test('container setup ticket only authorizes first-user setup and can succeed once under concurrency', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(),'shiloh-first-user-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const directory = path.join(root,'users')
  await mkdir(directory,{mode:0o700})
  const file = path.join(directory,'users.json')
  const ticketPath = path.join(root,'setup-ticket.json')
  const oldTicketPath = path.join(root,'expired-ticket.json')
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  await writeFile(ticketPath,JSON.stringify({token,expiresAt:now+60_000}),{mode:0o600})
  await writeFile(oldTicketPath,JSON.stringify({token,expiresAt:now-1}),{mode:0o600})
  assert.equal(readContainerSetupTicket(oldTicketPath)?.matches(token),false)
  assert.throws(()=>readContainerSetupTicket(path.relative(root,ticketPath)),/Invalid setup ticket file/u)
  const authority = {signal:new AbortController().signal,isCurrent:()=>true}
  async function open(containerSetup: boolean) {
    const auth = await openStandaloneAgentConsoleAuth({userFile:file,authority,containerSetup,
      setupTicket:readContainerSetupTicket(ticketPath)})
    const logs: string[] = []
    const consoleApp = createStandaloneAgentConsole({auth,authority,services:[],bindings:{list:()=>[],resolve:()=>undefined},
      frontendDir:root,host:'0.0.0.0',port:0,allowsResponse:()=>true,onRequestFailure:(_status,code)=>logs.push(code)})
    const address = await consoleApp.listen()
    const base = 'http://127.0.0.1:'+address.port
    return {base,auth,logs,async close(){ await consoleApp.close(); await auth.close() }}
  }
  const active = await open(true)
  t.after(()=>active.close())
  const state = async (base: string, headers: Record<string,string> = {}) => fetch(base+'/api/auth/state',{headers})
  const attempt = (base: string, headers: Record<string,string> = {}, username = 'admin') =>
    fetch(base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json',...headers},
      body:JSON.stringify({username,password:'valid-test-password'})})
  const key = {'x-shiloh-setup-ticket':token}
  assert.deepEqual(await (await state(active.base)).json(),{
    hasUser:false,username:null,tokenWorks:false,via:null,setupTicketRequired:true,
  })
  assert.equal((await state(active.base,key)).status,400)
  assert.equal((await state(active.base,{'x-console-token':token})).status,200)
  assert.equal((await attempt(active.base)).status,403)
  assert.deepEqual(await (await attempt(active.base,{'x-shiloh-messages':'1'})).json(),{
    error:'forbidden',message:{code:'forbidden',params:{},retryable:false},
  })
  assert.equal((await attempt(active.base,{'x-console-token':token})).status,403)
  assert.equal((await fetch(active.base+'/api/auth/setup?setupTicket='+token,
    {method:'POST',headers:key})).status,400)
  const attempts = await Promise.all([attempt(active.base,key),attempt(active.base,key,'other-admin')])
  assert.deepEqual(attempts.map(result=>result.status).sort(),[200,409])
  for (const response of attempts) {
    assert.equal((await response.text()).includes(token),false)
    assert.equal((response.headers.get('set-cookie') ?? '').includes(token),false)
  }
  const contents = await readFile(file,'utf8')
  assert.equal(JSON.parse(contents).users.length,1)
  assert.equal(contents.includes(token),false)
  assert.deepEqual(active.logs,[])
  assert.equal((await attempt(active.base,key)).status,409)
  await active.close()
  const restart = await open(true)
  t.after(()=>restart.close())
  assert.equal((await attempt(restart.base,key)).status,409)
  assert.equal((await (await state(restart.base)).json()).setupTicketRequired,undefined)
  await restart.close()
  const upgraded = await open(false)
  t.after(()=>upgraded.close())
  assert.equal((await attempt(upgraded.base,key)).status,409)
  assert.equal(await readFile(file,'utf8'),contents)
})
