import { createHash, randomBytes } from 'node:crypto'
import { BlockList } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { LocalObjectStoreError, type LocalObjectStore } from '../../../packages/core/control-plane/transfers/localObjectStore.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { allowedAddress, validPublicDns, type DirectEndpoint, type DirectHeader } from './directTls.js'

const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const HASH=/^[a-f0-9]{64}$/u
const loopbackNet=new BlockList()
loopbackNet.addSubnet('127.0.0.0',8)
loopbackNet.addAddress('::1','ipv6')
const sha=(value:string)=>createHash('sha256').update(value).digest('hex')
function reject(status=403):never { throw new LocalObjectStoreError(status,'invalid_direct_request') }
function exact(body:unknown,keys:string):asserts body is Record<string,unknown>{
  if(!body || typeof body!=='object' || Array.isArray(body) ||
     Object.keys(body).sort().join(' ')!==keys.split(' ').sort().join(' ') || Object.keys(body).length!==keys.split(' ').length) reject(400)
}
export function directEndpoint(item:unknown,publicEnabled:boolean):DirectEndpoint {
  exact(item,'host kind port')
  const {kind,host,port}=item
  if(typeof host!=='string'||!host||host.length>253||host.includes('%')||host==='100.100.100.200'||typeof port!=='number'||
    !Number.isInteger(port)||port<1024||port>65535||!['lan','mesh','public'].includes(String(kind))||typeof kind!=='string')reject(400)
  if(kind==='public'){
    if(!publicEnabled || !(allowedAddress(host,true)||validPublicDns(host))) reject()
  } else if(!allowedAddress(host,false) || loopbackNet.check(host,host.includes(':')?'ipv6':'ipv4')) reject()
  return {kind:kind as DirectEndpoint['kind'],host:host.toLowerCase(),port}
}

type Device={deviceId:string;name:string;fingerprint:string|null;last_seen:number|null;endpoints:string|null}
type Row={sender:string;recipient:string;transfer_id:string;purpose:string;size:number;sha256:string;ticket_hash:string|null
  from_pin:string|null;to_pin:string|null;status:string;expires_at:number;object_id:string|null}
type Options={db:DatabaseSync;tenantId:string;ownerUserId:string;now:()=>number;objects:()=>LocalObjectStore;maxBytes?:number;
  allowsText:(text:string)=>boolean}
export const hubFileLimit=50*1024**2
export const directFileLimit=2*1024**3
const lifetime=7*86400000
const priority={lan:0,mesh:1,public:2}

/** Device-authenticated control plane only. A ticket grants a single TLS stream, never a Hub upload. */
export function createDirectSignals({db,tenantId,ownerUserId,now,objects,allowsText,maxBytes=directFileLimit}:Options){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>16*1024**3)throw new Error('Invalid direct file limit')
  const scope=[tenantId,ownerUserId] as const
  const where=' WHERE tenant_id=? AND owner_user_id=?'
  const key=where+' AND transfer_id=?'
  const select=`SELECT d.device_id deviceId,d.name,r.fingerprint,r.last_seen,r.endpoints FROM enrolled_devices d
    JOIN device_invitations i ON i.id=d.invitation_id AND i.tenant_id=d.tenant_id AND i.owner_user_id=d.owner_user_id
    LEFT JOIN direct_devices r ON r.device_id=d.device_id AND r.tenant_id=d.tenant_id AND r.owner_user_id=d.owner_user_id
    WHERE d.tenant_id=? AND d.owner_user_id=? AND d.status='approved' AND d.token_hash IS NOT NULL AND i.preauthorized=0`
  const find=db.prepare(select+' AND d.device_id=?')
  function device(id:unknown) {
    if(typeof id!=='string'||id.length>128)reject()
    const result=find.get(...scope,id) as unknown as Device|undefined
    if(!result)reject()
    return result
  }
  function online(d:Device) {
    return !!d.fingerprint && d.last_seen!==null && d.last_seen<=now() && d.last_seen+150_000>now()
  }
  const lookup=db.prepare('SELECT * FROM direct_transfers'+key)
  function existing(id:unknown) {
    if(typeof id!=='string'||!UUID.test(id))reject(400)
    return lookup.get(...scope,id) as unknown as Row|undefined
  }
  function stale(id:string) {
    // A route change invalidates unused tickets. A verified stream may still finish, or
    // the sender can claim the relay atomically. Enrollment revocation blocks both.
    db.prepare("UPDATE direct_transfers SET ticket_hash=NULL"+where+
      " AND (sender=? OR recipient=?) AND status='issued'").run(...scope,id,id)
  }
  function sweep(){
    db.prepare("DELETE FROM direct_transfers WHERE expires_at<=?").run(now())
    db.prepare("UPDATE direct_devices SET endpoints='[]' WHERE last_seen<=? AND endpoints!='[]'").run(now()-150_000)
  }
  function handle(actor:string,body:Record<string,unknown>) {
    const self=device(actor),at=now()
    if(body.action==='register'){
      exact(body,'action fingerprint publicEnabled endpoints')
      const {fingerprint,publicEnabled,endpoints}=body
      if(typeof fingerprint!=='string'||!HASH.test(fingerprint)||typeof publicEnabled!=='boolean'||
        !Array.isArray(endpoints)||endpoints.length>8||!allowsText(JSON.stringify(endpoints)))reject(400)
      if(self.fingerprint && self.fingerprint!==fingerprint)reject()
      const candidates=endpoints.map(item=>directEndpoint(item,publicEnabled))
        .sort((a,b)=>priority[a.kind]-priority[b.kind])
      if(new Set(candidates.map(c=>JSON.stringify([c.host,c.port]))).size!==candidates.length)reject(400)
      const raw=JSON.stringify(candidates)
      if(self.endpoints!==raw)stale(actor)
      if(db.prepare('SELECT 1 FROM direct_devices'+where+' AND fingerprint=? AND device_id!=?').get(...scope,fingerprint,actor))reject()
      db.prepare(`INSERT INTO direct_devices VALUES (?,?,?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,device_id)
        DO UPDATE SET last_seen=excluded.last_seen,endpoints=excluded.endpoints`).run(...scope,actor,fingerprint,raw,at)
      return {ok:true}
    }
    if(body.action==='peers'){
      exact(body,'action')
      const peers=(db.prepare(select+' AND d.device_id!=? ORDER BY d.device_id LIMIT 256').all(...scope,actor) as unknown as Device[])
        .map(d=>({deviceId:d.deviceId,name:d.name,online:online(d),fingerprint:online(d)?d.fingerprint:null,
          endpoints:online(d) && d.endpoints?JSON.parse(d.endpoints) as DirectEndpoint[]:[]}))
      return {peers,maxBytes}
    }
    if(body.action==='redeem'){
      exact(body,'action header peerFingerprint')
      exact(body.header,'ticket transferId fromDeviceId toDeviceId sha256 size purpose')
      const h=body.header,row=existing(h.transferId)
      if(!row || row.status!=='issued' || row.expires_at<=at || row.recipient!==actor || h.toDeviceId!==actor ||
        h.fromDeviceId!==row.sender || row.purpose!==h.purpose || row.size!==h.size || row.sha256!==h.sha256 ||
        typeof h.ticket!=='string'||!/^[\w-]{43}$/u.test(h.ticket)||sha(h.ticket)!==row.ticket_hash ||
        row.from_pin!==body.peerFingerprint||row.to_pin!==self.fingerprint)reject()
      const source=device(row.sender)
      if(!online(self)||!online(source)||source.fingerprint!==row.from_pin)reject()
      const probe=row.purpose==='probe'
      const used=db.prepare("UPDATE direct_transfers SET ticket_hash=NULL,status=?,expires_at=?"+key+" AND status='issued' AND ticket_hash=?")
        .run(probe?'delivered':'streaming',at+(probe?30000:3600000),...scope,row.transfer_id,row.ticket_hash)
      if(!used.changes)reject()
      return {ok:true}
    }
    const {transferId,sha256,size}=body
    if(typeof transferId!=='string'||!UUID.test(transferId)||typeof sha256!=='string'||!HASH.test(sha256)||
        typeof size!=='number'||!Number.isSafeInteger(size)||size<0)reject(400)
    const prior=existing(transferId)
    if(prior && (prior.sha256!==sha256||prior.size!==size||prior.expires_at<=at||prior.status==='revoked'))reject()
    if(body.action==='seal'||body.action==='receipt'){
      exact(body,'action transferId sha256 size')
      if(!prior || prior.purpose!=='file'||prior.recipient!==actor)reject()
      device(prior.sender)
      if(prior.status==='delivered')return {ok:true}
      if(body.action==='seal'){
        if(prior.status==='sealed')return {ok:true}
        if(!['streaming','relayed'].includes(prior.status))reject(409)
        db.prepare("UPDATE direct_transfers SET status='sealed',expires_at=?"+key).run(at+lifetime,...scope,transferId)
      }else{
        if(prior.status!=='sealed')reject(409)
        db.prepare("UPDATE direct_transfers SET status='delivered',received_at=?,expires_at=?"+key).run(at,at+lifetime,...scope,transferId)
      }
      return {ok:true}
    }
    const to=device(body.toDeviceId)
    if(to.deviceId===actor || prior && (prior.sender!==actor || prior.recipient!==to.deviceId))reject()
    if(!prior && Number(db.prepare('SELECT count(*) n FROM direct_transfers'+where).get(...scope)?.n)>=32768)reject(429)
    if(body.action==='issue'){
      exact(body,'action purpose toDeviceId sha256 size transferId')
      const purpose=body.purpose
      if(purpose!=='file'&&purpose!=='probe'||purpose==='probe'&&(size!==0||sha256!=='0'.repeat(64)))reject(400)
      if(size>maxBytes)reject(413)
      if(prior || !online(self)||!online(to)||!to.endpoints||to.endpoints==='[]')reject(409)
      const ticket=randomBytes(32).toString('base64url'),expiresAt=at+30000
      const header:DirectHeader={ticket,transferId,fromDeviceId:actor,toDeviceId:to.deviceId,sha256,size,purpose}
      db.prepare("INSERT INTO direct_transfers VALUES (?,?,?,?,?,?,?,?,?,?,?,'issued',?,?,NULL,NULL)")
        .run(...scope,transferId,actor,to.deviceId,purpose,size,sha256,sha(ticket),self.fingerprint,to.fingerprint,at,expiresAt)
      return {header,expiresAt,peerFingerprint:to.fingerprint}
    }
    if(body.action!=='fallback')reject(400)
    exact(body,'action transferId toDeviceId sha256 size')
    if(prior && prior.purpose!=='file')reject()
    if(prior && ['sealed','delivered','relayed'].includes(prior.status))return {status:prior.status}
    if(size>hubFileLimit || size>maxBytes)reject(413)
    if(prior && !['issued','streaming'].includes(prior.status))reject(409)
    // Fallback and seal are mutually exclusive. After the transition even a late direct finish cannot publish.
    const grant=objects().issue({tenantId,ownerUserId,deviceId:actor},{operation:'upload',name:transferId+'.bin',
      size,sha256,transferId,recipient:to.deviceId})
    if(!prior)db.prepare("INSERT INTO direct_transfers VALUES (?,?,?,?,?,'file',?,?,NULL,NULL,NULL,'relay',?,?,?,NULL)")
      .run(...scope,transferId,actor,to.deviceId,size,sha256,at,at+180000,grant.objectId)
    else db.prepare("UPDATE direct_transfers SET ticket_hash=NULL,status='relay',object_id=?,expires_at=?"+key)
      .run(grant.objectId,at+180000,...scope,transferId)
    return {status:'relay',...grant}
  }
  return {
    handle:(id:string,body:Record<string,unknown>)=>runSqliteTransaction(db,()=>handle(id,body)),
    relayAllowed(objectId:string,id:string,from:string,to:string) {
      const row=existing(id)
      return !!row && row.sender===from && row.recipient===to && row.object_id===objectId && row.expires_at>now() &&
        ['relayed','sealed'].includes(row.status) && !!find.get(...scope,from) && !!find.get(...scope,to)
    },
    uploadGuard(objectId:string,actor:string){
      const row=db.prepare('SELECT * FROM direct_transfers'+where+' AND object_id=?').get(...scope,objectId) as unknown as Row|undefined
      if(!row)return undefined
      const check=()=>{
        device(row.recipient)
        const record=existing(row.transfer_id)
        if(!record||record.sender!==actor||record.status!=='relay'||record.expires_at<=now()||record.object_id!==objectId)reject()
      }
      check()
      return {check,complete(){
        check()
        db.prepare("UPDATE direct_transfers SET status='relayed',expires_at=?"+key).run(now()+lifetime,...scope,row.transfer_id)
      }}
    },
    clear(){
      db.prepare('DELETE FROM direct_devices'+where).run(...scope)
      db.prepare('DELETE FROM direct_transfers'+where).run(...scope)
    },
    sweep,
  }
}
