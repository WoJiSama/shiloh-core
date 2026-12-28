import type {
  PersonaExtension,
  PersonaExtensionContext,
  PersonaPromptContribution,
} from '../../../../../packages/plugin-sdk/contracts/personaExtension.js'

export function shouldAllowPersonaExtension(
  extension: Pick<PersonaExtension, 'id' | 'kind' | 'allowedDuringTaskFirst' | 'allowedPlatforms' | 'allowedTrustDomains'>,
  context: PersonaExtensionContext,
): { allowed: true } | { allowed: false; outcome: 'suppressed_task_first' | 'suppressed_scope'; reason: string } {
  if (context.taskFirst === true && extension.allowedDuringTaskFirst !== true) {
    return { allowed: false, outcome: 'suppressed_task_first', reason: 'task_first_iron_rule' }
  }
  if (extension.allowedPlatforms?.length && !extension.allowedPlatforms.includes(context.platform)) {
    return { allowed: false, outcome: 'suppressed_scope', reason: `platform_not_allowed:${context.platform}` }
  }
  if (extension.allowedTrustDomains?.length && !extension.allowedTrustDomains.includes(context.trustDomain)) {
    return { allowed: false, outcome: 'suppressed_scope', reason: `trust_domain_not_allowed:${context.trustDomain}` }
  }
  return { allowed: true }
}

export function assemblePersonaContributions(
  contributions: readonly PersonaPromptContribution[],
  options: { maxTotalChars?: number } = {},
): { promptBlock: string; applied: PersonaPromptContribution[]; trimmedIds: string[] } {
  const ordered = [...contributions].sort((first, second) => {
    const priorityDifference = first.priority - second.priority
    if (priorityDifference) return priorityDifference
    if (first.extensionId === second.extensionId) return 0
    return first.extensionId < second.extensionId ? -1 : 1
  })
  const maxTotalChars = options.maxTotalChars ?? 2_400
  const separator = '\n\n'
  const applied: PersonaPromptContribution[] = []
  const trimmedIds: string[] = []
  let totalChars = 0

  for (const contribution of ordered) {
    const content = contribution.content.trim()
    if (!content) continue
    const nextTotalChars = totalChars + (applied.length ? separator.length : 0) + content.length
    if (nextTotalChars <= maxTotalChars) {
      applied.push({ ...contribution, content })
      totalChars = nextTotalChars
    } else {
      trimmedIds.push(contribution.extensionId)
    }
  }

  return { promptBlock: applied.map(item => item.content).join(separator), applied, trimmedIds }
}
