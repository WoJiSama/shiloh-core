<script setup lang="ts">
import { ref, shallowRef } from 'vue'
import { formatDate, useUiPreferences, type MessageKey } from '../../shared-ui'
import { publicError } from '../resource'
import { mutateCommitment, useOwnerCommitments, type CommitmentAction, type CommitmentItem, type CommitmentStatus } from './commitmentApi'

const { t, locale } = useUiPreferences()
const { data, loading, error, refresh } = useOwnerCommitments()
const busy = ref(false)
const actionError = shallowRef<unknown>()
const reconcileTarget = shallowRef<CommitmentItem>()
const evidence = ref('')
const outcome = ref<'completed' | 'failed'>('completed')
const dialog = ref<HTMLDialogElement>()
const statuses = {
  pending: 'status.pending', awaiting_approval: 'tasks.commitmentAwaiting',
  claimed: 'status.queued', executing: 'status.running', completed: 'status.succeeded',
  failed: 'status.failed', unknown: 'tasks.commitmentUnknown', cancelled: 'status.cancelled',
} as const satisfies Record<CommitmentStatus, MessageKey>
const actions = {
  cancel: 'tasks.commitmentCancel', retry: 'tasks.commitmentRetry', reconcile: 'tasks.commitmentReconcile',
} as const satisfies Record<CommitmentAction, MessageKey>

async function perform(operation: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  try {
    await operation()
    dialog.value?.close()
  } catch (failure) {
    actionError.value = failure
    refresh()
  } finally {
    busy.value = false
  }
}

function select(item: CommitmentItem, action: CommitmentAction) {
  if (busy.value) return
  if (action === 'reconcile') {
    reconcileTarget.value = item
    actionError.value = undefined
    evidence.value = ''
    outcome.value = 'completed'
    dialog.value?.showModal()
    return
  }
  if (window.confirm(t(action === 'cancel' ? 'tasks.commitmentConfirmCancel' : 'tasks.commitmentConfirmRetry'))) {
    void perform(() => mutateCommitment(item, { type: action }))
  }
}

function reconcile() {
  const item = reconcileTarget.value
  const evidenceSha256 = evidence.value.trim()
  if (!item || !/^[a-f0-9]{64}$/iu.test(evidenceSha256)) return
  return perform(() => mutateCommitment(item, { type: 'reconcile', outcome: outcome.value, evidenceSha256 }))
}
</script>

<template>
  <article class="sh-card domain-section">
    <header class="domain-row domain-split">
      <h2>{{ t('tasks.commitments') }}</h2>
      <button class="domain-button" type="button" :disabled="loading" @click="refresh">{{ t('common.refresh') }}</button>
    </header>
    <p v-if="error || (actionError && !dialog?.open)" class="domain-error" role="alert">{{ publicError(locale, error ?? actionError) }}</p>
    <p v-else-if="loading && !data">{{ t('common.loading') }}</p>
    <p v-else-if="!data?.commitments.length">{{ t('tasks.commitmentEmpty') }}</p>
    <div v-for="item in data?.commitments" :key="item.id" class="domain-row domain-split">
      <div>
        <strong>{{ item.title }}</strong>
        <p class="domain-muted">{{ t(statuses[item.status]) }} · {{ formatDate(locale, item.occurrenceAt) }}</p>
        <p v-if="item.scheduleAt !== item.occurrenceAt && item.status === 'pending'" class="domain-muted">
          {{ t('tasks.commitmentNextAttempt') }} · {{ formatDate(locale, item.scheduleAt) }}
        </p>
        <p v-if="item.recurring && item.status === 'failed'" class="domain-muted">{{ t('tasks.commitmentPaused') }}</p>
      </div>
      <div v-if="item.allowedActions.length" class="domain-actions">
        <button v-for="action in item.allowedActions" :key="action" class="domain-button" type="button" :disabled="busy" @click="select(item, action)">
          {{ t(actions[action]) }}
        </button>
      </div>
    </div>
    <dialog ref="dialog" class="domain-dialog">
      <form class="domain-section" @submit.prevent="reconcile">
        <h2>{{ t('tasks.commitmentReconcile') }}</h2>
        <p>{{ t('tasks.commitmentVerify') }}</p>
        <label>
          {{ t('tasks.commitmentOutcome') }}
          <select v-model="outcome" class="domain-input">
            <option value="completed">{{ t('status.succeeded') }}</option>
            <option value="failed">{{ t('status.failed') }}</option>
          </select>
        </label>
        <label>
          {{ t('tasks.commitmentEvidence') }}
          <input v-model.trim="evidence" class="domain-input" required minlength="64" maxlength="64" pattern="[a-fA-F0-9]{64}" spellcheck="false" />
        </label>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <div class="domain-actions">
          <button class="domain-button" type="button" @click="dialog?.close()">{{ t('common.cancel') }}</button>
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('tasks.commitmentReconcile') }}</button>
        </div>
      </form>
    </dialog>
  </article>
</template>
