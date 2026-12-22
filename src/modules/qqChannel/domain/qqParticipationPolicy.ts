import type {
  QqApprovalCommand,
  QqGroupExtensionPolicy,
  QqKernelSettings,
  QqParticipationDecision,
} from '../../../contracts/qqKernelChannel.js'
import { agentChatCommandCatalog } from '../../runtime/domain/agentChatCommand.js'

export const DEFAULT_QQ_KERNEL_SETTINGS: QqKernelSettings = {
  enabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  retireLegacyPersonaLoop: true,
  defaultGroupParticipation: 'addressed_only',
  groupCooldownMs: 15_000,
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
      if (at === 0) return { direct: true } as const
      candidateAlias ??= value.trim()
      break
    }
  }
  return { direct: false, candidateAlias } as const
}

export function evaluateQqParticipation(input: {
  conversationKind: 'private' | 'group'
  conversationId: string
  senderId: string
  ownerUserId: string
  text: string
  mentionedBot?: boolean
  repliedToBot?: boolean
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
  if (match.direct) return addressed('group_addressed')
  if (match.candidateAlias) return { ...skip('group_alias_pending'), candidateAlias: match.candidateAlias }
  if (groupPolicy.participationMode === 'addressed_only') return skip('group_addressed_only_ambient')

  const cooldownMs = groupPolicy.cooldownMs ?? settings.groupCooldownMs
  if (input.lastGroupReplyAt !== undefined && input.now - input.lastGroupReplyAt < cooldownMs) return skip('group_cooldown')
  const hasHelpCue = /报错|出错|崩溃|怎么弄|如何解决|有人知道|谁知道|求推荐|教程|攻略|https?:\/\//iu.test(message)
  const hasQuestionCue = message.length >= 6 && /[?？]|怎么|为什么|帮我|推荐|查一下|请问/u.test(message)
  if (!hasHelpCue && !hasQuestionCue) return skip('group_ambient_not_relevant')

  return { participate: true, directlyAddressed: false, reason: 'group_ambient_relevant', trustDomain }
}
