import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleGuard } from '../../../packages/core/contracts/agentConsole.js'
import type { ChannelAdapterV1, ChannelAddressV1, ChannelInboundV1 } from '../../../packages/plugin-sdk/contracts/channelAdapterV1.js'

const TICKET_TTL = 5 * 60_000
const SIGNATURE_AGE = 60_000
const MAX_TICKETS = 256
const MAX_CALLBACK_BYTES = 4096
const identifier = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u
const token = /^[A-Za-z0-9_-]{43}$/u

type Approval = { taskId: string; approvalId: string }
type Decision = 'approve' | 'reject'
type Source = {
  adapter: ChannelAdapterV1
  signingKey: Uint8Array
  owner: { address: ChannelAddressV1; senderId: string }
  isCurrent: () => boolean
}
type RegisteredSource = Source & { lifetime: AbortController }
type Ticket = Approval & { nonce: string; expiresAt: number; source: string; decision: Decision }
type Delivery = { expiresAt: number; sourceId: string; source: RegisteredSource; messageId?: string }
type Options = {
  db: DatabaseSync
  signal: AbortSignal
  now: () => number
  allowsText: (value: string) => boolean
  authorize: (approval: Approval) => boolean
  apply: (approval: Approval & {decision: Decision}, claim: () => void) => void
}

const deny = (): never => { throw new AgentConsoleError('forbidden') }
const hmac = (key: Uint8Array, ...chunks: readonly (string | Uint8Array)[]) => {
  const signer = createHmac('sha256',key)
  for (const chunk of chunks) signer.update(chunk)
  return signer.digest()
}
function matches(value: string, expected: Buffer) {
  if (!token.test(value)) return false
  const supplied = Buffer.from(value,'base64url')
  return supplied.toString('base64url') === value && timingSafeEqual(supplied,expected)
}
const equalAddress = (a: ChannelAddressV1, b: ChannelAddressV1) =>
  a.kind === 'direct' && b.kind === 'direct' && a.accountId === b.accountId && a.conversationId === b.conversationId

function parseTicket(value: unknown, key: Uint8Array): Ticket {
  if (typeof value !== 'string' || value.length > 1024) return deny()
  const [encoded, mac, rest] = value.split('.')
  if (!encoded || !/^[A-Za-z0-9_-]+$/u.test(encoded) || !mac || rest !== undefined ||
      !matches(mac,hmac(key,'shiloh:channel-ticket:v1\n',encoded))) return deny()
  try {
    const parsed: Ticket = JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'))
    if (!parsed || !identifier.test(parsed.source) || !identifier.test(parsed.taskId) || !identifier.test(parsed.approvalId) ||
        !token.test(parsed.nonce) || !Number.isSafeInteger(parsed.expiresAt) ||
        (parsed.decision !== 'approve' && parsed.decision !== 'reject')) return deny()
    return parsed
  } catch { return deny() }
}

export function createChannelApprovalActions({db,signal,now,allowsText,authorize,apply}: Options) {
  const sources = new Map<string,RegisteredSource>()
  const deliveries = new Map<string,Delivery>()
  const hostKey = randomBytes(32)

  function release(sourceId: string) {
    const source = sources.get(sourceId)
    source?.lifetime.abort()
    source?.signingKey.fill(0)
    sources.delete(sourceId)
    for (const [nonce,delivery] of deliveries) if (delivery.sourceId === sourceId) deliveries.delete(nonce)
  }

  function active(id: string, source: RegisteredSource | undefined): source is RegisteredSource {
    try { return !!source && !signal.aborted && !source.lifetime.signal.aborted && sources.get(id) === source && source.isCurrent() }
    catch { return false }
  }

  signal.addEventListener('abort',() => {
    for (const id of sources.keys()) release(id)
    hostKey.fill(0)
  },{once:true})

  function prune() {
    const at = now()
    for (const [nonce,delivery] of deliveries) {
      if (delivery.expiresAt <= at || !active(delivery.sourceId,delivery.source)) deliveries.delete(nonce)
    }
    db.prepare('DELETE FROM channel_action_nonces WHERE expires_at <= ?').run(at)
  }

  return {
    register(sourceId: string, input: Source) {
      const {adapter,signingKey,owner,isCurrent} = input
      if (signal.aborted || !identifier.test(sourceId) || sources.size >= 32 || sources.has(sourceId) ||
          adapter.version !== 1 || adapter.supportsActions !== true || signingKey.length < 32 ||
          owner.address.kind !== 'direct' || ![owner.senderId,owner.address.accountId,owner.address.conversationId].every(v=>identifier.test(v))) {
        return deny()
      }
      const source = {adapter,signingKey:Buffer.from(signingKey),owner:{...owner,address:{...owner.address}},
        isCurrent,lifetime:new AbortController()}
      sources.set(sourceId,source)
      return () => { if (sources.get(sourceId) === source) release(sourceId) }
    },

    async sendApproval(sourceId: string, approval: Approval,
      details: {title:string;body:string;approveLabel:string;rejectLabel:string}, requestSignal: AbortSignal) {
      prune()
      const source = sources.get(sourceId)
      if (!active(sourceId,source) || requestSignal.aborted || deliveries.size >= MAX_TICKETS ||
          !identifier.test(approval.taskId) || !identifier.test(approval.approvalId) || !authorize(approval) ||
          !details.title.trim() || details.title.length > 120 || details.body.length > 1000 ||
          [details.approveLabel,details.rejectLabel].some(label=>!label.trim() || label.length > 60) ||
          !allowsText(JSON.stringify(details))) return deny()
      const nonce = randomBytes(32).toString('base64url')
      const expiresAt = now()+TICKET_TTL
      const signed = (decision: Decision) => {
        const ticket: Ticket = {taskId:approval.taskId,approvalId:approval.approvalId,source:sourceId,nonce,expiresAt,decision}
        const payload = Buffer.from(JSON.stringify(ticket)).toString('base64url')
        return payload+'.'+hmac(hostKey,'shiloh:channel-ticket:v1\n',payload).toString('base64url')
      }
      const delivery: Delivery = {expiresAt,sourceId,source}
      deliveries.set(nonce,delivery)
      try {
        const stop = AbortSignal.any([signal,source.lifetime.signal,requestSignal,AbortSignal.timeout(5000)])
        const result = await source.adapter.outbound({...source.owner.address},{kind:'card',card:{
          title:details.title,body:details.body,actions:[
            {label:details.approveLabel,ticket:signed('approve')},
            {label:details.rejectLabel,ticket:signed('reject')},
          ],
        }},stop)
        if (!active(sourceId,source) || stop.aborted || expiresAt <= now() || !authorize(approval) ||
            result.status !== 'sent' || !identifier.test(result.messageId)) return deny()
        delivery.messageId = result.messageId
        return {messageId:result.messageId,expiresAt}
      } finally { if (!delivery.messageId) deliveries.delete(nonce) }
    },

    receive(sourceId: string, req: Pick<IncomingMessage,'method'|'headers'>, raw: Uint8Array, guard: AgentConsoleGuard) {
      guard.ensureCurrent()
      const source = sources.get(sourceId)
      const timestamp = req.headers['x-shiloh-channel-timestamp']
      const signature = req.headers['x-shiloh-channel-signature']
      const at = now()
      if (!active(sourceId,source) || req.method !== 'POST' || !raw.byteLength || raw.byteLength > MAX_CALLBACK_BYTES ||
          typeof timestamp !== 'string' || !/^\d{13}$/u.test(timestamp) || Math.abs(at-Number(timestamp)) > SIGNATURE_AGE ||
          typeof signature !== 'string' || !matches(signature,hmac(source.signingKey,'shiloh:channel-callback:v1\n',
            sourceId,'\n',timestamp,'\n',raw))) return deny()
      let action: ChannelInboundV1 | null
      try {
        action = source.adapter.inbound(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)))
      } catch { return deny() }
      if (!action || action.kind !== 'action' || action.forwarded !== false || typeof action.messageId !== 'string' ||
          !identifier.test(action.messageId) || !action.address || !equalAddress(action.address,source.owner.address) ||
          action.senderId !== source.owner.senderId) return deny()
      const ticket = parseTicket(action.ticket,hostKey)
      prune()
      const delivery = deliveries.get(ticket.nonce)
      if (ticket.source !== sourceId || ticket.expiresAt <= at || !delivery || delivery.source !== source ||
          !delivery.messageId || delivery.messageId !== action.sourceMessageId || !authorize(ticket)) return deny()
      guard.ensureCurrent()
      // The approval CAS and nonce claim commit in the same SQLite transaction.
      let claimed = false
      apply(ticket,() => {
        guard.ensureCurrent()
        if (!active(sourceId,source) || now() >= ticket.expiresAt) return deny()
        const inserted = db.prepare('INSERT OR IGNORE INTO channel_action_nonces VALUES (?,?)').run(ticket.nonce,ticket.expiresAt)
        if (inserted.changes !== 1) return deny()
        claimed = true
      })
      if (!claimed) return deny()
      deliveries.delete(ticket.nonce)
      return {ok:true}
    },
  }
}
