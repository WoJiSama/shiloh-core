// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '../src/bridge'
import ClipboardSync from '../src/ClipboardSync.vue'

vi.mock('../src/bridge', () => ({ invoke: vi.fn() }))

const deviceId = 'fixture-device'
const id = '765d99dc-cdda-4a53-ac33-f301986527d1'
const entry = { entryId: id, deviceId: 'other-device', sourceApp: 'Editor.exe', text: 'Sample note', createdAt: Date.now() }
const page = { cursor: 1, auto: false, more: false, entries: [entry], tombstones: [] }
const args = (command: object) => ({ deviceId, command })
const open = () => mount(ClipboardSync, { props: { deviceId, active: true } })

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  vi.mocked(invoke).mockResolvedValue({ ok: true })
})

describe('device clipboard', () => {
  it('directs oversized text to explicit file transfer', async () => {
    const view = open()
    vi.mocked(invoke).mockRejectedValueOnce('clipboard-use-file-transfer')
    await view.get('.clipboard-sync-actions button:first-child').trigger('click')
    await flushPromises()
    expect(view.get('[role=status]').text()).toContain('256 KiB')
    expect(view.get('[role=status]').text()).toContain('「传文件」')
    expect(invoke).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it('starts manually and uses the window shortcut without reading from the webview', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(page)
    const view = open()
    expect(invoke).not.toHaveBeenCalled()
    window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyC' }))
    await flushPromises()
    expect(invoke).toHaveBeenNthCalledWith(1, 'sync_clipboard', args({ action: 'publish', mode: 'manual' }))
    expect(view.text()).toContain('Editor.exe · other-device')
    expect(view.text()).toContain('Sample note')
    expect(view.emitted('copy')).toBeUndefined()
    await view.get('.entry-meta button').trigger('click')
    expect(view.emitted('copy')).toEqual([[entry]])
    view.unmount()
  })

  it('requires local consent even when a pull reports server auto enabled', async () => {
    const view = open()
    vi.mocked(invoke).mockResolvedValueOnce({ ...page, auto: true })
    await view.get('.clipboard-sync-actions button:nth-child(2)').trigger('click')
    await flushPromises()
    view.vm.clipboardChanged()
    expect(invoke).toHaveBeenCalledTimes(1)
    await view.get('.clipboard-sync-actions button:last-child').trigger('click')
    vi.mocked(invoke).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ...page, auto: true })
    await view.get('.clipboard-sync > div:last-of-type button').trigger('click')
    await flushPromises()
    expect(view.emitted('monitoring')).toEqual([[true]])
    vi.mocked(invoke).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ...page, auto: true })
    view.vm.clipboardChanged()
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('sync_clipboard', args({ action: 'publish', mode: 'auto' }))
    expect(view.emitted('copy')).toBeUndefined()
    view.unmount()
  })

  it('persists offline delete IDs and makes tombstones win over later pages', async () => {
    const view = open()
    vi.mocked(invoke).mockResolvedValueOnce(page)
    await view.get('.clipboard-sync-actions button:nth-child(2)').trigger('click')
    await flushPromises()
    vi.mocked(invoke).mockRejectedValueOnce('clipboard-offline')
    await view.get('.entry-meta button:last-child').trigger('click')
    await flushPromises()
    expect(view.text()).not.toContain('Sample note')
    expect(localStorage.getItem('shiloh.desktop.clipboard-deletes.' + deviceId)).toContain(id)
    expect(localStorage.getItem('shiloh.desktop.clipboard-deletes.' + deviceId)).not.toContain(entry.text)
    view.unmount()

    const restarted = open()
    vi.mocked(invoke).mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ...page, entries: [], tombstones: [id], more: true })
      .mockResolvedValueOnce({ ...page, cursor: 2 })
    await restarted.get('.clipboard-sync-actions button:nth-child(2)').trigger('click')
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith('sync_clipboard', args({ action: 'delete', entryId: id }))
    expect(invoke).toHaveBeenCalledWith('sync_clipboard', args({ action: 'pull', cursor: 1 }))
    expect(restarted.text()).not.toContain('Sample note')
    restarted.unmount()
  })
})
