import type { EventEnvelope, MessageSegment } from '../../../../../packages/core/contracts/pipeline.js'
import { createHash } from "node:crypto"
import {formatForwardCompleteness, parseForwardCompleteness} from '../../conversation/domain/forwardCompleteness.js'

interface RawEvent extends Record<string,unknown> {bot?:{uin?:unknown;adapter?:{id?:unknown;name?:unknown}};sender?:{user_id?:unknown};group?:{name?:unknown;group_name?:unknown}}
const MAX_STRING_LENGTH = 100000
const MAX_ARRAY_LENGTH = 500
const MAX_DEPTH = 10

function copySerializable(value: unknown, depth = 0, seen = new WeakSet<object>(), onTruncate = () => {}): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === "string") {if (value.length > MAX_STRING_LENGTH) onTruncate(); return value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value}
  if (["number", "boolean"].includes(typeof value)) return value
  if (typeof value === "bigint") return String(value)
  if (typeof value !== "object") return undefined
  if (depth >= MAX_DEPTH) {onTruncate(); return undefined}
  if (Buffer.isBuffer(value)) return undefined
  if (seen.has(value)) {onTruncate(); return undefined}
  seen.add(value)

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LENGTH) onTruncate()
    return value.slice(0, MAX_ARRAY_LENGTH).map(item => copySerializable(item, depth + 1, seen, onTruncate))
  }

  const output: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    const copied = copySerializable(item, depth + 1, seen, onTruncate)
    if (copied !== undefined) output[key] = copied
  }
  return output
}

function copyForwardContext(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return copySerializable(value)
  const {completeness: unverified, ...body} = value as Record<string, unknown>
  const verified = parseForwardCompleteness(unverified)
  let truncated = false
  const copied = copySerializable(body, 0, new WeakSet(), () => {truncated = true}) as Record<string, unknown>
  if (!verified) return copied
  // Runtime serialization has its own structural limits. Keep validated counts
  // intact and disclose any additional clipping instead of upgrading the copy.
  const completeness = truncated ? {...verified, state: verified.state === 'unavailable' ? 'unavailable' as const : 'partial' as const,
    snapshotTruncated: true, textTruncated: verified.textTruncated || String(body.text || '').length > String(copied.text || '').length} : verified
  copied.completeness = completeness
  if (truncated && typeof copied.text === 'string') copied.text = [formatForwardCompleteness(completeness), copied.text.replace(/^【转发读取范围】[^\n]*(?:\n|$)/, '')].filter(Boolean).join('\n')
  return copied
}
function stableHash(parts: unknown[] = []) {
  return createHash("sha256").update(parts.map(item => String(item ?? "")).join("\u001f")).digest("hex").slice(0, 24)
}

function normalizeId(value: unknown) {
  return value === undefined || value === null ? "" : String(value).trim()
}

export function createEventEnvelope(e: RawEvent = {}, forcedPostType = "", fallbackBotId: unknown = ""): EventEnvelope {
  const postType = normalizeId(forcedPostType || e.post_type || (e.notice_type ? "notice" : "message")) || "message"
  const messageType = normalizeId(e.message_type || (e.group_id ? "group" : "private"))
  const botId = normalizeId(e.self_id || e.bot?.uin || fallbackBotId)
  const groupId = normalizeId(e.group_id)
  const userId = normalizeId(e.user_id || e.sender?.user_id)
  const conversationType = groupId ? "group" : "private"
  const conversationId = groupId || userId || "unknown"
  const messageId = normalizeId(e.message_id || e.messageId)
  const occurredAt = Number(e.time ? Number(e.time) * 1000 : Date.now())
  const rawMessage = String(e.raw_message || e.msg || "")
  const fallbackId = stableHash([
    botId,
    postType,
    messageType,
    e.notice_type,
    e.sub_type,
    conversationId,
    userId,
    occurredAt,
    rawMessage
  ])
  const eventId = ["v1", botId || "bot", postType, conversationType, conversationId, messageId || fallbackId].join(":")

  return Object.freeze({
    version: 1,
    eventId,
    postType,
    messageType,
    noticeType: normalizeId(e.notice_type),
    subType: normalizeId(e.sub_type),
    botId,
    conversationType,
    conversationId,
    groupId,
    groupName: String(e.group_name || e.group?.name || e.group?.group_name || ""),
    userId,
    messageId,
    occurredAt,
    capturedAt: Date.now(),
    rawMessage: rawMessage.length > MAX_STRING_LENGTH ? rawMessage.slice(0, MAX_STRING_LENGTH) : rawMessage,
    message: copySerializable(Array.isArray(e.message) ? e.message : []) as MessageSegment[],
    sender: copySerializable(e.sender || { user_id: userId }),
    source: copySerializable(e.source || null),
    operatorId: normalizeId(e.operator_id || e.operatorId),
    targetId: normalizeId(e.target_id),
    adapterId: normalizeId(e.adapter_id || e.bot?.adapter?.id),
    adapterName: String(e.adapter_name || e.bot?.adapter?.name || "")
  })
}

export function envelopeToRuntimeEvent(envelope: Partial<EventEnvelope> = {}, message = envelope.message) {
  const isGroup = envelope.conversationType === "group"
  const segments = Array.isArray(message) ? message : []
  const copiedMessage = copySerializable(segments.map(segment => segment?.type === 'forward_context' ? {type:'forward_context'} : segment)) as MessageSegment[]
  for (let index = 0; index < copiedMessage.length; index++) {
    if (segments[index]?.type === 'forward_context') copiedMessage[index] = copyForwardContext(segments[index]) as MessageSegment
  }
  return {
    event_id: envelope.eventId,
    post_type: envelope.postType,
    message_type: envelope.messageType || (isGroup ? "group" : "private"),
    notice_type: envelope.noticeType || undefined,
    sub_type: envelope.subType || undefined,
    self_id: envelope.botId ? Number(envelope.botId) || envelope.botId : undefined,
    group_id: isGroup ? Number(envelope.groupId) || envelope.groupId : undefined,
    group_name: envelope.groupName || "",
    user_id: envelope.userId ? Number(envelope.userId) || envelope.userId : undefined,
    message_id: envelope.messageId ? Number(envelope.messageId) || envelope.messageId : undefined,
    time: Math.floor(Number(envelope.occurredAt || Date.now()) / 1000),
    raw_message: envelope.rawMessage || "",
    msg: envelope.rawMessage || "",
    message: copiedMessage,
    forward_context: copyForwardContext(envelope.forwardContext || null),
    sender: copySerializable(envelope.sender || {}),
    source: copySerializable(envelope.source || null),
    operator_id: envelope.operatorId ? Number(envelope.operatorId) || envelope.operatorId : undefined,
    target_id: envelope.targetId ? Number(envelope.targetId) || envelope.targetId : undefined
  }
}

export function isEnvelopeFromBot(envelope: Partial<EventEnvelope> = {}) {
  return Boolean(envelope.botId && envelope.userId && String(envelope.botId) === String(envelope.userId))
}
