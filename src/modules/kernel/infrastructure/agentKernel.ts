import type {
  AgentKernel,
  AgentKernelDependencies,
  KernelMessageAttachment,
  KernelModelMessage,
  KernelModelUsage,
  KernelStreamEvent,
  KernelToolContext,
  KernelToolDefinition,
  KernelToolExecutionResult,
  KernelTurnClassification,
  KernelTurnInput,
  KernelTurnResult,
  ParticipationPreCheck,
  PendingApprovalSummary,
} from '../../../contracts/agentKernel.js'
import type { ActionRiskDecision, ActionRiskPolicy } from '../../../contracts/deviceGateway.js'
import type { PersonaExtensionPipeline } from '../../../contracts/personaExtension.js'
import type { CommitmentRecord, UnifiedCommitmentStore, UnifiedScopeKey } from '../../../contracts/unifiedStorage.js'
import { assertValidUnifiedScopeKey, serializeUnifiedScopeKey } from '../../storage/domain/unifiedStorageDomain.js'
import { createToolCallAccumulator } from '../domain/sseStreamParser.js'
import { classifyKernelTurn, composeKernelSystemPrompt } from '../domain/turnClassifier.js'

export interface AgentKernelOptions extends AgentKernelDependencies {
  readonly personaPipeline?: PersonaExtensionPipeline
  readonly resolveBaseSystemPrompt?: (input: {
    readonly platform: string
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly senderName: string
    readonly classification: KernelTurnClassification
  }) => string | undefined
  readonly formatUserMessage?: (input: {
    readonly scope: UnifiedScopeKey
    readonly senderId: string
    readonly senderName: string
    readonly text: string
  }) => string
  readonly toolResolver?: (input: {
    platform: string
    scope: UnifiedScopeKey
    classification: KernelTurnClassification
  }) => readonly KernelToolDefinition[]
  readonly riskPolicy?: ActionRiskPolicy
  readonly participationPreCheck?: ParticipationPreCheck
  readonly maxToolRounds?: number
  readonly workingHistoryLimit?: number
  readonly longTermRecallLimit?: number
  readonly now?: () => number
}

const approvalLeaseDurationMs = 60_000
const usageFields = ['inputTokens', 'outputTokens', 'cachedTokens', 'totalTokens'] as const

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseJsonObject(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object')
  return value as Record<string, unknown>
}

function parseWorkingAttachments(json: string | null): KernelMessageAttachment[] | undefined {
  if (!json) return undefined
  try {
    const value: unknown = JSON.parse(json)
    if (!Array.isArray(value) || !value.length) return undefined
    const valid = value.every((item: unknown): item is KernelMessageAttachment => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false
      const attachment = item as Record<string, unknown>
      const { kind } = attachment
      return (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'file') &&
        Object.keys(attachment).every(key => key === 'kind' ||
          (key === 'mime' || key === 'name' || key === 'url' || key === 'base64') && typeof attachment[key] === 'string')
    })
    return valid ? value : undefined
  } catch {
    return undefined
  }
}

function addUsage(total: KernelModelUsage | undefined, round: KernelModelUsage): KernelModelUsage {
  const sums: Partial<Record<keyof KernelModelUsage, number>> = { ...total }
  for (const key of usageFields) {
    const count = round[key]
    if (count !== undefined) sums[key] = (sums[key] ?? 0) + count
  }
  return sums
}

function readApprovalPayload(record: CommitmentRecord) {
  if (record.kind !== 'deferred_action' || record.riskTier !== 'L2_CONFIRM_REQUIRED') return null
  try {
    const { toolName, argumentsJson, turnId, callId, platform } = parseJsonObject(record.payloadJson)
    if (typeof toolName !== 'string' || typeof argumentsJson !== 'string' || typeof turnId !== 'string'
      || typeof callId !== 'string' || typeof platform !== 'string') return null
    if (record.idempotencyKey !== `kernel-l2:${turnId}:${callId}` || record.title !== toolName) return null
    return { toolName, argumentsJson, turnId, platform }
  } catch {
    return null
  }
}

async function claimApprovedAction(
  store: UnifiedCommitmentStore,
  approved: CommitmentRecord,
  leaseOwner: string,
  now: number,
): Promise<CommitmentRecord | undefined> {
  const claimed = await store.claimDue({
    id: approved.id,
    now,
    leaseOwner,
    leaseDurationMs: approvalLeaseDurationMs,
    limit: 1,
    agentId: approved.agentId,
  })
  return claimed.find(record => record.id === approved.id)
}

export function createAgentKernel(options: AgentKernelOptions): AgentKernel {
  const { storage, embeddingPort } = options
  const now = options.now ?? Date.now
  const configuredRounds = options.maxToolRounds ?? 6
  const maxToolRounds = Number.isNaN(configuredRounds) ? 6 : Math.min(12, Math.max(1, Math.trunc(configuredRounds)))
  let approvalClaims = Promise.resolve()

  function resolveTools(platform: string, scope: UnifiedScopeKey, classification: KernelTurnClassification) {
    const tools = options.toolResolver?.({ platform, scope, classification }) ?? []
    return new Map(tools.map(tool => [tool.name, tool]))
  }

  function evaluateRisk(scope: UnifiedScopeKey, tool: KernelToolDefinition): ActionRiskDecision {
    const deviceTool = tool.deviceTool === true
    const riskTier = tool.riskTier === 'L0_READ' || tool.riskTier === 'L1_SAFE_WRITE' ? tool.riskTier : 'L2_CONFIRM_REQUIRED'
    if (options.riskPolicy) {
      return options.riskPolicy.evaluate({
        trustDomain: scope.trustDomain,
        scope,
        toolName: tool.name,
        deviceTool,
        declaredRiskTier: riskTier,
        ...(tool.readOnly === undefined ? {} : { readOnly: tool.readOnly }),
        ...(tool.reversible === undefined ? {} : { reversible: tool.reversible }),
      })
    }

    const allowed = !deviceTool || scope.trustDomain === 'owner'
    return {
      allowed,
      riskTier,
      requiresApproval: riskTier === 'L2_CONFIRM_REQUIRED',
      reason: allowed ? '' : 'Device tools require an owner scope',
    }
  }

  async function* streamTurn(input: KernelTurnInput): AsyncGenerator<KernelStreamEvent, KernelTurnResult, void> {
    const scope = assertValidUnifiedScopeKey(input.scope)
    let classification: KernelTurnClassification | undefined
    let replyText = ''
    let rounds = 0
    let toolCallsExecuted = 0
    let suppressedPersonaExtensions: readonly string[] = []
    let activePersonaExtensions: readonly string[] = []
    let usage: KernelModelUsage | undefined
    const pendingApprovals = new Map<string, PendingApprovalSummary>()

    const isCurrent = () => !input.signal?.aborted && input.isCurrent?.() !== false
    function assertCurrent(): void {
      input.signal?.throwIfAborted()
      if (!isCurrent()) throw new DOMException('Turn authority revoked', 'AbortError')
    }
    async function ensureCurrent(): Promise<void> {
      assertCurrent()
      try {
        await input.ensureCurrent?.()
      } catch (error) {
        throw new DOMException(errorMessage(error), 'AbortError')
      }
      assertCurrent()
    }

    const callOptions = { ...(input.signal ? { signal: input.signal } : {}), isCurrent, ensureCurrent }
    function makeResult(status: KernelTurnResult['status'], message?: string): KernelTurnResult {
      return {
        turnId: input.turnId,
        status,
        classification: classification ?? classifyKernelTurn(input),
        replyText,
        rounds,
        toolCallsExecuted,
        pendingApprovals: [...pendingApprovals.values()],
        suppressedPersonaExtensions,
        activePersonaExtensions,
        ...(usage ? { usage } : {}),
        ...(message === undefined ? {} : { errorMessage: message }),
      }
    }

    let result: KernelTurnResult
    try {
      await ensureCurrent()
      assertCurrent()
      classification = classifyKernelTurn(input)
      yield { type: 'turn_classified', classification }

      await ensureCurrent()
      assertCurrent()
      const { record: incoming } = await storage.working.appendMessage({
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        role: 'user',
        text: input.text,
        ...(input.attachments ? { attachmentsJson: JSON.stringify(input.attachments) } : {}),
        ...(input.platformMessageId === undefined ? {} : { platformMessageId: input.platformMessageId }),
        ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
        createdAt: input.occurredAt,
      })
      assertCurrent()
      const [recentMessages, session] = await Promise.all([
        storage.working.listRecentMessages(scope, { limit: options.workingHistoryLimit ?? 20, beforeSeq: incoming.seq + 1, now: now() }),
        storage.working.getSession(scope),
      ])

      if (classification.requiresParticipationPreCheck && options.participationPreCheck) {
        await ensureCurrent()
        assertCurrent()
        const participation = await options.participationPreCheck({
          scope,
          senderId: input.senderId,
          senderName: input.senderName,
          text: input.text,
          recentMessages: recentMessages.map(({ senderName, role, text }) => ({ senderName, role, text })),
        }, callOptions)
        await ensureCurrent()
        assertCurrent()
        if (!participation.shouldRespond) {
          const skipped = makeResult('skipped')
          yield { type: 'skipped', reason: participation.reason }
          yield { type: 'turn_complete', result: skipped }
          return skipped
        }
      }

      await ensureCurrent()
      assertCurrent()
      let embedded = null
      if (embeddingPort?.configured && input.text.trim()) {
        embedded = await embeddingPort.embed(input.text, callOptions).catch(() => null)
        await ensureCurrent()
        assertCurrent()
      }
      const memories = await storage.longTerm.hybridSearch({
        viewerScope: scope, queryText: input.text, limit: options.longTermRecallLimit ?? 6, now: now(),
        ...(embedded ? { queryEmbedding: embedded.vector, embeddingModel: embedded.model } : {}),
      })
      await ensureCurrent()
      assertCurrent()
      const persona = await options.personaPipeline?.compose({
        platform: input.platform,
        scope,
        trustDomain: scope.trustDomain,
        mode: classification.mode,
        intent: classification.intent,
        taskFirst: classification.taskFirst,
        senderId: input.senderId,
        senderName: input.senderName,
        userText: input.text,
        now: now(),
        latestIncomingAt: input.occurredAt,
      })
      assertCurrent()
      if (persona) {
        suppressedPersonaExtensions = persona.suppressedIds
        activePersonaExtensions = persona.applied.map(item => item.extensionId)
      }

      const toolsByName = resolveTools(input.platform, scope, classification)
      const modelTools = Array.from(toolsByName.values(), ({ name, description, parameters }) => ({
        type: 'function' as const, function: { name, description, parameters },
      }))
      const resolvedBaseSystemPrompt = options.resolveBaseSystemPrompt?.({
        platform: input.platform,
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        classification,
      })?.trim() || options.baseSystemPrompt
      const messages: KernelModelMessage[] = [{
        role: 'system',
        content: composeKernelSystemPrompt({
          baseSystemPrompt: resolvedBaseSystemPrompt,
          classification,
          ...(persona ? { personaPromptBlock: persona.promptBlock } : {}),
          ...(session ? { workingSummary: session.activeSummary } : {}),
          longTermMemoryLines: memories.map(({ entry }) => entry.content),
        }),
      }]
      const history: KernelModelMessage[] = []
      let attachmentMessages = 0
      for (const record of [...recentMessages].reverse()) {
        const { role, text } = record
        if (role !== 'user' && role !== 'assistant') continue
        const content = role === 'user' && options.formatUserMessage
          ? options.formatUserMessage({ scope, senderId: record.senderId, senderName: record.senderName, text })
          : text
        const attachments = role === 'user' && attachmentMessages < 3
          ? (record.seq === incoming.seq ? input.attachments : undefined) ?? parseWorkingAttachments(record.attachmentsJson)
          : undefined
        if (attachments?.length) {
          attachmentMessages++
          history.push({ role, content, attachments })
        } else {
          history.push({ role, content })
        }
      }
      messages.push(...history.reverse())

      const toolContext: KernelToolContext = {
        turnId: input.turnId,
        platform: input.platform,
        scope,
        senderId: input.senderId,
        senderName: input.senderName,
        trustDomain: scope.trustDomain,
        taskFirst: classification.taskFirst,
        ...callOptions,
      }

      let reachedRoundLimit = false
      for (let round = 1; round <= maxToolRounds; round++) {
        const awaitingApproval = pendingApprovals.size > 0
        const calls = createToolCallAccumulator()
        let roundText = ''
        let roundUsage: KernelModelUsage | undefined

        await ensureCurrent()
        assertCurrent()
        rounds = round
        for await (const chunk of options.modelProvider.streamCompletion({
          model: options.defaultModel,
          messages: [...messages],
          ...(modelTools.length && !awaitingApproval ? { tools: modelTools } : {}),
          stream: true,
        }, callOptions)) {
          await ensureCurrent()
          assertCurrent()
          switch (chunk.type) {
            case 'text_delta':
              roundText += chunk.delta
              replyText += chunk.delta
              yield chunk
              break
            case 'reasoning_delta':
              yield chunk
              break
            case 'tool_call_delta':
              calls.push(chunk)
              break
            case 'usage':
              roundUsage = { ...roundUsage, ...chunk.usage }
              break
          }
          assertCurrent()
        }
        if (roundUsage) usage = addUsage(usage, roundUsage)

        const toolCalls = calls.finalize()
        if (!toolCalls.length || awaitingApproval) break
        messages.push({ role: 'assistant', content: roundText || null, toolCalls })

        for (const call of toolCalls) {
          await ensureCurrent()
          assertCurrent()
          const tool = toolsByName.get(call.name)
          const decision = tool && evaluateRisk(scope, tool)
          let output: KernelToolExecutionResult

          if (!tool) {
            output = { status: 'failed', content: `Unknown tool: ${call.name}` }
          } else if (!decision?.allowed) {
            output = { status: 'failed', content: `Permission denied for ${tool.name}: ${decision?.reason || 'Tool is unavailable'}` }
          } else if (decision.requiresApproval || decision.riskTier === 'L2_CONFIRM_REQUIRED' || tool.riskTier === 'L2_CONFIRM_REQUIRED') {
            const timestamp = now()
            const payloadJson = JSON.stringify({
              toolName: tool.name, argumentsJson: call.argumentsJson, turnId: input.turnId, callId: call.id, platform: input.platform,
            })
            assertCurrent()
            const { record } = await storage.commitments.create({
              agentId: scope.agentId,
              trustDomain: scope.trustDomain,
              target: scope,
              createdBy: input.senderId,
              kind: 'deferred_action',
              riskTier: 'L2_CONFIRM_REQUIRED',
              title: tool.name,
              payloadJson,
              idempotencyKey: `kernel-l2:${input.turnId}:${call.id}`,
              scheduleAt: timestamp,
              now: timestamp,
            })
            await ensureCurrent()
            assertCurrent()
            if (record.targetScopeKey !== serializeUnifiedScopeKey(scope) || record.createdBy !== input.senderId || record.payloadJson !== payloadJson) {
              output = { status: 'failed', content: `Approval unavailable for ${tool.name}: conflicting call ID` }
            } else if (record.status !== 'awaiting_approval') {
              output = { status: 'failed', content: `Approval for ${tool.name} already has status ${record.status}` }
            } else {
              const summary = `Approval required for ${tool.name}`
              messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: summary })
              if (!pendingApprovals.has(record.id)) {
                const approval = { commitmentId: record.id, callId: call.id, toolName: tool.name, argumentsJson: call.argumentsJson, summary }
                pendingApprovals.set(record.id, approval)
                yield { type: 'approval_required', callId: call.id, commitmentId: record.id, toolName: tool.name, riskTier: 'L2_CONFIRM_REQUIRED', summary }
              }
              continue
            }
          } else {
            yield { type: 'tool_call_start', callId: call.id, name: call.name, riskTier: decision.riskTier }
            await ensureCurrent()
            assertCurrent()
            try {
              const parsedArgs = parseJsonObject(call.argumentsJson)
              try {
                toolCallsExecuted++
                output = await tool.execute(parsedArgs, toolContext)
              } catch (error) {
                output = { status: 'failed', content: `Tool ${tool.name} failed: ${errorMessage(error)}` }
              }
            } catch (error) {
              output = { status: 'failed', content: `Invalid arguments for ${tool.name}: ${errorMessage(error)}` }
            }
            await ensureCurrent()
            assertCurrent()
          }

          messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: output.content })
          yield { type: 'tool_call_result', callId: call.id, name: call.name, status: output.status, content: output.content }
        }
        reachedRoundLimit = round === maxToolRounds && pendingApprovals.size === 0
      }

      await ensureCurrent()
      assertCurrent()
      if (replyText.trim()) {
        await storage.working.appendMessage({
          scope, senderId: scope.agentId, senderName: 'assistant', role: 'assistant', text: replyText, createdAt: now(),
        })
        assertCurrent()
      }

      if (reachedRoundLimit) {
        const message = `Tool round limit reached (${maxToolRounds})`
        yield { type: 'error', code: 'tool_round_limit', message }
        result = makeResult('failed', message)
      } else {
        result = makeResult(pendingApprovals.size ? 'awaiting_approval' : 'completed')
      }
    } catch (error) {
      const message = errorMessage(error)
      const aborted = !isCurrent() || (error instanceof Error && error.name === 'AbortError')
      if (!aborted) yield { type: 'error', code: 'turn_failed', message }
      result = makeResult(aborted ? 'aborted' : pendingApprovals.size ? 'awaiting_approval' : 'failed', message)
    }

    yield { type: 'turn_complete', result }
    return result
  }

  const runTurn: AgentKernel['runTurn'] = async (input, onEvent) => {
    for await (const event of streamTurn(input)) {
      onEvent?.(event)
      if (event.type === 'turn_complete') return event.result
    }
    throw new Error('Kernel stream ended without a turn result')
  }

  const approvePendingAction: AgentKernel['approvePendingAction'] = async (commitmentId, approval) => {
    const store = storage.commitments
    const record = await store.get(commitmentId)
    if (!record) return { status: 'not_found' }
    if (record.status !== 'awaiting_approval') return { status: 'not_awaiting_approval' }

    const payload = readApprovalPayload(record)
    if (!payload) return { status: 'failed', output: 'Invalid kernel approval payload' }
    if (!approval.approvedBy.trim()) return { status: 'failed', output: 'An approving identity is required' }

    const clock = () => approval.now ?? now()
    const leaseOwner = approval.leaseOwner ?? `kernel-approval:${crypto.randomUUID()}`
    const claim = approvalClaims.then(async () => {
      const timestamp = clock()
      if (record.scheduleAt > timestamp) return { status: 'failed', output: 'Commitment is not due' } as const
      const approved = await store.approve(commitmentId, timestamp)
      if (!approved) return { status: 'not_awaiting_approval' } as const
      const action = await claimApprovedAction(store, approved, leaseOwner, timestamp)
      return action ? { status: 'claimed', action } as const : { status: 'failed', output: 'Could not claim the approved action' } as const
    })
    approvalClaims = claim.then(() => {}, () => {})
    const claimed = await claim
    if (claimed.status !== 'claimed') return claimed

    const { action } = claimed
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({
      commitmentId, version: action.version, targetScopeKey: action.targetScopeKey,
      approvedBy: approval.approvedBy, leaseOwner, payloadJson: action.payloadJson,
    })))
    const proof = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    const execution = await store.beginExecution({ id: commitmentId, leaseOwner, preDispatchProofSha256: proof, now: clock() })
    if (!execution) return { status: 'failed', output: 'Could not begin execution of the approved action' }

    async function markUnknown(reason: string) {
      await store.markUnknown({ id: commitmentId, leaseOwner, reason, now: clock() })
      return { status: 'unknown', output: reason } as const
    }
    async function fail(reason: string) {
      const settled = await store.fail({ id: commitmentId, leaseOwner, reason, now: clock() })
      return settled ? { status: 'failed', output: reason } as const : markUnknown(reason)
    }

    try {
      const scope = execution.target
      const classification = classifyKernelTurn({ scope, directlyAddressed: true, text: '', forcedIntent: 'explicit_task' })
      const tool = resolveTools(payload.platform, scope, classification).get(payload.toolName)
      if (!tool) return await fail(`Unknown tool: ${payload.toolName}`)

      const decision = evaluateRisk(scope, tool)
      if (!decision.allowed) return await fail(`Permission denied for ${tool.name}: ${decision.reason}`)

      let args: Record<string, unknown>
      try {
        args = parseJsonObject(payload.argumentsJson)
      } catch (error) {
        return await fail(`Invalid arguments for ${tool.name}: ${errorMessage(error)}`)
      }

      let hasLease = true
      const isCurrent = () => hasLease && clock() <= (execution.leaseUntil ?? 0)
      async function ensureCurrent(): Promise<void> {
        const latest = await store.get(commitmentId)
        hasLease = latest?.status === 'executing' && latest.leaseOwner === leaseOwner && latest.preDispatchProofSha256 === proof
        if (!isCurrent()) throw new Error('Approved action lost its execution lease')
      }
      const context: KernelToolContext = {
        turnId: payload.turnId,
        platform: payload.platform,
        scope,
        senderId: approval.approvedBy,
        senderName: approval.approvedBy,
        trustDomain: scope.trustDomain,
        taskFirst: true,
        isCurrent,
        ensureCurrent,
      }

      await ensureCurrent()
      if (!isCurrent()) return await markUnknown('Approved action lost its execution lease')
      const output = await tool.execute(args, context)
      if (output.status === 'failed') return await fail(output.content)
      if (output.status === 'unknown') return await markUnknown(output.content)

      const settled = await store.complete({
        id: commitmentId, leaseOwner, resultJson: JSON.stringify({ status: output.status, content: output.content }), now: clock(),
      })
      if (!settled) return await markUnknown('Could not settle the approved action')
      return { status: 'executed', output: output.content }
    } catch (error) {
      return markUnknown(errorMessage(error))
    }
  }

  return { streamTurn, runTurn, approvePendingAction }
}
