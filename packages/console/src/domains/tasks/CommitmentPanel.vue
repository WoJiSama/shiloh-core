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
const statusTones: Partial<Record<CommitmentStatus, 'ok' | 'brand' | 'warn' | 'err'>> = {
  awaiting_approval: 'warn', executing: 'brand', completed: 'ok', failed: 'err', unknown: 'warn',
}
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
    <h2>{{ t('tasks.commitments') }}</h2>
    <div class="wb-toolbar commitment-toolbar">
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
          :aria-label="locale === 'en-US' ? 'Filter by status' : '按状态筛选'"
        >
          <option value="all">{{ t('tasks.commitmentFilterAll') }}</option>
          <option value="pending">{{ t('tasks.commitmentFilterPending') }}</option>
          <option value="unknown">{{ t('tasks.commitmentFilterUnknown') }}</option>
          <option value="failed">{{ t('tasks.commitmentFilterFailed') }}</option>
          <option value="completed">{{ t('tasks.commitmentFilterCompleted') }}</option>
        </select>
      </div>
      <button class="domain-button" type="button" :disabled="loading" @click="refresh">{{ t('common.refresh') }}</button>
    </div>
    <p v-if="notice" class="commitment-notice" role="status">{{ notice }}</p>
    <p v-if="error || (actionError && !reconcileDialogOpen)" class="domain-error" role="alert">{{ publicError(locale, error ?? actionError) }}</p>
    <p v-if="loading && !data" role="status">{{ t('common.loading') }}</p>
    <p v-else-if="!data?.commitments.length" class="domain-empty">{{ t('tasks.commitmentEmpty') }}</p>
    <p v-else-if="!filteredCommitments.length" class="domain-empty">{{ t('tasks.commitmentNoMatches') }}</p>
    <div v-else class="wb-table-wrap">
      <table class="wb-table commitment-table" :aria-label="t('tasks.commitments')">
        <thead>
          <tr>
            <th scope="col">{{ t('businessTasks.title') }}</th>
            <th scope="col">{{ locale === 'en-US' ? 'Status' : '状态' }}</th>
            <th scope="col">{{ locale === 'en-US' ? 'Scheduled for' : '计划时间' }}</th>
            <th scope="col" class="col-actions">{{ locale === 'en-US' ? 'Actions' : '操作' }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in paginatedCommitments" :key="item.id" class="commitment-row">
            <th scope="row" class="commitment-title"><strong class="wb-cell-title domain-wrap">{{ item.title }}</strong></th>
            <td class="commitment-status">
              <span class="domain-badge" :data-tone="statusTones[item.status]">{{ t(statuses[item.status]) }}</span>
              <span v-if="item.recurring && item.status === 'failed'" class="wb-cell-sub">{{ t('tasks.commitmentPaused') }}</span>
            </td>
            <td class="commitment-schedule">
              <time>{{ formatDate(locale, item.occurrenceAt) }}</time>
              <span v-if="item.scheduleAt !== item.occurrenceAt && item.status === 'pending'" class="wb-cell-sub">
                {{ t('tasks.commitmentNextAttempt') }} · {{ formatDate(locale, item.scheduleAt) }}
              </span>
            </td>
            <td class="commitment-actions" :class="{ 'has-actions': item.allowedActions.length }">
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
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <nav v-if="filteredCommitments.length > pageSize" class="wb-toolbar commitment-pagination"
      :aria-label="locale === 'en-US' ? 'Commitment pages' : '承诺分页'">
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
.commitment-toolbar > button { margin-inline-start: auto; }
.commitment-filters {
  display: flex;
  flex: 1 1 340px;
  min-width: 0;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.commitment-search { flex: 1 1 180px; max-width: 24rem; }
.commitment-status-select { flex: 0 1 140px; width: auto; max-width: 100%; }
.commitment-table { table-layout: fixed; }
.commitment-table thead th:nth-child(2) { width: 18%; }
.commitment-table thead th:nth-child(3) { width: 25%; }
.commitment-table thead th:nth-child(4) { width: 25%; }
.commitment-schedule { font-variant-numeric: tabular-nums; }
.commitment-actions > .domain-actions { justify-content: flex-end; }
.commitment-notice {
  padding: 10px 12px;
  border-radius: var(--sh-radius-control);
  color: var(--sh-ok);
  background: var(--sh-ok-soft);
  font-size: 13px;
}
.commitment-pagination { padding-top: 2px; }
@media (max-width: 640px) {
  .commitment-table thead { clip-path: inset(50%); position: absolute; width: 1px; height: 1px; overflow: hidden; }
  .commitment-table tbody, .commitment-row > * { display: block; }
  .commitment-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 5px 8px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--sh-border);
  }
  .commitment-row:last-child { border-bottom: 0; }
  .commitment-table .commitment-row > * { border: 0; padding: 0; }
  .commitment-schedule, .commitment-actions { grid-column: 1 / -1; }
  .commitment-actions:not(.has-actions) { display: none; }
  .commitment-actions > .domain-actions { justify-content: flex-start; margin-top: 3px; }
  .commitment-status .wb-cell-sub { max-width: 10ch; }
}
</style>
