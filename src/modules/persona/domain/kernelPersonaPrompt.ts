/**
 * Platform-neutral unified persona prompt projection for AgentKernel.
 *
 * Ensures the bound persona (identity, relationship/call-names, tone, speech style,
 * boundaries, notes, reactions, samples, blacklist) stays 100% consistent across
 * Web, QQ private, QQ group, and cross-device/desktop-pet turns — including task-first
 * tool execution turns — without injecting hardcoded "主人" labels.
 */
import type { TrustDomain, UnifiedScopeKey } from '../../../contracts/unifiedStorage.js'
import { buildPersonaStyleOverride, renderPersonaTemplate, type PersonaText } from '../../conversation/domain/personaSource.js'

export interface KernelPersonaPromptInput {
  readonly persona?: PersonaText | null
  readonly systemContent?: string
  readonly trustDomain: TrustDomain
  readonly scopeKind: UnifiedScopeKey['scopeKind']
  readonly platform: string
  readonly taskFirst: boolean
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
}): string {
  const senderId = sanitizeInlineLabel(input.senderId || 'unknown', 64) || 'unknown'
  const senderName = sanitizeInlineLabel(input.senderName || senderId, 64) || senderId
  const isVerifiedOwner = Boolean(input.ownerUserId && input.ownerUserId !== '[object Object]' && senderId === input.ownerUserId)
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
    const fallbackName = String(input.persona?.name ?? '希洛').trim() || '希洛'
    sections.push(`你是${fallbackName}，保持自然、真诚、简洁、可靠的交流风格。`)
  }

  if (input.trustDomain === 'owner') {
    const channelLabel = input.scopeKind === 'device'
      ? '跨设备终端'
      : input.platform === 'qq'
        ? 'QQ 私域直连'
        : 'Web 控制台'
    sections.push([
      '【运行能力与一致人格要求】',
      `当前会话位于${channelLabel}，对话对象为已核验身份的本人。`,
      '无论闲聊、查资料还是执行工具/设备任务，都必须始终保持上面绑定人设的身份、称呼关系与说话风格（绝不要擅自改口喊「主人」或套用机械客服腔）。',
      '收到明确任务、查询或操控设备请求时，保持你的人设身份与称呼，收起多余铺垫，直接准确地调用工具并把结果说清楚。',
      '你可以使用内置工具查询时间、读写长期记忆、安排定时/周期提醒、搜索资料并操控已配对设备；涉及 L2 高危设备操作前务必等待对方明确确认。',
    ].join('\n'))
  } else if (input.scopeKind === 'group') {
    sections.push([
      '【公开群聊上下文与隔离规则】',
      '当前会话为公开群聊。每条用户消息前带有 [名片 (ID:xxx)] 发言人标识，请严格据此分辨是谁在说话。',
      '若发言人标识包含「已核验为本人」，请按你人设设定中对应的关系和称呼自然称呼对方（例如设定中的称呼），绝不要喊「主人」或机械客服称呼。',
      '无论群里闲聊还是帮忙处理请求，都始终保持当前绑定人设的身份与语气；同时严守隔离边界，绝不在公开群聊中泄露私域记忆或执行私域设备操控。',
    ].join('\n'))
  } else {
    sections.push([
      '【公开私聊隔离规则】',
      '当前为公开域私聊，始终保持当前绑定人设的身份与语气；绝不泄露私域记忆，也不开放私域设备操控。',
    ].join('\n'))
  }

  return sections.join('\n\n')
}
