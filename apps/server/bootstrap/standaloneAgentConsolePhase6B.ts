import { randomUUID } from 'node:crypto'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { DeviceNodeGateway } from '../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort, DeviceOtaServicePort } from '../../../packages/core/contracts/deviceOta.js'
import { validateDeviceId } from '../../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'

const severities = ['info', 'warn', 'critical'] as const
const moods = ['neutral', 'happy', 'busy', 'alert'] as const

export interface Phase6BConsoleServicePorts {
  readonly ownerUserId: string
  readonly otaService?: DeviceOtaServicePort
  readonly orchestrator?: CrossDeviceOrchestratorPort
  readonly gateway?: DeviceNodeGateway
  readonly allowsText?: (text: string) => boolean
}

function invalidRequest(): never {
  throw new AgentConsoleError('invalid_request')
}

function jsonObject(value: AgentConsoleJson, fields: readonly string[]): Readonly<Record<string, AgentConsoleJson>> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    return invalidRequest()
  }
  return value as Readonly<Record<string, AgentConsoleJson>>
}

function text(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) return invalidRequest()
  return value
}

function deviceId(value: unknown): string {
  if (typeof value !== 'string') return invalidRequest()
  try { return validateDeviceId(value) } catch { return invalidRequest() }
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(candidate => candidate === value) ?? invalidRequest()
}

function listOptions(query: Readonly<Record<string, string>>, ownerUserId: string) {
  const { limit, deviceId: id } = query
  if (limit !== undefined && !/^-?\d+$/u.test(limit)) return invalidRequest()
  return {
    ownerUserId, limit: limit === undefined ? 50 : Math.max(1, Math.min(200, Number(limit))),
    ...(id === undefined ? {} : { deviceId: deviceId(id) }),
  }
}

export function createStandalonePhase6BConsoleServices(ports: Phase6BConsoleServicePorts): readonly AgentConsoleService[] {
  const { ownerUserId, otaService, orchestrator, gateway } = ports
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.devices.release.read'() {
      const release = otaService?.getLatestRelease() ?? null
      return { kind: 'json', value: { available: Boolean(release), release: release as unknown as AgentConsoleJson } }
    },

    async 'jarvis.devices.update'({ body }, context) {
      const { confirmed, deviceIds, allOutdated } = jsonObject(body, ['confirmed', 'deviceIds', 'allOutdated'])
      if (confirmed !== true || deviceIds !== undefined && !Array.isArray(deviceIds) ||
          allOutdated !== undefined && typeof allOutdated !== 'boolean') return invalidRequest()
      const ids = deviceIds?.map(deviceId)
      if (!ids?.length && allOutdated !== true) return invalidRequest()
      if (!otaService) throw new AgentConsoleError('unavailable')
      context.ensureCurrent()
      try {
        const result = await otaService.triggerUpdate({
          ownerUserId, confirmed, ...(ids === undefined ? {} : { deviceIds: ids }),
          ...(allOutdated === undefined ? {} : { allOutdated }),
        })
        return { kind: 'json', value: { ok: true, ...result } as unknown as AgentConsoleJson }
      } catch (error) {
        if (error instanceof Error && error.message === 'no_release_available') throw new AgentConsoleError('unavailable')
        throw error
      }
    },

    async 'jarvis.devices.updates.read'({ query }) {
      const options = listOptions(query, ownerUserId)
      const updates = otaService?.listUpdates(options) ?? []
      return { kind: 'json', value: { available: Boolean(otaService), updates: updates as unknown as AgentConsoleJson } }
    },

    async 'jarvis.devices.tasks.read'({ query }) {
      const options = listOptions(query, ownerUserId)
      const tasks = orchestrator?.listTasks(options) ?? []
      return { kind: 'json', value: { available: Boolean(orchestrator), tasks: tasks as unknown as AgentConsoleJson } }
    },

    async 'jarvis.devices.tasks.create'({ body }, context) {
      const input = jsonObject(body, ['targetDeviceId', 'title', 'instruction', 'sourceDeviceId'])
      const { targetDeviceId, title, instruction, sourceDeviceId = 'web-console' } = input
      const taskInput = {
        ownerUserId, targetDeviceId: deviceId(targetDeviceId), sourceDeviceId: deviceId(sourceDeviceId),
        title: text(title, 160), instruction: text(instruction, 8000),
      }
      if (ports.allowsText?.(taskInput.title) === false || ports.allowsText?.(taskInput.instruction) === false) return invalidRequest()
      if (!orchestrator) throw new AgentConsoleError('unavailable')
      context.ensureCurrent()
      try {
        const task = await orchestrator.submitTask(taskInput)
        return { kind: 'json', value: { ok: true, task: task as unknown as AgentConsoleJson } }
      } catch (error) {
        if (error instanceof Error && error.message === 'target_device_not_found') throw new AgentConsoleError('not_found')
        throw error
      }
    },

    async 'jarvis.devices.notify'({ body, params }, context) {
      const id = deviceId(params.deviceId)
      const { title, message, severity = 'info', mood, ttlMs } = jsonObject(body, ['title', 'message', 'severity', 'mood', 'ttlMs'])
      if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1)) return invalidRequest()
      const notification = {
        type: 'ui_notify' as const, notificationId: randomUUID(), title: text(title, 160), message: text(message, 8000),
        severity: choice(severity, severities), ...(mood === undefined ? {} : { mood: choice(mood, moods) }),
        ...(ttlMs === undefined ? {} : { ttlMs }),
      }
      if (ports.allowsText?.(notification.title) === false || ports.allowsText?.(notification.message) === false) return invalidRequest()
      if (!gateway?.sendToDevice) throw new AgentConsoleError('unavailable')
      const connected = gateway.listConnectedDevices().find(device => device.deviceId === id)
      const device = connected ?? gateway.listKnownDevices?.(ownerUserId).find(device => device.deviceId === id)
      if (device?.ownerUserId !== ownerUserId) throw new AgentConsoleError('not_found')
      context.ensureCurrent()
      const delivered = await gateway.sendToDevice(id, notification)
      return { kind: 'json', value: { ok: true, delivered } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
}
