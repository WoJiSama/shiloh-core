import { types } from 'node:util'
import type { AgentBindingSnapshot, ConversationAddress, PlatformAccountRef, PlatformUserRef } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentInteraction, AgentInteractionPlan, AgentInteractionResult, InteractionReceipt, SendInteractionAction } from '../../../../../packages/plugin-sdk/contracts/agentInteraction.js'
import { conversationAddressKey, isPlatformAccount, isPlatformIdentifier, platformAccountKey, samePlatformNamespace } from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'

export const invalid = () => new Error('互动计划或来源无效')
const codePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/u
export function data(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw invalid()
  const result: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !keys.includes(key) || !field || !Object.hasOwn(field, 'value')) throw invalid()
    result[key] = field.value
  }
  return result
}
export function token(input: unknown, maximum = 128): string {
  if (typeof input !== 'string' || !input.length || input.length > maximum || input !== input.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(input)) throw invalid()
  return input
}
function user(input: unknown): Readonly<PlatformUserRef> {
  const row = data(input, ['platform', 'namespace', 'id'])
  const result = { platform: token(row.platform, 64), namespace: token(row.namespace), id: token(row.id) }
  if (!isPlatformAccount(result)) throw invalid()
  return Object.freeze(result)
}
function address(input: unknown): Readonly<ConversationAddress> {
  const row = data(input, ['account', 'kind', 'id'])
  if (row.kind !== 'group' && row.kind !== 'private') throw invalid()
  return Object.freeze({ account: user(row.account), kind: row.kind, id: token(row.id) })
}
export function binding(input: unknown): Readonly<AgentBindingSnapshot> {
  const row = data(input, ['source', 'id', 'revision', 'agentId', 'personaId', 'connectionId', 'target'])
  if (row.source !== 'configured' && row.source !== 'legacy') throw invalid()
  return Object.freeze({ source: row.source, id: token(row.id, 4096), revision: token(row.revision, 4096),
    agentId: token(row.agentId), personaId: token(row.personaId), connectionId: token(row.connectionId), target: address(row.target) })
}
function array(input: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(input) || types.isProxy(input) || Object.getPrototypeOf(input) !== Array.prototype || !input.length || input.length > maximum ||
      Reflect.ownKeys(input).length !== input.length + 1) throw invalid()
  return Array.from({ length: input.length }, (_, index) => {
    const field = Object.getOwnPropertyDescriptor(input, String(index))
    if (!field || !Object.hasOwn(field, 'value')) throw invalid()
    return field.value
  })
}

export function validateAgentInteraction(input: unknown, account?: PlatformAccountRef): Readonly<AgentInteraction> {
  const row = data(input, ['kind', 'user', 'count', 'messageId', 'emojiId', 'seconds', 'enabled', 'name', 'requester'])
  if (row.kind === 'member-mute' || row.kind === 'group-mute' || row.kind === 'member-card') {
    const allowed = row.kind === 'group-mute' ? ['kind', 'enabled', 'requester'] : row.kind === 'member-mute' ? ['kind', 'user', 'seconds', 'requester'] : ['kind', 'user', 'name', 'requester']
    if (Object.keys(row).length !== allowed.length || Object.keys(row).some(key => !allowed.includes(key))) throw invalid()
    const requester = user(row.requester)
    if (account && !samePlatformNamespace(requester, user(account))) throw invalid()
    if (row.kind === 'group-mute') {
      if (typeof row.enabled !== 'boolean') throw invalid()
      return Object.freeze({ kind: row.kind, enabled: row.enabled, requester })
    }
    const selected = user(row.user)
    if (!samePlatformNamespace(requester, selected) || account && !samePlatformNamespace(selected, user(account))) throw invalid()
    if (row.kind === 'member-mute') {
      if (typeof row.seconds !== 'number' || !Number.isSafeInteger(row.seconds) || row.seconds < 0 || row.seconds > 30 * 86_400) throw invalid()
      return Object.freeze({ kind: row.kind, user: selected, seconds: row.seconds, requester })
    }
    if (typeof row.name !== 'string' || [...row.name].length > 60 || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(row.name)) throw invalid()
    return Object.freeze({ kind: row.kind, user: selected, name: row.name, requester })
  }
  if (row.kind === 'message-recall') {
    if (Object.keys(row).length !== 2 || !Object.hasOwn(row, 'messageId') || !isPlatformIdentifier(row.messageId) || row.messageId === '0') throw invalid()
    return Object.freeze({ kind: row.kind, messageId: row.messageId })
  }
  if (row.kind === 'message-reaction') {
    if (Object.keys(row).length !== 3 || row.user !== undefined || row.count !== undefined || !isPlatformIdentifier(row.messageId) || row.messageId === '0' ||
        typeof row.emojiId !== 'string' || !/^[1-9]\d{0,5}$/u.test(row.emojiId)) throw invalid()
    const id = Number(row.emojiId)
    if (!(id >= 1 && id <= 500 || id >= 127801 && id <= 128563)) throw invalid()
    return Object.freeze({ kind: row.kind, messageId: row.messageId, emojiId: row.emojiId })
  }
  if (row.kind !== 'poke' && row.kind !== 'profile-like' || Object.keys(row).length !== (row.kind === 'poke' ? 2 : 3) ||
      row.messageId !== undefined || row.emojiId !== undefined || row.kind === 'poke' && Object.hasOwn(row, 'count')) throw invalid()
  const selected = user(row.user)
  if (account && !samePlatformNamespace(selected, user(account))) throw invalid()
  if (row.kind === 'poke') return Object.freeze({ kind: row.kind, user: selected })
  if (typeof row.count !== 'number' || !Number.isSafeInteger(row.count) || row.count < 1 || row.count > 20) throw invalid()
  return Object.freeze({ kind: row.kind, user: selected, count: row.count })
}

export function validateAgentInteractionPlan(input: unknown, account?: PlatformAccountRef): Readonly<AgentInteractionPlan> {
  const row = data(input, ['version', 'kind', 'operations'])
  if (row.version !== 1 || !['poke', 'profile-like', 'message-reaction', 'message-recall', 'member-mute', 'group-mute', 'member-card'].includes(row.kind as string)) throw invalid()
  const kind = row.kind as AgentInteraction['kind']
  const operations = array(row.operations, kind === 'poke' ? 100 : kind === 'message-reaction' || kind === 'member-mute' ? 20 : 1).map(value => validateAgentInteraction(value, account))
  if (operations.some(operation => operation.kind !== kind)) throw invalid()
  if (kind === 'poke') {
    const counts = new Map<string, number>()
    for (const operation of operations) {
      if (operation.kind !== 'poke') throw invalid()
      const key = platformAccountKey(operation.user), count = (counts.get(key) ?? 0) + 1
      if (count > 10) throw invalid()
      counts.set(key, count)
    }
    if (counts.size > 20) throw invalid()
  }
  if (kind === 'member-mute') {
    const seen = new Set<string>(), requesters = new Set<string>()
    for (const operation of operations) {
      if (operation.kind !== 'member-mute') throw invalid()
      const selected = platformAccountKey(operation.user)
      if (seen.has(selected)) throw invalid()
      seen.add(selected); requesters.add(platformAccountKey(operation.requester))
    }
    if (requesters.size !== 1) throw invalid()
  }
  return Object.freeze({ version: 1, kind, operations: Object.freeze(operations) })
}

export function validateAgentInteractionAction(input: unknown): Readonly<SendInteractionAction> {
  const row = data(input, ['version', 'kind', 'target', 'binding', 'interaction'])
  if (row.version !== 1 || row.kind !== 'conversation.interact') throw invalid()
  const target = address(row.target), selected = binding(row.binding)
  if (conversationAddressKey(selected.target) !== conversationAddressKey(target)) throw invalid()
  const interaction = validateAgentInteraction(row.interaction, target.account)
  if (target.kind === 'private' && interaction.kind !== 'message-recall' && interaction.kind !== 'profile-like') throw invalid()
  return Object.freeze({ version: 1, kind: 'conversation.interact', target, binding: selected, interaction })
}
export const validateSendInteractionAction = validateAgentInteractionAction

export function normalizeInteractionReceipt(input: unknown): InteractionReceipt {
  try {
    const row = data(input, ['state', 'code'])
    if (row.state === 'failed' && (row.code === undefined || typeof row.code === 'string' && codePattern.test(row.code))) {
      return Object.freeze({ state: 'failed', ...(row.code === undefined ? {} : { code: row.code as string }) })
    }
    if ((row.state === 'confirmed' || row.state === 'unknown') && !Object.hasOwn(row, 'code')) return Object.freeze({ state: row.state })
  } catch { /* Malformed native/host results cannot establish confirmation. */ }
  return Object.freeze({ state: 'unknown' })
}

const resultCodes = new Set([
  'interaction_invalid_request', 'interaction_invalid_result', 'interaction_already_confirmed', 'interaction_already_failed',
  'interaction_already_unknown', 'interaction_claim_conflict', 'interaction_claim_failed', 'interaction_cancelled',
  'interaction_source_unavailable', 'interaction_outcome_unknown', 'interaction_rejected', 'interaction_progress_failed',
  'interaction_settlement_failed',
])

/** Host results own no behavior and cannot under-report a confirmed plan's budget. */
export function normalizeAgentInteractionResult(input: unknown, requested: number): Readonly<AgentInteractionResult> {
  const expected = Number.isSafeInteger(requested) && requested >= 0 && requested <= 100 ? requested : 0
  try {
    if (expected !== requested) throw invalid()
    const row = data(input, ['state', 'completed', 'requested', 'code'])
    if (!['confirmed', 'failed', 'unknown'].includes(row.state as string) || row.requested !== expected ||
        typeof row.completed !== 'number' || !Number.isSafeInteger(row.completed) || row.completed < 0 || row.completed > expected ||
        row.state === 'confirmed' && (expected < 1 || row.completed !== expected) ||
        row.code !== undefined && (typeof row.code !== 'string' || !resultCodes.has(row.code))) throw invalid()
    return Object.freeze({ state: row.state as AgentInteractionResult['state'], completed: row.completed, requested: expected,
      ...(row.code === undefined ? {} : { code: row.code as string }) })
  } catch { return Object.freeze({ state: 'unknown', completed: 0, requested: expected, code: 'interaction_invalid_result' }) }
}
