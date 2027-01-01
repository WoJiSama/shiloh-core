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

it('waits quietly for an approval with luminous star default and sends the selected revision only after a click', async () => {
  const view = mount(Pet)
  await flushPromises()
  expect(view.find('.pet-content').exists()).toBe(false)
  expect(view.find('.pet-star-svg').exists()).toBe(true)
  expect(view.get('.pet-window').attributes('data-theme')).toMatch(/^(light|dark)$/)
  events.get('pet-status')?.({ enabled: true, signal: { revision: 8, state: 'alert', reason: 'approval', title: 'Merge branches?' } })
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_surface', { expanded: true })
  expect(view.text()).toContain('Merge branches?')
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)
  await view.get('.companion-primary').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'approve', revision: 8 } })
  expect(invoke).toHaveBeenCalledWith('pet_surface', { expanded: false })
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

it('stops waiting for a draft and retries the same request with its attached file', async () => {
  const ids: string[] = []
  let rejectDraft!: (reason: string) => void
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      const action = args?.command as { action: string; requestId: string; dropId: string }
      expect(action).toMatchObject({ action: 'draft', dropId: 'drop-2' })
      ids.push(action.requestId)
      if (ids.length === 1) return new Promise((_resolve, reject) => { rejectDraft = reject })
      return { ok: false, message: 'provider detail to withhold', errorCode: 'budget_exhausted' }
    }
    if (command === 'pet_cancel_action') rejectDraft('pet-cancelled')
    return undefined
  })
  const view = mount(Pet)
  await flushPromises()
  events.get('companion-drop')?.({ Ok: { id: 'drop-2', name: 'draft.md', bytes: 1024 } })
  await flushPromises()
  await view.get('select').setValue('draft')
  await view.get('input[type=checkbox]').setValue(true)
  await view.get('.companion-primary').trigger('click')
  expect(view.find('[data-testid="pet-request-progress"]').exists()).toBe(true)
  await view.get('[data-testid="pet-cancel-wait"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_cancel_action', { requestId: ids[0] })
  expect(view.text()).toContain('draft.md')
  await view.get('.companion-primary').trigger('click')
  await flushPromises()
  expect(ids).toEqual([ids[0], ids[0]])
  expect(view.text()).toMatch(/每日模型调用额度已用完|daily model budget is exhausted/u)
  expect(view.text()).not.toContain('provider detail to withhold')
  view.unmount()
})

it('persists imported visual skins and clears them on reset', async () => {
  const pngBytes = Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU2sAAAAASUVORK5CYII=',
    'base64',
  ))
  const savedFrame = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU2sAAAAASUVORK5CYII='
  const decodeSpy = vi.spyOn(HTMLImageElement.prototype, 'decode').mockResolvedValue(undefined)
  try {
    const view = mount(Pet)
    await flushPromises()
    await view.get('.pet-avatar').trigger('click')
    const input = view.get('.companion-file input[type=file]')
    const file = new File([pngBytes], 'frame1.png', { type: 'image/png' })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => pngBytes.buffer.slice(0) })
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
    await input.trigger('change')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_save_skin', { frames: [savedFrame] })
    expect(view.get('.pet-avatar img').attributes('src')).toBe(savedFrame)

    await view.get('.pet-avatar').trigger('click')
    await view.get('[data-testid="pet-reset-skin"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_clear_skin')
    expect(view.find('.pet-avatar img').exists()).toBe(false)
    view.unmount()
  } finally {
    decodeSpy.mockRestore()
  }
})

it('shows the update-ready bubble, supports one-click install and later dismiss', async () => {
  const view = mount(Pet)
  await flushPromises()
  events.get('update-available')?.({
    available: true,
    currentVersion: '0.2.0',
    version: '0.2.1',
    notes: 'Smoother floating companion',
  })
  await flushPromises()
  expect(view.get('[data-testid="pet-update-title"]').text()).toContain('v0.2.1')
  expect(view.text()).toContain('Smoother floating companion')

  await view.get('[data-testid="pet-later-update"]').trigger('click')
  await flushPromises()
  expect(view.find('.pet-content').exists()).toBe(false)

  events.get('update-available')?.({
    available: true,
    currentVersion: '0.2.0',
    version: '0.2.2',
    notes: 'Newer update',
  })
  await flushPromises()
  expect(view.get('[data-testid="pet-update-title"]').text()).toContain('v0.2.2')
  await view.get('[data-testid="pet-install-update"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('install_update')

  events.get('update-progress')?.({ downloaded: 40, total: 80, stage: 'downloading' })
  await flushPromises()
  expect(view.text()).toContain('50%')
  view.unmount()
})

it('persists click-through, size, opacity preferences and supports direct body drag', async () => {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'pet_prefs') return { size: 80, opacity: 0.9, orb: false, docked: false, passthrough: false }
    if (command === 'set_pet_prefs') return { size: 100, opacity: 0.75, orb: false, docked: false, passthrough: false, ...(args?.prefs as object) }
    if (command === 'pet_set_passthrough') return Boolean(args?.enabled)
    return undefined
  })
  const view = mount(Pet)
  await flushPromises()
  expect(view.find('.pet-handle').exists()).toBe(false)

  await view.get('.pet-avatar').trigger('pointerdown', { button: 0, clientX: 10, clientY: 10 })
  await view.get('.pet-avatar').trigger('pointermove', { clientX: 25, clientY: 10 })
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_start_drag')
  expect(invoke).toHaveBeenCalledWith('pet_save_position')
  await view.get('.pet-avatar').trigger('click')
  expect(view.find('.pet-content').exists()).toBe(false)

  await view.get('.pet-avatar').trigger('click')
  await flushPromises()
  await view.get('[data-testid="pet-size-slider"]').setValue('104')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('set_pet_prefs', { prefs: { size: 104 } })

  await view.get('[data-testid="pet-opacity-slider"]').setValue('70')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('set_pet_prefs', { prefs: { opacity: 0.7 } })

  await view.get('[data-testid="pet-toggle-passthrough"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_set_passthrough', { enabled: true })
  view.unmount()
})

it('shows hover quick-action pill bar without calling pet_surface, supports reset position & dock side, opens commander on double-click, and hydrates saved skin', async () => {
  vi.useFakeTimers()
  const savedFrame = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU2sAAAAASUVORK5CYII='
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'pet_prefs') return { size: 72, opacity: 1, orb: false, docked: true, dockSide: 'left', passthrough: false }
    if (command === 'pet_load_skin') return [savedFrame]
    if (command === 'pet_reset_position') return { size: 72, opacity: 1, orb: false, docked: false, passthrough: false }
    return undefined
  })
  try {
    const view = mount(Pet)
    await flushPromises()
    expect(view.get('.pet-avatar img').attributes('src')).toBe(savedFrame)
    expect(view.get('.pet-window').classes()).toContain('docked')
    expect(view.get('.pet-window').classes()).toContain('dock-left')
    expect(view.get('.pet-hover-bar').classes()).not.toContain('visible')

    await view.get('.pet-stage').trigger('mouseenter')
    await flushPromises()
    expect(view.get('.pet-hover-bar').classes()).toContain('visible')
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_surface')).toBe(false)

    await view.get('[data-testid="pill-settings"]').trigger('click')
    expect(invoke).toHaveBeenCalledWith('open_companion_window', { target: 'settings' })

    await view.get('.pet-stage').trigger('mouseleave')
    vi.advanceTimersByTime(100)
    await flushPromises()
    expect(view.get('.pet-hover-bar').classes()).toContain('visible')
    vi.advanceTimersByTime(100)
    await flushPromises()
    expect(view.get('.pet-hover-bar').classes()).not.toContain('visible')
    expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_surface')).toBe(false)

    await view.get('.pet-avatar').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_surface', { expanded: true })
    await view.get('[data-testid="pet-reset-position"]').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('pet_reset_position')
    expect(view.get('.pet-window').classes()).not.toContain('docked')

    await view.get('.pet-avatar').trigger('dblclick')
    expect(invoke).toHaveBeenCalledWith('open_companion_window', { target: 'commander' })
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})

it('reopens a muted approval alert from the top of the menu and syncs skin accent', async () => {
  localStorage.setItem('shiloh.desktop.skin', 'custom')
  localStorage.setItem('shiloh.desktop.custom', JSON.stringify({ version: 1, name: 'Coral', accent: 'coral', figure: 'pet' }))
  const view = mount(Pet)
  await flushPromises()
  expect(view.get('.pet-window').attributes('data-accent')).toBe('coral')

  events.get('pet-status')?.({ enabled: true, signal: { revision: 12, state: 'alert', reason: 'approval', title: 'Deploy v2?' } })
  await flushPromises()
  expect(view.text()).toContain('Deploy v2?')

  // Dismiss (mute) the approval bubble
  await view.get('.pet-head .companion-icon').trigger('click')
  await flushPromises()
  expect(view.find('.pet-content').exists()).toBe(false)

  // Open menu and reopen muted approval from top entry
  await view.get('.pet-avatar').trigger('click')
  await flushPromises()
  const reopenBtn = view.get('[data-testid="pet-reopen-alert"]')
  expect(reopenBtn.text()).toContain('Deploy v2?')
  await reopenBtn.trigger('click')
  await flushPromises()
  expect(view.find('[data-testid="pet-reopen-alert"]').exists()).toBe(false)
  expect(view.text()).toContain('Deploy v2?')
  expect(view.get('.companion-primary').text()).toBeTruthy()
  localStorage.clear()
  view.unmount()
})

it('opens the hover quick-action bar on keyboard focusin and keeps it visible while focus stays inside', async () => {
  vi.useFakeTimers()
  try {
    const view = mount(Pet)
    await flushPromises()
    const stage = view.get('.pet-stage')
    const bar = view.get('.pet-hover-bar')
    expect(bar.classes()).not.toContain('visible')
    expect(view.get('[data-testid="pill-commander"]').attributes('tabindex')).toBe('-1')

    await view.get('.pet-avatar').trigger('focusin')
    await flushPromises()
    expect(bar.classes()).toContain('visible')
    expect(view.get('[data-testid="pill-commander"]').attributes('tabindex')).toBe('0')

    // Moving focus to a child button inside .pet-stage must not hide the bar
    await view.get('.pet-avatar').trigger('focusout', { relatedTarget: view.get('[data-testid="pill-commander"]').element })
    vi.advanceTimersByTime(300)
    await flushPromises()
    expect(bar.classes()).toContain('visible')

    // Moving focus outside .pet-stage hides the bar after leave timer
    await stage.trigger('focusout', { relatedTarget: null })
    vi.advanceTimersByTime(250)
    await flushPromises()
    expect(bar.classes()).not.toContain('visible')
    view.unmount()
  } finally {
    vi.useRealTimers()
  }
})
