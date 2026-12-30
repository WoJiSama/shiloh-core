import { computed, watch } from 'vue'
import { ApiError, authState } from '../lib/api'
import { consoleQueries } from '../lib/consoleQueries'
import { isRecord } from '../lib/jarvisTransport'
import { consoleTransport } from '../lib/consoleTransport'
import { capability, workspace } from '../lib/workspace'

const streamPath = '/api/jarvis/events/stream'

export function useConsoleEventRefresh() {
  const authorized = computed(() => {
    const auth = authState.value
    return workspace.mode.value === 'standalone' && Boolean(auth?.username || auth?.tokenWorks) &&
      capability('jarvis.events.stream').status === 'available'
  })

  watch([authorized,()=>authState.value?.identity?.sessionEpoch], ([enabled], _, onCleanup) => {
    if (!enabled) return
    const controller = new AbortController()
    const pending = new Set<string>()
    let debounce: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let deviceCount: number | undefined
    let backoff = 2000
    onCleanup(() => {
      controller.abort()
      clearTimeout(debounce)
      clearTimeout(retry)
      pending.clear()
    })

    function schedule(tags: readonly string[]) {
      for (const tag of tags) pending.add(tag)
      debounce ??= setTimeout(() => {
        debounce = undefined
        if (controller.signal.aborted) return
        const changed = [...pending]
        pending.clear()
        consoleQueries.invalidate(changed)
      }, 200)
    }

    async function connect() {
      try {
        await consoleTransport.stream(streamPath, { signal: controller.signal }, (type, payload) => {
          const data = isRecord(payload.data) ? payload.data : payload
          if (type === 'snapshot' || type === 'heartbeat') {
            backoff = 2000
            if (typeof data.connectedDeviceCount === 'number' && data.connectedDeviceCount !== deviceCount) {
              schedule(['device-nodes', 'account-pool'])
              deviceCount = data.connectedDeviceCount
            }
            if (type === 'snapshot') schedule(['task-center', 'conversation-approvals', 'notifications', 'platform-inbox'])
          }
          if (type === 'jarvis_event') {
            const event = data.event
            if (!event || typeof event !== 'object' || !('category' in event)) return
            if (event.category === 'device_alert') schedule(['device-nodes', 'enrollment', 'account-pool'])
            if (event.category === 'approval_update') schedule(['task-center', 'conversation-approvals', 'notifications', 'platform-inbox'])
            if (event.category === 'schedule' || event.category === 'webhook') schedule(['automation', 'task-center'])
            if (event.category === 'ops_metric') schedule(['notifications'])
          }
        })
      } catch (cause) {
        if (cause instanceof ApiError && [401, 403, 404, 405, 501].includes(cause.status)) return
      }
      if (!controller.signal.aborted) {
        retry = setTimeout(() => { void connect() }, backoff)
        backoff = Math.min(30_000, backoff * 2)
      }
    }

    void connect()
  }, { immediate: true })
}
