import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import {
  fetchJarvisSettings,
  saveJarvisSettings,
  type JarvisSettingsData,
  type JarvisSettingsSnapshot
} from './jarvisPhase5Api'
import { isRecord } from './jarvisTransport'
import { errorText } from './operations'

export function quietHoursError({
  enabled,
  sleepFrom,
  sleepTo
}: {
  enabled: boolean
  sleepFrom: number | null
  sleepTo: number | null
}) {
  if (
    [sleepFrom, sleepTo].some(
      (hour) => hour === null || !Number.isInteger(hour) || hour < 0 || hour > 23
    )
  ) {
    return '安静时段的起始和结束小时须为 0 到 23 的整数。'
  }
  if (enabled && sleepFrom === sleepTo) return '安静时段的起始和结束时间需要不同。'
  return ''
}

function settingsData({ schema, version, updatedAt, ...data }: JarvisSettingsSnapshot) {
  return data
}

// Merge independent field edits. Arrays represent ordered lists and are replaced as a unit.
function rebase<T extends Record<string, unknown>>(base: T, edited: T, latest: T): T {
  const merged: Record<string, unknown> = { ...latest }
  for (const key of new Set([...Object.keys(base), ...Object.keys(edited)])) {
    const before = base[key]
    const after = edited[key]
    const current = latest[key]
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    merged[key] =
      isRecord(before) && isRecord(after) && isRecord(current)
        ? rebase(before, after, current)
        : after
  }
  return merged as T
}

function createJarvisSettingsStore() {
  const snapshot = shallowRef<JarvisSettingsSnapshot>()
  const version = computed(() => snapshot.value?.version)
  const loading = ref(false)
  const error = ref('')
  const lifetime = new AbortController()
  let queue: Promise<unknown> = Promise.resolve()
  let pendingLoad: Promise<JarvisSettingsSnapshot> | undefined

  function enqueue(operation: () => Promise<JarvisSettingsSnapshot>) {
    const result = queue.then(async () => {
      lifetime.signal.throwIfAborted()
      error.value = ''
      try {
        const next = await operation()
        snapshot.value = next
        return next
      } catch (cause) {
        error.value = errorText(cause)
        throw cause
      }
    })
    queue = result.catch(() => {})
    return result
  }

  function load(force = false) {
    if (pendingLoad) return pendingLoad
    if (!force && snapshot.value) return Promise.resolve(snapshot.value)
    loading.value = true
    pendingLoad = enqueue(() => fetchJarvisSettings({ signal: lifetime.signal })).finally(() => {
      loading.value = false
      pendingLoad = undefined
    })
    return pendingLoad
  }

  function save(nextData: JarvisSettingsData, base = snapshot.value) {
    return enqueue(async () => {
      const current = snapshot.value
      if (!base || !current) throw new Error('请先加载设置。')
      const settings =
        base === current
          ? nextData
          : rebase({ ...settingsData(base) }, { ...nextData }, { ...settingsData(current) })
      const problem = quietHoursError(settings.quietHours)
      if (problem) throw new Error(problem)
      return saveJarvisSettings({ expectedVersion: current.version, settings })
    })
  }

  return { snapshot, version, loading, error, load, save, dispose: () => lifetime.abort() }
}

let store: ReturnType<typeof createJarvisSettingsStore> | undefined
let consumers = 0

export function useJarvisSettingsStore() {
  store ??= createJarvisSettingsStore()
  consumers++
  onBeforeUnmount(() => {
    if (--consumers === 0) {
      store?.dispose()
      store = undefined
    }
  })
  return store
}
