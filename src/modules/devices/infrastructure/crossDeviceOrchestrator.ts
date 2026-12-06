import { randomUUID } from 'node:crypto'
import type { AgentKernel, KernelTurnInput, KernelTurnResult } from '../../../contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../../contracts/deviceGateway.js'
import type {
  CrossDeviceOrchestratorPort, CrossDeviceTaskRecord, CrossDeviceTaskStatus, CrossDeviceTaskStore, CrossDeviceTaskSubmitInput,
} from '../../../contracts/deviceOta.js'
import type { JarvisEventBus } from '../../../contracts/eventBus.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'
import { validateDeviceId } from '../domain/deviceProtocol.js'

const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u
const taskIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u
const taskHistoryLimit = 1000

export interface CrossDeviceOrchestratorOptions {
  readonly agentId: string
  readonly ownerUserId: string
  readonly kernel: AgentKernel
  readonly gateway: DeviceNodeGateway
  readonly taskStore?: CrossDeviceTaskStore
  readonly eventBus?: JarvisEventBus
  readonly resolvePersonaName?: (deviceId: string) => string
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

export function createCrossDeviceOrchestrator(options: CrossDeviceOrchestratorOptions): CrossDeviceOrchestratorPort {
  const { agentId, ownerUserId, kernel, gateway, taskStore = createMemoryTaskStore(), eventBus, now = Date.now } = options

  function connectedDevice(id: string) {
    return gateway.listConnectedDevices().find(device => device.deviceId === id)
  }

  function displayText(text: string, fallback = ''): string {
    if (options.allowsText?.(text) === false) return fallback
    const sanitized = sanitizeFinalReplyText(text)
    return sanitized && options.allowsText?.(sanitized) !== false ? sanitized : fallback
  }

  function resolvePersonaName(deviceId: string): string {
    const name = options.resolvePersonaName?.(deviceId) || '希洛'
    return options.allowsText?.(name) === false ? '希洛' : name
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
      type: 'task_progress', taskId, status, summary: resultSummary ?? displayText(title, 'Cross-device task'),
      sourceDeviceId, targetDeviceId, updatedAt,
    }
  }

  async function notify(deviceId: string, title: string, outcome: TurnOutcome): Promise<void> {
    await send(deviceId, {
      type: 'ui_notify', notificationId: randomUUID(), title, message: outcome.reply,
      severity: outcome.status === 'failed' ? 'warn' : 'info',
    })
  }

  async function runOwnerTurn(scopeId: string, turn: Pick<KernelTurnInput,
    'turnId' | 'platform' | 'text' | 'attachments' | 'occurredAt' | 'forcedIntent' | 'platformMessageId' | 'delegationDepth' | 'excludeToolNames'
  >): Promise<TurnOutcome> {
    let reply = ''
    let completion: KernelTurnResult | undefined
    let failed = false
    const approvals = new Map<string, PendingApproval>()

    function rememberApproval(id: string, toolName: string, summary: string): void {
      if (approvals.has(id)) return
      const safeSummary = displayText(summary)
      approvals.set(id, {
        id, title: displayText(toolName, 'Approval required'), ...(safeSummary ? { summary: safeSummary } : {}),
      })
    }

    try {
      const stream = kernel.streamTurn({
        ...turn, scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId },
        senderId: ownerUserId, senderName: 'Owner', directlyAddressed: true,
      })
      let step = await stream.next()
      while (!step.done) {
        const event = step.value
        if (event.type === 'text_delta') reply += event.delta
        if (event.type === 'approval_required') rememberApproval(event.commitmentId, event.toolName, event.summary)
        if (event.type === 'turn_complete') completion = event.result
        if (event.type === 'error') failed = true
        step = await stream.next()
      }
      completion ??= step.value
    } catch {
      failed = true
    }

    for (const approval of completion?.pendingApprovals ?? []) {
      rememberApproval(approval.commitmentId, approval.toolName, approval.summary)
    }
    reply = displayText(reply || completion?.replyText || '')
    if (approvals.size || completion?.status === 'awaiting_approval') {
      const pendingApprovals = [...approvals.values()]
      return { status: 'awaiting_approval', reply: reply || pendingApprovals[0]?.summary || 'Approval required', pendingApprovals }
    }
    if (failed || completion?.status !== 'completed') return { status: 'failed', reply: 'Owner turn failed' }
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
    if (typeof taskId !== 'string' || !taskIdPattern.test(taskId)) throw new TypeError('Invalid task ID')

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
    await Promise.all(participants.map(deviceId => send(deviceId, progress(queued))))

    const running = updateTask(queued, 'running')
    await Promise.all(participants.map(deviceId => send(deviceId, progress(running))))
    await send(sourceDeviceId, { type: 'presence_hint', state: 'working', detail: displayTitle, ts: running.updatedAt })
    const outcome = await runOwnerTurn(`device:${sourceDeviceId}`, {
      turnId: taskId, platform: 'device', occurredAt: at, forcedIntent: 'explicit_task',
      delegationDepth: 1, excludeToolNames: ['jarvis_device_dispatch_task'],
      text: `[跨设备任务 #${taskId}] 来源设备: ${sourceDeviceId} -> 目标设备: ${targetDeviceId}\n标题: ${title}\n指令: ${instruction}`,
      ...(attachments === undefined ? {} : { attachments }),
    })

    const summary = outcome.reply || 'Task completed'
    const task = updateTask(running, outcome.status, summary)
    await send(sourceDeviceId, progress(task))
    await notify(sourceDeviceId, `${personaName} · ${displayTitle}`, { ...outcome, reply: summary })
    await send(sourceDeviceId, { type: 'presence_hint', state: 'idle', ts: task.updatedAt })
    try {
      await eventBus?.publish({
        category: 'custom', source: 'cross_device_task', severity: task.status === 'failed' ? 'warn' : 'info',
        title: displayTitle, summary: summary.slice(0, 2000), payload: { taskId, sourceDeviceId, targetDeviceId, status: task.status },
        trustDomain: 'owner', agentId, occurredAt: task.updatedAt,
      })
    } catch { /* The task result remains available when event delivery fails. */ }
    return { task, outcome: { ...outcome, reply: summary } }
  }

  return {
    async submitTask(input) {
      return (await runTask(input)).task
    },
    async handleClientPrompt(deviceId, input) {
      if (connectedDevice(deviceId)?.ownerUserId !== ownerUserId) throw new Error('device_not_found')
      let outcome: TurnOutcome = { status: 'failed', reply: 'Owner turn failed' }
      let taskId: string | undefined
      let personaName = '希洛'
      try {
        personaName = resolvePersonaName(deviceId)
        validateText(input.prompt, 32_000, 'prompt')
        if (input.targetDeviceId !== undefined && input.targetDeviceId !== deviceId) {
          const result = await runTask({
            ownerUserId, sourceDeviceId: deviceId, targetDeviceId: input.targetDeviceId,
            title: input.prompt.trim().replace(/\s+/gu, ' ').slice(0, 160), instruction: input.prompt,
          }, input.attachments)
          taskId = result.task.taskId
          outcome = result.outcome ?? outcome
          return { reply: result.task.resultSummary ?? '', taskId }
        }

        const { sessionId, attachments } = input
        if (sessionId !== undefined && (typeof sessionId !== 'string' || !identifierPattern.test(sessionId))) throw new TypeError('Invalid session ID')
        const occurredAt = now()
        await send(deviceId, { type: 'presence_hint', state: 'thinking', ts: occurredAt })
        outcome = await runOwnerTurn(sessionId === undefined ? `device:${deviceId}` : `web:${sessionId}`, {
          turnId: randomUUID(), platform: sessionId === undefined ? 'device' : 'web', platformMessageId: input.requestId,
          text: input.prompt, occurredAt, ...(attachments === undefined ? {} : { attachments }),
        })
        await notify(deviceId, personaName, outcome)
        await send(deviceId, { type: 'presence_hint', state: 'idle', ts: now() })
        return { reply: outcome.reply }
      } finally {
        await send(deviceId, {
          type: 'client_reply', requestId: input.requestId, ...outcome, personaName,
          ...(taskId === undefined ? {} : { taskId }), ts: now(),
        })
      }
    },
    listTasks(options) {
      if (options?.ownerUserId !== undefined && options.ownerUserId !== ownerUserId) return []
      return taskStore.list({ ...options, ownerUserId })
    },
  }
}
