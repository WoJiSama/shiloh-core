import { effectScope, nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, authState } from '../lib/api'
import { consoleQueries } from '../lib/consoleQueries'
import { consoleTransport } from '../lib/consoleTransport'
import { workspace } from '../lib/workspace'
import type { ConsoleWorkspace } from '../lib/workspaceModel'
import { useConsoleEventRefresh } from './useConsoleEventRefresh'

function grant() {
  workspace.mode.value = 'standalone'
  workspace.data.value = {
    capabilities: [{ operation: 'jarvis.events.stream', scope: 'global', effect: 'read', status: 'available' }],
  } as ConsoleWorkspace
  authState.value = { username: 'owner', hasUser: true, tokenWorks: false }
}

afterEach(() => {
  authState.value = null
  workspace.mode.value = 'unknown'
  workspace.data.value = null
  vi.useRealTimers()
})

it('opens the event stream only for an authenticated, authorized standalone console', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let connection: AbortSignal | null | undefined
  const stream = vi.spyOn(consoleTransport, 'stream').mockImplementation(async (_, init, notify) => {
    connection = init.signal
    notify('snapshot', { data: { connectedDeviceCount: 1 } })
    notify('jarvis_event', { data: { event: { category: 'device_alert' } } })
    await new Promise<void>((resolve) => connection?.addEventListener('abort', () => resolve(), { once: true }))
  })
  const invalidate = vi.spyOn(consoleQueries, 'invalidate')
  const scope = effectScope()
  scope.run(useConsoleEventRefresh)
  try {
    workspace.mode.value = 'legacy'
    authState.value = { username: 'owner', hasUser: true, tokenWorks: false }
    await nextTick()
    expect(stream).not.toHaveBeenCalled()
    grant()
    await nextTick()
    expect(stream).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(200)
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(['device-nodes', 'account-pool', 'task-center', 'conversation-approvals', 'notifications', 'platform-inbox', 'enrollment'])
    authState.value = null
    await nextTick()
    expect(connection?.aborted).toBe(true)
  } finally { scope.stop() }
})

it('does not retry a forbidden event stream', async () => {
  grant()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const stream = vi.spyOn(consoleTransport, 'stream').mockRejectedValue(new ApiError(403, {}))
  const scope = effectScope()
  scope.run(useConsoleEventRefresh)
  try {
    await flushPromises()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(stream).toHaveBeenCalledOnce()
  } finally { scope.stop() }
})
