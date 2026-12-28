import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { types } from 'node:util'
import type { AgentBindingSnapshot, ConversationAddress, PlatformAccountRef, PlatformUserRef } from '../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { FileDeliveryReceipt } from '../../../packages/plugin-sdk/contracts/agentFileDelivery.js'
import type { MessageActionOptions } from '../../../packages/plugin-sdk/contracts/platformMessage.js'
import { conversationAddressKey } from '../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import { parseQqCqMessage } from './qqCqMessage.js'
import { qqId } from './qqIdentity.js'
import { decodeQqIncomingMessage } from './qqMessage.js'

export type FileDeliveryOptions = MessageActionOptions & { readonly signal?: AbortSignal }
export type FileDeliveryScope = { readonly isCurrent: () => boolean; readonly signal: AbortSignal; readonly timeoutMs: number }
type ReadMessage = (action: 'get_msg', params: Record<string, unknown>, scope: FileDeliveryScope) => Promise<unknown>
type WaitForOperation = <T>(operation: Promise<T>) => Promise<T>

interface QqFileSource {
  readonly messageId: string
  readonly sender: PlatformUserRef
  readonly occurredAt: number
  readonly textSha256?: string
}

export const failed = (code: string): FileDeliveryReceipt => ({ state: 'failed', code })
export const unknown = (): FileDeliveryReceipt => ({ state: 'unknown' })

export function canonicalId(value: unknown): string | undefined {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) return
  const id = String(value)
  return qqId(value) === id ? id : undefined
}

function messageId(input: unknown): input is string {
  return typeof input === 'string' && /^-?[1-9]\d{0,9}$/u.test(input) && Number(input) >= -2_147_483_648 && Number(input) <= 2_147_483_647
}

export function createQqFileDeliveryEvidence(kind: 'log' | 'archive') {
  const rejectProxies = kind === 'log'
  function data(input: unknown, keys?: readonly string[]): Record<string, unknown> {
    if (!input || typeof input !== 'object' || rejectProxies && types.isProxy(input) || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw Error(`Invalid ${kind} data`)
    const row: Record<string, unknown> = Object.create(null)
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== 'string' || keys && !keys.includes(key)) throw Error(`Invalid ${kind} field`)
      const descriptor = Object.getOwnPropertyDescriptor(input, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw Error(`Invalid ${kind} field`)
      row[key] = descriptor.value
    }
    return row
  }

  function account(input: unknown): Readonly<PlatformAccountRef> {
    const row = data(input, ['platform', 'namespace', 'id'])
    if (row.platform !== 'qq' || row.namespace !== 'global' || typeof row.id !== 'string' || qqId(row.id) !== row.id) throw Error(`Invalid ${kind} account`)
    return Object.freeze({ platform: 'qq', namespace: 'global', id: row.id })
  }

  function group(input: unknown): Readonly<ConversationAddress> {
    const row = data(input, ['account', 'kind', 'id'])
    if (row.kind !== 'group' || typeof row.id !== 'string' || qqId(row.id) !== row.id) throw Error(`Invalid ${kind} source group`)
    return Object.freeze({ account: account(row.account), kind: 'group', id: row.id })
  }

  function binding(input: unknown, key: string, connectionId: string): Readonly<AgentBindingSnapshot> {
    const row = data(input, ['source', 'id', 'revision', 'personaId', 'agentId', 'connectionId', 'target'])
    if (row.source !== 'configured' && row.source !== 'legacy') throw Error(`Invalid ${kind} binding`)
    for (const field of ['id', 'revision', 'personaId', 'agentId', 'connectionId'] as const) {
      if (typeof row[field] !== 'string' || !row[field] || row[field].length > 512 || /[\u0000-\u001f\u007f]/u.test(row[field])) {
        throw Error(`Invalid ${kind} binding`)
      }
    }
    const target = group(row.target)
    if (row.connectionId !== connectionId || conversationAddressKey(target) !== key) throw Error(`Invalid ${kind} binding`)
    return Object.freeze({ source: row.source, id: row.id as string, revision: row.revision as string, personaId: row.personaId as string,
      agentId: row.agentId as string, connectionId, target })
  }

  function source(input: unknown, bot: PlatformAccountRef): QqFileSource {
    const row = data(input, ['messageId', 'sender', 'occurredAt', 'textSha256'])
    const sender = account(row.sender)
    if (!messageId(row.messageId) || sender.id === bot.id || typeof row.occurredAt !== 'number' || !Number.isSafeInteger(row.occurredAt) || row.occurredAt <= 0) {
      throw Error(`Invalid ${kind} requester`)
    }
    if ((kind === 'log' || Object.hasOwn(row, 'textSha256')) && (typeof row.textSha256 !== 'string' || !/^[a-f\d]{64}$/u.test(row.textSha256))) {
      throw Error(kind === 'log' ? 'Invalid group log source text digest' : 'Invalid archive source text digest')
    }
    return Object.freeze({ messageId: row.messageId, sender, occurredAt: row.occurredAt,
      ...(typeof row.textSha256 === 'string' ? { textSha256: row.textSha256 } : {}) })
  }

  /** Take a bounded descriptor-only snapshot of the native response. */
  function snapshot(input: unknown): unknown {
    const seen = new Set<object>()
    let nodes = 0, chars = 0
    function copy(value: unknown, depth: number): unknown {
      if (++nodes > 4096 || depth > 16) throw Error('Invalid native source')
      if (typeof value === 'string') {
        chars += value.length
        if (value.length > 65536 || chars > 131072) throw Error('Invalid native source')
        return value
      }
      if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value
      if (!value || typeof value !== 'object' || rejectProxies && types.isProxy(value) || seen.has(value)) throw Error('Invalid native source')
      seen.add(value)
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 512 || Reflect.ownKeys(value).length !== value.length + 1) throw Error('Invalid native source')
        return Array.from({ length: value.length }, (_, index) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw Error('Invalid native source')
          return copy(descriptor.value, depth + 1)
        })
      }
      const row = data(value), result: Record<string, unknown> = Object.create(null)
      for (const key of Object.keys(row).sort()) {
        chars += key.length
        if (chars > 131072 || key.length > 512) throw Error('Invalid native source')
        result[key] = copy(row[key], depth + 1)
      }
      return result
    }
    return copy(input, 0)
  }

  function sourceEvidence(input: unknown, target: ConversationAddress, expected: QqFileSource): string {
    const response = data(snapshot(input)), native = data(response.data), sender = data(native.sender)
    if (response.status !== 'ok' || response.retcode !== 0 || native.message_type !== 'group' || canonicalId(native.group_id) !== target.id ||
      String(native.message_id) !== expected.messageId || !messageId(String(native.message_id)) || canonicalId(native.user_id) !== expected.sender.id ||
      canonicalId(sender.user_id) !== expected.sender.id || native.time !== expected.occurredAt / 1000 || native.post_type !== undefined && native.post_type !== 'message' ||
      native.message_sent_type === 'self' || response.self_id !== undefined && canonicalId(response.self_id) !== target.account.id ||
      native.self_id !== undefined && canonicalId(native.self_id) !== target.account.id ||
      !Array.isArray(native.message) && typeof native.message !== 'string' && typeof native.raw_message !== 'string') throw Error('Source unavailable')
    if (expected.textSha256 !== undefined) {
      // Match OneBot readMessage: parse CQ first and ignore raw_message.
      const segments = typeof native.message === 'string' ? parseQqCqMessage(native.message) : native.message
      if (!Array.isArray(segments)) throw Error('Source text unavailable')
      const decoded = decodeQqIncomingMessage({ self_id: target.account.id, post_type: 'message', message_type: 'group', group_id: target.id,
        user_id: expected.sender.id, sender: native.sender, message_id: expected.messageId, message: segments, time: native.time })
      if (!decoded || decoded.text.length > 4000 || createHash('sha256').update(decoded.text).digest('hex') !== expected.textSha256) throw Error('Source text changed')
    }
    return createHash('sha256').update(JSON.stringify({ message: native.message ?? null, raw: native.raw_message ?? null })).digest('hex')
  }

  function createSourceVerifier(readApi: ReadMessage, target: ConversationAddress, expected: QqFileSource, {
    signal, isCurrent, wait,
  }: { signal: AbortSignal; isCurrent: () => boolean; wait: WaitForOperation }) {
    let fingerprint: string | undefined
    return async () => {
      if (!isCurrent()) throw Error('Stale source')
      const value = await wait(Promise.resolve().then(() => {
        if (!isCurrent()) throw Error('Stale source')
        return readApi('get_msg', Object.freeze({ message_id: Number(expected.messageId) }), { signal, isCurrent, timeoutMs: 1_500 })
      }))
      if (!isCurrent()) throw Error('Stale source')
      const next = sourceEvidence(value, target, expected)
      if (fingerprint !== undefined && fingerprint !== next) throw Error('Source changed')
      fingerprint = next
    }
  }

  function receipt(input: unknown, matchesRecipient: (value: Record<string, unknown>) => boolean): FileDeliveryReceipt {
    try {
      const row = data(input, ['status', 'retcode', 'data', 'message', 'wording', 'echo', 'stream', 'self_id', 'user_id', 'group_id', 'state', 'code'])
      if (row.state === 'failed') return failed(typeof row.code === 'string' && /^[a-zA-Z0-9_:-]{1,128}$/u.test(row.code) ? row.code : 'native_rejected')
      if (row.retcode === 400 || row.retcode === 1400) return failed(String(row.retcode))
      if (row.state === 'unknown' || row.status !== 'ok' || row.retcode !== 0) return unknown()
      const detail = data(row.data, ['file_id', 'self_id', 'user_id', 'group_id'])
      if (typeof detail.file_id !== 'string' || !detail.file_id || detail.file_id.length > 1024 || /[\s\u0000-\u001f\u007f]/u.test(detail.file_id)) return unknown()
      if (!matchesRecipient(row) || !matchesRecipient(detail)) return unknown()
      return { state: 'uploaded', fileId: detail.file_id }
    } catch { return unknown() }
  }

  return { data, account, group, binding, source, createSourceVerifier, receipt }
}

export function createQqFileDeliveryQueue(busyCode: string) {
  interface Waiting { run(): Promise<FileDeliveryReceipt>; resolve(value: FileDeliveryReceipt): void; signal: AbortSignal; abort(): void }
  const waiting: Waiting[] = []
  let active = false

  function drain() {
    if (active) return
    const next = waiting.shift()
    if (!next) return
    next.signal.removeEventListener('abort', next.abort)
    if (next.signal.aborted) {
      next.resolve(failed('binding_changed'))
      drain()
      return
    }
    active = true
    void Promise.resolve().then(next.run).then(next.resolve, () => next.resolve(unknown())).finally(() => {
      active = false
      drain()
    })
  }

  return function enqueue(run: Waiting['run'], signal: AbortSignal): Promise<FileDeliveryReceipt> {
    if (signal.aborted) return Promise.resolve(failed('binding_changed'))
    if (active && waiting.length >= 4) return Promise.resolve(failed(busyCode))
    return new Promise(resolve => {
      const captured = AsyncLocalStorage.snapshot()
      const item: Waiting = { run: () => captured(run), resolve, signal, abort() {
        const at = waiting.indexOf(item)
        if (at < 0) return
        waiting.splice(at, 1)
        resolve(failed('binding_changed'))
      } }
      waiting.push(item)
      signal.addEventListener('abort', item.abort, { once: true })
      drain()
    })
  }
}

export function beginQqFileDelivery(caller: AbortSignal | undefined, timeoutMs: number, checkCurrent: (signal: AbortSignal) => boolean) {
  const cancel = new AbortController(), deadline = new AbortController()
  const signal = AbortSignal.any([cancel.signal, deadline.signal, ...(caller ? [caller] : [])])
  const isCurrent = () => checkCurrent(signal)
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  const watcher = setInterval(() => { if (!isCurrent()) cancel.abort() }, 20)
  watcher.unref()

  function wait<T>(operation: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(Error('File delivery operation cancelled'))
      const clear = () => signal.removeEventListener('abort', abort)
      operation.then(value => { clear(); resolve(value) }, () => { clear(); reject(Error('File delivery operation failed')) })
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
  }

  return {
    signal, isCurrent, wait,
    cancel: () => cancel.abort(),
    close() {
      clearTimeout(timer)
      clearInterval(watcher)
      cancel.abort()
    },
  }
}
