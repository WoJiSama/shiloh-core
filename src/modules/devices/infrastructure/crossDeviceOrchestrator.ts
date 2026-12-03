import { randomUUID } from 'node:crypto'
import type { AgentKernel, KernelTurnInput, KernelTurnResult } from '../../../contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../../contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort, CrossDeviceTaskRecord, CrossDeviceTaskStatus, CrossDeviceTaskStore } from '../../../contracts/deviceOta.js'
import type { JarvisEventBus } from '../../../contracts/eventBus.js'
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

type TurnOutcome = {
  readonly status: Exclude<CrossDeviceTaskStatus, 'queued' | 'running'>
  readonly reply: string
}

export function createCrossDeviceOrchestrator(options: CrossDeviceOrchestratorOptions): CrossDeviceOrchestratorPort {
  const { agentId, ownerUserId, kernel, gateway, taskStore = createMemoryTaskStore(), eventBus, now = Date.now } = options

  function connectedDevice(id: string) {
    return gateway.listConnectedDevices().find(device => device.deviceId === id)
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
    return { type: 'task_progress', taskId, status, summary: resultSummary ?? title, sourceDeviceId, targetDeviceId, updatedAt }
  }

  async function notify(deviceId: string, title: string, outcome: TurnOutcome): Promise<void> {
    await send(deviceId, {
      type: 'ui_notify', notificationId: randomUUID(), title, message: outcome.reply,
      severity: outcome.status === 'failed' ? 'warn' : 'info',
    })
  }

  async function runOwnerTurn(scopeId: string, turn: Pick<KernelTurnInput, 'turnId' | 'platform' | 'text' | 'occurredAt' | 'forcedIntent' | 'platformMessageId'>): Promise<TurnOutcome> {
    let reply = ''
    let approvalSummary: string | undefined
    let completion: KernelTurnResult | undefined
    let failed = false
    try {
      const stream = kernel.streamTurn({
        ...turn, scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId },
        senderId: ownerUserId, senderName: 'Owner', directlyAddressed: true,
      })
      let step = await stream.next()
      while (!step.done) {
        const event = step.value
        if (event.type === 'text_delta') reply += event.delta
        if (event.type === 'approval_required') approvalSummary ??= event.summary
        if (event.type === 'turn_complete') completion = event.result
        if (event.type === 'error') failed = true
        step = await stream.next()
      }
      completion ??= step.value
    } catch {
      failed = true
    }

    reply ||= completion?.replyText ?? ''
    if (approvalSummary !== undefined || completion?.status === 'awaiting_approval') {
      return { status: 'awaiting_approval', reply: reply || approvalSummary || 'Approval required' }
    }
    if (failed || completion?.status !== 'completed') return { status: 'failed', reply: 'Owner turn failed' }
    return { status: 'completed', reply }
  }

  function updateTask(task: CrossDeviceTaskRecord, status: CrossDeviceTaskStatus, resultSummary?: string): CrossDeviceTaskRecord {
    const updatedAt = Math.max(task.updatedAt, now())
    if (!taskStore.updateStatus(task.taskId, status, resultSummary, updatedAt)) throw new Error('task_not_found')
    return { ...task, status, updatedAt, ...(resultSummary === undefined ? {} : { resultSummary }) }
  }

  const submitTask: CrossDeviceOrchestratorPort['submitTask'] = async input => {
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
          existing.targetDeviceId === targetDeviceId && existing.title === title && existing.instruction === instruction) return existing
      throw new Error('task_id_conflict')
    }
    if (!isOwnerTarget(targetDeviceId)) throw new Error('target_device_not_found')

    const at = input.now ?? now()
    const queued: CrossDeviceTaskRecord = {
      taskId, ownerUserId, sourceDeviceId, targetDeviceId, title, instruction, status: 'queued', createdAt: at, updatedAt: at,
    }
    const participants = [...new Set([sourceDeviceId, targetDeviceId])]
    taskStore.create(queued)
    await Promise.all(participants.map(deviceId => send(deviceId, progress(queued))))

    const running = updateTask(queued, 'running')
    await Promise.all(participants.map(deviceId => send(deviceId, progress(running))))
    await send(sourceDeviceId, { type: 'presence_hint', state: 'working', detail: title, ts: running.updatedAt })
    const outcome = await runOwnerTurn(`device:${sourceDeviceId}`, {
      turnId: taskId, platform: 'device', occurredAt: at, forcedIntent: 'explicit_task',
      text: `[跨设备任务 #${taskId}] 来源设备: ${sourceDeviceId} -> 目标设备: ${targetDeviceId}\n标题: ${title}\n指令: ${instruction}`,
    })

    const summary = outcome.reply || 'Task completed'
    const task = updateTask(running, outcome.status, summary)
    await send(sourceDeviceId, progress(task))
    await notify(sourceDeviceId, title, { ...outcome, reply: summary })
    await send(sourceDeviceId, { type: 'presence_hint', state: 'idle', ts: task.updatedAt })
    try {
      await eventBus?.publish({
        category: 'custom', source: 'cross_device_task', severity: task.status === 'failed' ? 'warn' : 'info',
        title, summary: summary.slice(0, 2000), payload: { taskId, sourceDeviceId, targetDeviceId, status: task.status },
        trustDomain: 'owner', agentId, occurredAt: task.updatedAt,
      })
    } catch { /* The task result remains available when event delivery fails. */ }
    return task
  }

  return {
    submitTask,
    async handleClientPrompt(deviceId, input) {
      if (connectedDevice(deviceId)?.ownerUserId !== ownerUserId) throw new Error('device_not_found')
      validateText(input.prompt, 32_000, 'prompt')
      if (input.targetDeviceId !== undefined && input.targetDeviceId !== deviceId) {
        const task = await submitTask({
          ownerUserId, sourceDeviceId: deviceId, targetDeviceId: input.targetDeviceId,
          title: input.prompt.trim().replace(/\s+/gu, ' ').slice(0, 160), instruction: input.prompt,
        })
        return { reply: task.resultSummary ?? '', taskId: task.taskId }
      }

      const { sessionId } = input
      if (sessionId !== undefined && (typeof sessionId !== 'string' || !identifierPattern.test(sessionId))) throw new TypeError('Invalid session ID')
      const occurredAt = now()
      await send(deviceId, { type: 'presence_hint', state: 'thinking', ts: occurredAt })
      const outcome = await runOwnerTurn(sessionId === undefined ? `device:${deviceId}` : `web:${sessionId}`, {
        turnId: randomUUID(), platform: sessionId === undefined ? 'device' : 'web', platformMessageId: input.requestId,
        text: input.prompt, occurredAt,
      })
      await notify(deviceId, 'Jarvis', outcome)
      await send(deviceId, { type: 'presence_hint', state: 'idle', ts: now() })
      return { reply: outcome.reply }
    },
    listTasks(options) {
      if (options?.ownerUserId !== undefined && options.ownerUserId !== ownerUserId) return []
      return taskStore.list({ ...options, ownerUserId })
    },
  }
}
