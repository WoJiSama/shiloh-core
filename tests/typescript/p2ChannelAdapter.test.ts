import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { createChannelApprovalActions } from '../../apps/server/bootstrap/channelApprovalActions.js'
import type { ChannelAdapterV1, ChannelOutboundV1 } from '../../packages/plugin-sdk/contracts/channelAdapterV1.js'
import { openUnifiedSqliteDatabase, runSqliteTransaction } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'
import { applyUnifiedSqliteMigrations } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.js'
import { createQqChannelAdapter } from '../../plugins/channel-qq/adapter/outbound.js'

test('QQ OneBot maps passive inbound events and sends structured text without treating plain messages as clicks', async () => {
  let sent: unknown
  const qq = createQqChannelAdapter('1001',{async send(message) { sent=message; return {state:'sent',messageId:'101'} }})
  assert.equal(qq.supportsActions,false)
  const row = {post_type:'message',message_type:'private',sub_type:'friend',self_id:1001,user_id:1002,message_id:55,
    time:1_790_000_000,message:[{type:'text',data:{text:'Hello'}}]}
  const result = qq.inbound(row)
  assert.deepEqual(result,{kind:'message',address:{accountId:'1001',conversationId:'1002',kind:'direct'},
    senderId:'1002',messageId:'55',text:'Hello'})
  assert.equal(qq.inbound({...row,self_id:1003}),null)
  assert.equal(qq.inbound({...row,sub_type:'group'}),null)
  assert.equal(qq.inbound({kind:'action',ticket:'untrusted'}),null)
  const signal = new AbortController().signal
  assert.deepEqual(await qq.outbound(result!.address,{kind:'message',text:'[CQ:at,qq=all]'},signal),{status:'sent',messageId:'101'})
  assert.deepEqual((sent as {parts:unknown}).parts,[{kind:'text',text:'[CQ:at,qq=all]'}])
  assert.deepEqual(await qq.outbound(result!.address,{kind:'card',card:{title:'Approval',body:'',actions:[
    {label:'Approve',ticket:'private-ticket'},
  ]}},signal),{status:'failed'})
})

test('two independently signed checks bind an action to an acknowledged direct delivery and a transaction', async t => {
  const db = openUnifiedSqliteDatabase({filename:':memory:'})
  t.after(()=>db.close())
  applyUnifiedSqliteMigrations(db)
  db.exec('CREATE TABLE fixture_approval (id TEXT PRIMARY KEY, status TEXT NOT NULL) STRICT')
  db.prepare('INSERT INTO fixture_approval VALUES (?,?)').run('approve-1','pending')
  const scope = {taskId:'task-1',approvalId:'approve-1'}
  const lifetime = new AbortController()
  const key = Buffer.alloc(32,21)
  const address = {kind:'direct',accountId:'bot',conversationId:'owner'} as const
  const guard = {signal:lifetime.signal,ensureCurrent:()=>lifetime.signal.throwIfAborted(),isCurrent:()=>!lifetime.signal.aborted}
  let time = 1_790_000_000_000
  let abortAfterClaim = true
  let last: ChannelOutboundV1 | undefined
  const channels = createChannelApprovalActions({db,signal:lifetime.signal,now:()=>time,allowsText:()=>true,
    authorize:({taskId,approvalId})=>taskId===scope.taskId &&
      db.prepare('SELECT status FROM fixture_approval WHERE id=?').get(approvalId)?.status==='pending',
    apply:({approvalId,decision},claim)=>runSqliteTransaction(db,()=>{
      claim()
      if (abortAfterClaim) throw new Error('fixture rollback')
      assert.equal(db.prepare("UPDATE fixture_approval SET status=? WHERE id=? AND status='pending'")
        .run(decision==='approve'?'approved':'rejected',approvalId).changes,1)
    }),
  })
  const source = 'test-channel'
  const adapter: ChannelAdapterV1 = {
    version: 1, id: source, supportsActions: true,
    inbound(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const r = raw as Record<string, unknown>
      if (r.kind !== 'action' || !r.address || typeof r.senderId !== 'string' ||
          typeof r.messageId !== 'string' || typeof r.sourceMessageId !== 'string' ||
          typeof r.ticket !== 'string' || typeof r.forwarded !== 'boolean') return null
      return raw as ReturnType<ChannelAdapterV1['inbound']>
    },
    async outbound(target, message) {
      assert.deepEqual(target, address)
      last = message
      return { status: 'sent', messageId: 'card-1' }
    },
  }
  const revoke = channels.register(source, { signingKey: key, owner: { address, senderId: 'owner' }, isCurrent: () => true, adapter })
  const details = {title:'Review',body:'Task',approveLabel:'Approve',rejectLabel:'Reject'}
  assert.deepEqual(await channels.sendApproval(source,scope,details,guard.signal),
    {messageId:'card-1',expiresAt:time+300_000})
  assert.ok(last?.kind==='card')
  const ticket = last.card.actions[0]!.ticket
  const reject = last.card.actions[1]!.ticket
  const action = {kind:'action',address,senderId:'owner',messageId:'click-1',sourceMessageId:'card-1',ticket,forwarded:false}
  const call = (payload: unknown, params?: {timestamp?: number; wrongSignature?: boolean}) => {
    const raw = Buffer.from(JSON.stringify(payload))
    const timestamp = String(params?.timestamp ?? time)
    const signature = createHmac('sha256',params?.wrongSignature ? Buffer.alloc(32,1) : key)
      .update('shiloh:channel-callback:v1\n'+source+'\n'+timestamp+'\n').update(raw).digest('base64url')
    const req = {method:'POST',headers:{'x-shiloh-channel-timestamp':timestamp,'x-shiloh-channel-signature':signature}}
    return channels.receive(source,req,raw,guard)
  }
  const denied = {code:'forbidden'}
  assert.throws(()=>call(action,{wrongSignature:true}),denied)
  assert.throws(()=>call(action,{timestamp:time-60_001}),denied)
  assert.throws(()=>call({...action,address:{...address,kind:'group'}}),denied)
  assert.throws(()=>call({...action,ticket:'A'+ticket.slice(1)}),denied)
  assert.throws(()=>call({...action,forwarded:true}),denied)
  assert.throws(()=>call({...action,sourceMessageId:'copied-card'}),denied)
  assert.throws(()=>call({...action,senderId:'not-owner'}),denied)
  assert.throws(()=>call(action),/fixture rollback/u)
  const count = () => db.prepare('SELECT COUNT(*) AS count FROM channel_action_nonces').get()?.count
  assert.equal(count(),0)
  abortAfterClaim = false
  const attempts = await Promise.allSettled([action,{...action,ticket:reject}].map(async payload=>call(payload)))
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(count(),1)
  assert.throws(()=>call({...action,ticket:reject}),denied)
  assert.equal(db.prepare('SELECT status FROM fixture_approval').get()?.status,'approved')
  db.prepare("UPDATE fixture_approval SET status='pending'").run()
  await channels.sendApproval(source,scope,details,guard.signal)
  assert.ok(last?.kind==='card')
  const rejected = {...action,ticket:last.card.actions[1]!.ticket}
  assert.deepEqual(call(rejected),{ok:true})
  assert.throws(()=>call(rejected),denied)
  assert.throws(()=>call({...action,ticket:last!.kind==='card' ? last!.card.actions[0]!.ticket : ''}),denied)
  assert.equal(db.prepare('SELECT status FROM fixture_approval').get()?.status,'rejected')
  assert.equal(count(),2)
  db.prepare("UPDATE fixture_approval SET status='pending'").run()
  await channels.sendApproval(source,scope,details,guard.signal)
  assert.ok(last?.kind==='card')
  const pending = last.card.actions[0]!.ticket
  time += 300_001
  assert.throws(()=>call({...action,ticket:pending}),denied)
  await channels.sendApproval(source,scope,details,guard.signal)
  assert.ok(last?.kind==='card')
  const retired = last.card.actions[0]!.ticket
  revoke()
  assert.throws(()=>call({...action,ticket:retired}),denied)
})
