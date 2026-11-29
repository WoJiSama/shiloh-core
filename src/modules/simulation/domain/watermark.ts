import type { SimMessage, SimSessionState } from '../../../contracts/simulation.js'

/**
 * 水位协议（纯状态管理）：
 * - lastReadThroughSeq 是「连续已读」游标，只能跨过「确实给过模型的 seq」或「已被淘汰、再也不可能展示的 seq」。
 * - modelSeenSeqs 只记给过模型的（可见 ≠ 确认），并裁剪到当前未读窗口内。
 * - agent 只能把水位提交到 ≤ readThroughSeq，越界拒绝。
 */
export function readThroughSeq(state: Pick<SimSessionState, 'unread' | 'lastReadThroughSeq' | 'modelSeenSeqs'>): number {
  const seen = new Set(state.modelSeenSeqs)
  let cursor = state.lastReadThroughSeq
  for (const message of state.unread) {
    if (message.seq <= cursor) continue
    if (seen.has(message.seq)) { cursor = message.seq; continue }
    break
  }
  return cursor
}

export function noteModelSeen(state: Pick<SimSessionState, 'unread' | 'modelSeenSeqs'>, seqs: number[]): void {
  const window = new Set(state.unread.map(m => m.seq))
  const all = seqs.length ? [...state.modelSeenSeqs, ...seqs] : state.modelSeenSeqs
  state.modelSeenSeqs = [...new Set(all.filter(seq => window.has(seq)))].sort((a, b) => a - b)
}

export function acknowledgeMessages(state: SimSessionState, throughSeq: number): boolean {
  const limit = readThroughSeq(state)
  const value = Math.floor(Number(throughSeq))
  if (!Number.isFinite(value) || value < 0) return false
  if (value > limit) return false
  state.unread = state.unread.filter(m => m.seq > value)
  state.lastReadThroughSeq = Math.max(state.lastReadThroughSeq, value)
  noteModelSeen(state, [])
  return true
}

export function unreadSince(state: Pick<SimSessionState, 'unread'>, afterSeq: number, limit: number): SimMessage[] {
  return state.unread
    .filter(m => m.seq > afterSeq)
    .sort((a, b) => a.seq - b.seq)
    .slice(0, Math.max(1, limit))
}

export function unreadCount(state: Pick<SimSessionState, 'unread'>): number {
  return state.unread.length
}

/** Unread messages that waited longer than this are closed without a reply. They stay in the recent history for explicit lookups. */
export const STALE_UNREAD_MS = 30 * 60_000

/** A message that addresses the bot keeps its turn until it is answered; other messages expire with time. */
export function isStaleUnread(message: Pick<SimMessage, 'at' | 'atSelf' | 'quoteToSelf'>, now: number, staleMs = STALE_UNREAD_MS): boolean {
  return message.at > 0 && message.at < now - staleMs && !message.atSelf && !message.quoteToSelf
}

/**
 * Close the unread messages that waited too long. The cursor stops just below the first message
 * that stays: everything before it is either read already or evicted and never shown again.
 * Returns the number of closed messages.
 */
export function expireStaleUnread(state: Pick<SimSessionState, 'unread' | 'lastReadThroughSeq' | 'modelSeenSeqs'>, now: number,
  staleMs = STALE_UNREAD_MS): number {
  const before = state.unread.length
  if (!before) return 0
  const keep = state.unread.filter(message => !isStaleUnread(message, now, staleMs))
  if (keep.length === before) return 0
  const boundary = keep.length ? Math.min(...keep.map(message => message.seq)) - 1 : Math.max(...state.unread.map(message => message.seq))
  state.unread = keep
  state.lastReadThroughSeq = Math.max(state.lastReadThroughSeq, boundary)
  noteModelSeen(state, [])
  return before - keep.length
}
