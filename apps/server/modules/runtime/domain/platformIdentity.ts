import type {
  PlatformDataAccess,
  PlatformDataDimension,
  PlatformDataSensitivity,
  PlatformDelegationDecision,
  PlatformDelegationLimits,
  PlatformDelegationParent,
  PlatformDelegationPolicy,
  PlatformDelegationRequest,
  PlatformExecutionContext,
  PlatformIdentity,
} from '../../../../../packages/core/contracts/platformIdentity.js'
import type { ActionRiskTier } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'

const identityFields = ['tenantId', 'ownerUserId', 'agentId', 'deviceId', 'principalId'] as const
const identityPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

export function resolvePlatformIdentity(value: unknown, instance: string): PlatformIdentity {
  if (!isIdentityId(instance)) throw new TypeError('Invalid platform instance identifier')

  const fields: Partial<Record<keyof PlatformIdentity, string>> = {}
  if (value !== undefined) {
    if (value === null || typeof value !== 'object' ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      throw new TypeError('Platform identity must be a plain object')
    }

    for (const key of Reflect.ownKeys(value)) {
      if (!identityFields.some(field => field === key)) throw new TypeError('Unknown platform identity field')
      const field = key as keyof PlatformIdentity
      const descriptor = Object.getOwnPropertyDescriptor(value, field)
      if (!descriptor || !('value' in descriptor) || !isIdentityId(descriptor.value)) {
        throw new TypeError(`Invalid platform identity field: ${field}`)
      }
      fields[field] = descriptor.value
    }
  }

  const ownerUserId = fields.ownerUserId ?? 'owner'
  return Object.freeze({
    tenantId: fields.tenantId ?? instance,
    ownerUserId,
    agentId: fields.agentId ?? instance,
    deviceId: fields.deviceId ?? 'hub',
    principalId: fields.principalId ?? ownerUserId,
  })
}

function isIdentityId(value: unknown): value is string {
  return typeof value === 'string' && identityPattern.test(value) && value === value.trim()
}

const dataDimensions: readonly PlatformDataDimension[] = [
  'execute', 'read', 'leave_device', 'send_to_model', 'write_memory', 'cross_plugin',
]
const sensitivities: readonly PlatformDataSensitivity[] = ['ordinary', 'personal', 'highly_sensitive', 'no_export']
const riskTiers: readonly ActionRiskTier[] = ['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED']
const policySources = ['owner', 'initiatingAgent', 'receivingAgent', 'task', 'device', 'trustDomain'] as const

interface ParentState {
  readonly context: PlatformExecutionContext
  readonly policy: PlatformDelegationPolicy
  readonly deadlineMs: number
  readonly signal: AbortSignal
  readonly crossedDevice: boolean
  readonly executions: Set<string>
  remainingBudget: number
}

const parents = new WeakMap<PlatformDelegationParent, ParentState>()

/** Establish once per root execution, from host-owned context, limits and policy. */
export function createPlatformDelegationParent(
  context: PlatformExecutionContext,
  limits: PlatformDelegationLimits,
  policy: PlatformDelegationPolicy,
): PlatformDelegationParent {
  if (!isExecutionContext(context)) throw new TypeError('Invalid platform execution context')
  if (!isLimit(limits?.budgetUnits) || !isLimit(limits?.deadlineMs) || !isSignal(limits?.signal)) {
    throw new TypeError('Invalid platform delegation limits')
  }
  if (!isPolicy(policy)) throw new TypeError('Invalid platform parent policy')
  if (context.parentTaskId !== undefined || context.parentExecutionId !== undefined) {
    throw new TypeError('Delegated executions require inherited limits')
  }

  return createParent({
    context: freezeContext(context),
    policy: snapshotPolicy(policy),
    deadlineMs: limits.deadlineMs,
    signal: limits.signal ?? new AbortController().signal,
    crossedDevice: false,
    executions: new Set([context.executionId]),
    remainingBudget: limits.budgetUnits,
  })
}

/** Check a single operation and reserve its budget synchronously within this host. */
export function authorizePlatformDelegation(request: PlatformDelegationRequest): PlatformDelegationDecision {
  const parent = parents.get(request.parent)
  const context = request.context
  if (!parent || !isExecutionContext(context) || !isChildContext(parent, context)) {
    return { allowed: false, reason: 'invalid_context' }
  }

  const { operation, risk, dataAccess, budgetUnits, signal } = request
  if (!isNonEmptyString(operation) || !riskTiers.includes(risk) || !Array.isArray(dataAccess) ||
      !isLimit(budgetUnits) || !isLimit(request.deadlineMs) || !isSignal(signal)) {
    return { allowed: false, reason: 'invalid_request' }
  }

  const suppliedPolicies = policySources.map(source =>
    request.policies && Object.hasOwn(request.policies, source) ? request.policies[source] : undefined)
  if (!suppliedPolicies.every(isPolicy)) return { allowed: false, reason: 'missing_policy' }
  const policies = [parent.policy, ...suppliedPolicies]
  if (!policies.every(policy => policy.operations.includes(operation))) {
    return { allowed: false, reason: 'operation_denied' }
  }
  if (!policies.every(policy => policy.risks.includes(risk))) {
    return { allowed: false, reason: 'risk_denied' }
  }

  const classifiedAccess = Array.from(dataAccess)
  if (!classifiedAccess.every(access => hasDataPermission(access, policies))) {
    return { allowed: false, reason: 'data_denied' }
  }
  if (parent.signal.aborted || signal?.aborted) return { allowed: false, reason: 'cancelled' }

  const deadlineMs = Math.min(parent.deadlineMs, request.deadlineMs)
  if (deadlineMs <= Date.now()) return { allowed: false, reason: 'deadline_expired' }
  if (parent.executions.has(context.executionId)) return { allowed: false, reason: 'duplicate_execution' }
  if (budgetUnits > parent.remainingBudget) return { allowed: false, reason: 'budget_exceeded' }

  const childContext = freezeContext(context)
  const childSignal = signal ? AbortSignal.any([parent.signal, signal]) : parent.signal
  const inheritedData = Object.freeze(classifiedAccess.map(access => Object.freeze({
    dimension: access.dimension, sensitivity: access.sensitivity,
  })))
  const inheritedPolicy = snapshotPolicy({
    operations: [operation],
    risks: [risk],
    data: Object.fromEntries(dataDimensions.map(dimension => [
      dimension, inheritedData.filter(access => access.dimension === dimension).map(access => access.sensitivity),
    ])),
  })
  const child = createParent({
    context: childContext,
    policy: inheritedPolicy,
    deadlineMs,
    signal: childSignal,
    crossedDevice: parent.crossedDevice || context.identity.deviceId !== parent.context.identity.deviceId,
    executions: parent.executions,
    remainingBudget: budgetUnits,
  })

  parent.remainingBudget -= budgetUnits
  parent.executions.add(context.executionId)
  return Object.freeze({
    allowed: true,
    context: childContext,
    operation,
    risk,
    dataAccess: inheritedData,
    budgetUnits,
    deadlineMs,
    signal: childSignal,
    parent: child,
  })
}

function createParent(state: ParentState): PlatformDelegationParent {
  const handle = Object.freeze({}) as PlatformDelegationParent
  parents.set(handle, state)
  return handle
}

function isChildContext(parent: ParentState, context: PlatformExecutionContext): boolean {
  const previous = parent.context
  return context.identity.tenantId === previous.identity.tenantId &&
    context.identity.ownerUserId === previous.identity.ownerUserId &&
    context.identity.principalId === previous.identity.principalId &&
    context.trustDomain === previous.trustDomain &&
    context.sessionId === previous.sessionId &&
    context.parentTaskId === previous.taskId &&
    context.taskId !== previous.taskId &&
    context.parentExecutionId === previous.executionId &&
    context.workspaceId === previous.workspaceId &&
    context.correlationId === previous.correlationId &&
    !parent.crossedDevice
}

function hasDataPermission(access: PlatformDataAccess, policies: readonly PlatformDelegationPolicy[]): boolean {
  if (!access || !dataDimensions.includes(access.dimension) || !sensitivities.includes(access.sensitivity)) {
    return false
  }
  if (access.sensitivity === 'no_export' &&
      (access.dimension === 'leave_device' || access.dimension === 'send_to_model' || access.dimension === 'cross_plugin')) {
    return false
  }
  return policies.every(policy => {
    const entries = Object.hasOwn(policy.data, access.dimension) ? policy.data[access.dimension] : undefined
    return Array.isArray(entries) && entries.includes(access.sensitivity)
  })
}

function isPolicy(policy: PlatformDelegationPolicy | undefined): policy is PlatformDelegationPolicy {
  return Boolean(policy && Object.hasOwn(policy, 'operations') && Array.isArray(policy.operations) &&
    Object.hasOwn(policy, 'risks') && Array.isArray(policy.risks) &&
    Object.hasOwn(policy, 'data') && policy.data && typeof policy.data === 'object' && !Array.isArray(policy.data))
}

function snapshotPolicy(policy: PlatformDelegationPolicy): PlatformDelegationPolicy {
  return {
    operations: Array.from(policy.operations),
    risks: Array.from(policy.risks),
    data: Object.fromEntries(dataDimensions.flatMap(dimension => {
      const entries = Object.hasOwn(policy.data, dimension) ? policy.data[dimension] : undefined
      return Array.isArray(entries) ? [[dimension, Array.from(entries)]] : []
    })),
  }
}

function isExecutionContext(context: PlatformExecutionContext): boolean {
  return Boolean(context?.identity && identityFields.every(field => isIdentityId(context.identity[field])) &&
    (context.trustDomain === 'owner' || context.trustDomain === 'public') &&
    [context.sessionId, context.taskId, context.executionId, context.profileId, context.correlationId, context.workspaceId]
      .every(isNonEmptyString))
}

function freezeContext(context: PlatformExecutionContext): PlatformExecutionContext {
  return Object.freeze({ ...context, identity: Object.freeze({ ...context.identity }) })
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isSignal(value: unknown): value is AbortSignal | undefined {
  return value === undefined || value instanceof AbortSignal
}
