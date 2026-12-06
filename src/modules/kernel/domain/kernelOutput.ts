import { detectInternalStatusLeaks } from '../../conversation/domain/internalStatusLeak.js'
import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'

const blocked = '[内容包含敏感凭据，已拦截]'

export function protectKernelText(
  text: string,
  allowsText?: (text: string) => boolean,
  sanitizeText?: (text: string) => string,
): string {
  if (allowsText?.(text) === false) return blocked
  const clean = sanitizeText?.(text) ?? text
  return clean !== text && allowsText?.(clean) === false ? blocked : clean
}

export function screenKernelTraceIdentifier(text: string, allowsText?: (text: string) => boolean): string {
  try {
    return protectKernelText(text, value => allowsText?.(value) !== false &&
      !detectInternalStatusLeaks(value).some(match => match.kinds.includes('credential')))
  } catch {
    return blocked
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
      if (allowsText?.(sanitized) === false) return blocked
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
