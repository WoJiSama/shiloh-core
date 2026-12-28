import { AsyncLocalStorage } from 'node:async_hooks'
import { types } from 'node:util'
import type { ConversationAddress, PlatformAccountRef } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { FileDeliveryReceipt } from '../../../packages/plugin-sdk/contracts/agentFileDelivery.js'
import type { AgentTorrentArchive, SendRequesterArchiveAction } from '../../../packages/plugin-sdk/contracts/agentTorrent.js'
import type { MessageActionPort } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import { validateAgentTorrentArchive } from '../modules/media/domain/agentTorrent.js'
import { queuedDeliveryAllowed, withDeliveryGuard } from '../modules/messaging/infrastructure/deliveryScope.js'
import { conversationAddressKey, platformAccountKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import {
  beginQqFileDelivery, canonicalId, createQqFileDeliveryEvidence, createQqFileDeliveryQueue, failed, unknown,
  type FileDeliveryOptions, type FileDeliveryScope,
} from './qqFileDeliverySupport.js'
import { QQ_REQUESTER_ARCHIVE_TIMEOUT_MS, type QqRequesterArchiveBridge, type QqRequesterArchiveLease } from './qqRequesterArchiveBridge.js'

const { data, account, group, binding, source, createSourceVerifier, receipt } = createQqFileDeliveryEvidence('archive')

/** A fixed group source authorizes only its original sender; native TEMP delivery remains available. */
export function createQqRequesterArchiveDeliveryPort(options: {
  readonly account: PlatformAccountRef
  readonly connectionId: string
  readonly bridge: QqRequesterArchiveBridge
  readonly allowsText?: (text: string) => boolean
  readonly timeoutMs?: number
  readApi(action: 'get_msg', params: Record<string, unknown>, scope: FileDeliveryScope): Promise<unknown>
  sendApi(action: 'upload_private_file', params: Record<string, unknown>, scope: FileDeliveryScope): Promise<unknown>
}): NonNullable<MessageActionPort['sendRequesterArchive']> {
  const configured = options.account, bot = account(configured), accountKey = platformAccountKey(bot), connectionId = options.connectionId
  const bridge = options.bridge, readApi = options.readApi, sendApi = options.sendApi, allowsText = options.allowsText, timeoutMs = options.timeoutMs ?? QQ_REQUESTER_ARCHIVE_TIMEOUT_MS
  if (typeof connectionId !== 'string' || !connectionId || typeof readApi !== 'function' || typeof sendApi !== 'function' ||
    typeof bridge.stage !== 'function' || allowsText !== undefined && typeof allowsText !== 'function' ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > QQ_REQUESTER_ARCHIVE_TIMEOUT_MS) throw Error('QQ请求者压缩包配置无效')
  const enqueue = createQqFileDeliveryQueue('requester_archive_busy')
  return async (input: SendRequesterArchiveAction, options: FileDeliveryOptions = {}): Promise<FileDeliveryReceipt> => {
    let scope: ReturnType<typeof AsyncLocalStorage.snapshot>, target: ConversationAddress, expected: ReturnType<typeof source>, archive: AgentTorrentArchive
    let targetKey: string, bindingKey: string, sourceKey: string, caller: AbortSignal | undefined, check: (() => boolean) | undefined
    try {
      scope = AsyncLocalStorage.snapshot()
      const row = data(input, ['version', 'kind', 'target', 'binding', 'source', 'archive'])
      if (row.version !== 1 || row.kind !== 'requester-archive.upload') throw Error('Invalid archive')
      target = group(row.target); targetKey = conversationAddressKey(target)
      if (platformAccountKey(target.account) !== accountKey) throw Error('Invalid archive target')
      bindingKey = JSON.stringify(binding(row.binding, targetKey, connectionId)); expected = source(row.source, bot); sourceKey = JSON.stringify(expected)
      archive = validateAgentTorrentArchive(row.archive)
      if (allowsText && allowsText(archive.name) !== true) throw Error('Invalid archive name')
      const guard = data(options, ['isCurrent', 'signal']); caller = guard.signal as AbortSignal | undefined; check = guard.isCurrent as (() => boolean) | undefined
      if (caller !== undefined && (!(caller instanceof AbortSignal) || types.isProxy(caller)) || check !== undefined && typeof check !== 'function') throw Error('Invalid archive guard')
    } catch { return failed('invalid_requester_archive') }
    const checkCurrent = (signal: AbortSignal) => {
      try {
        if (signal.aborted || check && check() !== true || !scope(queuedDeliveryAllowed) || platformAccountKey(account(configured)) !== accountKey ||
          allowsText && allowsText(archive.name) !== true) return false
        const row = data(input, ['version', 'kind', 'target', 'binding', 'source', 'archive']), currentArchive = data(row.archive, ['name', 'mime', 'base64'])
        return row.version === 1 && row.kind === 'requester-archive.upload' && conversationAddressKey(group(row.target)) === targetKey &&
          JSON.stringify(binding(row.binding, targetKey, connectionId)) === bindingKey && JSON.stringify(source(row.source, bot)) === sourceKey &&
          currentArchive.name === archive.name && currentArchive.mime === archive.mime && currentArchive.base64 === archive.base64
      } catch { return false }
    }
    let operation: ReturnType<typeof beginQqFileDelivery>
    try { operation = beginQqFileDelivery(caller, timeoutMs, checkCurrent) } catch { return failed('invalid_requester_archive_guard') }
    const { signal, isCurrent, wait } = operation
    try {
      if (!isCurrent()) return failed('binding_changed')
      return await enqueue(async () => {
        let lease: QqRequesterArchiveLease | undefined, accepting = true, dispatched = false
        const verify = createSourceVerifier(readApi, target, expected, operation)
        try {
          await verify()
          await wait(Promise.resolve().then(() => {
            if (!isCurrent()) throw Error('Stale source')
            return bridge.stage(archive, { signal, isCurrent })
          }).then(async value => {
            if (!accepting || !isCurrent()) { await value.release(); throw Error('Stale resource') }
            lease = value
            const url = new URL(value.nativeUrl)
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.href !== value.nativeUrl || value.nativeUrl.length > 2048) throw Error('Invalid archive resource')
          }))
          await verify()
          const params = Object.freeze({ user_id: expected.sender.id, file: lease!.nativeUrl, name: archive.name })
          const result = await wait(Promise.resolve().then(() => {
            if (!isCurrent()) return failed('binding_changed')
            dispatched = true
            return withDeliveryGuard(isCurrent, () => sendApi('upload_private_file', params, { signal, isCurrent, timeoutMs }))
          }))
          if (!isCurrent()) return dispatched ? unknown() : failed('binding_changed')
          await verify()
          return receipt(result, value => value.group_id === undefined &&
            (value.self_id === undefined || canonicalId(value.self_id) === bot.id) &&
            (value.user_id === undefined || canonicalId(value.user_id) === expected.sender.id))
        } catch { return dispatched ? unknown() : failed(signal.aborted ? 'binding_changed' : 'requester_archive_preparation_failed') }
        finally { accepting = false; operation.cancel(); if (lease) await Promise.resolve().then(() => lease!.release()).catch(() => {}) }
      }, signal)
    } catch { return unknown() }
    finally { operation.close() }
  }
}
