import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ConfirmDialogHost from '../components/ConfirmDialogHost.vue'
import { activeConfirmDialog, confirmAction } from './confirmDialog'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('confirmAction & ConfirmDialogHost', () => {
  it('degrades safely to window.confirm when no ConfirmDialogHost is mounted', async () => {
    const spy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await expect(confirmAction('Delete this item?')).resolves.toBe(true)
    expect(spy).toHaveBeenCalledExactlyOnceWith('Delete this item?')

    spy.mockReturnValue(false)
    await expect(confirmAction({ title: 'Remove', message: 'Are you sure?', danger: true })).resolves.toBe(false)
    expect(spy).toHaveBeenLastCalledWith('Are you sure?')
  })

  it('resolves true on confirm click and false on cancel click with alertdialog semantics', async () => {
    const wrapper = mount(ConfirmDialogHost, { attachTo: document.body })
    try {
      const first = confirmAction('保存更改？')
      await nextTick()
      const dialog = document.body.querySelector('[role="alertdialog"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.getAttribute('aria-modal')).toBe('true')
      expect(dialog?.textContent).toContain('保存更改？')

      ;(document.body.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click()
      await expect(first).resolves.toBe(true)
      await nextTick()
      expect(activeConfirmDialog.value).toBeNull()

      const second = confirmAction({ title: '重置设置', message: '确认重置吗？', confirmText: '重置', cancelText: '返回' })
      await nextTick()
      const cancelBtn = document.body.querySelector('[data-testid="confirm-dialog-cancel"]') as HTMLButtonElement
      expect(cancelBtn.textContent?.trim()).toBe('返回')
      cancelBtn.click()
      await expect(second).resolves.toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('supports Escape to cancel, Enter to confirm non-danger, and ignores Enter on danger dialogs', async () => {
    const wrapper = mount(ConfirmDialogHost, { attachTo: document.body })
    try {
      const escPromise = confirmAction('Press escape')
      await nextTick()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await expect(escPromise).resolves.toBe(false)

      const enterPromise = confirmAction('Press enter')
      await nextTick()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await expect(enterPromise).resolves.toBe(true)

      const dangerPromise = confirmAction({ message: 'Permanent delete', danger: true })
      await nextTick()
      const cancelBtn = document.body.querySelector('[data-testid="confirm-dialog-cancel"]') as HTMLButtonElement
      expect(document.activeElement).toBe(cancelBtn)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushPromises()
      expect(activeConfirmDialog.value?.message).toBe('Permanent delete')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await expect(dangerPromise).resolves.toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('cancels on backdrop click and queues concurrent requests sequentially', async () => {
    const wrapper = mount(ConfirmDialogHost, { attachTo: document.body })
    try {
      const first = confirmAction('First prompt')
      const second = confirmAction('Second prompt')
      await nextTick()
      expect(activeConfirmDialog.value?.message).toBe('First prompt')

      const backdrop = document.body.querySelector('.sh-confirm-backdrop') as HTMLElement
      backdrop.click()
      await expect(first).resolves.toBe(false)
      await nextTick()
      expect(activeConfirmDialog.value?.message).toBe('Second prompt')

      ;(document.body.querySelector('[data-testid="confirm-dialog-confirm"]') as HTMLButtonElement).click()
      await expect(second).resolves.toBe(true)
    } finally {
      wrapper.unmount()
    }
  })

  it('resolves pending dialogs to false if the host unmounts', async () => {
    const wrapper = mount(ConfirmDialogHost, { attachTo: document.body })
    const promise = confirmAction('Will unmount')
    await nextTick()
    wrapper.unmount()
    await expect(promise).resolves.toBe(false)
    expect(activeConfirmDialog.value).toBeNull()
  })
})
