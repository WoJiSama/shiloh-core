import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { blockedClipboardContent } from '../../../packages/core/control-plane/transfers/clipboardStore.js'
import { networkInterfaces } from 'node:os'
import { Readable } from 'node:stream'
import { DirectPeerPinError, sendDirect, type DirectEndpoint, type DirectHeader, type DirectIdentity } from './directTls.js'
import { directFileLimit, hubFileLimit } from './directSignals.js'

const rank={lan:0,mesh:1,public:2}
const textLimit=256*1024
const raceMs=1800
export type Peer={deviceId:string;name:string;online:boolean;fingerprint:string|null;endpoints:DirectEndpoint[]}
export type Route={endpoint:DirectEndpoint;rttMs:number}
export interface TransportStrategy {
  select(peer:Peer,routes:readonly Route[]):Route|undefined
}
export const transportStrategy:TransportStrategy={
  select(_peer,routes) {
    return [...routes].sort((a,b)=>rank[a.endpoint.kind]-rank[b.endpoint.kind]||a.rttMs-b.rttMs)[0]
  },
}
type Grant={header:DirectHeader;expiresAt:number;peerFingerprint:string}
type FileSource={size:number;sha256:string;open:()=>AsyncIterable<Uint8Array>}
type Relay={status:'relay';ticket:string;objectId:string}|{status:'delivered'|'sealed'|'relayed'}
type Remote={
  signal<T>(body:Record<string,unknown>,signal:AbortSignal):Promise<T>
  upload(objectId:string,ticket:string,source:FileSource,signal:AbortSignal):Promise<void>
  broadcast(text:string,sourceApp:string,signal:AbortSignal):Promise<void>
}
class HubRefusal extends Error {
  constructor(readonly status:number){super('Hub refused device transfer ('+status+')')}
}

/** Native adapters receive a device-scoped port. Neither the token nor any file path goes to the webview. */
export function deviceTransferPort(hub:string,deviceId:string,token:string):Remote {
  const url=new URL(hub)
  if(url.origin!==hub || !/^[\w-]{43}$/u.test(token) || !/^[\w-]{1,128}$/u.test(deviceId) ||
     (url.protocol!=='https:' && !(url.protocol==='http:' && ['[::1]','127.0.0.1','localhost'].includes(url.hostname))))
    throw new Error('Invalid device origin')
  const auth={'x-shiloh-device':deviceId,authorization:'Bearer '+token}
  async function request(path:string,body:unknown,signal:AbortSignal){
    const res=await fetch(hub+'/device/v2/'+path,{method:'POST',redirect:'error',credentials:'omit',
      headers:{...auth,'content-type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.any([signal,AbortSignal.timeout(6000)])})
    if(!res.ok){await res.body?.cancel();throw new HubRefusal(res.status)}
    return await res.json()
  }
  return {
    signal:<T>(body:Record<string,unknown>,signal:AbortSignal)=>request('direct',body,signal) as Promise<T>,
    async upload(id,ticket,source,signal){
      if(!/^[a-f0-9-]{36}$/u.test(id)||!/^[\w-]{43}$/u.test(ticket))throw new Error('Invalid relay grant')
      const options:RequestInit&{duplex:'half'}={method:'PUT',redirect:'error',credentials:'omit',
        headers:{...auth,'x-shiloh-ticket':ticket,'content-length':String(source.size),'content-type':'application/octet-stream'},
        body:source.size?Readable.toWeb(Readable.from(source.open())) as ReadableStream<Uint8Array>:new Uint8Array(),
        duplex:'half',signal:AbortSignal.any([signal,AbortSignal.timeout(120000)])}
      const res=await fetch(hub+'/device/v2/files/'+id,options)
      if(!res.ok){await res.body?.cancel();throw new HubRefusal(res.status)}
      const value=await res.json() as {objectId:string;size:number;sha256:string}
      if(value.objectId!==id||value.size!==source.size||value.sha256!==source.sha256)throw new Error('Invalid relay receipt')
    },
    async broadcast(text,sourceApp,signal){
      if(Buffer.byteLength(text)>textLimit)throw new Error('Select recipients for large content')
      await request('clipboard',{action:'publish',entryId:randomUUID(),sourceApp,text,mode:'manual'},signal)
    },
  }
}
type Options={identity:DirectIdentity;deviceId:string;hub:Remote;publicEnabled?:boolean;maxBytes?:number
  strategy?:TransportStrategy;now?:()=>number;send?:typeof sendDirect;intervalMs?:number
  announce:()=>DirectEndpoint[];network?:()=>string}
const same=(a:DirectEndpoint,b:DirectEndpoint)=>a.host===b.host&&a.kind===b.kind&&a.port===b.port
const snapshot=()=>JSON.stringify(Object.entries(networkInterfaces()).map(([key,list])=>[key,list?.map(n=>n.cidr)]))
const securityError=(e:unknown)=>e instanceof DirectPeerPinError || e instanceof HubRefusal&&e.status!==409
export function createDirectTransferEngine(options:Options) {
  const {identity,deviceId,hub,publicEnabled=false,strategy=transportStrategy,now=Date.now,
    send=sendDirect,intervalMs=90000,network=snapshot,maxBytes=directFileLimit}=options
  if(!Number.isSafeInteger(intervalMs)||intervalMs<60000||intervalMs>120000||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>16*1024**3)
    throw new Error('Invalid direct settings')
  const fingerprint=createHash('sha256').update(new X509Certificate(identity.cert).raw).digest('hex')
  const cache=new Map<string,{pin:string;route:Route;until:number}>()
  let lastNetwork=network(),controller=new AbortController(),closed=false
  let poll:ReturnType<typeof setInterval>|undefined,watch:ReturnType<typeof setInterval>|undefined
  let pending:Promise<void>|undefined
  const peers=(signal:AbortSignal)=>hub.signal<{peers:Peer[];maxBytes:number}>({action:'peers'},signal)
  const announce=(signal:AbortSignal)=>hub.signal({action:'register',fingerprint,publicEnabled,endpoints:options.announce()},signal)
  function current(peer:Peer){
    const entry=cache.get(peer.deviceId)
    if(entry && entry.until>now() && entry.pin===peer.fingerprint && peer.online &&
      peer.endpoints.some(e=>same(e,entry.route.endpoint)))return entry.route
    cache.delete(peer.deviceId)
  }
  async function grant(peer:Peer,purpose:'probe'|'file',id:string,sha256:string,size:number,signal:AbortSignal) {
    const g=await hub.signal<Grant>({action:'issue',transferId:id,toDeviceId:peer.deviceId,purpose,size,sha256},signal)
    const h=g.header
    if(!peer.fingerprint||peer.fingerprint!==g.peerFingerprint||h.purpose!==purpose||h.transferId!==id||
      h.fromDeviceId!==deviceId||h.toDeviceId!==peer.deviceId||h.sha256!==sha256||h.size!==size)throw new HubRefusal(403)
    return g
  }
  async function race(peer:Peer,signal:AbortSignal,exclude?:DirectEndpoint) {
    const candidates=peer.endpoints.filter(e=>(publicEnabled||e.kind!=='public')&&(!exclude||!same(e,exclude))).slice(0,8)
    if(!peer.online||!peer.fingerprint||!candidates.length)return
    const group=new AbortController(),child=AbortSignal.any([signal,group.signal])
    const found:Route[]=[]
    let failure:unknown
    await new Promise<void>(resolve=>{
      let left=candidates.length,finished=false
      function done(){
        if(finished)return
        finished=true
        clearTimeout(timer)
        signal.removeEventListener('abort',done)
        group.abort()
        resolve()
      }
      const timer=setTimeout(done,raceMs)
      signal.addEventListener('abort',done,{once:true})
      for(const endpoint of candidates)void (async()=>{
        try {
          const g=await grant(peer,'probe',randomUUID(),'0'.repeat(64),0,child)
          const start=performance.now()
          await send({identity,endpoint,header:g.header,peerFingerprint:g.peerFingerprint,signal:child,publicEnabled,maxBytes})
          if(finished)return
          found.push({endpoint,rttMs:Math.round(performance.now()-start)})
          if(endpoint.kind==='lan' && candidates.filter(e=>e.kind==='lan').length===1)done()
        }catch(error){if(!finished && securityError(error))failure=error}
        finally{if(--left===0)done()}
      })()
    })
    signal.throwIfAborted()
    if(!found.length && failure)throw failure
    const winner=strategy.select(peer,found)
    if(winner && !found.includes(winner))throw new Error('Unverified route selection')
    if(winner)cache.set(peer.deviceId,{pin:peer.fingerprint,route:winner,until:now()+intervalMs})
    return winner
  }
  async function refresh(){
    if(closed)throw new Error('Transfer engine closed')
    const signal=controller.signal
    await announce(signal)
    const {peers:devices}=await peers(signal)
    for(const id of cache.keys())if(!devices.some(d=>d.deviceId===id))cache.delete(id)
    for(let offset=0;offset<devices.length;offset+=4){
      signal.throwIfAborted()
      await Promise.allSettled(devices.slice(offset,offset+4).map(async peer=>{
        cache.delete(peer.deviceId)
        await race(peer,signal)
      }))
    }
  }
  function tick(){
    if(!pending){
      const work=refresh().finally(()=>{if(pending===work)pending=undefined})
      pending=work
    }
    return pending
  }
  function changed(){
    controller.abort()
    controller=new AbortController()
    pending=undefined
    lastNetwork=network()
    cache.clear()
    return tick()
  }
  async function transfer(toDeviceId:string,source:FileSource,cancel=AbortSignal.timeout(3600000)) {
    if(closed||toDeviceId===deviceId||!Number.isSafeInteger(source.size)||source.size<0||source.size>maxBytes||
      !/^[a-f0-9]{64}$/u.test(source.sha256))throw new Error('Invalid direct file or size limit exceeded')
    if(network()!==lastNetwork)await changed()
    const signal=AbortSignal.any([controller.signal,cancel])
    const {peers:devices,maxBytes:hubLimit}=await peers(signal)
    const selected=devices.find(d=>d.deviceId===toDeviceId)
    if(!selected)throw new HubRefusal(403)
    const peer=selected
    const {sha256,size}=source,transferId=randomUUID()
    if(size>hubLimit)throw new Error('Direct file size exceeds the configured limit')
    let granted=false
    const cached=current(peer)
    let route=cached ?? await race(peer,signal)
    if(route){
      try{
        const g=await grant(peer,'file',transferId,sha256,size,signal)
        granted=true
        async function attempt(endpoint:DirectEndpoint,reprobe:boolean):Promise<boolean>{
          let submitted=false
          const limit=new AbortController()
          let ready=false
          const timeout=setTimeout(()=>limit.abort(),raceMs)
          async function* contents(){yield* source.open()}
          try{
            await send({identity,endpoint,peerFingerprint:g.peerFingerprint,header:g.header,stream:contents(),maxBytes,
              signal:AbortSignal.any([signal,limit.signal]),publicEnabled,onHeader:()=>{submitted=true},onReady:()=>{ready=true;clearTimeout(timeout)}})
            return true
          }catch(error){
            signal.throwIfAborted()
            cache.delete(toDeviceId)
            if(securityError(error))throw error
            if(reprobe && !ready && !submitted){
              route=await race(peer,signal)
              if(route)return attempt(route.endpoint,false)
            }
            return false
          }finally{clearTimeout(timeout)}
        }
        if(await attempt(route.endpoint,!!cached))return {transferId,status:'delivered',route:route.endpoint.kind}
      }catch(error){if(!(error instanceof HubRefusal && error.status===409))throw error}
    }
    signal.throwIfAborted()
    const tooLarge=()=>new Error('Direct connection unavailable. Hub relay limit is 50 MiB.')
    if(size>hubFileLimit && !granted)throw tooLarge()
    // The receiver may already have committed before the last TLS acknowledgement was lost.
    // Fallback returns that record first and cannot allocate an oversized relay.
    const fallback=await hub.signal<Relay>({action:'fallback',transferId,toDeviceId,sha256,size},signal)
      .catch((error:unknown)=>{
        if(error instanceof HubRefusal && error.status===413)throw tooLarge()
        throw error
      })
    if(fallback.status==='relay'){
      if(size>hubFileLimit)throw tooLarge()
      await hub.upload(fallback.objectId,fallback.ticket,source,signal)
      return {transferId,status:'relayed',route:'hub'}
    }
    if(!['delivered','relayed','sealed'].includes(fallback.status))throw new HubRefusal(409)
    return {transferId,status:fallback.status,route:fallback.status==='relayed'?'hub':'direct'}
  }
  return {
    transfer,refresh:tick,networkChanged:changed,
    routes:()=>[...cache.entries()].filter(([,v])=>v.until>now()).map(([id,v])=>({deviceId:id,...v.route})),
    async start(){
      if(poll||closed)throw new Error('Invalid transfer engine lifecycle')
      poll=setInterval(()=>{void tick().catch(()=>cache.clear())},intervalMs)
      watch=setInterval(()=>{if(network()!==lastNetwork)void changed().catch(()=>cache.clear())},1500)
      poll.unref();watch.unref()
      await tick()
    },
    async close(){
      closed=true
      controller.abort()
      clearInterval(poll);clearInterval(watch)
      cache.clear()
      await hub.signal({action:'register',fingerprint,publicEnabled:false,endpoints:[]},AbortSignal.timeout(3000))
    },
    async text(text:string,sourceApp:string,targets:readonly string[]=[]){
      if(closed)throw new Error('Transfer engine closed')
      if(blockedClipboardContent(sourceApp,text))throw new Error('Clipboard content blocked')
      if(!targets.length && Buffer.byteLength(text)<=textLimit)return hub.broadcast(text,sourceApp,controller.signal)
      if(!targets.length)throw new Error('Choose a destination for large text')
      const data=Buffer.from(text)
      const sha256=createHash('sha256').update(data).digest('hex')
      const results=[]
      for(const target of new Set(targets))results.push(await transfer(target,{size:data.length,sha256,async *open(){yield data}}))
      return results
    },
    receiver:{
      async redeem(header:DirectHeader,peerFingerprint:string){
        await hub.signal({action:'redeem',header,peerFingerprint},controller.signal)
      },
      async seal({transferId,sha256,size}:DirectHeader){
        await hub.signal({action:'seal',transferId,sha256,size},controller.signal)
      },
      async receipt({transferId,sha256,size}:DirectHeader){
        await hub.signal({action:'receipt',transferId,sha256,size},controller.signal)
      },
    },
  }
}
