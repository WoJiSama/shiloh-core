import type { SimulationSection } from '../../../../../packages/plugin-sdk/contracts/simulation.js'
import type { ConversationAddress } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import { normalizeSimToolPolicy } from '../../tools/domain/agentToolPolicy.js'
import { isQqSimulationAddress } from './agentConversationStorageKey.js'

export type AgentRuntimePolicyInput = Pick<SimulationSection, 'enabled' | 'toolPolicy' | 'extraTools' | 'turn' | 'budget' | 'qzone'>

function normalizeGroupCapOverrides(raw: unknown): Record<string, number> {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!/^\d{5,12}$/.test(key)) continue
    const cap = Number(value)
    if (cap === -1) { out[key] = -1; continue }
    if (Number.isFinite(cap) && cap > 0) out[key] = Math.min(10_000, cap)
  }
  return out
}

export function readAgentRuntimePolicies(section: AgentRuntimePolicyInput) {
  const { turn = {}, budget = {}, qzone: raw = {} } = section
  return {
    toolPolicy: normalizeSimToolPolicy(section.toolPolicy),
    extraTools: Array.isArray(section.extraTools) ? [...new Set(section.extraTools.map(name => String(name || '').trim()).filter(Boolean))] : [],
    turn: {
      minSendGapMs: Math.max(1, Math.floor(turn.minSendGapMs ?? 800)),
      maxTurnsPerDay: Math.max(1, Math.floor(turn.maxTurnsPerDay ?? 40)),
      groups: normalizeGroupCapOverrides(turn.groups),
    },
    budget: {
      dailyCostCny: Math.max(0, Number(budget.dailyCostCny ?? 5)),
      groups: normalizeGroupCapOverrides(budget.groups),
    },
    qzone: {
      enabled: raw.enabled === true,
      visitCooldownMs: Math.min(24 * 3600_000, Math.max(30 * 60_000, Math.floor(raw.visitCooldownMs ?? 2 * 3600_000))),
      maxLikesPerDay: Math.min(50, Math.max(0, Math.floor(raw.maxLikesPerDay ?? 6))),
      maxCommentsPerDay: Math.min(20, Math.max(0, Math.floor(raw.maxCommentsPerDay ?? 3))),
      minAffinity: Math.min(100, Math.max(0, Math.floor(raw.minAffinity ?? 55)))
    },
  }
}

export function agentServiceDay(now: number): string {
  const d = new Date(now + 8 * 3600_000)
  return d.toISOString().slice(0, 10)
}

function groupBudgetCap(value: unknown): number | undefined {
  const cap = Number(value)
  return cap === -1 ? cap : Number.isFinite(cap) && cap > 0 ? Math.min(10_000, cap) : undefined
}

export function readGroupTextBudget(section: AgentRuntimePolicyInput, target: ConversationAddress, scope: string, stored: string | null) {
  const config = readAgentRuntimePolicies(section)
  let overrides: { budgetDefaultCny?: unknown; budgetCaps?: Record<string, unknown>; turnCaps?: Record<string, unknown> } = {}
  try {
    const raw: unknown = stored === null ? undefined : JSON.parse(stored)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) overrides = raw
  } catch { /* Historical malformed overrides fell back to configured caps. */ }
  const qqGroup = isQqSimulationAddress(target) ? target.id : undefined
  const select = (values: Record<string, unknown> | undefined, configured: Record<string, number>) =>
    groupBudgetCap(values?.[scope]) ?? (qqGroup ? groupBudgetCap(values?.[qqGroup]) ?? configured[qqGroup] : undefined)
  const defaultCost = groupBudgetCap(overrides.budgetDefaultCny)
  return {
    maxTurns: select(overrides.turnCaps, config.turn.groups) ?? config.turn.maxTurnsPerDay,
    dailyCostCny: select(overrides.budgetCaps, config.budget.groups) ?? (defaultCost && defaultCost > 0 ? defaultCost : config.budget.dailyCostCny),
    minGapMs: config.turn.minSendGapMs,
  }
}
