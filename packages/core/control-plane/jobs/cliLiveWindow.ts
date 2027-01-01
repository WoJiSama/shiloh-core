/** Keep a bounded suffix in memory. A protected value can span many tiny
 * transport frames. Do not release a frame until enough subsequent text has
 * been checked to rule out a protected value starting in that frame. */
export type LiveGuard = ((text: string) => boolean) & { readonly maxSecretLength?: number }
export const sensitiveCliText = /(?:bearer\s+|sk-[\w-]{8,}|eyJ[\w.-]{12,}|(?:token|password|api[_ -]?key|secret|authorization)\s*[:=]|-----BEGIN|[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f])/iu

// Only a complete plan can distinguish a monetary unit price from a token
// assignment. Never relax incremental redaction on the strength of a prefix.
// Keep these patterns in sync with the desktop plan guard in jobs.rs.
const planMarker = /bearer\s|sk-|eyJ[a-z0-9_.-]{12}|api[_ -]?key|access[_ -]?token|authorization|password|secret|-----begin|[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/iu
const tokenField = /token\s*[:=]/giu
const tokenPrice = /^token[ \t]*:[ \t]*(?:(?:US)?[$¥￥€£][ \t]*[0-9]+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?[ \t]*(?:元|美元|USD|CNY|RMB|EUR)|([0-9]+\.[0-9]+))(?:$|[\s,，。;；、)）]|\.(?:$|\s))/iu
const priceUnit = /(?:(?:^|[^a-z0-9_])per[ \t]+|每[ \t]*(?:(?:[0-9]+[km万千]?|百万|万|千|百)[ \t]*)?(?:个[ \t]*)?)$/iu
export function shareableWorkflowPlan(text: string) {
  if (!text.trim() || Buffer.byteLength(text) > 8192 || planMarker.test(text)) return false
  for (const match of text.matchAll(tokenField)) {
    if (/[A-Za-z0-9_-]/u.test(text[match.index - 1] ?? '')) return false
    const price = tokenPrice.exec(text.slice(match.index))
    // A bare decimal needs an explicit rate unit, e.g. "per token: 0.01".
    if (!price || (price[1] && !priceUnit.test(text.slice(0, match.index)))) return false
  }
  return true
}

export function cliLiveWindow(check: LiveGuard, publish: (text: string) => void) {
  const held: string[] = []
  let suffix = ''
  let bytes = 0
  let blocked = false

  function discard() {
    held.length = 0
    suffix = ''
  }
  function send() {
    const first = held.shift()!
    suffix = suffix.slice(first.length)
    try { publish(first) } catch { /* A viewer cannot change task execution. */ }
  }
  function push(text: string) {
    if (blocked || !text) return false
    const size = Buffer.byteLength(text)
    bytes += size
    if (bytes > 65536 || held.length >= 512 || size > 8192) {
      blocked = true
      discard()
      return false
    }
    const candidate = suffix + text
    try {
      if (sensitiveCliText.test(candidate) || !check(candidate)) {
        discard()
        return false
      }
      // At least one code unit of a value that starts inside the first frame
      // is already in it. Check the other N-1 before releasing that frame.
      const delay = Math.max(64, (check.maxSecretLength ?? 8192) - 1)
      // A long final answer can be returned to the handoff validator, but
      // terminal frames never include control characters or oversized payloads.
      if (size > 2048 || /[\t\r]/u.test(text)) {
        discard()
        return true
      }
      suffix = candidate
      held.push(text)
      while (held.length && suffix.length - held[0]!.length >= delay) send()
      return true
    } catch {
      discard()
      return false
    }
  }
  function finish() {
    try {
      if (!blocked && suffix && check(suffix) && !sensitiveCliText.test(suffix)) while (held.length) send()
    } catch { /* A guard failure cannot interrupt receipt handling. */ }
    finally { discard() }
  }
  return { push, discard, finish }
}
