import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { Cancel, CliTurnOffer, Job, NotificationState, RiskTier } from '../../../packages/core/contracts/deviceProtocolV2.js'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { LiveSessionBroker } from './liveSessionBroker.js'
import type { DeviceRegistryStore } from '../../../packages/core/contracts/deviceOta.js'
import { DEVICE_PROTOCOL_V2_PATH } from '../../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { createWsDeviceV2Server } from '../../../packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.js'
import { createExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'

export interface StandaloneDeviceV2Options {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly database: DatabaseSync
  readonly registry: DeviceRegistryStore
  readonly now: () => number
  readonly v1Path: string
  readonly allowsText?: (text: string) => boolean
  /** Invoked synchronously inside the same transaction as a newly accepted receipt. */
  readonly persistWindow?: (deviceId: string, job: Job, wire: string) => void
  readonly enrollment?: {
    secure(req: IncomingMessage): boolean
    authenticate(deviceId: string, token: string): boolean | undefined
    allows(deviceId: string, capability: string): boolean
  }
}

const subjectPrefix = 'device-job-v2:'
const turnPrefix = subjectPrefix + 'turn:'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const v2TurnSubject = (taskId: string, profileId: string, workspaceId: string, sessionId: string, briefingSha256: string) =>
  turnPrefix + hash(JSON.stringify([taskId, profileId, workspaceId, sessionId, briefingSha256]))

export function v2JobSubject(job: Job, riskTier: RiskTier): string {
  const claims = [
    'device-job-v2', job.taskId,
    job.workspaceId, job.profileId, job.capability, riskTier,
    job.sessionId ?? null, job.artifactId ?? null,
  ]
  return subjectPrefix + (job.capability.startsWith('session.') ? 'collection:' : '') + createHash('sha256').update(JSON.stringify(claims)).digest('hex')
}

function subjectOf(dispatch: Job | Cancel, riskTier: RiskTier): string {
  if (dispatch.type === 'job') return v2JobSubject(dispatch, riskTier)
  return v2JobSubject({ ...dispatch, type: 'job', capability: dispatch.jobCapability }, dispatch.jobRiskTier)
}

/** Binds the v2 transport to the standalone owner's registered devices and execution ledger. */
export function createStandaloneDeviceV2({
  tenantId, ownerUserId, database, registry, now, v1Path, enrollment, persistWindow, allowsText = () => false,
}: StandaloneDeviceV2Options) {
  const scope = { tenantId, ownerUserId }
  const executions = createExecutionStore(database)
  type Window = { job: Job; wire: string; complete: boolean; streamId?: string }
  const windows = new Map<string, Window>()
  const attachments = new Map<Server, () => void>()
  const broker = new LiveSessionBroker(now, allowsText)
  type Turn = {
    deviceId: string; offer: CliTurnOffer; claimBy: number; prompt?: string; allowed: () => boolean
    credits: number; stopping: boolean; acknowledged: boolean; settled?: (status: string) => void
  }
  const turns = new Map<string, Turn>()
  const tickets = new Map<string, Turn>()
  const ideRequests = new Map<string,(opened: boolean) => void>()
  let notificationRevision = 0
  const bindingOf = (turn: Turn) => ({
    ...scope, executionId: turn.offer.executionId, leaseGeneration: turn.offer.leaseGeneration, deviceId: turn.deviceId,
  })

  function authenticate(deviceId: string, token: string) {
    const enrolled = enrollment?.authenticate(deviceId, token)
    if (enrolled !== undefined) return enrolled
    const device = registry.get(deviceId)
    return !!device && device.ownerUserId === ownerUserId && device.revokedAt == null &&
      /^[a-f0-9]{64}(?![\s\S])/u.test(device.sessionTokenHashHex) &&
      timingSafeEqual(Buffer.from(device.sessionTokenHashHex, 'hex'), createHash('sha256').update(token).digest())
  }

  function allowed(turn: Turn) {
    const { deviceId, offer } = turn
    return offer.expiresAt > now() && enrollment?.allows(deviceId,'cli.turn.v1') !== false && turn.allowed()
  }

  function revokeTurn(id: string) {
    const turn = turns.get(id)
    if (turn) {
      delete turn.prompt
      tickets.delete(turn.offer.briefingId)
    }
    turns.delete(id)
    broker.revoke(id)
  }

  function prune() {
    for (const [id, turn] of turns) {
      if (!allowed(turn) || turn.prompt !== undefined && turn.claimBy <= now()) {
        if (turn.prompt === undefined && !turn.stopping && executions.getExecution(bindingOf(turn))?.status === 'running') sendInterrupt(turn)
        revokeTurn(id)
      }
    }
    broker.prune()
  }

  function sendInterrupt(turn: Turn) {
    return transport.sendLive(turn.deviceId, {type:'cli_interrupt',
      executionId:turn.offer.executionId, leaseGeneration:turn.offer.leaseGeneration})
  }

  function watchChange(turn: Turn, watching: boolean, cursor: {watchId: string; epoch: number; afterSeq: number}) {
    const {executionId,leaseGeneration} = turn.offer
    const {watchId,epoch,afterSeq} = cursor
    if (!allowed(turn) || executions.getExecution(bindingOf(turn))?.status !== 'running') return
    const frame = watching ? {type:'watch_start' as const,executionId,leaseGeneration,watchId,epoch,afterSeq}
      : {type:'watch_stop' as const,executionId,leaseGeneration,watchId,epoch}
    turn.credits = 0
    if (transport.sendLive(turn.deviceId,frame) && watching &&
        transport.sendLive(turn.deviceId,{type:'live_credit',executionId,leaseGeneration,credits:16})) turn.credits = 16
  }

  function hasOwnedArtifact(executionId: string, artifactId: string): boolean {
    return !!database.prepare(`SELECT 1 FROM execution_artifacts
      WHERE tenant_id = ? AND owner_user_id = ? AND execution_id = ? AND artifact_id = ?
        AND revoked_at IS NULL AND expires_at > ?`)
      .get(tenantId, ownerUserId, executionId, artifactId, now())
  }

  const transport = createWsDeviceV2Server({
    now,
    ...(enrollment ? { trustedTransport: enrollment.secure, allowCapability: enrollment.allows } : {}),
    authenticate,
    onRevoked(deviceId) {
      for (const [id, turn] of turns) if (turn.deviceId === deviceId) revokeTurn(id)
    },
    onConnect(deviceId) {
      prune()
      for (const [id, turn] of turns) {
        if (turn.deviceId !== deviceId) continue
        if (turn.stopping && !turn.acknowledged) sendInterrupt(turn)
        broker.reconnect(id)
      }
    },
    onLive(deviceId, frame) {
      if (frame.type === 'pet_action') return // Standard host only.
      if (frame.type === 'workspace_open_ide_ack') {
        ideRequests.get(JSON.stringify([deviceId,frame.workspaceId,frame.profileId]))?.(frame.opened === 'yes')
        return
      }
      prune()
      const turn = turns.get(frame.executionId)
      if (!turn || turn.deviceId !== deviceId || turn.offer.leaseGeneration !== frame.leaseGeneration ||
          executions.getExecution(bindingOf(turn))?.status !== 'running') return
      if (frame.type === 'cli_interrupt_ack') {
        if (turn.stopping) turn.acknowledged = true
        return
      }
      if (!broker.watching(frame.executionId) || turn.credits <= 0) return
      turn.credits--
      if (!broker.push(frame.executionId,frame)) return
      if (turn.credits <= 8 && transport.sendLive(deviceId,{type:'live_credit',executionId:frame.executionId,
          leaseGeneration:frame.leaseGeneration,credits:8})) turn.credits += 8
    },
    authorizeJob(deviceId, job, riskTier) {
      if (job.type === 'job' && job.capability.startsWith('session.') && (!persistWindow || !job.sessionId)) return false
      if (enrollment && !enrollment.allows(deviceId, job.capability)) return false
      const binding = { ...scope, executionId: job.executionId, leaseGeneration: job.leaseGeneration }
      const run = executions.getExecution(binding)
      const lease = executions.getLease(binding)
      const currentTime = now()
      if (!run || !lease || run.taskId !== job.taskId || run.deviceId !== deviceId ||
          lease.deviceId !== deviceId || run.leaseGeneration !== job.leaseGeneration ||
          lease.revokedAt !== null || lease.expiresAt <= currentTime || lease.expiresAt !== job.expiresAt ||
          run.deadlineMs <= currentTime || run.workspaceId !== job.workspaceId || run.subject !== subjectOf(job, riskTier)) return false
      if (job.artifactId !== undefined && !hasOwnedArtifact(job.executionId, job.artifactId)) return false
      return run.status === (job.type === 'job' ? 'queued' : 'running')
    },
    startJob(deviceId, job) {
      const collect = job.capability.startsWith('session.')
      for (const [id, window] of windows) if (window.job.expiresAt <= now()) windows.delete(id)
      if (collect && windows.size >= 64) return false
      const started = executions.startExecution({
        ...scope, deviceId, executionId: job.executionId, leaseGeneration: job.leaseGeneration, now: now(),
      }) === 'started'
      if (started && collect) windows.set(job.executionId, { job: { ...job }, wire: '', complete: false })
      return started
    },
    acceptReceipt(receipt) {
      const run = executions.getExecution({ ...scope, executionId: receipt.executionId })
      if (!run?.subject.startsWith(subjectPrefix)) throw new Error('v2 execution subject required')
      if (run.subject.startsWith(turnPrefix) && receipt.artifactId !== undefined) throw new Error('unexpected receipt artifact')
      const recorded = receipt.artifactId === undefined ? false : executions.listReceipts(run).some(entry =>
        entry.source === 'device' && entry.deviceId === receipt.deviceId && entry.leaseGeneration === receipt.leaseGeneration &&
        entry.artifactId === receipt.artifactId && entry.status === receipt.status && entry.evidenceSha256 === receipt.evidenceSha256)
      if (!recorded && receipt.artifactId !== undefined && !hasOwnedArtifact(receipt.executionId, receipt.artifactId)) {
        throw new Error('execution receipt artifact binding mismatch')
      }
      const result = executions.acceptReceipt({ ...scope, ...receipt, now: now() }, () => {
        if (receipt.status !== 'succeeded' || !run.subject.startsWith(subjectPrefix + 'collection:')) return
        const window = windows.get(receipt.executionId)
        if (!persistWindow || !window?.complete || createHash('sha256').update(window.wire).digest('hex') !== receipt.evidenceSha256) {
          throw new Error('missing or incomplete collection window')
        }
        return persistWindow(receipt.deviceId, window.job, window.wire)
      })
      windows.delete(receipt.executionId)
      const turn = turns.get(receipt.executionId)
      if (turn?.deviceId === receipt.deviceId && turn.offer.leaseGeneration === receipt.leaseGeneration) {
        broker.finish(receipt.executionId)
        tickets.delete(turn.offer.briefingId)
        delete turn.prompt
        if (result === 'accepted') turn.settled?.(receipt.status)
      }
      return result
    },
    onStream(deviceId, stream) {
      const binding = { ...scope, executionId: stream.executionId, leaseGeneration: stream.leaseGeneration }
      const run = executions.getExecution(binding)
      const lease = executions.getLease(binding)
      // A settled execution may replay before its ACK. Validate sequencing
      // without persisting a second copy or invoking the consumer.
      if (run?.deviceId === deviceId && run.leaseGeneration === stream.leaseGeneration && run.status !== 'running') {
        return executions.listReceipts(run).some(row => row.source === 'device')
      }
      const valid = !!run && !!lease && run.deviceId === deviceId && lease.deviceId === deviceId &&
        run.status === 'running' && run.subject.startsWith(subjectPrefix) && run.leaseGeneration === stream.leaseGeneration &&
        lease.revokedAt === null && lease.expiresAt > now()
      if (!valid) return false
      const window = windows.get(stream.executionId)
      if (!window) return !run.subject.startsWith(subjectPrefix + 'collection:')
      if (stream.sequence === 0) {
        window.streamId = stream.streamId
        window.wire = ''
        window.complete = false
      }
      if (window.streamId !== stream.streamId || window.complete || stream.sequence > 160) throw new Error('collection sequence mismatch')
      window.wire += stream.text ?? ''
      if (Buffer.byteLength(window.wire) > 135168) throw new Error('collection exceeds byte limit')
      window.complete = stream.kind === 'end'
      return true
    },
  })

  return {
    ...transport,
    sendNotificationState(deviceId: string, indicator: NotificationState['indicator']) {
      return transport.sendLive(deviceId,{type:'notification_state',indicator,revision:++notificationRevision})
    },
    openIde(deviceId: string, workspaceId: string, profileId: string, signal: AbortSignal) {
      const id = JSON.stringify([deviceId,workspaceId,profileId])
      if (signal.aborted || ideRequests.has(id) || ideRequests.size >= 16) return Promise.resolve(false)
      return new Promise<boolean>(resolve => {
        const stop = () => finish(false)
        const timer = setTimeout(stop, 5000)
        function finish(opened: boolean) {
          clearTimeout(timer)
          signal.removeEventListener('abort',stop)
          ideRequests.delete(id)
          resolve(opened)
        }
        signal.addEventListener('abort',stop,{once:true})
        ideRequests.set(id,finish)
        if (!transport.sendLive(deviceId,{type:'workspace_open_ide',workspaceId,profileId})) finish(false)
      })
    },
    offerTurn(deviceId: string, claims: Omit<CliTurnOffer,'type'|'briefingId'|'briefingSha256'>, prompt: string,
              isCurrent: () => boolean, settled?: Turn['settled']) {
      prune()
      const offer: CliTurnOffer = {type:'cli_turn_offer',...claims,briefingId:randomUUID(),briefingSha256:hash(prompt)}
      const turn: Turn = {deviceId,offer,prompt,claimBy:Math.min(now()+30_000,offer.expiresAt),allowed:isCurrent,
        credits:0,stopping:false,acknowledged:false,...settled ? {settled} : {}}
      const run = executions.getExecution(bindingOf(turn))
      const lease = executions.getLease(bindingOf(turn))
      if (turns.size >= 32 || !allowsText(prompt) || !allowed(turn) || !run || !lease ||
          run.deviceId !== deviceId || run.taskId !== offer.taskId || run.status !== 'queued' ||
          lease.revokedAt !== null || lease.deviceId !== deviceId || lease.expiresAt !== offer.expiresAt ||
          run.subject !== v2TurnSubject(offer.taskId,offer.profileId,offer.workspaceId,offer.sessionId,offer.briefingSha256)) return false
      if (!broker.open(offer.executionId,offer.expiresAt,()=>allowed(turn),(watching,cursor)=>watchChange(turn,watching,cursor))) return false
      turns.set(offer.executionId,turn)
      tickets.set(offer.briefingId,turn)
      if (transport.sendLive(deviceId,offer)) return true
      revokeTurn(offer.executionId)
      return false
    },
    claimBriefing(req: IncomingMessage, data: unknown) {
      prune()
      if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 2 ||
          !('deviceId' in data) || typeof data.deviceId !== 'string' ||
          !('briefingId' in data) || typeof data.briefingId !== 'string') throw new AgentConsoleError('invalid_request')
      const token = /^Bearer ([!-~]{1,512})$/u.exec(req.headers.authorization ?? '')?.[1]
      if (!token || !authenticate(data.deviceId,token)) throw new AgentConsoleError('unauthorized')
      const turn = tickets.get(data.briefingId)
      if (!turn || turn.deviceId !== data.deviceId || !turn.prompt || turn.prompt.includes(token) || !allowsText(turn.prompt) ||
          !transport.negotiatedCapabilities(data.deviceId).some(cap => cap.id === 'cli.turn.v1')) throw new AgentConsoleError('forbidden')
      const prompt = turn.prompt
      delete turn.prompt
      tickets.delete(data.briefingId)
      if (executions.startExecution({...bindingOf(turn),now:now()}) !== 'started') {
        revokeTurn(turn.offer.executionId)
        throw new AgentConsoleError('conflict')
      }
      broker.reconnect(turn.offer.executionId)
      return {prompt}
    },
    interruptTurn(executionId: string) {
      prune()
      const turn = turns.get(executionId)
      if (!turn || executions.getExecution(bindingOf(turn))?.status !== 'running') return false
      if (turn.stopping) return true
      if (!sendInterrupt(turn)) return false
      turn.stopping = true
      return true
    },
    turnState(executionId: string) {
      prune()
      const turn = turns.get(executionId)
      return turn ? { pendingClaim:turn.prompt !== undefined, stopping:turn.stopping, acknowledged:turn.acknowledged } : undefined
    },
    watchTurn: broker.watch.bind(broker),
    revokeTurn,
    prune,
    attachToHttpServer(server: Server): () => void {
      const existing = attachments.get(server)
      if (existing) return existing
      const detachTransport = transport.attachToHttpServer(server)
      function rejectUnmatched(req: IncomingMessage, socket: Duplex): void {
        let pathname: string | undefined
        try { pathname = new URL(req.url ?? '/', 'http://localhost').pathname } catch { /* Reject malformed targets. */ }
        const rawPath = req.url?.split('?')[0]
        if (pathname === v1Path || rawPath === DEVICE_PROTOCOL_V2_PATH) return
        socket.on('error', () => socket.destroy())
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
      }
      const detach = () => {
        if (attachments.get(server) !== detach) return
        attachments.delete(server)
        server.off('upgrade', rejectUnmatched)
        detachTransport()
      }
      attachments.set(server, detach)
      server.on('upgrade', rejectUnmatched)
      return detach
    },
    close() {
      for (const detach of attachments.values()) detach()
      windows.clear()
      turns.clear()
      tickets.clear()
      for (const finish of ideRequests.values()) finish(false)
      broker.clear()
      return transport.close()
    },
  }
}
