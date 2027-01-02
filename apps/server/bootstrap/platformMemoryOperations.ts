import { createButlerMemoryConsolidator } from '../../../packages/core/butler/memory/infrastructure/butlerMemoryConsolidator.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { UnifiedStoragePort } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import type { ButlerMemoryConsolidationSettings, UnifiedEmbeddingPort } from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { PlatformAuthority } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { openPlatformModels } from './platformModels.js'

type Models = Awaited<ReturnType<typeof openPlatformModels>>

/** The platform account pool is the only egress path for both manual and automatic work. */
export function platformMemoryOperations(input: {
  storage: UnifiedStoragePort
  auth: PlatformAuthority
  actor: AuthorizationContext
  models: Models
  settings: () => ButlerMemoryConsolidationSettings
  ensureCurrent(): void
}) {
  const { auth, actor, models } = input
  const { agentId, ownerUserId } = actor
  async function authorize() {
    input.ensureCurrent()
    await auth.authorize(actor, 'execute', { kind: 'agent', id: agentId })
    input.ensureCurrent()
  }
  const embeddingPort: UnifiedEmbeddingPort = {
    get configured() { return models.ownerEmbeddingConfigured },
    async embed(text, options) {
      if (!models.ownerEmbeddingConfigured || !models.allowsText(text)) return null
      await authorize()
      const result = await models.ownerQueryEmbedding(text, options?.signal ?? actor.signal, 'memory')
      input.ensureCurrent()
      return result ? { vector: result.queryEmbedding, model: result.embeddingModel } : null
    },
  }
  const consolidator = createButlerMemoryConsolidator({
    storage: input.storage, agentId, ownerUserId, scopedOwner: true, personaLiving: false, embeddingPort,
    getSettings: input.settings, allowsText: models.allowsText,
    allowSession: scope => scope.trustDomain === 'owner' && scope.agentId === agentId && scope.ownerUserId === ownerUserId &&
      scope.scopeKind === 'owner' && /^(?:web|work|work-hash):/u.test(scope.scopeId),
    retentionPolicy: { maxActiveEntriesPerScope: 500, archiveAfterMs: 90 * 86400000, purgeArchivedAfterMs: 30 * 86400000 },
    modelProvider: {
      async *streamCompletion(request, options) {
        await authorize()
        const [instruction, transcript] = request.messages
        if (!instruction?.content || !transcript?.content || instruction.role !== 'system' || transcript.role !== 'user') return
        const text = await models.chat(transcript.content, options?.signal ?? actor.signal,
          [{ role: 'system', content: instruction.content }])
        input.ensureCurrent()
        yield { type: 'text_delta', delta: text }
      },
    },
  })
  return { embeddingPort, consolidator, authorize }
}
