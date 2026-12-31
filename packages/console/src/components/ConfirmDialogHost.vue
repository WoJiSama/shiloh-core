<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useUiPreferences } from '../shared-ui'
import {
  activeConfirmDialog,
  registerConfirmHost,
  resolveConfirmDialog
} from '../lib/confirmDialog'

const { locale, t } = useUiPreferences()
const dialogEl = ref<HTMLElement | null>(null)
const cancelBtn = ref<HTMLButtonElement | null>(null)
const confirmBtn = ref<HTMLButtonElement | null>(null)

let unregisterHost: (() => void) | null = null
let previousFocus: HTMLElement | null = null

const isEn = computed(() => locale.value === 'en-US')
const dialog = computed(() => activeConfirmDialog.value)

const resolvedTitle = computed(() => {
  if (!dialog.value) return ''
  if (dialog.value.title) return dialog.value.title
  if (dialog.value.danger) return isEn.value ? 'Confirm action' : '请确认操作'
  return isEn.value ? 'Please confirm' : '请确认'
})

const resolvedConfirmText = computed(() => {
  if (dialog.value?.confirmText) return dialog.value.confirmText
  return isEn.value ? 'Confirm' : '确认'
})

const resolvedCancelText = computed(() => {
  if (dialog.value?.cancelText) return dialog.value.cancelText
  return t('common.cancel')
})

const titleId = computed(() => `sh-confirm-title-${dialog.value?.id ?? 0}`)
const messageId = computed(() => `sh-confirm-message-${dialog.value?.id ?? 0}`)

function cancel() {
  resolveConfirmDialog(false)
}

function confirm() {
  resolveConfirmDialog(true)
}

function onKeydown(event: KeyboardEvent) {
  if (!dialog.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    cancel()
    return
  }
  if (event.key === 'Enter' && !dialog.value.danger) {
    const active = document.activeElement
    if (active === cancelBtn.value) return
    event.preventDefault()
    event.stopPropagation()
    confirm()
    return
  }
  if (event.key === 'Tab') {
    const cancelEl = cancelBtn.value
    const confirmEl = confirmBtn.value
    if (!cancelEl || !confirmEl) return
    const active = document.activeElement
    if (event.shiftKey) {
      if (active === cancelEl || !dialogEl.value?.contains(active)) {
        event.preventDefault()
        confirmEl.focus()
      }
    } else if (active === confirmEl || !dialogEl.value?.contains(active)) {
      event.preventDefault()
      cancelEl.focus()
    }
  }
}

watch(
  dialog,
  (next, prev) => {
    if (next && !prev) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      window.addEventListener('keydown', onKeydown, true)
      // Default focus to Cancel for destructive actions to prevent accidental Enter confirms.
      const preferred = next.danger ? cancelBtn.value : confirmBtn.value
      preferred?.focus()
    } else if (next && prev && next.id !== prev.id) {
      const preferred = next.danger ? cancelBtn.value : confirmBtn.value
      preferred?.focus()
    } else if (!next && prev) {
      window.removeEventListener('keydown', onKeydown, true)
      const target = previousFocus
      previousFocus = null
      if (target && target.isConnected) target.focus()
    }
  },
  { flush: 'post' }
)

onMounted(() => {
  unregisterHost = registerConfirmHost()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  unregisterHost?.()
  unregisterHost = null
  previousFocus = null
})
</script>

<template>
  <Teleport to="body">
    <div v-if="dialog" class="sh-confirm-backdrop" @click.self="cancel">
      <div
        ref="dialogEl"
        class="sh-card sh-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        :aria-labelledby="titleId"
        :aria-describedby="messageId"
        tabindex="-1"
      >
        <h2 :id="titleId" class="sh-confirm-title">{{ resolvedTitle }}</h2>
        <p :id="messageId" class="sh-confirm-message">{{ dialog.message }}</p>
        <div class="sh-confirm-actions">
          <button
            ref="cancelBtn"
            type="button"
            class="sh-confirm-btn"
            data-testid="confirm-dialog-cancel"
            @click="cancel"
          >
            {{ resolvedCancelText }}
          </button>
          <button
            ref="confirmBtn"
            type="button"
            class="sh-confirm-btn"
            :data-tone="dialog.danger ? 'danger' : 'brand'"
            data-testid="confirm-dialog-confirm"
            @click="confirm"
          >
            {{ resolvedConfirmText }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.sh-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 3000;
  display: grid;
  place-items: center;
  padding: 16px;
  background: var(--sh-backdrop, rgba(15, 23, 42, 0.45));
  backdrop-filter: blur(2px);
}

.sh-confirm-dialog {
  width: min(440px, 100%);
  padding: 20px 22px;
  background: var(--sh-card);
  border: 1px solid var(--sh-border);
  border-radius: var(--sh-radius);
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.22);
  color: var(--sh-text);
  display: grid;
  gap: 12px;
}

.sh-confirm-title {
  margin: 0;
  font-size: 16px;
  font-weight: 660;
  line-height: 1.4;
  color: var(--sh-text);
}

.sh-confirm-message {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
  color: var(--sh-text-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.sh-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
  flex-wrap: wrap;
}

.sh-confirm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  padding: 6px 14px;
  border: 1px solid var(--sh-border-strong);
  border-radius: var(--sh-radius-control);
  background: var(--sh-card);
  color: var(--sh-text);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition:
    background-color 140ms ease,
    border-color 140ms ease,
    filter 140ms ease;
}

.sh-confirm-btn:hover {
  background: var(--sh-subtle);
}

.sh-confirm-btn[data-tone='brand'] {
  background: var(--sh-brand-fill);
  border-color: transparent;
  color: #ffffff;
}

.sh-confirm-btn[data-tone='brand']:hover {
  filter: brightness(0.93);
}

.sh-confirm-btn[data-tone='danger'] {
  background: var(--sh-err);
  border-color: transparent;
  color: #ffffff;
}

.sh-confirm-btn[data-tone='danger']:hover {
  filter: brightness(0.92);
}

.sh-confirm-btn:focus-visible {
  outline: 2px solid var(--sh-brand);
  outline-offset: 2px;
}
</style>
