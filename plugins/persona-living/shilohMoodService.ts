import type { KernelStreamEvent } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame, ShilohMoodKind } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { companionDisplayText, companionToolLabel } from '../../packages/plugin-sdk/modules/devices/domain/companionPresentation.js'

type MoodState = Pick<Extract<DeviceGatewayFrame, { type: 'companion_mood' }>, 'mood' | 'activity' | 'detail'>

export interface ShilohMoodSnapshot extends MoodState {
  readonly updatedAt: number
}

const happyDurationMs = 45_000
const thinking: MoodState = { mood: 'thinking', activity: 'thinking' }
const idle: MoodState = { mood: 'idle', activity: 'idle' }
const decayingMoods: ReadonlySet<ShilohMoodKind> = new Set([
  'happy', 'amused', 'curious', 'cozy', 'focused', 'sleepy',
])
const activityPriority: Record<MoodState['activity'], number> = { idle: 0, listening: 1, thinking: 2, working: 3, alert: 4 }

function classifyReply(text: string): ShilohMoodKind {
  if (/失败|错误|警告|异常|无法完成|\b(?:failed|warning|error|unable to complete)\b/iu.test(text)) return 'alert'
  if (/太好了|恭喜|成功|开心|谢谢|很高兴|辛苦了|做得好|🎉|😊|\b(?:congratulations|great news|well done|thank you|successfully)\b/iu.test(text)) return 'happy'
  return 'idle'
}

export function createShilohMoodService(options: {
  readonly isQuietHoursNow: () => boolean
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}) {
  const { isQuietHoursNow, allowsText, now = Date.now } = options
  const listeners = new Set<(snapshot: ShilohMoodSnapshot) => void>()
  const turns = new Map<symbol, MoodState>()
  let settled: MoodState | undefined
  let decay: ReturnType<typeof setTimeout> | undefined
  let baselineRefresh: ReturnType<typeof setInterval> | undefined
  let closed = false

  function withDetail(mood: MoodState['mood'], activity: MoodState['activity'], text: string): MoodState {
    const detail = companionDisplayText(text, allowsText, 240)
    return { mood, activity, ...(detail ? { detail } : {}) }
  }

  const baseline = () => isQuietHoursNow() ? withDetail('sleepy', 'idle', '安静时段') : idle
  let snapshot: ShilohMoodSnapshot = Object.freeze({ ...baseline(), updatedAt: now() })

  function refresh(): ShilohMoodSnapshot {
    if (closed) return snapshot
    let state: MoodState | undefined = settled?.activity === 'alert' ? settled : undefined
    for (const turn of turns.values()) {
      if (!state || activityPriority[turn.activity] >= activityPriority[state.activity]) state = turn
    }
    state ??= settled ?? baseline()
    if (state.mood !== snapshot.mood || state.activity !== snapshot.activity || state.detail !== snapshot.detail) {
      snapshot = Object.freeze({ ...state, updatedAt: now() })
      for (const listener of listeners) {
        try { listener(snapshot) } catch { /* Presentation observers must not interrupt a turn. */ }
      }
    }
    return snapshot
  }

  function settle(state?: MoodState): void {
    clearTimeout(decay)
    decay = undefined
    settled = state
    if (state && decayingMoods.has(state.mood)) {
      decay = setTimeout(() => settle(), happyDurationMs)
      decay.unref?.()
    }
    refresh()
  }

  function applyModelMood(mood: ShilohMoodKind, detail = ''): void {
    if (mood === 'alert') settle(withDetail('alert', 'alert', detail))
    else if (mood === 'working') settle(withDetail('working', 'working', detail))
    else if (mood === 'thinking') settle(withDetail('thinking', 'thinking', detail))
    else if (mood === 'idle') settle()
    else settle(withDetail(mood, 'idle', detail))
  }

  function startTurn() {
    const id = Symbol()
    const tools = new Map<string, string>()
    let approval = false
    if (!closed) {
      turns.set(id, thinking)
      settle()
    }

    function update(state: MoodState): void {
      turns.set(id, state)
      refresh()
    }

    return {
      onEvent(event: KernelStreamEvent): void {
        if (!turns.has(id)) return
        switch (event.type) {
          case 'tool_call_start': {
            const detail = companionToolLabel(event.name)
            tools.set(event.callId, detail)
            if (!approval) update(withDetail('working', 'working', detail))
            break
          }
          case 'tool_call_result': {
            tools.delete(event.callId)
            if (approval) break
            const activeTool = [...tools.values()].at(-1)
            if (event.status !== 'succeeded') update(withDetail('alert', 'alert', `${companionToolLabel(event.name)}异常`))
            else update(activeTool === undefined ? thinking : withDetail('working', 'working', activeTool))
            break
          }
          case 'approval_required':
            approval = true
            update(withDetail('alert', 'alert', `等待审批：${companionToolLabel(event.toolName)}`))
            break
          case 'error':
            update(withDetail('alert', 'alert', '回合执行失败'))
            break
          case 'turn_complete': {
            const state = turns.get(id)
            turns.delete(id)
            const { status, replyText, detectedMood } = event.result
            if (status === 'failed') settle(withDetail('alert', 'alert', '回合执行失败'))
            else if (status === 'awaiting_approval') settle(approval ? state : withDetail('alert', 'alert', '等待审批'))
            else if (status === 'completed') {
              if (detectedMood !== undefined) {
                applyModelMood(detectedMood, detectedMood === 'alert' ? '请留意回复' : '')
              } else {
                const mood = classifyReply(companionDisplayText(replyText, allowsText))
                if (mood === 'happy') settle({ mood, activity: 'idle' })
                else if (mood === 'alert') settle(withDetail('alert', 'alert', '请留意回复'))
                else settle()
              }
            } else refresh()
            break
          }
        }
      },
      close(): void {
        const state = turns.get(id)
        if (!turns.delete(id)) return
        if (state?.activity === 'alert') settle(state)
        else refresh()
      },
    }
  }

  return {
    startTurn,
    alert(detail = '') { if (!closed) settle(withDetail('alert', 'alert', detail)) },
    reportModelMood(mood: ShilohMoodKind, detail = '') { if (!closed) applyModelMood(mood, detail) },
    getSnapshot: refresh,
    subscribe(listener: (state: ShilohMoodSnapshot) => void) {
      if (!closed) {
        listeners.add(listener)
        baselineRefresh ??= setInterval(refresh, 60_000)
        baselineRefresh.unref?.()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          clearInterval(baselineRefresh)
          baselineRefresh = undefined
        }
      }
    },
    close() {
      if (closed) return
      closed = true
      clearTimeout(decay)
      clearInterval(baselineRefresh)
      decay = undefined
      baselineRefresh = undefined
      listeners.clear()
      turns.clear()
    },
  }
}
