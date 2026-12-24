import type {
  ButlerBriefingKind,
  ButlerBriefingReport,
  ButlerBriefingServicePort,
  ButlerBriefingSettings,
} from '../../../contracts/butlerBrain.js'
import type { DeviceNodeGateway } from '../../../contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort } from '../../../contracts/deviceOta.js'
import type { UnifiedStoragePort } from '../../../contracts/unifiedStorage.js'
import type { PersonaVoiceRenderer } from '../../persona/infrastructure/personaVoiceRenderer.js'
import { isSleeping, isValidRhythmWindow } from '../../simulation/domain/rhythm.js'
import { createAtomicJsonFile } from '../../storage/infrastructure/atomicJsonFile.js'

interface QuietHours {
  readonly enabled: boolean
  readonly sleepFrom: number
  readonly sleepTo: number
  readonly timezoneOffsetHours: number
}

export interface ButlerBriefingServiceOptions {
  readonly storage: UnifiedStoragePort
  readonly stateFilePath?: string
  readonly agentId: string
  readonly ownerUserId: string
  readonly deviceGateway: DeviceNodeGateway
  readonly getCrossDeviceOrchestrator?: () => CrossDeviceOrchestratorPort | undefined
  readonly listRecentGoalFindings?: () => Promise<readonly { readonly title: string; readonly summary: string; readonly ranAt: number }[]>
  readonly getSettings: () => ButlerBriefingSettings
  readonly getQuietHours: () => QuietHours
  readonly deliverBriefing?: (report: ButlerBriefingReport, signal?: AbortSignal) => Promise<boolean>
  readonly voiceRenderer?: PersonaVoiceRenderer
  readonly pollIntervalMs?: number
  readonly now?: () => number
}

type GenerateOptions = NonNullable<Parameters<ButlerBriefingServicePort['generateBriefing']>[1]>
type TickOptions = NonNullable<Parameters<ButlerBriefingServicePort['tick']>[0]>

interface BriefingState {
  readonly schema: 1
  readonly lastMorningDay: string | null
  readonly lastEveningDay: string | null
  readonly lastReport: ButlerBriefingReport | null
}

function emptyState(): BriefingState {
  return { schema: 1, lastMorningDay: null, lastEveningDay: null, lastReport: null }
}

function decodeState(input: unknown): BriefingState {
  if (!input || typeof input !== 'object') throw new TypeError('Invalid briefing state')
  const { schema, lastMorningDay, lastEveningDay, lastReport } = input as BriefingState
  const validDay = (day: unknown) => day === null || (typeof day === 'string' && /^\d{4,6}-\d{2}-\d{2}$/u.test(day))
  if (schema !== 1 || !validDay(lastMorningDay) || !validDay(lastEveningDay)) throw new TypeError('Invalid briefing state')
  if (lastReport !== null && (!lastReport || (lastReport.kind !== 'morning' && lastReport.kind !== 'evening' && lastReport.kind !== 'manual') ||
      !Number.isSafeInteger(lastReport.generatedAt) || typeof lastReport.title !== 'string' || typeof lastReport.content !== 'string' ||
      typeof lastReport.delivered !== 'boolean' || typeof lastReport.suppressedByQuietHours !== 'boolean' || !lastReport.stats ||
      !['upcomingCommitments', 'pendingApprovals', 'onlineDevices', 'offlineDevices', 'recentTasks'].every(key => {
        const count = lastReport.stats[key as keyof ButlerBriefingReport['stats']]
        return Number.isSafeInteger(count) && count >= 0
      }))) throw new TypeError('Invalid saved briefing report')
  return { schema, lastMorningDay, lastEveningDay, lastReport }
}

const HOUR_MS = 3_600_000
const TITLES: Record<ButlerBriefingKind, string> = {
  morning: '希洛晨报',
  evening: '希洛晚间复盘',
  manual: '希洛即时简报',
}

function localTime(now: number, timezoneOffsetHours: number): { dayKey: string; hour: number } {
  const date = new Date(now + timezoneOffsetHours * HOUR_MS)
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return { dayKey: `${year}-${month}-${day}`, hour: date.getUTCHours() }
}

function itemTitles(items: readonly { readonly title: string }[]): string {
  const titles = items.slice(0, 3).map(item => item.title.trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean)
  return titles.length ? `（${titles.join('、')}${items.length > 3 ? '等' : ''}）` : ''
}

export function createButlerBriefingService(options: ButlerBriefingServiceOptions): ButlerBriefingServicePort {
  const {
    storage: { commitments }, stateFilePath, agentId, ownerUserId, deviceGateway, getCrossDeviceOrchestrator,
    getSettings, getQuietHours, deliverBriefing, listRecentGoalFindings, voiceRenderer, pollIntervalMs = 60_000, now = Date.now,
  } = options
  const file = stateFilePath === undefined ? undefined : createAtomicJsonFile(stateFilePath, decodeState, emptyState)
  let localState = emptyState()
  let pendingUpdate = Promise.resolve()
  let timer: ReturnType<typeof setInterval> | undefined
  let scheduledRun: Promise<ButlerBriefingReport | null> | undefined

  function withState<Result>(update: (state: BriefingState) => Promise<Result>): Promise<Result> {
    if (file) return file.serialize(async () => update(await file.load()))
    const result = pendingUpdate.then(() => update(localState))
    pendingUpdate = result.then(() => undefined, () => undefined)
    return result
  }

  async function saveState(state: BriefingState): Promise<void> {
    if (file) await file.replace(state)
    else localState = state
  }

  async function generateReport(
    state: BriefingState,
    kind: ButlerBriefingKind,
    at: number,
    settings: ButlerBriefingSettings,
    quietHours: QuietHours,
    { deliver = true, force, signal }: GenerateOptions = {},
    scheduledDay?: string,
  ): Promise<ButlerBriefingReport> {
    if (!Number.isSafeInteger(at) || !Object.hasOwn(TITLES, kind)) throw new TypeError('Invalid briefing request')
    const records = await commitments.list({ agentId, statuses: ['pending', 'awaiting_approval', 'unknown'], limit: 100 })
    const upcoming = records.filter(item => item.status === 'pending' && item.scheduleAt >= at && item.scheduleAt <= at + 24 * HOUR_MS)
    const approvals = records.filter(item => item.status === 'awaiting_approval')
    const unknown = records.filter(item => item.status === 'unknown')

    const devices = (deviceGateway.listKnownDevices?.() ?? deviceGateway.listConnectedDevices().map(device => ({
      ownerUserId: device.ownerUserId,
      online: true,
    }))).filter(device => device.ownerUserId === ownerUserId)
    const onlineDevices = devices.filter(device => device.online).length
    const offlineDevices = devices.length - onlineDevices
    const tasks = (getCrossDeviceOrchestrator?.()?.listTasks({ ownerUserId, limit: 10 }) ?? [])
      .filter(task => task.ownerUserId === ownerUserId)

    const bullets: string[] = []
    if (settings.includeCommitments) {
      if (upcoming.length) bullets.push(`- 未来 24 小时有 ${upcoming.length} 项提醒与承诺${itemTitles(upcoming)}。`)
      if (approvals.length) bullets.push(`- 待审批 ${approvals.length} 项${itemTitles(approvals)}。`)
      if (unknown.length) bullets.push(`- 待核实 ${unknown.length} 项${itemTitles(unknown)}。`)
    }
    if (settings.includeDevices && devices.length) {
      bullets.push(`- 设备有 ${onlineDevices} 台在线，${offlineDevices} 台离线。`)
    }
    if (settings.includeTasks && tasks.length) {
      bullets.push(`- 近期跨设备任务 ${tasks.length} 项${itemTitles(tasks)}。`)
    }
    const findings = await listRecentGoalFindings?.().catch(() => []) ?? []
    const goalBullets = new Set<string>()
    const recent = findings.filter(item => item.ranAt >= at - 24 * HOUR_MS && item.ranAt <= at && item.summary.trim())
      .sort((a, b) => b.ranAt - a.ranAt)
    for (const finding of recent) {
      const title = finding.title.trim().replace(/\s+/gu, ' ').slice(0, 60)
      const summary = finding.summary.trim().replace(/\s+/gu, ' ').slice(0, 180)
      goalBullets.add(`- 目标进展「${title}」：${summary}`)
      if (goalBullets.size === 3) break
    }
    bullets.push(...goalBullets)

    const title = TITLES[kind]
    const stats = {
      upcomingCommitments: upcoming.length,
      pendingApprovals: approvals.length + unknown.length,
      onlineDevices,
      offlineDevices,
      recentTasks: tasks.length,
    }
    const fallbackContent = `${title}\n\n${bullets.length ? bullets.join('\n') : '目前暂无需要留意的事项。'}`
    const suppressedByQuietHours = deliver && !force && settings.respectQuietHours && quietHours.enabled
      && isValidRhythmWindow(quietHours) && isSleeping(localTime(at, quietHours.timezoneOffsetHours).hour, quietHours)
    let content = fallbackContent
    if (voiceRenderer && !suppressedByQuietHours && !signal?.aborted && (bullets.length > 0 || kind === 'morning' || kind === 'evening')) {
      try {
        const rendered = await voiceRenderer.render({
          kind: kind === 'evening' ? 'evening_briefing' : 'morning_briefing',
          facts: { kind, items: bullets, itemCount: bullets.length, stats },
          fallbackText: fallbackContent,
          maxChars: 650,
          ...(signal ? { signal } : {}),
        })
        if (rendered.text.trim()) content = rendered.text
      } catch {
        content = fallbackContent
      }
    }
    const report: ButlerBriefingReport = {
      kind,
      generatedAt: at,
      title,
      content,
      delivered: false,
      suppressedByQuietHours,
      stats,
    }

    const next: BriefingState = { ...state, lastReport: report,
      ...(scheduledDay && kind === 'morning' ? { lastMorningDay: scheduledDay } : {}),
      ...(scheduledDay && kind === 'evening' ? { lastEveningDay: scheduledDay } : {}) }
    // Persist the scheduled slot before attempting delivery, including in quiet hours.
    await saveState(next)
    if (!deliver || suppressedByQuietHours || !deliverBriefing || signal?.aborted) return report
    let delivered: boolean
    try {
      delivered = await deliverBriefing(report, signal)
    } catch {
      return report
    }
    if (!delivered) return report
    const deliveredReport = { ...report, delivered: true }
    await saveState({ ...next, lastReport: deliveredReport })
    return deliveredReport
  }

  async function tick(runOptions?: TickOptions): Promise<ButlerBriefingReport | null> {
    const settings = getSettings()
    if (!settings.enabled || runOptions?.signal?.aborted) return null

    const at = runOptions?.now ?? now()
    const quietHours = getQuietHours()
    const { dayKey, hour } = localTime(at, quietHours.timezoneOffsetHours)
    const morningDue = settings.morningEnabled && hour === settings.morningHour
    const eveningDue = settings.eveningEnabled && hour === settings.eveningHour
    if (!morningDue && !eveningDue) return null
    return withState(async state => {
      if (runOptions?.signal?.aborted) return null
      if (morningDue && (state.lastMorningDay === null || dayKey > state.lastMorningDay)) {
        return generateReport(state, 'morning', at, settings, quietHours, runOptions, dayKey)
      }
      if (eveningDue && (state.lastEveningDay === null || dayKey > state.lastEveningDay)) {
        return generateReport(state, 'evening', at, settings, quietHours, runOptions, dayKey)
      }
      return null
    })
  }

  return {
    generateBriefing(kind, runOptions) {
      const at = runOptions?.now ?? now()
      return withState(state => generateReport(state, kind, at, getSettings(), getQuietHours(), runOptions))
    },
    tick,
    getLastReport() {
      return file ? file.loadSync().lastReport : localState.lastReport
    },
    start() {
      if (timer !== undefined) return
      timer = setInterval(() => {
        if (scheduledRun) return
        scheduledRun = tick().catch(() => null).finally(() => { scheduledRun = undefined })
      }, pollIntervalMs)
      timer.unref()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
    },
  }
}
