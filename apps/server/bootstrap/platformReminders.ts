import { randomUUID } from 'node:crypto'
import { createJarvisOwnerBridge } from '../../../packages/core/control-plane/events/infrastructure/jarvisOwnerBridge.js'
import { createProactiveScheduler } from '../../../packages/core/control-plane/events/infrastructure/proactiveScheduler.js'
import { isPlatformReminder } from '../../../packages/core/contracts/modules/storage/domain/commitmentManagement.js'
import { shouldDeferForQuietHours } from '../../../packages/core/control-plane/events/domain/eventPolicy.js'
import { sanitizeFinalReplyText } from '../../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import type { JarvisSettingsData } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import type { UnifiedStoragePort } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import type { MobilePushRouter } from '../../../packages/core/control-plane/mobile/infrastructure/mobilePushRouter.js'
import type { openPlatformChannels } from './platformChannels.js'

/** Only records explicitly authorized for the platform worker may leave this partition. */
export function createPlatformReminders(options: {
  storage: UnifiedStoragePort
  agentId: string
  ownerUserId: string
  signal: AbortSignal
  channels: Pick<Awaited<ReturnType<typeof openPlatformChannels>>, 'nodeIds' | 'notifyNode'>
  current(): boolean
  authorize(): Promise<void>
  allowsText(text: string): boolean
  settings(): Promise<JarvisSettingsData>
  alert(message: string, key: string): Promise<void>
  now?: () => number
}) {
  const { storage, agentId, ownerUserId, channels, signal, now = Date.now } = options
  let offset = 0
  const router: MobilePushRouter = {
    async send(payload, request) {
      await options.authorize()
      const settings = await options.settings()
      const at = now()
      const quiet = shouldDeferForQuietHours({
        severity: payload.severity, now: at, quietHours: settings.quietHours.enabled ? settings.quietHours : null,
      })
      const text = sanitizeFinalReplyText(payload.title + '\n' + payload.body)
      const nodes = channels.nodeIds.filter(node => !request?.excludeTargets?.includes('webhook:' + node))
      return Promise.all(nodes.map(async targetId => {
        const target = { channel: 'webhook' as const, targetId }
        if (!options.current() || signal.aborted || !text || !options.allowsText(text)) {
          return { ...target, delivered: false, status: 'unknown' as const }
        }
        if (quiet.defer || settings.doNotDisturb) return { ...target, delivered: false, status: 'deferred' as const,
          deferredForQuietHours: true, wakeAt: quiet.wakeAt ?? at + 300_000 }
        const outcome = await channels.notifyNode(targetId, { kind: 'notification', text }).catch(() => 'unknown' as const)
        return { ...target, delivered: outcome === 'sent',
          status: outcome === 'sent' ? 'delivered' as const : outcome === 'failed' ? 'rejected' as const : 'unknown' as const }
      }))
    },
  }
  const bridge = createJarvisOwnerBridge({ storage, agentId, ownerUserId, now, scopedOwner: true, getPushRouter: () => router })
  return createProactiveScheduler({
    storage, agentId, platformOwnerUserId: ownerUserId, now, leaseOwner: 'platform-reminders-' + randomUUID(),
    batchLimit: 3, getTimezoneOffsetHours: () => offset,
    async dispatchCommitment(record) {
      if (!options.current() || !isPlatformReminder(record, agentId, ownerUserId) ||
        !options.allowsText(record.title) || !options.allowsText(record.payloadJson)) {
        return { status: 'unknown', reason: 'platform_reminder_unavailable' }
      }
      await options.authorize()
      offset = (await options.settings()).quietHours.timezoneOffsetHours
      signal.throwIfAborted()
      const outcome = await bridge.dispatchScheduledCommitment(record, signal)
      if (outcome.status === 'unknown' || (outcome.status === 'failed' && !outcome.defer)) {
        const paused = outcome.status === 'failed' && !outcome.retryAt && record.kind === 'recurring_task'
        await options.alert(outcome.status === 'unknown' ? '提醒投递结果待核实。' : paused
          ? '周期提醒已暂停，请检查投递渠道。' : '提醒投递失败，请在任务页查看。',
          JSON.stringify([record.id, record.occurrenceAt ?? record.scheduleAt, outcome.status, paused])).catch(() => undefined)
      }
      return outcome
    },
  })
}
