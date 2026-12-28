import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { AgentConsoleError, type AgentConsoleJson, type AgentConsoleGuard } from '../../../packages/core/contracts/agentConsole.js'
import { createClipboardStore } from '../../../packages/core/control-plane/transfers/clipboardStore.js'
import { createLocalObjectStore, LocalObjectStoreError, type LocalObjectRequest } from '../../../packages/core/control-plane/transfers/localObjectStore.js'
import { createDirectSignals } from './directSignals.js'
import type { createDeviceEnrollment } from './deviceEnrollment.js'

type Options = {
  db:DatabaseSync; directory:string; tenantId:string; ownerUserId:string; agentId:string; principalId:string
  now():number; allowsText(text:string):boolean; signal:AbortSignal
  maxDirectBytes?:number
  enrollment:ReturnType<typeof createDeviceEnrollment>
}
type Transport = {
  req:IncomingMessage; res:ServerResponse; path:string; guard:AgentConsoleGuard
  read(limit:number):Promise<Record<string,AgentConsoleJson>>
  reply(data:AgentConsoleJson):void
  consoleId?:string
}
const deny = ():never=>{throw new AgentConsoleError('forbidden')}
const invalid = ():never=>{throw new AgentConsoleError('invalid_request')}
const objectPath=/^\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u
const digest=(s:string)=>createHash('sha256').update(s).digest('hex')
export function attachment(name:string) {
  const safe=name.normalize('NFKC').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"/\\|?*]/gu,'_')
    .replace(/^[. ]+|[. ]+$/gu,'').replace(/^(?:con|aux|prn|nul|lpt[1-9]|com[1-9])(?=\.|$)/iu,'_$&')
  const display=Array.from(safe).slice(0,180).join('')||'download'
  const ascii=display.replace(/[^a-zA-Z0-9._ -]/gu,'_')
  return 'attachment; filename="'+ascii+'"; filename*=UTF-8\'\''+
    encodeURIComponent(display).replace(/['()*]/gu,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())
}
function requestFor(body:Record<string,AgentConsoleJson>):LocalObjectRequest {
  const {operation,objectId,name,size,sha256}=body
  if (operation==='upload' && Object.keys(body).length===4 && typeof name==='string' &&
      Buffer.from(name).toString()===name && typeof size==='number' && typeof sha256==='string') return {operation,name,size,sha256}
  if ((operation==='download'||operation==='delete') && Object.keys(body).length===2 && typeof objectId==='string' &&
      objectPath.test('/files/'+objectId)) return {operation,objectId}
  return invalid()
}

export function createStandaloneTransfers(options:Options) {
  const {tenantId,ownerUserId,agentId,principalId,directory,db,allowsText,now,enrollment,signal}=options
  const owner={tenantId,ownerUserId}
  const ids=[tenantId,ownerUserId,agentId,principalId] as const
  const root=join(directory,'ephemeral-v2')
  const objectRoot=join(root,'objects')
  const clipRoot=join(root,'clipboard')
  let files:ReturnType<typeof createLocalObjectStore>|undefined
  let clips:ReturnType<typeof createClipboardStore>|undefined
  const objects=():ReturnType<typeof createLocalObjectStore>=>files??=createLocalObjectStore({root:objectRoot,now,
    relayAllowed:(...args)=>direct.relayAllowed(...args)})
  const direct=createDirectSignals({db,...owner,objects,now,allowsText,...options.maxDirectBytes===undefined?{}:{maxBytes:options.maxDirectBytes}})
  const clipboard=()=>clips??=createClipboardStore({root:clipRoot,now,allowsText})
  db.prepare('INSERT OR IGNORE INTO ephemeral_owner_cleanup(tenant_id,owner_user_id,agent_id,principal_id) VALUES (?,?,?,?)').run(...ids)
  const where=' WHERE tenant_id=? AND owner_user_id=? AND agent_id=? AND principal_id=?'
  const epoch=db.prepare('SELECT generation,cleaned FROM ephemeral_owner_cleanup'+where)
  const erased=db.prepare("SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?) AND scope_key='' AND disabled=1")
  const rates=new Map<string,{start:number;count:number}>()
  const slots=new Set<symbol>()
  let closed=false
  let nextSweep=0
  function purgePending() {
    const row=epoch.get(...ids)
    if (!row) return deny()
    const generation=Number(row.generation)
    if (generation!==row.cleaned) {
      direct.clear()
      if (files || existsSync(objectRoot)) objects().purge(owner)
      if (clips || existsSync(clipRoot)) clipboard().clearOwner(owner)
      if (!db.prepare('UPDATE ephemeral_owner_cleanup SET cleaned=generation'+where+' AND generation=?')
          .run(...ids,generation).changes) return deny()
    }
    return generation
  }
  function sweep() {
    purgePending()
    if (now()<nextSweep) return
    direct.sweep()
    if (files || existsSync(objectRoot)) objects().sweep()
    if (clips || existsSync(clipRoot)) clipboard().sweep()
    nextSweep=now()+60_000
  }
  function revoke(deviceId:string) {
    if (clips || existsSync(clipRoot)) clipboard().revoke({...owner,deviceId})
  }
  function admit(id:string) {
    const t=now()
    if (rates.size>=1024) for (const [key,value] of rates) if (value.start+60_000<=t) rates.delete(key)
    const r=rates.get(id)
    if (r && r.start+60_000>t) {
      if (++r.count>180) throw new LocalObjectStoreError(429,'transfer_rate')
    } else {
      if (rates.size>=1024) throw new LocalObjectStoreError(429,'transfer_rate')
      rates.set(id,{start:t,count:1})
    }
  }
  async function handle(input:Transport) {
    const {req,res,path,read,reply,guard,consoleId}=input
    const consoleSession=consoleId!==undefined
    const token=/^Bearer ([A-Za-z0-9_-]{43})$/u.exec(req.headers.authorization??'')?.[1]
    const id=consoleSession?'console-'+digest(consoleId):req.headers['x-shiloh-device']
    if (typeof id!=='string'||!id||id.length>128 || !enrollment.secure(req,consoleSession) ||
        req.headers['content-encoding'] || (consoleSession ? !!req.headers.authorization||!!req.headers['x-shiloh-device'] :
          !token || !!req.headers['x-console-token'] || !!req.headers.cookie)) return deny()
    const actor={...owner,deviceId:id}
    const generation=purgePending()
    const active=()=>{
      guard.ensureCurrent()
      if (closed || signal.aborted || res.destroyed || generation!==epoch.get(...ids)?.generation ||
          erased.get(agentId,ownerUserId,principalId) ||
          !consoleSession && (!enrollment.authenticate(id,token!) || !enrollment.allows(id,'transfer'))) return deny()
    }
    active()
    admit(id)
    function send(value:unknown) {
      active()
      const raw=JSON.stringify(value)
      if (token && raw.includes(token) || !allowsText(raw)) return deny()
      reply(value as AgentConsoleJson)
    }
    if (path==='/direct') {
      if(consoleSession || req.method!=='POST')return deny()
      const body=await read(8192)
      active()
      if (token && JSON.stringify(body).includes(token))return deny()
      return send(direct.handle(id,body))
    }
    if (path==='/clipboard' && req.method==='POST') {
      const body=await read(6*256*1024+2048)
      active()
      if (body.action==='publish') {
        if (!allowsText(JSON.stringify(body)) || (token && JSON.stringify(body).includes(token)) ||
            (body.mode==='auto' && (consoleSession || /^(?:unknown|shiloh desktop)$/iu.test(String(body.sourceApp))))) return deny()
      }
      if (consoleSession && body.action==='setAuto') return deny()
      return send(clipboard().handle(actor,body))
    }
    if (path==='/files' && req.method==='GET') return send({objects:objects().list(actor)})
    if (path==='/files/ticket' && req.method==='POST') {
      const body=await read(4096)
      active()
      const request=requestFor(body)
      if (request.operation==='upload' && (!allowsText(request.name) || (token && request.name.includes(token)))) return deny()
      return send(objects().issue(actor,request))
    }
    const objectId=objectPath.exec(path)?.[1]
    const ticket=req.headers['x-shiloh-ticket']
    if (!objectId || typeof ticket!=='string' || !/^[A-Za-z0-9_-]{43}$/u.test(ticket)) return deny()
    if (req.method==='DELETE') {
      objects().remove(actor,objectId,ticket)
      return send({ok:true})
    }
    if (req.method!=='PUT' && req.method!=='GET') return invalid()
    if (slots.size>=12) throw new LocalObjectStoreError(429,'transfer_busy')
    const slot=Symbol()
    slots.add(slot)
    const timeout=setTimeout(()=>res.destroy(),120_000)
    timeout.unref()
    try {
      if (req.method==='PUT') {
        if (req.headers['content-type']!=='application/octet-stream' ||
            !/^\d{1,9}$/u.test(req.headers['content-length']??'') || req.headers['transfer-encoding']) return invalid()
        const bytes=req.iterator({destroyOnReturn:false}) as AsyncIterable<Uint8Array>
        const relay=direct.uploadGuard(objectId,id)
        const object=await objects().upload(actor,objectId,ticket,bytes,()=>{active();relay?.check()})
        if (object.transferId && !relay) return deny()
        relay?.complete()
        return send(object)
      }
      const {size,stream,object}=objects().download(actor,objectId,ticket,active)
      if (!allowsText(object.name)) return deny()
      active()
      res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':attachment(object.name),
        'cache-control':'private, no-store','content-length':size,'x-content-type-options':'nosniff',
        'content-security-policy':"default-src 'none'; sandbox",'cross-origin-resource-policy':'same-origin','referrer-policy':'no-referrer'})
      for await (const chunk of stream) {
        active()
        if (!res.write(chunk)) await once(res,'drain',{signal:guard.signal})
      }
      active()
      res.end()
    } finally {clearTimeout(timeout);slots.delete(slot)}
  }
  return {
    handle:async (input:Transport)=>{
      try { await handle(input) }
      catch (error) {
        if (!input.req.complete) input.req.resume()
        if (input.res.headersSent || error instanceof AgentConsoleError) throw error
        const status=error instanceof LocalObjectStoreError?error.status:(error as {statusCode?:number})?.statusCode
        if (typeof status!=='number'||![400,403,404,409,413,429,507].includes(status)) throw new AgentConsoleError('unavailable')
        input.res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'})
        input.res.end(JSON.stringify({error:({400:'invalid_request',403:'forbidden',404:'not_found',409:'conflict',
          413:'body_too_large',429:'transfer_busy',507:'insufficient_storage'} as Record<number,string>)[status]}))
      }
    },
    revoke,sweep,purgePending,
    close(){closed=true;files?.close();clips?.close();rates.clear()},
  }
}
