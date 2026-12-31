<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { formatDate, useUiPreferences, type MessageKey } from '../../shared-ui'
import { confirmAction } from '../../lib/confirmDialog'
import { publicError } from '../resource'
import {
  mutateCommitment,
  resolveEvidenceSha256,
  useOwnerCommitments,
  type CommitmentAction,
  type CommitmentItem,
  type CommitmentStatus,
} from './commitmentApi'

const { t, locale } = useUiPreferences()
const { data, loading, error, refresh } = useOwnerCommitments()
const busy = ref(false)
const actionError = shallowRef<unknown>()
const notice = ref('')
const evidenceError = ref('')
const reconcileTarget = shallowRef<CommitmentItem>()
const evidence = ref('')
const outcome = ref<'completed' | 'failed'>('completed')
const dialog = ref<HTMLDialogElement>()
const reconcileDialogOpen = ref(false)

type StatusFilter = 'all' | 'pending' | 'unknown' | 'failed' | 'completed'
const searchQuery = ref('')
const statusFilter = ref<StatusFilter>('all')
const page = ref(1)
const pageSize = 10

const statuses = {
  pending: 'status.pending', awaiting_approval: 'tasks.commitmentAwaiting',
  claimed: 'status.queued', executing: 'status.running', completed: 'status.succeeded',
  failed: 'status.failed', unknown: 'tasks.commitmentUnknown', cancelled: 'status.cancelled',
} as const satisfies Record<CommitmentStatus, MessageKey>
const actions = {
  cancel: 'tasks.commitmentCancel', retry: 'tasks.commitmentRetry', reconcile: 'tasks.commitmentReconcile',
} as const satisfies Record<CommitmentAction, MessageKey>

const pendingStatuses: ReadonlySet<CommitmentStatus> = new Set(['pending', 'awaiting_approval', 'claimed', 'executing'])

const filteredCommitments = computed(() => {
  const query = searchQuery.value.trim().toLocaleLowerCase()
  return (data.value?.commitments ?? []).filter((item) => {
    if (statusFilter.value === 'pending' && !pendingStatuses.has(item.status)) return false
    if (statusFilter.value === 'unknown' && item.status !== 'unknown') return false
    if (statusFilter.value === 'failed' && item.status !== 'failed') return false
    if (statusFilter.value === 'completed' && item.status !== 'completed') return false
    if (query && !item.title.toLocaleLowerCase().includes(query)) return false
    return true
  })
})

const totalPages = computed(() => Math.max(1, Math.ceil(filteredCommitments.value.length / pageSize)))
const paginatedCommitments = computed(() => {
  const safePage = Math.min(page.value, totalPages.value)
  const start = (safePage - 1) * pageSize
  return filteredCommitments.value.slice(start, start + pageSize)
})

watch([searchQuery, statusFilter], () => {
  page.value = 1
})
watch(totalPages, (max) => {
  if (page.value > max) page.value = max
})

function openReconcileDialog(item: CommitmentItem) {
  reconcileTarget.value = item
  actionError.value = undefined
  evidenceError.value = ''
  evidence.value = ''
  outcome.value = 'completed'
  reconcileDialogOpen.value = true
  dialog.value?.showModal()
}

function closeReconcileDialog() {
  if (dialog.value?.open) dialog.value.close()
  reconcileDialogOpen.value = false
  actionError.value = undefined
  evidenceError.value = ''
}

function onDialogClose() {
  reconcileDialogOpen.value = false
  actionError.value = undefined
  evidenceError.value = ''
}

type CommitmentNoticeKey = 'tasks.commitmentCancelled' | 'tasks.commitmentRetried' | 'tasks.commitmentReconciled'

async function perform(operation: () => Promise<unknown>, successKey: CommitmentNoticeKey) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  notice.value = ''
  try {
    await operation()
    closeReconcileDialog()
    notice.value = t(successKey)
  } catch (failure) {
    actionError.value = failure
    refresh()
  } finally {
    busy.value = false
  }
}

async function select(item: CommitmentItem, action: CommitmentAction) {
  if (busy.value) return
  if (action === 'reconcile') {
    openReconcileDialog(item)
    return
  }
  const confirmed = await confirmAction({
    title: t(actions[action]),
    message: t(action === 'cancel' ? 'tasks.commitmentConfirmCancel' : 'tasks.commitmentConfirmRetry'),
    confirmText: t(actions[action]),
    cancelText: t('common.cancel'),
    danger: action === 'cancel',
  })
  if (!confirmed) return
  await perform(
    () => mutateCommitment(item, { type: action }),
    action === 'cancel' ? 'tasks.commitmentCancelled' : 'tasks.commitmentRetried',
  )
}

async function reconcile() {
  const item = reconcileTarget.value
  const raw = evidence.value.trim()
  if (!item) return
  if (!raw) {
    evidenceError.value = t('tasks.commitmentEvidenceRequired')
    return
  }
  evidenceError.value = ''
  let evidenceSha256: string
  try {
    evidenceSha256 = await resolveEvidenceSha256(raw)
  } catch {
    evidenceError.value = t('tasks.commitmentEvidenceRequired')
    return
  }
  await perform(
    () => mutateCommitment(item, { type: 'reconcile', outcome: outcome.value, evidenceSha256 }),
    'tasks.commitmentReconciled',
  )
}
</script>

<template>
  <article class="sh-card domain-section">
    <header class="domain-row domain-split commitment-header">
      <h2>{{ t('tasks.commitments') }}</h2>
      <button class="domain-button" type="button" :disabled="loading" @click="refresh">{{ t('common.refresh') }}</button>
    </header>
    <p v-if="notice" class="commitment-notice" role="status">{{ notice }}</p>
    <p v-if="error || (actionError && !reconcileDialogOpen)" class="domain-error" role="alert">{{ publicError(locale, error ?? actionError) }}</p>
    <div v-if="data?.commitments.length" class="commitment-filters">
      <input
        v-model="searchQuery"
        type="search"
        class="domain-input commitment-search"
        :placeholder="t('tasks.commitmentSearch')"
        :aria-label="t('tasks.commitmentSearch')"
      />
      <select
        v-model="statusFilter"
        class="domain-input commitment-status-select"
        :aria-label="t('tasks.commitmentOutcome')"
      >
        <option value="all">{{ t('tasks.commitmentFilterAll') }}</option>
        <option value="pending">{{ t('tasks.commitmentFilterPending') }}</option>
        <option value="unknown">{{ t('tasks.commitmentFilterUnknown') }}</option>
        <option value="failed">{{ t('tasks.commitmentFilterFailed') }}</option>
        <option value="completed">{{ t('tasks.commitmentFilterCompleted') }}</option>
      </select>
    </div>
    <p v-if="loading && !data" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="!data?.commitments.length" class="domain-empty">{{ t('tasks.commitmentEmpty') }}</p>
    <p v-else-if="!filteredCommitments.length" class="domain-empty">{{ t('tasks.commitmentNoMatches') }}</p>
    <div v-for="item in paginatedCommitments" :key="item.id" class="domain-row domain-split commitment-row">
      <div class="commitment-info">
        <strong class="domain-wrap">{{ item.title }}</strong>
        <p class="domain-muted">{{ t(statuses[item.status]) }} · {{ formatDate(locale, item.occurrenceAt) }}</p>
        <p v-if="item.scheduleAt !== item.occurrenceAt && item.status === 'pending'" class="domain-muted">
          {{ t('tasks.commitmentNextAttempt') }} · {{ formatDate(locale, item.scheduleAt) }}
        </p>
        <p v-if="item.recurring && item.status === 'failed'" class="domain-muted">{{ t('tasks.commitmentPaused') }}</p>
      </div>
      <div v-if="item.allowedActions.length" class="domain-actions">
        <button
          v-for="action in item.allowedActions"
          :key="action"
          class="domain-button"
          :data-tone="action === 'cancel' ? 'err' : undefined"
          type="button"
          :disabled="busy"
          @click="select(item, action)"
        >
          {{ t(actions[action]) }}
        </button>
      </div>
    </div>
    <nav v-if="filteredCommitments.length > pageSize" class="domain-row domain-split commitment-pagination" aria-label="Pagination">
      <span class="domain-muted domain-numeric">{{ t('tasks.commitmentPageInfo', { page, total: totalPages, count: filteredCommitments.length }) }}</span>
      <div class="domain-actions">
        <button class="domain-button" type="button" :disabled="page <= 1" @click="page -= 1">{{ t('tasks.commitmentPrev') }}</button>
        <button class="domain-button" type="button" :disabled="page >= totalPages" @click="page += 1">{{ t('tasks.commitmentNext') }}</button>
      </div>
    </nav>
    <dialog ref="dialog" class="domain-dialog" :aria-label="t('tasks.commitmentReconcile')" @close="onDialogClose" @cancel="onDialogClose">
      <form class="domain-section" novalidate @submit.prevent="reconcile">
        <h2>{{ t('tasks.commitmentReconcile') }}</h2>
        <p>{{ t('tasks.commitmentVerify') }}</p>
        <label class="domain-field">
          {{ t('tasks.commitmentOutcome') }}
          <select v-model="outcome" class="domain-input">
            <option value="completed">{{ t('status.succeeded') }}</option>
            <option value="failed">{{ t('status.failed') }}</option>
          </select>
        </label>
        <label class="domain-field">
          {{ t('tasks.commitmentEvidence') }}
          <input
            v-model="evidence"
            class="domain-input"
            :placeholder="t('tasks.commitmentEvidencePlaceholder')"
            spellcheck="false"
            @input="evidenceError = ''"
          />
          <span class="domain-muted">{{ t('tasks.commitmentEvidenceHint') }}</span>
        </label>
        <p v-if="evidenceError" class="domain-error" role="alert">{{ evidenceError }}</p>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <div class="domain-actions">
          <button class="domain-button" type="button" @click="closeReconcileDialog">{{ t('common.cancel') }}</button>
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('tasks.commitmentReconcile') }}</button>
        </div>
      </form>
    </dialog>
  </article>
</template>

<style scoped>
.commitment-header { flex-wrap: wrap; gap: 10px; }
.commitment-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.commitment-search { flex: 1 1 220px; }
.commitment-status-select { flex: 0 1 180px; }
.commitment-row {
  flex-wrap: wrap;
  gap: 10px 14px;
  padding: 10px 0;
  border-top: 1px solid var(--sh-border);
}
.commitment-info { min-width: 0; flex: 1 1 220px; display: grid; gap: 2px; }
.commitment-notice {
  padding: 10px 12px;
  border-radius: var(--sh-radius-control);
  color: var(--sh-ok);
  background: var(--sh-ok-soft);
  font-size: 13px;
}
.commitment-pagination { flex-wrap: wrap; gap: 10px; padding-top: 6px; border-top: 1px solid var(--sh-border); }
</style>
