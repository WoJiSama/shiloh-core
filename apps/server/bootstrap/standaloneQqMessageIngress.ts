import sharp from 'sharp'
import type { ConversationAddress, PlatformUserRef } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { KernelMessageAttachment } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { MessageImage, PlatformConnectionAdapter, PlatformConversationEvent, PlatformNudgeEvent } from '../../../packages/plugin-sdk/contracts/platformConnection.js'
import type { IncomingMessage } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import { MAX_QQ_TURN_IMAGES, type QqIncomingTurnInput, type QqKernelRouterPort, type QqKernelSettings, type QqReplyDeliveryReceipt } from '../../../packages/plugin-sdk/contracts/qqKernelChannel.js'
import { evaluateLegacyConversationBypass } from '../modules/conversation/domain/legacyPersonaRetirement.js'
import { isEphemeralQqImageUrl } from '../../../packages/plugin-sdk/modules/kernel/domain/attachmentMetadata.js'
import { personMemoryCommand } from '../../../plugins/channel-qq/modules/memory/domain/personMemoryCommands.js'
import { isHostAdminCommand, resolveGroupPolicy } from '../../../plugins/channel-qq/modules/qqChannel/domain/qqParticipationPolicy.js'
import { conversationAddressKey, isPlatformAccount, platformAccountKey, samePlatformNamespace } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'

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

interface QqMessageIngressOptions {
  readonly adapter: Pick<PlatformConnectionAdapter, 'id' | 'account' | 'readMessageImages'>
  readonly settings: QqKernelSettings
  readonly ownerId: string | undefined
  readonly router: Pick<QqKernelRouterPort, 'handleIncomingMessage'> | undefined
  readonly signal: AbortSignal
  readonly binding?: QqIncomingTurnInput['binding']
  readonly deferMessageWork?: (work: (signal: AbortSignal) => Promise<void>, options?: { readonly concurrentInConversation?: boolean }) => void
  accept(event: MessageEvent): Promise<void>
  isExclusiveDeterministicCommand(message: IncomingMessage): boolean
  allowsKernelIncoming(message: IncomingMessage): boolean
  ensureKernelIncoming?(message: IncomingMessage): Promise<void>
  allowsImageSource?(request: IncomingMessage, source: IncomingMessage): Promise<boolean>
  handleGovernance(message: IncomingMessage, isOwner: boolean): Promise<boolean>
  allowsSecretText(text: string): boolean
  allowsOutputText?(text: string): boolean
  sendReply(text: string, signal: AbortSignal, options?: { readonly replyToMessageId?: string }): Promise<QqReplyDeliveryReceipt | void>
  sendReaction?(messageId: string, emojiId: string, signal: AbortSignal): Promise<boolean | void>
  sendPoke?(userId: string, signal: AbortSignal): Promise<boolean | void>
  sendSticker?(cue: string, signal: AbortSignal): Promise<boolean | void>
  mirrorOwnerMessage(): void
}

export interface QqNudgeIngressOptions {
  readonly adapter: Pick<PlatformConnectionAdapter, 'id' | 'account'>
  readonly settings: QqKernelSettings
  readonly ownerId: string | undefined
  readonly router: Pick<QqKernelRouterPort, 'handleIncomingNudge'> | undefined
  readonly signal: AbortSignal
  readonly binding?: QqIncomingTurnInput['binding']
  allowsKernelNudge(event: PlatformNudgeEvent): boolean
  ensureKernelNudge?(event: PlatformNudgeEvent): Promise<void>
  allowsOutputText?(text: string): boolean
  sendReply(text: string, signal: AbortSignal, options?: { readonly replyToMessageId?: string }): Promise<QqReplyDeliveryReceipt | void>
  sendPoke?(userId: string, signal: AbortSignal): Promise<boolean | void>
}

async function inlineImage({ mime, base64 }: MessageImage): Promise<KernelMessageAttachment | undefined> {
  if (!base64) return undefined
  if (mime === 'image/jpeg' || mime === 'image/png' || mime === 'image/webp') return { kind: 'image', mime, base64 }
  if (mime !== 'image/gif') return undefined
  try {
    const png = await sharp(Buffer.from(base64, 'base64'), { pages: 1, limitInputPixels: 16_000_000 })
      .png().timeout({ seconds: 2 }).toBuffer()
    if (png.length <= 2 * 1024 * 1024) return { kind: 'image', mime: 'image/png', base64: png.toString('base64') }
  } catch { /* Unreadable images are optional context. */ }
}

function turnImageLoader(message: IncomingMessage, options: QqMessageIngressOptions): QqIncomingTurnInput['loadTurnImages'] {
  const { adapter, allowsImageSource, allowsSecretText } = options
  const { conversation, messageId, sender, occurredAt, quote } = message
  const readImages = adapter.readMessageImages?.bind(adapter)
  if (!readImages || !allowsImageSource || !messageId) return undefined

  const sources: { id: string; author?: PlatformUserRef | undefined; at?: number }[] = []
  if (message.parts.some(part => part.kind === 'image')) sources.push({ id: messageId, author: sender, at: occurredAt })
  if (quote?.messageId && quote.messageId !== messageId &&
      (!quote.text?.trim() || quote.parts.some(part => part.kind === 'image'))) {
    sources.push({ id: quote.messageId, author: quote.author })
  }
  if (!sources.length) return undefined

  const address = conversationAddressKey(conversation)
  return async (signal = options.signal) => {
    const isCurrent = () => !signal.aborted && !options.signal.aborted
    const loaded: { source: IncomingMessage; attachments: KernelMessageAttachment[] }[] = []
    let remaining = MAX_QQ_TURN_IMAGES
    for (const { id, author, at } of sources) {
      if (!remaining || !isCurrent()) break
      let verifiedSource: IncomingMessage | undefined
      try {
        const images = await readImages(conversation, id, { signal, isCurrent, async allowsSource(source) {
          if (!isCurrent() || source.messageId !== id || conversationAddressKey(source.conversation) !== address ||
              !isPlatformAccount(source.sender) || !samePlatformNamespace(source.sender, conversation.account) ||
              (author && platformAccountKey(source.sender) !== platformAccountKey(author)) ||
              (at !== undefined && source.occurredAt !== at) ||
              !allowsSecretText(source.text) || personMemoryCommand(source) ||
              !await allowsImageSource(message, source) || !isCurrent()) return false
          verifiedSource = source
          return true
        } })
        if (!images || !verifiedSource || !isCurrent()) continue

        const attachments: KernelMessageAttachment[] = []
        for (const image of images.slice(0, MAX_QQ_TURN_IMAGES)) {
          if (attachments.length === remaining || !isCurrent()) break
          const attachment = await inlineImage(image)
          if (attachment) attachments.push(attachment)
        }
        if (attachments.length) {
          loaded.push({ source: verifiedSource, attachments })
          remaining -= attachments.length
        }
      } catch { /* A failed read can still leave another source available. */ }
    }

    const images: KernelMessageAttachment[] = []
    for (const { source, attachments } of loaded) {
      if (!isCurrent()) return []
      if (await allowsImageSource(message, source).catch(() => false)) images.push(...attachments)
    }
    return isCurrent() ? images : []
  }
}

export async function routeStandaloneQqMessage(event: MessageEvent, options: QqMessageIngressOptions): Promise<void> {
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
  const kernelRouter = router
  const conversationKind = kind

  await options.accept(event)
  if (!options.allowsKernelIncoming(message)) return

  const attachments: KernelMessageAttachment[] = []
  for (const part of [...message.parts, ...(quote?.parts.filter(part => part.kind === 'image') ?? [])]) {
    if (part.kind === 'image' || part.kind === 'audio' || part.kind === 'video' || part.kind === 'file') {
      const name = part.name && !isEphemeralQqImageUrl(part.name) && options.allowsSecretText(part.name) ? part.name : undefined
      attachments.push({ kind: part.kind, ...(name ? { name } : {}) })
    }
  }
  const replyToMessageId = quote?.messageId
  const quoteText = quote?.text?.trim()
  const quotedText = quoteText && options.allowsSecretText(quoteText) ? quoteText.slice(0, 500) : ''
  const replyAuthorId = quote?.author?.id && options.allowsSecretText(quote.author.id) ? quote.author.id : undefined
  async function run(peerSignal?: AbortSignal): Promise<void> {
    const signal = peerSignal ? AbortSignal.any([options.signal, peerSignal]) : options.signal
    if (signal.aborted || !options.allowsKernelIncoming(message)) return
    const loadTurnImages = turnImageLoader(message, { ...options, signal })
    const outcome = await kernelRouter.handleIncomingMessage({
      conversationKind,
      conversationId: id,
      connectionId: adapter.id,
      accountId: adapter.account.id,
      ...(options.binding === undefined ? {} : { binding: options.binding }),
      senderId: sender.id,
      senderName: message.senderName ?? sender.id,
      text: message.text,
      ...(attachments.length ? { attachments } : {}),
      ...(loadTurnImages ? { loadTurnImages } : {}),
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
      signal,
      isCurrent: () => options.allowsKernelIncoming(message),
      ...(options.ensureKernelIncoming ? { ensureCurrent: () => options.ensureKernelIncoming!(message) } : {}),
      sendReply: (text, replyOptions) => {
        if (options.allowsOutputText && !options.allowsOutputText(text)) {
          return Promise.resolve({ state: 'failed', code: 'forbidden_text' } as const)
        }
        return options.sendReply(text, signal, replyOptions)
      },
      ...(options.sendReaction ? { sendReaction: (messageId, emojiId) => options.sendReaction!(messageId, emojiId, signal) } : {}),
      ...(options.sendPoke ? { sendPoke: userId => options.sendPoke!(userId, signal) } : {}),
      ...(options.sendSticker ? { sendSticker: cue => options.sendSticker!(cue, signal) } : {}),
    })
    if (!outcome.handled && isOwner && kind === 'private') options.mirrorOwnerMessage()
  }
  if (options.deferMessageWork) options.deferMessageWork(run, { concurrentInConversation: true })
  else await run()
}

export async function routeStandaloneQqNudge(event: PlatformNudgeEvent, options: QqNudgeIngressOptions): Promise<boolean> {
  const { target, sender } = event
  const { adapter, router, ownerId, signal } = options
  if (!router?.handleIncomingNudge || (target.kind !== 'private' && target.kind !== 'group') ||
      !isQqKernelConversation(target, sender.id, options.settings, ownerId) ||
      signal.aborted || !options.allowsKernelNudge(event)) {
    return false
  }
  const outcome = await router.handleIncomingNudge({
    conversationKind: target.kind,
    conversationId: target.id,
    connectionId: adapter.id,
    accountId: adapter.account.id,
    ...(options.binding === undefined ? {} : { binding: options.binding }),
    senderId: sender.id,
    senderName: event.senderName ?? sender.id,
    occurredAt: event.occurredAt,
    signal,
    isCurrent: () => options.allowsKernelNudge(event),
    ...(options.ensureKernelNudge ? { ensureCurrent: () => options.ensureKernelNudge!(event) } : {}),
    sendReply: (text, replyOptions) => {
      if (options.allowsOutputText && !options.allowsOutputText(text)) {
        return Promise.resolve({ state: 'failed', code: 'forbidden_text' } as const)
      }
      return options.sendReply(text, signal, replyOptions)
    },
    ...(options.sendPoke ? { sendPoke: userId => options.sendPoke!(userId, signal) } : {}),
  })
  return outcome.handled
}
