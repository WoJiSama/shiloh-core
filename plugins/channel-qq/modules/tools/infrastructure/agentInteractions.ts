import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import type { AgentBindingSnapshot } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentInteraction, AgentInteractionPlan, AgentInteractionResult, InteractionReceipt, SendInteractionAction } from '../../../../../packages/plugin-sdk/contracts/agentInteraction.js'
import type { AgentInboxRedis } from '../../runtime/infrastructure/agentInbox.js'
import { createAgentDiagnostics, type AgentDiagnostics } from '../../runtime/infrastructure/agentDiagnostics.js'
import { conversationAddressKey } from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'

import { binding, data, invalid, normalizeInteractionReceipt, token, validateAgentInteractionAction, validateAgentInteractionPlan } from './agentInteractionValidation.js'
export { normalizeAgentInteractionResult, normalizeInteractionReceipt, validateAgentInteraction, validateAgentInteractionAction, validateAgentInteractionPlan, validateSendInteractionAction } from './agentInteractionValidation.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const RETAIN_SECONDS = 7 * 86_400
const PREFIX = 'agent:interaction:v1:'
type RecordState = 'pending' | InteractionReceipt['state']
interface Attempt { readonly version: 1; readonly state: RecordState; readonly planHash: string; readonly tokenHash: string; readonly completed: number; readonly requested: number }
const checked = `local t=redis.call('TYPE',KEYS[1]).ok if t~='none' and t~='string' then return redis.error_reply('invalid interaction key') end\n`
const claim = checked + `if redis.call('SET',KEYS[1],ARGV[1],'NX','EX',ARGV[2]) then return '' end return redis.call('GET',KEYS[1])`
const compare = checked + `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end return 1`
const settle = checked + `if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL');return 1`
function attempt(input: unknown): Attempt {
  const row = data(input, ['version', 'state', 'planHash', 'tokenHash', 'completed', 'requested'])
  if (row.version !== 1 || !['pending', 'confirmed', 'failed', 'unknown'].includes(row.state as string) ||
      typeof row.planHash !== 'string' || !/^[a-f\d]{64}$/u.test(row.planHash) || typeof row.tokenHash !== 'string' || !/^[a-f\d]{64}$/u.test(row.tokenHash) ||
      typeof row.completed !== 'number' || !Number.isSafeInteger(row.completed) || typeof row.requested !== 'number' || !Number.isSafeInteger(row.requested) ||
      row.requested < 1 || row.requested > 100 || row.completed < 0 || row.completed > row.requested || row.state === 'confirmed' && row.completed !== row.requested) throw invalid()
  return row as unknown as Attempt
}

export interface AgentInteractionExecution {
  readonly binding: AgentBindingSnapshot
  readonly identity: string
  readonly plan: AgentInteractionPlan
  readonly signal: AbortSignal
  isCurrent(): boolean
  ensureCurrent(): Promise<void>
  validateOperation(operation: AgentInteraction): Promise<boolean>
  dispatch(action: SendInteractionAction, guard: { readonly signal: AbortSignal; isCurrent(): boolean; ensureCurrent(): Promise<void> }): Promise<InteractionReceipt>
}
export interface AgentInteractionWorkflowOptions { readonly diagnostics?: AgentDiagnostics; readonly timeoutMs?: number }

/** A seven-day claim owns the whole plan, including partial and uncertain outcomes. */
export function createAgentInteractionWorkflow(storage: AgentInboxRedis, options: AgentInteractionWorkflowOptions = {}) {
  if (!storage || typeof storage.get !== 'function' || typeof storage.eval !== 'function') throw invalid()
  const diagnostics = options.diagnostics ?? createAgentDiagnostics(), timeoutMs = options.timeoutMs ?? 120_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240_000) throw invalid()
  const emit = (code: string, outcome: 'failed' | 'unknown' | 'cancelled' = 'failed') => {
    try { diagnostics.emit({ stage: 'delivery', operation: 'interaction', outcome, code }) }
    catch { console.warn('[Agent] delivery/interaction failed interaction_diagnostics_failed') }
  }
  const stored = <T>(operation: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(invalid()), Math.min(timeoutMs, 5000))
    operation.then(value => { clearTimeout(timer); resolve(value) }, () => { clearTimeout(timer); reject(invalid()) })
  })
  return {
    async execute(input: AgentInteractionExecution): Promise<AgentInteractionResult> {
      let selected: AgentBindingSnapshot, plan: AgentInteractionPlan, identity: string
      try {
        selected = binding(input.binding); plan = validateAgentInteractionPlan(input.plan, selected.target.account); identity = token(input.identity, 4096)
        for (const interaction of plan.operations) validateAgentInteractionAction({ version: 1, kind: 'conversation.interact', target: selected.target, binding: selected, interaction })
        if (types.isProxy(input.signal) || !(input.signal instanceof AbortSignal) || [input.isCurrent, input.ensureCurrent, input.validateOperation, input.dispatch].some(value => typeof value !== 'function' || types.isProxy(value))) throw invalid()
      } catch { emit('interaction_invalid_request'); return { state: 'failed', completed: 0, requested: 0, code: 'interaction_invalid_request' } }
      const key = PREFIX + hash(JSON.stringify([selected, identity, plan.kind])), requested = plan.operations.length
      let row: Attempt = { version: 1, state: 'pending', planHash: hash(JSON.stringify(plan)), tokenHash: hash(randomUUID()), completed: 0, requested }
      let pending = JSON.stringify(row)
      try {
        const previous = await stored(storage.eval(claim, { keys: [key], arguments: [pending, String(RETAIN_SECONDS)] }))
        if (previous !== '') {
          if (typeof previous !== 'string' || previous.length > 1024) throw invalid()
          const saved = attempt(JSON.parse(previous)), uncertain = saved.state === 'pending' || saved.state === 'unknown'
          const state = uncertain ? 'unknown' : 'failed'
          const code = saved.planHash !== row.planHash ? 'interaction_claim_conflict'
            : uncertain ? 'interaction_already_unknown' : saved.state === 'confirmed' ? 'interaction_already_confirmed' : 'interaction_already_failed'
          emit(code, state)
          return { state, completed: 0, requested, code }
        }
      } catch { emit('interaction_claim_failed'); return { state: 'failed', completed: 0, requested, code: 'interaction_claim_failed' } }
      const cancel = new AbortController(), signal = AbortSignal.any([cancel.signal, input.signal]), timer = setTimeout(() => cancel.abort(), timeoutMs)
      const current = () => { try { return !signal.aborted && input.isCurrent() === true } catch { return false } }
      const watcher = setInterval(() => { if (!current()) cancel.abort() }, 25)
      const wait = <T>(promise: Promise<T>): Promise<T> => new Promise((resolve, reject) => {
        const abort = () => reject(invalid()), clear = () => signal.removeEventListener('abort', abort)
        promise.then(value => { clear(); resolve(value) }, () => { clear(); reject(invalid()) })
        if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true })
      })
      const ensure = async () => { if (!current()) throw invalid(); await wait(Promise.resolve().then(() => input.ensureCurrent())); if (!current()) throw invalid() }
      const write = async (state: RecordState, completed: number) => {
        const next: Attempt = { ...row, state, completed }, serialized = JSON.stringify(next)
        if (Number(await stored(storage.eval(settle, { keys: [key], arguments: [pending, serialized] }))) !== 1) throw invalid()
        row = next; pending = serialized
      }
      let state: InteractionReceipt['state'] = 'confirmed', completed = 0, resultCode: string | undefined
      try {
        for (const interaction of plan.operations) {
          const authorize = async () => {
            await ensure()
            if (await wait(Promise.resolve().then(() => input.validateOperation(interaction))) !== true) throw invalid()
            await ensure()
            if (Number(await wait(stored(storage.eval(compare, { keys: [key], arguments: [pending] })))) !== 1 || !current()) throw invalid()
          }
          try { await authorize() }
          catch { state = 'failed'; resultCode = signal.aborted ? 'interaction_cancelled' : 'interaction_source_unavailable'; emit(resultCode, signal.aborted ? 'cancelled' : 'failed'); break }
          let receipt: InteractionReceipt, dispatched = false
          try {
            const action = validateAgentInteractionAction({ version: 1, kind: 'conversation.interact', target: selected.target, binding: selected, interaction })
            if (!current()) { state = 'failed'; resultCode = 'interaction_cancelled'; emit(resultCode, 'cancelled'); break }
            receipt = normalizeInteractionReceipt(await wait(Promise.resolve().then(() => {
              if (!current()) throw invalid()
              dispatched = true
              return input.dispatch(action, { signal, isCurrent: current, ensureCurrent: authorize })
            })))
          } catch { receipt = dispatched ? { state: 'unknown' } : { state: 'failed', code: 'interaction_cancelled' } }
          if (receipt.state !== 'confirmed') {
            state = receipt.state; resultCode = receipt.state === 'unknown' ? 'interaction_outcome_unknown' : 'interaction_rejected'; emit(resultCode, state); break
          }
          completed++
          try { await write('pending', completed) }
          catch { state = 'unknown'; resultCode = 'interaction_progress_failed'; emit(resultCode, 'unknown'); break }
        }
        try { await write(state, completed) }
        catch { state = 'unknown'; resultCode = 'interaction_settlement_failed'; emit(resultCode, 'unknown') }
        return { state, completed, requested, ...(resultCode ? { code: resultCode } : {}) }
      } finally { clearTimeout(timer); clearInterval(watcher); cancel.abort() }
    },
  }
}

export { createAgentInteractionTools } from './agentInteractionTools.js'
export type { AgentInteraction, AgentInteractionPlan, AgentInteractionResult, InteractionReceipt, SendInteractionAction } from '../../../../../packages/plugin-sdk/contracts/agentInteraction.js'
