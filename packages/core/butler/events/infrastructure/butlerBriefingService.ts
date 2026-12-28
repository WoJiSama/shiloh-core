import { resolve, sep } from 'node:path'
import type {
  ButlerBriefingKind,
  ButlerBriefingReport,
  ButlerBriefingServicePort,
  ButlerBriefingSettings,
} from '../../../../plugin-sdk/contracts/butlerBrain.js'
import type { DeviceNodeGateway } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort } from '../../../contracts/deviceOta.js'
import type { UnifiedStoragePort } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import type { PersonaVoiceRenderer } from '../../../../plugin-sdk/contracts/voiceRender.js'
import { isWithinOwnerQuietHours } from '../../../../plugin-sdk/modules/shared/domain/quietHours.js'
import { createAtomicJsonFile } from '../../../kernel/modules/storage/infrastructure/atomicJsonFile.js'

interface QuietHours {
  readonly enabled: boolean
  readonly sleepFrom: number
  readonly sleepTo: number
  readonly timezoneOffsetHours: number
}

export interface ButlerBriefingServiceOptions {
  readonly listContinuation?: () => readonly string[]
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

export interface ButlerBriefingService extends ButlerBriefingServicePort {
  waitForIdle(): Promise<void>
}

const activeScheduledSlotsByFile = new Map<string, Set<string>>()

function normalizeStateKey(stateFilePath: string): string {
  const resolved = resolve(stateFilePath)
  return sep === '\\' ? resolved.toLowerCase() : resolved
}

export function createButlerBriefingService(options: ButlerBriefingServiceOptions): ButlerBriefingService {
  const {
    storage: { commitments }, stateFilePath, agentId, ownerUserId, deviceGateway, getCrossDeviceOrchestrator,
    getSettings, getQuietHours, deliverBriefing, listRecentGoalFindings, voiceRenderer, pollIntervalMs = 60_000, now = Date.now,
  } = options
  const file = stateFilePath === undefined ? undefined : createAtomicJsonFile(stateFilePath, decodeState, emptyState)
  const fileKey = stateFilePath === undefined ? undefined : normalizeStateKey(stateFilePath)
  const localActiveSlots = new Set<string>()
  let localState = emptyState()
  let pendingUpdate = Promise.resolve()
  let lifecycle = new AbortController()
  let timer: ReturnType<typeof setInterval> | undefined
  let scheduledRun: Promise<ButlerBriefingReport | null> | undefined
  const activeRuns = new Set<Promise<unknown>>()

  function getActiveSlots(): Set<string> {
    if (fileKey === undefined) return localActiveSlots
    let slots = activeScheduledSlotsByFile.get(fileKey)
    if (!slots) {
      slots = new Set()
      activeScheduledSlotsByFile.set(fileKey, slots)
    }
    return slots
  }

  function releaseScheduledSlot(slotKey: string): void {
    const slots = fileKey === undefined ? localActiveSlots : activeScheduledSlotsByFile.get(fileKey)
    if (!slots) return
    slots.delete(slotKey)
    if (fileKey !== undefined && slots.size === 0) activeScheduledSlotsByFile.delete(fileKey)
  }

  function trackRun<T>(promise: Promise<T>): Promise<T> {
    activeRuns.add(promise)
    const cleanup = () => { activeRuns.delete(promise) }
    promise.then(cleanup, cleanup)
    return promise
  }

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
    kind: ButlerBriefingKind,
    at: number,
    settings: ButlerBriefingSettings,
    quietHours: QuietHours,
    { deliver = true, force, signal }: GenerateOptions = {},
    scheduledDay?: string,
    scheduledSlotKey?: string,
  ): Promise<ButlerBriefingReport> {
    let slotReleased = false
    const releaseSlot = () => {
      if (slotReleased || !scheduledSlotKey) return
      slotReleased = true
      releaseScheduledSlot(scheduledSlotKey)
    }

    try {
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

      const bullets: string[] = kind === 'morning' ? [...options.listContinuation?.() ?? []] : []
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
      const suppressedByQuietHours = deliver && !force && settings.respectQuietHours && isWithinOwnerQuietHours(at, quietHours)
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

      // Persist the scheduled slot before attempting delivery, including in quiet hours,
      // while holding the state lock only for the brief atomic write.
      await withState(async current => {
        const next: BriefingState = {
          ...current,
          lastReport: report,
          ...(scheduledDay && kind === 'morning' && (current.lastMorningDay === null || scheduledDay > current.lastMorningDay)
            ? { lastMorningDay: scheduledDay }
            : {}),
          ...(scheduledDay && kind === 'evening' && (current.lastEveningDay === null || scheduledDay > current.lastEveningDay)
            ? { lastEveningDay: scheduledDay }
            : {}),
        }
        await saveState(next)
        releaseSlot()
      })

      if (!deliver || suppressedByQuietHours || !deliverBriefing || signal?.aborted) return report
      let delivered: boolean
      try {
        delivered = await deliverBriefing(report, signal)
      } catch {
        return report
      }
      if (!delivered) return report
      const deliveredReport: ButlerBriefingReport = { ...report, delivered: true }
      await withState(async current => {
        const nextReport = current.lastReport && current.lastReport.generatedAt > deliveredReport.generatedAt
          ? current.lastReport
          : deliveredReport
        await saveState({ ...current, lastReport: nextReport })
      })
      return deliveredReport
    } finally {
      releaseSlot()
    }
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

    const claimed = await withState(async state => {
      if (runOptions?.signal?.aborted) return null
      const activeSlots = getActiveSlots()
      if (morningDue && (state.lastMorningDay === null || dayKey > state.lastMorningDay)) {
        const slotKey = `morning:${dayKey}`
        if (!activeSlots.has(slotKey)) {
          activeSlots.add(slotKey)
          return { kind: 'morning' as const, slotKey }
        }
      }
      if (eveningDue && (state.lastEveningDay === null || dayKey > state.lastEveningDay)) {
        const slotKey = `evening:${dayKey}`
        if (!activeSlots.has(slotKey)) {
          activeSlots.add(slotKey)
          return { kind: 'evening' as const, slotKey }
        }
      }
      return null
    })
    if (!claimed) return null

    return trackRun(generateReport(claimed.kind, at, settings, quietHours, runOptions, dayKey, claimed.slotKey))
  }

  return {
    generateBriefing(kind, runOptions) {
      const at = runOptions?.now ?? now()
      return trackRun(generateReport(kind, at, getSettings(), getQuietHours(), runOptions))
    },
    tick,
    getLastReport() {
      return file ? file.loadSync().lastReport : localState.lastReport
    },
    start() {
      if (timer !== undefined) return
      if (lifecycle.signal.aborted) lifecycle = new AbortController()
      timer = setInterval(() => {
        if (scheduledRun) return
        scheduledRun = tick({ signal: lifecycle.signal }).catch(() => null).finally(() => { scheduledRun = undefined })
      }, pollIntervalMs)
      timer.unref()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
      lifecycle.abort()
    },
    async waitForIdle() {
      while (activeRuns.size > 0 || scheduledRun) {
        const pending: Promise<unknown>[] = [...activeRuns]
        if (scheduledRun) pending.push(scheduledRun)
        await Promise.allSettled(pending)
      }
      await withState(async () => {})
    },
  }
}
