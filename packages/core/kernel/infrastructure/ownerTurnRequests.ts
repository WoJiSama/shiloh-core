import { createHash } from 'node:crypto'
import type { KernelStreamEvent, KernelTurnInput, KernelTurnResult, PendingApprovalSummary } from '../../../plugin-sdk/contracts/agentKernel.js'
import type { OwnerTurnRequestStore } from '../../../plugin-sdk/contracts/unifiedStorage.js'
import { serializeUnifiedScopeKey } from '../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { classifyKernelTurn } from '../../../plugin-sdk/modules/kernel/domain/turnClassifier.js'

type TurnStream = AsyncGenerator<KernelStreamEvent, KernelTurnResult, void>
export interface OwnerTurnAttempt {
  userId?: string
  assistantId?: string
  mayHaveWritten?: boolean
}

const errors = {
  conflict: '此请求编号已用于其他内容，请核对原请求。',
  processing: '请求仍在处理或上次处理被中断。请先核对结果。',
  unknown: '上次操作结果未确认，已阻止重复执行。请先核对结果。',
  unavailable: '原会话记录或审批已失效，无法再次返回原结果。',
  retryable: '上次请求在写入前中断，可再次提交。',
} as const

function hash(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

async function waitForTurn(done: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return done
  signal.throwIfAborted()
  let abort!: () => void
  try {
    await Promise.race([done, new Promise<void>(resolve => {
      abort = resolve
      signal.addEventListener('abort', abort, { once: true })
    })])
  } finally { signal.removeEventListener('abort', abort) }
}

export function createOwnerTurnCoordinator(
  store: OwnerTurnRequestStore | undefined,
  now: () => number,
  sanitizeReply: (text: string) => string,
  readApproval: (id: string, input: KernelTurnInput) => Promise<PendingApprovalSummary | undefined>,
) {
  const active = new Map<string, { digest: string; done: Promise<void> }>()

  return async function* coordinate(input: KernelTurnInput, run: (turn: KernelTurnInput, attempt?: OwnerTurnAttempt) => TurnStream): TurnStream {
    const { scope, senderId, platform, clientTurnId, platformMessageId } = input
    // Web can also reference a stored message to reconstruct multimodal context.
    // Such a reference is not a client request identifier.
    const hasRequestId = clientTurnId || ((platform === 'device' || input.deviceRequest) && platformMessageId)
    if (!store || scope.trustDomain !== 'owner' || scope.scopeKind !== 'owner' ||
        (platform !== 'web' && platform !== 'device') || !hasRequestId) return yield* run(input)

    const key = hash([platform, serializeUnifiedScopeKey(scope), senderId, clientTurnId, platformMessageId])
    const digest = hash([input.text, input.attachments?.map(({ kind, mime, name, url, base64 }) => [kind, mime, name, url, base64]) ?? [],
      input.replyToMessageId, input.personaId, input.forcedIntent, input.delegationDepth,
      ...(input.targetDeviceId === undefined && input.taskId === undefined ? [] : [input.targetDeviceId, input.taskId])])
    const isCurrent = () => !input.signal?.aborted && input.isCurrent?.() !== false
    const result = (status: KernelTurnResult['status'], replyText = '', pendingApprovals: PendingApprovalSummary[] = []): KernelTurnResult => ({
      turnId: input.turnId, status, classification: classifyKernelTurn(input), replyText, pendingApprovals,
      toolCallsExecuted: 0, rounds: 0, suppressedPersonaExtensions: [], activePersonaExtensions: [],
    })

    async function* stop(reason?: keyof typeof errors): TurnStream {
      const failure = reason ? { ...result('failed'), errorMessage: errors[reason] } : result('aborted')
      if (reason) yield { type: 'error', code: `owner_request_${reason}`, message: errors[reason] }
      yield { type: 'turn_complete', result: failure }
      return failure
    }

    try {
      if (!isCurrent()) return yield* stop()
      await input.ensureCurrent?.()
    } catch { return yield* stop() }
    if (!isCurrent()) return yield* stop()
    // A peer may have claimed the request while authority was checked.
    const peer = active.get(key)
    if (peer?.digest === digest) {
      try {
        await waitForTurn(peer.done, input.signal)
        if (!isCurrent()) return yield* stop()
        await input.ensureCurrent?.()
      } catch { return yield* stop() }
      if (!isCurrent()) return yield* stop()
    }
    const claim = store.claim({
      key, digest, scope, senderId, allowRetry: !peer, now: now(),
      ...(clientTurnId ? { clientTurnId } : {}), ...(platformMessageId ? { platformMessageId } : {}),
    })
    if (claim.state === 'completed') {
      const approvals: PendingApprovalSummary[] = []
      for (const id of claim.approvalIds) {
        const approval = await readApproval(id, input)
        if (approval) approvals.push(approval)
      }
      if (!isCurrent()) return yield* stop()
      if (claim.approvalIds.length && !approvals.length) return yield* stop('unavailable')
      const replay = result(approvals.length ? 'awaiting_approval' : 'completed', sanitizeReply(claim.replyText), approvals)
      input.onReplay?.()
      yield { type: 'turn_classified', classification: replay.classification }
      for (const { commitmentId, callId, toolName, summary } of approvals) {
        if (!isCurrent()) return yield* stop()
        yield { type: 'approval_required', commitmentId, callId, toolName, summary, riskTier: 'L2_CONFIRM_REQUIRED' }
      }
      if (!isCurrent()) return yield* stop()
      if (replay.replyText) yield { type: 'text_delta', delta: replay.replyText }
      if (!isCurrent()) return yield* stop()
      yield { type: 'turn_complete', result: replay }
      return replay
    }
    if (claim.state !== 'claimed') return yield* stop(claim.state)

    let release!: () => void
    active.set(key, { digest, done: new Promise<void>(resolve => { release = resolve }) })
    const attempt: OwnerTurnAttempt = {}
    let finished = false
    const finish = (outcome?: KernelTurnResult) => {
      // Losing the stream after dispatch must never authorize another tool invocation.
      const completed = outcome?.status === 'completed' || outcome?.status === 'awaiting_approval'
      const state = completed ? 'completed' : attempt.mayHaveWritten || attempt.assistantId ? 'unknown' : 'retryable'
      try {
        store.finish({ key, state, ...attempt, now: now(), approvalIds: outcome?.pendingApprovals.map(item => item.commitmentId) ?? [] })
      } finally {
        finished = true
        active.delete(key)
        release()
      }
    }
    try {
      // A known pre-dispatch failure can retry without adding a second user message.
      const request = platformMessageId ? input : { ...input, workingPlatformMessageId: `web-request:${key}` }
      for await (const event of run(request, attempt)) {
        if (event.type === 'turn_complete') {
          finish(event.result)
          yield event
          return event.result
        }
        yield event
      }
      throw new Error('Owner turn ended without a result')
    } finally {
      if (!finished) finish()
    }
  }
}
