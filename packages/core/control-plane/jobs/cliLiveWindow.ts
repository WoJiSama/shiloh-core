/** Keep a bounded suffix in memory. A protected value can span many tiny
 * transport frames. Do not release a frame until enough subsequent text has
 * been checked to rule out a protected value starting in that frame. */
export type LiveGuard = ((text: string) => boolean) & { readonly maxSecretLength?: number }
export const sensitiveCliText = /(?:bearer\s+|sk-[\w-]{8,}|eyJ[\w.-]{12,}|(?:token|password|api[_ -]?key|secret|authorization)\s*[:=]|-----BEGIN|[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f])/iu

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
