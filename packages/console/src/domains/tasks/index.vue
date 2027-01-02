<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { CalendarClock, Plus, RefreshCw, X } from 'lucide-vue-next'
import type { CenterTask, TaskSession } from '../../lib/taskCenterApi'
import { confirmAction } from '../../lib/confirmDialog'
import { workspace } from '../../lib/workspace'
import { formatDate, formatRelativeTime, RawContent, useUiPreferences, type MessageKey } from '../../shared-ui'
import { post, publicError, taskStatus, useDomainResource } from '../resource'
import '../domain.css'
import WorkflowEditor from './workflow/WorkflowEditor.vue'
import CommitmentPanel from './CommitmentPanel.vue'
import BusinessTasksView from './BusinessTasksView.vue'

interface RoleSession { sessionId: string; personaId: string; title: string; revision: number; focusDeviceId: string | null }
interface Roles { roles: { personaId: string; name: string }[]; sessions: RoleSession[]; devices: { deviceId: string }[] }
interface Snapshot { nativeSessions?: boolean; tasks: CenterTask[]; sessions: TaskSession[]; selfDeviceId: string }
interface IdleSource {
  kind: 'idle_quota_window'; provider: string; deviceId: string; profileId: string
  window: '5h' | 'weekly'; withinMs: number; minimumRemainingPercent: number; interactiveReserve: number; units: number
  template?: 'review_pending_work'; sessionId?: string
}
interface Rule {
  id: string; repositoryId: string; targetRef: string; workspaceId: string; version: string; approved: boolean; needsReapproval?: boolean
  source: IdleSource | { kind: 'cron' | 'github' | 'webhook'; timezone?: string; expression?: string }
}
interface Automation {
  rules: Rule[]
  records: { receivedAt: number; result: string; metadata: { ruleId: string; taskId: string } }[]
}

const route = useRoute()
const router = useRouter()
const { t, locale } = useUiPreferences()
const scopeQuery = computed(() => {
  const { sessionId, personaId } = route.query
  if (sessionId === undefined && personaId === undefined) return ''
  if (typeof sessionId !== 'string' || typeof personaId !== 'string') return '?sessionId='
  return '?' + new URLSearchParams({ sessionId, personaId })
})
interface ConversationApproval {
  id: string; title: string; status: string; payloadJson: string; allowedActions: ('approve' | 'reject')[]
}
const { data, error, loading, refresh } = useDomainResource<Snapshot>(() => '/api/task-center' + scopeQuery.value, 'task-center')
// Older hosts omit the flag but still implement native session actions.
const nativeSessions = computed(() => !!data.value && data.value.nativeSessions !== false)
const { data: decisions, error: decisionError, refresh: refreshDecisions } = useDomainResource<{ approvals: ConversationApproval[] }>(
  () => '/api/jarvis/approvals' + scopeQuery.value, 'conversation-approvals')
interface WorkflowApproval { runId: string; stepId: string; title: string; reason: 'approval' | 'inconclusive' | 'loop_limit' | 'question' | 'merge'; revision: number }
const workflowApprovalReasons = {
  approval: 'workbench.approvalAction', inconclusive: 'workbench.approvalEvidence', loop_limit: 'workbench.approvalRounds',
  question: 'workbench.approvalQuestion', merge: 'workbench.approvalMerge',
} as const
const { data: workflowInbox } = useDomainResource<{ pending: WorkflowApproval[] }>('/api/platform/inbox', 'platform-inbox')
const pendingDecisions = computed(() => decisions.value?.approvals.filter(item => item.status === 'awaiting_approval') ?? [])
async function decide(item: ConversationApproval, decision: 'approve' | 'reject') {
  if (!item.allowedActions.includes(decision)) return
  const ok = await confirmAction({
    title: t(decision === 'approve' ? 'common.approve' : 'common.reject'),
    message: t('tasks.confirmDecision'),
    confirmText: t(decision === 'approve' ? 'common.approve' : 'common.reject'),
    cancelText: t('common.cancel'),
    danger: decision === 'reject',
  })
  if (!ok) return
  const path = '/api/jarvis/approvals/' + encodeURIComponent(item.id) + '/' + decision + scopeQuery.value
  return perform(async () => {
    await post(path, {}, ['conversation-approvals', 'task-center'])
    actionNotice.value = t('tasks.actionDecided')
  })
}
const { data: automation, error: automationError, loading: automationLoading } = useDomainResource<Automation>('/api/automation', 'automation')
const { data: roles } = useDomainResource<Roles>('/api/workspace-sessions', 'workspace-sessions')
const chosenRole = ref('')
const chosenRoleSession = ref('')
const roleSessions = computed(() => roles.value?.sessions.filter((item) => item.personaId === chosenRole.value) ?? [])
const roleSession = computed(() => roleSessions.value.find((item) => item.sessionId === chosenRoleSession.value))
const focusedDevice = computed(() => roles.value?.devices.find((item) => item.deviceId === roleSession.value?.focusDeviceId)?.deviceId)
const busy = ref(false)
const actionError = shallowRef<unknown>()
const actionNotice = ref('')
const createDialog = ref<HTMLDialogElement>()
const ruleDialog = ref<HTMLDialogElement>()
const createDialogOpen = ref(false)
const ruleDialogOpen = ref(false)
const highlightedRuleId = ref('')
const selectedId = ref('')
const drawerOpen = ref(false)
const chosenSession = ref('')
const prompt = ref('')
let createRequest: { fingerprint: string; id: string } | undefined
const approvalConfirmed = ref(false)
const tabs = ['all', 'approvals', 'rules', 'workflows', 'commitments', 'business'] as const
const taskCapability = (operation: string) => workspace.data.value?.capabilities.some(item =>
  item.operation === operation && item.status === 'available') === true
const canListBusinessTasks = computed(() => taskCapability('business-tasks.list'))
const canSubmitBusinessTasks = computed(() => taskCapability('business-tasks.submit'))
const visibleTabs = computed(() => tabs.filter(item => item !== 'business' || canListBusinessTasks.value || canSubmitBusinessTasks.value))
const tab = computed(() => visibleTabs.value.find((key) => key === route.query.view) ?? 'all')
const rows = computed(() => (data.value?.tasks ?? []).filter((task) => tab.value !== 'approvals' || task.status === 'pending'))
const selected = computed(() => rows.value.find((task) => task.taskId === selectedId.value))
const pendingBadgeCount = computed(() =>
  (data.value?.tasks.filter((task) => task.status === 'pending').length ?? 0) +
  pendingDecisions.value.length +
  (workflowInbox.value?.pending?.length ?? 0)
)
watch(chosenRole, () => { chosenRoleSession.value = ''; chosenSession.value = '' })
watch(chosenRoleSession, () => { chosenSession.value = '' })
const candidates = computed(() => (data.value?.sessions ?? []).filter((session) => !session.archived &&
  (!chosenRole.value || session.deviceId === focusedDevice.value) && session.remoteTurn === true && (session.modelGrantedUntil ?? 0) > Date.now()))
watch(() => route.query.task, (id) => {
  if (typeof id === 'string' && id) {
    selectedId.value = id
    drawerOpen.value = true
  }
}, { immediate: true })
watch(() => selected.value?.approvalId, () => { approvalConfirmed.value = false })

function inspectTask(taskId: string) {
  selectedId.value = taskId
  drawerOpen.value = true
}

function closeTaskDrawer() {
  drawerOpen.value = false
}

const rule = reactive({
  id: '', repositoryId: '', targetRef: '', workspaceId: '', provider: '', deviceId: '', profileId: '',
  window: '5h' as '5h' | 'weekly', within: 30, minimumRemainingPercent: 70, interactiveReserve: 10, units: 1,
  nativeReview: false, nativeSessionId: '',
})
const ruleLabels: Record<Rule['source']['kind'], 'tasks.cron' | 'tasks.github' | 'tasks.webhook' | 'tasks.idle'> = {
  cron: 'tasks.cron', github: 'tasks.github', webhook: 'tasks.webhook', idle_quota_window: 'tasks.idle',
}
const editingRule = ref(false)
const localSessions = computed(() => (data.value?.sessions ?? []).filter((item) =>
  item.nativeReview !== false && item.deviceId === data.value?.selfDeviceId && item.nativeVerified && !item.archived &&
  (item.modelGrantedUntil ?? 0) > Date.now(),
))

function taskSummary(task: CenterTask): string {
  const promptLine = task.job?.prompt?.split(/\r?\n/u).map((line) => line.trim()).find(Boolean)
  if (promptLine) return promptLine.length > 72 ? promptLine.slice(0, 72) + '…' : promptLine
  if (task.repairPlan) return `${task.repairPlan}`
  if (task.event) return `${task.event.ruleId} · ${task.event.event}`
  if (task.branch?.node) return task.branch.node
  if (task.subject) return task.subject
  return task.workspaceId
}

function selectTab(view: typeof tabs[number]) {
  void router.replace({ query: { ...route.query, view } })
}

function focusRule(ruleId: string) {
  highlightedRuleId.value = ruleId
  document.getElementById('rule-' + ruleId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
}

function openTask(taskId: string) {
  selectedId.value = taskId
  void router.replace({ query: { ...route.query, view: 'all', task: taskId } })
}

function openCreateDialog() {
  actionError.value = undefined
  createDialogOpen.value = true
  createDialog.value?.showModal()
}

function closeCreateDialog() {
  if (createDialog.value?.open) createDialog.value.close()
  createDialogOpen.value = false
  actionError.value = undefined
}

function onCreateDialogClose() {
  createDialogOpen.value = false
  actionError.value = undefined
}

function closeRuleDialog() {
  if (ruleDialog.value?.open) ruleDialog.value.close()
  ruleDialogOpen.value = false
  actionError.value = undefined
}

function onRuleDialogClose() {
  ruleDialogOpen.value = false
  actionError.value = undefined
}

function sessionKey({ workspaceId, deviceId, profileId, sessionId, provider }: TaskSession) {
  return { workspaceId, deviceId, profileId, sessionId, provider }
}

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
  try { await work() }
  catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

function taskAction<T>(body: object) {
  return post<T>('/api/task-center/action' + scopeQuery.value, body, ['task-center'])
}

function create() {
  const session = candidates.value.find((item) => JSON.stringify(sessionKey(item)) === chosenSession.value)
  const binding = roleSession.value
  if (!session || !prompt.value.trim() || (chosenRole.value && (!binding || focusedDevice.value !== session.deviceId))) return
  const role = binding && chosenRole.value ? { sessionId: binding.sessionId, personaId: binding.personaId, revision: binding.revision } : undefined
  return perform(async () => {
    const key = sessionKey(session)
    const instruction = prompt.value.trim()
    const fingerprint = JSON.stringify({ key, instruction, role })
    if (createRequest?.fingerprint !== fingerprint) createRequest = { fingerprint, id: crypto.randomUUID() }
    const result = await taskAction<{ taskId: string }>({
      action: 'submit', capability: 'cli.turn', key, prompt: instruction, requestId: createRequest.id, ...(role ? { role } : {}),
    })
    createRequest = undefined
    selectedId.value = result.taskId
    selectTab('all')
    closeCreateDialog()
    chosenSession.value = ''
    chosenRole.value = ''
    chosenRoleSession.value = ''
    prompt.value = ''
    actionNotice.value = t('tasks.actionCreated')
  })
}

async function approve(task: CenterTask) {
  if (!task.approvalId || task.repairPlan || (task.job?.modelEgress && !approvalConfirmed.value)) return
  const ok = await confirmAction({
    title: t('common.approve'),
    message: t('tasks.readonlyConfirm'),
    confirmText: t('common.approve'),
    cancelText: t('common.cancel'),
  })
  if (!ok) return
  return perform(async () => {
    await taskAction({ action: 'approve', taskId: task.taskId, approvalId: task.approvalId })
    actionNotice.value = t('tasks.actionApproved')
  })
}

async function change(task: CenterTask, action: 'cancel' | 'retry' | 'reconcile', executionId?: string) {
  if (action === 'cancel') {
    const ok = await confirmAction({
      title: t('tasks.cancelTask'),
      message: t('tasks.cancelConfirm'),
      confirmText: t('tasks.cancelTask'),
      cancelText: t('common.cancel'),
      danger: true,
    })
    if (!ok) return
  }
  const noticeKey = {
    cancel: 'tasks.actionCancelled',
    retry: 'tasks.actionRetried',
    reconcile: 'tasks.actionReconciled',
  } as const
  return perform(async () => {
    await taskAction({ action, taskId: task.taskId, ...(executionId ? { executionId } : {}) })
    actionNotice.value = t(noticeKey[action])
  })
}

function edit(item?: Rule) {
  if (item?.source.kind === 'idle_quota_window') {
    const { id, repositoryId, targetRef, workspaceId, source } = item
    Object.assign(rule, {
      id, repositoryId, targetRef, workspaceId, provider: source.provider, deviceId: source.deviceId, profileId: source.profileId,
      window: source.window, within: source.withinMs / 60_000, minimumRemainingPercent: source.minimumRemainingPercent,
      interactiveReserve: source.interactiveReserve, units: source.units,
      nativeReview: source.template === 'review_pending_work', nativeSessionId: source.sessionId ?? '',
    })
  } else {
    Object.assign(rule, { id: '', repositoryId: '', targetRef: '', workspaceId: '', provider: '', deviceId: '', profileId: '', window: '5h', within: 30, minimumRemainingPercent: 70, interactiveReserve: 10, units: 1, nativeReview: false, nativeSessionId: '' })
  }
  editingRule.value = Boolean(item)
  actionError.value = undefined
  ruleDialogOpen.value = true
  ruleDialog.value?.showModal()
}

function saveRule() {
  return perform(async () => {
    const { id, repositoryId, targetRef, workspaceId, provider, deviceId, profileId, window, within, minimumRemainingPercent, interactiveReserve, units, nativeReview, nativeSessionId } = rule
    const session = nativeReview ? localSessions.value.find((item) => item.sessionId === nativeSessionId) : undefined
    if (nativeReview && !session) return
    await post('/api/automation', {
      action: 'propose_idle',
      rule: {
        id, repositoryId, targetRef, workspaceId: session?.workspaceId ?? workspaceId,
        source: {
          kind: 'idle_quota_window', provider: session?.provider ?? provider, deviceId: session?.deviceId ?? deviceId,
          profileId: session?.profileId ?? profileId, window, withinMs: within * 60_000, minimumRemainingPercent,
          interactiveReserve, units: session ? 1 : units,
          ...(session ? { template: 'review_pending_work', sessionId: session.sessionId } : {}),
        },
      },
    }, ['automation'])
    closeRuleDialog()
    actionNotice.value = t('tasks.ruleSaved')
  })
}

async function changeRule(item: Rule) {
  const ok = await confirmAction({
    title: t(item.needsReapproval ? 'tasks.reapprove' : item.approved ? 'common.off' : 'common.approve'),
    message: t('tasks.ruleConfirm'),
    confirmText: t(item.needsReapproval ? 'tasks.reapprove' : item.approved ? 'common.off' : 'common.approve'),
    cancelText: t('common.cancel'),
  })
  if (!ok) return
  return perform(async () => {
    await post('/api/automation', { ruleId: item.id, version: item.version, approve: !item.approved }, ['automation'])
    actionNotice.value = t('tasks.ruleUpdated')
  })
}

const tabLabels = { all: 'tasks.all', approvals: 'tasks.approvals', rules: 'tasks.rules', workflows: 'tasks.workflows', commitments: 'tasks.commitments',
  business: 'businessTasks.tab' } as const satisfies Record<typeof tabs[number], MessageKey>
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.tasks') }}</h1><p v-if="tab !== 'business'">{{ t('tasks.description') }}</p></div>
      <div v-if="tab !== 'business'" class="domain-actions">
        <button class="domain-button" type="button" @click="refresh(); refreshDecisions()"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <RouterLink v-if="scopeQuery" to="/tasks" class="domain-button">{{ t('tasks.viewAllTasks') }}</RouterLink>
        <button v-else-if="nativeSessions" class="domain-button" data-tone="brand" type="button" @click="openCreateDialog"><Plus :size="15" />{{ t('tasks.create') }}</button>
        <button v-else-if="data && tab !== 'workflows'" class="domain-button" data-tone="brand" type="button" @click="selectTab('workflows')">{{ t('sessions.openWorkflows') }}</button>
      </div>
    </header>
    <nav class="wb-tabs" role="tablist" :aria-label="t('nav.tasks')">
      <button
        v-for="view in visibleTabs"
        :key="view"
        class="wb-tab"
        type="button"
        role="tab"
        :aria-selected="tab === view"
        :aria-pressed="tab === view"
        @click="selectTab(view)"
      >
        <span>{{ t(tabLabels[view]) }}</span>
        <span v-if="view === 'all' && data?.tasks.length" class="wb-tab-count">{{ data.tasks.length }}</span>
        <span v-else-if="view === 'approvals' && pendingBadgeCount" class="wb-tab-count" data-tone="warn">{{ pendingBadgeCount }}</span>
      </button>
    </nav>
    <p v-if="tab !== 'business' && actionNotice" class="domain-notice" role="status">{{ actionNotice }}</p>
    <p v-if="tab !== 'business' && actionError && !createDialogOpen && !ruleDialogOpen" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>

    <section v-if="tab === 'approvals' && workflowInbox?.pending?.length" class="domain-stack" data-testid="workflow-approval-inbox">
      <h2 class="wb-section-title">{{ t('tasks.workflows') }} ({{ workflowInbox.pending.length }})</h2>
      <div class="wb-card-grid">
        <article v-for="approval in workflowInbox.pending" :key="approval.runId + ':' + approval.stepId" class="wb-tile" data-tone="warn">
          <div class="wb-tile-head">
            <span class="wb-tile-title"><span class="wb-dot" data-tone="warn" /><span class="domain-truncate">{{ approval.title }}</span></span>
            <span class="domain-badge" data-tone="warn">{{ t('status.pending') }}</span>
          </div>
          <div class="wb-tile-body">{{ t(workflowApprovalReasons[approval.reason] ?? 'status.pending') }}</div>
          <div class="wb-tile-foot">
            <RouterLink class="wb-ghost-btn" data-tone="brand" :to="{ path: '/tasks', query: { view: 'workflows', runId: approval.runId, stepId: approval.stepId } }">{{ t('common.details') }}</RouterLink>
          </div>
        </article>
      </div>
    </section>

    <section v-if="tab === 'approvals' && (pendingDecisions.length || decisionError)" class="domain-stack">
      <h2 class="wb-section-title">{{ t('tasks.conversationApprovals') }} ({{ pendingDecisions.length }})</h2>
      <p v-if="decisionError" class="domain-error" role="alert">{{ publicError(locale, decisionError) }}</p>
      <div class="wb-card-grid-wide">
        <article v-for="item in pendingDecisions" :key="'conversation:' + item.id" class="wb-tile" data-tone="warn">
          <RawContent :text="item.title" />
          <details class="domain-details"><summary>{{ t('tasks.prompt') }}</summary><RawContent :text="item.payloadJson" /></details>
          <div class="wb-tile-foot">
            <div class="domain-actions">
              <button v-if="item.allowedActions.includes('approve')" class="domain-button" data-tone="brand" type="button" :disabled="busy" @click="decide(item, 'approve')">{{ t('common.approve') }}</button>
              <button v-if="item.allowedActions.includes('reject')" class="domain-button" type="button" :disabled="busy" @click="decide(item, 'reject')">{{ t('common.reject') }}</button>
            </div>
          </div>
        </article>
      </div>
    </section>

    <BusinessTasksView v-if="tab === 'business'" :can-list="canListBusinessTasks" :can-submit="canSubmitBusinessTasks" />
    <WorkflowEditor v-else-if="tab === 'workflows'" />
    <div v-else-if="tab === 'commitments'" class="domain-stack">
      <div v-if="scopeQuery" class="domain-empty-box scope-banner" role="status">
        <p>{{ t('tasks.commitmentScopeNotice') }}</p>
        <RouterLink class="domain-button" to="/tasks?view=commitments">{{ t('tasks.viewAllTasks') }}</RouterLink>
      </div>
      <CommitmentPanel />
    </div>
    <template v-else-if="tab !== 'rules'">
      <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
      <p v-else-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="!rows.length" class="domain-empty-box">
        <p>{{ t(tab === 'approvals' ? 'tasks.emptyApprovals' : 'tasks.emptyAll') }}</p>
        <div class="domain-actions">
          <button v-if="tab !== 'approvals'" class="domain-button" data-tone="brand" type="button" @click="selectTab('workflows')">{{ t('tasks.workflows') }}</button>
          <button v-if="nativeSessions && !scopeQuery && tab !== 'approvals'" class="domain-button" type="button" @click="openCreateDialog"><Plus :size="14" />{{ t('tasks.create') }}</button>
          <RouterLink v-if="tab !== 'approvals'" class="domain-button" :to="{ path: '/devices', query: { add: '1' } }">{{ t('overview.addDevice') }}</RouterLink>
        </div>
      </div>
      <div v-else class="wb-table-wrap">
        <table class="wb-table">
          <thead>
            <tr>
              <th scope="col">{{ t(tabLabels[tab]) }}</th>
              <th scope="col">{{ t('tasks.workspace') }} / {{ t('tasks.target') }}</th>
              <th scope="col" class="num">{{ t('tasks.deadline') }}</th>
              <th scope="col" class="col-actions">{{ t('common.details') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="task in rows"
              :key="task.taskId"
              class="is-clickable"
              :class="{ 'is-selected': drawerOpen && selected?.taskId === task.taskId }"
              @click="inspectTask(task.taskId)"
            >
              <td>
                <span class="wb-cell-title">{{ taskSummary(task) }}</span>
                <span class="wb-cell-sub">{{ formatRelativeTime(locale, task.createdAt) }}</span>
              </td>
              <td>
                <span class="domain-muted">{{ task.workspaceId }} · {{ task.deviceId }}</span>
              </td>
              <td class="num domain-muted">{{ formatDate(locale, task.deadlineMs) }}</td>
              <td class="col-actions">
                <span class="domain-badge" :data-tone="task.status === 'failed' ? 'err' : task.status === 'pending' ? 'warn' : 'brand'">
                  {{ t(taskStatus(task.status)) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="drawerOpen && selected" class="wb-drawer-backdrop" @click.self="closeTaskDrawer">
        <aside class="wb-drawer" role="dialog" aria-modal="true">
          <header class="wb-drawer-header">
            <div class="domain-wrap">
              <h2>{{ taskSummary(selected) }}</h2>
              <p class="domain-muted">{{ selected.workspaceId }} · {{ selected.taskId }}</p>
            </div>
            <button type="button" class="wb-ghost-btn" :aria-label="t('common.close')" @click="closeTaskDrawer">
              <X :size="16" />
            </button>
          </header>
          <div class="wb-drawer-body">
            <div class="domain-row domain-split">
              <span class="domain-muted">{{ t('tasks.target') }} · {{ selected.deviceId }}</span>
              <span class="domain-badge" :data-tone="selected.status === 'failed' ? 'err' : selected.status === 'pending' ? 'warn' : 'brand'">{{ t(taskStatus(selected.status)) }}</span>
            </div>
            <p class="domain-muted">{{ t('tasks.deadline') }} · {{ formatDate(locale, selected.deadlineMs) }}</p>
            <details v-if="selected.job?.prompt" class="domain-details" :open="selected.status === 'pending'"><summary>{{ t('tasks.prompt') }}</summary><RawContent :text="selected.job.prompt" /></details>
            <label v-if="nativeSessions && selected.approvalId && selected.job?.modelEgress" class="domain-row"><input v-model="approvalConfirmed" type="checkbox" /> {{ t('tasks.sessionApproval') }}</label>
            <div v-if="nativeSessions" class="domain-actions">
              <button v-if="selected.status === 'pending' && selected.approvalId && !selected.repairPlan" class="domain-button" data-tone="brand" type="button" :disabled="busy || Boolean(selected.job?.modelEgress && !approvalConfirmed)" @click="approve(selected)">{{ t('common.approve') }}</button>
              <button v-if="selected.job && ['pending', 'queued', 'running'].includes(selected.status)" class="domain-button" data-tone="err" type="button" :disabled="busy" @click="change(selected, 'cancel')">{{ t('tasks.cancelTask') }}</button>
              <button v-if="selected.job && selected.status === 'failed'" class="domain-button" type="button" :disabled="busy" @click="change(selected, 'retry')">{{ t('tasks.retryTask') }}</button>
              <RouterLink v-if="selected.job" class="domain-button" to="/sessions">{{ t('nav.sessions') }}</RouterLink>
            </div>
            <h3 class="wb-section-title">{{ t('tasks.history') }}</h3>
            <p v-if="!selected.runs.length" class="domain-muted">{{ t('tasks.noHistory') }}</p>
            <div v-for="run in selected.runs" :key="run.executionId" class="run-card domain-stack">
              <div class="domain-row domain-split task-wrap-row">
                <span>{{ formatDate(locale, run.startedAt ?? run.queuedAt) }}</span><span class="domain-badge">{{ t(taskStatus(run.status)) }}</span>
              </div>
              <div v-for="receipt in run.receipts" :key="receipt.evidenceSha256" class="domain-muted domain-wrap">{{ receipt.deviceId }} · {{ t(taskStatus(receipt.status)) }} · {{ formatDate(locale, receipt.receivedAt) }}</div>
              <button v-if="nativeSessions && run.status === 'unknown' && selected.job && !selected.event && !selected.branch && !selected.repairPlan" class="domain-button" type="button" :disabled="busy" @click="change(selected, 'reconcile', run.executionId)">{{ t('tasks.checkTask') }}</button>
            </div>
          </div>
        </aside>
      </div>
    </template>
    <section v-else class="domain-stack">
      <div class="wb-toolbar">
        <h2 class="wb-section-title">{{ t('tasks.rules') }}</h2>
        <button v-if="nativeSessions && automation" class="domain-button" data-tone="brand" type="button" @click="edit()"><CalendarClock :size="14" />{{ t('tasks.addIdle') }}</button>
      </div>
      <p v-if="automationError" class="domain-error" role="alert">{{ publicError(locale, automationError) }}</p>
      <p v-else-if="automationLoading && !automation" class="domain-muted" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="!automation?.rules.length" class="domain-empty-box">
        <p>{{ t('tasks.emptyRules') }}</p>
        <button v-if="nativeSessions && automation" class="domain-button" data-tone="brand" type="button" @click="edit()"><CalendarClock :size="14" />{{ t('tasks.addIdle') }}</button>
      </div>
      <div v-else class="wb-card-grid-wide">
        <article
          v-for="item in automation.rules"
          :id="'rule-' + item.id"
          :key="item.id"
          class="wb-tile"
          :class="{ 'rule-highlighted': highlightedRuleId === item.id }"
        >
          <div class="wb-tile-head">
            <h3 class="domain-truncate">{{ item.id }}</h3>
            <span class="domain-badge" :data-tone="item.approved ? 'ok' : 'warn'">{{ t(item.needsReapproval ? 'tasks.staleRule' : item.approved ? 'common.on' : 'common.off') }}</span>
          </div>
          <div class="wb-tile-body">
            <span>{{ t(ruleLabels[item.source.kind]) }} · {{ item.repositoryId }} · {{ item.targetRef }}</span>
            <span v-if="item.source.kind === 'cron'">{{ item.source.expression }} · {{ item.source.timezone }}</span>
            <span v-if="item.source.kind === 'idle_quota_window'">{{ item.source.deviceId }} · {{ item.source.profileId }} · {{ item.source.minimumRemainingPercent }}%</span>
          </div>
          <div class="wb-tile-foot">
            <div class="domain-actions">
              <button class="wb-ghost-btn" data-tone="brand" type="button" :disabled="busy" @click="changeRule(item)">{{ t(item.needsReapproval ? 'tasks.reapprove' : item.approved ? 'common.off' : 'common.approve') }}</button>
              <button v-if="nativeSessions && item.source.kind === 'idle_quota_window'" class="wb-ghost-btn" type="button" :disabled="busy" @click="edit(item)">{{ t('tasks.editIdle') }}</button>
            </div>
          </div>
        </article>
      </div>
      <div v-if="automation?.records.length" class="domain-stack">
        <h3 class="wb-section-title">{{ t('tasks.deliveries') }}</h3>
        <div class="wb-table-wrap">
          <table class="wb-table">
            <tbody>
              <tr v-for="(record, index) in automation.records.slice(0, 20)" :key="index">
                <td class="domain-muted">{{ formatDate(locale, record.receivedAt) }}</td>
                <td><button v-if="record.metadata.ruleId" type="button" class="link-button" @click="focusRule(record.metadata.ruleId)">{{ record.metadata.ruleId }}</button></td>
                <td><button v-if="record.metadata.taskId" type="button" class="link-button" @click="openTask(record.metadata.taskId)">{{ record.metadata.taskId }}</button></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
    <div class="domain-actions">
      <RouterLink class="wb-ghost-btn" to="/tasks/automation">{{ t('tasks.advanced') }}</RouterLink>
    </div>
    <dialog v-if="nativeSessions" ref="createDialog" class="domain-dialog" :aria-label="t('tasks.create')" @close="onCreateDialogClose" @cancel="onCreateDialogClose">
      <form class="domain-section" @submit.prevent="create">
        <h2>{{ t('tasks.create') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <label v-if="roles?.roles.length" class="domain-field">{{ t('tasks.bindRole') }}
          <select v-model="chosenRole" class="domain-input"><option value="">{{ t('tasks.withoutRole') }}</option><option v-for="role in roles.roles" :key="role.personaId" :value="role.personaId">{{ role.name }}</option></select>
        </label>
        <label v-if="chosenRole" class="domain-field">{{ t('tasks.roleSession') }}
          <select v-model="chosenRoleSession" class="domain-input"><option value="">{{ t('shell.start') }}</option><option v-for="item in roleSessions" :key="item.sessionId" :value="item.sessionId">{{ item.title }}</option></select>
        </label>
        <p v-if="chosenRole && !focusedDevice" class="domain-muted">{{ t('tasks.chooseFocus') }}</p>
        <template v-if="candidates.length">
          <label class="domain-field">{{ t('tasks.session') }}
            <select v-model="chosenSession" class="domain-input" required>
              <option disabled value="">{{ t('tasks.chooseSession') }}</option>
              <option v-for="session in candidates" :key="JSON.stringify(sessionKey(session))" :value="JSON.stringify(sessionKey(session))">{{ session.deviceId }} / {{ session.workspaceId }} / {{ session.sessionId }}</option>
            </select>
          </label>
          <label class="domain-field">{{ t('tasks.prompt') }}<textarea v-model="prompt" class="domain-input" maxlength="16000" required /></label>
        </template>
        <p v-else class="domain-muted">{{ t('tasks.createHint') }}</p>
        <div class="domain-actions">
          <button v-if="candidates.length" class="domain-button" data-tone="brand" type="submit" :disabled="busy || !chosenSession || !prompt.trim()">{{ t('sessions.submit') }}</button>
          <RouterLink v-else to="/sessions" class="domain-button" data-tone="brand" @click="closeCreateDialog">{{ t('nav.sessions') }}</RouterLink>
          <button class="domain-button" type="button" @click="closeCreateDialog">{{ t('common.close') }}</button>
        </div>
      </form>
    </dialog>
    <dialog v-if="nativeSessions" ref="ruleDialog" class="domain-dialog task-rule-dialog" :aria-label="t(editingRule ? 'tasks.editIdle' : 'tasks.addIdle')" @close="onRuleDialogClose" @cancel="onRuleDialogClose">
      <form class="domain-section" @submit.prevent="saveRule">
        <h2>{{ t(editingRule ? 'tasks.editIdle' : 'tasks.addIdle') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <div class="domain-columns-even">
          <label><input v-model="rule.nativeReview" type="checkbox" /> {{ t('tasks.nativeReview') }}</label>
          <label v-if="rule.nativeReview" class="domain-field">{{ t('tasks.session') }}
            <select v-model="rule.nativeSessionId" class="domain-input" required>
              <option disabled value="">{{ t('tasks.chooseSession') }}</option>
              <option v-for="session in localSessions" :key="session.sessionId" :value="session.sessionId">{{ session.workspaceId }} / {{ session.profileId }} / {{ session.sessionId }}</option>
            </select>
          </label>
          <label class="domain-field">{{ t('tasks.ruleId') }}<input v-model.trim="rule.id" :readonly="editingRule" class="domain-input" required /></label>
          <label v-if="!rule.nativeReview" class="domain-field">{{ t('tasks.workspace') }}<input v-model.trim="rule.workspaceId" class="domain-input" required /></label>
          <label class="domain-field">{{ t('tasks.repository') }}<input v-model.trim="rule.repositoryId" class="domain-input" required /></label>
          <label class="domain-field">{{ t('tasks.branch') }}<input v-model.trim="rule.targetRef" class="domain-input" required /></label>
          <label v-if="!rule.nativeReview" class="domain-field">{{ t('models.provider') }}<input v-model.trim="rule.provider" class="domain-input" required /></label>
          <label v-if="!rule.nativeReview" class="domain-field">{{ t('models.device') }}<input v-model.trim="rule.deviceId" class="domain-input" required /></label>
          <label v-if="!rule.nativeReview" class="domain-field">{{ t('models.profile') }}<input v-model.trim="rule.profileId" class="domain-input" required /></label>
          <label class="domain-field">{{ t('overview.remaining') }}<select v-model="rule.window" class="domain-input"><option value="5h">{{ t('models.fiveHours') }}</option><option value="weekly">{{ t('models.weekly') }}</option></select></label>
          <label class="domain-field">{{ t('tasks.within') }}<input v-model.number="rule.within" type="number" min="1" class="domain-input" required /></label>
          <label class="domain-field">{{ t('tasks.min') }}<input v-model.number="rule.minimumRemainingPercent" type="number" min="0" max="100" class="domain-input" required /></label>
          <label class="domain-field">{{ t('tasks.reserve') }}<input v-model.number="rule.interactiveReserve" type="number" min="0" class="domain-input" required /></label>
          <label v-if="!rule.nativeReview" class="domain-field">{{ t('tasks.units') }}<input v-model.number="rule.units" type="number" min="1" class="domain-input" required /></label>
        </div>
        <div class="domain-actions">
          <button class="domain-button" data-tone="brand" type="submit" :disabled="busy">{{ t('common.save') }}</button>
          <button class="domain-button" type="button" @click="closeRuleDialog">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.run-card { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px; }
.rule-highlighted { border-color: var(--sh-brand); background: var(--sh-brand-soft); }
.task-wrap-row { flex-wrap: wrap; gap: 8px; }
.task-notice {
  padding: 10px 12px;
  border-radius: var(--sh-radius-control);
  color: var(--sh-ok);
  background: var(--sh-ok-soft);
  font-size: 13px;
}
.scope-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.delivery-row { flex-wrap: wrap; gap: 6px 10px; }
.link-button {
  background: none;
  border: 0;
  padding: 0;
  color: var(--sh-brand);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
  overflow-wrap: anywhere;
}
.link-button:hover { filter: brightness(0.85); }
.task-rule-dialog { width: min(620px, calc(100vw - 32px)); }
</style>
