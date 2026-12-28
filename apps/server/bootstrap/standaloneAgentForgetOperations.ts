import { createHash, randomUUID } from 'node:crypto'
import type { AgentBindingSnapshot } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentLocalEmojiRuntime } from '../../../packages/core/contracts/agentLocalEmoji.js'
import type { AgentSemanticMemoryCleanup } from '../../../packages/core/contracts/semanticMemory.js'
import type { AgentConversationMemoryCleanup } from '../../../packages/core/contracts/conversationMemory.js'
import type { AgentGroupMemoryCleanup } from '../../../packages/core/contracts/groupMemory.js'
import type { AgentSourceMemoryCleanup } from '../../../packages/core/contracts/sourceMemoryCleanup.js'
import type { UnifiedScopeKey } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { WEB_EVIDENCE_CLEANUP_PARTITION } from '../../../packages/core/contracts/webEvidence.js'
import { HISTORICAL_COGNITION_PARTITION } from '../modules/memory/infrastructure/historicalCognitionCleanup.js'
import { AgentConsoleError, type AgentConsoleContext, type AgentConsoleAuthPort } from '../../../packages/core/contracts/agentConsole.js'
import { ForgetOperationConflictError, type ForgetCleanupOwner, type ForgetCleanupState, type ForgetImpact, type ForgetOperationGuard, type ForgetOperationKind, type ForgetOperationReceipt, type ForgetOperationStore } from '../../../packages/core/contracts/forgetOperation.js'
import { agentBindingToken, agentConversationKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'

type Data = Record<string, unknown>
type Awaitable<T> = T | Promise<T>

interface ProfilePort {
  list(context: AgentConsoleContext): Awaitable<readonly { binding: AgentBindingSnapshot; profile: Data }[]>
  remove(userId: string, context: AgentConsoleContext): Awaitable<boolean>
  removeField(userId: string, field: string, value: string | undefined, context: AgentConsoleContext): Awaitable<unknown>
}
interface CharacterPort {
  describeGroup(scopeKey: string, context: AgentConsoleContext): Awaitable<Data>
  controlCharacter(scopeKey: string, operation: 'delete-memory', id: string, context: AgentConsoleContext): Awaitable<string | Data>
}
export interface StandaloneAgentForgetOperations {
  read(operationId: string, context: AgentConsoleContext): Promise<Data>
  profile(input: { userId: string; field?: string; value?: string; requestId?: string }, context: AgentConsoleContext): Promise<Data>
}

function fail(code: ConstructorParameters<typeof AgentConsoleError>[0]): never { throw new AgentConsoleError(code) }
function copyBinding(binding: AgentBindingSnapshot): AgentBindingSnapshot {
  return Object.freeze({ source: binding.source, id: binding.id, revision: binding.revision, agentId: binding.agentId,
    personaId: binding.personaId, connectionId: binding.connectionId, target: Object.freeze({ ...binding.target,
      account: Object.freeze({ ...binding.target.account }) }) })
}
function token(value: unknown, maximum = 256): string {
  if (typeof value !== 'string' || !value || value.length > maximum || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail('invalid_request')
  return value
}
function requestToken(value: string | undefined): string {
  const selected = token(value ?? randomUUID())
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u.test(selected)) fail('invalid_request')
  return selected
}
function sameBinding(left: AgentBindingSnapshot, right: AgentBindingSnapshot): boolean {
  return agentConversationKey(left) === agentConversationKey(right) && agentBindingToken(left) === agentBindingToken(right)
}
function entries(profile: Data): readonly Data[] {
  return records(profile.entries)
}
function records(value: unknown): readonly Data[] {
  if (!Array.isArray(value) || value.length > 10_000 || value.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return fail('unavailable')
  return value as Data[]
}
function id(value: Data): string { return token(value.id, 512) }
function impact(kind: ForgetImpact['kind'], key: string, partition: string, state: ForgetImpact['state'] = 'completed'): ForgetImpact {
  return { kind, id: token(key, 512), partition: token(partition, 8192), state }
}
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function hasPrunedMemoryVersion(before: Data, after: Data, removedMemoryRefs: ReadonlySet<string>): boolean {
  if (!Number.isSafeInteger(before.revision) || !Number.isSafeInteger(after.revision) || Number(after.revision) <= Number(before.revision) ||
      !Array.isArray(before.versions) || !Array.isArray(after.versions) || !after.versions.length) return false
  const previous = records(before.versions), remaining = records(after.versions)
  const valid = (item: Data, maximum: unknown) => Number.isSafeInteger(item.revision) && Number(item.revision) >= 1 && Number(item.revision) <= Number(maximum)
  if (previous.some(item => !valid(item, before.revision)) || remaining.some(item => !valid(item, after.revision)) ||
      new Set(previous.map(item => item.revision)).size !== previous.length || new Set(remaining.map(item => item.revision)).size !== remaining.length) return false
  const retained = new Set(remaining.map(item => item.revision))
  return previous.some(item => !retained.has(item.revision) && Array.isArray(item.evidenceRefs) && item.evidenceRefs.some(ref => typeof ref === 'string' && removedMemoryRefs.has(ref)))
}

/** Records safe references around the existing source owners; it never replays an accepted mutation. */
export function createStandaloneAgentForgetOperations(options: {
  readonly store: ForgetOperationStore
  readonly bindings: { resolve(target: AgentBindingSnapshot['target']): AgentBindingSnapshot | undefined }
  readonly auth: Pick<AgentConsoleAuthPort, 'authorize'>
  readonly profiles: ProfilePort
  readonly localEmojiCleanup?: Pick<AgentLocalEmojiRuntime, 'purgeSubject'>
  readonly semanticMemoryCleanup?: AgentSemanticMemoryCleanup
  readonly conversationMemoryCleanup?: AgentConversationMemoryCleanup
  readonly groupMemoryCleanup?: AgentGroupMemoryCleanup
  readonly sourceMemoryCleanup?: AgentSourceMemoryCleanup
  readonly redactUnifiedSubject?: (input: {
    readonly agentId: string
    readonly subjectId: string
    readonly scope?: UnifiedScopeKey
    readonly scopeKind?: 'group' | 'private'
    readonly conversationId?: string
    readonly disabled?: boolean
    readonly now: number
  }) => Promise<unknown>
}): StandaloneAgentForgetOperations {
  const active = new Set<string>()
  async function owned<T>(action: (operationId: string) => Promise<T>): Promise<T> {
    const operationId = randomUUID()
    active.add(operationId)
    try { return await action(operationId) }
    finally { active.delete(operationId) }
  }
  async function settle(receipt: ForgetOperationReceipt, lease: ForgetOperationGuard): Promise<ForgetOperationReceipt> {
    if (['accepted', 'committed', 'settling'].includes(receipt.phase) && !active.has(receipt.operationId))
      return options.store.fail(receipt.operationId, { state: 'unknown', errorCode: 'HOST_OPERATION_INTERRUPTED' }, lease)
    return receipt
  }
  function current(context: AgentConsoleContext, expected?: AgentBindingSnapshot): AgentBindingSnapshot {
    context.ensureCurrent()
    const binding = context.binding
    if (!binding || binding.source !== 'configured' || context.signal.aborted || !context.isCurrent() || expected && !sameBinding(binding, expected)) return fail('conflict')
    const live = options.bindings.resolve(binding.target)
    context.ensureCurrent()
    if (!live || !sameBinding(live, binding) || context.signal.aborted || !context.isCurrent()) return fail('conflict')
    return copyBinding(binding)
  }
  async function authorize(context: AgentConsoleContext, operation: string, binding: AgentBindingSnapshot): Promise<void> {
    current(context, binding)
    const decision = await options.auth.authorize(context.principal, operation, binding, context)
    current(context, binding)
    if (decision === 'unavailable') fail('unavailable')
    if (decision !== 'allowed') fail('forbidden')
  }
  function guard(context: AgentConsoleContext, operation: string, binding: AgentBindingSnapshot): ForgetOperationGuard {
    return { ensureCurrent() { current(context, binding) }, beforeAccess: () => authorize(context, operation, binding) }
  }
  async function checked<T>(context: AgentConsoleContext, operation: string, binding: AgentBindingSnapshot, action: () => Awaitable<T>): Promise<T> {
    await authorize(context, operation, binding)
    const result = await action()
    await authorize(context, operation, binding)
    return result
  }
  async function existing(requestId: string, binding: AgentBindingSnapshot, kind: ForgetOperationKind, requestDigest: string,
    context: AgentConsoleContext, operation: string): Promise<ForgetOperationReceipt | undefined> {
    const previous = await checked(context, operation, binding, () => options.store.readByRequestId(requestId, guard(context, operation, binding)))
    if (previous && (!sameBinding(previous.binding, binding) || previous.kind !== kind || previous.requestDigest !== requestDigest)) fail('conflict')
    return previous && settle(previous, guard(context, operation, binding))
  }
  async function begin(input: Parameters<ForgetOperationStore['begin']>[0], lease: ForgetOperationGuard): Promise<ForgetOperationReceipt> {
    try { return await options.store.begin(input, lease) }
    catch (error) { if (error instanceof ForgetOperationConflictError) fail('conflict'); throw error }
  }
  async function finish(operationId: string, impacts: readonly ForgetImpact[], lease: ForgetOperationGuard): Promise<ForgetOperationReceipt> {
    await options.store.markCommitted(operationId, { impacts }, lease)
    // Existing source owners do not expose a durable proof for every downstream partition.
    return options.store.update(operationId, { phase: 'completed', usage: 'blocked', cleanup: 'unsupported', impacts }, lease)
  }
  async function failed(operationId: string, error: unknown, lease: ForgetOperationGuard): Promise<void> {
    try { await options.store.fail(operationId, { state: 'unknown', errorCode: error instanceof AgentConsoleError ? error.code.toUpperCase() : 'SOURCE_OUTCOME_UNKNOWN' }, lease) }
    catch { /* Revoked requests cannot write a receipt; accepted remains visibly unsettled. */ }
  }
  const cleanupPorts = {
    'local-emoji': options.localEmojiCleanup,
    'semantic-memory': options.semanticMemoryCleanup,
    'conversation-memory': options.conversationMemoryCleanup,
    'group-memory': options.groupMemoryCleanup,
    'source-memory': options.sourceMemoryCleanup,
  }
  const ownerPartitions: Record<ForgetCleanupOwner, readonly string[]> = {
    'local-emoji': ['local-emoji-attributed-sources'],
    'semantic-memory': ['semantic-memory-sources', 'semantic-memory-vectors'],
    'conversation-memory': ['conversation-memory-records', 'conversation-memory-summaries', 'conversation-memory-episodes'],
    'group-memory': ['group-memory-records', 'group-memory-jobs', 'group-memory-entries'],
    'source-memory': ['history-records', 'person-extraction-batches', 'delegated-memory', 'commitments'],
  }
  function ownerImpacts(owner: ForgetCleanupOwner, binding: AgentBindingSnapshot, state: ForgetCleanupState): ForgetImpact[] {
    const partition = `${owner}:${digest(owner === 'local-emoji' ? binding.agentId : agentConversationKey(binding))}`
    return ownerPartitions[owner].map(id => impact('partition', id, partition, state))
  }
  function counts(...values: unknown[]): void {
    if (!values.every(value => Number.isSafeInteger(value) && Number(value) >= 0)) fail('unavailable')
  }
  async function cleanupOwner(owner: ForgetCleanupOwner, receipt: ForgetOperationReceipt, context: AgentConsoleContext,
    binding: AgentBindingSnapshot): Promise<{ state: ForgetCleanupState; impacts: readonly ForgetImpact[] }> {
    const selected = { account: receipt.binding.target.account, agentId: receipt.binding.agentId,
      subjectId: receipt.subject.userId!, target: receipt.binding.target, through: receipt.createdAt }
    const lease = { signal: context.signal,
      isCurrent() { try { current(context, binding); return true } catch { return false } },
      ensureCurrent: () => authorize(context, 'profiles.delete', binding) }
    if (owner === 'local-emoji') {
      const result = await checked(context, 'profiles.delete', binding, () => options.localEmojiCleanup!.purgeSubject(selected, lease))
      if (!result || result.usage !== 'blocked' || !['completed', 'unknown', 'unsupported'].includes(result.cleanup)) fail('unavailable')
      counts(result.removedSources, result.removedImages, result.unattributedImages)
      const impacts = ownerImpacts(owner, binding, result.cleanup)
      if (result.unattributedImages) impacts.push(impact('partition', 'local-emoji-unattributed', impacts[0]!.partition, 'unsupported'))
      return { state: result.cleanup, impacts }
    }
    if (owner === 'semantic-memory') {
      const result = await checked(context, 'profiles.delete', binding, () => options.semanticMemoryCleanup!.purgeSubject(selected, lease))
      if (!result || result.usage !== 'blocked' || !['completed', 'unknown'].includes(result.cleanup)) fail('unavailable')
      counts(result.removedRows, result.removedVectors, result.removedPartitions)
      return { state: result.cleanup, impacts: ownerImpacts(owner, binding, result.cleanup) }
    }
    if (owner === 'conversation-memory') {
      const result = await checked(context, 'profiles.delete', binding, () => options.conversationMemoryCleanup!.purgeSubject(selected, lease))
      if (!result || result.usage !== 'blocked' || !['completed', 'unknown'].includes(result.cleanup)) fail('unavailable')
      counts(result.removedRecords, result.removedSummaries, result.removedEpisodes, result.removedPartitions)
      return { state: result.cleanup, impacts: ownerImpacts(owner, binding, result.cleanup) }
    }
    if (owner === 'group-memory') {
      const result = await checked(context, 'profiles.delete', binding, () => options.groupMemoryCleanup!.purgeSubject(selected, lease))
      if (!result || result.usage !== 'blocked' || !['completed', 'unknown'].includes(result.cleanup)) fail('unavailable')
      counts(result.removedRecords, result.removedJobs, result.removedEntries, result.removedPartitions)
      return { state: result.cleanup, impacts: ownerImpacts(owner, binding, result.cleanup) }
    }
    const result = await checked(context, 'profiles.delete', binding, () => options.sourceMemoryCleanup!.purgeSubject(selected, lease))
    if (!result || result.usage !== 'blocked' || !Array.isArray(result.partitions)) fail('unavailable')
    const byId = new Map(result.partitions.map(item => [item.id, item]))
    const expected = ownerImpacts(owner, binding, 'unknown')
    for (const id of [WEB_EVIDENCE_CLEANUP_PARTITION, HISTORICAL_COGNITION_PARTITION]) {
      if (byId.has(id)) expected.push({ ...expected[0]!, id })
    }
    if (byId.size !== result.partitions.length || result.partitions.length !== expected.length) fail('unavailable')
    const impacts = expected.map(item => {
      const row = byId.get(item.id)
      if (!row || !['completed', 'unknown'].includes(row.cleanup)) fail('unavailable')
      counts(row.removedRecords, row.removedPartitions)
      return { ...item, state: row.cleanup }
    })
    return { state: impacts.some(item => item.state === 'unknown') ? 'unknown' : 'completed', impacts }
  }
  async function runCleanup(receipt: ForgetOperationReceipt, context: AgentConsoleContext, binding: AgentBindingSnapshot,
    lease: ForgetOperationGuard): Promise<ForgetOperationReceipt> {
    let result = await options.store.resumeCleanup(receipt.operationId, lease)
    for (const owner of result.cleanupPlan!.owners) {
      if (['completed', 'unsupported'].includes(owner.state)) continue
      let outcome: { state: ForgetCleanupState; impacts: readonly ForgetImpact[] }
      try {
        if (!cleanupPorts[owner.owner]) fail('unavailable')
        outcome = await cleanupOwner(owner.owner, result, context, binding)
      } catch {
        // Storage failures do not prevent other owners from cleaning their partitions.
        // A lost lease still aborts the operation before any completion is published.
        await authorize(context, 'profiles.delete', binding)
        outcome = { state: 'unknown', impacts: ownerImpacts(owner.owner, binding, 'unknown') }
      }
      const impacts = new Map(result.impacts.map(item => [JSON.stringify([item.kind, item.partition, item.id]), item]))
      for (const item of outcome.impacts) {
        const key = JSON.stringify([item.kind, item.partition, item.id]), previous = impacts.get(key)
        if (!previous || !['completed', 'unsupported'].includes(previous.state)) impacts.set(key, item)
      }
      result = await checked(context, 'profiles.delete', binding, () => options.store.update(result.operationId,
        { cleanupOwner: { owner: owner.owner, state: outcome.state }, impacts: [...impacts.values()] }, lease))
    }
    if (options.redactUnifiedSubject && receipt.subject.userId) {
      try {
        await checked(context, 'profiles.delete', binding, () => options.redactUnifiedSubject!({
          agentId: binding.agentId,
          subjectId: receipt.subject.userId!,
          ...(binding.target.kind === 'group' || binding.target.kind === 'private' ? {
            scopeKind: binding.target.kind,
            conversationId: binding.target.id,
          } : {}),
          disabled: true,
          now: receipt.createdAt,
        }))
      } catch {
        // Unified storage redaction failure must not skip legacy cleanup owners or hide a revoked lease.
        await authorize(context, 'profiles.delete', binding)
      }
    }
    if (result.cleanupPlan!.owners.some(item => !['completed', 'unsupported'].includes(item.state)))
      return options.store.fail(result.operationId, { state: 'unknown', errorCode: 'CLEANUP_INCOMPLETE' }, lease)
    return options.store.update(result.operationId, { phase: 'completed', usage: 'blocked', cleanup: 'unsupported' }, lease)
  }
  async function resume(receipt: ForgetOperationReceipt, context: AgentConsoleContext, binding: AgentBindingSnapshot,
    lease: ForgetOperationGuard): Promise<ForgetOperationReceipt> {
    if (!receipt.cleanupPlan || receipt.kind !== 'person-profile' || active.has(receipt.operationId)) return receipt
    active.add(receipt.operationId)
    try {
      if (!receipt.cleanupPlan.sourceCommitted) {
        const rows = await checked(context, 'profiles.read', binding, () => options.profiles.list(context))
        if (rows.some(item => sameBinding(item.binding, binding) && item.profile.userId === receipt.subject.userId)) return receipt
        receipt = await options.store.markCommitted(receipt.operationId, { impacts: receipt.impacts.map(item =>
          item.kind === 'person-memory-entry' && item.state === 'pending' ? { ...item, state: 'completed' } : item) }, lease)
      }
      if (receipt.phase === 'completed') return receipt
      return await runCleanup(receipt, context, binding, lease)
    }
    catch (error) { await failed(receipt.operationId, error, lease); throw error }
    finally { active.delete(receipt.operationId) }
  }
  return {
    async read(operationId, context) {
      const binding = current(context), idValue = token(operationId, 128)
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(idValue)) fail('invalid_request')
      const receipt = await checked(context, 'forgetting.read', binding, () => options.store.read(idValue, guard(context, 'forgetting.read', binding)))
      if (!receipt) fail('not_found')
      if (!sameBinding(receipt.binding, binding)) fail('conflict')
      return await settle(receipt, guard(context, 'forgetting.read', binding)) as unknown as Data
    },
    async profile(input, context) {
      return owned(async operationId => {
        const binding = current(context), userId = token(input.userId, 128), field = input.field, operationName = field === undefined ? 'profiles.delete' : 'profiles.delete-field'
        const requestId = requestToken(input.requestId), kind = field === undefined ? 'person-profile' : 'person-entry'
        const requestDigest = digest([kind, userId, field ?? null, input.value ?? null])
        const lease = guard(context, operationName, binding), previous = await existing(requestId, binding, kind, requestDigest, context, operationName)
        if (previous) return await resume(previous, context, binding, lease) as unknown as Data
        const rows = await checked(context, 'profiles.read', binding, () => options.profiles.list(context))
        const row = rows.find(item => sameBinding(item.binding, binding) && item.profile.userId === userId)
        if (!row) fail('not_found')
        const all = entries(row.profile)
        let selected = all
        if (field !== undefined) {
          if (field === 'entries') selected = all.filter(item => id(item) === input.value)
          else {
            const category = ({ interests: 'interest', facts: 'fact' } as Record<string, string>)[field] ?? field
            selected = all.filter(item => item.category === category && (input.value === undefined || id(item) === input.value || item.text === input.value))
          }
        }
        if (!selected.length) fail('not_found')
        const partition = `person-memory:${agentConversationKey(binding)}`
        const receipt = await begin({ operationId, requestId, requestDigest, kind, binding,
          subject: { userId, ...(selected.length === 1 ? { entryId: id(selected[0]!) } : {}) }, sourceRevision: binding.revision,
          ...(field === undefined ? { cleanupOwners: (Object.keys(cleanupPorts) as ForgetCleanupOwner[]).filter(owner => !!cleanupPorts[owner]),
            impacts: [...selected.map(item => impact('person-memory-entry', id(item), partition, 'pending')), impact('partition', 'source-consumers', partition, 'unsupported')] } : {}) }, lease)
        await authorize(context, operationName, binding)
        if (receipt.operationId !== operationId) return receipt as unknown as Data
        try {
          let profileResult: unknown
          if (field === undefined) {
            const sourceContext: AgentConsoleContext = { ...context, profileForget: Object.freeze({ operationId: receipt.operationId,
              userId, bindingToken: agentBindingToken(binding), through: receipt.createdAt }) }
            try { await checked(context, operationName, binding, () => options.profiles.remove(userId, sourceContext)) }
            catch {
              // Core can delete the source before a downstream owner reports failure.
              // Only a fresh authorized readback may turn that outcome into a committed source.
              await authorize(context, operationName, binding)
            }
          } else profileResult = await checked(context, operationName, binding, () => options.profiles.removeField(userId, field, input.value, context))
          const after = await checked(context, 'profiles.read', binding, () => options.profiles.list(context))
          const remaining = after.find(item => sameBinding(item.binding, binding) && item.profile.userId === userId)
          if (field === undefined && remaining) fail('unavailable')
          const liveIds = new Set(remaining ? entries(remaining.profile).map(id) : [])
          if (selected.some(item => liveIds.has(id(item)))) fail('unavailable')
          const impacts = [...selected.map(item => impact('person-memory-entry', id(item), partition)), impact('partition', 'source-consumers', partition, 'unsupported')]
          const result = field === undefined
            ? await runCleanup(await options.store.markCommitted(operationId, { impacts }, lease), context, binding, lease)
            : await checked(context, operationName, binding, () => finish(operationId, impacts, lease))
          return { ok: true, publicMessage:{code:result.phase==='unknown'?'unconfirmed':'complete',params:{},retryable:false}, message: result.phase === 'unknown' ? '来源删除已确认；部分关联清理尚未完成，可继续原请求' : '来源删除已确认；其他存储的完整清理证明暂不支持', ...(field === undefined ? {} : { profile: profileResult }), ...result } as unknown as Data
        } catch (error) { await failed(operationId, error, lease); throw error }
      })
    },
  }
}
