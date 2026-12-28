import { AsyncLocalStorage } from 'node:async_hooks'
import { types } from 'node:util'
import type { ConversationAddress, PlatformAccountRef } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { FileDeliveryReceipt } from '../../../packages/plugin-sdk/contracts/agentFileDelivery.js'
import type { AgentGroupLogArtifact, SendGroupLogAction } from '../../../packages/plugin-sdk/contracts/agentGroupLog.js'
import type { MessageActionPort } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import { validateAgentGroupLogArtifact } from '../modules/media/infrastructure/agentGroupLogArtifact.js'
import { queuedDeliveryAllowed, withDeliveryGuard } from '../modules/messaging/infrastructure/deliveryScope.js'
import { conversationAddressKey, platformAccountKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import {
  beginQqFileDelivery, canonicalId, createQqFileDeliveryEvidence, createQqFileDeliveryQueue, failed, unknown,
  type FileDeliveryOptions, type FileDeliveryScope,
} from './qqFileDeliverySupport.js'
import { QQ_GROUP_LOG_TIMEOUT_MS, type QqGroupLogBridge, type QqGroupLogLease } from './qqGroupLogBridge.js'

const { data, account, group, binding, source, createSourceVerifier, receipt } = createQqFileDeliveryEvidence('log')

/** Only the verified source group can receive the complete log; native resource details stay private. */
export function createQqGroupLogDeliveryPort(options: {
  readonly account: PlatformAccountRef
  readonly connectionId: string
  readonly bridge: QqGroupLogBridge
  readonly allowsText?: (text: string) => boolean
  readonly timeoutMs?: number
  readApi(action: 'get_msg', params: Record<string, unknown>, scope: FileDeliveryScope): Promise<unknown>
  sendApi(action: 'upload_group_file', params: Record<string, unknown>, scope: FileDeliveryScope): Promise<unknown>
}): NonNullable<MessageActionPort['sendGroupLog']> {
  const configured = options.account, bot = account(configured), accountKey = platformAccountKey(bot), connectionId = options.connectionId
  const bridge = options.bridge, readApi = options.readApi, sendApi = options.sendApi, allowsText = options.allowsText, timeoutMs = options.timeoutMs ?? QQ_GROUP_LOG_TIMEOUT_MS
  if (typeof connectionId !== 'string' || !connectionId || typeof readApi !== 'function' || typeof sendApi !== 'function' ||
    typeof bridge.stage !== 'function' || allowsText !== undefined && typeof allowsText !== 'function' ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > QQ_GROUP_LOG_TIMEOUT_MS) throw Error('QQ团录配置无效')
  const enqueue = createQqFileDeliveryQueue('group_log_busy')
  return async (input: SendGroupLogAction, options: FileDeliveryOptions = {}): Promise<FileDeliveryReceipt> => {
    let scope: ReturnType<typeof AsyncLocalStorage.snapshot>, target: ConversationAddress, expected: ReturnType<typeof source>, log: AgentGroupLogArtifact, text: string
    let targetKey: string, bindingKey: string, sourceKey: string, caller: AbortSignal | undefined, check: (() => boolean) | undefined
    try {
      scope = AsyncLocalStorage.snapshot()
      const row = data(input, ['version', 'kind', 'target', 'binding', 'source', 'log'])
      if (row.version !== 1 || row.kind !== 'group-log.upload') throw Error('Invalid log')
      target = group(row.target); targetKey = conversationAddressKey(target)
      if (platformAccountKey(target.account) !== accountKey) throw Error('Invalid log target')
      bindingKey = JSON.stringify(binding(row.binding, targetKey, connectionId)); expected = source(row.source, bot); sourceKey = JSON.stringify(expected)
      log = validateAgentGroupLogArtifact(row.log)
      text = allowsText ? Buffer.from(log.base64, 'base64').toString('utf8') : ''
      if (allowsText && (allowsText(log.name) !== true || allowsText(text) !== true)) throw Error('Invalid group log text')
      const guard = data(options, ['isCurrent', 'signal']); caller = guard.signal as AbortSignal | undefined; check = guard.isCurrent as (() => boolean) | undefined
      if (caller !== undefined && (types.isProxy(caller) || !(caller instanceof AbortSignal)) || check !== undefined && (typeof check !== 'function' || types.isProxy(check))) throw Error('Invalid log guard')
    } catch { return failed('invalid_group_log') }
    const checkCurrent = (signal: AbortSignal) => {
      try {
        if (signal.aborted || check && check() !== true || !scope(queuedDeliveryAllowed) || platformAccountKey(account(configured)) !== accountKey ||
          allowsText && (allowsText(log.name) !== true || allowsText(text) !== true)) return false
        const row = data(input, ['version', 'kind', 'target', 'binding', 'source', 'log']), currentLog = data(row.log, ['name', 'mime', 'base64'])
        return row.version === 1 && row.kind === 'group-log.upload' && conversationAddressKey(group(row.target)) === targetKey &&
          JSON.stringify(binding(row.binding, targetKey, connectionId)) === bindingKey && JSON.stringify(source(row.source, bot)) === sourceKey &&
          currentLog.name === log.name && currentLog.mime === log.mime && currentLog.base64 === log.base64
      } catch { return false }
    }
    let operation: ReturnType<typeof beginQqFileDelivery>
    try { operation = beginQqFileDelivery(caller, timeoutMs, checkCurrent) } catch { return failed('invalid_group_log_guard') }
    const { signal, isCurrent, wait } = operation
    try {
      if (!isCurrent()) return failed('binding_changed')
      return await enqueue(async () => {
        let lease: QqGroupLogLease | undefined, accepting = true, dispatched = false
        const verify = createSourceVerifier(readApi, target, expected, operation)
        try {
          await verify()
          await wait(Promise.resolve().then(() => {
            if (!isCurrent()) throw Error('Stale source')
            return bridge.stage(log, { signal, isCurrent })
          }).then(async value => {
            if (!accepting || !isCurrent()) { await value.release(); throw Error('Stale resource') }
            lease = value
            const url = new URL(value.nativeUrl)
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search || url.href !== value.nativeUrl || value.nativeUrl.length > 2048) throw Error('Invalid log resource')
          }))
          await verify()
          const params = Object.freeze({ group_id: target.id, file: lease!.nativeUrl, name: log.name })
          const result = await wait(Promise.resolve().then(() => {
            if (!isCurrent()) return failed('binding_changed')
            dispatched = true
            return withDeliveryGuard(isCurrent, () => sendApi('upload_group_file', params, { signal, isCurrent, timeoutMs }))
          }))
          if (!isCurrent()) return dispatched ? unknown() : failed('binding_changed')
          await verify()
          return receipt(result, value => value.user_id === undefined &&
            (value.self_id === undefined || canonicalId(value.self_id) === target.account.id) &&
            (value.group_id === undefined || canonicalId(value.group_id) === target.id))
        } catch { return dispatched ? unknown() : failed(signal.aborted ? 'binding_changed' : 'group_log_preparation_failed') }
        finally { accepting = false; operation.cancel(); if (lease) await Promise.resolve().then(() => lease!.release()).catch(() => {}) }
      }, signal)
    } catch { return unknown() }
    finally { operation.close() }
  }
}
