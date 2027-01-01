import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { CliLive, CliTurnOffer, PetAction, PetState, PetReply } from '../../../contracts/deviceProtocolV2.js'
import type { WorkflowClaim, WorkflowCompletion } from '../../../contracts/workflows.js'
import type { DataScope } from '../../../contracts/persistence.js'
import { createWsDeviceV2Server } from '../../devices/infrastructure/wsDeviceV2Server.js'
import { validateTaskBook } from './workflowGraph.js'
import { cliLiveWindow, shareableWorkflowPlan } from '../../jobs/cliLiveWindow.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const planRejection = 'workflow_plan_rejected'
const rejectedPlanDigest = digest(planRejection)
const adapters = { codex: 'codex', agy: 'agy', deepseekHarness: 'dsh' } as const
const risk = 'L2_CONFIRM_REQUIRED'
const features = ['cli.workflow.v1', 'cli.turn.v1', 'cli.interrupt.v1', 'task.receipt'] as const
const freeze = (leaseId: string, status: 'failure' | 'unknown', reason: string): WorkflowCompletion =>
  ({ leaseId, status, output: { errors: [reason] }, ...(status === 'failure' ? { notStarted: true } : {}) })
export type WorkflowDeviceProfile = {
  readonly workspaceId: string
  readonly profileId: string
  readonly adapter: 'codex' | 'agy' | 'dsh'
  readonly sessionId: string
  readonly allowWrite?: boolean
  readonly allowNativeSubagents?: boolean
  readonly worktreeId?: string
  readonly runId?: string
  readonly childId?: string
}
export type WorkflowDevicePolicy = {
  readonly deviceId: string
  readonly tokenSha256: string
  readonly name?: string
  readonly platform?: 'windows' | 'macos' | 'linux'
  readonly kind?: 'Desktop' | 'HostAgent'
  readonly createdAt?: number
  readonly workspaces: readonly WorkflowDeviceProfile[]
}

export type DeviceReceipt = {
  deviceId: string
  executionId: string
  leaseGeneration: number
  status: 'succeeded' | 'failed' | 'unknown'
  evidenceSha256: string
  artifactId?: string
  workflowPlan?: string
  workflowSessionId?: string
}
export interface WorkflowDeviceLedger {
  lease(claim: WorkflowClaim, deviceId: string, scope: DataScope): Promise<number | undefined>
  complete(claim: WorkflowClaim, result: WorkflowCompletion, scope: DataScope): Promise<void>
  releaseBriefing(claim: WorkflowClaim, deviceId: string, leaseGeneration: number, scope: DataScope): Promise<void>
  receiptScope(input: DeviceReceipt): Promise<DataScope | undefined>
  briefingUnreleased(input: DeviceReceipt, scope: DataScope): Promise<boolean>
  sessionPrefixes(input: DeviceReceipt, scope: DataScope): Promise<readonly string[]>
  hasReceipt(input: DeviceReceipt, scope: DataScope, results: readonly WorkflowCompletion[]): Promise<boolean>
  archiveReceipt(input: DeviceReceipt, scope: DataScope, result: WorkflowCompletion): Promise<'accepted' | 'duplicate'>
}

interface Options {
  readonly ledger: WorkflowDeviceLedger
  readonly devices: readonly WorkflowDevicePolicy[]
  readonly rootScope: DataScope
  readonly signal: AbortSignal
  readonly allowsText: (text: string) => boolean
  readonly enabled: (deviceId: string) => boolean
  readonly canExecute: (deviceId: string, scope: DataScope) => boolean
  readonly onConnected?: (deviceId: string) => void
  readonly privateDesktop: (deviceId: string) => boolean
  readonly allowInsecureHttp?: boolean | (() => boolean)
  readonly trustedProxyHost?: () => string | undefined
  readonly trustedProxyIp?: string
}
type Turn = {
  readonly deviceId: string
  readonly offer: CliTurnOffer
  readonly leaseId: string
  readonly claim: WorkflowClaim
  readonly scope: DataScope
  readonly claimBy: number
  readonly output: ReturnType<typeof cliLiveWindow>
  readonly complete: (result: WorkflowCompletion) => void
  readonly signal: AbortSignal
  prompt?: string
  claimed: boolean
  settling?: boolean
  stopReason?: string
  claiming?: Promise<void>
  stopped: boolean
  watchId: string
  credits: number
  nextSeq: number
  timeout?: NodeJS.Timeout
  stop?: () => void
}

function routeProfile(policy: WorkflowDevicePolicy | undefined, claim: WorkflowClaim, scope: DataScope, legacy: boolean) {
  const target = claim.node.target
  if (!policy || claim.node.kind !== 'cli' || !target ||
      !['read-only', 'worktree'].includes(target.permission) || !Object.hasOwn(adapters, target.tool) ||
      (claim.phase === 'execute' && target.permission !== 'worktree') ||
      (claim.phase === 'plan' && target.permission !== 'read-only')) return undefined
  const profile = policy.workspaces.find(item => item.workspaceId === target.workspaceId &&
    item.adapter === adapters[target.tool] && (target.permission === 'worktree' ? item.runId === claim.runId && item.childId === claim.workspace?.childId : !item.runId))
  if (!profile || (target.permission === 'worktree' && (!profile.allowWrite || !profile.worktreeId ||
      profile.runId !== claim.runId)) || (target.allowNativeSubagents && (!profile.allowNativeSubagents || target.permission !== 'worktree')) ||
      (profile.adapter === 'agy' && (target.continueSession || target.permission !== 'read-only')) ||
      (target.continueSession && !nativeSession(profile, claim, policy.deviceId, scope, legacy))) return undefined
  return profile
}

export function sessionPrefix(deviceId: string, workspaceId: string, adapter: string, scope?: DataScope) {
  const namespace = scope ? [scope.tenantId, scope.ownerUserId, deviceId, workspaceId, adapter] : [deviceId, workspaceId, adapter]
  return 'device-' + digest(JSON.stringify(namespace)).slice(0, 24) + ':'
}
function nativeSession(profile: WorkflowDeviceProfile, claim: WorkflowClaim, deviceId: string, scope: DataScope, legacy: boolean) {
  const prefixes = [sessionPrefix(deviceId, profile.workspaceId, profile.adapter, scope)]
  if (legacy) prefixes.push(sessionPrefix(deviceId, profile.workspaceId, profile.adapter))
  const prefix = prefixes.find(value => claim.sessionRef?.startsWith(value))
  if (!prefix || !claim.sessionRef) return
  const id = claim.sessionRef.slice(prefix.length)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(id)) return
  if (profile.adapter === 'codex' && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)) return
  return id
}

export class WorkflowDeviceError extends Error {
  constructor(readonly code: 'invalid_request' | 'unauthorized' | 'forbidden' | 'conflict' | 'unavailable') { super(code) }
}

export function createWorkflowDeviceBridge({
  ledger, devices, rootScope, signal, allowsText, enabled, canExecute, privateDesktop, onConnected,
  allowInsecureHttp = false, trustedProxyHost, trustedProxyIp,
}: Options) {
  const policies = new Map(devices.map(device => [device.deviceId, device]))
  const turns = new Map<string, Turn>()
  const tickets = new Map<string, Turn>()
  const busy = new Set<string>()
  const observations = new Map<string, { connectedAt: number; disconnectedAt: number | null }>()
  let closed = false
  let closing: Promise<void> | undefined

  function authenticate(deviceId: string, token: string) {
    const device = policies.get(deviceId)
    return !closed && !signal.aborted && enabled(deviceId) && !!device && /^[a-f0-9]{64}$/u.test(device.tokenSha256) &&
      timingSafeEqual(Buffer.from(device.tokenSha256, 'hex'), Buffer.from(digest(token), 'hex'))
  }

  function connected(deviceId: string, caps = transport.negotiatedCapabilities(deviceId)) {
    return enabled(deviceId) && features.every(required => caps.some(cap => required === cap.id &&
      (required !== 'cli.turn.v1' || cap.riskTier === risk)))
  }

  function eligible(claim: WorkflowClaim, scope = rootScope) {
    const deviceId = claim.node.target?.deviceId
    return !closed && !signal.aborted && !!deviceId && !busy.has(deviceId) && canExecute(deviceId, scope) &&
      !!routeProfile(policies.get(deviceId), claim, scope, scope.ownerUserId === rootScope.ownerUserId) && connected(deviceId) &&
      (!claim.workspace?.childId || transport.negotiatedCapabilities(deviceId).some(cap=>cap.id==='cli.subtask.v1'))
  }

  function clear(turn: Turn, result: WorkflowCompletion) {
    if (turn.stopped) return
    turn.stopped = true
    const { executionId, leaseGeneration, briefingId } = turn.offer
    clearTimeout(turn.timeout)
    if (turn.stop) turn.signal.removeEventListener('abort', turn.stop)
    delete turn.prompt
    turn.output.discard()
    tickets.delete(briefingId)
    turns.delete(turn.deviceId)
    if (turn.claimed && policies.has(turn.deviceId) && enabled(turn.deviceId)) transport.sendLive(turn.deviceId, {
      type: 'watch_stop', executionId, leaseGeneration, watchId: turn.watchId, epoch: 1,
    })
    turn.complete(result)
  }

  function stop(turn: Turn, reason: string) {
    if (turn.settling) { turn.stopReason = reason; return }
    const { executionId, leaseGeneration } = turn.offer
    // A briefing which may have been released is never replayed after interruption.
    if ((turn.claimed || turn.claiming) && policies.has(turn.deviceId) && enabled(turn.deviceId)) {
      transport.sendLive(turn.deviceId, { type: 'cli_interrupt', executionId, leaseGeneration })
    }
    clear(turn, freeze(turn.leaseId, turn.claimed || turn.claiming ? 'unknown' : 'failure', reason))
  }

  function live(turn: Turn, frame: CliLive) {
    if (!turn.claimed || !turn.credits || frame.seq < turn.nextSeq || Buffer.byteLength(frame.text) > 2048) return
    turn.credits--
    const gap = turn.nextSeq > 0 && frame.seq > turn.nextSeq
    turn.nextSeq = frame.seq + 1
    if (frame.kind === 'gap' || gap) {
      turn.output.discard()
    } else turn.output.push(frame.text)
    if (turn.credits <= 8 && transport.sendLive(turn.deviceId, {
      type: 'live_credit', executionId: frame.executionId, leaseGeneration: frame.leaseGeneration, credits: 16,
    })) turn.credits += 16
  }

  let petHandler: ((deviceId:string, action:PetAction)=>Promise<PetReply>) | undefined
  const allowHttp = () => (typeof allowInsecureHttp === 'function' ? allowInsecureHttp() : allowInsecureHttp === true)
  const transport = createWsDeviceV2Server({
    authenticate,
    trustedTransport: request => secure(request),
    allowCapability(deviceId, capability) {
      const policy = policies.get(deviceId)
      if (!policy) return false
      if (capability === 'device.status' || capability === 'task.receipt' && policy.kind === 'HostAgent') return true
      if (capability === 'desktop.pet.v1' || capability === 'desktop.pet.reply.v1' || capability === 'notification.state.v1') return privateDesktop(deviceId)
      if (capability === 'cli.subtask.v1') return policy.workspaces.some(w => w.allowWrite && w.childId)
      return policy.workspaces.length > 0 && [...features, 'session.live.v1', 'session.watch.v1'].some(value => value === capability)
    },
    async acceptReceipt(input) {
      if (input.artifactId !== undefined) throw new WorkflowDeviceError('forbidden')
      if ((input.workflowPlan !== undefined || input.workflowSessionId !== undefined) && input.status !== 'succeeded') {
        throw new WorkflowDeviceError('forbidden')
      }
      const scope = await ledger.receiptScope(input)
      if (!scope) throw new WorkflowDeviceError('conflict')
      const turn = turns.get(input.deviceId)
      const plan = input.workflowPlan !== undefined && shareableWorkflowPlan(input.workflowPlan)
        ? validateTaskBook({ content: input.workflowPlan, sha256: digest(input.workflowPlan) }) : undefined
      const rejected = input.workflowPlan !== undefined
        ? !plan || !allowsText(input.workflowPlan)
        : input.status === 'failed' && input.evidenceSha256 === rejectedPlanDigest
      const prefixes = input.workflowSessionId === undefined || (!plan && rejected) ? [] : await ledger.sessionPrefixes(input, scope)
      const sessionRefs = prefixes.map(prefix => prefix + input.workflowSessionId)
      const validSession = !input.workflowSessionId || (!!sessionRefs[0] && sessionRefs[0].length <= 128)
      if (!rejected && !validSession) throw new WorkflowDeviceError('forbidden')

      // Match the exact committed outcome even if the Hub's configured secrets
      // changed after a lost ACK. Only the current policy can authorize a new handoff.
      const status = input.status === 'succeeded' ? 'success' : input.status === 'failed' ? 'failure' : 'unknown'
      const offered: WorkflowCompletion = { leaseId: input.executionId, status, output: {
        artifacts: ['sha256:' + input.evidenceSha256], ...(status === 'success' ? { exitCode: 0 } : {}),
        ...(plan ? { taskBook: plan } : {}), ...(sessionRefs[0] ? { sessionRef: sessionRefs[0] } : {}),
      } }
      const proofs: WorkflowCompletion[] = []
      if (validSession && (!rejected || plan)) {
        proofs.push(offered)
        if (sessionRefs[1]) proofs.push({ ...offered, output: { ...offered.output, sessionRef: sessionRefs[1] } })
      }
      let result = offered
      if (plan || rejected) {
        const evidence = digest(JSON.stringify([input.evidenceSha256, input.workflowPlan, input.workflowSessionId]))
        const failure: WorkflowCompletion = { leaseId: input.executionId, status: 'failure',
          output: { artifacts: ['sha256:' + evidence], errors: [planRejection] } }
        proofs.push(failure)
        if (rejected) result = failure
      }
      if (await ledger.hasReceipt(input, scope, proofs)) return 'duplicate'
      const archive = async () => {
        const outcome = await ledger.archiveReceipt(input, scope, result)
        return rejected ? 'plan_rejected' as const : outcome
      }
      // A rejected HTTP claim can produce a receipt before a briefing was
      // released. Acknowledge its disposal only for a durable, scoped binding.
      if (input.status !== 'succeeded') {
        const unreleased = await ledger.briefingUnreleased(input, scope)
        const active = turns.get(input.deviceId)
        if (active?.offer.executionId === input.executionId && active.offer.leaseGeneration === input.leaseGeneration) {
          // The HTTP release may race this WS frame. Once a claim starts, wait
          // for its commit or rollback and re-read before deciding on disposal.
          if (active.claiming) await active.claiming
          if (unreleased && !active.claimed && (!active.stopped || await ledger.briefingUnreleased(input, scope))) {
            stop(active, 'workflow_device_briefing_unavailable')
            return 'discarded'
          }
        } else if (unreleased) return 'discarded'
      }
      if (!turn || turn.offer.executionId !== input.executionId || turn.offer.leaseGeneration !== input.leaseGeneration ||
          turn.scope.ownerUserId !== scope.ownerUserId || turn.scope.actorUserId !== scope.actorUserId ||
          turn.stopped || turn.signal.aborted || turn.offer.expiresAt <= Date.now()) {
        return archive()
      }
      if (!turn.claimed || !canExecute(input.deviceId, scope) ||
          ((plan || rejected) && turn.claim.phase !== 'plan') || (turn.claim.phase === 'plan' && result.status === 'success' && !plan)) {
        throw new WorkflowDeviceError('conflict')
      }
      turn.settling = true
      try {
        await ledger.complete(turn.claim, result, turn.scope)
        if (!await ledger.hasReceipt(input, scope, [result])) throw new WorkflowDeviceError('conflict')
      } catch (error) {
        turn.settling = false
        if (turn.stopReason || turn.signal.aborted || turn.offer.expiresAt <= Date.now()) {
          stop(turn, turn.stopReason ?? 'workflow_device_lease_ended')
          return archive()
        }
        throw error
      }
      if (!rejected && !turn.signal.aborted) turn.output.finish()
      clear(turn, result)
      return rejected ? 'plan_rejected' : 'accepted'
    },
    onLive(deviceId, frame) {
      if (frame.type === 'pet_action') {
        if (petHandler) void petHandler(deviceId,frame).then(reply => {
          if (!closed) transport.sendLive(deviceId,reply)
        }).catch(()=>undefined)
        return
      }
      if (frame.type !== 'cli_live') return
      const turn = turns.get(deviceId)
      if (!turn || turn.offer.executionId !== frame.executionId || turn.offer.leaseGeneration !== frame.leaseGeneration ||
          turn.offer.expiresAt <= Date.now() || turn.signal.aborted) return
      live(turn, frame)
    },
    onConnect(deviceId) {
      observations.set(deviceId, { connectedAt: Date.now(), disconnectedAt: null })
      onConnected?.(deviceId)
    },
    onDisconnect(deviceId) {
      const observation = observations.get(deviceId)
      if (observation && observation.disconnectedAt === null) observation.disconnectedAt = Date.now()
      const turn = turns.get(deviceId)
      if (turn) stop(turn, 'workflow_device_disconnected')
    },
    onRevoked(deviceId) {
      const turn = turns.get(deviceId)
      if (turn) stop(turn, 'workflow_device_revoked')
    },
  })

  function observeDisconnections() {
    const attached = new Set(transport.getConnectedDeviceIds())
    for (const [deviceId, observation] of observations) {
      if (observation.disconnectedAt === null && !attached.has(deviceId)) observation.disconnectedAt = Date.now()
    }
    return attached
  }
  function status() {
    const attached = observeDisconnections()
    return [...policies.keys()].sort().map(deviceId => {
      const capabilities = transport.negotiatedCapabilities(deviceId)
      const online = enabled(deviceId) && attached.has(deviceId) && transport.getConnectedDeviceIds().includes(deviceId) && !closed
      const observation = observations.get(deviceId)
      const active = online && busy.has(deviceId)
      return {
        deviceId, online, busy: active, workflowReady: online && connected(deviceId, capabilities),
        capabilities: online ? capabilities : [],
        connectedAt: observation?.connectedAt ?? null, disconnectedAt: observation?.disconnectedAt ?? null,
      }
    })
  }

  const liveness = setInterval(() => {
    observeDisconnections()
    for (const turn of turns.values()) if (!connected(turn.deviceId)) stop(turn, 'workflow_device_disconnected')
  }, 250)
  liveness.unref()

  async function execute(claim: WorkflowClaim, abort: AbortSignal, publish: (text: string) => void, scope = rootScope): Promise<WorkflowCompletion> {
    const deviceId = claim.node.target?.deviceId
    const target = claim.node.target
    const legacy = scope.ownerUserId === rootScope.ownerUserId
    const profile = deviceId && routeProfile(policies.get(deviceId), claim, scope, legacy)
    if (!deviceId || !target || !profile || !eligible(claim, scope)) {
      return freeze(claim.leaseId, 'failure', 'workflow_device_unavailable')
    }
    const now = Date.now()
    const leaseExpiresAt = Math.min(claim.leaseUntilMs, now + 5 * 60_000)
    if (abort.aborted || !Number.isSafeInteger(leaseExpiresAt) || leaseExpiresAt <= now) {
      return freeze(claim.leaseId, 'failure', 'workflow_device_lease_expired')
    }
    let prompt: string
    try {
      const book = [...claim.blackboard.input].reverse().map(item => item.output.taskBook).find(Boolean) ??
        claim.blackboard.trigger.taskBook
      if (book) {
        const source = validateTaskBook(book)
        if (!('content' in source)) return freeze(claim.leaseId, 'failure', 'workflow_device_requires_inline_task_book')
        prompt = source.content
      } else prompt = claim.node.goal ?? ''
      if (!prompt.trim() || Buffer.byteLength(prompt) > 16_384 || prompt.includes('\0') || !allowsText(prompt)) {
        return freeze(claim.leaseId, 'failure', 'workflow_device_briefing_denied')
      }
    } catch { return freeze(claim.leaseId, 'failure', 'workflow_device_briefing_denied') }
    busy.add(deviceId)
    const taskId = claim.stepId
    const executionId = claim.leaseId
    const mode = target.permission === 'worktree' ? 'controlled_write' : 'read_only'
    const resumeId = target.continueSession ? nativeSession(profile, claim, deviceId, scope, legacy) : undefined
    try {
      const leaseGeneration = await ledger.lease(claim, deviceId, scope)
      if (!leaseGeneration || closed || abort.aborted || !canExecute(deviceId, scope) || !connected(deviceId)) {
        return freeze(claim.leaseId, 'failure', 'workflow_device_unavailable')
      }
      const offer: CliTurnOffer = {
        type: 'cli_turn_offer', taskId, executionId, leaseGeneration, expiresAt: leaseExpiresAt,
        workspaceId: profile.workspaceId, profileId: profile.profileId, sessionId: profile.sessionId,
        briefingId: randomUUID(), briefingSha256: digest(prompt), adapter: profile.adapter, mode,
        continueSession: !!resumeId, allowNativeSubagents: target.allowNativeSubagents === true,
        ...(profile.childId ? { childId:profile.childId } : {}),
        ...(claim.phase ? { workflowPhase: claim.phase } : {}),
        ...(resumeId ? { workflowResumeId: resumeId } : {}),
        ...(mode === 'controlled_write' ? { runId: claim.runId, worktreeId: profile.worktreeId! } : {}),
      }
      const result = await new Promise<WorkflowCompletion>(complete => {
        const turn: Turn = { deviceId, offer, leaseId: claim.leaseId, claim, scope, output: cliLiveWindow(allowsText, publish), complete, prompt,
          claimBy: Math.min(Date.now() + 30_000, leaseExpiresAt), signal: abort, claimed: false,
          stopped: false, watchId: randomUUID(), credits: 0, nextSeq: 0 }
        turn.stop = () => stop(turn, 'workflow_device_cancelled')
        const expire = () => stop(turn, 'workflow_device_lease_expired')
        turn.timeout = setTimeout(expire, Math.max(1, turn.claimBy - Date.now()))
        turn.timeout.unref()
        abort.addEventListener('abort', turn.stop, { once: true })
        turns.set(deviceId, turn)
        tickets.set(offer.briefingId, turn)
        if (abort.aborted) turn.stop()
        else if (!transport.sendLive(deviceId, offer)) stop(turn, 'workflow_device_dispatch_rejected')
      })
      return result
    } catch {
      return freeze(claim.leaseId, 'unknown', 'workflow_device_state_unverified')
    } finally { busy.delete(deviceId) }
  }

  function secure(request: IncomingMessage) {
    if ((request.socket as import('node:tls').TLSSocket).encrypted === true) return true
    const host = request.headers.host ?? ''
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
    const remote = request.socket.remoteAddress ?? ''
    const expectedProxyHost = trustedProxyHost?.()
    if (expectedProxyHost && (trustedProxyIp ? remote === trustedProxyIp : local.includes(remote)) &&
        request.headers['x-forwarded-proto'] === 'https' && host === expectedProxyHost) return true
    if (allowHttp() && host && !/[\s\u0000-\u001f\u007f]/u.test(host) &&
        !request.headers.forwarded && !request.headers['x-forwarded-proto']) return true
    return local.includes(remote) && local.includes(request.socket.localAddress ?? '') &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu.test(host)
  }

  async function claimBriefing(request: IncomingMessage, input: unknown) {
    if (!secure(request)) throw new WorkflowDeviceError('forbidden')
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2 ||
        !('deviceId' in input) || typeof input.deviceId !== 'string' ||
        !('briefingId' in input) || typeof input.briefingId !== 'string') throw new WorkflowDeviceError('invalid_request')
    const token = /^Bearer ([!-~]{1,512})$/u.exec(request.headers.authorization ?? '')?.[1]
    if (!token || !authenticate(input.deviceId, token)) throw new WorkflowDeviceError('unauthorized')
    const turn = tickets.get(input.briefingId)
    if (!turn || turn.deviceId !== input.deviceId || !turn.prompt || turn.prompt.includes(token) || turn.claiming ||
        turn.claimBy <= Date.now() || turn.signal.aborted || !connected(turn.deviceId)) throw new WorkflowDeviceError('forbidden')
    const prompt = turn.prompt
    let finishClaim!: () => void
    turn.claiming = new Promise<void>(resolve => { finishClaim = resolve })
    try {
      const { executionId, leaseGeneration } = turn.offer
      if (await ledger.lease(turn.claim, turn.deviceId, turn.scope) !== leaseGeneration) throw new WorkflowDeviceError('conflict')
      await ledger.releaseBriefing(turn.claim, turn.deviceId, leaseGeneration, turn.scope)
      if (turn.stopped || Date.now() >= turn.offer.expiresAt || turn.signal.aborted ||
          !canExecute(turn.deviceId, turn.scope) || !connected(turn.deviceId)) {
        throw new WorkflowDeviceError('conflict')
      }
      turn.claimed = true
      tickets.delete(input.briefingId)
      delete turn.prompt
      clearTimeout(turn.timeout)
      turn.timeout = setTimeout(() => stop(turn, 'workflow_device_lease_expired'), turn.offer.expiresAt - Date.now())
      turn.timeout.unref()
      // The desktop registers its live turn before claiming the briefing.
      if (transport.sendLive(turn.deviceId, { type: 'watch_start', executionId, leaseGeneration,
        watchId: turn.watchId, epoch: 1, afterSeq: 0 }) &&
          transport.sendLive(turn.deviceId, { type: 'live_credit', executionId, leaseGeneration, credits: 16 })) turn.credits = 16
      return { prompt }
    } catch (error) {
      stop(turn, 'workflow_device_briefing_unverified')
      throw error
    } finally {
      delete turn.claiming
      finishClaim()
    }
  }

  function close(): Promise<void> {
    if (closing) return closing
    closed = true
    clearInterval(liveness)
    for (const turn of turns.values()) stop(turn, 'workflow_device_shutdown')
    signal.removeEventListener('abort', shuttingDown)
    closing = transport.close()
    return closing
  }
  function shuttingDown() { void close().catch(() => {}) }
  signal.addEventListener('abort', shuttingDown, { once: true })
  if (signal.aborted) shuttingDown()
  function registerPaired(policy: WorkflowDevicePolicy) {
    if (closed || signal.aborted || policies.has(policy.deviceId) ||
        [...policies.values()].some(row => row.tokenSha256 === policy.tokenSha256)) {
      throw new Error('Device is already registered or the host stopped')
    }
    policies.set(policy.deviceId, policy)
  }
  function revokePaired(id: string) {
    if (devices.some(entry => entry.deviceId === id)) throw new Error('Static registration is controlled by configuration')
    policies.delete(id)
    observations.delete(id)
    transport.revokeDevice(id)
  }
  return {
    onPet(handler: NonNullable<typeof petHandler>) { petHandler = handler },
    petDevices: () => transport.getConnectedDeviceIds().filter(id => transport.negotiatedCapabilities(id).some(c=>c.id==='desktop.pet.v1')),
    sendPet: (deviceId:string, frame:PetState) => transport.sendLive(deviceId,frame),
    authenticate,
    registerPaired, revokePaired, disconnect: (id: string) => transport.revokeDevice(id),
    cancelUser(userId: string) {
      for (const turn of turns.values()) if (turn.scope.ownerUserId === userId) stop(turn, 'workflow_device_revoked')
    },
    attachToHttpServer: (server: Server) => transport.attachToHttpServer(server), online: () =>
    transport.getConnectedDeviceIds().filter(deviceId => connected(deviceId)), status, eligible, execute, secure, claimBriefing, close }
}
