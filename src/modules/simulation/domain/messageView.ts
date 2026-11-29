import type { SimMessage, SimSessionState } from '../../../contracts/simulation.js'
import { STALE_UNREAD_MS, readThroughSeq } from './watermark.js'
import { isAddressedElsewhere } from './groupTurnRouting.js'

/** epoch → "HH:MM"（北京时间，与主链路 local_time 口径一致）。 */
export function atClock(now: number): string {
  const d = new Date(now + 8 * 3600_000)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

export function agoText(at: number, now: number): string {
  const delta = Math.max(0, now - at)
  if (delta < 60_000) return `${Math.max(1, Math.floor(delta / 1000))}秒前`
  if (delta < 3600_000) return `${Math.floor(delta / 60_000)}分钟前`
  if (delta < 86_400_000) return `${(delta / 3600_000).toFixed(1)}小时前`
  return `${Math.floor(delta / 86_400_000)}天前`
}

/** 单条消息的紧凑视图：删空字段、epoch 换 at/ago（防沉睡后把旧消息当刚发的）。 */
export function compactSimMessage(message: SimMessage, now: number): string {
  const media = message.imageCount > 0 ? ` [附图×${message.imageCount}]` : ''
  const videos = message.videoCount ? ` [视频×${message.videoCount}]` : ''
  const files = message.files?.length ? ` [文件：${message.files.map((file, index) => `${index + 1}.${file.name}`).join('；')}]` : ''
  const forward = message.forwardId ? ' [合并转发，可用 simGetForward 查看]' : ''
  const quoteImages = message.quoteSource?.image?.count ?? message.quoteImageUrls?.length ?? 0
  const quoteFiles = message.quoteSource?.file?.files
  const quoteVideo = message.quoteSource?.video
  const quoteMedia = (quoteImages ? `（附${quoteImages}张图）` : '') + (quoteVideo?.count ? `（视频×${quoteVideo.count}）` : '') + (quoteVideo?.hasForward ? '（合并转发）' : '') + (quoteFiles?.length ? `（引用文件：${quoteFiles.map((file, index) => `${index + 1}.${file.name}`).join('；')}${message.files?.length ? '；本条序号仅读直接文件' : ''}）` : '')
  // 引用标记：引用你的话 vs 引用别人的话（带被引用人+原文——判断"这句话对谁说"的关键信号，引用第三方时别抢话）
  const quoted = message.quoteToSelf
    ? `[引用你的话${message.quoteText ? `：${message.quoteText}` : ''}${quoteMedia}]`
    : message.quoteAuthor ? `[引用 ${message.quoteAuthor}${message.quoteText ? `：${message.quoteText}` : ''}${quoteMedia}]` : quoteMedia ? `[引用${quoteMedia}]` : ''
  const self = message.atSelf ? '[@你]' : ''
  const other = message.atOther ? '[@了其他群友]' : ''
  return `#${message.seq} ${atClock(message.at)}(${agoText(message.at, now)}) ${message.name}${self}${other}: ${quoted}${message.text}${media}${videos}${files}${forward}`
}

export interface SimSnapshot {
  text: string
  included: number
  includedSeqs: number[]
  unreadTotal: number
  partial: boolean
  readThroughSeq: number
}

/**
 * 唤醒快照。装得下时给全部未读；装不下时从最新的一端取，因为还在继续的只有最近的对话，更早的只作背景。
 * 带锚点时只附同一发言人在新鲜时限内的少量前文。
 * 快照即「已给模型」，调用方必须 noteModelSeen。
 */
export function buildWakeSnapshot(state: SimSessionState, opts: { limit: number; maxChars: number; now: number; anchor?: SimMessage;
  relatedMessages?: SimMessage[]; mode?: 'reply' | 'join' }): SimSnapshot {
  const { anchor, relatedMessages } = opts
  const ordered = anchor
    ? [anchor, ...(relatedMessages ?? [...state.recent].reverse().filter(m => m.seq !== anchor.seq && m.userId === anchor.userId &&
        !isAddressedElsewhere(m) && (m.at <= 0 || opts.now - m.at <= STALE_UNREAD_MS)).slice(0, 4))]
    : [...state.unread].sort((a, b) => a.seq - b.seq)
  const budget = Math.max(1, Math.floor(opts.limit))
  const lines = ordered.map(message => compactSimMessage(message, opts.now))
  const newestFirst = !anchor && (ordered.length > budget || lines.reduce((sum, line) => sum + line.length, 0) > opts.maxChars)
  const order = ordered.map((_message, index) => index)
  if (newestFirst) order.reverse()
  const chosen: SimMessage[] = []
  let chars = 0
  for (const index of order) {
    if (chosen.length >= budget) break
    const line = lines[index]!
    if (chars + line.length > opts.maxChars && chosen.length > 0) break
    chosen.push(ordered[index]!)
    chars += line.length
  }
  const rendered = chosen.sort((a, b) => a.seq - b.seq).map(m => compactSimMessage(m, opts.now))
  const partial = chosen.length < ordered.length
  if (anchor) rendered.push(opts.mode === 'join' ? `（可主动参与 #${anchor.seq} 的话题。发言时点明你在接哪个话题。）` :
    relatedMessages ? `（当前要接的是 #${anchor.seq}。其余是这条话题的参考消息。）` :
      `（当前要接的是 #${anchor.seq}。只附此人的少量前文。明确在问群里其他内容时，再查相关历史。）`)
  else if (partial && rendered.length) rendered.push(`（未读共 ${ordered.length} 条，这里只给出最近的 ${chosen.length} 条；更早的未读只作背景，不必续读，也不要逐条补答）`)
  return {
    text: rendered.join('\n'),
    included: chosen.length,
    includedSeqs: chosen.map(message => message.seq),
    unreadTotal: state.unread.length,
    partial,
    readThroughSeq: readThroughSeq(state),
  }
}

export function seqsOf(messages: SimMessage[]): number[] {
  return messages.map(m => m.seq)
}
