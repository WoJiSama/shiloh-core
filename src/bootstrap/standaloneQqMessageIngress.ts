import type { ConversationAddress } from '../contracts/agentBinding.js'
import type { KernelMessageAttachment } from '../contracts/agentKernel.js'
import type { PlatformConnectionAdapter, PlatformConversationEvent } from '../contracts/platformConnection.js'
import type { IncomingMessage } from '../contracts/platformMessage.js'
import type { QqKernelRouterPort, QqKernelSettings } from '../contracts/qqKernelChannel.js'
import { evaluateLegacyConversationBypass } from '../modules/conversation/domain/legacyPersonaRetirement.js'
import { personMemoryCommand } from '../modules/memory/domain/personMemoryCommands.js'
import { isHostAdminCommand, resolveGroupPolicy } from '../modules/qqChannel/domain/qqParticipationPolicy.js'

export function isQqKernelConversation(target: ConversationAddress, senderId: string | undefined,
  settings: QqKernelSettings, ownerId?: string): boolean {
  if (target.kind !== 'private' && target.kind !== 'group') return false
  return evaluateLegacyConversationBypass({
    platform: target.account.platform,
    qqKernelEnabled: settings.enabled,
    ownerPrivateEnabled: settings.ownerPrivateEnabled,
    groupChatEnabled: settings.groupChatEnabled,
    conversationKind: target.kind,
    isOwner: ownerId !== undefined && (senderId ?? target.id) === ownerId,
    isHostAdminCommand: false,
  }).routeToAgentKernel && (target.kind !== 'group' || resolveGroupPolicy(settings, target.id).enabled)
}

type MessageEvent = Extract<PlatformConversationEvent, { kind: 'message' }>

export async function routeStandaloneQqMessage(event: MessageEvent, options: {
  readonly adapter: Pick<PlatformConnectionAdapter, 'id' | 'account'>
  readonly settings: QqKernelSettings
  readonly ownerId: string | undefined
  readonly router: Pick<QqKernelRouterPort, 'handleIncomingMessage'> | undefined
  readonly signal: AbortSignal
  accept(event: MessageEvent): Promise<void>
  isExclusiveDeterministicCommand(message: IncomingMessage): boolean
  allowsKernelIncoming(message: IncomingMessage): boolean
  handleGovernance(message: IncomingMessage, isOwner: boolean): Promise<boolean>
  allowsSecretText(text: string): boolean
  sendReply(text: string): Promise<void>
  mirrorOwnerMessage(): void
}): Promise<void> {
  const { message } = event
  if (personMemoryCommand(message)?.standalone) return options.accept(event)

  const { conversation, sender, quote } = message, { kind, id } = conversation
  const { adapter, router, ownerId } = options
  const isOwner = ownerId !== undefined && sender.id === ownerId
  if (kind === 'group' && await options.handleGovernance(message, isOwner)) return
  if (!router || (kind !== 'private' && kind !== 'group') || isHostAdminCommand(message.text) ||
      !isQqKernelConversation(conversation, sender.id, options.settings, ownerId)) {
    if (isOwner && kind === 'private') options.mirrorOwnerMessage()
    return options.accept(event)
  }
  if (options.isExclusiveDeterministicCommand(message)) return options.accept(event)

  await options.accept(event)
  if (!options.allowsKernelIncoming(message)) return

  const attachments: KernelMessageAttachment[] = []
  for (const part of message.parts) {
    if ((part.kind === 'image' || part.kind === 'audio' || part.kind === 'video' || part.kind === 'file') && part.resource?.kind === 'url') {
      attachments.push({ kind: part.kind, url: part.resource.value, ...(part.name ? { name: part.name } : {}) })
    }
  }
  const replyToMessageId = quote?.messageId
  const quoteText = quote?.text?.trim()
  const quotedText = quoteText && options.allowsSecretText(quoteText) ? quoteText.slice(0, 500) : ''
  const replyAuthorId = quote?.author?.id && options.allowsSecretText(quote.author.id) ? quote.author.id : undefined
  const outcome = await router.handleIncomingMessage({
    conversationKind: kind,
    conversationId: id,
    connectionId: adapter.id,
    accountId: adapter.account.id,
    senderId: sender.id,
    senderName: message.senderName ?? sender.id,
    text: message.text,
    ...(attachments.length ? { attachments } : {}),
    mentionedBot: message.directedToAccount || message.mentions.some(user => user.id === adapter.account.id),
    mentionedUserIds: message.mentions.map(user => user.id),
    repliedToBot: quote?.author?.id === adapter.account.id,
    ...(message.messageId ? { platformMessageId: message.messageId } : {}),
    ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
    ...(quotedText || replyAuthorId ? { quotedMessage: {
      ...(replyToMessageId === undefined ? {} : { messageId: replyToMessageId }),
      ...(replyAuthorId === undefined ? {} : { senderId: replyAuthorId }),
      ...(quotedText && quote?.authorName && options.allowsSecretText(quote.authorName) ? { senderName: quote.authorName } : {}),
      text: quotedText,
    } } : {}),
    occurredAt: message.occurredAt,
    signal: options.signal,
    sendReply: options.sendReply,
  })
  if (!outcome.handled && isOwner && kind === 'private') options.mirrorOwnerMessage()
}
