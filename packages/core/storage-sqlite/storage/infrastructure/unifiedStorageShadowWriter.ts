import type { PersonMemoryDraft, PersonMemoryScene } from '../../../contracts/personMemory.js'
import type { TrustDomain, UnifiedStoragePort, WorkingMessageRole } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  createUnifiedCommitmentBridge,
  createUnifiedPersonMemoryBridge,
  toUnifiedScopeKeyFromLegacy,
  type LegacyCommitmentTarget,
} from './unifiedStorageAdapters.js'

interface ShadowWriterOptions {
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly ownerUserIds?: readonly string[]
  readonly maxConsecutiveErrors?: number
  readonly onError?: (op: string, error: unknown) => void
  readonly now?: () => number
}

interface WorkingMessageMirrorInput {
  readonly scene: LegacyCommitmentTarget
  readonly id?: string
  readonly senderId: string
  readonly senderName: string
  readonly role: WorkingMessageRole
  readonly text: string
  readonly platformMessageId?: string
  readonly replyToMessageId?: string
  readonly createdAt?: number
}

interface CommitmentMirrorInput {
  readonly id?: string
  readonly idempotencyKey?: string
  readonly target: LegacyCommitmentTarget
  readonly createdBy: string
  readonly content: string
  readonly now?: number
}

interface ShadowMirrorResult {
  readonly mirrored: boolean
  readonly skippedReason?: string
}

const PARITY_METRICS = ['workingMessages', 'longTermActiveEntries', 'pendingCommitments'] as const
type ParityCounts = Partial<Record<typeof PARITY_METRICS[number], number>>
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5

export function createUnifiedStorageShadowWriter(options: ShadowWriterOptions) {
  const { storage, agentId, now = Date.now, onError } = options
  const ownerIds = new Set(options.ownerUserIds?.map(id => id.trim()))
  const personMemory = createUnifiedPersonMemoryBridge(storage, options)
  const commitments = createUnifiedCommitmentBridge(storage, options)
  const configuredLimit = options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS
  const maxConsecutiveErrors = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
    ? configuredLimit : DEFAULT_MAX_CONSECUTIVE_ERRORS

  const counters = { mirrored: 0, skipped: 0, errors: 0 }
  let circuit = { open: false, consecutiveErrors: 0 }
  let pendingWrites: Promise<unknown> = Promise.resolve()

  function workingScope(scene: LegacyCommitmentTarget) {
    let trustDomain: TrustDomain = 'public'
    if (scene.kind === 'owner' || scene.kind === 'device') trustDomain = 'owner'
    if (scene.kind === 'private') {
      const peer = scene.peerId ?? scene.id
      const peerId = typeof peer === 'string' ? peer.trim() : Number.isSafeInteger(peer) && peer > 0 ? String(peer) : ''
      if (!peerId || /[\u0000-\u001f\u007f]/u.test(peerId)) {
        throw new Error('Invalid private peer ID')
      }
      if (ownerIds.has(peerId)) trustDomain = 'owner'
    }
    return toUnifiedScopeKeyFromLegacy({ agentId, trustDomain, sceneKind: scene.kind, sceneId: scene.id })
  }

  function reportError(op: string, error: unknown): void {
    try {
      void Promise.resolve(onError?.(op, error)).catch(() => undefined)
    } catch {
      // An observer failure must not affect the write result.
    }
  }

  function skip(skippedReason: string): ShadowMirrorResult {
    counters.skipped++
    return { mirrored: false, skippedReason }
  }

  async function mirror(op: string, write: () => Promise<string | void>): Promise<ShadowMirrorResult> {
    if (circuit.open) return skip('circuit_open')

    // Preserve call order for recalls and redactions that depend on earlier writes.
    const result = pendingWrites.then(async (): Promise<ShadowMirrorResult> => {
      const currentCircuit = circuit
      if (currentCircuit.open) return skip('circuit_open')
      try {
        const skippedReason = await write()
        currentCircuit.consecutiveErrors = 0
        if (skippedReason !== undefined) return skip(skippedReason)
        counters.mirrored++
        return { mirrored: true }
      } catch (error) {
        counters.errors++
        currentCircuit.consecutiveErrors++
        if (currentCircuit.consecutiveErrors >= maxConsecutiveErrors) currentCircuit.open = true
        reportError(op, error)
        return { mirrored: false, skippedReason: 'storage_error' }
      }
    })
    pendingWrites = result
    return result
  }

  return {
    mirrorWorkingMessage(input: WorkingMessageMirrorInput) {
      return mirror('mirrorWorkingMessage', async () => {
        const { scene, id, senderId, senderName, role, text, platformMessageId, replyToMessageId, createdAt } = input
        await storage.working.appendMessage({
          scope: workingScope(scene), senderId, senderName, role, text, createdAt: createdAt ?? now(),
          ...(id === undefined ? {} : { id }),
          ...(platformMessageId === undefined ? {} : { platformMessageId }),
          ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
        })
      })
    },
    mirrorMessageRecall(input: { scene: LegacyCommitmentTarget; platformMessageId: string; recalledAt?: number }) {
      return mirror('mirrorMessageRecall', async () => {
        const recalled = await storage.working.markRecalled(workingScope(input.scene), input.platformMessageId, input.recalledAt ?? now())
        if (!recalled) return 'message_missing_or_already_recalled'
      })
    },
    mirrorPersonFact(input: Omit<PersonMemoryDraft, 'identity'> & { id?: string; now?: number }) {
      return mirror('mirrorPersonFact', async () => {
        const result = await personMemory.saveFact({ ...input, now: input.now ?? now() })
        if (!result.saved) return result.reason
      })
    },
    mirrorUserRedaction(input: { subjectId: string; scene?: PersonMemoryScene; disable?: boolean; forget?: boolean; now?: number }) {
      return mirror('mirrorUserRedaction', async () => {
        const { subjectId, scene, disable, forget } = input
        if (disable !== true && forget !== true) return 'no_redaction_requested'
        const redaction = { subjectId, now: input.now ?? now() }
        if (disable === true) {
          if (scene === undefined) await personMemory.disableUserGlobally(redaction)
          else await personMemory.disableUserInScene({ ...redaction, scene })
        }
        if (forget === true) await personMemory.forgetUser(scene === undefined ? redaction : { ...redaction, scene })
      })
    },
    mirrorReminder(input: CommitmentMirrorInput & { readonly scheduleAt: number }) {
      return mirror('mirrorReminder', async () => {
        await commitments.createReminder({ ...input, now: input.now ?? now() })
      })
    },
    mirrorDelegatedNote(input: CommitmentMirrorInput & { readonly dueAt?: number }) {
      return mirror('mirrorDelegatedNote', async () => {
        await commitments.createDelegatedNote({ ...input, now: input.now ?? now() })
      })
    },
    getStats() {
      return { circuitOpen: circuit.open, consecutiveErrors: circuit.consecutiveErrors, counters: { ...counters } }
    },
    resetCircuit() {
      circuit = { open: false, consecutiveErrors: 0 }
    },
    async verifyParity(expected: ParityCounts) {
      const deltas: ParityCounts = {}
      let healthy = false
      try {
        const health = await storage.health()
        for (const metric of PARITY_METRICS) {
          const count = expected[metric]
          if (count !== undefined) deltas[metric] = health[metric] - count
        }
        healthy = health.ok && Object.values(deltas).every(delta => delta === 0)
      } catch (error) {
        reportError('verifyParity', error)
      }
      return { deltas, circuitOpen: circuit.open, counters: { ...counters }, healthy: healthy && !circuit.open }
    },
  }
}
