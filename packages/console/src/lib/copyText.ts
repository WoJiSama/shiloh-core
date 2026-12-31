/**
 * Copy plain text to the system clipboard.
 * Uses the async Clipboard API when available and falls back to a hidden
 * textarea + execCommand('copy') for non-HTTPS LAN environments.
 * Never throws; returns true only when copying succeeded.
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to legacy selection copy (e.g. NotAllowedError on HTTP LAN origins).
    }
  }
  return fallbackCopyText(text)
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false
  if (typeof document.execCommand !== 'function') return false

  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const scrollX = typeof window !== 'undefined' ? window.scrollX : 0
  const scrollY = typeof window !== 'undefined' ? window.scrollY : 0

  const field = document.createElement('textarea')
  field.value = text
  field.readOnly = true
  field.setAttribute('aria-hidden', 'true')
  field.tabIndex = -1
  field.style.position = 'fixed'
  field.style.top = '-9999px'
  field.style.left = '-9999px'
  field.style.width = '1px'
  field.style.height = '1px'
  field.style.padding = '0'
  field.style.border = '0'
  field.style.opacity = '0'
  field.style.pointerEvents = 'none'

  document.body.appendChild(field)
  try {
    if (typeof field.focus === 'function') {
      try {
        field.focus({ preventScroll: true })
      } catch {
        field.focus()
      }
    }
    field.select()
    field.setSelectionRange?.(0, text.length)
    return document.execCommand('copy') === true
  } catch {
    return false
  } finally {
    field.remove()
    if (active && active.isConnected) {
      try {
        active.focus({ preventScroll: true })
      } catch {
        active.focus()
      }
    }
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
        window.scrollTo(scrollX, scrollY)
      }
    }
  }
}
