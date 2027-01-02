<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  hasTaskPermission, type BusinessTask, type BusinessTaskReceipt, type BusinessTaskAction, type BusinessTaskSummary,
  type BusinessTaskState, type TaskPermission,
} from '../../../../core/contracts/businessTasks.js'
import type { WorkflowGraph } from '../../../../core/contracts/workflows.js'
import { api } from '../../lib/api'
import { confirmAction } from '../../lib/confirmDialog'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { publicError } from '../resource'
import BusinessTaskSubmission from './BusinessTaskSubmission.vue'
import BusinessTaskWorkflow from './BusinessTaskWorkflow.vue'

const { t, locale } = useUiPreferences()
const route = useRoute()
const router = useRouter()
const base = '/api/tasks'
const statuses = {
  PENDING: 'businessTasks.pending', RUNNING: 'businessTasks.running', WAITING: 'businessTasks.waiting',
  CLOSED: 'businessTasks.closed', FAILED: 'businessTasks.failed', CANCELLED: 'businessTasks.cancelled',
  QUEUED: 'businessTasks.queued', WAITING_APPROVAL: 'businessTasks.waitingApproval', SUCCEEDED: 'businessTasks.succeeded',
} as const
const statusTones: Partial<Record<BusinessTaskState, 'ok' | 'brand' | 'warn' | 'err'>> = {
  RUNNING: 'brand', WAITING: 'warn', CLOSED: 'ok', FAILED: 'err',
}
const markers = { running: 'businessTasks.running', approval: 'businessTasks.waitingApproval', verification: 'businessTasks.verification' } as const
type ActionLabel = 'common.approve' | 'common.reject' | 'businessTasks.retry' | 'businessTasks.fail' |
  'businessTasks.cancel' | 'businessTasks.start' | 'businessTasks.resume' | 'businessTasks.wait' | 'businessTasks.complete'
type Action = { label: ActionLabel; value: BusinessTaskAction; danger?: boolean }
type Revision = { revision: number; createdMs: number; graph: WorkflowGraph }
const props = defineProps<{ canList: boolean; canSubmit: boolean }>()
const rows = shallowRef<BusinessTaskSummary[]>([])
const cursor = ref<string | null>(null)
const permissions = shallowRef<TaskPermission[]>([])
const loading = ref(false)
const listError = shallowRef<unknown>()
const detailError = shallowRef<unknown>()
const actionError = shallowRef<unknown>()
const detailLoading = ref(false)
const busy = ref(false)
const task = shallowRef<BusinessTask>()
const revisions = shallowRef<Revision[]>([])
const before = ref<number | null>(null)
const historyOpen = ref(false)
const historyLoading = ref(false)
const historyError = shallowRef<unknown>()
const receipt = ref('')
const selectedId = computed(() => typeof route.query.businessTaskId === 'string' ? route.query.businessTaskId : '')
const taskPath = (id: string) => base + '/' + encodeURIComponent(id)
const allowed = (permission: TaskPermission) => hasTaskPermission(permissions.value, permission)
const frozen = computed(() => !!task.value?.run.cancelRequested &&
  ['QUEUED', 'RUNNING', 'WAITING_APPROVAL'].includes(task.value.run.status))
const canEdit = computed(() => !!task.value && allowed('tasks.edit_workflow') &&
  !frozen.value && (task.value.status === 'PENDING' ||
    (['RUNNING', 'WAITING'].includes(task.value.status) && !!task.value.workflowGraph)))
let listGeneration = 0
let detailGeneration = 0
let historyGeneration = 0
let disposed = false

const actions = computed<Action[]>(() => {
  if (!task.value) return []
  const { status, version, run } = task.value
  if (status === 'WAITING' && run.status === 'WAITING_APPROVAL' && (!frozen.value || !allowed('tasks.transition'))) {
    if (!allowed('tasks.approve')) return []
    const reject: Action = { label: 'common.reject', value: { action: 'reject', expectedVersion: version }, danger: true }
    if (frozen.value) return [reject]
    const approvals: Action[] = [
      { label: 'common.approve', value: { action: 'approve', expectedVersion: version } },
      reject,
    ]
    return approvals
  }
  if (!allowed('tasks.transition')) return []
  if (status === 'FAILED') return [{ label: 'businessTasks.retry', value: { action: 'retry', expectedVersion: version } }]
  if (status === 'CLOSED' || status === 'CANCELLED') return []
  const transition = (status: BusinessTaskState, label: ActionLabel, danger = false): Action =>
    ({ label, danger, value: { action: 'transition', status, expectedVersion: version } })
  const result = [
    transition('FAILED', 'businessTasks.fail', true),
    transition('CANCELLED', 'businessTasks.cancel', true),
  ]
  if (frozen.value) return result
  if (status === 'PENDING') result.unshift(transition('RUNNING', 'businessTasks.start'))
  if (status === 'WAITING') result.unshift(transition('RUNNING', 'businessTasks.resume'))
  if (status === 'RUNNING') {
    result.unshift(transition('CLOSED', 'businessTasks.complete'), transition('WAITING', 'businessTasks.wait'))
  }
  return result
})

async function loadList(append = false) {
  if (!props.canList) return
  const generation = ++listGeneration
  loading.value = true
  listError.value = undefined
  const query = new URLSearchParams({ limit: '25' })
  if (append && cursor.value) query.set('cursor', cursor.value)
  try {
    const result = await api<{ tasks: BusinessTaskSummary[]; nextCursor: string | null; permissions: TaskPermission[] }>(
      base + '?' + query,
    )
    if (generation !== listGeneration) return
    const known = new Set(append ? rows.value.map(row => row.taskId) : [])
    rows.value = [...(append ? rows.value : []), ...result.tasks.filter(row => !known.has(row.taskId))]
    cursor.value = result.nextCursor
    permissions.value = result.permissions
  } catch (cause) {
    if (generation === listGeneration) listError.value = cause
  } finally {
    if (generation === listGeneration) loading.value = false
  }
}

async function loadDetail(id: string) {
  const generation = ++detailGeneration
  if (!id || !props.canList) return
  detailLoading.value = true
  detailError.value = undefined
  actionError.value = undefined
  try {
    const result = await api<{ task: BusinessTask }>(taskPath(id))
    if (generation === detailGeneration) task.value = result.task
  } catch (cause) {
    if (generation === detailGeneration) {
      task.value = undefined
      detailError.value = cause
    }
  } finally {
    if (generation === detailGeneration) detailLoading.value = false
  }
}

function refresh() {
  void loadList()
  void loadDetail(selectedId.value)
}

async function loadHistory(append = false) {
  const id = selectedId.value
  if (!id) return
  const generation = ++historyGeneration
  historyOpen.value = true
  historyLoading.value = true
  historyError.value = undefined
  try {
    const query = append && before.value !== null ? '?before=' + before.value : ''
    const data = await api<{ revisions: Revision[]; nextBefore: number | null }>(taskPath(id) + '/revisions' + query)
    if (generation !== historyGeneration) return
    revisions.value = [...(append ? revisions.value : []), ...data.revisions]
    before.value = data.nextBefore
  } catch (cause) {
    if (generation === historyGeneration) historyError.value = cause
  } finally {
    if (generation === historyGeneration) historyLoading.value = false
  }
}

async function openTask(id: string) {
  await router.replace({ query: { ...route.query, view: 'business', businessTaskId: id } })
}

function created(value: BusinessTaskReceipt) {
  receipt.value = value.taskId
  if (!props.canList) return
  void openTask(value.taskId)
  void loadList()
}

async function mutate(id: string, suffix: string, body: object) {
  if (busy.value || selectedId.value !== id || disposed) return
  busy.value = true
  actionError.value = undefined
  try {
    const result = await api<{ task: BusinessTask }>(taskPath(id) + suffix, {
      method: 'POST', cache: 'no-store', redirect: 'error', body: JSON.stringify(body),
    })
    if (disposed) return
    if (selectedId.value === id) {
      detailGeneration++
      detailLoading.value = false
      task.value = result.task
      if (historyOpen.value && suffix === '/workflow') void loadHistory()
    }
    const { status, version, workflowRevision, updatedMs } = result.task
    rows.value = rows.value.map(row => row.taskId === id ? { ...row, status, version, workflowRevision, updatedMs } : row)
  } catch (cause) {
    if (selectedId.value === id) actionError.value = cause
  } finally {
    busy.value = false
  }
}

async function applyAction(action: Action) {
  const id = task.value?.taskId
  if (!id) return
  const confirmed = await confirmAction({
    title: t(action.label), message: t('businessTasks.confirmAction'),
    confirmText: t(action.label), cancelText: t('common.cancel'), danger: action.danger,
  })
  if (confirmed) await mutate(id, '/transition', action.value)
}

function saveWorkflow(workflowGraph: WorkflowGraph, expectedWorkflowRevision: number) {
  if (task.value) void mutate(task.value.taskId, '/workflow', { workflowGraph, expectedWorkflowRevision })
}

watch([selectedId, () => props.canList], ([id]) => {
  task.value = undefined
  detailLoading.value = false
  detailError.value = undefined
  actionError.value = undefined
  historyGeneration++
  historyOpen.value = false
  historyLoading.value = false
  revisions.value = []
  before.value = null
  void loadDetail(id)
}, { immediate: true })
watch(() => props.canList, (readable) => {
  if (readable) void loadList()
  else {
    listGeneration++
    rows.value = []
    permissions.value = []
    cursor.value = null
    loading.value = false
  }
}, { immediate: true })
onScopeDispose(() => {
  disposed = true
  listGeneration++
  detailGeneration++
  historyGeneration++
})
</script>

<template>
  <div class="domain-stack" data-testid="business-tasks-view">
    <div v-if="canList || canSubmit" class="wb-toolbar business-toolbar">
      <button v-if="canList" type="button" class="domain-button" :disabled="busy || loading || detailLoading" @click="refresh">{{ t('businessTasks.refresh') }}</button>
      <BusinessTaskSubmission v-if="canSubmit" @created="created" />
    </div>
    <p v-if="receipt" class="domain-muted domain-wrap" role="status">{{ t('businessTasks.receipt', { id: receipt }) }}</p>
    <div v-if="canList" class="wb-split-pane business-layout">
      <section class="wb-split-sidebar business-list" :aria-label="t('businessTasks.tab')">
        <header class="wb-split-sidebar-head"><h2 class="wb-section-title">{{ t('businessTasks.tab') }}</h2></header>
        <div class="wb-split-sidebar-list business-rows">
          <p v-if="listError" class="domain-error" role="alert">{{ publicError(locale, listError) }}</p>
          <p v-if="loading" class="domain-muted" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="!listError && !rows.length" class="domain-muted">{{ t('businessTasks.empty') }}</p>
          <ul v-if="rows.length" class="business-task-list">
            <li v-for="row in rows" :key="row.taskId">
              <button type="button" class="domain-list-item" :aria-pressed="selectedId === row.taskId" @click="openTask(row.taskId)">
                <strong class="wb-cell-title domain-wrap">{{ row.title }}</strong>
                <span class="domain-badge" :data-tone="statusTones[row.status]">{{ t(statuses[row.status]) }}</span>
              </button>
            </li>
          </ul>
        </div>
        <div v-if="cursor" class="business-list-footer">
          <button type="button" class="domain-button" :disabled="loading" @click="loadList(true)">{{ t('businessTasks.more') }}</button>
        </div>
      </section>
      <div class="wb-split-main-body business-detail">
        <p v-if="detailLoading" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <p v-if="detailError" class="domain-error" role="alert">{{ publicError(locale, detailError) }}</p>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <p v-if="!selectedId" class="domain-muted">{{ t('businessTasks.select') }}</p>
        <template v-if="task">
          <section class="business-summary">
            <header class="wb-toolbar business-detail-header">
              <h2 class="domain-wrap">{{ task.title }}</h2>
              <span class="domain-badge" :data-tone="statusTones[task.status]">{{ t(statuses[task.status]) }}</span>
            </header>
            <RawContent v-if="task.description" :text="task.description" />
            <dl class="business-metadata">
              <dt>{{ t('businessTasks.submitter') }}</dt><dd>{{ task.submitterUserId }}</dd>
              <dt>{{ t('businessTasks.updated') }}</dt><dd>{{ formatDate(locale, task.updatedMs) }}</dd>
              <dt>{{ t('businessTasks.attempt', { attempt: task.run.attempt }) }}</dt><dd>{{ t(statuses[task.run.status]) }}</dd>
              <template v-if="task.packId"><dt>{{ t('businessTasks.pack') }}</dt><dd>{{ task.packId }}</dd></template>
              <template v-if="task.baselineWorkflowId">
                <dt>{{ t('businessTasks.sourceWorkflow') }}</dt>
                <dd>{{ task.baselineWorkflowId }} · {{ t('businessTasks.revision', { revision: task.baselineWorkflowRev }) }}</dd>
              </template>
            </dl>
            <p v-if="frozen" class="domain-muted" role="status">{{ t('businessTasks.runFrozen') }}</p>
            <details><summary>{{ t('businessTasks.subject') }}</summary><RawContent :text="JSON.stringify(task.subject_ref, null, 2)" /></details>
            <details v-if="task.attachments.length"><summary>{{ t('businessTasks.attachments') }}</summary><RawContent :text="JSON.stringify(task.attachments, null, 2)" /></details>
            <div v-if="actions.length" class="domain-actions business-actions">
              <button v-for="action in actions" :key="action.label" class="domain-button" type="button" :disabled="busy || detailLoading"
                :data-tone="action.danger ? 'err' : undefined" @click="applyAction(action)">{{ t(action.label) }}</button>
            </div>
          </section>
          <section v-if="task.lanePointers?.lanes.length" class="sh-card domain-section business-progress">
            <h2>{{ t('businessTasks.progress') }}</h2>
            <div v-for="lane in task.lanePointers.lanes" :key="lane.laneId ?? ''">
              <strong>{{ task.workflowGraph?.lanes?.find(item => item.id === lane.laneId)?.label ?? lane.laneId ?? t('businessTasks.defaultLane') }}</strong>
              <ul>
                <li v-for="point in lane.active" :key="point.nodeId">
                  {{ task.workflowGraph?.nodes.find(item => item.id === point.nodeId)?.label ?? point.nodeId }}
                  · {{ t(markers[point.state]) }}
                </li>
                <li v-if="lane.completedNodeIds.length">
                  {{ t('businessTasks.completedNodes') }} ·
                  {{ lane.completedNodeIds.map(id => task?.workflowGraph?.nodes.find(item => item.id === id)?.label ?? id).join(', ') }}
                </li>
              </ul>
            </div>
          </section>
          <BusinessTaskWorkflow :task="task" :editable="canEdit" :busy="busy || detailLoading" @save="saveWorkflow" />
          <section v-if="task.workflowRevision" class="sh-card domain-section">
            <h2>{{ t('businessTasks.history') }}</h2>
            <button v-if="!historyOpen || historyError" type="button" class="domain-button" @click="loadHistory()">{{ t('businessTasks.history') }}</button>
            <p v-if="historyLoading" class="domain-muted" role="status">{{ t('common.loading') }}</p>
            <p v-if="historyError" class="domain-error" role="alert">{{ publicError(locale, historyError) }}</p>
            <p v-if="historyOpen && !historyLoading && !historyError && !revisions.length">{{ t('businessTasks.noRevisions') }}</p>
            <details v-for="item in revisions" :key="item.revision">
              <summary>{{ t('businessTasks.revision', { revision: item.revision }) }} · {{ formatDate(locale, item.createdMs) }}</summary>
              <RawContent :text="JSON.stringify(item.graph, null, 2)" />
            </details>
            <button v-if="before !== null" type="button" class="domain-button" :disabled="historyLoading" @click="loadHistory(true)">{{ t('businessTasks.more') }}</button>
          </section>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.business-toolbar { justify-content: flex-end; }
.business-layout { min-height: 420px; }
.business-list { min-width: 0; }
.business-rows { max-height: 68dvh; padding: 8px; }
.business-rows > p { padding: 6px 8px; }
.business-task-list { display: grid; gap: 4px; padding: 0; margin: 0; list-style-type: none; }
.business-task-list .domain-list-item { gap: 6px; justify-items: start; }
.business-list-footer { border-top: 1px solid var(--sh-border); padding: 8px 12px; }
.business-list-footer > button { width: 100%; }
.business-detail { gap: 14px; }
.business-summary { display: grid; gap: 10px; min-width: 0; }
.business-detail-header h2 { font-size: clamp(17px, 2vw, 21px); line-height: 1.3; }
.business-metadata { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 6px 16px; margin: 0; }
.business-metadata dt { color: var(--sh-text-3); font-size: 12px; }
.business-metadata dd { margin: 0; }
.business-metadata dd, .business-summary summary, .business-progress { overflow-wrap: anywhere; }
.business-actions { padding-top: 4px; }
@media (max-width: 768px) {
  .business-layout { min-height: 0; }
  .business-rows { max-height: 180px; }
}
@media (max-width: 480px) {
  .business-detail { padding: 12px; }
  .business-metadata { gap: 6px 10px; }
  .business-metadata dt { max-width: 14ch; overflow-wrap: anywhere; }
}
</style>
