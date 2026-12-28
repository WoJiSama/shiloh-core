import type {
  QqApprovalCommand,
  QqGroupExtensionPolicy,
  QqKernelSettings,
  QqParticipationDecision,
} from '../../../../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import { agentChatCommandCatalog } from '../../runtime/domain/agentChatCommand.js'
import { detectAmbientGroupSignal, detectExplicitOtherTarget } from './qqGroupFloor.js'

export const DEFAULT_QQ_KERNEL_SETTINGS: QqKernelSettings = {
  enabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'lightweight_natural',
  groupCooldownMs: 45_000,
  wakeAliases: ['希洛', 'shiloh'],
  defaultGroupExtensions: ['qq-media-relay', 'qq-dice'],
  groupPolicies: [],
}

const hostAdminCommands = new Set([
  '检查', '更新', '强制更新', '状态',
  '希洛更新', '希洛强制更新', 'shiloh更新', 'shiloh强制更新', '对话插件更新', '对话插件强制更新',
  ...agentChatCommandCatalog.filter(command => command.module === '管理').flatMap(command => command.aliases),
])

export function isHostAdminCommand(text: string): boolean {
  const command = /^#(\S+)/u.exec(text.trim())?.[1]
  return command !== undefined && hostAdminCommands.has(command.toLowerCase())
}

export function parseQqApprovalCommand(text: string): QqApprovalCommand | null {
  const message = text.trim()
  if (/^(?:待审批|审批列表|\/approvals)$/u.test(message)) return { kind: 'list' }

  const approval = /^(?:批准|同意|通过|\/approve)(?:[ \t\u3000]+([A-Za-z0-9._:-]{1,128}))?$/u.exec(message)
  if (approval) {
    const [, commitmentId] = approval
    return commitmentId === undefined ? { kind: 'approve' } : { kind: 'approve', commitmentId }
  }

  // A colon directly after the command marks a reason when the ID is omitted.
  const rejection = /^(?:拒绝|驳回|\/reject)(?:[ \t\u3000]+([A-Za-z0-9._:-]{1,128})(?:[ \t\u3000]+(.+))?|[:：](.+))?$/u.exec(message)
  if (!rejection) return null
  const [, commitmentId, reasonWithId, reasonWithoutId] = rejection
  return {
    kind: 'reject',
    ...(commitmentId === undefined ? {} : { commitmentId }),
    reason: (reasonWithId ?? reasonWithoutId)?.trim() ?? 'rejected_by_owner_in_qq',
  }
}

const NATURAL_TRAILING_NOISE_RE = /[啦啊呀呢吧~～!！。.\s]+$/u
const EXPLICIT_NATURAL_APPROVE_RE = /^(?:批准(?:吧)?|同意(?:吧)?|通过(?:吧)?|执行(?:吧)?|弄吧|做吧|确认(?:执行)?|go ahead)[啦啊呀呢吧~～!！。.]*$/iu
const AMBIGUOUS_NATURAL_APPROVE_RE = /^(?:行|好的?|可以|嗯|ok|yes)[啦啊呀呢吧~～!！。.]*$/iu
const EXPLICIT_NATURAL_REJECT_RE = /^(?:别(?:做|弄|执行)?(?:了)?|不要(?:了)?|取消(?:吧)?|拒绝(?:吧)?|先别|不用了|cancel)[啦啊呀呢吧~～!！。.]*$/iu
const AMBIGUOUS_NATURAL_REJECT_RE = /^(?:算了|不行|no)[啦啊呀呢吧~～!！。.]*$/iu
const INDEXED_APPROVE_RE = /^(?:批准|同意|通过|执行|\/approve)[ \t\u3000#第]*(\d+)(?:个|项|号)?[啦啊呀呢吧~～!！。.]*$/iu
const INDEXED_REJECT_RE = /^(?:拒绝|驳回|取消|算了|\/reject)[ \t\u3000#第]*(\d+)(?:个|项|号)?(?:[ \t\u3000:：]+(.+))?$/iu

export function parseNaturalQqApproval(
  text: string,
  options: { readonly pendingIds: readonly string[]; readonly repliedToApprovalId?: string },
): QqApprovalCommand | null {
  const { pendingIds, repliedToApprovalId } = options
  if (pendingIds.length === 0) return null
  const message = text.trim()
  if (!message) return null

  const indexedApprove = INDEXED_APPROVE_RE.exec(message)
  if (indexedApprove) {
    const idx = Number.parseInt(indexedApprove[1] ?? '', 10)
    const targetId = idx >= 1 && idx <= pendingIds.length ? pendingIds[idx - 1] : undefined
    return targetId === undefined ? null : { kind: 'approve', commitmentId: targetId }
  }

  const indexedReject = INDEXED_REJECT_RE.exec(message)
  if (indexedReject) {
    const idx = Number.parseInt(indexedReject[1] ?? '', 10)
    const targetId = idx >= 1 && idx <= pendingIds.length ? pendingIds[idx - 1] : undefined
    if (targetId === undefined) return null
    const reason = indexedReject[2]?.trim()
    return {
      kind: 'reject',
      commitmentId: targetId,
      reason: reason && reason.length > 0 ? reason : 'rejected_by_owner_in_qq',
    }
  }

  const isQuotedApproval = repliedToApprovalId !== undefined && pendingIds.includes(repliedToApprovalId)
  const targetId = isQuotedApproval
    ? repliedToApprovalId
    : pendingIds.length === 1
      ? pendingIds[0]
      : undefined
  if (targetId === undefined) return null

  const coreLength = Array.from(message.replace(NATURAL_TRAILING_NOISE_RE, '')).length
  if (coreLength === 0) return null

  if (coreLength <= 14) {
    if (EXPLICIT_NATURAL_APPROVE_RE.test(message)) {
      return { kind: 'approve', commitmentId: targetId }
    }
    if (isQuotedApproval && AMBIGUOUS_NATURAL_APPROVE_RE.test(message)) {
      return { kind: 'approve', commitmentId: targetId }
    }
  }
  if (coreLength <= 18) {
    if (EXPLICIT_NATURAL_REJECT_RE.test(message)) {
      return { kind: 'reject', commitmentId: targetId, reason: 'rejected_by_owner_in_qq' }
    }
    if (isQuotedApproval && AMBIGUOUS_NATURAL_REJECT_RE.test(message)) {
      return { kind: 'reject', commitmentId: targetId, reason: 'rejected_by_owner_in_qq' }
    }
  }

  return null
}

export function resolveGroupPolicy(settings: QqKernelSettings, groupId: string): QqGroupExtensionPolicy {
  return settings.groupPolicies.find(policy => policy.groupId === groupId) ?? {
    groupId,
    enabled: settings.groupChatEnabled,
    participationMode: settings.defaultGroupParticipation,
    cooldownMs: settings.groupCooldownMs,
    enabledExtensions: settings.defaultGroupExtensions,
    disabledExtensions: [],
  }
}

function matchWakeAlias(text: string, wakeAliases: readonly string[]) {
  const explicitAt = /^[@＠]\s*/u.test(text)
  const addressedText = text.replace(/^[@＠]\s*/u, '').toLowerCase().replace(/https?:\/\/[^\s，。！？、]+/gu, ' ')
  let candidateAlias: string | undefined
  for (const value of wakeAliases) {
    const alias = value.trim().toLowerCase()
    if (!alias) continue
    // Allow Chinese names next to the message, but keep Latin names out of longer words.
    const left = /^[\p{Script=Latin}\p{N}]/u.test(alias)
    const right = /[\p{Script=Latin}\p{N}]$/u.test(alias)
    for (let at = addressedText.indexOf(alias); at >= 0; at = addressedText.indexOf(alias, at + 1)) {
      if (left && /[\p{Script=Latin}\p{N}_]$/u.test(addressedText.slice(0, at))) continue
      if (right && /^[\p{Script=Latin}\p{N}_]/u.test(addressedText.slice(at + alias.length))) continue
      if (at === 0) return { direct: true, explicitAt, alias: value.trim() } as const
      candidateAlias ??= value.trim()
      break
    }
  }
  return { direct: false, explicitAt, candidateAlias } as const
}

export function evaluateQqParticipation(input: {
  conversationKind: 'private' | 'group'
  conversationId: string
  senderId: string
  ownerUserId: string
  text: string
  mentionedBot?: boolean
  repliedToBot?: boolean
  mentionedUserIds?: readonly string[]
  replyToMessageId?: string
  recentSpeakers?: readonly { readonly senderId: string; readonly senderName: string }[]
  botAccountId?: string
  hasImage?: boolean
  settings: QqKernelSettings
  lastGroupReplyAt?: number
  now: number
}): QqParticipationDecision {
  const { settings } = input
  const trustDomain = input.conversationKind === 'private' && input.senderId === input.ownerUserId ? 'owner' : 'public'
  const skip = (reason: string): QqParticipationDecision => ({ participate: false, directlyAddressed: false, reason, trustDomain })
  const addressed = (reason: string): QqParticipationDecision => ({ participate: true, directlyAddressed: true, reason, trustDomain })

  if (isHostAdminCommand(input.text)) return { ...skip('host_admin_command'), bypassToHostAdmin: true }
  if (!settings.enabled) return skip('qq_kernel_disabled')

  if (input.conversationKind === 'private') {
    if (trustDomain === 'public') return addressed('public_private_direct')
    return settings.ownerPrivateEnabled ? addressed('owner_private_direct') : skip('owner_private_disabled')
  }

  const groupPolicy = resolveGroupPolicy(settings, input.conversationId)
  if (!settings.groupChatEnabled || !groupPolicy.enabled) return skip('group_disabled')

  const message = input.text.trim()
  if (input.mentionedBot === true || input.repliedToBot === true) {
    return addressed('group_addressed')
  }
  const match = matchWakeAlias(message, settings.wakeAliases)
  const otherTarget = detectExplicitOtherTarget({
    text: message,
    senderId: input.senderId,
    ...(input.botAccountId === undefined ? {} : { botAccountId: input.botAccountId }),
    ...(input.mentionedBot === undefined ? {} : { mentionedBot: input.mentionedBot }),
    ...(input.mentionedUserIds === undefined ? {} : { mentionedUserIds: input.mentionedUserIds }),
    ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
    ...(input.repliedToBot === undefined ? {} : { repliedToBot: input.repliedToBot }),
    ...(input.recentSpeakers === undefined ? {} : { recentSpeakers: input.recentSpeakers }),
    wakeAliases: settings.wakeAliases,
  })
  if (match.direct) {
    if (
      otherTarget.directedElsewhere &&
      (otherTarget.reason === 'mentions_other_member' ||
        (!match.explicitAt && otherTarget.reason === 'replies_to_other_member'))
    ) {
      return { ...skip('group_alias_pending'), candidateAlias: match.alias }
    }
    return addressed('group_addressed')
  }
  if (match.candidateAlias) return { ...skip('group_alias_pending'), candidateAlias: match.candidateAlias }
  if (groupPolicy.participationMode === 'addressed_only') return skip('group_addressed_only_ambient')
  if (otherTarget.directedElsewhere) return skip('group_directed_elsewhere')

  const cooldownMs = groupPolicy.cooldownMs ?? settings.groupCooldownMs
  if (input.lastGroupReplyAt !== undefined && input.now - input.lastGroupReplyAt < cooldownMs) return skip('group_cooldown')

  const signal = detectAmbientGroupSignal({
    text: message,
    ...(input.hasImage === undefined ? {} : { hasImage: input.hasImage }),
  })
  if (signal === 'help_or_question') {
    return { participate: true, directlyAddressed: false, reason: 'group_ambient_relevant', trustDomain }
  }
  if (signal === 'social_moment') {
    return {
      participate: true,
      directlyAddressed: false,
      reason: 'group_ambient_social',
      ambientSignal: 'social_moment',
      trustDomain,
    }
  }
  return skip('group_ambient_not_relevant')
}
