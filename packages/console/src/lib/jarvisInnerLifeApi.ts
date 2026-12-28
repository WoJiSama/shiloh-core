import type { ShilohInnerState } from '../../../plugin-sdk/contracts/livingMemory'
import { api } from './api'
import { isRecord } from './jarvisTransport'

export type InnerLifeState = Pick<
  ShilohInnerState,
  | 'currentActivity'
  | 'currentThought'
  | 'energy'
  | 'mood'
  | 'recentSlices'
  | 'nextWakeAt'
  | 'lastWakeAt'
  | 'updatedAt'
>

function isDate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime())
}

function isMood(value: unknown) {
  return (
    isRecord(value) &&
    isDate(value.updatedAt) &&
    (value.reasons === undefined ||
      (Array.isArray(value.reasons) &&
        value.reasons.every((reason) => typeof reason === 'string'))) &&
    isRecord(value.axes) &&
    [value.axes.joy, value.axes.anger, value.axes.sorrow, value.axes.fear].every(
      (axis) => typeof axis === 'number' && Number.isFinite(axis)
    )
  )
}

function isState(value: unknown): value is InnerLifeState {
  return (
    isRecord(value) &&
    typeof value.currentActivity === 'string' &&
    typeof value.currentThought === 'string' &&
    typeof value.energy === 'number' &&
    Number.isFinite(value.energy) &&
    (value.mood === null || isMood(value.mood)) &&
    Array.isArray(value.recentSlices) &&
    value.recentSlices.every(
      (slice: unknown) => isRecord(slice) && isDate(slice.at) && typeof slice.text === 'string'
    ) &&
    (value.nextWakeAt === null || isDate(value.nextWakeAt)) &&
    (value.lastWakeAt === null || isDate(value.lastWakeAt)) &&
    isDate(value.updatedAt)
  )
}

async function request(path: string, method: 'GET' | 'POST', signal?: AbortSignal) {
  const data = await api<unknown>(path, { method, signal, cache: 'no-store', redirect: 'error' })
  if (!isRecord(data) || (data.state !== null && !isState(data.state))) {
    throw new Error('内在生活状态响应格式无效')
  }
  return { state: data.state }
}

export function fetchInnerLife(signal?: AbortSignal) {
  return request('/api/jarvis/inner-life', 'GET', signal)
}

export function tickInnerLife(signal?: AbortSignal) {
  return request('/api/jarvis/inner-life/tick', 'POST', signal)
}
