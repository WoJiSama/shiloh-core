<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useRoute } from 'vue-router'
import { MessageSquare, Plus, Send, Sparkles, Square } from 'lucide-vue-next'
import { fetchJarvisMessages, streamJarvisChat, type JarvisChatMessageDto } from '../../lib/jarvisApi'
import { RawContent, useUiPreferences } from '../../shared-ui'
import { post, publicError, useDomainResource } from '../resource'
import '../domain.css'
import WorkflowDraftDialog from '../tasks/workflow/WorkflowDraftDialog.vue'
const route = useRoute()
const draftDialog = ref<InstanceType<typeof WorkflowDraftDialog>>()
const projectId = computed(() => typeof route.query.projectId === 'string' ? route.query.projectId : '')

interface Session { sessionId: string; personaId: string; title: string; focusDeviceId: string | null; revision: number }
interface Workspace { roles: { personaId: string; name: string }[]; sessions: Session[]; devices: { deviceId: string }[] }
const path = '/api/workspace-sessions'
const tag = 'workspace-sessions'
const { locale, t } = useUiPreferences()
const { data, error, loading, refresh } = useDomainResource<Workspace>(path, tag)
const selectedSessionId = ref('')
const selected = computed(() => data.value?.sessions.find((item) => item.sessionId === selectedSessionId.value))
const form = ref<HTMLDialogElement>()
const transcript = ref<HTMLElement>()
const createFor = ref<string>()
const name = ref('')
const busy = ref(false)
const historyLoading = ref(false)
const sending = ref(false)
const actionError = shallowRef<unknown>()
const chatError = shallowRef<unknown>()
const messages = shallowRef<JarvisChatMessageDto[]>([])
const question = ref('')
const liveQuestion = ref('')
const liveReply = ref('')
const approvalNeeded = ref(false)
let stream: AbortController | undefined
let historyRequest: AbortController | undefined

function scrollToLatest() {
  void nextTick(() => { transcript.value?.lastElementChild?.scrollIntoView({ block: 'nearest' }) })
}

async function loadHistory(session: Session) {
  historyRequest?.abort()
  const request = new AbortController()
  historyRequest = request
  historyLoading.value = true
  try {
    const { messages: history } = await fetchJarvisMessages(session.sessionId, 60, { personaId: session.personaId, signal: request.signal })
    if (historyRequest !== request) return false
    messages.value = history
    scrollToLatest()
    return true
  } catch (cause) {
    if (historyRequest === request && !request.signal.aborted) chatError.value ??= cause
    return false
  } finally {
    if (historyRequest === request) {
      historyRequest = undefined
      historyLoading.value = false
    }
  }
}

function resetChat() {
  stream?.abort()
  historyRequest?.abort()
  stream = undefined
  historyRequest = undefined
  sending.value = false
  historyLoading.value = false
  messages.value = []
  question.value = ''
  liveQuestion.value = ''
  liveReply.value = ''
  chatError.value = undefined
  approvalNeeded.value = false
}
watch(selectedSessionId, () => {
  resetChat()
  if (selected.value) void loadHistory(selected.value)
})
onScopeDispose(resetChat)

async function send() {
  const session = selected.value
  const text = question.value.trim()
  if (!session || !text || sending.value) return
  const controller = new AbortController()
  stream = controller
  sending.value = true
  liveQuestion.value = ''
  liveReply.value = ''
  chatError.value = undefined
  approvalNeeded.value = false
  let completed = false
  try {
    await streamJarvisChat({ sessionId: session.sessionId, personaId: session.personaId, revision: session.revision, clientTurnId: crypto.randomUUID(), text }, {
      onAccepted() {
        if (stream !== controller || controller.signal.aborted) return
        question.value = ''
        liveQuestion.value = text
        scrollToLatest()
      },
      onEvent(event) {
        if (stream !== controller) return
        if (event.type === 'text_delta') liveReply.value = (liveReply.value + event.delta).slice(0, 131_072)
        if (event.type === 'approval_required') approvalNeeded.value = true
        if (event.type === 'turn_complete') {
          completed = true
          liveReply.value = event.result.replyText || liveReply.value
          approvalNeeded.value ||= event.result.pendingApprovals.length > 0
          if (event.result.status === 'failed') chatError.value = new Error('Turn failed')
        }
        if (event.type === 'error') chatError.value = { code: event.code }
        scrollToLatest()
      },
    }, { signal: controller.signal })
    if (!controller.signal.aborted && !completed && !chatError.value) chatError.value = new Error('Missing turn receipt')
  } catch (cause) {
    if (stream === controller && !controller.signal.aborted) chatError.value = cause
  } finally {
    if (stream === controller) {
      if (await loadHistory(session) && stream === controller) {
        liveReply.value = ''
        liveQuestion.value = ''
      }
      if (stream === controller) {
        stream = undefined
        sending.value = false
      }
    }
  }
}

function newItem(personaId?: string) {
  createFor.value = personaId
  name.value = ''
  actionError.value = undefined
  form.value?.showModal()
}

async function create() {
  if (busy.value || !name.value.trim()) return
  busy.value = true
  actionError.value = undefined
  const prior = new Set(data.value?.sessions.map((item) => item.sessionId))
  try {
    const result = await post<Workspace>(path, createFor.value
      ? { action: 'session', personaId: createFor.value, title: name.value.trim() }
      : { action: 'role', name: name.value.trim() }, [tag])
    data.value = result
    if (createFor.value) {
      const created = result.sessions.find((item) => item.personaId === createFor.value && !prior.has(item.sessionId))
      if (created) selectedSessionId.value = created.sessionId
    }
    form.value?.close()
  } catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

async function focus(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  const session = selected.value
  if (!session || busy.value || sending.value) return
  busy.value = true
  actionError.value = undefined
  try {
    const { sessionId, personaId, revision } = session
    data.value = await post<Workspace>(path, { action: 'focus', sessionId, personaId, revision, focusDeviceId: select.value || null }, [tag])
  } catch (cause) {
    select.value = session.focusDeviceId ?? ''
    actionError.value = cause
    refresh()
  } finally { busy.value = false }
}
</script>

<template>
  <section class="domain">
    <header class="domain-header">
      <div><h1>{{ t('nav.workspace') }}</h1><p>{{ t('workspace.description') }}</p></div>
      <div class="domain-actions">
        <RouterLink v-if="projectId" class="domain-badge" to="/projects">{{ projectId }}</RouterLink>
        <button type="button" class="domain-button" data-testid="workbench-workflow-draft" @click="draftDialog?.open(question, projectId)"><Sparkles :size="15" />{{ locale === 'zh-CN' ? '生成工作流草稿' : 'Generate workflow draft' }}</button>
        <RouterLink class="domain-button" to="/workspace/chat">{{ t('shell.chatTools') }}</RouterLink>
        <button v-if="data" type="button" class="domain-button" data-tone="brand" @click="newItem()"><Plus :size="15" />{{ t('shell.role') }}</button>
      </div>
    </header>
    <p v-if="error || (actionError && !form?.open)" class="domain-error" role="alert">{{ publicError(locale, actionError ?? error) }}</p>
    <div class="domain-columns">
      <aside class="sh-card domain-section">
        <h2>{{ t('workspace.roles') }}</h2>
        <p v-if="loading && !data" class="domain-muted" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="!data?.roles.length" class="domain-empty">{{ t('common.empty') }}</p>
        <details v-for="role in data?.roles" :key="role.personaId" class="domain-details" open>
          <summary>{{ role.name }}</summary>
          <div class="domain-stack role-content">
            <button v-for="session in data?.sessions.filter((item) => item.personaId === role.personaId)" :key="session.sessionId"
              class="domain-list-item" type="button" :aria-pressed="selectedSessionId === session.sessionId" @click="selectedSessionId = session.sessionId">
              <span class="domain-row domain-wrap"><MessageSquare :size="14" />{{ session.title }}</span>
            </button>
            <button class="domain-button" type="button" @click="newItem(role.personaId)"><Plus :size="14" />{{ t('shell.newSession') }}</button>
          </div>
        </details>
      </aside>
      <article class="sh-card domain-section workspace-chat">
        <p v-if="!selected" class="domain-empty">{{ t('shell.start') }}</p>
        <template v-else>
          <header class="domain-header">
            <h2 class="domain-wrap">{{ selected.title }}</h2>
            <label class="domain-field">{{ t('shell.focus') }}
              <select class="domain-input" :disabled="busy || sending" :value="selected.focusDeviceId ?? ''" @change="focus">
                <option value="">{{ t('shell.noFocus') }}</option>
                <option v-for="device in data?.devices" :key="device.deviceId" :value="device.deviceId">{{ device.deviceId }}</option>
              </select>
            </label>
          </header>
          <p v-if="chatError" class="domain-error" role="alert">{{ publicError(locale, chatError) }}</p>
          <div ref="transcript" class="domain-stack workspace-transcript" role="log" :aria-label="selected.title">
            <p v-if="historyLoading && !messages.length" class="domain-muted" role="status">{{ t('common.loading') }}</p>
            <p v-else-if="!messages.length && !liveQuestion" class="domain-empty">{{ t('workspace.emptyChat') }}</p>
            <div v-for="message in messages" :key="message.id" class="chat-bubble" :data-side="message.role"><RawContent :text="message.text" /></div>
            <div v-if="liveQuestion" class="chat-bubble" data-side="user"><RawContent :text="liveQuestion" /></div>
            <div v-if="liveReply" class="chat-bubble"><RawContent :text="liveReply" /></div>
            <p v-else-if="sending" class="domain-muted">{{ t('common.loading') }}</p>
          </div>
          <RouterLink v-if="approvalNeeded" class="domain-button" :to="{ path: '/tasks', query: { view: 'approvals', sessionId: selected.sessionId, personaId: selected.personaId } }">{{ t('workspace.review') }}</RouterLink>
          <form class="domain-stack" @submit.prevent="send">
            <textarea v-model="question" class="domain-input" :placeholder="t('shell.prompt')" :aria-label="t('shell.prompt')" :disabled="sending" maxlength="16000" required />
            <div class="domain-actions">
              <button v-if="sending" class="domain-button" type="button" @click="stream?.abort()"><Square :size="14" />{{ t('shell.stop') }}</button>
              <button v-else class="domain-button" data-tone="brand" type="submit" :disabled="busy || !question.trim()"><Send :size="14" />{{ t('shell.send') }}</button>
            </div>
          </form>
        </template>
      </article>
    </div>
    <WorkflowDraftDialog ref="draftDialog" />
    <dialog ref="form" class="sh-card workspace-dialog" :aria-label="t(createFor ? 'shell.newSession' : 'shell.role')">
      <form class="domain-section" @submit.prevent="create">
        <h2>{{ t(createFor ? 'shell.newSession' : 'shell.role') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <label class="domain-field">{{ t(createFor ? 'shell.sessionName' : 'shell.roleName') }}<input v-model.trim="name" class="domain-input" :maxlength="createFor ? 96 : 64" required /></label>
        <div class="domain-actions"><button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button><button type="button" class="domain-button" @click="form?.close()">{{ t('common.cancel') }}</button></div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.role-content { padding-top: 8px; }
.workspace-chat { min-height: min(560px, 72dvh); }
.workspace-transcript { min-height: 140px; max-height: 55dvh; overflow-y: auto; }
.chat-bubble { max-width: min(92%, 700px); border-radius: 10px; background: var(--sh-subtle); padding: 10px 12px; }
.chat-bubble[data-side='user'] { background: var(--sh-brand-soft); justify-self: end; }
.workspace-dialog { width: min(430px, calc(100vw - 32px)); padding: 0; color: var(--sh-text); }
.workspace-dialog::backdrop { background: rgb(15 23 42 / 55%); }
</style>
