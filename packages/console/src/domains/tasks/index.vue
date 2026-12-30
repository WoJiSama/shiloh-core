<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { CalendarClock, Plus, RefreshCw } from 'lucide-vue-next'
import type { CenterTask, TaskSession } from '../../lib/taskCenterApi'
import { formatDate, formatRelativeTime, RawContent, useUiPreferences, type MessageKey } from '../../shared-ui'
import { post, publicError, taskStatus, useDomainResource } from '../resource'
import '../domain.css'
import WorkflowEditor from './workflow/WorkflowEditor.vue'
import CommitmentPanel from './CommitmentPanel.vue'

interface RoleSession { sessionId: string; personaId: string; title: string; revision: number; focusDeviceId: string | null }
interface Roles { roles: { personaId: string; name: string }[]; sessions: RoleSession[]; devices: { deviceId: string }[] }
interface Snapshot { tasks: CenterTask[]; sessions: TaskSession[]; selfDeviceId: string }
interface IdleSource {
  kind: 'idle_quota_window'; provider: string; deviceId: string; profileId: string
  window: '5h' | 'weekly'; withinMs: number; minimumRemainingPercent: number; interactiveReserve: number; units: number
  template?: 'review_pending_work'; sessionId?: string
}
interface Rule {
  id: string; repositoryId: string; targetRef: string; workspaceId: string; version: string; approved: boolean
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
  const {sessionId, personaId} = route.query
  if (sessionId === undefined && personaId === undefined) return ''
  if (typeof sessionId !== 'string' || typeof personaId !== 'string') return '?sessionId='
  return '?' + new URLSearchParams({ sessionId, personaId })
})
interface ConversationApproval {
  id: string; title: string; status: string; payloadJson: string; allowedActions: ('approve' | 'reject')[]
}
const { data, error, loading, refresh } = useDomainResource<Snapshot>(() => '/api/task-center' + scopeQuery.value, 'task-center')
const { data: decisions, error: decisionError, refresh: refreshDecisions } = useDomainResource<{ approvals: ConversationApproval[] }>(
  () => '/api/jarvis/approvals' + scopeQuery.value, 'conversation-approvals')
interface WorkflowApproval { runId: string; stepId: string; title: string; reason: 'approval' | 'inconclusive' | 'loop_limit' | 'question' | 'merge'; revision: number }
const workflowApprovalReasons = {
  approval:'workbench.approvalAction', inconclusive:'workbench.approvalEvidence', loop_limit:'workbench.approvalRounds',
  question:'workbench.approvalQuestion', merge:'workbench.approvalMerge',
} as const
const { data: workflowInbox } = useDomainResource<{ pending: WorkflowApproval[] }>('/api/platform/inbox', 'platform-inbox')
const pendingDecisions = computed(() => decisions.value?.approvals.filter(item => item.status === 'awaiting_approval') ?? [])
function decide(item: ConversationApproval, decision: 'approve' | 'reject') {
  if (!item.allowedActions.includes(decision) || !window.confirm(t('tasks.confirmDecision'))) return
  const path = '/api/jarvis/approvals/' + encodeURIComponent(item.id) + '/' + decision + scopeQuery.value
  return perform(async () => { await post(path, {}, ['conversation-approvals', 'task-center']) })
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
const createDialog = ref<HTMLDialogElement>()
const ruleDialog = ref<HTMLDialogElement>()
const selectedId = ref('')
const chosenSession = ref('')
const prompt = ref('')
let createRequest: { fingerprint: string; id: string } | undefined
const approvalConfirmed = ref(false)
const tabs = ['all', 'approvals', 'rules', 'workflows', 'commitments'] as const
const visibleTabs = computed(() => scopeQuery.value ? tabs.filter(view => view !== 'commitments') : tabs)
const tab = computed(() => visibleTabs.value.find((key) => key === route.query.view) ?? 'all')
const rows = computed(() => (data.value?.tasks ?? []).filter((task) => tab.value !== 'approvals' || task.status === 'pending'))
const selected = computed(() => rows.value.find((task) => task.taskId === selectedId.value) ?? rows.value[0])
watch(chosenRole, () => { chosenRoleSession.value = ''; chosenSession.value = '' })
watch(chosenRoleSession, () => { chosenSession.value = '' })
const candidates = computed(() => (data.value?.sessions ?? []).filter((session) => !session.archived && session.provider === 'codex' &&
  (!chosenRole.value || session.deviceId === focusedDevice.value) && session.remoteTurn === true && (session.modelGrantedUntil ?? 0) > Date.now()))
watch(() => route.query.task, (id) => { if (typeof id === 'string') selectedId.value = id }, { immediate: true })
watch(() => selected.value?.approvalId, () => { approvalConfirmed.value = false })

const rule = reactive({
  id: '', repositoryId: '', targetRef: '', workspaceId: '', provider: 'codex', deviceId: '', profileId: '',
  window: '5h' as '5h' | 'weekly', within: 30, minimumRemainingPercent: 70, interactiveReserve: 10, units: 1,
  nativeReview: false, nativeSessionId: '',
})
const ruleLabels: Record<Rule['source']['kind'], 'tasks.cron' | 'tasks.github' | 'tasks.webhook' | 'tasks.idle'> = {
  cron: 'tasks.cron', github: 'tasks.github', webhook: 'tasks.webhook', idle_quota_window: 'tasks.idle',
}
const editingRule = ref(false)
const localSessions = computed(() => (data.value?.sessions ?? []).filter((item) =>
  item.provider === 'codex' && item.deviceId === data.value?.selfDeviceId && item.nativeVerified && !item.archived &&
  (item.modelGrantedUntil ?? 0) > Date.now(),
))

function selectTab(view: typeof tabs[number]) {
  void router.replace({ query: { ...route.query, view } })
}

function sessionKey({ workspaceId, deviceId, profileId, sessionId, provider }: TaskSession) {
  return { workspaceId, deviceId, profileId, sessionId, provider }
}

async function perform(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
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
    createDialog.value?.close()
    chosenSession.value = ''
    chosenRole.value = ''
    chosenRoleSession.value = ''
    prompt.value = ''
  })
}

function approve(task: CenterTask) {
  if (!task.approvalId || task.repairPlan || (task.job?.modelEgress && !approvalConfirmed.value) || !window.confirm(t('tasks.readonlyConfirm'))) return
  return perform(async () => { await taskAction({ action: 'approve', taskId: task.taskId, approvalId: task.approvalId }) })
}

function change(task: CenterTask, action: 'cancel' | 'retry' | 'reconcile', executionId?: string) {
  if (action === 'cancel' && !window.confirm(t('tasks.cancelConfirm'))) return
  return perform(async () => { await taskAction({ action, taskId: task.taskId, ...(executionId ? { executionId } : {}) }) })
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
    Object.assign(rule, { id: '', repositoryId: '', targetRef: '', workspaceId: '', provider: 'codex', deviceId: '', profileId: '', window: '5h', within: 30, minimumRemainingPercent: 70, interactiveReserve: 10, units: 1, nativeReview: false, nativeSessionId: '' })
  }
  editingRule.value = Boolean(item)
  actionError.value = undefined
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
    ruleDialog.value?.close()
  })
}

function changeRule(item: Rule) {
  if (!window.confirm(t('tasks.ruleConfirm'))) return
  return perform(async () => {
    await post('/api/automation', { ruleId: item.id, version: item.version, approve: !item.approved }, ['automation'])
  })
}

const tabLabels = { all: 'tasks.all', approvals: 'tasks.approvals', rules: 'tasks.rules', workflows:'tasks.workflows', commitments:'tasks.commitments' } as const satisfies Record<typeof tabs[number], MessageKey>
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.tasks') }}</h1><p>{{ t('tasks.description') }}</p></div>
      <div class="domain-actions">
        <RouterLink class="domain-button" to="/tasks/automation">{{ t('tasks.advanced') }}</RouterLink>
        <button class="domain-button" type="button" @click="refresh(); refreshDecisions()"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <RouterLink v-if="scopeQuery" to="/tasks" class="domain-button">{{ t('tasks.all') }}</RouterLink>
        <button v-else class="domain-button" data-tone="brand" type="button" @click="createDialog?.showModal()"><Plus :size="15" />{{ t('tasks.create') }}</button>
      </div>
    </header>
    <nav class="domain-actions" :aria-label="t('nav.tasks')">
      <button v-for="view in visibleTabs" :key="view" class="domain-button" type="button" :data-tone="tab === view ? 'brand' : undefined" :aria-pressed="tab === view" @click="selectTab(view)">{{ t(tabLabels[view]) }}</button>
    </nav>
    <p v-if="actionError && !createDialog?.open && !ruleDialog?.open" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
    <article v-if="tab === 'approvals' && workflowInbox?.pending?.length" class="sh-card domain-section" data-testid="workflow-approval-inbox">
      <h2>{{ t('tasks.workflows') }}</h2>
      <div v-for="approval in workflowInbox?.pending" :key="approval.runId + ':' + approval.stepId" class="domain-row domain-split run-card">
        <div><strong>{{ approval.title }}</strong><p class="domain-muted">{{ t(workflowApprovalReasons[approval.reason] ?? 'status.pending') }}</p></div>
        <RouterLink class="domain-button" :to="{path:'/tasks',query:{view:'workflows',runId:approval.runId,stepId:approval.stepId}}">{{ t('common.details') }}</RouterLink>
      </div>
    </article>
    <article v-if="tab === 'approvals' && (pendingDecisions.length || decisionError)" class="sh-card domain-section">
      <h2>{{ t('tasks.conversationApprovals') }}</h2>
      <p v-if="decisionError" class="domain-error" role="alert">{{ publicError(locale, decisionError) }}</p>
      <div v-for="item in pendingDecisions" :key="'conversation:' + item.id" class="domain-stack">
        <RawContent :text="item.title" />
        <details class="domain-details"><summary>{{ t('tasks.prompt') }}</summary><RawContent :text="item.payloadJson" /></details>
        <div class="domain-actions">
          <button v-if="item.allowedActions.includes('approve')" class="domain-button" type="button" :disabled="busy" @click="decide(item, 'approve')">{{ t('common.approve') }}</button>
          <button v-if="item.allowedActions.includes('reject')" class="domain-button" type="button" :disabled="busy" @click="decide(item, 'reject')">{{ t('common.reject') }}</button>
        </div>
      </div>
    </article>
    <WorkflowEditor v-if="tab === 'workflows'" />
    <CommitmentPanel v-else-if="tab === 'commitments'" />
    <template v-else-if="tab !== 'rules'">
      <p v-if="error" class="domain-error" role="alert">{{ publicError(locale, error) }}</p>
      <div class="domain-columns">
        <aside class="sh-card domain-section">
          <h2>{{ t(tabLabels[tab]) }}</h2>
          <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
          <div v-else-if="!rows.length" class="domain-empty-box">
            <p>{{ t(tab === 'approvals' ? 'tasks.emptyApprovals' : 'tasks.emptyAll') }}</p>
            <div class="domain-actions">
              <button v-if="tab !== 'approvals'" class="domain-button" data-tone="brand" type="button" @click="selectTab('workflows')">{{ t('tasks.workflows') }}</button>
              <button v-if="!scopeQuery && tab !== 'approvals'" class="domain-button" type="button" @click="createDialog?.showModal()"><Plus :size="14" />{{ t('tasks.create') }}</button>
            </div>
          </div>
          <button v-for="task in rows" :key="task.taskId" class="domain-list-item" type="button" :aria-pressed="selected?.taskId === task.taskId" @click="selectedId = task.taskId">
            <strong class="domain-truncate">{{ task.workspaceId }}</strong>
            <span class="domain-row domain-split"><span class="domain-muted">{{ formatRelativeTime(locale, task.createdAt) }}</span><span class="domain-badge">{{ t(taskStatus(task.status)) }}</span></span>
          </button>
        </aside>
        <article class="sh-card domain-section">
          <div v-if="!selected && !rows.length" class="domain-empty-box">
            <p>{{ t('tasks.emptyDetailGuide') }}</p>
            <div class="domain-actions">
              <button class="domain-button" data-tone="brand" type="button" @click="selectTab('workflows')">{{ t('tasks.workflows') }}</button>
              <RouterLink class="domain-button" to="/devices">{{ t('overview.addDevice') }}</RouterLink>
            </div>
          </div>
          <p v-else-if="!selected" class="domain-empty">{{ t('tasks.select') }}</p>
          <template v-else>
            <header class="domain-header">
              <div><h2 class="domain-wrap">{{ selected.workspaceId }}</h2><p class="domain-muted domain-wrap">{{ selected.taskId }}</p></div>
              <span class="domain-badge" :data-tone="selected.status === 'failed' ? 'err' : 'brand'">{{ t(taskStatus(selected.status)) }}</span>
            </header>
            <div class="domain-actions domain-muted">
              <span>{{ t('tasks.target') }} · {{ selected.deviceId }}</span>
              <span>{{ t('tasks.deadline') }} · {{ formatDate(locale, selected.deadlineMs) }}</span>
            </div>
            <details v-if="selected.job?.prompt" class="domain-details" :open="selected.status === 'pending'"><summary>{{ t('tasks.prompt') }}</summary><RawContent :text="selected.job.prompt" /></details>
            <label v-if="selected.approvalId && selected.job?.modelEgress"><input v-model="approvalConfirmed" type="checkbox" /> {{ t('tasks.sessionApproval') }}</label>
            <div class="domain-actions">
              <button v-if="selected.status === 'pending' && selected.approvalId && !selected.repairPlan" class="domain-button" data-tone="brand" type="button" :disabled="busy || Boolean(selected.job?.modelEgress && !approvalConfirmed)" @click="approve(selected)">{{ t('common.approve') }}</button>
              <button v-if="selected.job && ['pending', 'queued', 'running'].includes(selected.status)" class="domain-button" data-tone="err" type="button" :disabled="busy" @click="change(selected, 'cancel')">{{ t('tasks.cancelTask') }}</button>
              <button v-if="selected.job && selected.status === 'failed'" class="domain-button" type="button" :disabled="busy" @click="change(selected, 'retry')">{{ t('tasks.retryTask') }}</button>
              <RouterLink v-if="selected.job" class="domain-button" to="/sessions">{{ t('nav.sessions') }}</RouterLink>
            </div>
            <h3>{{ t('tasks.history') }}</h3>
            <p v-if="!selected.runs.length" class="domain-muted">{{ t('tasks.noHistory') }}</p>
            <div v-for="run in selected.runs" :key="run.executionId" class="run-card domain-stack">
              <div class="domain-row domain-split">
                <span>{{ formatDate(locale, run.startedAt ?? run.queuedAt) }}</span><span class="domain-badge">{{ t(taskStatus(run.status)) }}</span>
              </div>
              <div v-for="receipt in run.receipts" :key="receipt.evidenceSha256" class="domain-muted">{{ receipt.deviceId }} · {{ t(taskStatus(receipt.status)) }} · {{ formatDate(locale, receipt.receivedAt) }}</div>
              <button v-if="run.status === 'unknown' && selected.job && !selected.event && !selected.branch && !selected.repairPlan" class="domain-button" type="button" :disabled="busy" @click="change(selected, 'reconcile', run.executionId)">{{ t('tasks.checkTask') }}</button>
            </div>
          </template>
        </article>
      </div>
    </template>
    <article v-else class="sh-card domain-section">
      <header class="domain-header"><h2>{{ t('tasks.rules') }}</h2><button v-if="automation" class="domain-button" type="button" @click="edit()"><CalendarClock :size="15" />{{ t('tasks.addIdle') }}</button></header>
      <p v-if="automationError" class="domain-error" role="alert">{{ publicError(locale, automationError) }}</p>
      <p v-else-if="automationLoading && !automation" class="domain-muted" role="status">{{ t('common.loading') }}</p>
      <div v-else-if="!automation?.rules.length" class="domain-empty-box">
        <p>{{ t('tasks.emptyRules') }}</p>
        <button v-if="automation" class="domain-button" data-tone="brand" type="button" @click="edit()"><CalendarClock :size="15" />{{ t('tasks.addIdle') }}</button>
      </div>
      <div v-for="item in automation?.rules" :key="item.id" class="run-card domain-stack">
        <div class="domain-row domain-split"><h3>{{ item.id }}</h3><span class="domain-badge" :data-tone="item.approved ? 'ok' : 'warn'">{{ t(item.approved ? 'common.on' : 'status.pending') }}</span></div>
        <p class="domain-muted domain-wrap">{{ t(ruleLabels[item.source.kind]) }} · {{ item.repositoryId }} · {{ item.targetRef }}</p>
        <p v-if="item.source.kind === 'cron'" class="domain-muted">{{ item.source.expression }} · {{ item.source.timezone }}</p>
        <p v-if="item.source.kind === 'idle_quota_window'" class="domain-muted">{{ item.source.deviceId }} · {{ item.source.profileId }} · {{ item.source.minimumRemainingPercent }}%</p>
        <div class="domain-actions">
          <button class="domain-button" type="button" :disabled="busy" @click="changeRule(item)">{{ t(item.approved ? 'common.off' : 'common.approve') }}</button>
          <button v-if="item.source.kind === 'idle_quota_window'" class="domain-button" type="button" :disabled="busy" @click="edit(item)">{{ t('tasks.editIdle') }}</button>
        </div>
      </div>
      <template v-if="automation?.records.length">
        <h3>{{ t('tasks.deliveries') }}</h3>
        <div v-for="(record, index) in automation.records.slice(0, 20)" :key="index" class="domain-row domain-muted">{{ formatDate(locale, record.receivedAt) }} · {{ record.metadata.ruleId }} · {{ record.metadata.taskId }}</div>
      </template>
    </article>
    <dialog ref="createDialog" class="sh-card domain-dialog" :aria-label="t('tasks.create')">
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
          <RouterLink v-else to="/sessions" class="domain-button" data-tone="brand" @click="createDialog?.close()">{{ t('nav.sessions') }}</RouterLink>
          <button class="domain-button" type="button" @click="createDialog?.close()">{{ t('common.close') }}</button>
        </div>
      </form>
    </dialog>
    <dialog ref="ruleDialog" class="sh-card domain-dialog" :aria-label="t(editingRule ? 'tasks.editIdle' : 'tasks.addIdle')">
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
          <button class="domain-button" type="button" @click="ruleDialog?.close()">{{ t('common.cancel') }}</button>
        </div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.run-card { border: 1px solid var(--sh-border); border-radius: 8px; padding: 10px; }
.domain-dialog { margin: 0 0 0 auto; width: min(520px, 100%); height: 100dvh; max-height: 100dvh; padding: 0; color: var(--sh-text); border-radius: var(--sh-radius) 0 0 var(--sh-radius); }
.domain-dialog::backdrop { background: rgb(15 23 42 / 55%); }
</style>
