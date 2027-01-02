<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router'
import { MessageSquare, Paperclip, Plus, Send, Sparkles, Square } from 'lucide-vue-next'
import { ApiError } from '../../lib/api'
import { clientId } from '../../lib/clientId'
import { confirmAction } from '../../lib/confirmDialog'
import { fetchJarvisMessages, fetchJarvisTurnStatus, fetchJarvisWorkspaceCapabilities, jarvisChatErrorMessage, streamJarvisChat, type JarvisChatInput,
  type JarvisChatMessageDto, type JarvisChatTurnStatus, type JarvisSessionBinding } from '../../lib/jarvisApi'
import { savedChatTurnMessage, useSavedJarvisTurns } from '../../lib/jarvisChatRecovery'
import { useJarvisChatRoute } from '../../lib/jarvisChatRoute'
import { createSessionView, jarvisChatWorkspace, rebindChatTurn } from '../../lib/jarvisChatState'
import { useOpsResource } from '../../lib/operations'
import { formatDate, RawContent, useUiPreferences } from '../../shared-ui'
import { poolPath, poolTag, type Pool } from '../models/pool'
import { post, publicError, useDomainResource } from '../resource'
import '../domain.css'
import WorkflowDraftDialog from '../tasks/workflow/WorkflowDraftDialog.vue'

const route = useRoute()
const draftDialog = ref<InstanceType<typeof WorkflowDraftDialog>>()
const projectId = computed(() => typeof route.query.projectId === 'string' ? route.query.projectId : '')

interface Workspace { roles: { personaId: string; name: string }[]; sessions: JarvisSessionBinding[]; devices: { deviceId: string; name?: string }[]; canCreateRoles?: boolean }
const path = '/api/workspace-sessions'
const tag = 'workspace-sessions'
const { locale, t } = useUiPreferences()
const { data, error, loading, refresh } = useDomainResource<Workspace>(path, tag)
const { data: poolData } = useDomainResource<Pool>(poolPath, poolTag)
const capabilities = useOpsResource((signal) => fetchJarvisWorkspaceCapabilities({ signal }))
const turnStatusSupported = computed(() => capabilities.data.value?.turnStatus ?? (poolData.value?.managedBy === 'platform'))
const noModelConfigured = computed(() => {
  const pool = poolData.value
  if (!pool) return false
  if (pool.chatReady !== undefined) return !pool.chatReady
  return !pool.hasPrivateChat && !pool.entries.some((entry) => entry.track === 'api' && entry.enabled && entry.configured !== false)
})

const chat = jarvisChatWorkspace()
const { selectedSessionId, resolveSession, selectSession, sessionLink } = useJarvisChatRoute('/workspace', chat)
const chatRoute = computed(() => sessionLink('/workspace/chat'))
watch(data, (result) => {
  for (const session of result?.sessions ?? []) chat.rememberAvailableSession(session.sessionId)
}, { immediate: true })
const say = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
const readiness = computed(() => !poolData.value ? undefined : noModelConfigured.value
  ? say('对话暂不可用', 'Chat unavailable')
  : poolData.value.privateSelected ? say('个人模型就绪', 'Private model ready') : say('对话就绪', 'Chat ready'))
const historyBinding = ref<JarvisSessionBinding>()
const selected = computed(() => {
  const listed = data.value?.sessions.find((item) => item.sessionId === selectedSessionId.value)
  const loaded = historyBinding.value
  return loaded?.sessionId === selectedSessionId.value && (!listed || loaded.revision > listed.revision) ? loaded : listed
})
const form = ref<HTMLDialogElement>()
const formDialogOpen = ref(false)
const transcript = ref<HTMLElement>()
const createFor = ref<string>()
const name = ref('')
const busy = ref(false)
const historyLoading = ref(false)
const sending = ref(false)
const actionError = shallowRef<unknown>()
const actionNotice = ref('')
const chatError = shallowRef<unknown>()
const messages = shallowRef<JarvisChatMessageDto[]>([])
const question = ref('')
const liveQuestion = ref('')
const liveQuestionAt = ref(0)
const liveReply = ref('')
const liveReplyAt = ref(0)
const approvalNeeded = ref(false)
const pendingTurn = shallowRef<JarvisChatInput & { clientTurnId: string }>()
const pendingStatus = shallowRef<JarvisChatTurnStatus>()
const checkingTurn = ref(false)
watch(selected, (binding) => {
  const input = pendingTurn.value
  if (input && binding?.sessionId === input.sessionId) pendingTurn.value = rebindChatTurn(input, binding)
}, { flush: 'sync' })
let stream: AbortController | undefined
let historyRequest: AbortController | undefined
let turnRequest: AbortController | undefined
const savedTurns = useSavedJarvisTurns(chat, turnStatusSupported, (id) => {
  if (id === selectedSessionId.value) void loadHistory(id)
}, (turn) => pendingTurn.value?.clientTurnId === turn.clientTurnId || Boolean(chat.sessionViews.get(turn.sessionId)?.generation))
const savedSessionTurns = computed(() => turnStatusSupported.value
  ? savedTurns.turns.value.filter((turn) => turn.sessionId === selectedSessionId.value &&
    turn.clientTurnId !== pendingTurn.value?.clientTurnId)
  : [])

function roleLabel(role: string) {
  if (role === 'user') return t('tasks.sessionRoleUser')
  if (role === 'system') return t('tasks.sessionRoleSystem')
  return t('tasks.sessionRoleAssistant')
}

function displayedChatError(err: unknown) {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' && !(err instanceof Error)) {
    return err.message
  }
  return publicError(locale.value, err)
}

function scrollToLatest() {
  void nextTick(() => { transcript.value?.lastElementChild?.scrollIntoView({ block: 'nearest' }) })
}

async function loadHistory(id: string) {
  if (chat.signal.aborted) return false
  historyRequest?.abort()
  const request = new AbortController()
  historyRequest = request
  historyLoading.value = true
  try {
    const result = await fetchJarvisMessages(id, 60, { signal: request.signal })
    if (historyRequest !== request) return false
    if (result.session?.sessionId === id || result.messages.length) chat.rememberAvailableSession(id)
    else if (result.session === null && result.bindingRevision !== undefined) chat.forgetUnavailableSelection(id)
    if (result.session?.sessionId === id && result.personaId && result.bindingRevision !== undefined &&
        result.bindingRevision >= (historyBinding.value?.revision ?? 0)) {
      historyBinding.value = { sessionId: id, title: result.session.title, personaId: result.personaId,
        revision: result.bindingRevision, focusDeviceId: selected.value?.focusDeviceId ?? null }
    }
    messages.value = result.messages
    scrollToLatest()
    return true
  } catch (cause) {
    if (historyRequest === request && !request.signal.aborted) {
      if (cause instanceof ApiError && cause.status === 404) chat.forgetUnavailableSelection(id)
      chatError.value ??= cause
    }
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
  turnRequest?.abort()
  stream = undefined
  historyRequest = undefined
  turnRequest = undefined
  sending.value = false
  historyLoading.value = false
  messages.value = []
  historyBinding.value = undefined
  question.value = ''
  liveQuestion.value = ''
  liveQuestionAt.value = 0
  liveReply.value = ''
  liveReplyAt.value = 0
  chatError.value = undefined
  approvalNeeded.value = false
  pendingTurn.value = undefined
  pendingStatus.value = undefined
  checkingTurn.value = false
}
// Keep ordinary unsent drafts in the same identity-scoped, memory-only workspace
// as rich chat. Files and unresolved deliveries always stay with their original composer.
function textDraft(id: string) {
  const view = chat.sessionViews.get(id)
  return view?.files.length || view?.recovery || view?.generation ? undefined : view
}
function protectedComposer(id: string) {
  return chat.sessionViews.has(id) && !textDraft(id)
}
async function confirmSwitch() {
  if (chat.signal.aborted) return true
  if (!sending.value && !pendingTurn.value && !checkingTurn.value &&
    !(question.value && protectedComposer(selectedSessionId.value))) return true
  return confirmAction({
    title: say('离开当前会话？', 'Leave this conversation?'),
    message: sending.value || pendingTurn.value || checkingTurn.value
      ? say('发送结果尚未确认。离开会停止跟踪，请先核实状态，避免重复发送。',
        'Delivery is unconfirmed. Leaving stops tracking this turn. Check its status before sending again.')
      : say('完整对话中已有附件或待处理消息。离开会放弃当前输入。', 'Chat has an attachment or a pending turn. Leaving discards the text entered here.'),
    confirmText: say('离开', 'Leave'), cancelText: t('common.cancel'), danger: true,
  })
}
onBeforeRouteLeave(confirmSwitch)
onBeforeRouteUpdate((to, from) => resolveSession(to.query) === resolveSession(from.query) || confirmSwitch())
watch(selectedSessionId, (id) => {
  resetChat()
  chat.select(id)
  if (id) {
    question.value = textDraft(id)?.draft ?? ''
    void loadHistory(id)
  }
}, { immediate: true })
function rememberDraft(event: Event) {
  const value = (event.target as HTMLTextAreaElement).value
  const id = selectedSessionId.value
  if (!id || !selected.value || protectedComposer(id) || pendingTurn.value || sending.value) return
  if (!chat.sessionViews.has(id) && value) chat.sessionViews.set(id, createSessionView())
  const view = textDraft(id)
  if (view) view.draft = value
}
chat.signal.addEventListener('abort', resetChat, { once: true })
onScopeDispose(() => {
  chat.signal.removeEventListener('abort', resetChat)
  resetChat()
})

async function send() {
  const session = selected.value
  const text = question.value.trim()
  if (!session || !text || sending.value) return
  if (pendingTurn.value?.text === text) {
    await checkTurn()
    return
  }
  await runChat({ sessionId: session.sessionId, personaId: session.personaId, revision: session.revision,
    clientTurnId: clientId(), text })
}

async function checkTurn() {
  const input = pendingTurn.value
  if (!input || checkingTurn.value || sending.value) return
  const request = new AbortController()
  turnRequest = request
  checkingTurn.value = true
  try {
    const status = await fetchJarvisTurnStatus(input.sessionId, input.clientTurnId, { signal: request.signal })
    if (turnRequest !== request || pendingTurn.value?.clientTurnId !== input.clientTurnId) return
    if (status.clientTurnId !== input.clientTurnId) throw new Error('Turn status does not match the requested turn')
    pendingStatus.value = status
    if (status.state === 'complete') {
      savedTurns.finish(input.clientTurnId)
      chat.rememberAvailableSession(input.sessionId)
      pendingTurn.value = undefined
      chatError.value = undefined
      await loadHistory(input.sessionId)
    } else chatError.value = { message: status.retryable ? t('workspace.chatCanRetry') :
      jarvisChatErrorMessage(locale.value, status.errorCode ?? 'turn_inflight', t('workspace.chatStatusUnavailable')) }
  } catch (cause) {
    if (turnRequest === request) chatError.value = { message: t('workspace.chatStatusUnavailable') }
  } finally {
    if (turnRequest === request) {
      turnRequest = undefined
      checkingTurn.value = false
    }
  }
}

async function retryTurn() {
  const input = pendingTurn.value
  const binding = selected.value
  if (!input || binding?.sessionId !== input.sessionId || !pendingStatus.value?.retryable ||
      checkingTurn.value || sending.value || busy.value) return
  await runChat(rebindChatTurn(input, binding))
}

async function runChat(input: JarvisChatInput & { clientTurnId: string }) {
  const { text, sessionId, clientTurnId } = input
  if (chat.signal.aborted) return
  if (capabilities.data.value?.turnStatus !== false) {
    chat.trackTurn({ sessionId, clientTurnId, createdAt: Date.now() })
  }
  const controller = new AbortController()
  stream = controller
  sending.value = true
  // A disconnected stream can still have been accepted. Never copy a turn
  // awaiting a receipt into a second composer as a new unsent draft.
  const draft = textDraft(sessionId)
  if (draft?.draft.trim() === text) draft.draft = ''
  liveQuestion.value = ''
  liveReply.value = ''
  liveQuestionAt.value = 0
  liveReplyAt.value = 0
  chatError.value = undefined
  approvalNeeded.value = false
  let completed = false
  let succeeded = false
  pendingStatus.value = undefined
  try {
    await streamJarvisChat(input, {
      onAccepted() {
        if (stream !== controller || controller.signal.aborted) return
        if (question.value.trim() === text) question.value = ''
        liveQuestion.value = text
        liveQuestionAt.value = Date.now()
        scrollToLatest()
      },
      onEvent(event) {
        if (stream !== controller) return
        if (event.type === 'text_delta') {
          if (!liveReplyAt.value) liveReplyAt.value = Date.now()
          liveReply.value = (liveReply.value + event.delta).slice(0, 131_072)
        }
        if (event.type === 'approval_required') approvalNeeded.value = true
        if (event.type === 'turn_complete') {
          completed = true
          succeeded = event.result.status === 'completed'
          if (succeeded) {
            savedTurns.finish(clientTurnId)
            chat.rememberAvailableSession(sessionId)
          }
          liveReply.value = event.result.replyText || liveReply.value
          if (!liveReplyAt.value) liveReplyAt.value = Date.now()
          approvalNeeded.value ||= event.result.pendingApprovals.length > 0
          if (event.result.status === 'failed') {
            chatError.value = { code: 'request_failed', message: t('tasks.workspaceTurnFailed') }
          }
        }
        if (event.type === 'error') chatError.value = {
          message: jarvisChatErrorMessage(locale.value, event.code, event.message || publicError(locale.value, { code: event.code }))
        }
        scrollToLatest()
      },
    }, { signal: controller.signal })
    if (!controller.signal.aborted && !completed && !chatError.value) {
      chatError.value = { code: 'unconfirmed', message: t('tasks.workspaceMissingReceipt') }
    }
  } catch (cause) {
    if (stream === controller && !controller.signal.aborted) chatError.value = cause
  } finally {
    if (stream === controller) {
      if (succeeded) pendingTurn.value = undefined
      else if (turnStatusSupported.value) pendingTurn.value = input
      if (await loadHistory(sessionId) && stream === controller) {
        liveReply.value = ''
        liveQuestion.value = ''
        liveQuestionAt.value = 0
        liveReplyAt.value = 0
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
  formDialogOpen.value = true
  form.value?.showModal()
}

function closeFormDialog() {
  if (form.value?.open) form.value.close()
  formDialogOpen.value = false
  actionError.value = undefined
}

function onFormDialogClose() {
  formDialogOpen.value = false
  actionError.value = undefined
}

async function create() {
  if (busy.value || !name.value.trim()) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
  const prior = new Set(data.value?.sessions.map((item) => item.sessionId))
  try {
    const result = await post<Workspace>(path, createFor.value
      ? { action: 'session', personaId: createFor.value, title: name.value.trim() }
      : { action: 'role', name: name.value.trim() }, [tag])
    data.value = result
    if (createFor.value) {
      const created = result.sessions.find((item) => item.personaId === createFor.value && !prior.has(item.sessionId))
      if (created) selectSession(created.sessionId)
      actionNotice.value = t('tasks.workspaceSessionCreated')
    } else {
      actionNotice.value = t('tasks.workspaceRoleCreated')
    }
    closeFormDialog()
  } catch (cause) { actionError.value = cause }
  finally { busy.value = false }
}

async function focus(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  const session = selected.value
  if (!session || busy.value || sending.value) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
  try {
    const { sessionId, personaId, revision } = session
    data.value = await post<Workspace>(path, { action: 'focus', sessionId, personaId, revision, focusDeviceId: select.value || null }, [tag])
    actionNotice.value = t('tasks.workspaceFocusUpdated')
  } catch (cause) {
    select.value = session.focusDeviceId ?? ''
    actionError.value = cause
    refresh()
  } finally { busy.value = false }
}

async function changeRole(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  const session = selected.value
  if (!session || busy.value || sending.value || select.value === session.personaId) return
  busy.value = true
  actionError.value = undefined
  actionNotice.value = ''
  try {
    data.value = await post<Workspace>(path, {
      action: 'bind', sessionId: session.sessionId, personaId: select.value, revision: session.revision,
    }, [tag])
    actionNotice.value = locale.value === 'zh-CN' ? '会话人设已更新' : 'Session persona updated'
  } catch (cause) {
    select.value = session.personaId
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
        <RouterLink class="domain-button" :to="chatRoute">{{ t('shell.chatTools') }}</RouterLink>
        <button v-if="data && data.canCreateRoles !== false" type="button" class="domain-button" data-tone="brand" @click="newItem()"><Plus :size="15" />{{ t('shell.role') }}</button>
      </div>
    </header>
    <p v-if="actionNotice" class="domain-notice" role="status">{{ actionNotice }}</p>
    <p v-if="error || (actionError && !formDialogOpen)" class="domain-error" role="alert">{{ publicError(locale, actionError ?? error) }}</p>
    <div class="wb-split-pane workspace-split">
      <aside class="wb-split-sidebar">
        <div class="wb-split-sidebar-head">
          <div class="domain-row domain-split">
            <h2 class="wb-section-title">{{ t('workspace.roles') }}</h2>
            <button v-if="data && data.canCreateRoles !== false" type="button" class="wb-ghost-btn" data-tone="brand" @click="newItem()"><Plus :size="13" />{{ t('shell.role') }}</button>
          </div>
        </div>
        <div class="wb-split-sidebar-list">
          <p v-if="loading && !data" class="domain-muted workspace-side-note" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="!data?.roles.length" class="domain-empty">{{ t('common.empty') }}</p>
          <details v-for="role in data?.roles" :key="role.personaId" class="workspace-role-group" open>
            <summary class="workspace-role-summary">
              <span>{{ role.name }}</span>
              <span class="wb-tab-count">{{ data?.sessions.filter((item) => item.personaId === role.personaId).length ?? 0 }}</span>
            </summary>
            <div class="workspace-role-items">
              <button
                v-for="session in data?.sessions.filter((item) => item.personaId === role.personaId)"
                :key="session.sessionId"
                class="domain-list-item"
                type="button"
                :aria-pressed="selectedSessionId === session.sessionId"
                @click="selectSession(session.sessionId)"
              >
                <span class="domain-row domain-truncate"><MessageSquare :size="13" /><span class="domain-truncate">{{ session.title }}</span></span>
              </button>
              <button class="wb-ghost-btn workspace-new-session" type="button" @click="newItem(role.personaId)"><Plus :size="13" />{{ t('shell.newSession') }}</button>
            </div>
          </details>
        </div>
      </aside>

      <article class="wb-split-main workspace-chat">
        <div v-if="!selected" class="wb-split-main-body workspace-empty-pane">
          <p class="domain-empty">{{ t('shell.start') }}</p>
        </div>
        <template v-else>
          <header class="wb-split-main-head">
            <div class="workspace-chat-heading">
              <h2 class="domain-truncate workspace-chat-title">{{ selected.title }}</h2>
              <span v-if="readiness" class="domain-badge" data-testid="workspace-readiness"
                :data-tone="noModelConfigured ? 'warn' : 'ok'">{{ readiness }}</span>
            </div>
            <div class="domain-actions workspace-chat-controls">
              <label v-if="data?.canCreateRoles !== undefined" class="workspace-inline-select">
                <span class="domain-muted">{{ t('shell.role') }}</span>
                <select class="domain-input" :disabled="busy || sending" :value="selected.personaId" @change="changeRole">
                  <option v-for="role in data.roles" :key="role.personaId" :value="role.personaId">{{ role.name }}</option>
                </select>
              </label>
              <label class="workspace-inline-select">
                <span class="domain-muted">{{ t('shell.focus') }}</span>
                <select class="domain-input" :disabled="busy || sending" :value="selected.focusDeviceId ?? ''" @change="focus">
                  <option value="">{{ t('shell.noFocus') }}</option>
                  <option v-for="device in data?.devices" :key="device.deviceId" :value="device.deviceId">{{ device.name || device.deviceId }}</option>
                </select>
              </label>
            </div>
          </header>

          <div ref="transcript" class="wb-split-main-body workspace-transcript" role="log" :aria-label="selected.title">
            <p v-if="chatError" class="domain-error" role="alert">{{ displayedChatError(chatError) }}</p>
            <p v-if="historyLoading && !messages.length" class="domain-muted" role="status">{{ t('common.loading') }}</p>
            <p v-else-if="!messages.length && !liveQuestion" class="domain-empty">{{ t('workspace.emptyChat') }}</p>
            <div v-for="message in messages" :key="message.id" class="chat-bubble" :data-side="message.role">
              <div class="bubble-meta">
                <strong>{{ roleLabel(message.role) }}</strong>
                <time v-if="message.createdAt" class="domain-muted">{{ formatDate(locale, message.createdAt) }}</time>
              </div>
              <RawContent :text="message.text" />
            </div>
            <div v-if="liveQuestion" class="chat-bubble" data-side="user">
              <div class="bubble-meta">
                <strong>{{ t('tasks.sessionRoleUser') }}</strong>
                <time v-if="liveQuestionAt" class="domain-muted">{{ formatDate(locale, liveQuestionAt) }}</time>
              </div>
              <RawContent :text="liveQuestion" />
            </div>
            <div v-if="liveReply" class="chat-bubble">
              <div class="bubble-meta">
                <strong>{{ t('tasks.sessionRoleAssistant') }}</strong>
                <time v-if="liveReplyAt" class="domain-muted">{{ formatDate(locale, liveReplyAt) }}</time>
              </div>
              <RawContent :text="liveReply" />
            </div>
            <p v-else-if="sending" class="domain-muted">{{ t('common.loading') }}</p>
          </div>

          <footer class="wb-split-main-foot">
            <RouterLink v-if="approvalNeeded" class="domain-button" :to="{ path: '/tasks', query: { view: 'approvals', sessionId: selected.sessionId, personaId: selected.personaId } }">{{ t('workspace.review') }}</RouterLink>
            <div v-if="noModelConfigured" class="model-warning" role="status">
              <span>{{ t(poolData?.managedBy === 'platform' ? poolData.privateSelected ? 'models.privateChatUnavailable' : 'models.chatUnavailable' : 'tasks.workspaceNoModel') }}</span>
              <RouterLink class="domain-button" data-tone="brand" to="/models">{{ t('tasks.workspaceGoModels') }}</RouterLink>
            </div>
            <div v-for="turn in savedSessionTurns" :key="turn.clientTurnId" class="domain-actions">
              <button class="domain-button" type="button" :disabled="turn.checking || sending" @click="savedTurns.check(turn)">{{ t('workspace.chatCheckStatus') }}</button>
              <span role="status">{{ savedChatTurnMessage(turn, locale) }}</span>
            </div>
            <div v-if="pendingTurn && !sending" class="domain-actions">
              <button class="domain-button" type="button" :disabled="checkingTurn" @click="checkTurn">{{ t('workspace.chatCheckStatus') }}</button>
              <button v-if="pendingStatus?.retryable" class="domain-button" type="button" :disabled="checkingTurn || busy" @click="retryTurn">{{ t('workspace.chatRetryTurn') }}</button>
            </div>
            <form class="workspace-composer domain-stack" @submit.prevent="send">
              <textarea v-model="question" class="workspace-composer-input" :placeholder="t('shell.prompt')" :aria-label="t('shell.prompt')"
                :disabled="sending" maxlength="16000" required @input="rememberDraft" />
              <div class="workspace-composer-bar">
                <div class="domain-actions">
                  <RouterLink class="wb-ghost-btn" data-testid="workspace-attachments" :to="chatRoute">
                    <Paperclip :size="14" />{{ say('添加附件', 'Attach files') }}
                  </RouterLink>
                  <button type="button" class="wb-ghost-btn" @click="draftDialog?.open(question, projectId)">
                    <Sparkles :size="13" />{{ say('工作流草稿', 'Workflow draft') }}
                  </button>
                </div>
                <div class="domain-actions">
                  <button v-if="sending" class="domain-button" type="button" @click="stream?.abort()"><Square :size="13" />{{ t('shell.stop') }}</button>
                  <button v-else class="domain-button" data-tone="brand" type="submit" :disabled="busy || !question.trim()"><Send :size="13" />{{ t('shell.send') }}</button>
                </div>
              </div>
            </form>
          </footer>
        </template>
      </article>
    </div>
    <WorkflowDraftDialog ref="draftDialog" />
    <dialog ref="form" class="domain-dialog workspace-dialog" :aria-label="t(createFor ? 'shell.newSession' : 'shell.role')" @close="onFormDialogClose" @cancel="onFormDialogClose">
      <form class="domain-section" @submit.prevent="create">
        <h2>{{ t(createFor ? 'shell.newSession' : 'shell.role') }}</h2>
        <p v-if="actionError" class="domain-error" role="alert">{{ publicError(locale, actionError) }}</p>
        <label class="domain-field">{{ t(createFor ? 'shell.sessionName' : 'shell.roleName') }}<input v-model.trim="name" class="domain-input" :maxlength="createFor ? 96 : 64" required /></label>
        <div class="domain-actions"><button type="submit" class="domain-button" data-tone="brand" :disabled="busy">{{ t('common.save') }}</button><button type="button" class="domain-button" @click="closeFormDialog">{{ t('common.cancel') }}</button></div>
      </form>
    </dialog>
  </section>
</template>

<style scoped>
.workspace-split { height: calc(100dvh - var(--topbar-h, 46px) - 132px); min-height: 520px; }
.workspace-side-note { padding: 8px; }
.workspace-role-group { display: grid; gap: 2px; padding: 2px 0; }
.workspace-role-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 8px;
  border-radius: var(--sh-radius-sm);
  font-size: 12px;
  font-weight: 620;
  color: var(--sh-text-3);
  cursor: pointer;
  list-style: none;
}
.workspace-role-summary:hover { background: var(--sh-subtle); color: var(--sh-text); }
.workspace-role-items { display: grid; gap: 2px; padding-top: 2px; }
.workspace-new-session { justify-self: start; margin-top: 2px; }
.workspace-empty-pane { place-content: center; }
.workspace-chat-title { font-size: 14.5px; font-weight: 650; }
.workspace-chat-heading { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; min-width:0; max-width:100%; }
.workspace-chat-title, .workspace-chat-controls { min-width:0; max-width:100%; }
.workspace-chat-controls { gap: 10px; }
.workspace-inline-select { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; }
.workspace-inline-select select { width: auto; min-width: 110px; padding: 4px 8px; font-size: 12.5px; }
.workspace-transcript { align-content: start; }
.chat-bubble { display: grid; gap: 5px; max-width: min(86%, 760px); border-radius: 10px; background: var(--sh-subtle); padding: 10px 13px; }
.chat-bubble[data-side='user'] { background: var(--sh-brand-soft); justify-self: end; }
.bubble-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--sh-text-3); }
.workspace-composer {
  display: grid;
  gap: 0;
  border: 1px solid var(--sh-border-strong);
  border-radius: var(--sh-radius-md);
  background: var(--sh-card);
  overflow: hidden;
}
.workspace-composer:focus-within { border-color: var(--sh-brand); box-shadow: 0 0 0 2px var(--sh-brand-soft); }
.workspace-composer-input {
  width: 100%;
  min-height: 68px;
  max-height: 180px;
  padding: 10px 12px 6px;
  border: 0;
  background: transparent;
  color: var(--sh-text);
  font: inherit;
  font-size: 13.5px;
  resize: vertical;
  outline: none;
}
.workspace-composer-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-top: 1px solid var(--sh-border);
  background: var(--sh-subtle);
}
.model-warning {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: var(--sh-radius-control);
  color: var(--sh-warn);
  background: var(--sh-warn-soft);
  font-size: 12.5px;
}
.workspace-dialog { width: min(430px, calc(100vw - 32px)); }
@media (max-width: 768px) {
  .workspace-split { height: auto; min-height: 0; }
  .workspace-inline-select { flex-wrap:wrap; max-width:100%; }
  .workspace-inline-select select { max-width:100%; }
  .workspace-composer-bar { padding: 6px; }
  .workspace-composer-bar .domain-actions:last-child { margin-inline-start: auto; }
}
</style>
