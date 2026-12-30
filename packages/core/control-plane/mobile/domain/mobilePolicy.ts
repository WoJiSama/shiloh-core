import type { MobilePushPayload } from '../../../../plugin-sdk/contracts/mobileCompanion.js'
import { SEVERITY_RANK } from '../../events/domain/eventPolicy.js'

function isDeepLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() !== value || /[\\\u0000-\u001f\u007f-\u009f]/u.test(value)) return false
  if (value.startsWith('/')) return !value.startsWith('//')
  if (!/^(?:https|jarvis):\/\/.+/iu.test(value)) return false
  try { new URL(value); return true } catch { return false }
}

export function validateMobilePushPayload(payload: MobilePushPayload): MobilePushPayload {
  const { id, title, body, severity, category, deepLink, dedupeKey, occurredAt } = payload
  if (typeof title !== 'string' || !title.trim() || title.length > 160) throw new TypeError('Invalid push title')
  if (typeof body !== 'string' || !body.trim() || body.length > 2000) throw new TypeError('Invalid push body')
  if (typeof severity !== 'string' || !Object.hasOwn(SEVERITY_RANK, severity)) throw new TypeError('Invalid push severity')
  if (deepLink !== undefined && !isDeepLink(deepLink)) throw new TypeError('Invalid push deep link')
  if (dedupeKey !== undefined && (typeof dedupeKey !== 'string' || !dedupeKey.trim())) throw new TypeError('Invalid push dedupe key')
  return Object.freeze({ title, body, severity,
    ...(id === undefined ? {} : { id }), ...(category === undefined ? {} : { category }),
    ...(deepLink === undefined ? {} : { deepLink }), ...(dedupeKey === undefined ? {} : { dedupeKey }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
  })
}
