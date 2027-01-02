// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Commander from '../src/Commander.vue'
import { invoke, listen, type DesktopState } from '../src/bridge'
import {
  commanderStorageAdapter, type CommanderStorageAdapter, type EncryptedCommanderSnapshot,
} from '../src/commanderStorage'

vi.mock('../src/bridge', () => ({ invoke: vi.fn(), listen: vi.fn() }))

const firstEpoch = 'a'.repeat(64)
const nextEpoch = 'b'.repeat(64)
const listeners = new Map<string, Set<(payload: unknown) => void>>()

function approved(epoch = firstEpoch, connected = true): DesktopState {
  return { phase: 'approved', connected, enrollmentEpoch: epoch }
}

function publish(name: string, value: unknown) {
  listeners.get(name)?.forEach(listener => listener(value))
}

function mockCommands(handler?: (command: string, args?: Record<string, unknown>) => unknown) {
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    const result = await handler?.(command, args)
    if (result !== undefined) return result
    if (command === 'desktop_state') return approved()
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return [{ id: 0, name: 'Display', width: 1920, height: 1080 }]
    if (command === 'direct_state') return { peers: [] }
    if (command === 'capture_screen') return { id: 'one-use-preview', png: 'iVBORw0KGgoAAA=' }
    if (command === 'pet_action') return { ok: true, message: 'Accepted' }
    return undefined
  })
}

beforeEach(() => {
  listeners.clear()
  vi.mocked(invoke).mockReset()
  vi.mocked(listen).mockReset()
  vi.mocked(listen).mockImplementation(async (name, listener) => {
    const subscribed = listeners.get(name) ?? new Set()
    subscribed.add(listener)
    listeners.set(name, subscribed)
    return () => { subscribed.delete(listener) }
  })
  mockCommands()
})

afterEach(() => { vi.unstubAllGlobals() })

it('requires a local preview and explicit confirmation before sharing a screenshot', async () => {
  const view = mount(Commander)
  await flushPromises()
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'capture_screen')).toBe(false)
  await view.get('select').setValue('0')
  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('capture_screen', { display: 0 })
  expect(view.get('figure img').attributes('src')).toBe('data:image/png;base64,iVBORw0KGgoAAA=')
  expect(view.get('button[type=submit]').attributes('disabled')).toBeDefined()
  await view.get('form').trigger('submit')
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'chat', screenshotId: 'one-use-preview', requestId: expect.any(String) } })
  expect(view.find('figure').exists()).toBe(false)
  view.unmount()
})

it('stops the local chat wait and reuses its request ID when retrieving the reply', async () => {
  let rejectChat!: (reason: string) => void
  const ids: string[] = []
  mockCommands((command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      ids.push((args?.command as { requestId: string }).requestId)
      if (ids.length === 1) return new Promise((_resolve, reject) => { rejectChat = reject })
      return { ok: true, message: 'Retrieved chat', truncated: true }
    }
    if (command === 'pet_cancel_action') rejectChat('pet-cancelled')
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  await view.get('textarea').setValue('Long task')
  await view.get('form').trigger('submit')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(true)
  await view.get('[data-testid="chat-cancel-wait"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_cancel_action', { requestId: ids[0] })
  expect(view.get('textarea').element.value).toBe('Long task')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(false)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids).toEqual([ids[0], ids[0]])
  expect(view.get('[data-testid="chat-history"]').text()).toContain('Retrieved chat')
  expect(view.get('article.assistant').text()).toMatch(/仅显示其中一部分|shortened/u)
  view.unmount()
})

it.each([
  ['timeout', /模型请求超时|model request timed out/u],
  ['turn_unknown', /可能已经处理|may have processed/u],
] as const)('keeps the same ID for a repeated request after a %s response', async (errorCode, feedback) => {
  const ids: string[] = []
  mockCommands((command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      ids.push((args?.command as { requestId: string }).requestId)
      return { ok: false, errorCode, message: '' }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  await view.get('textarea').setValue('Check this request')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.text()).toMatch(feedback)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids).toEqual([expect.any(String), ids[0]])
  await view.get('textarea').setValue('A different request')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(ids[2]).not.toBe(ids[0])
  view.unmount()
})

it('appends multi-turn chat history and allows clearing it', async () => {
  let turn = 0
  mockCommands((command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      turn += 1
      const text = (args?.command as { message?: string })?.message ?? ''
      return { ok: true, message: `Reply ${turn}: ${text}` }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.find('[data-testid="chat-history"]').exists()).toBe(false)

  await view.get('textarea').setValue('First question')
  await view.get('form').trigger('submit')
  await flushPromises()
  await view.get('textarea').setValue('Second question')
  await view.get('textarea').trigger('keydown', { key: 'Enter', ctrlKey: true })
  await flushPromises()

  const feed = view.get('[data-testid="chat-history"]')
  expect(feed.findAll('.commander-msg')).toHaveLength(4)
  expect(feed.text()).toContain('First question')
  expect(feed.text()).toContain('Reply 1: First question')
  expect(feed.text()).toContain('Second question')
  expect(feed.text()).toContain('Reply 2: Second question')

  await view.get('[data-testid="clear-chat"]').trigger('click')
  expect(view.find('[data-testid="chat-history"]').exists()).toBe(false)
  view.unmount()
})

it('auto-fetches saved workflows when opening the workflow tab and populates the dropdown', async () => {
  mockCommands((command, args) => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      const cmd = args?.command as { action?: string; target?: string }
      if (cmd?.action === 'workflow' && !cmd.target) {
        return { ok: true, message: 'Daily brief · wf-daily\nCode review · wf-review' }
      }
      if (cmd?.action === 'workflow' && cmd.target) {
        return { ok: true, message: `Started ${cmd.target}` }
      }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(vi.mocked(invoke).mock.calls.some(([command]) => command === 'pet_action')).toBe(false)

  await view.get('.commander-tabs button:nth-child(4)').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'workflow' } })

  const select = view.get('[data-testid="workflow-select"]')
  const options = select.findAll('option').map(option => ({ value: option.attributes('value'), text: option.text() }))
  expect(options.slice(1)).toEqual([
    { value: 'wf-daily', text: 'Daily brief (wf-daily)' },
    { value: 'wf-review', text: 'Code review (wf-review)' },
  ])

  await select.setValue('wf-review')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'workflow', target: 'wf-review' } })
  expect(view.get('.commander-reply').text()).toContain('Started wf-review')
  view.unmount()
})

it('renders progress summary metric cards instead of raw JSON and shows thinking state during chat', async () => {
  let resolveChat: ((value: { ok: boolean; message: string }) => void) | undefined
  mockCommands((command, args) => {
    if (command === 'pet_status') {
      return { enabled: true, signal: { revision: 4, state: 'working', reason: 'quiet', runId: 'run-4', title: 'Deploying build' } }
    }
    if (command === 'capture_displays') return []
    if (command === 'direct_state') return { peers: [] }
    if (command === 'pet_action') {
      const cmd = args?.command as { action?: string; revision?: number }
      if (cmd?.action === 'status' && cmd.revision === undefined) {
        return { ok: true, message: '{"active":2,"pending":1,"online":3}' }
      }
      if (cmd?.action === 'status' && cmd.revision === 4) {
        return { ok: true, message: 'Step 2 of 4 running' }
      }
      if (cmd?.action === 'chat') {
        return new Promise(resolve => { resolveChat = resolve })
      }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.get('.commander-window').attributes('data-theme')).toMatch(/^(light|dark)$/)
  expect(view.get('[data-testid="commander-status"]').classes()).toContain('online')

  await view.get('textarea').setValue('Check cluster health')
  const submitPromise = view.get('form').trigger('submit')
  await view.vm.$nextTick()
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(true)
  resolveChat?.({ ok: true, message: 'All nodes healthy' })
  await submitPromise
  await flushPromises()
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(false)

  await view.get('.commander-tabs button:nth-child(2)').trigger('click')
  await flushPromises()
  await view.get('.companion-primary').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('pet_action', { command: { action: 'status' } })

  const summary = view.get('[data-testid="progress-summary"]')
  const values = summary.findAll('.progress-metric-value').map(el => el.text())
  expect(values).toEqual(['2', '1', '3'])
  expect(view.find('.commander-reply').exists()).toBe(false)
  expect(view.text()).not.toContain('"active"')

  await view.findAll('.companion-actions button')[1]!.trigger('click')
  await flushPromises()
  expect(view.get('.commander-reply').text()).toContain('Step 2 of 4 running')
  view.unmount()
})

it('keeps the screenshot preview and confirmation checked when sending fails, and clears them on retry success', async () => {
  localStorage.setItem('shiloh.desktop.skin', 'pet')
  let attempts = 0
  mockCommands(command => {
    if (command === 'pet_status') return { enabled: true }
    if (command === 'capture_displays') return [{ id: 0, name: 'Display', width: 1920, height: 1080 }]
    if (command === 'direct_state') return { peers: [] }
    if (command === 'capture_screen') return { id: 'retry-preview', png: 'iVBORw0KGgoAAA=' }
    if (command === 'pet_action') {
      attempts += 1
      return attempts === 1 ? { ok: false, message: 'Temporary error' } : { ok: true, message: 'Sent ok' }
    }
    return undefined
  })
  const view = mount(Commander)
  await flushPromises()
  expect(view.get('.commander-window').attributes('data-accent')).toBe('violet')

  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('form').trigger('submit')
  await flushPromises()

  expect(view.find('figure').exists()).toBe(true)
  expect((view.get('figure input[type=checkbox]').element as HTMLInputElement).checked).toBe(true)
  expect(view.get('.commander-reply').text()).toBeTruthy()

  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.find('figure').exists()).toBe(false)
  localStorage.clear()
  view.unmount()
})

it('shows an actionable empty state on the devices tab when no peers are discovered and lets users refresh', async () => {
  const view = mount(Commander)
  await flushPromises()
  await view.get('.commander-tabs button:nth-child(3)').trigger('click')
  await flushPromises()

  const empty = view.get('[data-testid="devices-empty"]')
  expect(empty.text()).toContain('Hespera')
  vi.mocked(invoke).mockClear()
  await view.get('[data-testid="refresh-devices"]').trigger('click')
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('direct_state')
  view.unmount()
})

function localConversation(initial?: EncryptedCommanderSnapshot) {
  let record = structuredClone(initial)
  const adapter = {
    read: vi.fn(async () => structuredClone(record)),
    write: vi.fn(async (value: EncryptedCommanderSnapshot) => { record = structuredClone(value) }),
    clear: vi.fn(async () => { record = undefined }),
  } satisfies CommanderStorageAdapter
  return {
    adapter,
    record: () => record,
    mount: () => mount(Commander, { global: { provide: { [commanderStorageAdapter]: adapter } } }),
  }
}

async function decrypted(record?: EncryptedCommanderSnapshot) {
  if (!record) throw new Error('Waiting for Commander to save its conversation')
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: record.iv,
    additionalData: new TextEncoder().encode(`shiloh.desktop.commander.v1\0${record.epoch}`),
  }, record.key, record.ciphertext)
  return JSON.parse(new TextDecoder().decode(plaintext))
}

it('decrypts the latest 40 text entries, a bounded draft and the selected tab after remounting', async () => {
  const local = localConversation()
  const view = local.mount()
  await flushPromises()
  for (let turn = 0; turn <= 20; turn += 1) {
    await view.get('textarea').setValue(`Private question ${turn}`)
    await view.get('form').trigger('submit')
    await flushPromises()
  }
  const draft = 'Unsaved text '.repeat(280)
  await view.get('textarea').setValue(draft)
  await view.get('.commander-tabs button:nth-child(2)').trigger('click')
  await vi.waitFor(async () => {
    const stored = await decrypted(local.record())
    expect(stored.tab).toBe('progress')
    expect(stored.draft).toBe(draft.slice(0, 3200))
    expect(stored.history).toHaveLength(40)
    expect(stored.history[0]).toMatchObject({ role: 'user', text: 'Private question 1' })
  })
  const record = local.record()!
  expect(record.epoch).toBe(firstEpoch)
  expect(record.key.extractable).toBe(false)
  expect(record.iv).toHaveLength(12)
  expect(new TextDecoder().decode(record.ciphertext)).not.toContain('Private question')
  expect(Object.keys(record).sort()).toEqual(['ciphertext', 'epoch', 'iv', 'key'])
  view.unmount()

  const restored = local.mount()
  await vi.waitFor(() => expect(restored.get('.commander-tabs button:nth-child(2)').attributes('aria-current')).toBe('page'))
  await restored.get('.commander-tabs button:nth-child(1)').trigger('click')
  expect(restored.get('textarea').element.value).toBe(draft.slice(0, 3200))
  expect(restored.findAll('.commander-msg')).toHaveLength(40)
  expect(restored.get('.commander-msg').text()).toContain('Private question 1')
  await restored.get('[data-testid="clear-chat"]').trigger('click')
  await vi.waitFor(async () => {
    const stored = await decrypted(local.record())
    expect(stored).toMatchObject({ history: [], draft: draft.slice(0, 3200), tab: 'chat' })
  })
  expect(local.record()!.iv).not.toEqual(record.iv)
  restored.unmount()
})

it('keeps screenshots, confirmations, attachment replies and pairing metadata out of the stored conversation', async () => {
  mockCommands(command => {
    if (command === 'desktop_state') return { ...approved(), verificationCode: 'pairing-verification' }
    if (command === 'pet_status') return { enabled: true, signal: { revision: 1, reason: 'approval', challenge: 'approval-challenge' } }
    if (command === 'pet_action') return { ok: true, message: 'A reply transcribing the screenshot' }
  })
  const local = localConversation()
  const view = local.mount()
  await flushPromises()
  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.get('[data-testid="chat-history"]').text()).toContain('A reply transcribing the screenshot')
  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  await view.get('figure input[type=checkbox]').setValue(true)
  await view.get('textarea').setValue('Only this typed draft')
  await vi.waitFor(async () => {
    expect(await decrypted(local.record())).toEqual({ history: [], draft: 'Only this typed draft', tab: 'chat' })
  })
  view.unmount()

  const restored = local.mount()
  await vi.waitFor(() => expect(restored.get('textarea').element.value).toBe('Only this typed draft'))
  expect(restored.find('figure').exists()).toBe(false)
  expect(restored.find('[data-testid="chat-history"]').exists()).toBe(false)
  restored.unmount()
})

it.each(['unenrolled', 'enrolling', 'pending', 'denied', 'revoked', 'expired'])('erases the draft, history and preview on %s', async phase => {
  const local = localConversation()
  const view = local.mount()
  await flushPromises()
  await view.get('textarea').setValue('Paired conversation')
  await view.get('form').trigger('submit')
  await flushPromises()
  await view.get('textarea').setValue('Paired draft')
  await view.get('form .companion-actions button').trigger('click')
  await flushPromises()
  await view.get('figure input[type=checkbox]').setValue(true)
  await vi.waitFor(async () => expect(await decrypted(local.record())).toMatchObject({ draft: 'Paired draft' }))

  publish('desktop-state', { phase, connected: false, ...(phase === 'pending' ? { enrollmentEpoch: nextEpoch } : {}) })
  publish('pet-status', { enabled: true })
  await view.vm.$nextTick()
  expect(view.get('textarea').element.value).toBe('')
  expect(view.find('[data-testid="chat-history"]').exists()).toBe(false)
  expect(view.find('figure').exists()).toBe(false)
  expect(view.get('[data-testid="commander-status"]').classes()).not.toContain('online')
  await vi.waitFor(() => expect(local.record()).toBeUndefined())
  view.unmount()
})

it('retains the encrypted conversation during startup reconnect and restores it after approval', async () => {
  const local = localConversation()
  const original = local.mount()
  await flushPromises()
  await original.get('textarea').setValue('Before reconnect')
  await vi.waitFor(async () => expect(await decrypted(local.record())).toMatchObject({ draft: 'Before reconnect' }))
  original.unmount()

  mockCommands(command => command === 'desktop_state'
    ? { phase: 'error', connected: false, enrollmentEpoch: firstEpoch, lastError: 'enroll-reconnecting' }
    : undefined)
  const reconnecting = local.mount()
  await flushPromises()
  expect(local.adapter.clear).not.toHaveBeenCalled()
  expect(reconnecting.get('textarea').element.value).toBe('')
  publish('desktop-state', approved())
  await vi.waitFor(() => expect(reconnecting.get('textarea').element.value).toBe('Before reconnect'))

  publish('desktop-state', approved(firstEpoch, false))
  await reconnecting.vm.$nextTick()
  expect(reconnecting.get('textarea').element.value).toBe('Before reconnect')
  expect(reconnecting.get('[data-testid="commander-status"]').classes()).not.toContain('online')
  expect(local.adapter.clear).not.toHaveBeenCalled()
  reconnecting.unmount()
})

it('starts an empty conversation after an epoch change and discards an earlier in-flight reply', async () => {
  let resolveReply!: (value: unknown) => void
  mockCommands(command => command === 'pet_action' ? new Promise(resolve => { resolveReply = resolve }) : undefined)
  const local = localConversation()
  const view = local.mount()
  await flushPromises()
  await view.get('textarea').setValue('Old enrollment draft')
  await vi.waitFor(async () => expect(await decrypted(local.record())).toMatchObject({ draft: 'Old enrollment draft' }))
  await view.get('form').trigger('submit')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(true)
  publish('desktop-state', approved(nextEpoch))
  await vi.waitFor(() => expect(view.get('textarea').attributes('disabled')).toBeUndefined())
  expect(view.get('textarea').element.value).toBe('')
  expect(view.find('[data-testid="chat-thinking"]').exists()).toBe(false)
  expect(local.record()).toBeUndefined()

  await view.get('textarea').setValue('New enrollment draft')
  resolveReply({ ok: true, message: 'Old enrollment reply' })
  await vi.waitFor(async () => {
    expect(local.record()?.epoch).toBe(nextEpoch)
    expect(await decrypted(local.record())).toMatchObject({ history: [], draft: 'New enrollment draft' })
    expect(local.record()!.key).not.toBeUndefined()
  })
  expect(view.text()).not.toContain('Old enrollment reply')
  view.unmount()
})

it('isolates an old record even when cleaning it up fails', async () => {
  const local = localConversation()
  const old = local.mount()
  await flushPromises()
  await old.get('textarea').setValue('Draft left behind by a crash')
  await vi.waitFor(async () => expect(await decrypted(local.record())).toMatchObject({ draft: 'Draft left behind by a crash' }))
  old.unmount()

  local.adapter.clear.mockRejectedValueOnce(new Error('IndexedDB write transaction failed'))
  mockCommands(command => command === 'desktop_state' ? approved(nextEpoch) : undefined)
  const view = local.mount()
  await flushPromises()
  expect(local.adapter.clear).toHaveBeenCalledTimes(1)
  expect(local.record()?.epoch).toBe(firstEpoch)
  expect(view.get('textarea').element.value).toBe('')
  await view.get('textarea').setValue('In memory for the new enrollment')
  expect(view.get('textarea').element.value).toBe('In memory for the new enrollment')
  expect(await decrypted(local.record())).toMatchObject({ draft: 'Draft left behind by a crash' })
  view.unmount()
})

it('registers the desktop listener before reading startup state and ignores a late approval snapshot', async () => {
  const register = vi.mocked(listen).getMockImplementation()!
  let releaseListener!: () => void
  let finishSnapshot!: (value: DesktopState) => void
  vi.mocked(listen).mockImplementation(async (name, callback) => {
    if (name === 'desktop-state') await new Promise<void>(resolve => { releaseListener = resolve })
    return register(name, callback)
  })
  mockCommands(command => command === 'desktop_state'
    ? new Promise<DesktopState>(resolve => { finishSnapshot = resolve }) : undefined)
  const local = localConversation()
  const view = local.mount()
  await flushPromises()
  expect(invoke).not.toHaveBeenCalledWith('desktop_state')
  releaseListener()
  await flushPromises()
  expect(invoke).toHaveBeenCalledWith('desktop_state')
  publish('desktop-state', { phase: 'revoked', connected: false })
  finishSnapshot(approved())
  await flushPromises()
  expect(invoke).not.toHaveBeenCalledWith('pet_status')
  expect(view.get('[data-testid="commander-status"]').classes()).not.toContain('online')
  expect(local.adapter.read).not.toHaveBeenCalled()
  expect(local.adapter.clear).toHaveBeenCalledTimes(1)
  view.unmount()
})

it.each(['IndexedDB', 'WebCrypto'])('uses memory only when %s is unavailable', async unavailable => {
  const local = localConversation()
  if (unavailable === 'IndexedDB') local.adapter.read.mockRejectedValue(new Error('IndexedDB is unavailable'))
  else vi.stubGlobal('crypto', { randomUUID: crypto.randomUUID.bind(crypto) })
  const view = local.mount()
  await flushPromises()
  await view.get('textarea').setValue('Private transient question')
  await view.get('form').trigger('submit')
  await flushPromises()
  expect(view.get('[data-testid="chat-history"]').text()).toContain('Private transient question')
  await view.get('textarea').setValue('Private transient draft')
  await flushPromises()
  expect(local.adapter.write).not.toHaveBeenCalled()
  expect(JSON.stringify({ ...window.localStorage })).not.toContain('Private transient')
  view.unmount()

  const reopened = local.mount()
  await flushPromises()
  expect(reopened.get('textarea').element.value).toBe('')
  expect(reopened.find('[data-testid="chat-history"]').exists()).toBe(false)
  reopened.unmount()
})
