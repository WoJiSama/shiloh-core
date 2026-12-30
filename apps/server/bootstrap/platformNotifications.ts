import type { DataScope, SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import type { openPlatformChannels } from './platformChannels.js'
import { morningDay, notificationRetryAt } from './notificationDelivery.js'
import type { readPlatformNotificationPolicy } from './platformPreferences.js'
import { digest } from './platformDispatch.js'

type Policy = Awaited<ReturnType<typeof readPlatformNotificationPolicy>>
type Channels = Pick<Awaited<ReturnType<typeof openPlatformChannels>>, 'notifyNode' | 'nodeIds'>
type Receipt = { node: string; state: 'sent' | 'failed' | 'unknown' }
interface NoticePayload { message: string; receipts?: Receipt[]; attempts?: number; retryAt?: number }
const partition = 'tenant_id=? AND owner_user_id=?'

/** The platform host already owns a durable notice queue. Keep the per-node
 * receipts in its versioned JSON payload. A negative timestamp freezes a
 * dispatch interrupted between the external call and the receipt commit. */
export async function flushPlatformNotices(options: {
  db: SqlDatabase
  scope: DataScope
  channels: Channels
  policy: () => Promise<Policy>
  enqueue: (kind: string, message: string, key: string) => Promise<void>
  online: () => number
  current: () => boolean
  alert: () => void
  now?: () => number
}) {
  const { db, scope, channels, current, policy, now = Date.now } = options
  if (!channels.nodeIds.length || !current()) return
  const keys = [scope.tenantId, scope.ownerUserId]
  const prefs = await policy()
  const day = morningDay(prefs.localDate, prefs.localTime, prefs.morningTime)
  if (prefs.morningBrief && day) {
    await options.enqueue('morning_report', '早上好。当前在线电脑 ' + options.online() + ' 台。', day)
  }
  if (prefs.quiet || !(prefs.alerts || prefs.morningBrief)) return
  const filter = prefs.alerts && prefs.morningBrief ? '' : prefs.alerts
    ? " AND notice_kind<>'morning_report'" : " AND notice_kind='morning_report'"
  const rows = await db.query<{ notice_id: string; notice_kind: string; payload_json: string }>(
    'SELECT notice_id,notice_kind,payload_json FROM platform_notices WHERE ' + partition + ' AND delivered_ms=0' + filter +
    " ORDER BY CASE WHEN notice_kind='morning_report' THEN 0 ELSE 1 END, created_ms DESC LIMIT 32", keys)
  for (const row of rows) {
    const morning = row.notice_kind === 'morning_report'
    const key = [...keys, row.notice_id]
    const data = JSON.parse(row.payload_json) as NoticePayload
    if ((data.retryAt ?? 0) > now()) continue
    const live = await policy()
    if (!current() || live.quiet || !(morning ? live.morningBrief : live.alerts)) continue
    if (morning) {
      const date = morningDay(live.localDate, live.localTime, live.morningTime)
      if (!date || row.notice_id !== digest('morning_report|' + date)) {
        await db.execute('UPDATE platform_notices SET delivered_ms=-1 WHERE ' + partition +
          ' AND notice_id=? AND delivered_ms=0', key)
        continue
      }
    }
    const destinations = data.receipts?.filter(item => item.state === 'failed').map(item => item.node) ?? channels.nodeIds
    const due = destinations.filter(node => channels.nodeIds.includes(node))
    const claimed = await db.execute('UPDATE platform_notices SET delivered_ms=-2 WHERE ' + partition +
      ' AND notice_id=? AND delivered_ms=0 AND payload_json=?', [...key, row.payload_json])
    if (!claimed || !current()) continue
    const fresh = await Promise.all(due.map(async node => ({
      node, state: await channels.notifyNode(node, { kind: morning ? 'morning_report' : 'notification', text: data.message })
        .catch(() => 'unknown' as const),
    })))
    const receipts = [...(data.receipts ?? []).filter(item => !due.includes(item.node)), ...fresh]
    const attempts = (data.attempts ?? 0) + 1
    const retryAt = receipts.some(item => item.state === 'failed') ? notificationRetryAt(attempts, now()) : 0
    const complete = receipts.length > 0 && receipts.every(item => item.state === 'sent')
    const delivered = retryAt ? 0 : complete ? now() : -1
    await db.execute('UPDATE platform_notices SET delivered_ms=?,payload_json=? WHERE ' + partition +
      ' AND notice_id=? AND delivered_ms=-2', [delivered, JSON.stringify({ ...data, attempts, receipts, retryAt }), ...key])
    if (!complete) options.alert()
  }
}
