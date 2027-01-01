/**
 * Platform-neutral unified persona prompt projection for AgentKernel.
 *
 * Ensures the bound persona (identity, relationship/call-names, tone, speech style,
 * boundaries, notes, reactions, samples, blacklist) stays 100% consistent across
 * Web, QQ private, QQ group, and cross-device/desktop-pet turns — including task-first
 * tool execution turns — without injecting hardcoded "主人" labels.
 */
import type { VibeFeedbackSample } from '../../../../../packages/plugin-sdk/contracts/livingMemory.js'
import type { TrustDomain, UnifiedScopeKey } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { buildPersonaStyleOverride, renderPersonaTemplate, type PersonaText } from '../../../../../packages/plugin-sdk/modules/conversation/domain/personaSource.js'

export interface KernelPersonaPromptInput {
  readonly persona?: PersonaText | null
  readonly systemContent?: string
  readonly trustDomain: TrustDomain
  readonly scopeKind: UnifiedScopeKey['scopeKind']
  readonly platform: string
  readonly taskFirst: boolean
}

export function selectKernelVibeSamples(samples: readonly VibeFeedbackSample[], input: {
  readonly agentId: string
  readonly personaId?: string
  readonly scopeKind: UnifiedScopeKey['scopeKind']
  readonly trustDomain: TrustDomain
  readonly scenarioTag?: string
}): VibeFeedbackSample[] {
  const personaId = input.personaId ?? 'default'
  const scenario = input.scenarioTag?.normalize('NFKC').trim().toLowerCase()
  const relevant = (tag: string) => {
    const normalized = tag.normalize('NFKC').trim().toLowerCase()
    return Boolean(scenario && normalized && (scenario.includes(normalized) || normalized.includes(scenario)))
  }
  const rank = (sample: VibeFeedbackSample) =>
    Number(sample.personaId === personaId) * 16
    + Number(sample.scopeKind === input.scopeKind) * 8
    + Number(relevant(sample.scenarioTag)) * 4
    + Number(!sample.sourceMessageId)

  return samples.filter(sample => sample.enabled && sample.agentId === input.agentId
    && (sample.personaId === 'default' || sample.personaId === personaId)
    && (!sample.sourceMessageId || (sample.scopeKind === 'owner' && input.trustDomain === 'owner'))
    && (sample.scopeKind !== 'owner' || input.trustDomain === 'owner')
    && (sample.scopeKind === 'any' || sample.scopeKind === input.scopeKind
      || (sample.scopeKind === 'owner' && input.trustDomain === 'owner' && input.scopeKind !== 'group' && input.scopeKind !== 'channel')))
    .sort((left, right) => rank(right) - rank(left))
    .slice(0, 6)
}

export function formatKernelVibeSamples(samples: readonly VibeFeedbackSample[]): string[] {
  const inline = (text: string, limit: number) => text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu, ' ').trim().slice(0, limit)
  return samples.slice(0, 6).map(sample => {
    const preferred = inline(sample.preferredExample, 160)
    const bad = inline(sample.badExample, 160)
    const note = inline(sample.note, 80)
    const example = bad ? `不要说「${bad}」，更适合「${preferred}」` : `可以说「${preferred}」`
    return note ? `${example}（${note}）` : example
  })
}

function hasConfiguredPersonaContent(persona: PersonaText | null | undefined): boolean {
  if (!persona || typeof persona !== 'object') return false
  return Boolean(
    String(persona.identity ?? '').trim()
    || String(persona.tone ?? '').trim()
    || String(persona.notes ?? '').trim()
    || (Array.isArray(persona.speechStyle) && persona.speechStyle.length > 0)
    || (Array.isArray(persona.preferences) && persona.preferences.length > 0)
    || (Array.isArray(persona.boundaries) && persona.boundaries.length > 0)
    || (Array.isArray(persona.reactions) && persona.reactions.length > 0)
    || (Array.isArray(persona.samples) && persona.samples.length > 0),
  )
}

/**
 * Safely extract the owner's string account ID from host `masters` config entries,
 * which may be structured `PlatformAccountRef` objects (`{ id: '925640859' }`) or raw strings.
 */
export function resolveOwnerAccountId(masters: readonly unknown[] | undefined, fallback = 'owner'): string {
  if (!Array.isArray(masters)) return fallback
  for (const item of masters) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed && trimmed !== '[object Object]') return trimmed
    } else if (item && typeof item === 'object' && 'id' in item) {
      const rawId = (item as { id?: unknown }).id
      if (typeof rawId === 'string' || typeof rawId === 'number') {
        const trimmed = String(rawId).trim()
        if (trimmed && trimmed !== '[object Object]') return trimmed
      }
    }
  }
  return fallback
}

function sanitizeInlineLabel(value: string, maxLength: number): string {
  return value.replace(/[\r\n\t\u0000-\u001f\u007f[\]]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

/**
 * Prefix multi-party group messages with verified speaker identity so the model
 * knows exactly who is speaking (and whether the speaker matches the verified owner ID).
 */
export function formatKernelGroupUserMessage(input: {
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly ownerUserId?: string
  readonly compact?: boolean
}): string {
  const senderId = sanitizeInlineLabel(input.senderId || 'unknown', 64) || 'unknown'
  const senderName = sanitizeInlineLabel(input.senderName || senderId, 64) || senderId
  const isVerifiedOwner = Boolean(input.ownerUserId && input.ownerUserId !== '[object Object]' && senderId === input.ownerUserId)
  if (input.compact) {
    return `[${senderName}${isVerifiedOwner ? '·本人' : ''}] ${input.text}`
  }
  const identityNote = isVerifiedOwner ? '，已核验为本人' : ''
  return `[${senderName} (ID:${senderId}${identityNote})] ${input.text}`
}

/**
 * Compose the unified base system prompt for a turn using the resolved persona binding.
 * Guarantees the bound persona remains active across casual chat AND task execution.
 */
export function buildKernelPersonaSystemPrompt(input: KernelPersonaPromptInput): string {
  const sections: string[] = []

  if (input.persona && hasConfiguredPersonaContent(input.persona)) {
    sections.push(buildPersonaStyleOverride(input.persona))
    const renderedSystem = input.systemContent ? renderPersonaTemplate(input.systemContent, input.persona).trim() : ''
    if (renderedSystem) sections.push(renderedSystem)
  } else {
    const fallbackName = String(input.persona?.name ?? 'Hespera').trim() || 'Hespera'
    sections.push(`你是${fallbackName}，保持自然、真诚、简洁、可靠的交流风格。`)
  }

  if (input.trustDomain === 'owner') {
    const channelLabel = input.scopeKind === 'device'
      ? '跨设备终端'
      : input.platform === 'qq'
        ? 'QQ 私聊'
        : 'Web 控制台'
    sections.push([
      `现在在${channelLabel}，对面就是已核验为本人的熟人。`,
      '不管闲聊还是做事，都按上面设定的人设、关系和称呼自然相处，绝不要擅自改口喊「主人」或端着客服腔。',
      '交办具体任务或查设备时干脆利落，先做事说清结果；L2 高危设备操作等对方明确点头再动。',
    ].join('\n'))
  } else if (input.scopeKind === 'group') {
    sections.push([
      '现在在公开群聊，每条消息前的 [名片 (ID:xxx)] 标明了说话人。',
      '看到「已核验为本人」就按人设里对应的关系自然称呼，绝不要喊「主人」或机械客服称呼。',
      '保持自己一贯的性格和语气；同时守好隐私边界，绝不在公开群聊中泄露私域记忆或操作私域设备。',
    ].join('\n'))
  } else {
    sections.push([
      '现在在公开私聊，保持自己一贯的人设与语气；绝不泄露私域记忆，也不操作私域设备。',
    ].join('\n'))
  }

  return sections.join('\n\n')
}
