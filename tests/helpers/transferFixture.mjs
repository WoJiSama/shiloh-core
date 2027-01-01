import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {importBilibiliHost as load} from './bilibiliQualitySource.mjs'

const {initializeStandardHost,openStandardHost}=await load('bootstrap/standaloneStandardHost.js')
const {readStandaloneAgentConfig}=await load('bootstrap/standaloneAgentConfig.js')
const hash=b=>createHash('sha256').update(b).digest('hex')

export async function fixture(t) {
  const root=fs.mkdtempSync(path.join(fs.realpathSync(process.env.SHILOH_TEST_PRIVATE_ROOT||'.'),'.build-r7b-'))
  let opened
  t.after(async()=>{await opened?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})})
  const file=path.join(root,'agent-config.sqlite')
  initializeStandardHost(file)
  const config=readStandaloneAgentConfig(file,{})
  config.console={...config.console,port:0}
  const stopped=new AbortController()
  const host=await openStandardHost(config, { hostMode: 'compat', signal:stopped.signal,onLost:()=>stopped.abort()})
  opened=host
  const endpoint='http://127.0.0.1:'+host.address.port
  const call=(url,data,headers={},method=data===undefined?'GET':'POST')=>fetch(endpoint+url,{
    method,signal:AbortSignal.timeout(10_000),headers:{'content-type':'application/json',...headers},
    ...data!==undefined?{body:Buffer.isBuffer(data)?data:JSON.stringify(data)}:{}})
  const good=async promise=>{const r=await promise; const body=await r.text();assert.equal(r.status,200,body);return JSON.parse(body)}
  const setup=await call('/api/auth/setup',{username:'operator',password:'test-only-transfer-password'})
  const cookie=setup.headers.get('set-cookie').split(';')[0]
  const owner=(url,data)=>good(call('/api/enrollment'+url,data,{cookie}))
  async function device(headless=false) {
    const {bootstrap}=await owner('/invite',{kind:headless?'HostAgent':'Desktop',preauthorizeLinux:headless})
    const token=randomBytes(32).toString('base64url')
    const {deviceId,verificationCode}=await good(call('/device/v2/enroll',{
      invitationId:bootstrap.invitationId,secret:bootstrap.secret,tokenSha256:hash(token),platform:'linux',name:'transfer device'}))
    if(!headless)await owner('/decision',{decision:'approve',deviceId,verificationCode})
    const headers={authorization:'Bearer '+token,'x-shiloh-device':deviceId}
    const send=(url,data,extra,method)=>call('/device/v2/'+url,data,{...headers,...extra},method)
    return {send,id:deviceId,headers,revoke:()=>owner('/decision',{decision:'revoke',deviceId})}
  }
  const web=(url,data,extra,method)=>call('/api/transfers/'+url,data,{cookie,'x-shiloh-transfer':'1',...extra},method)
  return {device,web,good,call,cookie,host,config,endpoint,root}
}
