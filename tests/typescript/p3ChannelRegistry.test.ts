import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import type { AuthorizationContext } from '../../packages/core/contracts/authorization.js'
import type { ChannelOutboundV1 } from '../../packages/plugin-sdk/contracts/channelAdapterV1.js'
import { ChannelNodeRegistry, channelSignature, type ChannelNodeHandlers } from '../../packages/core/control-plane/channels/infrastructure/channelNodeRegistry.js'
import { createRemoteChannelAdapter } from '../../packages/core/control-plane/channels/infrastructure/remoteChannelAdapter.js'
import { openDatabase } from '../../packages/core/storage-sql/sql/infrastructure/database.js'
import { identityTables, migrate } from '../../packages/core/storage-sql/sql/infrastructure/schema.js'
import { nodeTables } from '../../packages/core/storage-sql/sql/infrastructure/migrations.js'
import { createQqGatewayAdapter } from '../../plugins/channel-qq/adapter/gatewayAdapter.js'

const scope = { tenantId: 'tenant', ownerUserId: 'owner', actorUserId: 'owner' }
const now = 1_798_000_000_000
const signal = new AbortController().signal
const senderId = '123450'
const accountId = '123451'
const address = { accountId, conversationId: senderId, kind: 'direct' } as const
const approval = { taskId: 'task', approvalId: 'approval' }
const binding = 'qq-fixture'

async function fixture(extra: Partial<ChannelNodeHandlers> = {}) {
  const db = await openDatabase(':memory:')
  await migrate(db, 'apply', [{ version: 27, tables: [...identityTables, ...nodeTables] }])
  let clock = now
  const sent: ChannelOutboundV1[] = []
  const key = randomBytes(32)
  const handlers: ChannelNodeHandlers = {
    async authorize(principalId, requestSignal): Promise<AuthorizationContext> {
      return { ...scope, principalId, agentId: 'agent', source: 'channel', role: 'owner', trustDomain: 'owner',
        policyRevision: 1, grantGeneration: 1, signal: requestSignal }
    },
    async handleMessage(text) { return 'reply ' + text },
    async handleCommand(command) { return command.name + ' ' + command.target },
    async applyApproval() { return true },
    async webApprovalUrl() { return 'https://console.example/approvals/task' },
    ...extra,
  }
  const registry = new ChannelNodeRegistry(db, scope, handlers, () => clock)
  function payload(value: unknown) {
    const raw = Buffer.from(JSON.stringify(value))
    const timestamp = String(clock)
    return { raw, headers: { timestamp, signature: channelSignature(key, 'inbound', binding, timestamp, raw) } }
  }
  async function register(quoted: boolean) {
    let sequence = 5000
    const adapter = createQqGatewayAdapter(accountId, async (_conversationId, text) => {
      sent.push({ kind: 'message', text })
      return ++sequence
    })
    return registry.register({ nodeId: binding, adapter, owner: { senderId, address }, signingKey: key, supportsQuotedReplies: quoted })
  }
  const packet = (parts: object[], changes = {}) => ({ post_type: 'message', message_type: 'private', sub_type: 'friend',
    user_id: senderId, self_id: accountId, message_id: '9001', sender: { user_id: senderId }, message: parts, ...changes })
  return { db, registry, key, sent, register, packet, payload, advance(ms: number) { clock += ms }, async receive(value: unknown) {
    const { headers, raw } = payload(value)
    return registry.receive(binding, headers, raw, signal)
  } }
}

test('only a loop-limit ticket permits an extra round and the exact Web route is bound to the run', async () => {
  const seen: string[] = []
  let link = 'https://console.example/#/tasks?view=workflows&runId=task'
  const f = await fixture({ async applyApproval(input) { seen.push(input.decision); return true },
    async webApprovalUrl() { return link } })
  try {
    const details = {title:'Review',body:'Only this step'}
    const unregister = await f.register(false)
    assert.equal((await f.registry.sendApproval(binding, approval, details, signal)).mode, 'web')
    link += '-other'
    await assert.rejects(f.registry.sendApproval(binding, approval, details, signal))
    unregister()
    const ticketFixture = await fixture({ async applyApproval(input) { seen.push(input.decision); return true } })
    await ticketFixture.register(true)
    for (const extra of [false, true]) {
      const result = await ticketFixture.registry.sendApproval(binding, extra ? { ...approval, allowExtraRound:true } : approval, details, signal)
      const message = ticketFixture.sent.at(-1)
      assert.ok(message?.kind === 'message' && result.delivery.status === 'sent')
      const nonce = message.text.match(/\/approval ([A-Za-z0-9_-]{43})\.approve/u)?.[1]
      assert.ok(nonce)
      const packet = ticketFixture.packet([{type:'reply',data:{id:result.delivery.messageId}},
        {type:'text',data:{text:'/approval ' + nonce + '.add_round'}}])
      if (extra) await ticketFixture.receive(packet)
      await assert.rejects(ticketFixture.receive(packet))
    }
    ticketFixture.registry.close()
    await ticketFixture.db.close()
    assert.deepEqual(seen,['add_round'])
  } finally { f.registry.close(); await f.db.close() }
})

test('QQ approval proves an exact direct quote from the authenticated owner and consumes one nonce', async () => {
  const seen: string[] = []
  const f = await fixture({ async applyApproval(value, ctx, tx) {
    assert.equal(ctx.principalId, senderId)
    await tx.one('SELECT node_id FROM channel_nodes WHERE tenant_id = ? AND owner_user_id = ? AND node_id = ?', ['tenant', 'owner', binding])
    seen.push(value.approvalId + ' ' + value.decision)
    return true
  } })
  try {
    await f.register(true)
    const sent = await f.registry.sendApproval(binding, approval, { title: 'Approve task', body: 'Review it' }, signal)
    assert.equal(sent.mode, 'quote')
    assert.equal(sent.delivery.status, 'sent')
    const outgoing = f.sent[0]
    assert.ok(outgoing?.kind === 'message')
    const nonce = outgoing.text.match(/\/approval ([A-Za-z0-9_-]{43}\.approve)/u)?.[1]
    assert.ok(nonce)
    const parts = [{ type: 'reply', data: { id: '5001' } }, { type: 'text', data: { text: '/approval ' + nonce } }]
    await assert.rejects(f.receive(f.packet(parts, { sub_type: 'group' })), /denied/u)
    await assert.rejects(f.receive(f.packet(parts, { user_id: '123456' })), /denied/u)
    await assert.rejects(f.receive(f.packet([{ type: 'reply', data: { id: '5002' } }, parts[1]!])), /denied/u)
    await assert.rejects(f.receive(f.packet(parts.slice(1))), /denied/u)
    await assert.rejects(f.receive(f.packet([...parts, { type: 'forward', data: {} }])), /denied/u)
    const results = await Promise.allSettled([f.receive(f.packet(parts)), f.receive(f.packet(parts))])
    assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
    assert.deepEqual(seen, ['approval approve'])
  } finally { f.registry.close(); await f.db.close() }
})

test('failed approval dispatch rolls back claim and Web fallback sends no quote ticket', async () => {
  let permitted = false
  const f = await fixture({ async applyApproval() { return permitted } })
  try {
    const close = await f.register(true)
    await f.registry.sendApproval(binding, approval, { title: 'Review', body: 'body' }, signal)
    const outgoing = f.sent[0]
    assert.ok(outgoing?.kind === 'message')
    const ticket = outgoing.text.match(/\/approval ([A-Za-z0-9_-]{43}\.reject)/u)?.[1]
    assert.ok(ticket)
    const event = f.packet([{ type: 'reply', data: { id: '5001' } }, { type: 'text', data: { text: '/approval ' + ticket } }])
    await assert.rejects(f.receive(event), /denied/u)
    permitted = true
    assert.deepEqual(await f.receive(event), { kind: 'approval' })
    await f.registry.disable(binding)
    await assert.rejects(f.receive(event), /denied/u)
    close()
  } finally { f.registry.close(); await f.db.close() }

  const web = await fixture()
  try {
    await web.register(false)
    const result = await web.registry.sendApproval(binding, approval, { title: 'Review', body: 'body' }, signal)
    assert.equal(result.mode, 'web')
    assert.deepEqual(web.sent, [{ kind: 'message', text: 'Review\nbody\nhttps://console.example/approvals/task' }])
  } finally { web.registry.close(); await web.db.close() }
})

test('signed remote node routes commands, suppresses duplicate messages and sends notices', async () => {
  const f = await fixture()
  const sent: string[] = []
  try {
    const adapter = createRemoteChannelAdapter({ nodeId: binding, endpoint: 'http://127.0.0.1/outbound', signingKey: f.key,
      now: () => now, fetch: async (_url, init) => {
        const headers = new Headers(init?.headers)
        const body = init?.body as Uint8Array
        assert.equal(headers.get('x-shiloh-channel-signature'), channelSignature(f.key, 'outbound', binding, String(now), body))
        sent.push(JSON.parse(Buffer.from(body).toString('utf8')).message.text)
        return Response.json({ status: 'sent', messageId: '1122' })
      } })
    await f.registry.register({ nodeId: binding, adapter, owner: { senderId, address }, signingKey: f.key })
    const value = { kind: 'message', address, senderId, messageId: '123', text: '/device desktop' }
    const bad = f.payload(value)
    await assert.rejects(f.registry.receive(binding, { ...bad.headers, timestamp: String(now - 61_000) }, bad.raw, signal), /denied/u)
    assert.deepEqual(await f.receive(value), { kind: 'command' })
    assert.deepEqual(await f.receive(value), { kind: 'duplicate' })
    assert.deepEqual(await f.registry.sendNotice(binding, { kind: 'morning_report', text: 'Morning report' }, signal),
      { status: 'sent', messageId: '1122' })
    assert.deepEqual(sent, ['device desktop', 'Morning report'])
  } finally { f.registry.close(); await f.db.close() }
})

const textEvent = { kind: 'message', address, senderId, messageId: '777', text: 'hello' }
async function replyFixture(handlers: Partial<ChannelNodeHandlers>, deliver: () => Response) {
  const f = await fixture(handlers)
  const adapter = createRemoteChannelAdapter({ nodeId: binding, endpoint: 'http://127.0.0.1/outbound', signingKey: f.key,
    fetch: async (_url, init) => {
      f.sent.push(JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8')).message)
      return deliver()
    } })
  await f.registry.register({ nodeId: binding, adapter, owner: { senderId, address }, signingKey: f.key })
  return f
}
const delivered = () => Response.json({ status: 'sent', messageId: '123' })

test('retry the handler after failure but reuse its durable reply when only delivery failed', async () => {
  let count = 0, outbound = 0
  const f = await replyFixture({ async handleMessage() {
    if (++count === 1) throw new Error('temporary model failure')
    return 'answer ' + count
  } }, () => ++outbound === 1 ? Response.json({ status: 'failed' }) : delivered())
  try {
    await assert.rejects(f.receive(textEvent), { reason: 'failed' })
    await assert.rejects(f.receive(textEvent), { reason: 'failed' })
    assert.equal((await f.db.query('SELECT * FROM channel_inbox')).length, 0)
    await assert.rejects(f.receive({ ...textEvent, text: 'different' }), /denied/)
    assert.deepEqual(await f.receive(textEvent), { kind: 'message' })
    assert.deepEqual(await f.receive(textEvent), { kind: 'duplicate' })
    assert.deepEqual(f.sent, Array(2).fill({ kind: 'message', text: 'answer 2' }))
    assert.equal(count, 2)
    assert.equal((await f.db.query('SELECT * FROM platform_documents')).length, 0)
    assert.equal((await f.db.query('SELECT * FROM channel_inbox')).length, 1)
  } finally { f.registry.close(); await f.db.close() }
})

test('only the successor can send and complete after the processing lease has expired', async () => {
  let finish!: (text: string) => void, started!: () => void
  const blocked = new Promise<string>(resolve => { finish = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  let count = 0
  const f = await replyFixture({ async handleMessage() {
    if (++count === 1) { started(); return blocked }
    return 'successor'
  } }, delivered)
  try {
    const first = f.receive(textEvent)
    await entered
    await assert.rejects(f.receive(textEvent), { reason: 'busy' })
    f.advance(80_000)
    assert.deepEqual(await f.receive(textEvent), { kind: 'message' })
    finish('stale')
    await assert.rejects(first, { reason: 'busy' })
    assert.deepEqual(f.sent, [{ kind: 'message', text: 'successor' }])
    assert.deepEqual(await f.receive(textEvent), { kind: 'duplicate' })
  } finally { f.registry.close(); await f.db.close() }
})

test('uncertain outbound receipts are observable and never automatically re-sent', async () => {
  const notices: string[] = []
  const f = await replyFixture({ async deliveryProblem(_nodeId, _eventId, reason) { notices.push(reason) } },
    () => Response.json({status: 'failed', uncertain: true}))
  try {
    await assert.rejects(f.receive(textEvent), {reason: 'uncertain'})
    f.advance(80_000)
    await assert.rejects(f.receive(textEvent), {reason: 'uncertain'})
    assert.deepEqual(notices, ['uncertain'])
    assert.equal(f.sent.length, 1)
    f.advance(86_400_000)
    await f.registry.pruneDeliveries()
    assert.equal((await f.db.query('SELECT * FROM platform_documents')).length, 0)
  } finally { f.registry.close(); await f.db.close() }
})
