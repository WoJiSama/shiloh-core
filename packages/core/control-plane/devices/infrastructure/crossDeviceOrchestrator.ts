import { createHash, randomUUID } from 'node:crypto'
import type { AgentKernel, KernelStreamEvent, KernelTurnInput, KernelTurnResult } from '../../../../plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type {
  CrossDeviceOrchestratorPort, CrossDeviceTaskRecord, CrossDeviceTaskStatus, CrossDeviceTaskStore, CrossDeviceTaskSubmitInput,
} from '../../../contracts/deviceOta.js'
import type { JarvisEventBus } from '../../../../plugin-sdk/contracts/eventBus.js'
import { createSlidingStreamScreener } from '../../../../plugin-sdk/modules/kernel/domain/kernelOutput.js'
import { allowsCompanionIdentifier, companionDisplayText, companionToolLabel } from '../../../../plugin-sdk/modules/devices/domain/companionPresentation.js'
import { readWebSessionId, validateDeviceId } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'
import type { ShilohMoodKind } from '../../../../plugin-sdk/contracts/deviceGateway.js'

const taskIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
const taskHistoryLimit = 1000

export interface CrossDeviceOrchestratorOptions {
  readonly scopedOwner?: boolean
  readonly agentId: string
  readonly ownerUserId: string
  readonly kernel: AgentKernel
  readonly gateway: DeviceNodeGateway
  readonly taskStore?: CrossDeviceTaskStore
  readonly eventBus?: JarvisEventBus
  readonly resolvePersonaName?: (deviceId: string, sessionId?: string) => string
  readonly resolveLegacyPersonaName?: (deviceId: string, sessionId: string) => string
  readonly resolveDefaultSessionId?: (deviceId: string) => string | undefined
  readonly onSessionUpdated?: (sessionId: string) => void | Promise<void>
  readonly moodService?: {
    startTurn(): { onEvent(event: KernelStreamEvent): void; close(): void }
    getSnapshot(): { readonly mood: ShilohMoodKind }
  }
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

function createMemoryTaskStore(): CrossDeviceTaskStore {
  const records = new Map<string, CrossDeviceTaskRecord>()

  function remember(record: CrossDeviceTaskRecord): void {
    records.set(record.taskId, record)
    if (records.size <= taskHistoryLimit) return
    for (const candidate of records.values()) {
      if (candidate.status === 'queued' || candidate.status === 'running') continue
      records.delete(candidate.taskId)
      break
    }
  }

  return {
    create: remember,
    updateStatus(taskId, status, resultSummary, updatedAt) {
      const record = records.get(taskId)
      if (!record) return false
      const next = { ...record, status, updatedAt }
      if (resultSummary === undefined) delete next.resultSummary
      else next.resultSummary = resultSummary
      remember(next)
      return true
    },
    get: id => records.get(id) ?? null,
    list({ ownerUserId, deviceId, limit } = {}) {
      return [...records.values()].reverse()
        .filter(record => (ownerUserId === undefined || record.ownerUserId === ownerUserId) &&
          (deviceId === undefined || record.sourceDeviceId === deviceId || record.targetDeviceId === deviceId))
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
    },
  }
}

function validateText(value: string, maxLength: number, field: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) throw new TypeError(`Invalid ${field}`)
}

type ClientReply = Extract<DeviceGatewayFrame, { type: 'client_reply' }>
type TurnOutcome = Pick<ClientReply, 'status' | 'reply' | 'pendingApprovals'>
type PendingApproval = NonNullable<ClientReply['pendingApprovals']>[number]
type ClientTurn = { deviceId: string; requestId: string; sessionId: string; personaName: string }
type ToolEvent = Extract<KernelStreamEvent, { type: 'tool_call_start' | 'tool_call_result' | 'approval_required' }>

export function createCrossDeviceOrchestrator(options: CrossDeviceOrchestratorOptions): CrossDeviceOrchestratorPort {
  const { agentId, ownerUserId, kernel, gateway, taskStore = createMemoryTaskStore(), eventBus, moodService, allowsText, now = Date.now } = options

  function connectedDevice(id: string) {
    return gateway.listConnectedDevices().find(device => device.deviceId === id)
  }

  function displayText(text: string, fallback = ''): string {
    return companionDisplayText(text, allowsText) || companionDisplayText(fallback, allowsText)
  }

  function resolvePersonaName(deviceId: string, sessionId?: string): string {
    return companionDisplayText(options.resolvePersonaName?.(deviceId, sessionId) ?? '', allowsText, 80) || displayText('Hespera')
  }

  function isOwnerTarget(id: string): boolean {
    if (id === 'hub') return true
    const connected = connectedDevice(id)
    if (connected) return connected.ownerUserId === ownerUserId
    return gateway.listKnownDevices?.(ownerUserId).some(device => device.deviceId === id && device.ownerUserId === ownerUserId) ?? false
  }

  async function send(deviceId: string, frame: DeviceGatewayFrame): Promise<void> {
    if (connectedDevice(deviceId)?.ownerUserId !== ownerUserId) return
    try { await gateway.sendToDevice?.(deviceId, frame) } catch { /* Delivery can fail when a device disconnects. */ }
  }

  function progress(task: CrossDeviceTaskRecord): DeviceGatewayFrame {
    const { taskId, status, title, resultSummary, sourceDeviceId, targetDeviceId, updatedAt } = task
    return {
      type: 'task_progress', taskId, status: status === 'unknown' ? 'running' : status,
      summary: displayText(status === 'unknown' ? '执行结果待核实，请勿重试。' : resultSummary ?? title, 'Cross-device task'), updatedAt,
      ...(allowsCompanionIdentifier(sourceDeviceId, allowsText) ? { sourceDeviceId } : {}),
      ...(allowsCompanionIdentifier(targetDeviceId, allowsText) ? { targetDeviceId } : {}),
    }
  }

  async function notify(deviceId: string, title: string, outcome: TurnOutcome): Promise<void> {
    await send(deviceId, {
      type: 'ui_notify', notificationId: randomUUID(), title: displayText(title), message: displayText(outcome.reply),
      severity: outcome.status === 'failed' ? 'warn' : 'info',
    })
  }

  async function sendToolEvent(client: ClientTurn, event: ToolEvent, callIds: Map<string, string>): Promise<void> {
    const { deviceId, requestId, sessionId } = client
    const name = event.type === 'approval_required' ? event.toolName : event.name
    const phase = event.type === 'approval_required' ? 'awaiting_approval' : event.type === 'tool_call_start'
      ? 'start' : event.status === 'succeeded' ? 'completed' : 'failed'
    const label = companionToolLabel(name)
    const summary = displayText(phase === 'awaiting_approval' ? `等待审批：${label}` : label)
    let toolCallId = callIds.get(event.callId)
    if (toolCallId === undefined) {
      toolCallId = allowsCompanionIdentifier(event.callId, allowsText) ? event.callId : randomUUID()
      callIds.set(event.callId, toolCallId)
    }
    await send(deviceId, {
      type: 'client_tool_event', requestId, sessionId, toolCallId,
      toolName: allowsCompanionIdentifier(name, allowsText) ? name : 'tool', phase,
      ...(summary ? { summary } : {}), ts: now(),
    })
  }

  async function sendStreamDelta(client: ClientTurn, delta: string): Promise<void> {
    if (!delta) return
    const { deviceId, requestId, sessionId, personaName } = client
    let offset = 0
    while (offset < delta.length) {
      let end = Math.min(offset + 8_000, delta.length)
      if (end < delta.length && /[\uD800-\uDBFF]/u.test(delta[end - 1]!)) end--
      await send(deviceId, {
        type: 'client_stream_delta', requestId, sessionId, personaName, delta: delta.slice(offset, end), ts: now(),
      })
      offset = end
    }
  }

  async function runOwnerTurn(scopeId: string, turn: Pick<KernelTurnInput,
    'turnId' | 'platform' | 'text' | 'attachments' | 'occurredAt' | 'forcedIntent' | 'platformMessageId' | 'delegationDepth' |
    'excludeToolNames' | 'isCurrent' | 'onReplay' | 'deviceRequest' | 'targetDeviceId' | 'taskId'
  >, client?: ClientTurn): Promise<TurnOutcome> {
    const screener = createSlidingStreamScreener({
      ...(allowsText ? { allowsText } : {}),
      sanitizeText: value => companionDisplayText(value),
    })
    let rawAssembled = ''
    let streamedAny = false
    let completion: KernelTurnResult | undefined
    let failed = false
    const approvals = new Map<string, PendingApproval>()
    const callIds = new Map<string, string>()
    const moodTurn = moodService?.startTurn()
    let replayed = false

    function rememberApproval(id: string, toolName: string, summary: string): void {
      if (approvals.has(id) || !allowsCompanionIdentifier(id, allowsText)) return
      const safeSummary = displayText(summary)
      approvals.set(id, {
        id, title: displayText(toolName, 'Approval required'), ...(safeSummary ? { summary: safeSummary } : {}),
      })
    }

    try {
      const stream = kernel.streamTurn({
        ...turn, scope: { trustDomain: 'owner', agentId, ...(options.scopedOwner ? { ownerUserId } : {}), scopeKind: 'owner', scopeId },
        senderId: ownerUserId, senderName: 'Owner', directlyAddressed: true,
        onReplay() { replayed = true; turn.onReplay?.() },
      })
      let step = await stream.next()
      while (!step.done) {
        const event = step.value
        moodTurn?.onEvent(event)
        switch (event.type) {
          case 'text_delta':
            rawAssembled += event.delta
            for (const chunk of screener.push(event.delta)) {
              if (client && !replayed) {
                streamedAny = true
                await sendStreamDelta(client, chunk)
              }
            }
            break
          case 'approval_required':
            rememberApproval(event.commitmentId, event.toolName, event.summary)
            if (client && !replayed) await sendToolEvent(client, event, callIds)
            break
          case 'tool_call_start':
          case 'tool_call_result':
            if (client) await sendToolEvent(client, event, callIds)
            break
          case 'turn_complete':
            completion = event.result
            break
          case 'error':
            failed = true
            break
        }
        step = await stream.next()
      }
      completion ??= step.value
      if (completion) moodTurn?.onEvent({ type: 'turn_complete', result: completion })
    } catch {
      failed = true
      moodTurn?.onEvent({ type: 'error', code: 'turn_failed', message: '' })
    } finally {
      moodTurn?.close()
    }

    for (const approval of completion?.pendingApprovals ?? []) {
      rememberApproval(approval.commitmentId, approval.toolName, approval.summary)
    }
    let reply = ''
    if (!failed && (completion?.status === 'completed' || completion?.status === 'awaiting_approval') &&
        completion.errorMessage === undefined) {
      const flushed = screener.flush()
      const completionBlocked = completion.replyText ? allowsText?.(completion.replyText) === false : false
      if (streamedAny) {
        if (!flushed.blocked && completionBlocked) {
          const notice = displayText('[内容包含敏感凭据，已拦截]')
          const suffix = notice ? `\n\n${notice}` : ''
          if (client && suffix && !replayed) await sendStreamDelta(client, suffix)
          reply = flushed.finalText + suffix
        } else {
          if (client && !replayed) {
            for (const delta of flushed.deltas) await sendStreamDelta(client, delta)
          }
          reply = flushed.finalText
        }
      } else if (flushed.blocked || allowsText?.(rawAssembled) === false || completionBlocked) {
        reply = displayText('[内容包含敏感凭据，已拦截]')
        if (client && reply && !replayed) await sendStreamDelta(client, reply)
      } else if (rawAssembled) {
        reply = flushed.finalText
        if (client && reply && !replayed) {
          for (const delta of flushed.deltas) await sendStreamDelta(client, delta)
        }
      } else {
        reply = displayText(completion.replyText)
        if (client && reply && !replayed) await sendStreamDelta(client, reply)
      }
    }
    if (approvals.size || completion?.status === 'awaiting_approval') {
      const pendingApprovals = [...approvals.values()]
      return { status: 'awaiting_approval', reply: reply || pendingApprovals[0]?.summary || displayText('Approval required'), pendingApprovals }
    }
    if (failed || completion?.status !== 'completed') return { status: 'failed', reply: displayText('Owner turn failed') }
    return { status: 'completed', reply }
  }

  function updateTask(task: CrossDeviceTaskRecord, status: CrossDeviceTaskStatus, resultSummary?: string): CrossDeviceTaskRecord {
    const updatedAt = Math.max(task.updatedAt, now())
    if (!taskStore.updateStatus(task.taskId, status, resultSummary, updatedAt)) throw new Error('task_not_found')
    return { ...task, status, updatedAt, ...(resultSummary === undefined ? {} : { resultSummary }) }
  }

  async function runTask(input: CrossDeviceTaskSubmitInput, attachments?: KernelTurnInput['attachments']): Promise<{
    task: CrossDeviceTaskRecord
    outcome?: TurnOutcome
  }> {
    const { sourceDeviceId, targetDeviceId, title, instruction } = input
    if (input.ownerUserId !== ownerUserId) throw new Error('forbidden')
    validateDeviceId(sourceDeviceId)
    validateDeviceId(targetDeviceId)
    validateText(title, 160, 'title')
    validateText(instruction, 8000, 'instruction')
    const taskId = input.taskId ?? randomUUID()
    if (typeof taskId !== 'string' || !taskIdPattern.test(taskId) || !allowsCompanionIdentifier(taskId, allowsText)) {
      throw new TypeError('Invalid task ID')
    }

    const existing = taskStore.get(taskId)
    if (existing) {
      if (existing.ownerUserId === ownerUserId && existing.sourceDeviceId === sourceDeviceId &&
          existing.targetDeviceId === targetDeviceId && existing.title === title && existing.instruction === instruction) return { task: existing }
      throw new Error('task_id_conflict')
    }
    if (!isOwnerTarget(targetDeviceId)) throw new Error('target_device_not_found')

    const personaName = resolvePersonaName(sourceDeviceId)
    const displayTitle = displayText(title, 'Cross-device task')
    const at = input.now ?? now()
    const queued: CrossDeviceTaskRecord = {
      taskId, ownerUserId, sourceDeviceId, targetDeviceId, title, instruction, status: 'queued', createdAt: at, updatedAt: at,
    }
    const participants = [...new Set([sourceDeviceId, targetDeviceId])]
    taskStore.create(queued)
    if (targetDeviceId !== 'hub' && connectedDevice(targetDeviceId)?.ownerUserId !== ownerUserId) {
      const reply = displayText(`目标设备 ${targetDeviceId} 已离线，本次任务未派发。`)
      const task = updateTask(queued, 'failed', reply)
      await send(sourceDeviceId, progress(task))
      return { task, outcome: { status: 'failed', reply } }
    }
    await Promise.all(participants.map(deviceId => send(deviceId, progress(queued))))

    const running = updateTask(queued, 'running')
    await Promise.all(participants.map(deviceId => send(deviceId, progress(running))))
    await send(sourceDeviceId, { type: 'presence_hint', state: 'working', detail: displayTitle, ts: running.updatedAt })
    const outcome = await runOwnerTurn(`device:${sourceDeviceId}`, {
      ...(input.parentTaskId === undefined ? {} : { parentTaskId: input.parentTaskId }),
      ...(input.executionSubject === undefined ? {} : { executionSubject: input.executionSubject }),
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.leaseGeneration === undefined ? {} : { leaseGeneration: input.leaseGeneration }),
      turnId: taskId, taskId, targetDeviceId, platform: 'device', occurredAt: at, forcedIntent: 'explicit_task',
      delegationDepth: 1, excludeToolNames: ['jarvis_device_dispatch_task'],
      text: `[跨设备任务 #${taskId}] 来源设备: ${sourceDeviceId} -> 目标设备: ${targetDeviceId}\n标题: ${title}\n指令: ${instruction}`,
      ...(attachments === undefined ? {} : { attachments }),
    })

    // A completed conversation is not an execution receipt. V1 can display
    // running for an unsettled job but cannot truthfully emit completed.
    const unverified = outcome.status === 'completed'
    const summary = unverified ? '会话已结束，外部执行结果待核实，请勿重复派发。' : outcome.reply || 'Task incomplete'
    const task = updateTask(running, unverified ? 'unknown' : outcome.status, summary)
    await send(sourceDeviceId, progress(task))
    await notify(sourceDeviceId, `${personaName} · ${displayTitle}`, { ...outcome, status: unverified ? 'failed' : outcome.status, reply: summary })
    await send(sourceDeviceId, { type: 'presence_hint', state: 'idle', ts: task.updatedAt })
    try {
      await eventBus?.publish({
        category: 'custom', source: 'cross_device_task', severity: task.status === 'failed' ? 'warn' : 'info',
        title: displayTitle, summary: summary.slice(0, 2000), payload: { taskId, sourceDeviceId, targetDeviceId, status: task.status },
        trustDomain: 'owner', agentId, occurredAt: task.updatedAt,
      })
    } catch { /* The task result remains available when event delivery fails. */ }
    return { task, outcome: { ...outcome, status: unverified ? 'failed' : outcome.status, reply: summary } }
  }

  return {
    async submitTask(input) {
      return (await runTask(input)).task
    },
    async handleClientPrompt(deviceId, input) {
      if (connectedDevice(deviceId)?.ownerUserId !== ownerUserId) throw new Error('device_not_found')
      if (!allowsCompanionIdentifier(input.requestId, allowsText)) throw new TypeError('Invalid request ID')
      let outcome: TurnOutcome = { status: 'failed', reply: displayText('Owner turn failed') }
      let taskId: string | undefined
      let updatedSessionId: string | undefined
      let personaName = 'Hespera'
      try {
        personaName = resolvePersonaName(deviceId)
        validateText(input.prompt, 32_000, 'prompt')
        const sessionId = input.sessionId ?? options.resolveDefaultSessionId?.(deviceId)
        if (sessionId !== undefined) {
          readWebSessionId(sessionId)
          if (!allowsCompanionIdentifier(sessionId, allowsText)) throw new TypeError('Invalid session ID')
        }
        if (input.targetDeviceId !== undefined && input.targetDeviceId !== deviceId) {
          if (!isOwnerTarget(input.targetDeviceId)) throw new Error('target_device_not_found')
          // The task store already claims the task ID before any model or device action.
          const key = createHash('sha256').update(JSON.stringify([agentId, ownerUserId, deviceId, sessionId, input.requestId])).digest('hex')
          const result = await runTask({
            taskId: `prompt-${key}`, ownerUserId, sourceDeviceId: deviceId, targetDeviceId: input.targetDeviceId,
            title: input.prompt.trim().replace(/\s+/gu, ' ').slice(0, 160), instruction: input.prompt,
          }, input.attachments)
          taskId = result.task.taskId
          const { status, resultSummary } = result.task
          outcome = result.outcome ?? (status === 'queued' || status === 'running' || status === 'unknown'
            ? { status: 'failed', reply: displayText(status === 'unknown' ? '会话已结束，外部执行结果待核实，请勿重复派发。' : '该任务仍在处理或结果尚未确认，请查看任务记录。') }
            : { status, reply: displayText(resultSummary ?? '') })
          return { reply: outcome.reply, taskId }
        }

        const { attachments } = input
        let client: ClientTurn | undefined
        if (sessionId !== undefined) {
          const sessionPersonaName = resolvePersonaName(deviceId, sessionId)
          client = { deviceId, requestId: input.requestId, sessionId, personaName: sessionPersonaName }
          personaName = input.sessionId === undefined
            ? displayText(options.resolveLegacyPersonaName?.(deviceId, sessionId) ?? '', sessionPersonaName) : sessionPersonaName
        }
        const occurredAt = now()
        let replayed = false
        await send(deviceId, { type: 'presence_hint', state: 'thinking', ts: occurredAt })
        outcome = await runOwnerTurn(sessionId === undefined ? `device:${deviceId}` : `web:${sessionId}`, {
          turnId: randomUUID(), platform: sessionId === undefined ? 'device' : 'web', deviceRequest: true,
          ...(input.targetDeviceId === undefined ? {} : { targetDeviceId: input.targetDeviceId }),
          isCurrent: () => connectedDevice(deviceId)?.ownerUserId === ownerUserId,
          onReplay() { replayed = true },
          platformMessageId: sessionId === undefined ? input.requestId : `device:${JSON.stringify([deviceId, input.requestId])}`,
          text: input.prompt, occurredAt, ...(attachments === undefined ? {} : { attachments }),
        }, client)
        if (!replayed) updatedSessionId = sessionId
        const message = companionDisplayText(outcome.reply, allowsText, 240)
        if (!replayed && client && outcome.status === 'completed' && message) {
          const mood = moodService?.getSnapshot().mood ?? 'idle'
          await send(deviceId, {
            type: 'companion_bubble', bubbleId: randomUUID(), category: 'reply', title: client.personaName, message, mood,
            severity: mood === 'alert' ? 'warn' : 'info', sessionId: client.sessionId, ts: now(),
          })
        }
        if (!replayed) await notify(deviceId, personaName, outcome)
        await send(deviceId, { type: 'presence_hint', state: 'idle', ts: now() })
        return { reply: outcome.reply }
      } finally {
        await send(deviceId, {
          type: 'client_reply', requestId: input.requestId, ...outcome, personaName,
          ...(taskId === undefined ? {} : { taskId }), ts: now(),
        })
        if (updatedSessionId !== undefined) {
          try { await options.onSessionUpdated?.(updatedSessionId) } catch { /* A completed turn remains available in history. */ }
        }
      }
    },
    listTasks(options) {
      if (options?.ownerUserId !== undefined && options.ownerUserId !== ownerUserId) return []
      return taskStore.list({ ...options, ownerUserId })
    },
    summarizeTaskExecutions(requestedOwner, since, through, sampleLimit) {
      if (requestedOwner !== ownerUserId) return undefined
      return taskStore.summarizeExecutions?.(ownerUserId, since, through, sampleLimit)
    },
  }
}
