// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import Pet from '../src/Pet.vue'
import { invoke } from '../src/bridge'

const events = vi.hoisted(() => new Map<string, (value: unknown) => void>())
vi.mock('../src/bridge', () => ({
  invoke: vi.fn(),
  listen: vi.fn(async (name: string, handler: (value: unknown) => void) => {
    events.set(name, handler)
    return () => events.delete(name)
  }),
}))

beforeEach(() => {
  events.clear()
  vi.mocked(invoke).mockReset()
  vi.mocked(invoke).mockImplementation(async command => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'direct_state') return { peers: [{ name: 'Notebook', deviceId: 'notebook' }] }
    if (command === 'pet_action') return { ok: true, message: '' }
    return undefined
  })
})

it('waits quietly for an approval and sends the selected revision only after a click', async () => {
  const view = mount(Pet)
  await flushPromises()
  expect(view.find('.pet-content').exists()).toBe(false)
  events.get('pet-status')?.({ enabled: true, signal: { revision: 8, state: 'alert', reason: 'approval', title: 'Merge branches?' } })
  await flushPromises()
  expect(view.text()).toContain('Merge branches?')
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)
  await view.get('.companion-primary').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'approve', revision: 8 } })
  expect(view.find('.pet-content').exists()).toBe(false)
  view.unmount()
})

it('requires destination selection and explicit confirmation before sending a dropped file', async () => {
  const view = mount(Pet)
  await flushPromises()
  events.get('companion-drop')?.({ Ok: { id: 'drop-1', name: 'proposal.md', bytes: 1024 } })
  await flushPromises()
  expect(view.text()).toContain('proposal.md')
  await view.get('select').setValue('relay')
  await view.findAll('select')[1]!.setValue('notebook')
  expect(view.get('.companion-primary').attributes('disabled')).toBeDefined()
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'companion_send_drop')).toBe(false)
  await view.get('input[type=checkbox]').setValue(true)
  await view.get('.companion-primary').trigger('click')
  expect(invoke).toHaveBeenCalledWith('companion_send_drop', { id: 'drop-1', target: 'notebook', relay: true })
  view.unmount()
})
