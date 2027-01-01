<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Eye, Plus, Radio, RefreshCw, Send, Workflow } from 'lucide-vue-next'
import type { CenterTask, SessionKey, SessionMessage, TaskSession } from '../../lib/taskCenterApi'
import { confirmAction } from '../../lib/confirmDialog'
import { consoleTransport } from '../../lib/consoleTransport'
import { formatDate, formatRelativeTime, RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, taskStatus, useDomainResource } from '../resource'
import '../domain.css'

interface Snapshot { nativeSessions?: boolean; tasks: CenterTask[]; sessions: TaskSession[]; selfDeviceId: string }
interface Cursor { watchId: string; epoch: number; seq: number }
interface LiveEntry { seq: number; kind: string; text?: string; from?: number; to?: number; progress?: number; at?: number }

const path = '/api/task-center'
const tag = 'task-center'
const route = useRoute()
const router = useRouter()
const { t, locale } = useUiPreferences()
const { data, error, loading, refresh } = useDomainResource<Snapshot>(path, tag)
// Older hosts omit the flag but still implement native session actions.
const nativeSessions = computed(() => !!data.value && data.value.nativeSessions !== false)
interface LiveWorkflowSession { id: string; runId: string; nodeId: string; deviceId: string; tool: string }
const { data: workflowInbox } = useDomainResource<{ sessions: LiveWorkflowSession[] }>('/api/platform/inbox', 'platform-inbox')
const workflowSessions = computed(() => workflowInbox.value?.sessions ?? [])
const toolLabels: Record<string, string> = {
  codex: 'Codex',
  claude: 'Claude',
  agy: 'Antigravity',
  ide: 'IDE',
  deepseekHarness: 'DeepSeek',
}
function providerLabel(provider: string) {
  return toolLabels[provider] ?? provider
}

const selectedId = ref(typeof route.query.session === 'string' ? route.query.session : '')
const searchQuery = ref('')
const includeHidden = ref(false)
const prompt = ref('')
const busy = ref(false)
const actionError = shallowRef<unknown>()
const actionNotice = ref('')
const discoverNotice = ref('')
const history = ref<SessionMessage[]>([])
const live = ref<LiveEntry[]>([])
const cursor = shallowRef<Cursor>()
const liveState = ref<'idle' | 'watching' | 'disconnected' | 'ended'>('idle')
const grantedContent = ref(false)
const grantedModel = ref(false)
const explicitRun = ref<{ taskId: string; executionId: string }>()
const pending = ref<{ taskId: string; approvalId: string }>()
const approvalConfirmed = ref(false)
let stream: AbortController | undefined

function keyOf({ workspaceId, deviceId, profileId, sessionId, provider }: TaskSession): SessionKey {
  return { workspaceId, deviceId, profileId, sessionId, provider }
}
function identifier(session: TaskSession) {
  return JSON.stringify(keyOf(session))
}

const sessions = computed(() => {
  const query = searchQuery.value.trim().toLocaleLowerCase()
  return (data.value?.sessions ?? []).filter((item) => {
    if (!includeHidden.value && item.archived) return false
    if (!query) return true
    return [
      item.deviceId,
      item.workspaceId,
      item.sessionId,
      item.provider,
      providerLabel(item.provider),
    ].some((field) => field.toLocaleLowerCase().includes(query))
  })
})
const selected = computed(() => sessions.value.find((item) => identifier(item) === selectedId.value) ?? sessions.value[0])
const selection = computed(() => selected.value ? identifier(selected.value) : '')
const modelGrantedActive = computed(() => Boolean(selected.value?.modelGrantedUntil && selected.value.modelGrantedUntil > Date.now()))
const consentSummary = computed(() => {
  const session = selected.value
  if (!session) return t('sessions.grant')
  const hasContent = session.content === true
  const hasModel = modelGrantedActive.value
  if (!hasContent && !hasModel) return `${t('sessions.grant')} · ${t('tasks.sessionConsentNone')}`
  const scopes: string[] = []
  if (hasContent) scopes.push(t('tasks.sessionConsentScopeContent'))
  if (hasModel) scopes.push(t('tasks.sessionConsentScopeModel'))
  if (hasModel && session.modelGrantedUntil) {
    return `${t('sessions.grant')} · ${t('tasks.sessionConsentGranted', { scopes: scopes.join(' / '), until: formatDate(locale.value, session.modelGrantedUntil) })}`
  }
  return `${t('sessions.grant')} · ${t('tasks.sessionConsentContentOnly')}`
})

const matchingTasks = computed(() => {
  const session = selected.value
  if (!session) return []
  return (data.value?.tasks ?? []).filter((task) => task.workspaceId === session.workspaceId &&
    task.deviceId === session.deviceId && task.job?.sessionId === session.sessionId && task.job?.profileId === session.profileId)
})
const activeRun = computed(() => explicitRun.value ?? matchingTasks.value.flatMap((task) =>
  task.runs.filter((run) => run.status === 'running' || run.status === 'queued').map(({ executionId }) => ({ taskId: task.taskId, executionId })),
)[0])
const canTurn = computed(() => nativeSessions.value && selected.value?.remoteTurn === true && modelGrantedActive.value)

function roleLabel(role: string) {
  if (role === 'user') return t('tasks.sessionRoleUser')
  if (role === 'system') return t('tasks.sessionRoleSystem')
  return t('tasks.sessionRoleAssistant')
}

function selectSession(session: TaskSession) {
  const id = identifier(session)
  selectedId.value = id
  if (route.query.session !== id) {
    void router.replace({ query: { ...route.query, session: id } })
  }
}

watch(() => route.query.session, (id) => {
  if (typeof id === 'string' && id !== selectedId.value) selectedId.value = id
})

function syncConsentCheckboxes() {
  const session = selected.value
  grantedContent.value = Boolean(session?.content)
  grantedModel.value = Boolean(session?.modelGrantedUntil && session.modelGrantedUntil > Date.now())
}

function stopWatching(clear = true) {
  stream?.abort()
  stream = undefined
  liveState.value = 'idle'
  if (clear) {
    live.value = []
    cursor.value = undefined
  }
}

watch(selection, () => {
  stopWatching()
  history.value = []
  explicitRun.value = undefined
  pending.value = undefined
  prompt.value = ''
  actionError.value = undefined
  actionNotice.value = ''
  syncConsentCheckboxes()
})
watch(() => [selected.value?.content, selected.value?.modelGrantedUntil] as const, ([allowed]) => {
  syncConsentCheckboxes()
  if (allowed) return
  stopWatching()
  history.value = []
})
onScopeDispose(stopWatching)

async function run(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
  try {
    await work()
  } catch (cause) {
    actionError.value = cause
  } finally {
    busy.value = false
  }
}

function action<T>(body: object, extraTags: string[] = []): Promise<T> {
  return post<T>(path + '/action', body, [tag, ...extraTags])
}

function discover() {
  discoverNotice.value = ''
  return run(async () => {
    const result = await action<{ discovered?: number; onlineDevices?: number }>({ action: 'discover' }, ['platform-inbox'])
    const count = result?.discovered ?? sessions.value.length
    if (count > 0) discoverNotice.value = t('sessions.discoverFound', { count })
    else if (result?.onlineDevices === 0) discoverNotice.value = t('sessions.discoverNoDevices')
    else discoverNotice.value = t('sessions.discoverNoneFound')
  })
}

function setConsent(revoke: boolean) {
  const session = selected.value
  if (!session) return
  return run(async () => {
    const key = keyOf(session)
    if (revoke) {
      stopWatching()
      history.value = []
      await action({ action: 'revoke', key })
      actionNotice.value = t('tasks.sessionConsentRevoked')
    } else {
      await action({ action: 'grant', key, content: grantedContent.value, model: grantedModel.value, expiresAt: Date.now() + 30 * 60_000 })
      actionNotice.value = t('tasks.sessionConsentUpdated')
    }
  })
}

function loadHistory() {
  const session = selected.value
  if (!session) return
  return run(async () => {
    const result = await post<{ messages: SessionMessage[] }>(path + '/read', { key: keyOf(session) })
    if (selection.value === identifier(session)) history.value = result.messages
  })
}

function toggleArchived() {
  const session = selected.value
  if (!session) return
  const nextArchived = !session.archived
  return run(async () => {
    await action({ action: 'display', key: keyOf(session), archived: nextArchived, briefing: session.briefing })
    actionNotice.value = t(nextArchived ? 'tasks.sessionArchivedNotice' : 'tasks.sessionRestoredNotice')
  })
}

function openEditor() {
  const session = selected.value
  if (!session) return
  return run(async () => {
    const result = await action<{ opened: boolean }>({ action: 'open_ide', key: keyOf(session) })
    if (!result.opened) {
      actionError.value = { code: 'unavailable', message: t('tasks.sessionEditorFailed') }
      return
    }
    actionNotice.value = t('tasks.sessionEditorOpened')
  })
}

function submit() {
  const session = selected.value
  if (!session || !canTurn.value || !prompt.value.trim()) return
  return run(async () => {
    const result = await action<{ taskId: string; approvalId: string }>({
      action: 'submit', key: keyOf(session), capability: 'cli.turn', prompt: prompt.value.trim(),
    })
    if (selection.value !== identifier(session)) return
    approvalConfirmed.value = false
    pending.value = result
    prompt.value = ''
    actionNotice.value = t('tasks.sessionSubmitted')
  })
}

function approve() {
  const request = pending.value
  if (!request || !approvalConfirmed.value) return
  return run(async () => {
    const session = selection.value
    const { executionId } = await action<{ executionId: string }>({ action: 'approve', ...request })
    if (selection.value !== session) return
    pending.value = undefined
    explicitRun.value = { taskId: request.taskId, executionId }
    actionNotice.value = t('tasks.sessionApproved')
    if (selected.value?.content && selected.value.remoteWatch) void watchRun()
  })
}

function reject() {
  const request = pending.value
  if (!request) return
  return run(async () => {
    await action({ action: 'cancel', taskId: request.taskId })
    if (pending.value === request) pending.value = undefined
    actionNotice.value = t('tasks.sessionRejected')
  })
}

async function stopExecution() {
  const target = activeRun.value
  if (!target || !selected.value?.remoteInterrupt) return
  const ok = await confirmAction({
    title: t('sessions.stopRun'),
    message: t('sessions.stopConfirm'),
    confirmText: t('sessions.stopRun'),
    cancelText: t('common.cancel'),
    danger: true,
  })
  if (!ok) return
  return run(async () => {
    await action({ action: 'interrupt', taskId: target.taskId })
    explicitRun.value = undefined
    actionNotice.value = t('tasks.sessionStopped')
  })
}

function displayedError(err: unknown) {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && !('code' in err && err.code === 'status')) {
    return err.message
  }
  return publicError(locale.value, err)
}

async function watchRun(resume = false) {
  const target = activeRun.value
  if (!target || !selected.value?.content || !selected.value.remoteWatch) return
  stopWatching(!resume)
  const controller = new AbortController()
  stream = controller
  const query = new URLSearchParams({ executionId: target.executionId })
  if (resume && cursor.value) {
    query.set('watchId', cursor.value.watchId)
    query.set('epoch', String(cursor.value.epoch))
    query.set('seq', String(cursor.value.seq))
  }
  actionError.value = undefined
  let ended = false
  liveState.value = 'watching'
  try {
    await consoleTransport.stream(path + '/watch?' + query, { signal: controller.signal }, (event, payload) => {
      if (stream !== controller) return
      const { watchId, epoch, seq } = payload
      if (typeof watchId !== 'string' || typeof epoch !== 'number' || typeof seq !== 'number') return
      cursor.value = { watchId, epoch, seq }
      const at = typeof payload.at === 'number' ? payload.at : Date.now()
      if (event === 'live_end') ended = true
      else if (event === 'live_gap' && typeof payload.from === 'number' && typeof payload.to === 'number') {
        live.value = [...live.value.slice(-199), { seq, kind: 'gap', from: payload.from, to: payload.to, at }]
      } else if (event === 'live' && typeof payload.kind === 'string' && typeof payload.text === 'string') {
        live.value = [...live.value.slice(-199), {
          seq, kind: payload.kind, text: payload.text, at,
          progress: typeof payload.progress === 'number' ? payload.progress : undefined,
        }]
      }
    })
  } catch (cause) {
    if (stream === controller) actionError.value = cause
  } finally {
    if (stream === controller) {
      stream = undefined
      liveState.value = ended ? 'ended' : 'disconnected'
      if (ended) {
        explicitRun.value = undefined
        refresh()
      }
    }
  }
}

const sectionLabels: Record<string, 'sessions.tool' | 'sessions.files'> = {
  tool_started: 'sessions.tool',
  tool_completed: 'sessions.tool',
  file_change_summary: 'sessions.files',
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.sessions') }}</h1><p>{{ t(data?.nativeSessions === false ? 'sessions.workflowOnly' : 'sessions.description') }}</p></div>
      <div class="domain-actions">
        <button type="button" class="domain-button" @click="refresh"><RefreshCw :size="14" />{{ t('common.refresh') }}</button>
        <RouterLink v-if="data?.nativeSessions === false" class="domain-button" data-tone="brand" :to="{ path: '/tasks', query: { view: 'workflows' } }"><Workflow :size="14" />{{ t('sessions.openWorkflows') }}</RouterLink>
        <button v-else-if="nativeSessions" type="button" class="domain-button" data-tone="brand" :disabled="busy" @click="discover">{{ t('sessions.discover') }}</button>
      </div>
    </header>
    <p v-if="actionNotice" class="session-notice" role="status">{{ actionNotice }}</p>
    <p v-if="error || actionError" class="domain-error" role="alert">{{ displayedError(actionError ?? error) }}</p>
    <div v-else-if="discoverNotice" class="domain-empty-box" role="status">
      <p>{{ discoverNotice }}</p>
      <div class="domain-actions">
        <RouterLink class="domain-button" data-tone="brand" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('sessions.connectDevice') }}</RouterLink>
        <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows' } }"><Workflow :size="14" />{{ t('sessions.openWorkflows') }}</RouterLink>
      </div>
    </div>
    <article v-if="workflowSessions.length" class="sh-card domain-section">
      <h2>{{ t('workbench.workflowSessions') }}</h2>
      <div v-for="session in workflowSessions" :key="session.id" class="domain-row domain-split">
        <div class="domain-stack"><strong>{{ providerLabel(session.tool) }}</strong><span class="domain-muted domain-wrap">{{ session.deviceId }}</span></div>
        <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows', runId: session.runId, stepId: session.id } }">{{ t('common.details') }}</RouterLink>
      </div>
    </article>
    <div v-if="nativeSessions" class="domain-columns">
      <aside class="sh-card domain-section">
        <h2>{{ t('sessions.list') }}</h2>
        <input
          v-model="searchQuery"
          type="search"
          class="domain-input"
          :placeholder="t('tasks.sessionSearch')"
          :aria-label="t('tasks.sessionSearch')"
        />
        <label class="domain-muted"><input v-model="includeHidden" type="checkbox" /> {{ t('sessions.showArchived') }}</label>
        <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <div v-else-if="!sessions.length" class="domain-empty-box">
          <p>{{ searchQuery.trim() ? t('common.noResults') : t('sessions.emptyGuide') }}</p>
          <RouterLink v-if="!searchQuery.trim()" class="domain-button" data-tone="brand" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('sessions.connectDevice') }}</RouterLink>
        </div>
        <button
          v-for="session in sessions" :key="identifier(session)" type="button" class="domain-list-item"
          :aria-pressed="identifier(session) === selection" @click="selectSession(session)"
        >
          <span class="domain-row domain-split"><strong>{{ providerLabel(session.provider) }}</strong><span class="domain-badge" :data-tone="session.remoteTurn || session.nativeVerified ? 'ok' : undefined">{{ t(session.remoteTurn || session.nativeVerified ? 'sessions.verified' : 'sessions.unverified') }}</span></span>
          <span class="domain-muted domain-truncate">{{ session.deviceId }} · {{ formatRelativeTime(locale, session.updatedAt) }}</span>
          <span class="domain-muted">{{ t('sessions.messageCount', { count: session.count }) }}</span>
        </button>
      </aside>
      <article class="sh-card domain-section">
        <div v-if="!selected && !sessions.length" class="domain-empty-box">
          <p>{{ searchQuery.trim() ? t('common.noResults') : t('sessions.emptySelectGuide') }}</p>
          <div v-if="!searchQuery.trim()" class="domain-actions">
            <RouterLink class="domain-button" data-tone="brand" :to="{ path: '/devices', query: { add: '1' } }"><Plus :size="14" />{{ t('sessions.connectDevice') }}</RouterLink>
            <RouterLink class="domain-button" :to="{ path: '/tasks', query: { view: 'workflows' } }"><Workflow :size="14" />{{ t('sessions.openWorkflows') }}</RouterLink>
          </div>
        </div>
        <p v-else-if="!selected" class="domain-empty">{{ t('sessions.select') }}</p>
        <template v-else>
          <header class="domain-header">
            <div><h2>{{ providerLabel(selected.provider) }}</h2><p class="domain-muted domain-wrap">{{ selected.deviceId }} · {{ selected.workspaceId }}</p></div>
            <div class="domain-actions">
              <button type="button" class="domain-button" :disabled="busy" @click="toggleArchived">{{ t(selected.archived ? 'sessions.restore' : 'sessions.archive') }}</button>
              <button v-if="selected.remoteIde && selected.content" type="button" class="domain-button" :disabled="busy" @click="openEditor">{{ t('sessions.openIde') }}</button>
            </div>
          </header>
          <details class="domain-details">
            <summary>{{ consentSummary }}</summary>
            <div class="domain-stack consent-panel">
              <label><input v-model="grantedContent" type="checkbox" /> {{ t('sessions.allowContent') }}</label>
              <label><input v-model="grantedModel" type="checkbox" /> {{ t('sessions.allowModel') }}</label>
              <p class="domain-muted">{{ t('sessions.accessWindow') }}</p>
              <div class="domain-actions">
                <button type="button" class="domain-button" :disabled="busy || (!grantedContent && !grantedModel)" @click="setConsent(false)">{{ t('sessions.grant') }}</button>
                <button v-if="selected.content || modelGrantedActive" type="button" class="domain-button" :disabled="busy" @click="setConsent(true)">{{ t('sessions.revoke') }}</button>
              </div>
            </div>
          </details>
          <div class="domain-actions">
            <button v-if="selected.content" type="button" class="domain-button" :disabled="busy" @click="loadHistory">{{ t('sessions.history') }}</button>
            <button v-if="selected.content && selected.remoteWatch && activeRun && liveState !== 'watching'" type="button" class="domain-button" @click="watchRun(liveState === 'disconnected')">
              <Eye :size="15" />{{ t(liveState === 'disconnected' ? 'sessions.resume' : 'sessions.watch') }}
            </button>
            <button v-if="liveState === 'watching'" type="button" class="domain-button" @click="stopWatching()">{{ t('sessions.stopWatch') }}</button>
            <button v-if="activeRun && selected.remoteInterrupt" type="button" class="domain-button" data-tone="err" :disabled="busy" @click="stopExecution">{{ t('sessions.stopRun') }}</button>
          </div>
          <p v-if="liveState === 'watching'" class="domain-row domain-muted" role="status"><Radio :size="15" />{{ t('sessions.streaming') }}</p>
          <p v-else-if="liveState === 'ended'" class="domain-muted" role="status">{{ t('sessions.ended') }}</p>
          <p v-else-if="liveState === 'disconnected'" class="domain-muted" role="status">{{ t('sessions.disconnected') }}</p>
          <p v-else-if="!activeRun" class="domain-muted">{{ t('sessions.noRuns') }}</p>
          <div v-if="history.length || live.length" class="live-transcript domain-stack" role="log" :aria-label="t('nav.sessions')">
            <div v-for="(message, index) in history" :key="'history-' + index" class="live-message" :data-role="message.role">
              <div class="message-meta domain-row domain-split">
                <strong>{{ roleLabel(message.role) }}</strong>
              </div>
              <RawContent v-for="(block, blockIndex) in message.blocks" :key="blockIndex" :text="block.text" />
            </div>
            <template v-for="(entry, index) in live" :key="index + ':' + entry.seq">
              <p v-if="entry.kind === 'gap'" class="domain-muted">{{ t('sessions.gap', { from: entry.from ?? 0, to: entry.to ?? 0 }) }}</p>
              <details v-else-if="sectionLabels[entry.kind]" class="domain-details">
                <summary>{{ t(sectionLabels[entry.kind]) }}<span v-if="entry.at" class="domain-muted"> · {{ formatDate(locale, entry.at) }}</span></summary>
                <RawContent :text="entry.text ?? ''" />
              </details>
              <div v-else-if="entry.kind === 'goal_progress'" class="live-message">
                <div class="message-meta domain-row domain-split">
                  <strong>{{ t('sessions.progress') }}</strong>
                  <time v-if="entry.at" class="domain-muted">{{ formatDate(locale, entry.at) }}</time>
                </div>
                <progress v-if="entry.progress !== undefined" class="domain-progress" :value="entry.progress" max="100" :aria-label="t('sessions.progress')" />
                <RawContent :text="entry.text ?? ''" />
              </div>
              <div v-else class="live-message" :data-role="entry.kind === 'question' ? 'user' : 'assistant'">
                <div class="message-meta domain-row domain-split">
                  <strong>{{ entry.kind === 'error' ? t('sessions.error') : roleLabel(entry.kind === 'question' ? 'user' : 'assistant') }}</strong>
                  <time v-if="entry.at" class="domain-muted">{{ formatDate(locale, entry.at) }}</time>
                </div>
                <RawContent :text="entry.text ?? ''" />
              </div>
            </template>
          </div>
          <div v-if="matchingTasks.length" class="domain-actions">
            <RouterLink
              v-for="task in matchingTasks.slice(0, 5)"
              :key="task.taskId"
              class="domain-badge task-badge-link"
              :to="{ path: '/tasks', query: { view: 'all', task: task.taskId } }"
            >{{ t(taskStatus(task.status)) }}</RouterLink>
          </div>
          <form v-if="canTurn && !pending" class="domain-stack" @submit.prevent="submit">
            <label class="domain-field">{{ t('sessions.reply') }}<textarea v-model="prompt" class="domain-input" maxlength="16000" required /></label>
            <div><button type="submit" class="domain-button" data-tone="brand" :disabled="busy || !prompt.trim()"><Send :size="14" />{{ t('sessions.submit') }}</button></div>
          </form>
          <div v-if="pending" class="domain-stack">
            <p>{{ t('sessions.pending') }}</p>
            <label><input v-model="approvalConfirmed" type="checkbox" /> {{ t('tasks.sessionApproval') }}</label>
            <div class="domain-actions">
              <button type="button" class="domain-button" data-tone="brand" :disabled="busy || !approvalConfirmed" @click="approve">{{ t('common.approve') }}</button>
              <button type="button" class="domain-button" :disabled="busy" @click="reject">{{ t('common.reject') }}</button>
            </div>
          </div>
        </template>
      </article>
    </div>
  </section>
</template>

<style scoped>
.consent-panel { padding-top: 10px; }
.live-transcript { max-height: 50vh; overflow: auto; overscroll-behavior: contain; }
.live-message { display: grid; gap: 6px; border-radius: var(--sh-radius-control); background: var(--sh-subtle); padding: 10px; }
.live-message[data-role='user'] { background: var(--sh-brand-soft); }
.message-meta { font-size: 12px; color: var(--sh-text-2); }
.session-notice {
  padding: 10px 12px;
  border-radius: var(--sh-radius-control);
  color: var(--sh-ok);
  background: var(--sh-ok-soft);
  font-size: 13px;
}
.task-badge-link { text-decoration: none; }
.task-badge-link:hover { filter: brightness(0.92); }
</style>
