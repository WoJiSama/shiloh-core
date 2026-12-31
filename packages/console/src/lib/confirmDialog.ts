import { readonly, ref } from 'vue'

export interface ConfirmDialogOptions {
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}

export interface PendingConfirmDialog {
  id: number
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  danger: boolean
}

interface QueueEntry {
  dialog: PendingConfirmDialog
  resolve: (confirmed: boolean) => void
}

const currentDialog = ref<PendingConfirmDialog | null>(null)
const queue: QueueEntry[] = []
let activeResolve: ((confirmed: boolean) => void) | null = null
let nextId = 1
let hostCount = 0

export const activeConfirmDialog = readonly(currentDialog)

function normalizeOptions(options: string | ConfirmDialogOptions): ConfirmDialogOptions {
  if (typeof options === 'string') return { message: options }
  return options
}

function showNext(): void {
  if (currentDialog.value || queue.length === 0) return
  const entry = queue.shift()!
  activeResolve = entry.resolve
  currentDialog.value = entry.dialog
}

/**
 * Registers a mounted ConfirmDialogHost instance.
 * Returns an unregister callback that cancels pending dialogs if the last host unmounts.
 */
export function registerConfirmHost(): () => void {
  hostCount += 1
  showNext()
  let active = true
  return () => {
    if (!active) return
    active = false
    hostCount = Math.max(0, hostCount - 1)
    if (hostCount === 0) {
      if (activeResolve) {
        const resolve = activeResolve
        activeResolve = null
        currentDialog.value = null
        resolve(false)
      }
      while (queue.length > 0) {
        queue.shift()!.resolve(false)
      }
    }
  }
}

/**
 * Resolves the currently displayed confirmation dialog and displays the next queued request.
 */
export function resolveConfirmDialog(confirmed: boolean): void {
  if (!activeResolve) {
    currentDialog.value = null
    return
  }
  const resolve = activeResolve
  activeResolve = null
  currentDialog.value = null
  resolve(confirmed)
  showNext()
}

/**
 * Non-blocking async confirmation dialog backed by ConfirmDialogHost.
 * Safely degrades to window.confirm in test environments where no host is mounted.
 */
export function confirmAction(options: string | ConfirmDialogOptions): Promise<boolean> {
  const normalized = normalizeOptions(options)
  if (hostCount === 0) {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      return Promise.resolve(window.confirm(normalized.message))
    }
    return Promise.resolve(false)
  }

  return new Promise<boolean>((resolve) => {
    queue.push({
      dialog: {
        id: nextId++,
        title: normalized.title,
        message: normalized.message,
        confirmText: normalized.confirmText,
        cancelText: normalized.cancelText,
        danger: normalized.danger === true
      },
      resolve
    })
    showNext()
  })
}
