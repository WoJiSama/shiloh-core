/** 生物节律（纯函数）：作息窗口判定、分时活跃系数、深夜/旧消息提示。 */

import { isInHourWindow as isSleeping, type HourWindow as RhythmWindow } from '../../../../../packages/plugin-sdk/modules/shared/domain/quietHours.js'

export { isSleeping, type RhythmWindow }
export { isValidHourWindow as isValidRhythmWindow } from '../../../../../packages/plugin-sdk/modules/shared/domain/quietHours.js'

/** 分时活跃系数（乘在概率触发上）：深夜低、工作时间中、傍晚高——像真人的在线曲线 */
export function activityFactor(hour: number): number {
  if (hour >= 1 && hour < 6) return 0.15
  if (hour >= 6 && hour < 9) return 0.7
  if (hour >= 9 && hour < 12) return 1.0
  if (hour >= 12 && hour < 14) return 0.6
  if (hour >= 14 && hour < 18) return 1.0
  if (hour >= 18 && hour < 23) return 1.2
  return 0.7 // 23-1 收尾时段
}

/** 睡眠时间内的语气提示。 */
export function sleepinessNote(hour: number, rhythm: RhythmWindow): string {
  return isSleeping(hour, rhythm)
    ? `（现在是你的睡眠时间（${rhythm.sleepFrom}:00-${rhythm.sleepTo}:00）。闲聊时语气可以轻松安静些。遇到明确的问题、请求或任务，照常清楚回答、可靠处理。无需装困，也不要因作息推托。）`
    : ''
}

/** 旧消息时间感：最新一条未读距现在已经超过阈值时，提示"你可能刚看到" */
export function staleMessageNote(latestIncomingAt: number, now: number, thresholdMs = 30 * 60_000): string {
  if (!latestIncomingAt) return ''
  const ageMin = Math.floor((now - latestIncomingAt) / 60_000)
  if (ageMin < thresholdMs / 60_000) return ''
  return ageMin >= 60
    ? `（群里的上一条消息是 ${Math.floor(ageMin / 60)} 小时前的。只接还相关的事，别当作刚发生。）`
    : `（群里的上一条消息是 ${ageMin} 分钟前的。）`
}
