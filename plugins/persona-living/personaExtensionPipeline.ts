import type {
  PersonaExtension,
  PersonaExtensionAuditItem,
  PersonaExtensionContext,
  PersonaExtensionPipeline,
  PersonaPromptContribution,
} from '../../packages/plugin-sdk/contracts/personaExtension.js'
import { assemblePersonaContributions, shouldAllowPersonaExtension } from './modules/persona/domain/personaArbiter.js'

async function collectWithTimeout(
  extension: PersonaExtension,
  context: PersonaExtensionContext,
  timeoutMs: number,
): Promise<PersonaPromptContribution | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const collection = Promise.resolve().then(() => extension.collectPrompt(context))
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Persona extension timed out after ${timeoutMs} ms`)), timeoutMs)
    })
    return await Promise.race([collection, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function createPersonaExtensionPipeline(options: {
  initialExtensions?: readonly PersonaExtension[]
  maxTotalChars?: number
  extensionTimeoutMs?: number
} = {}): PersonaExtensionPipeline {
  const extensions = new Map<string, PersonaExtension>()
  const timeoutMs = options.extensionTimeoutMs ?? 1_000

  function register(extension: PersonaExtension): void {
    if (typeof extension.id !== 'string' || !extension.id.trim()) throw new Error('Persona extension id must be non-empty')
    if (extensions.has(extension.id)) throw new Error(`Duplicate persona extension id: ${extension.id}`)
    extensions.set(extension.id, extension)
  }

  function listExtensions(): readonly PersonaExtension[] {
    const ordered = [...extensions.values()].sort((first, second) => {
      const priorityDifference = (first.priority ?? 100) - (second.priority ?? 100)
      if (priorityDifference) return priorityDifference
      if (first.id === second.id) return 0
      return first.id < second.id ? -1 : 1
    })
    return Object.freeze(ordered)
  }

  for (const extension of options.initialExtensions ?? []) register(extension)

  return {
    register,
    unregister: id => extensions.delete(id),
    listExtensions,
    async compose(context) {
      const decisions = listExtensions().map(extension => ({ extension, decision: shouldAllowPersonaExtension(extension, context) }))
      const collected = await Promise.all(decisions.map(async ({ extension, decision }): Promise<PersonaPromptContribution | PersonaExtensionAuditItem> => {
        const { id: extensionId, kind } = extension
        if (!decision.allowed) return { extensionId, kind, outcome: decision.outcome, reason: decision.reason }
        try {
          const contribution = await collectWithTimeout(extension, context, timeoutMs)
          if (!contribution || !contribution.content.trim()) return { extensionId, kind, outcome: 'empty' }
          return { extensionId, kind, priority: contribution.priority, content: contribution.content }
        } catch (error) {
          const reason = error instanceof Error ? error.message : 'collect_prompt_failed'
          return { extensionId, kind, outcome: 'failed', reason }
        }
      }))

      const contributions = collected.filter((item): item is PersonaPromptContribution => !('outcome' in item))
      const { promptBlock, applied, trimmedIds } = assemblePersonaContributions(contributions, options)
      const trimmed = new Set(trimmedIds)
      const audit = collected.map((item): PersonaExtensionAuditItem => {
        if ('outcome' in item) return item
        const { extensionId, kind } = item
        return { extensionId, kind, outcome: trimmed.has(extensionId) ? 'budget_trimmed' : 'applied' }
      })
      const suppressedIds = audit
        .filter(item => item.outcome === 'suppressed_task_first' || item.outcome === 'suppressed_scope')
        .map(item => item.extensionId)
      return { promptBlock, applied, suppressedIds, audit }
    },
  }
}
