// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import App from '../src/App.vue'
import Commander from '../src/Commander.vue'
import { invoke, listen, type DesktopState } from '../src/bridge'

vi.mock('../src/bridge', () => ({ hasNative: true, invoke: vi.fn(), listen: vi.fn() }))

const firstEpoch = 'a'.repeat(64)
const secondEpoch = 'b'.repeat(64)
const deviceId = 'same-device-id'
const entryId = '765d99dc-cdda-4a53-ac33-f301986527d1'
const listeners = new Map<string, (data: unknown) => void>()
const paired = (enrollmentEpoch: string): DesktopState => ({ connected: true, phase: 'approved', deviceId, enrollmentEpoch })
const shelfKey = (epoch: string) => 'shiloh.desktop.shelf.' + epoch
const collectKey = (epoch: string) => 'shiloh.desktop.collect.' + epoch
const queueKey = (epoch: string) => 'shiloh.desktop.clipboard-deletes.' + epoch
const entry = (text: string) => ({ entryId, deviceId: 'peer-id', sourceApp: 'Editor.exe', text, createdAt: Date.now() })

beforeEach(() => {
  localStorage.clear()
  listeners.clear()
  vi.resetAllMocks()
  vi.mocked(listen).mockImplementation(async (name, callback) => {
    listeners.set(name, callback as (data: unknown) => void)
    return () => listeners.delete(name)
  })
})

it('keeps shelf data and an in-flight clipboard read within the originating pairing', async () => {
  localStorage.setItem('shiloh.desktop.shelf', JSON.stringify([{ text: 'unscoped history', sourceApp: 'Editor', originId: 'old', time: 1 }]))
  localStorage.setItem(collectKey(firstEpoch), 'on')
  localStorage.setItem(shelfKey(firstEpoch), JSON.stringify([{ text: 'first shelf', sourceApp: 'Editor', originId: 'first', time: 2 }]))
  let finishRead!: (value: unknown) => void
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'desktop_state') return paired(firstEpoch) as never
    if (command === 'read_clipboard') return await new Promise<unknown>(resolve => { finishRead = resolve }) as never
    return undefined as never
  })
  const view = mount(App)
  await flushPromises()
  expect(view.text()).toContain('first shelf')
  expect(view.text()).not.toContain('unscoped history')
  listeners.get('clipboard-changed')?.(null)
  expect(invoke).toHaveBeenCalledWith('read_clipboard')
  listeners.get('desktop-state')?.(paired(secondEpoch))
  finishRead({ text: 'late read from first pairing', sourceApp: 'Editor', originId: 'late' })
  await flushPromises()
  expect(view.text()).not.toContain('first shelf')
  expect(view.text()).not.toContain('late read from first pairing')
  expect(localStorage.getItem(shelfKey(firstEpoch))).toContain('first shelf')
  expect(localStorage.getItem(shelfKey(secondEpoch))).toBeNull()
  expect(localStorage.getItem(collectKey(secondEpoch))).toBeNull()
  view.unmount()
})

it('does not replay the previous pairing’s deletion queue, page or auto-sync consent', async () => {
  let finishPull!: (value: unknown) => void
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'desktop_state') return paired(firstEpoch) as never
    if (command !== 'sync_clipboard') return undefined as never
    const request = args?.command as { action?: string }
    if (request?.action !== 'pull') return { ok: true } as never
    if (args?.enrollmentEpoch === firstEpoch) return await new Promise<unknown>(resolve => { finishPull = resolve }) as never
    return { cursor: 1, auto: true, more: false, entries: [entry('new pairing history')], tombstones: [] } as never
  })
  // An old queue plus a legacy device-ID queue must never authorize a deletion under the new pairing.
  localStorage.setItem(queueKey(firstEpoch), JSON.stringify([[entryId, Date.now()]]))
  localStorage.setItem(queueKey(deviceId), JSON.stringify([[entryId, Date.now()]]))
  const view = mount(App)
  await flushPromises()
  await view.get('.clipboard-sync-actions button:nth-child(2)').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('sync_clipboard', { deviceId, enrollmentEpoch: firstEpoch, command: { action: 'delete', entryId } })
  listeners.get('desktop-state')?.(paired(secondEpoch))
  await view.vm.$nextTick()
  await view.get('.clipboard-sync-actions button:nth-child(2)').trigger('click')
  finishPull({ cursor: 1, auto: true, more: false, entries: [entry('old pairing history')], tombstones: [] })
  await flushPromises()
  listeners.get('clipboard-changed')?.(null)
  expect(view.text()).toContain('new pairing history')
  expect(view.text()).not.toContain('old pairing history')
  expect(invoke).toHaveBeenCalledWith('sync_clipboard', { deviceId, enrollmentEpoch: secondEpoch, command: { action: 'pull', cursor: 0 } })
  expect(invoke).not.toHaveBeenCalledWith('sync_clipboard', { deviceId, enrollmentEpoch: secondEpoch, command: { action: 'delete', entryId } })
  expect(invoke).not.toHaveBeenCalledWith('sync_clipboard', { deviceId, enrollmentEpoch: secondEpoch, command: { action: 'publish', mode: 'auto' } })
  view.unmount()
})

it('discards the commander draft and a screenshot completed during re-enrollment', async () => {
  let finishCapture!: (value: unknown) => void
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'desktop_state') return paired(firstEpoch) as never
    if (command === 'pet_status') return { enabled: true } as never
    if (command === 'capture_displays') return [] as never
    if (command === 'direct_state') return { peers: [] } as never
    if (command === 'capture_screen') return await new Promise<unknown>(resolve => { finishCapture = resolve }) as never
    return undefined as never
  })
  const view = mount(Commander)
  await flushPromises()
  await view.get('textarea').setValue('first pairing draft')
  await view.get('.companion-actions button').trigger('click')
  listeners.get('desktop-state')?.({ connected: false, phase: 'enrolling' })
  listeners.get('desktop-state')?.(paired(secondEpoch))
  listeners.get('pet-status')?.({ enabled: true })
  finishCapture({ id: 'stale-preview', png: 'iVBORw0KGgoAAA=' })
  await flushPromises()
  expect(view.get('textarea').element.value).toBe('')
  expect(view.find('figure').exists()).toBe(false)
  expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
  view.unmount()
})
