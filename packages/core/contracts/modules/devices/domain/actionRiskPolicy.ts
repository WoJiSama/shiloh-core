import type { ActionRiskPolicy } from '../../../../../plugin-sdk/contracts/deviceGateway.js'
import { DEVICE_TASK_LEASE_TOOL_KINDS, getPcParameterApprovalReason, selectTaskLease } from './taskLeasePolicy.js'

const leaseToolKinds = new Set<string>(DEVICE_TASK_LEASE_TOOL_KINDS)

export function createDefaultActionRiskPolicy(options?: {
  ownerAllowedL1Tools?: readonly string[]
  alwaysRequireApprovalTools?: readonly string[]
}): ActionRiskPolicy {
  const alwaysRequireApproval = new Set(options?.alwaysRequireApprovalTools)

  return {
    evaluate(input) {
      if (input.deviceTool === true && input.trustDomain !== 'owner') {
        return { allowed: false, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'device_tools_require_owner_trust_domain' }
      }
      const toolName = input.deviceToolName ?? input.toolName
      if (alwaysRequireApproval.has(input.toolName) || alwaysRequireApproval.has(toolName)) {
        return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'explicit_l2_confirmation_required' }
      }
      if (input.deviceTool === true) {
        const approvalReason = getPcParameterApprovalReason(toolName, input.input ?? {})
        if (approvalReason) {
          return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: approvalReason }
        }
        if (leaseToolKinds.has(toolName)) {
          const lease = selectTaskLease(input, toolName)
          if (lease) {
            return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: false,
              reason: 'active_device_task_lease', approvedByLeaseId: lease.id }
          }
          return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'explicit_l2_confirmation_required' }
        }
      }
      if (input.declaredRiskTier === 'L2_CONFIRM_REQUIRED') {
        return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'explicit_l2_confirmation_required' }
      }
      if (input.deviceTool === true) {
        if (input.declaredRiskTier === 'L0_READ' && input.readOnly === true) {
          return { allowed: true, riskTier: 'L0_READ', requiresApproval: false, reason: 'verified_readonly_device_query' }
        }
        if (input.declaredRiskTier === 'L1_SAFE_WRITE' && input.reversible === true) {
          return { allowed: true, riskTier: 'L1_SAFE_WRITE', requiresApproval: false, reason: 'reversible_l1_device_write' }
        }
        return { allowed: true, riskTier: 'L2_CONFIRM_REQUIRED', requiresApproval: true, reason: 'unclassified_or_irreversible_device_action' }
      }
      return { allowed: true, riskTier: input.declaredRiskTier ?? 'L1_SAFE_WRITE', requiresApproval: false, reason: 'non_device_tool' }
    },
  }
}
