import { detectInternalStatusLeaks } from '../../conversation/domain/internalStatusLeak.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'

const BLOCKED_TEXT = '[内容包含敏感凭据，已拦截]'

export function protectKernelText(
  text: string,
  allowsText?: (text: string) => boolean,
  sanitizeText?: (text: string) => string,
): string {
  if (allowsText?.(text) === false) return BLOCKED_TEXT
  const clean = sanitizeText?.(text) ?? text
  return clean !== text && allowsText?.(clean) === false ? BLOCKED_TEXT : clean
}

export function screenKernelTraceIdentifier(text: string, allowsText?: (text: string) => boolean): string {
  try {
    return protectKernelText(text, value => allowsText?.(value) !== false &&
      !detectInternalStatusLeaks(value).some(match => match.kinds.includes('credential')))
  } catch {
    return BLOCKED_TEXT
  }
}

export function summarizeKernelTraceText(
  text: string | undefined,
  allowsText?: (text: string) => boolean,
  sanitizeText?: (text: string) => string,
): string | undefined {
  if (text === undefined) return undefined
  try {
    const clean = protectKernelText(text, allowsText, value => {
      const sanitized = sanitizeText?.(value) ?? value
      if (allowsText?.(sanitized) === false) return BLOCKED_TEXT
      return sanitizeFinalReplyText(sanitized)
    })
    const line = clean.split('\n', 1)[0]!.replace(/[\p{Cc}\s]+/gu, ' ').trim()
    return line ? protectKernelText(line.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, '').trimEnd(), allowsText) : undefined
  } catch {
    return undefined
  }
}

export function* screenedKernelDeltas(
  type: 'text_delta' | 'reasoning_delta',
  originalDeltas: readonly string[],
  screenedText: string,
): Generator<{ readonly type: 'text_delta' | 'reasoning_delta'; readonly delta: string }> {
  if (screenedText === originalDeltas.join('')) {
    for (const delta of originalDeltas) yield { type, delta }
  } else if (screenedText) {
    yield { type, delta: screenedText }
  }
}

export interface SlidingStreamScreenerOptions {
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
  readonly holdbackChars?: number
}

export interface SlidingStreamFlushOptions {
  readonly trimTrailingHorizontalSpace?: boolean
}

export interface SlidingStreamFlushResult {
  readonly deltas: string[]
  readonly finalText: string
  readonly blocked: boolean
}

export interface SlidingStreamScreener {
  push(delta: string): string[]
  flush(options?: SlidingStreamFlushOptions): SlidingStreamFlushResult
}

export function resolveStreamHoldbackChars(allowsText?: (text: string) => boolean): number {
  if (!allowsText) return 0
  const maxSecretLength = (allowsText as { readonly maxSecretLength?: unknown }).maxSecretLength
  if (typeof maxSecretLength === 'number' && Number.isFinite(maxSecretLength) && maxSecretLength >= 0) {
    if (maxSecretLength === 0) return 0
    return Math.max(128, Math.min(512, Math.ceil(maxSecretLength) + 32))
  }
  return 256
}

interface PairedTagSpec {
  readonly open: RegExp
  readonly close: RegExp
}

const PAIRED_TAG_SPECS: readonly PairedTagSpec[] = [
  { open: /<think(?:\s[^>]*)?>/giu, close: /<\/think\s*>/giu },
  { open: /\[思考开始\]/gu, close: /\[思考结束\]/gu },
  { open: /<tool[_\s]?call(?:\s[^>]*)?>/giu, close: /<\/tool[_\s]?call\s*>/giu },
  { open: /<tool_code(?:\s[^>]*)?>/giu, close: /<\/tool_code\s*>/giu },
]

interface InlineTagSpec {
  readonly open: RegExp
  readonly close: string
  readonly maxSpan: number
  readonly allowNewline: boolean
}

const INLINE_TAG_SPECS: readonly InlineTagSpec[] = [
  { open: /\[cq:/giu, close: ']', maxSpan: 2048, allowNewline: false },
  { open: /<mood:/giu, close: '>', maxSpan: 64, allowNewline: false },
  { open: /\[\[\s*mood\s*:/giu, close: ']]', maxSpan: 64, allowNewline: false },
  { open: /<\|/gu, close: '|>', maxSpan: 48, allowNewline: false },
]

const OPENING_TAG_PREFIXES: readonly string[] = [
  '<think',
  '<tool_call',
  '<tool call',
  '<toolcall',
  '<tool_code',
  '<mood:',
  '<|',
  '[cq:',
  '[思考开始]',
  '[[mood:',
]

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isPotentialOpeningTagPrefix(tail: string): boolean {
  if (!tail) return false
  const lower = tail.toLowerCase()
  for (const candidate of OPENING_TAG_PREFIXES) {
    if (candidate.startsWith(lower)) return true
  }
  return /^\[\[\s*(?:m(?:o(?:o(?:d\s*:?)?)?)?)?$/iu.test(tail)
}

function findSafeSplitIndex(pending: string, maxSplit: number): number {
  let limit = Math.min(maxSplit, pending.length)
  if (limit <= 0) return 0

  // 1. Never emit across an unclosed or split paired block tag (<think>, <tool_call>, [思考开始], <tool_code>).
  for (const { open, close } of PAIRED_TAG_SPECS) {
    open.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = open.exec(pending)) !== null) {
      const start = match.index
      if (start >= limit) break
      close.lastIndex = start + match[0].length
      const endMatch = close.exec(pending)
      if (!endMatch || endMatch.index + endMatch[0].length > limit) {
        limit = start
        break
      }
      open.lastIndex = endMatch.index + endMatch[0].length
    }
    if (limit <= 0) return 0
  }

  // 2. Never emit across an unclosed or split inline tag ([CQ:...], <mood:...>, [[mood:...]], <|...|>).
  for (const { open, close, maxSpan, allowNewline } of INLINE_TAG_SPECS) {
    open.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = open.exec(pending)) !== null) {
      const start = match.index
      if (start >= limit) break
      const afterOpen = start + match[0].length
      const closeIndex = pending.indexOf(close, afterOpen)
      if (closeIndex !== -1) {
        const span = closeIndex + close.length - start
        const body = pending.slice(afterOpen, closeIndex)
        if (span <= maxSpan && (allowNewline || !body.includes('\n'))) {
          if (closeIndex + close.length > limit) {
            limit = start
            break
          }
          open.lastIndex = closeIndex + close.length
          continue
        }
      } else {
        const rest = pending.slice(afterOpen)
        if (pending.length - start <= maxSpan && (allowNewline || !rest.includes('\n'))) {
          limit = start
          break
        }
      }
      open.lastIndex = afterOpen
    }
    if (limit <= 0) return 0
  }

  // 3. Do not split inside an incomplete opening tag marker at the tail of pending.
  const prefixScanStart = Math.max(0, limit - 12)
  for (let index = prefixScanStart; index < limit; index++) {
    const ch = pending[index]
    if ((ch === '<' || ch === '[') && isPotentialOpeningTagPrefix(pending.slice(index))) {
      limit = index
      break
    }
  }
  if (limit <= 0) return 0

  // 4. Do not slice inside a single %XX or \uXXXX escape sequence (or contiguous \uXXXX escape run).
  const percentWindowStart = Math.max(0, limit - 2)
  for (let index = limit - 1; index >= percentWindowStart; index--) {
    if (pending[index] === '%' && /^%[\da-f]{0,2}$/iu.test(pending.slice(index, Math.min(pending.length, index + 3)))) {
      if (index + 3 > limit) limit = index
      break
    }
  }
  const unicodeWindowStart = Math.max(0, limit - 6)
  for (let index = limit - 1; index >= unicodeWindowStart; index--) {
    if (pending[index] === '\\' && /^\\+u[\da-f]{0,4}/iu.test(pending.slice(index))) {
      let runStart = index
      while (runStart >= 6 && /^\\u[\da-f]{4}$/iu.test(pending.slice(runStart - 6, runStart)) && index - runStart < 512) {
        runStart -= 6
      }
      limit = runStart
      break
    }
  }
  if (limit <= 0) return 0

  // 5. Never split a CRLF pair or UTF-16 surrogate pair in half.
  if (limit > 0 && pending.charCodeAt(limit - 1) === 0x0d && pending.charCodeAt(limit) === 0x0a) {
    limit -= 1
  }
  if (limit > 0 && isHighSurrogate(pending.charCodeAt(limit - 1))) {
    limit -= 1
  }
  return limit
}

function sanitizeStreamChunk(
  emit: string,
  sanitizeText: ((text: string) => string) | undefined,
  isFirst: boolean,
  isFinal: boolean,
): string {
  if (!sanitizeText) return emit
  if (isFirst && isFinal) return sanitizeText(emit)

  const leadingMatch = /^[ \t\r\n]+/u.exec(emit)
  const leading = leadingMatch ? leadingMatch[0] : ''
  const rest = emit.slice(leading.length)

  if (!rest) {
    if (isFirst || isFinal) return ''
    return emit.replace(/\r\n/gu, '\n')
  }

  if (isFinal) {
    const cleaned = sanitizeText(rest)
    if (!cleaned) return ''
    return leading.replace(/\r\n/gu, '\n') + cleaned
  }

  const trailingMatch = /[ \t\r\n]+$/u.exec(rest)
  const trailing = trailingMatch ? trailingMatch[0] : ''
  const core = trailing ? rest.slice(0, rest.length - trailing.length) : rest
  const cleaned = sanitizeText(core)
  if (!cleaned) {
    if (isFirst) return ''
    if (leading && trailing) return leading.replace(/\r\n/gu, '\n')
    return ''
  }
  const prefix = isFirst ? '' : leading.replace(/\r\n/gu, '\n')
  const suffix = trailing.replace(/\r\n/gu, '\n')
  return prefix + cleaned + suffix
}

export function createSlidingStreamScreener(options: SlidingStreamScreenerOptions = {}): SlidingStreamScreener {
  const { allowsText, sanitizeText } = options
  const baseHoldback = resolveStreamHoldbackChars(allowsText)
  const holdbackChars = options.holdbackChars !== undefined && Number.isFinite(options.holdbackChars) && options.holdbackChars >= 0
    ? Math.trunc(options.holdbackChars)
    : Math.max(baseHoldback, sanitizeText ? 64 : 0)

  let fullRawText = ''
  let pending = ''
  let emittedSoFar = ''
  let emittedTail = ''
  let rawTail = ''
  let hasEmitted = false
  let blocked = false
  let flushed = false
  const rawDeltas: string[] = []

  function rejectStream(): void {
    blocked = true
    pending = ''
    rawDeltas.length = 0
  }

  return {
    push(delta: string): string[] {
      if (!delta || blocked || flushed) return []
      fullRawText += delta
      if (!hasEmitted) rawDeltas.push(delta)
      pending += delta

      if (pending.length <= holdbackChars) return []

      // Screen the overlapping window BEFORE emitting any prefix so a split secret cannot leak.
      if (allowsText?.(rawTail + pending) === false ||
          (emittedTail !== rawTail && allowsText?.(emittedTail + pending) === false)) {
        rejectStream()
        return []
      }

      const splitAt = findSafeSplitIndex(pending, pending.length - holdbackChars)
      if (splitAt <= 0) return []

      const rawEmit = pending.slice(0, splitAt)
      const rest = pending.slice(splitAt)
      const chunk = sanitizeStreamChunk(rawEmit, sanitizeText, !hasEmitted, false)

      if (!chunk) {
        pending = rest
        if (holdbackChars > 0) rawTail = (rawTail + rawEmit).slice(-holdbackChars)
        return []
      }

      if (allowsText?.(emittedTail + chunk) === false) {
        rejectStream()
        return []
      }

      pending = rest
      hasEmitted = true
      rawDeltas.length = 0
      emittedSoFar += chunk
      if (holdbackChars > 0) {
        rawTail = (rawTail + rawEmit).slice(-holdbackChars)
        emittedTail = (emittedTail + chunk).slice(-holdbackChars)
      }
      return [chunk]
    },

    flush(flushOptions?: SlidingStreamFlushOptions): SlidingStreamFlushResult {
      if (flushed) return { deltas: [], finalText: emittedSoFar, blocked }
      flushed = true

      // Defense-in-depth check on the entire assembled raw text and overlapping tail.
      if (!blocked && (
        allowsText?.(fullRawText) === false ||
        (pending && (
          allowsText?.(rawTail + pending) === false ||
          (emittedTail !== rawTail && allowsText?.(emittedTail + pending) === false)
        ))
      )) {
        rejectStream()
      }

      if (!hasEmitted) {
        hasEmitted = true
        pending = ''
        if (blocked) {
          emittedSoFar = BLOCKED_TEXT
          rawDeltas.length = 0
          return { deltas: [emittedSoFar], finalText: emittedSoFar, blocked: true }
        }
        const rawForFinal = flushOptions?.trimTrailingHorizontalSpace
          ? fullRawText.replace(/[ \t]+$/u, '')
          : fullRawText
        if (allowsText?.(rawForFinal) === false) {
          blocked = true
          emittedSoFar = BLOCKED_TEXT
          rawDeltas.length = 0
          return { deltas: [emittedSoFar], finalText: emittedSoFar, blocked: true }
        }
        const finalText = sanitizeText ? sanitizeText(rawForFinal) : rawForFinal
        if (finalText !== rawForFinal && allowsText?.(finalText) === false) {
          blocked = true
          emittedSoFar = BLOCKED_TEXT
          rawDeltas.length = 0
          return { deltas: [emittedSoFar], finalText: emittedSoFar, blocked: true }
        }
        emittedSoFar = finalText
        const deltas = finalText === fullRawText
          ? rawDeltas.filter(item => item.length > 0)
          : (finalText ? [finalText] : [])
        rawDeltas.length = 0
        return { deltas, finalText, blocked: false }
      }

      if (blocked) {
        const notice = `\n\n${BLOCKED_TEXT}`
        emittedSoFar += notice
        pending = ''
        return { deltas: [notice], finalText: emittedSoFar, blocked: true }
      }

      const remaining = flushOptions?.trimTrailingHorizontalSpace
        ? pending.replace(/[ \t]+$/u, '')
        : pending
      pending = ''
      const tail = sanitizeStreamChunk(remaining, sanitizeText, false, true)
      if (tail && (allowsText?.(emittedTail + tail) === false || allowsText?.(emittedSoFar + tail) === false)) {
        blocked = true
        const notice = `\n\n${BLOCKED_TEXT}`
        emittedSoFar += notice
        return { deltas: [notice], finalText: emittedSoFar, blocked: true }
      }
      if (tail) {
        emittedSoFar += tail
        if (holdbackChars > 0) emittedTail = (emittedTail + tail).slice(-holdbackChars)
      }
      return { deltas: tail ? [tail] : [], finalText: emittedSoFar, blocked: false }
    },
  }
}
