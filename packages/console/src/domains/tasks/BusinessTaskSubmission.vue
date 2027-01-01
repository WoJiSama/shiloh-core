<script setup lang="ts">
import { computed, reactive, ref, shallowRef } from 'vue'
import type { BusinessTaskReceipt, BusinessTaskSubmission } from '../../../../core/contracts/businessTasks.js'
import type { WorkflowDefinition, WorkflowGraph } from '../../../../core/contracts/workflows.js'
import { api, ApiError } from '../../lib/api'
import { randomUuid } from '../../lib/browserCrypto'
import { useUiPreferences } from '../../shared-ui'
import { publicError } from '../resource'

const emit = defineEmits<{ created: [task: BusinessTaskReceipt] }>()
const { t, locale } = useUiPreferences()
const dialog = ref<HTMLDialogElement>()
const form = reactive({ title: '', description: '', packId: '', subject: '', attachments: '', source: 'none', baseline: '', graph: '' })
const baseline = shallowRef<WorkflowDefinition[]>([])
const baselineError = shallowRef<unknown>()
const loadingBaseline = ref(false)
const busy = ref(false)
const invalid = ref(false)
const error = shallowRef<unknown>()
const uncertain = shallowRef<BusinessTaskSubmission>()
const locked = computed(() => busy.value || !!uncertain.value)
let key = ''

function open() {
  if (!uncertain.value) {
    Object.assign(form, { title: '', description: '', packId: '', subject: '', attachments: '', source: 'none', baseline: '', graph: '' })
    key = randomUuid()
    invalid.value = false
    error.value = undefined
  }
  dialog.value?.showModal()
}

async function loadBaseline() {
  if (form.source !== 'baseline' || loadingBaseline.value) return
  baselineError.value = undefined
  loadingBaseline.value = true
  try {
    baseline.value = (await api<{ definitions: WorkflowDefinition[] }>('/api/workflows')).definitions
  } catch (cause) {
    baselineError.value = cause
  } finally {
    loadingBaseline.value = false
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function submission(): BusinessTaskSubmission {
  const subject: unknown = JSON.parse(form.subject)
  const attachments: unknown = form.attachments.trim() ? JSON.parse(form.attachments) : []
  if (!isObject(subject) || !Array.isArray(attachments) || !attachments.every(isObject)) throw new Error()
  const input: BusinessTaskSubmission = { title: form.title, description: form.description, subject_ref: subject, attachments }
  if (form.packId.trim()) input.packId = form.packId.trim()
  if (form.source === 'baseline') {
    if (!baseline.value.some(item => item.graph.id === form.baseline)) throw new Error()
    input.baselineWorkflowId = form.baseline
  }
  if (form.source === 'custom') {
    const graph: unknown = JSON.parse(form.graph)
    if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw new Error()
    input.workflowGraph = graph as WorkflowGraph
  }
  return input
}

async function submit() {
  if (busy.value) return
  invalid.value = false
  error.value = undefined
  let input: BusinessTaskSubmission
  try {
    input = uncertain.value ?? submission()
  } catch {
    invalid.value = true
    return
  }
  busy.value = true
  try {
    const { task } = await api<{ task: BusinessTaskReceipt }>('/api/tasks', {
      method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(input),
      cache: 'no-store', redirect: 'error',
    })
    uncertain.value = undefined
    dialog.value?.close()
    emit('created', task)
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status >= 500 || cause.status === 408) uncertain.value = input
    error.value = cause
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <button type="button" class="domain-button" data-tone="brand" @click="open">
    {{ t(uncertain ? 'businessTasks.resumeEdit' : 'businessTasks.create') }}
  </button>
  <dialog ref="dialog" class="domain-dialog" :aria-label="t('businessTasks.create')" @cancel="busy && $event.preventDefault()">
    <form class="domain-section" @submit.prevent="submit">
      <h2>{{ t('businessTasks.create') }}</h2>
      <fieldset :disabled="locked" class="submission-fields domain-stack">
        <label class="domain-field">{{ t('businessTasks.title') }}<input v-model="form.title" class="domain-input" maxlength="512" required /></label>
        <label class="domain-field">{{ t('businessTasks.description') }}<textarea v-model="form.description" class="domain-input" rows="2" maxlength="65536" /></label>
        <label class="domain-field">{{ t('businessTasks.pack') }}<input v-model="form.packId" class="domain-input" maxlength="128" /></label>
        <label class="domain-field">{{ t('businessTasks.subject') }}<textarea v-model="form.subject" class="domain-input" rows="3" required spellcheck="false" /></label>
        <label class="domain-field">{{ t('businessTasks.attachments') }}<textarea v-model="form.attachments" class="domain-input" rows="2" spellcheck="false" /></label>
        <label class="domain-field">{{ t('businessTasks.workflowSource') }}
          <select v-model="form.source" class="domain-input" @change="loadBaseline">
            <option value="none">{{ t('businessTasks.noWorkflow') }}</option>
            <option value="baseline">{{ t('businessTasks.baseline') }}</option>
            <option value="custom">{{ t('businessTasks.custom') }}</option>
          </select>
        </label>
        <label v-if="form.source === 'baseline'" class="domain-field">{{ t('businessTasks.baseline') }}
          <select v-model="form.baseline" class="domain-input" required>
            <option value="">{{ t('businessTasks.chooseBaseline') }}</option>
            <option v-for="item in baseline" :key="item.graph.id" :value="item.graph.id">{{ item.graph.title }}</option>
          </select>
        </label>
        <p v-if="form.source === 'baseline' && loadingBaseline" role="status">{{ t('common.loading') }}</p>
        <p v-if="form.source === 'baseline' && baselineError" class="domain-error" role="alert">{{ publicError(locale, baselineError) }}</p>
        <label v-if="form.source === 'custom'" class="domain-field">{{ t('businessTasks.graphJson') }}
          <textarea v-model="form.graph" class="domain-input" rows="7" required spellcheck="false" />
        </label>
      </fieldset>
      <p v-if="invalid" class="domain-error" role="alert">{{ t('businessTasks.invalidJson') }}</p>
      <p v-if="uncertain" class="domain-error" role="alert">{{ t('businessTasks.uncertain') }}</p>
      <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
      <div class="domain-actions">
        <button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t(uncertain ? 'businessTasks.retrySubmit' : 'businessTasks.create') }}</button>
        <button type="button" class="domain-button" :disabled="busy" @click="dialog?.close()">{{ t('common.close') }}</button>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.submission-fields { border: 0; margin: 0; min-inline-size: 0; padding: 0; }
</style>
