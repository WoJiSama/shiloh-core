import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AuthorizationContext } from '../../../contracts/authorization.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import type { ChannelAdapterV1, ChannelAddressV1, ChannelInboundV1 } from '../../../../plugin-sdk/contracts/channelAdapterV1.js'

const idPattern = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u
const noncePattern = /^[A-Za-z0-9_-]{43}$/u
const scopeFilter = 'tenant_id = ? AND owner_user_id = ?'
const approvalTtl = 5 * 60_000
const inboxTtl = 24 * 60 * 60_000
// The console request deadline is 60s. Leave a small grace period for a handler
// to checkpoint its result before another process may take over a lost claim.
const processingLease = 75_000
type DeliveryState = {
  token: string
  inputHash: string
  state: 'processing' | 'sending' | 'failed' | 'uncertain'
  reply?: string
}
export class ChannelDeliveryError extends Error {
  constructor(readonly reason: 'busy' | 'failed' | 'uncertain') { super('Channel delivery ' + reason) }
}
const denied = () => new Error('Channel request denied')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const addressKey = (address: ChannelAddressV1) => digest(JSON.stringify([address.accountId, address.conversationId, address.kind]))
export const channelSignature = (key: Uint8Array, direction: 'inbound' | 'outbound', nodeId: string, timestamp: string, body: Uint8Array) =>
  createHmac('sha256', key).update('shiloh:channel:' + direction + ':v1\n' + nodeId + '\n' + timestamp + '\n').update(body).digest('base64url')
export function validChannelSignature(key: Uint8Array, direction: 'inbound' | 'outbound', nodeId: string,
  timestamp: string, signature: string, body: Uint8Array, now: number) {
  return /^\d{13}$/u.test(timestamp) && Math.abs(now - Number(timestamp)) <= 60_000 && noncePattern.test(signature) &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(channelSignature(key, direction, nodeId, timestamp, body)))
}

export interface ChannelApproval { readonly taskId: string; readonly approvalId: string; readonly allowExtraRound?: true }
export type ChannelDecision = 'approve' | 'reject' | 'add_round'
export type ChannelNotice = { readonly kind: 'device_progress' | 'workflow' | 'morning_report' | 'notification'; readonly text: string }
export type ChannelCommand = { readonly name: 'device' | 'workflow'; readonly target: string; readonly args: string }
export interface ChannelNodeHandlers {
  authorize(principalId: string, signal: AbortSignal): Promise<AuthorizationContext>
  handleMessage(text: string, context: AuthorizationContext, origin: {
    readonly nodeId: string; readonly address: ChannelAddressV1; readonly messageId: string
  }): Promise<string | void>
  handleCommand(command: ChannelCommand, context: AuthorizationContext, origin: {
    readonly nodeId: string; readonly address: ChannelAddressV1; readonly messageId: string
  }): Promise<string | void>
  applyApproval(approval: ChannelApproval & { decision: ChannelDecision }, context: AuthorizationContext, tx: SqlExecutor): Promise<boolean>
  afterApproval?(approval: ChannelApproval & { decision: ChannelDecision }, context: AuthorizationContext): void
  webApprovalUrl(approval: ChannelApproval, context: AuthorizationContext): Promise<string>
  authorizeApproval?(approval: ChannelApproval, context: AuthorizationContext): Promise<void>
  deliveryProblem?(nodeId: string, eventId: string, reason: 'failed' | 'uncertain'): Promise<void>
  allowsText?(text: string): boolean
}
export interface ChannelNode {
  readonly nodeId: string
  readonly adapter: ChannelAdapterV1
  readonly signingKey: Uint8Array
  readonly owner: { readonly address: ChannelAddressV1; readonly senderId: string }
  readonly supportsQuotedReplies?: boolean
}
interface ActiveNode extends ChannelNode { revision: number; lifetime: AbortController }
interface NodeRow { policy_json: string; revision_no: number; disabled_ms: number }
interface ChallengeRow { message_id: string; conversation_hash: string; decision_json: string; expires_ms: number; claimed_ms: number }
function ticket(nonce: string, decision: ChannelDecision) { return nonce + '.' + decision }
function parseTicket(value: string) {
  const [nonce, action, rest] = value.split('.')
  if (!nonce || !noncePattern.test(nonce) || (action !== 'approve' && action !== 'reject' && action !== 'add_round') || rest !== undefined) return null
  return { nonce, decision: action as ChannelDecision }
}
function command(text: string): ChannelCommand | null {
  const match = /^\/(device|workflow) ([^\s]+)(?: (.*))?$/u.exec(text.trim())
  if (!match || !idPattern.test(match[2]!)) return null
  return { name: match[1] as ChannelCommand['name'], target: match[2]!, args: match[3] ?? '' }
}
const checkApproval = (value: ChannelApproval) => {
  if (!idPattern.test(value.taskId) || !idPattern.test(value.approvalId)) throw denied()
}
const matchesOwner = (node: ActiveNode, event: ChannelInboundV1) =>
  event.address.kind === 'direct' && event.address.accountId === node.owner.address.accountId &&
  event.address.conversationId === node.owner.address.conversationId && event.senderId === node.owner.senderId

export class ChannelNodeRegistry {
  private readonly nodes = new Map<string, ActiveNode>()
  constructor(private readonly db: SqlDatabase, private readonly scope: DataScope,
    private readonly handlers: ChannelNodeHandlers, private readonly now: () => number = Date.now) {}
  private get partition() { return [this.scope.tenantId, this.scope.ownerUserId] as const }
  private get bindings() { return [...this.partition, this.scope.actorUserId] as const }

  async register(input: ChannelNode) {
    const nodeId = input.nodeId
    if (!idPattern.test(nodeId) || input.adapter.version !== 1 || !idPattern.test(input.adapter.id) ||
      input.signingKey.length < 32 || input.owner.address.kind !== 'direct' ||
      ![input.owner.address.accountId, input.owner.address.conversationId, input.owner.senderId].every(value => idPattern.test(value)) ||
      this.nodes.has(nodeId) || this.nodes.size >= 64) throw denied()
    const policy = JSON.stringify([input.adapter.id, addressKey(input.owner.address), input.owner.senderId, input.adapter.supportsActions,
      input.supportsQuotedReplies === true])
    const revision = await this.db.transaction(async tx => {
      const previous = await this.lookup(tx, nodeId, true)
      if (!previous) {
        await tx.execute('INSERT INTO channel_nodes (tenant_id, owner_user_id, actor_user_id, node_id, policy_json, revision_no, disabled_ms)' +
          ' VALUES (?, ?, ?, ?, ?, 1, 0)', [...this.bindings, nodeId, policy])
        return 1
      }
      if (Number(previous.disabled_ms) !== 0 || previous.policy_json !== policy) throw denied()
      return Number(previous.revision_no)
    }, { mode: 'write' })
    if (this.nodes.has(nodeId)) throw denied()
    const active: ActiveNode = { ...input, owner: { ...input.owner, address: { ...input.owner.address } },
      signingKey: Buffer.from(input.signingKey), revision, lifetime: new AbortController() }
    this.nodes.set(nodeId, active)
    return () => this.unregister(nodeId, active)
  }

  private unregister(id: string, node: ActiveNode) {
    if (this.nodes.get(id) !== node) return
    node.lifetime.abort()
    node.signingKey.fill(0)
    this.nodes.delete(id)
  }
  close() { for (const [id, node] of this.nodes) this.unregister(id, node) }

  async disable(nodeId: string) {
    await this.db.execute('UPDATE channel_nodes SET disabled_ms = ?, revision_no = revision_no + 1, actor_user_id = ? WHERE ' +
      scopeFilter + ' AND node_id = ? AND disabled_ms = 0', [this.now(), this.scope.actorUserId, ...this.partition, nodeId])
    const local = this.nodes.get(nodeId)
    if (local) this.unregister(nodeId, local)
  }
  private lookup(tx: SqlExecutor, nodeId: string, lock: boolean) {
    return tx.one<NodeRow>('SELECT policy_json, revision_no, disabled_ms FROM channel_nodes WHERE ' + scopeFilter + ' AND node_id = ?' +
      (lock ? tx.forUpdate : ''), [...this.partition, nodeId])
  }
  private async current(tx: SqlExecutor, node: ActiveNode, signal: AbortSignal, lock = false) {
    signal.throwIfAborted()
    const row = await this.lookup(tx, node.nodeId, lock)
    if (this.nodes.get(node.nodeId) !== node || node.lifetime.signal.aborted || !row ||
      Number(row.disabled_ms) !== 0 || Number(row.revision_no) !== node.revision) throw denied()
  }
  private async context(node: ActiveNode, signal: AbortSignal) {
    const result = await this.handlers.authorize(node.owner.senderId, signal)
    if (result.tenantId !== this.scope.tenantId || result.ownerUserId !== this.scope.ownerUserId ||
      result.actorUserId !== this.scope.ownerUserId || result.principalId !== node.owner.senderId ||
      result.role !== 'owner' || result.trustDomain !== 'owner' || result.source !== 'channel') throw denied()
    return result
  }
  private node(id: string) {
    const node = this.nodes.get(id)
    if (!node) throw denied()
    return node
  }
  private ensureText(text: string) {
    if (!text.trim() || text.length > 4000 || this.handlers.allowsText?.(text) === false) throw denied()
  }
  private async sendText(node: ActiveNode, text: string, signal: AbortSignal) {
    this.ensureText(text)
    signal.throwIfAborted()
    return node.adapter.outbound(node.owner.address, { kind: 'message', text }, signal)
  }

  async sendApproval(nodeId: string, approval: ChannelApproval, details: {
    readonly title: string; readonly body: string; readonly approveLabel?: string; readonly rejectLabel?: string
  }, requestedSignal: AbortSignal) {
    const node = this.node(nodeId)
    const signal = AbortSignal.any([requestedSignal, node.lifetime.signal, AbortSignal.timeout(10_000)])
    await this.current(this.db, node, signal)
    checkApproval(approval)
    const context = await this.context(node, signal)
    await this.handlers.authorizeApproval?.(approval, context)
    const text = details.title + '\n' + details.body
    this.ensureText(text)
    const fallback = async () => {
      const link = await this.handlers.webApprovalUrl(approval, context)
      let url: URL
      try { url = new URL(link) } catch { throw denied() }
      const workflowRoute = '#/tasks?view=workflows&runId=' + encodeURIComponent(approval.taskId)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        (url.hash && (url.hash !== workflowRoute || url.pathname !== '/' || url.search)) ||
        (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw denied()
      const delivery = await this.sendText(node, text + '\n' + url.href, signal)
      return { mode: 'web' as const, delivery }
    }
    if (!node.adapter.supportsActions && !node.supportsQuotedReplies) return fallback()
    const nonce = randomBytes(32).toString('base64url')
    const expiresAt = this.now() + approvalTtl
    const actions = [{ label: details.approveLabel ?? 'Approve', ticket: ticket(nonce, 'approve') },
      { label: details.rejectLabel ?? 'Reject', ticket: ticket(nonce, 'reject') }]
    if (approval.allowExtraRound === true) actions.push({ label: '追加一轮', ticket: ticket(nonce, 'add_round') })
    for (const action of actions) this.ensureText(action.label)
    const message = node.adapter.supportsActions ? { kind: 'card' as const, card: { title: details.title, body: details.body, actions } }
      : { kind: 'message' as const, text: text + '\nReply to this message with:\n' + actions.map(action => action.label + ': /approval ' + action.ticket).join('\n') }
    this.ensureText(message.kind === 'message' ? message.text : JSON.stringify(message.card))
    const result = await node.adapter.outbound(node.owner.address, message, signal)
    if (result.status !== 'sent' || !idPattern.test(result.messageId)) return fallback()
    await this.db.transaction(async tx => {
      await this.current(tx, node, signal, true)
      await tx.execute('DELETE FROM channel_challenges WHERE ' + scopeFilter + ' AND node_id = ? AND expires_ms <= ?',
        [...this.partition, nodeId, this.now()])
      await tx.execute('INSERT INTO channel_challenges (tenant_id, owner_user_id, actor_user_id, node_id, nonce_hash, ' +
        'conversation_hash, message_id, decision_json, expires_ms, claimed_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      [...this.bindings, nodeId, digest(nonce), addressKey(node.owner.address), result.messageId, JSON.stringify(approval), expiresAt])
    }, { mode: 'write' })
    return { mode: node.adapter.supportsActions ? 'action' as const : 'quote' as const, delivery: result, expiresAt }
  }

  async receive(nodeId: string, headers: { readonly timestamp: string; readonly signature: string }, raw: Uint8Array,
    requestSignal: AbortSignal) {
    const node = this.node(nodeId)
    if (!raw.length || raw.length > 16_384 ||
      !validChannelSignature(node.signingKey, 'inbound', nodeId, headers.timestamp, headers.signature, raw, this.now())) throw denied()
    const signal = AbortSignal.any([requestSignal, node.lifetime.signal])
    let event: ChannelInboundV1 | null
    try { event = node.adapter.inbound(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))) }
    catch { throw denied() }
    if (!event || !matchesOwner(node, event) || !idPattern.test(event.messageId)) throw denied()
    const context = await this.context(node, signal)
    if (event.kind === 'action') {
      if ((!node.adapter.supportsActions && !node.supportsQuotedReplies) || event.forwarded !== false || !idPattern.test(event.sourceMessageId)) throw denied()
      const parsed = parseTicket(event.ticket)
      if (!parsed) throw denied()
      const approval = await this.db.transaction(async tx => {
        await this.current(tx, node, signal, true)
        const keys = [...this.partition, nodeId, digest(parsed.nonce)]
        const row = await tx.one<ChallengeRow>('SELECT message_id, conversation_hash, decision_json, expires_ms, claimed_ms FROM channel_challenges WHERE ' +
          scopeFilter + ' AND node_id = ? AND nonce_hash = ?' + tx.forUpdate, keys)
        const now = this.now()
        if (!row || Number(row.claimed_ms) !== 0 || Number(row.expires_ms) <= now || row.message_id !== event.sourceMessageId ||
          row.conversation_hash !== addressKey(event.address)) throw denied()
        const approval: ChannelApproval = JSON.parse(row.decision_json)
        if (parsed.decision === 'add_round' && approval.allowExtraRound !== true) throw denied()
        const action = { ...approval, decision: parsed.decision }
        if (await tx.execute('UPDATE channel_challenges SET claimed_ms = ?, actor_user_id = ? WHERE ' + scopeFilter +
          ' AND node_id = ? AND nonce_hash = ? AND claimed_ms = 0', [now, context.actorUserId, ...keys]) !== 1 ||
          !await this.handlers.applyApproval(action, context, tx)) throw denied()
        return action
      }, { mode: 'write' })
      this.handlers.afterApproval?.(approval, context)
      return { kind: 'approval' as const }
    }
    this.ensureText(event.text)
    const eventId = digest(JSON.stringify([addressKey(event.address), event.messageId]))
    const inputHash = digest(event.text)
    const token = randomBytes(24).toString('hex')
    const documentId = digest(JSON.stringify([nodeId, eventId]))
    const keys = [...this.partition, 'channel_delivery', documentId]
    const where = scopeFilter + ' AND document_kind = ? AND document_id = ?'
    // The node row serializes short state changes across processes. Never hold a
    // database lock while running user work or waiting for a transport receipt.
    const change = <T>(action: (tx: SqlExecutor, previous: DeliveryState | undefined, updated: number) => Promise<T>) =>
      this.db.transaction(async tx => {
        await this.current(tx, node, node.lifetime.signal, true)
        const row = await tx.one<{payload_json: string; updated_ms: number}>(
          'SELECT payload_json, updated_ms FROM platform_documents WHERE ' + where + tx.forUpdate, keys)
        return action(tx, row && JSON.parse(row.payload_json) as DeliveryState, Number(row?.updated_ms))
      }, { mode: 'write' })
    const save = async (tx: SqlExecutor, state: DeliveryState, exists: boolean) => {
      const payload = JSON.stringify(state)
      if (!exists) {
        await tx.execute('INSERT INTO platform_documents (tenant_id,owner_user_id,actor_user_id,document_kind,document_id,' +
          'revision_no,payload_json,updated_ms) VALUES (?,?,?,?,?,1,?,?)',
          [...this.bindings, 'channel_delivery', documentId, payload, this.now()])
      } else {
        await tx.execute('UPDATE platform_documents SET revision_no=revision_no+1, payload_json=?, updated_ms=? WHERE ' + where,
          [payload, this.now(), ...keys])
      }
    }
    const claim = await change(async (tx, previous, updated) => {
      signal.throwIfAborted()
      const now = this.now()
      await tx.execute('DELETE FROM channel_inbox WHERE ' + scopeFilter + ' AND node_id = ? AND expires_ms <= ?', [...this.partition, nodeId, now])
      if (await tx.one('SELECT event_id FROM channel_inbox WHERE ' + scopeFilter + ' AND node_id = ? AND event_id = ?',
        [...this.partition, nodeId, eventId])) return undefined
      const prior = updated + inboxTtl > now ? previous : undefined
      if (prior && prior.inputHash !== inputHash) throw denied()
      if (prior?.state === 'uncertain' || prior?.state === 'sending' && updated + processingLease <= now) {
        throw new ChannelDeliveryError('uncertain')
      }
      if (prior && prior.state !== 'failed' && updated + processingLease > now) throw new ChannelDeliveryError('busy')
      const state: DeliveryState = { token, inputHash, state: 'processing', ...(prior?.reply ? {reply: prior.reply} : {}) }
      await save(tx, state, !!previous)
      return state
    })
    if (!claim) return { kind: 'duplicate' as const }
    const parsed = command(event.text)
    const origin = { nodeId, address: event.address, messageId: event.messageId }
    const checkpoint = (state: DeliveryState['state']) => change(async (tx, previous) => {
      if (previous?.token !== token) throw new ChannelDeliveryError('busy')
      await save(tx, { ...claim, state }, true)
    })
    let sending = false
    try {
      signal.throwIfAborted()
      const reply = claim.reply ?? (parsed ? await this.handlers.handleCommand(parsed, context, origin) :
        await this.handlers.handleMessage(event.text, context, origin))
      if (reply) {
        this.ensureText(reply)
        claim.reply = reply
        signal.throwIfAborted()
        await checkpoint('sending')
        signal.throwIfAborted()
        sending = true
        const result = await this.sendText(node, reply, AbortSignal.any([signal, AbortSignal.timeout(10_000)]))
        if (result.status === 'failed') {
          sending = !!result.uncertain
          throw new ChannelDeliveryError(sending ? 'uncertain' : 'failed')
        }
      } else signal.throwIfAborted()
      await change(async (tx, previous) => {
        if (previous?.token !== token) throw new ChannelDeliveryError('busy')
        await tx.execute('INSERT INTO channel_inbox (tenant_id, owner_user_id, actor_user_id, node_id, event_id, expires_ms) VALUES (?, ?, ?, ?, ?, ?)',
          [...this.bindings, nodeId, eventId, this.now() + inboxTtl])
        await tx.execute('DELETE FROM platform_documents WHERE ' + where, keys)
      })
      return { kind: parsed ? 'command' as const : 'message' as const }
    } catch (error) {
      if (error instanceof ChannelDeliveryError && error.reason === 'busy') throw error
      const reason = sending || (error instanceof ChannelDeliveryError && error.reason === 'uncertain') ? 'uncertain' : 'failed'
      await checkpoint(reason).catch(() => undefined) // a successor or a disabled node owns the record
      await this.handlers.deliveryProblem?.(nodeId, eventId, reason).catch(() => undefined)
      throw new ChannelDeliveryError(reason)
    }
  }

  async pruneDeliveries() {
    const cutoff = this.now() - inboxTtl
    await this.db.execute('DELETE FROM platform_documents WHERE ' + scopeFilter +
      ' AND document_kind = ? AND updated_ms <= ?', [...this.partition, 'channel_delivery', cutoff])
    await this.db.execute('DELETE FROM channel_inbox WHERE ' + scopeFilter + ' AND expires_ms <= ?', [...this.partition, this.now()])
  }

  async sendNotice(nodeId: string, notice: ChannelNotice, requestedSignal: AbortSignal) {
    const node = this.node(nodeId)
    const signal = AbortSignal.any([requestedSignal, node.lifetime.signal, AbortSignal.timeout(10_000)])
    await this.current(this.db, node, signal)
    return this.sendText(node, notice.text, signal)
  }
}
