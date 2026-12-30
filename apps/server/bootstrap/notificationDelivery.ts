import type { JarvisOwnerBridgeDeliveryReport } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'

/** Both hosts already resolve the owner's clock. UTC arithmetic here is on the local calendar. */
export function morningDay(localDate: string, localTime: string, scheduled: string): string | undefined {
  const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
  const age = minutes(localTime) - minutes(scheduled)
  if ((age + 1440) % 1440 >= 120) return
  return age >= 0 ? localDate : new Date(Date.parse(localDate + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10)
}

export function notificationRetryAt(attempt: number, now: number): number {
  return attempt === 1 ? now + 60_000 : attempt === 2 ? now + 300_000 : 0
}

export type DestinationState = 'sending' | 'failed' | 'sent' | 'unknown'
export function notificationReceipts(report: JarvisOwnerBridgeDeliveryReport) {
  const results = new Map<string, DestinationState>()
  for (const id of report.failedChannels) results.set(id, 'failed')
  for (const id of report.pendingChannels ?? []) results.set(id, 'unknown')
  for (const id of report.deferredChannels ?? []) results.set(id, 'failed')
  for (const id of report.unknownChannels ?? []) results.set(id, 'unknown')
  for (const id of report.deliveredChannels) results.set(id, 'sent')
  return results
}
