import { randomUUID } from 'node:crypto'
import type { KernelToolContext, KernelToolDefinition, KernelToolExecutionResult } from '../../../plugin-sdk/contracts/agentKernel.js'
import type { DeviceNodeGateway } from '../../../plugin-sdk/contracts/deviceGateway.js'
import type { DeviceEnvSnapshot, RemoteOpsStore, UnifiedScopeKey } from '../../../plugin-sdk/contracts/unifiedStorage.js'
import { DEVICE_TASK_LEASE_TOOL_KINDS, isValidLeaseWorkingDir } from '../../contracts/modules/devices/domain/taskLeasePolicy.js'
import { ToolInputError } from '../domain/toolInputError.js'

const defaultDurationMs = 2 * 60 * 60 * 1000
const leaseKinds = new Set<string>(DEVICE_TASK_LEASE_TOOL_KINDS)
const deviceIdParam = { type: 'string', minLength: 2, maxLength: 64 }
const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value)

function leaseBinding(context: KernelToolContext) {
  const { taskId, parentTaskId, executionSubject, workspaceId, leaseGeneration } = context
  return {
    ...(taskId === undefined ? {} : { taskId }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
    ...(executionSubject === undefined ? {} : { executionSubject }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(leaseGeneration === undefined ? {} : { leaseGeneration }),
  }
}

function leaseRequest(input: Record<string, unknown>, at: number) {
  const { deviceId, workingDir, allowedToolKinds, durationMs = defaultDurationMs, expiresAt } = input
  const constraints = typeof input.constraints === 'string' ? [input.constraints] : input.constraints ?? []
  if (!text(deviceId, 64) || !text(workingDir, 4096) || !isValidLeaseWorkingDir(workingDir) ||
      !Array.isArray(allowedToolKinds) || !allowedToolKinds.length || allowedToolKinds.length > leaseKinds.size ||
      !allowedToolKinds.every(kind => typeof kind === 'string' && leaseKinds.has(kind)) ||
      !Array.isArray(constraints) || constraints.length > 16 || !constraints.every(item => text(item, 256)) ||
      typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs <= 0 ||
      (expiresAt !== undefined && input.durationMs !== undefined) ||
      Object.keys(input).some(key => !['deviceId', 'workingDir', 'allowedToolKinds', 'constraints', 'durationMs', 'expiresAt'].includes(key))) {
    throw new ToolInputError('请指定设备、绝对工作目录、允许的工具类别和明确的任务约束。')
  }
  const end = expiresAt ?? at + durationMs
  if (typeof end !== 'number' || !Number.isSafeInteger(end) || end <= at || end > 8_640_000_000_000_000) {
    throw new ToolInputError('任务授权到期时间无效。')
  }
  return { deviceId, workingDir, allowedToolKinds: [...new Set<string>(allowedToolKinds)], constraints, expiresAt: end }
}

export function createRemoteOpsTools(store: RemoteOpsStore, gateway: DeviceNodeGateway, agentId: string, ownerUserId: string,
  now: () => number): KernelToolDefinition[] {
  const success = (data: unknown): KernelToolExecutionResult => ({ status: 'succeeded', content: JSON.stringify(data), data })
  const failure = (content: string): KernelToolExecutionResult => ({ status: 'failed', content })
  function owner(context: KernelToolContext) {
    return context.trustDomain === 'owner' && context.scope.trustDomain === 'owner' && context.scope.agentId === agentId
  }
  function bound(context: KernelToolContext, deviceId: string) {
    return owner(context) && (context.targetDeviceId === undefined || deviceId === context.targetDeviceId)
  }
  function connected(deviceId: string) {
    return gateway.listConnectedDevices().find(d => d.deviceId === deviceId && d.ownerUserId === ownerUserId)
  }
  return [{
    name: 'jarvis_request_task_lease',
    description: '申请仅限本次任务的主人授权。明确目标设备、绝对工作目录、工具和约束，默认从批准起 2 小时。越界或高危操作另行确认。',
    riskTier: 'L2_CONFIRM_REQUIRED', ownerUserId,
    parameters: {
      type: 'object', additionalProperties: false, required: ['deviceId', 'workingDir', 'allowedToolKinds'],
      properties: {
        deviceId: deviceIdParam, workingDir: { type: 'string', maxLength: 4096 },
        allowedToolKinds: { type: 'array', items: { type: 'string', enum: DEVICE_TASK_LEASE_TOOL_KINDS }, minItems: 1, maxItems: leaseKinds.size },
        constraints: { type: 'array', items: { type: 'string', maxLength: 256 }, maxItems: 16 },
        durationMs: { type: 'integer', minimum: 1, description: '从审批通过起算，与 expiresAt 二选一。' },
        expiresAt: { type: 'integer', description: '到期时间，Unix 毫秒。' },
      },
    },
    async execute(input, context) {
      if (!context.approvalId || !owner(context)) return failure('需要主人单次审批。')
      await context.ensureCurrent()
      const createdAt = now()
      const request = leaseRequest(input, createdAt)
      if (!bound(context, request.deviceId)) return failure('目标设备与当前任务不符。')
      const device = connected(request.deviceId)
      if (!device) return failure('目标设备已离线或未配对，未授予权限。')
      if (!request.allowedToolKinds.every(kind => device.capabilities.some(tool => tool.name === kind))) {
        return failure('目标设备未声明所请求的能力。')
      }
      const id = randomUUID()
      store.createTaskLease({ ...request, ...leaseBinding(context), id, ownerUserId, scope: context.scope,
        createdAt, approvalId: context.approvalId })
      return success({ leaseId: id, ...request })
    },
  }, {
    name: 'jarvis_revoke_task_lease',
    description: '立即收回主人授权。省略 leaseId 撤销当前任务的租约，普通对话中撤销本会话全部租约。不会终止已启动的作业。',
    riskTier: 'L1_SAFE_WRITE', ownerUserId, reversible: true,
    parameters: { type: 'object', additionalProperties: false, properties: {
      leaseId: { type: 'string', maxLength: 128 },
      revokeChildren: { type: 'boolean', description: 'Revoke the child leases of the current parent task.' },
    } },
    async execute({ leaseId, revokeChildren }, context) {
      if (!owner(context)) return failure('需要主人身份。')
      if (leaseId !== undefined && !text(leaseId, 128)) throw new ToolInputError('Invalid lease ID')
      if (revokeChildren !== undefined && typeof revokeChildren !== 'boolean') throw new ToolInputError('Invalid child revocation flag')
      if (revokeChildren && (!context.taskId || context.parentTaskId !== undefined || leaseId !== undefined)) {
        return failure('Child lease revocation requires the parent task')
      }
      await context.ensureCurrent()
      const filters = revokeChildren ? { parentTaskId: context.taskId! } : {
        ...leaseBinding(context), ...(context.targetDeviceId === undefined ? {} : { deviceId: context.targetDeviceId }),
        ...(leaseId ? { id: leaseId } : {}),
      }
      return success({ revoked: store.revokeTaskLeases({ ownerUserId, scope: context.scope, now: now(), ...filters }) })
    },
  }, {
    name: 'jarvis_device_env_snapshots',
    description: '查询指定设备上次核实的软件及时间。历史结果仅供参考，在线时可以重新探测。',
    riskTier: 'L0_READ', readOnly: true, ownerUserId,
    parameters: { type: 'object', additionalProperties: false, required: ['deviceId'], properties: {
      deviceId: deviceIdParam, query: { type: 'string', maxLength: 256 },
    } },
    async execute({ deviceId, query }, context) {
      if (!text(deviceId, 64) || !bound(context, deviceId)) return failure('设备与主人或任务范围不符。')
      if (query !== undefined && !text(query, 256)) throw new ToolInputError('Invalid query')
      await context.ensureCurrent()
      const online = !!connected(deviceId)
      const snapshots = store.listEnvSnapshots({ ownerUserId, agentId, deviceId })
        .filter(entry => !query || entry.query.toLowerCase().includes(query.toLowerCase()))
        .map(({ query, checkedAt, candidates }) => ({ query, checkedAt, candidates }))
      return success({ deviceId, online, note: online ? '历史记录，当前状态需复核。' : '设备离线。候选软件仅表示上次检查时存在。', snapshots })
    },
  }]
}

// Software reports are untrusted. Only persist bounded inventory fields, never raw output or arguments.
export function recordSoftwareDiscovery(store: RemoteOpsStore, scope: UnifiedScopeKey, tool: KernelToolDefinition,
  query: unknown, content: string, checkedAt: number, allowsText?: (text: string) => boolean): void {
  if (scope.trustDomain !== 'owner' || !tool.deviceId || !tool.ownerUserId || !text(query, 256) ||
      content.length > 256 * 1024 || allowsText?.(content) === false || allowsText?.(query) === false) return
  let value: unknown
  try { value = JSON.parse(content) } catch { return }
  if (!value || typeof value !== 'object' || !('candidates' in value) || !Array.isArray(value.candidates)) return
  const candidates: DeviceEnvSnapshot['candidates'][number][] = []
  for (const item of value.candidates.slice(0, 50)) {
    if (!item || !text(item.name, 256) || !text(item.path, 4096) || !text(item.source, 80)) continue
    const candidate = { name: item.name, path: item.path, source: item.source, ...(text(item.version, 128) ? { version: item.version } : {}) }
    if (Object.values(candidate).every(field => allowsText?.(field) !== false)) candidates.push(candidate)
  }
  store.saveEnvSnapshot({ ownerUserId: tool.ownerUserId, agentId: scope.agentId, deviceId: tool.deviceId, query, checkedAt, candidates })
}
