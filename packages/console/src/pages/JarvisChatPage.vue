<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  shallowRef,
  watch
} from 'vue'
import {
  NAlert,
  NBadge,
  NButton,
  NDrawer,
  NDrawerContent,
  NEmpty,
  NInput,
  NPopconfirm,
  NSelect,
  NSpin,
  NTabs,
  NTabPane,
  NTag,
  useMessage
} from 'naive-ui'
import {
  Activity,
  Copy,
  File,
  HelpCircle,
  Image,
  MessageSquare,
  Mic,
  MonitorSmartphone,
  PanelLeft,
  Paperclip,
  Pencil,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  X
} from 'lucide-vue-next'
import { RouterLink, routeLocationKey } from 'vue-router'
import { WEB_CHAT_TITLE_LIMIT } from '../../../plugin-sdk/contracts/jarvisWeb'
import {
  inspectWebChatAttachment,
  readStandardWebChatAttachment,
  standardWebChatAttachmentFormat,
  WEB_CHAT_FILE_ACCEPT,
  WEB_CHAT_MAX_ATTACHMENTS,
  WEB_CHAT_MAX_FILE_BYTES,
  WEB_CHAT_MAX_MESSAGE_CHARS,
  WEB_CHAT_MAX_REQUEST_BYTES,
  WEB_CHAT_MAX_TEXT_BYTES,
  WEB_CHAT_MAX_TEXT_CHARS,
  webChatAttachmentKind,
  webChatRequestSize
} from '../../../plugin-sdk/contracts/jarvisWebAttachments'
import JarvisVoiceBar from '../components/JarvisVoiceBar.vue'
import HesperaMark from '../components/HesperaMark.vue'
import PlatformToolDialog from '../components/PlatformToolDialog.vue'
import { ApiError } from '../lib/api'
import { clientId } from '../lib/clientId'
import { copyText as copyToClipboard } from '../lib/copyText'
import { errorText, useOpsResource } from '../lib/operations'
import { useUiPreferences } from '../shared-ui'
import {
  approveJarvisAction,
  bindJarvisSession,
  fetchJarvisApprovals,
  fetchJarvisEvents,
  fetchJarvisMessages,
  fetchJarvisSessions,
  fetchJarvisTurnStatus,
  fetchJarvisWorkspaceCapabilities,
  jarvisChatErrorMessage,
  rejectJarvisAction,
  renameJarvisSession,
  streamJarvisChat,
  streamJarvisMessages,
  type JarvisApprovalItem,
  type JarvisChatAttachment,
  type JarvisChatAttachmentDto,
  type JarvisChatMessageDto,
  type JarvisEvent,
  type JarvisSessionSummary,
  type JarvisSseFrame
} from '../lib/jarvisApi'
import {
  appendLiveMessages,
  defaultSession,
  jarvisChatWorkspace,
  mergeTimeline,
  rebindChatTurn,
  type ApprovalAction,
  type ApprovalDecision,
  type ApprovalPreview,
  type AssistantMessage,
  type AssistantTurn,
  type DraftAttachment,
  type SessionView,
  type TimelineMessage,
  type TurnRecovery
} from '../lib/jarvisChatState'
import { savedChatTurnMessage, useSavedJarvisTurns } from '../lib/jarvisChatRecovery'
import { useJarvisChatRoute } from '../lib/jarvisChatRoute'
import { validChatSessionId } from '../lib/jarvisChatStorage'
import { parseMarkdownBlocks } from '../lib/jarvisMarkdown'
import {
  fetchJarvisPersonas,
  fetchJarvisSettings,
  saveJarvisSettings,
  streamJarvisLiveEvents,
  type JarvisLiveStreamEvent,
  type JarvisSettingsSnapshot,
  type VoiceSessionEvent
} from '../lib/preferencesApi'

type DrawerTab = 'approvals' | 'verification' | 'events'
type ApprovalQueueItem = Pick<JarvisApprovalItem, 'id' | 'title' | 'status' | 'riskTier'> & {
  createdAt?: number
  summary?: string
}
type EventListItem = Pick<
  JarvisEvent,
  'id' | 'category' | 'severity' | 'title' | 'summary' | 'source' | 'occurredAt'
>

interface VoiceTimeline {
  transcript: string
  interrupted: boolean
  personaName: string
  messages?: {
    user: TimelineMessage
    assistant: AssistantMessage
    applyFrame: (frame: JarvisSseFrame) => void
    flushDeltas: () => void
  }
}

const maxMessageLength = WEB_CHAT_MAX_MESSAGE_CHARS
const historyPageSize = 100
const syncInterval = 5000
const reconciliationInterval = 30000
const minReconnectDelay = 2000
const maxReconnectDelay = 30000
const eventLimit = 50
const { locale } = useUiPreferences()
const isEn = computed(() => locale.value === 'en-US')
const tr = (zh: string, en: string) => (isEn.value ? en : zh)
const prompts = computed(() => [tr('帮我整理一份待办清单', 'Help me organize a to-do list'),
  tr('帮我总结一段文字', 'Help me summarize a passage')])
const toolStatuses = computed(() => ({
  running: { label: tr('运行中', 'Running'), type: 'info' },
  succeeded: { label: tr('已完成', 'Completed'), type: 'success' },
  failed: { label: tr('失败', 'Failed'), type: 'error' },
  unknown: { label: tr('未知', 'Unknown'), type: 'warning' }
}) as const)
const riskTiers = computed(() => ({
  L0_READ: { label: tr('只读', 'Read-only'), type: 'success' },
  L1_SAFE_WRITE: { label: tr('可修改', 'Write'), type: 'info' },
  L2_CONFIRM_REQUIRED: { label: tr('需确认', 'Confirm'), type: 'warning' }
}) as const)
const approvalStatuses = computed(() => ({
  pending: tr('待执行', 'Pending'),
  awaiting_approval: tr('待批准', 'Awaiting approval'),
  claimed: tr('准备执行', 'Preparing'),
  executing: tr('执行中', 'Executing'),
  completed: tr('已完成', 'Completed'),
  failed: tr('失败', 'Failed'),
  unknown: tr('结果未知', 'Unknown'),
  cancelled: tr('已拒绝', 'Declined'),
  executed: tr('已执行', 'Executed')
}) as const)
const eventTypes = { info: 'info', warn: 'warning', critical: 'error' } as const
const eventSeverityLabels = computed(() => ({
  info: tr('信息', 'Info'),
  warn: tr('提醒', 'Warning'),
  critical: tr('重要', 'Critical')
}) as const)
const timeFormat = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
}))
const attachmentKeys = new WeakMap<DraftAttachment, string>()
function fileKey(item: DraftAttachment) {
  let key = attachmentKeys.get(item)
  if (!key) {
    key = clientId()
    attachmentKeys.set(item, key)
  }
  return key
}

const toast = useMessage()
const route = inject(routeLocationKey, undefined)
const chat = jarvisChatWorkspace()
const {
  activeSessionId,
  sessionViews,
  knownSessions,
  decisions,
  streamedApprovals,
  streamRendering,
  select
} = chat
const { selectedSessionId, selectSession: selectOnRoute, sessionLink } = useJarvisChatRoute('/workspace/chat', chat)
select(selectedSessionId.value)
const search = ref('')
const searchQuery = computed(() => search.value.trim() || undefined)
const sessions = useOpsResource(
  (signal) => fetchJarvisSessions({ signal, q: searchQuery.value }),
  30000
)
const moreSessions = shallowRef<JarvisSessionSummary[]>([])
const cursorOverride = ref<string | null>()
const sessionCursor = computed(() =>
  cursorOverride.value === undefined ? sessions.data.value?.nextCursor : cursorOverride.value
)
const loadingSessions = ref(false)
const listError = ref('')
let listRequest: AbortController | undefined
const editingTitle = ref(false)
const titleInput = ref('')
const renaming = ref(false)
const titleError = ref('')

watch(sessions.data, (page) => {
  if (page) for (const item of page.sessions) rememberSession(item)
})

const approvals = useOpsResource((signal) => fetchJarvisApprovals(true, { signal }))
const events = useOpsResource((signal) => fetchJarvisEvents(eventLimit, { signal }))
const settings = useOpsResource((signal) => fetchJarvisSettings({ signal }))
const catalog = useOpsResource((signal) => fetchJarvisPersonas({ signal }))
const capabilities = useOpsResource((signal) => fetchJarvisWorkspaceCapabilities({ signal }))
const turnStatusSupported = computed(() => capabilities.data.value?.turnStatus === true)
const savedTurns = useSavedJarvisTurns(chat, turnStatusSupported, (id) => { void loadHistory(id) }, (turn) => {
  const view = sessionViews.get(turn.sessionId)
  return Boolean(view?.generation || view?.recovery?.input.clientTurnId === turn.clientTurnId)
})
const standardAttachments = computed(() => capabilities.data.value?.attachmentProfile === 'standard')
const toolDialog = ref<InstanceType<typeof PlatformToolDialog>>()
const toolSuggestions = computed(() => ([
  { id: 'tools.search', label: tr('搜索网页', 'Search the web') },
  { id: 'tools.images.generation', label: tr('生成图片', 'Generate an image') },
  { id: 'tools.images.edit', label: tr('编辑图片', 'Edit an image') },
] as const).filter(tool => capabilities.data.value?.builtInTools?.includes(tool.id)))
const personaSettings = shallowRef<JarvisSettingsSnapshot>()
const sessionBindings = reactive(new Map<string, { personaId: string; revision: number }>())
const savingPersona = ref(false)
const personaNames = computed(
  () => new Map(catalog.data.value?.personas.map(({ id, name }) => [id, name]))
)
const globalPersonaId = computed(
  () => personaSettings.value?.personaBindings?.defaultPersonaId || 'default'
)
const globalPersonaName = computed(() => {
  const id = globalPersonaId.value
  if (catalog.data.value?.available) {
    return personaNames.value.get(id) ?? personaNames.value.get('default') ?? 'Hespera'
  }
  return id === 'default' ? 'Hespera' : id
})
const personaOptions = computed(() => [
  ...(sessionBindings.size ? [] : [{ value: '', label: isEn.value ? `Follow global default (${globalPersonaName.value})` : `跟随全局默认（${globalPersonaName.value}）` }]),
  ...Array.from(personaNames.value, ([value, label]) => ({ value, label }))
])

watch(settings.data, (snapshot) => {
  if (snapshot && snapshot.version >= (personaSettings.value?.version ?? 0)) {
    personaSettings.value = snapshot
  }
})

function sessionLabel(id: string) {
  return knownSessions.get(id)?.title || sessionViews.get(id)?.title ||
    (id === defaultSession ? tr('默认会话', 'Default chat') : tr('新会话', 'New chat'))
}

const sessionTitle = computed(() => sessionLabel(activeSessionId.value))
const selectedPersonaId = computed(() => sessionPersonaId(activeSessionId.value))
const session = computed(() => sessionViews.get(activeSessionId.value)!)
const savedSessionTurns = computed(() => turnStatusSupported.value
  ? savedTurns.turns.value.filter((turn) => turn.sessionId === activeSessionId.value &&
    turn.clientTurnId !== session.value.recovery?.input.clientTurnId)
  : [])
const stream = computed(() => session.value.generation)
const timeline = computed(() => mergeTimeline(session.value))
const unreadDefaultReminders = computed(() =>
  activeSessionId.value === defaultSession ? 0 : sessionViews.get(defaultSession)?.unreadReminders ?? 0
)
const activeGenerations = computed(() =>
  Array.from(sessionViews, ([id, view]) => ({ id, view })).filter(
    ({ id, view }) => id !== activeSessionId.value && view.generation
  )
)
const sessionList = computed(() => {
  const ids = new Set(
    [...moreSessions.value, ...(sessions.data.value?.sessions ?? [])].map((item) => item.sessionId)
  )
  if (!searchQuery.value) {
    ids.add(defaultSession)
    for (const id of sessionViews.keys()) ids.add(id)
    if (turnStatusSupported.value) for (const turn of savedTurns.turns.value) ids.add(turn.sessionId)
  } else {
    const query = searchQuery.value.toLocaleLowerCase()
    for (const id of sessionViews.keys()) {
      if (!knownSessions.has(id) && sessionLabel(id).toLocaleLowerCase().includes(query)) ids.add(id)
    }
  }
  return Array.from(ids, (id) => ({
    id,
    title: sessionLabel(id),
    preview: knownSessions.get(id)?.preview || undefined,
    lastSeq: knownSessions.get(id)?.lastSeq,
    generating: Boolean(sessionViews.get(id)?.generation),
    updatedAt: Math.max(
      knownSessions.get(id)?.updatedAt ?? 0,
      sessionViews.get(id)?.live.at(-1)?.createdAt ?? 0
    )
  })).sort((a, b) => {
    if (a.id === defaultSession) return -1
    if (b.id === defaultSession) return 1
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
})
const compactViewport = window.matchMedia('(max-width: 768px)')
const sessionsExpanded = ref(!compactViewport.matches)
const voiceOpen = ref(false)
const historyRequests = new Map<string, { queued: boolean }>()
let visibleRequests: AbortController | undefined
let messageRequests: AbortController | undefined
let messageStreamHealthy = false
let eventStreamHealthy = false
let lastMessageSync = 0
let lastEventSync = 0
let messageReconnect: ReturnType<typeof setTimeout> | undefined
let eventsReconnect: ReturnType<typeof setTimeout> | undefined
let messageReconnectDelay = minReconnectDelay
let eventsReconnectDelay = minReconnectDelay
let authBlocked = false
let syncTimer: ReturnType<typeof setInterval> | undefined
const composer = ref<InstanceType<typeof NInput> | null>(null)
const attachmentInput = ref<HTMLInputElement | null>(null)
const timelineElement = ref<HTMLElement | null>(null)
let voiceTimeline: VoiceTimeline | undefined
const voiceListeners = computed(() => {
  const id = activeSessionId.value
  return {
    'voice-event': (event: VoiceSessionEvent) => applyVoiceEvent(id, event),
    'turn-finished': () => finishVoiceTimeline(id)
  }
})
let followTimeline = true
let leaving = false

const drawerOpen = ref(false)
const drawerTab = ref<DrawerTab>('approvals')
const allApprovals = computed(
  () => new Map((approvals.data.value ?? []).map((item) => [item.id, item]))
)
const approvalQueue = computed(() => {
  const items: ApprovalQueueItem[] = Array.from(allApprovals.value.values()).filter(
    (item) => canReview(item) || decisions.has(item.id)
  )
  for (const [id, request] of streamedApprovals) {
    if (!allApprovals.value.has(id)) {
      items.push({
        id,
        title: request.toolName,
        status: 'awaiting_approval',
        riskTier: 'L2_CONFIRM_REQUIRED',
        summary: request.summary
      })
    }
  }
  return items
})
const pendingCount = computed(
  () => approvalQueue.value.filter((item) => effectiveApprovalStatus(item.id) === 'awaiting_approval').length
)
const unknownApprovals = computed(() => {
  const known = new Map<string, ApprovalQueueItem>(approvalQueue.value.map((item) => [item.id, item]))
  for (const item of allApprovals.value.values()) known.set(item.id, item)
  return [...known.values()].filter((item) => effectiveApprovalStatus(item.id) === 'unknown')
})
const reviewApprovals = computed(() => approvalQueue.value.filter(
  (item) => effectiveApprovalStatus(item.id) !== 'unknown'
))

const pageRequests = new AbortController()
const liveEvents = shallowRef<EventListItem[]>([])
const eventSnapshot = shallowRef<EventListItem[]>([])
const liveStreamDisconnected = ref(false)
const unreadEvents = ref(0)
const recentEvents = computed(() => {
  const history = [...eventSnapshot.value, ...(events.data.value ?? [])]
  const eventsById = new Map<string, EventListItem>()
  if (liveStreamDisconnected.value) history.push(...liveEvents.value)
  else for (const event of liveEvents.value) eventsById.set(event.id, event)
  for (const event of history.sort((a, b) => b.occurredAt - a.occurredAt)) {
    if (!eventsById.has(event.id)) eventsById.set(event.id, event)
  }
  return [...eventsById.values()].slice(0, eventLimit)
})
let approvalsRefreshQueued = false

function sessionPersonaId(sessionId: string) {
  const current = sessionBindings.get(sessionId)
  if (current) return current.personaId
  const bindings = personaSettings.value?.personaBindings?.sessionPersonas
  return bindings && Object.hasOwn(bindings, sessionId) ? bindings[sessionId] : ''
}

function rememberBinding(id: string, personaId: string | undefined, revision: number | undefined) {
  if (personaId && revision !== undefined && revision >= (sessionBindings.get(id)?.revision ?? 0)) {
    const binding = { personaId, revision }
    sessionBindings.set(id, binding)
    const recovery = sessionViews.get(id)?.recovery
    if (recovery) recovery.input = rebindChatTurn(recovery.input, binding)
  }
}

function rememberSession(item: JarvisSessionSummary) {
  if (chat.signal.aborted || !validChatSessionId(item.sessionId)) return
  chat.rememberAvailableSession(item.sessionId)
  knownSessions.set(item.sessionId, item)
  rememberBinding(item.sessionId, item.personaId, item.bindingRevision)
}

function sessionPersonaName(sessionId: string) {
  return personaNames.value.get(sessionPersonaId(sessionId)) ?? globalPersonaName.value
}

function saveSessionPersona(
  snapshot: JarvisSettingsSnapshot,
  sessionId: string,
  personaId: string
) {
  const { version, schema, updatedAt, personaBindings, ...settings } = snapshot
  const sessionPersonas = { ...personaBindings?.sessionPersonas }
  if (personaId) sessionPersonas[sessionId] = personaId
  else delete sessionPersonas[sessionId]
  return saveJarvisSettings({
    expectedVersion: version,
    settings: {
      ...settings,
      personaBindings: {
        defaultPersonaId: 'default',
        devicePersonas: {},
        groupPersonas: {},
        ...personaBindings,
        sessionPersonas
      }
    }
  })
}

async function switchSessionPersona(personaId: string) {
  const snapshot = personaSettings.value
  const id = activeSessionId.value
  const binding = sessionBindings.get(id)
  if (savingPersona.value || stream.value || personaId === selectedPersonaId.value) return
  if (!binding && (sessionBindings.size || !snapshot)) return
  savingPersona.value = true
  try {
    if (binding) {
      const result = await bindJarvisSession(id, personaId, binding.revision, { signal: pageRequests.signal })
      const updated = result.sessions.find(item => item.sessionId === id)
      if (updated) rememberBinding(id, updated.personaId, updated.revision)
      void sessions.refresh()
      void loadHistory(id)
    } else if (snapshot) try {
      personaSettings.value = await saveSessionPersona(snapshot, id, personaId)
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 409 || leaving) throw cause
      const latest = await fetchJarvisSettings({ signal: pageRequests.signal })
      if (leaving) return
      personaSettings.value = latest
      personaSettings.value = await saveSessionPersona(latest, id, personaId)
    }
    if (!leaving) toast.success(personaId ? tr('会话人设已更新', 'Session persona updated') : tr('会话已跟随全局默认人设', 'Session follows the global persona'))
  } catch (cause) {
    if (!leaving && cause instanceof ApiError && cause.status === 409) {
      toast.error(tr('会话已变更，请重试切换人设。', 'This chat changed. Try switching the persona again.'))
      if (binding) void loadHistory(id)
      else void settings.refresh()
    } else if (!leaving) {
      toast.error(tr('保存会话人设失败。', 'Unable to save the session persona.') + errorText(cause))
    }
  } finally {
    savingPersona.value = false
  }
}

function syncSessionSidebar(event: MediaQueryListEvent) {
  sessionsExpanded.value = !event.matches
}

function toggleVoice() {
  if (voiceOpen.value) finishVoiceTimeline(activeSessionId.value, true)
  voiceOpen.value = !voiceOpen.value
}

function formatTime(time?: number) {
  return time ? timeFormat.value.format(time) : '—'
}

function isNearTimelineEnd() {
  const element = timelineElement.value
  return !element || element.scrollHeight - element.scrollTop - element.clientHeight < 64
}

async function scrollToLatest(force = false) {
  const id = activeSessionId.value
  if (force) followTimeline = true
  await nextTick()
  const element = timelineElement.value
  if (id === activeSessionId.value && element && followTimeline) {
    element.scrollTop = element.scrollHeight
  }
}

function onTimelineScroll() {
  followTimeline = isNearTimelineEnd()
  session.value.scrollTop = followTimeline ? undefined : timelineElement.value?.scrollTop
  if (!followTimeline && (timelineElement.value?.scrollTop ?? Infinity) < 24) void loadOlder()
}

function addHistory(id: string, view: SessionView, messages: JarvisChatMessageDto[], revision = 0) {
  const byId = new Map(view.history.map((entry) => [entry.id, entry]))
  for (const fetched of messages) {
    const replay = view.pendingHistoryUpdates.get(fetched.id)
    const message = replay && replay.revision >= revision ? replay.message : fetched
    const messageRevision = Math.max(replay?.revision ?? 0, revision)
    view.pendingHistoryUpdates.delete(message.id)
    const previous = byId.get(message.id)
    if (previous && (previous.revision ?? 0) >= messageRevision) continue
    byId.set(message.id, {
      id: message.id,
      seq: message.seq,
      revision: messageRevision,
      role: message.role,
      name: message.role === 'user'
        ? '你'
        : message.senderName || (message.role === 'assistant' ? sessionPersonaName(id) : ''),
      createdAt: message.createdAt,
      blocks: parseMarkdownBlocks(message.text),
      clientTurnId: message.clientTurnId,
      attachments: message.attachments,
      notification: message.notification
    })
  }
  view.history = [...byId.values()].sort((a, b) => a.seq! - b.seq!)
}

async function loadHistory(id: string) {
  const view = sessionViews.get(id)
  const signal = visibleRequests?.signal
  if (!view || !signal || signal.aborted || document.hidden) return
  const pending = historyRequests.get(id)
  if (pending) {
    pending.queued = true
    return
  }
  const request = { queued: false }
  historyRequests.set(id, request)
  const latestPage = !view.initialized
  const epoch = view.historyEpoch
  view.loading = latestPage
  try {
    let afterSeq = latestPage ? undefined : view.latestSeq
    do {
      const page = await fetchJarvisMessages(id, historyPageSize, { signal, afterSeq })
      if (signal.aborted || view.historyEpoch !== epoch) return
      if (page.session?.sessionId === id) rememberSession(page.session)
      if (page.messages.length) chat.rememberAvailableSession(id)
      else if (latestPage && page.session === null && page.bindingRevision !== undefined) chat.forgetUnavailableSelection(id)
      rememberBinding(id, page.personaId, page.bindingRevision)
      if (id !== activeSessionId.value && view.initialized) {
        view.unreadReminders += page.messages.filter(({ seq, notification }) =>
          seq > view.latestSeq && notification?.kind === 'reminder'
        ).length
      }
      if (page.messages.length) addHistory(id, view, page.messages, page.revision)
      for (const message of page.messages) view.latestSeq = Math.max(view.latestSeq, message.seq)
      if (!view.initialized) {
        view.beforeSeq = page.nextBeforeSeq ?? null
        view.revision = page.revision
        view.initialized = true
      }
      const next = page.nextAfterSeq
      afterSeq = typeof next === 'number' && next > (afterSeq ?? 0) ? next : undefined
    } while (afterSeq !== undefined)
    view.error = ''
    if (id === activeSessionId.value) void scrollToLatest()
  } catch (error) {
    if (!signal.aborted && view.historyEpoch === epoch) {
      if (error instanceof ApiError && error.status === 404) chat.forgetUnavailableSelection(id)
      view.error = errorText(error)
    }
  } finally {
    if (historyRequests.get(id) === request) {
      historyRequests.delete(id)
      view.loading = false
      if (request.queued && id === activeSessionId.value) void loadHistory(id)
    }
  }
}

async function loadOlder() {
  const id = activeSessionId.value
  const view = session.value
  const signal = visibleRequests?.signal
  if (!signal || signal.aborted || document.hidden || view.beforeSeq === null || view.loadingOlder) return
  const epoch = view.historyEpoch
  view.loadingOlder = true
  try {
    const page = await fetchJarvisMessages(id, historyPageSize, { signal, beforeSeq: view.beforeSeq })
    if (signal.aborted || view.historyEpoch !== epoch) return
    const element = id === activeSessionId.value ? timelineElement.value : undefined
    const anchor = element?.querySelector('.timeline-message')
    const previousTop = anchor?.getBoundingClientRect().top
    addHistory(id, view, page.messages, page.revision)
    view.beforeSeq = page.nextBeforeSeq ?? null
    view.error = ''
    await nextTick()
    if (!signal.aborted && element && anchor && previousTop !== undefined && id === activeSessionId.value) {
      element.scrollTop += anchor.getBoundingClientRect().top - previousTop
      onTimelineScroll()
    }
  } catch (error) {
    if (!signal.aborted && view.historyEpoch === epoch) view.error = errorText(error)
  } finally {
    if (!signal.aborted) view.loadingOlder = false
  }
}

async function loadMoreSessions() {
  const cursor = sessionCursor.value
  if (document.hidden || !cursor || loadingSessions.value) return
  const controller = new AbortController()
  listRequest = controller
  loadingSessions.value = true
  listError.value = ''
  try {
    const page = await fetchJarvisSessions({ signal: controller.signal, cursor, q: searchQuery.value })
    if (controller.signal.aborted) return
    for (const item of page.sessions) rememberSession(item)
    moreSessions.value = [...moreSessions.value, ...page.sessions]
    cursorOverride.value = page.nextCursor ?? null
  } catch (error) {
    if (!controller.signal.aborted) listError.value = errorText(error)
  } finally {
    if (listRequest === controller) loadingSessions.value = false
  }
}

watch(searchQuery, () => {
  listRequest?.abort()
  loadingSessions.value = false
  listError.value = ''
  cursorOverride.value = undefined
  moreSessions.value = []
  sessions.reset()
})

function changeActiveSession(id: string) {
  const changed = activeSessionId.value !== id
  if (!changed) return
  finishVoiceTimeline(activeSessionId.value, true)
  select(id)
  session.value.unreadReminders = 0
  editingTitle.value = false
  titleError.value = ''
  restoreTimeline(id)
  subscribeToMessages(id)
}

function restoreTimeline(id: string) {
  const top = sessionViews.get(id)?.scrollTop
  followTimeline = top === undefined
  if (top === undefined) void scrollToLatest()
  else void nextTick(() => {
    if (id === activeSessionId.value && timelineElement.value) timelineElement.value.scrollTop = top
  })
}

function selectSession(id: string) {
  if (compactViewport.matches) sessionsExpanded.value = false
  selectOnRoute(id)
}

function newSession() {
  selectSession('web-' + clientId())
  void nextTick(() => composer.value?.focus())
}

async function saveTitle() {
  const title = titleInput.value.trim()
  const id = activeSessionId.value
  if (!title || renaming.value) return
  renaming.value = true
  titleError.value = ''
  try {
    const result = await renameJarvisSession(id, title, { signal: pageRequests.signal })
    if (leaving) return
    rememberSession(result.session)
    if (id === activeSessionId.value) editingTitle.value = false
    void sessions.refresh()
  } catch (error) {
    if (!leaving && id === activeSessionId.value) titleError.value = errorText(error)
  } finally {
    renaming.value = false
  }
}

function openTitleEditor() {
  titleInput.value = sessionTitle.value
  titleError.value = ''
  editingTitle.value = true
}

async function subscribeToMessages(id: string, reconcile = true) {
  if (!visibleRequests || document.hidden || leaving || authBlocked) return
  messageRequests?.abort()
  clearTimeout(messageReconnect)
  messageStreamHealthy = false
  const controller = new AbortController()
  messageRequests = controller
  const { signal } = controller
  if (reconcile) await loadHistory(id)
  const view = sessionViews.get(id)
  if (signal.aborted || document.hidden || authBlocked || !view) return
  let streamAuthFailed = false
  void streamJarvisMessages(id, ({ lastSeq, revision, changedMessages, reset }) => {
    messageStreamHealthy = true
    messageReconnectDelay = minReconnectDelay
    if (reset) {
      view.historyEpoch += 1
      view.history = []
      view.pendingHistoryUpdates.clear()
      view.beforeSeq = null
      view.latestSeq = 0
      view.initialized = false
    }
    if (changedMessages?.length) {
      const oldestSeq = view.history[0]?.seq ?? 0
      const visible = []
      for (const message of changedMessages) {
        if (message.seq >= oldestSeq) {
          visible.push(message)
        } else if ((view.pendingHistoryUpdates.get(message.id)?.revision ?? 0) < (revision ?? 0)) {
          view.pendingHistoryUpdates.set(message.id, { message, revision: revision ?? 0 })
        }
      }
      addHistory(id, view, visible, revision)
      void scrollToLatest()
    }
    if (revision !== undefined) view.revision = Math.max(reset ? 0 : view.revision ?? 0, revision)
    if (!view.initialized || lastSeq > view.latestSeq) void loadHistory(id)
  }, { signal, afterRevision: view.revision }).catch((cause) => {
    if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
      streamAuthFailed = true
      authBlocked = true
      toast.error(tr('登录状态已失效，请重新登录。', 'Session expired. Please sign in again.'))
    }
  }).finally(() => {
    if (signal.aborted || document.hidden || streamAuthFailed || authBlocked) return
    messageStreamHealthy = false
    refreshMessageHistory()
    const delay = messageReconnectDelay
    messageReconnectDelay = Math.min(maxReconnectDelay, messageReconnectDelay * 2)
    messageReconnect = setTimeout(() => void subscribeToMessages(id, false), delay)
  })
}

watch(selectedSessionId, changeActiveSession)
watch(() => route?.query.panel, (panel) => {
  if (panel === 'verification' || panel === 'approvals') openDrawer(panel)
})

function openDrawer(tab: DrawerTab) {
  drawerTab.value = tab
  drawerOpen.value = true
}

watch([drawerOpen, drawerTab], ([open, tab]) => {
  if (!open) return
  if (tab === 'approvals' || tab === 'verification') refreshLiveApprovals()
  if (tab === 'events') {
    unreadEvents.value = 0
    void events.refresh()
  }
})

function isEventListItem(value: unknown): value is EventListItem {
  if (value === null || typeof value !== 'object') return false
  const event = value as Partial<EventListItem>
  return (
    typeof event.id === 'string' &&
    Boolean(event.id) &&
    typeof event.category === 'string' &&
    (event.severity === 'info' || event.severity === 'warn' || event.severity === 'critical') &&
    typeof event.title === 'string' &&
    typeof event.summary === 'string' &&
    typeof event.source === 'string' &&
    typeof event.occurredAt === 'number' &&
    Number.isFinite(new Date(event.occurredAt).getTime())
  )
}

function refreshLiveApprovals() {
  approvalsRefreshQueued = approvals.loading.value
  if (!approvalsRefreshQueued) void approvals.refresh()
}

watch(approvals.loading, (loading) => {
  if (!loading && approvalsRefreshQueued && !leaving) refreshLiveApprovals()
})

function applyLiveEvent(frame: JarvisLiveStreamEvent) {
  eventStreamHealthy = true
  eventsReconnectDelay = minReconnectDelay
  const reconnected = liveStreamDisconnected.value
  liveStreamDisconnected.value = false
  if (frame.type === 'snapshot' && Array.isArray(frame.data.events)) {
    eventSnapshot.value = frame.data.events.filter(isEventListItem).slice(0, eventLimit)
    if (reconnected) refreshLiveApprovals()
  }
  if (frame.type !== 'jarvis_event') return
  const event = frame.data.event ?? frame.data
  if (!isEventListItem(event) || liveEvents.value.some((item) => item.id === event.id)) return
  liveEvents.value = [event, ...liveEvents.value].slice(0, eventLimit)
  if (!drawerOpen.value || drawerTab.value !== 'events') unreadEvents.value += 1
  if (event.category === 'approval_update') refreshLiveApprovals()
}

async function connectLiveEvents() {
  const signal = visibleRequests?.signal
  if (!signal || signal.aborted || document.hidden || authBlocked) return
  let streamAuthFailed = false
  await streamJarvisLiveEvents({ onEvent: applyLiveEvent }, { signal }).catch((cause) => {
    if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
      streamAuthFailed = true
      authBlocked = true
      toast.error(tr('登录状态已失效，请重新登录。', 'Session expired. Please sign in again.'))
    }
  })
  if (signal.aborted || document.hidden || streamAuthFailed || authBlocked) return
  eventStreamHealthy = false
  liveStreamDisconnected.value = true
  refreshEventHistory()
  const delay = eventsReconnectDelay
  eventsReconnectDelay = Math.min(maxReconnectDelay, eventsReconnectDelay * 2)
  eventsReconnect = setTimeout(connectLiveEvents, delay)
}

function canReview(item: JarvisApprovalItem) {
  return item.status === 'awaiting_approval'
}

function approvalReceipt(id: string) {
  const item = allApprovals.value.get(id)
  return item && item.status !== 'awaiting_approval' ? undefined : decisions.get(id)?.receipt
}

function effectiveApprovalStatus(id: string) {
  return approvalReceipt(id)?.status ?? allApprovals.value.get(id)?.status ?? 'awaiting_approval'
}

function canDecide(id: string, action: ApprovalAction) {
  const item = allApprovals.value.get(id)
  const decision = decisions.get(id)
  if (
    effectiveApprovalStatus(id) !== 'awaiting_approval' ||
    decision?.pending ||
    (decision?.conflict && decision.basedOn === item?.updatedAt)
  ) return false
  if (item?.allowedActions) return item.allowedActions.includes(action)
  if (!item && !streamedApprovals.has(id)) return false
  if (action === 'approve' && !item?.payloadJson && !streamedApprovals.get(id)?.argumentsJson) {
    return false
  }
  return true
}

function approvalStatus(id: string) {
  const decision = decisions.get(id)
  if (decision?.pending) return decision.action === 'approve' ? tr('执行中', 'Executing') : tr('拒绝中', 'Declining')
  return approvalStatuses.value[effectiveApprovalStatus(id)]
}

function approvalOutput(id: string) {
  const item = allApprovals.value.get(id)
  return approvalReceipt(id)?.output ?? item?.resultJson ?? item?.failureReason
}

function verificationGuide(id: string) {
  const item = allApprovals.value.get(id)
  try {
    const payload = JSON.parse(item?.payloadJson ?? '{}')
    const device = payload?.deviceId ?? payload?.targetDeviceId
    if (typeof device === 'string' && device) {
      return `请在目标设备（${device}）上核对操作记录和实际结果，确认前请勿重复执行。`
    }
  } catch {
    // Some older approval records have no structured payload.
  }
  return '请到该操作的目标设备或服务查看执行记录，核对实际结果后再决定下一步。'
}

function approvalArguments(id: string) {
  const streamed = streamedApprovals.get(id)?.argumentsJson
  const value = streamed ?? allApprovals.value.get(id)?.payloadJson
  if (!value) return ''
  let argumentsJson = value
  try {
    const payload = JSON.parse(value)
    if (streamed === undefined && typeof payload?.argumentsJson === 'string') {
      argumentsJson = payload.argumentsJson
      return JSON.stringify(JSON.parse(argumentsJson), null, 2)
    }
    return JSON.stringify(payload, null, 2)
  } catch {
    return argumentsJson
  }
}

async function decideApproval(id: string, action: ApprovalAction) {
  if (!canDecide(id, action)) return
  const decision = reactive<ApprovalDecision>({
    action,
    pending: true,
    basedOn: allApprovals.value.get(id)?.updatedAt
  })
  decisions.set(id, decision)
  try {
    decision.receipt = await (action === 'approve'
      ? approveJarvisAction(id)
      : rejectJarvisAction(id))
  } catch (error) {
    decision.conflict = error instanceof ApiError && error.status === 409
    decision.error = decision.conflict ? '当前状态无法审批，请查看最新回执' : errorText(error)
  } finally {
    decision.pending = false
    refreshLiveApprovals()
    void events.refresh()
  }
}

async function copyText(text: string, label: string) {
  if (await copyToClipboard(text)) toast.success(label)
  else toast.error(tr('复制失败，请手动选中文本', 'Copy failed. Select the text manually.'))
}

function choosePrompt(prompt: string) {
  session.value.draft = prompt
  composer.value?.focus()
}

function addFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const view = session.value
  view.files.push(...Array.from(input.files ?? [], (file) => ({ file })))
  view.composerError = ''
  prepareFiles(view)
  input.value = ''
}

function removeFile(index: number) {
  const view = session.value
  view.files.splice(index, 1)
  view.composerError = ''
  prepareFiles(view)
}

function isImage(file: File) {
  if (standardAttachments.value) return standardWebChatAttachmentFormat(file.name)?.startsWith('image/')
  return webChatAttachmentKind(file.name, file.type) === 'image'
}

function encodeAttachment(file: File): Promise<JarvisChatAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('读取附件失败'))
    reader.onload = () => {
      const dataUrl = String(reader.result)
      const standard = standardAttachments.value ? standardWebChatAttachmentFormat(file.name) : undefined
      resolve({
        kind: standard ? (standard.startsWith('image/') ? 'image' : 'file') : webChatAttachmentKind(file.name, file.type),
        name: file.name,
        ...(standard || file.type ? { mime: standard || file.type } : {}),
        base64: dataUrl.slice(dataUrl.indexOf(',') + 1)
      })
    }
    reader.readAsDataURL(file)
  })
}

function prepareFiles(view: SessionView) {
  for (const item of view.files.slice(0, WEB_CHAT_MAX_ATTACHMENTS)) {
    if (!item.reading && !item.metadata && !item.error) void prepareFile(item)
  }
}

async function prepareFile(item: DraftAttachment) {
  const standard = standardAttachments.value
  const format = standard ? standardWebChatAttachmentFormat(item.file.name) : undefined
  if (standard && !format) {
    item.error = tr('请选择 PNG、JPEG 或受支持的 UTF-8 文本文件。', 'Choose a PNG, JPEG, or supported UTF-8 text file.')
    return
  }
  if (format === 'text/plain' && item.file.size > WEB_CHAT_MAX_TEXT_BYTES) {
    item.error = tr('UTF-8 文本附件最多 16,384 个字符。', 'UTF-8 text attachments can contain up to 16,384 characters.')
    return
  }
  if (item.file.size > WEB_CHAT_MAX_FILE_BYTES) {
    item.error = tr('文件超过 1.5 MiB，请缩小或移除。', 'This file exceeds 1.5 MiB. Reduce its size or remove it.')
    return
  }
  item.reading = true
  try {
    const input = await encodeAttachment(item.file)
    const inspection = standard
      ? readStandardWebChatAttachment(item.file.name, Uint8Array.from(atob(input.base64 ?? ''), byte => byte.charCodeAt(0)))
      : inspectWebChatAttachment(input)
    if (!inspection) throw new Error(tr('附件内容无效，请检查格式、编码和大小。', 'Check the attachment format, encoding, and size.'))
    item.input = input
    item.metadata = inspection.metadata
  } catch (error) {
    item.error = errorText(error)
  } finally {
    item.reading = false
  }
}

watch(standardAttachments, () => {
  for (const view of sessionViews.values()) {
    view.files = view.files.map(({ file }) => ({ file }))
    prepareFiles(view)
  }
})

function attachmentAccess(attachment: JarvisChatAttachmentDto) {
  switch (attachment.status) {
    case 'full_text': return '全文'
    case 'excerpt': return `正文节选（最多 ${WEB_CHAT_MAX_TEXT_CHARS.toLocaleString('zh-CN')} 个字符）`
    case 'metadata_only': return '仅文件信息（未读取正文）'
    case 'image': return '图片（提交给模型读取）'
    case 'unreadable': return '无法读取内容（仅文件信息）'
  }
}

function draftAccess(item: DraftAttachment, index: number) {
  if (index >= WEB_CHAT_MAX_ATTACHMENTS) return `超出 ${WEB_CHAT_MAX_ATTACHMENTS} 份上限，请移除多余文件`
  return item.error || (item.metadata ? attachmentAccess(item.metadata) : '正在检查读取范围…')
}

function chatInput(view: SessionView, sessionId: string, clientTurnId: string) {
  const attachments = view.files.flatMap((file) => file.input ? [file.input] : [])
  const binding = sessionBindings.get(sessionId)
  return {
    sessionId,
    clientTurnId,
    text: view.draft.trim() || '请查看附件',
    ...(binding ? binding : {}),
    ...(attachments.length ? { attachments } : {})
  }
}

const attachmentProblem = computed(() => {
  const view = session.value
  if (view.files.length > WEB_CHAT_MAX_ATTACHMENTS) return `每条消息最多 ${WEB_CHAT_MAX_ATTACHMENTS} 份附件`
  if (view.files.some((file) => file.error)) return '请先移除无法上传的附件'
  if (view.files.some((file) => !file.input)) return '正在检查附件'
  const input = chatInput(view, activeSessionId.value, '00000000-0000-4000-8000-000000000000')
  if (webChatRequestSize(input) > WEB_CHAT_MAX_REQUEST_BYTES) {
    return '消息与附件的完整请求超过 2 MiB，请缩短消息或移除部分附件'
  }
  return ''
})

function notificationTargets(channels: readonly string[]) {
  const labels: Record<string, string> = {
    qq: 'QQ',
    qq_dm: 'QQ 私聊',
    qq_owner: 'QQ 主人私聊',
    desktop: '桌面伴侣',
    device: '配对设备',
    pwa: 'Web 推送',
    web_push: 'Web 推送',
    mobile_push: '移动推送',
    apns: 'Apple 推送',
    fcm: 'Firebase 推送',
    bark: 'Bark',
    ntfy: 'ntfy',
    webhook: 'Webhook'
  }
  return channels.map((channel) => {
    const [kind, ...target] = channel.split(':')
    return target.length ? `${labels[kind] ?? kind}（${target.join(':')}）` : labels[kind] ?? kind
  }).join('、')
}

function saveApproval(turn: AssistantTurn, approval: ApprovalPreview) {
  const existing = turn.approvals.find((item) => item.commitmentId === approval.commitmentId)
  if (existing) {
    Object.assign(existing, approval)
  } else {
    turn.approvals.push(approval)
    streamedApprovals.set(approval.commitmentId, approval)
  }
}

function createAssistantMessage(createdAt: number, name: string) {
  return reactive<AssistantMessage>({
    id: clientId(),
    role: 'assistant',
    name,
    createdAt,
    blocks: [],
    turn: { reasoning: '', tools: [], approvals: [], status: 'streaming', note: '' }
  })
}

function createFrameHandler(view: SessionView, id: string, assistant: AssistantMessage, user?: TimelineMessage) {
  const response = assistant.turn
  let reply = ''
  let textDelta = ''
  let reasoningDelta = ''
  let cancelFrame: (() => void) | undefined

  function flushDeltas() {
    cancelFrame?.()
    cancelFrame = undefined
    streamRendering.flushes.delete(flushDeltas)
    if (chat.signal.aborted || (!textDelta && !reasoningDelta)) return
    if (textDelta) {
      reply += textDelta
      textDelta = ''
      assistant.blocks = parseMarkdownBlocks(reply)
    }
    if (reasoningDelta) {
      response.reasoning += reasoningDelta
      reasoningDelta = ''
    }
    streamRendering.onFlush?.(id)
  }

  function scheduleFlush() {
    streamRendering.flushes.add(flushDeltas)
    if (cancelFrame || !streamRendering.onFlush || document.hidden) return
    const flushFrame = () => {
      cancelFrame = undefined
      flushDeltas()
    }
    if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
      const frame = requestAnimationFrame(flushFrame)
      cancelFrame = () => cancelAnimationFrame(frame)
    } else {
      const timer = setTimeout(flushFrame, 16)
      cancelFrame = () => clearTimeout(timer)
    }
  }

  function applyFrame(frame: JarvisSseFrame) {
    if (frame.type === 'text_delta' || frame.type === 'reasoning_delta') {
      if (frame.type === 'text_delta') textDelta += frame.delta
      else reasoningDelta += frame.delta
      scheduleFlush()
      return
    }
    if (frame.type === 'turn_complete' || frame.type === 'error' || frame.type === 'approval_required') {
      flushDeltas()
    }
    switch (frame.type) {
      case 'attachment_access':
        if (user && Array.isArray(frame.attachments)) {
          user.attachments = frame.attachments
          user.attachmentAccessUpdated = true
        }
        break
      case 'turn_classified':
        view.classification = frame.classification
        break
      case 'tool_call_start':
        response.tools.push({
          id: frame.callId,
          name: frame.name,
          riskTier: frame.riskTier,
          status: 'running'
        })
        break
      case 'tool_call_result': {
        const tool = response.tools.find((item) => item.id === frame.callId)
        if (tool) {
          tool.status = frame.status
          tool.output = frame.content
        } else {
          response.tools.push({
            id: frame.callId,
            name: frame.name,
            status: frame.status,
            output: frame.content
          })
        }
        break
      }
      case 'approval_required':
        saveApproval(response, {
          commitmentId: frame.commitmentId,
          callId: frame.callId,
          toolName: frame.toolName,
          summary: frame.summary
        })
        refreshLiveApprovals()
        break
      case 'error':
        response.status = 'failed'
        response.note = jarvisChatErrorMessage(locale.value, frame.code, frame.message || tr('对话请求未完成。', 'The chat request did not complete.'))
        break
      case 'skipped':
        response.note = frame.reason
        break
      case 'turn_complete':
        response.status =
          frame.result.status === 'aborted'
            ? 'stopped'
            : frame.result.status === 'failed'
              ? 'failed'
              : 'finished'
        response.note ||= frame.result.errorMessage ?? ''
        if (frame.result.replyText !== reply) {
          assistant.blocks = parseMarkdownBlocks(frame.result.replyText)
        }
        for (const approval of frame.result.pendingApprovals) saveApproval(response, approval)
        break
    }
    if (!leaving && id === activeSessionId.value) void scrollToLatest()
  }
  return { applyFrame, flushDeltas }
}

function finishAssistantTurn(turn: AssistantTurn, stopped: boolean, incompleteNote: string) {
  if (turn.status === 'streaming') {
    turn.status = stopped ? 'stopped' : 'failed'
    if (turn.status === 'failed') turn.note ||= incompleteNote
  }
  for (const tool of turn.tools) {
    if (tool.status === 'running') tool.status = 'unknown'
  }
}

function createVoiceMessages(
  id: string,
  transcript: string,
  createdAt: number,
  personaName: string,
  turnId?: string
) {
  const view = sessionViews.get(id)!
  const user = reactive<TimelineMessage>({
    id: clientId(),
    role: 'user',
    name: '你',
    createdAt,
    clientTurnId: turnId,
    blocks: parseMarkdownBlocks(transcript)
  })
  const assistant = createAssistantMessage(createdAt, personaName)
  assistant.clientTurnId = turnId
  appendLiveMessages(view, user, assistant)
  void scrollToLatest(true)
  return { user, assistant, ...createFrameHandler(view, id, assistant) }
}

function applyVoiceEvent(id: string, event: VoiceSessionEvent) {
  if (leaving || id !== activeSessionId.value) return
  const current = (voiceTimeline ??= {
    transcript: '',
    interrupted: false,
    personaName: sessionPersonaName(id)
  })
  if (event.type === 'asr_final') current.transcript = event.text
  if (event.type === 'barge_in' || (event.type === 'state_changed' && event.to === 'interrupted')) {
    current.interrupted = true
  }
  if (event.type === 'error') current.messages?.applyFrame(event)
  if (event.type === 'kernel_event' || event.type === 'turn_complete') {
    if (event.type === 'turn_complete') current.transcript = event.transcript
    const messages = (current.messages ??= createVoiceMessages(
      id,
      current.transcript,
      event.at,
      current.personaName,
      event.type === 'kernel_event' ? event.turnId : event.result.turnId
    ))
    if (event.type === 'kernel_event') {
      messages.applyFrame(event.event)
    } else {
      messages.user.blocks = parseMarkdownBlocks(event.transcript)
      messages.user.clientTurnId = messages.assistant.clientTurnId = event.result.turnId
      messages.applyFrame({ type: 'turn_complete', result: event.result })
    }
  }
}

function finishVoiceTimeline(id: string, interrupted = false) {
  const current = voiceTimeline
  if (!current || id !== activeSessionId.value) return
  voiceTimeline = undefined
  if (current.messages) {
    current.messages.flushDeltas()
    finishAssistantTurn(
      current.messages.assistant.turn,
      interrupted || current.interrupted,
      '语音流已断开，未收到完成回执'
    )
  }
  if (!leaving) {
    void sessions.refresh()
    refreshLiveApprovals()
    void loadHistory(id)
  }
}

async function send() {
  const view = session.value
  const id = activeSessionId.value
  if (view.generation || savingPersona.value || (!view.draft.trim() && !view.files.length)) return
  if (attachmentProblem.value) return

  const input = chatInput(view, id, clientId())
  const previous = view.recovery
  if (previous && previous.input.text === input.text &&
      JSON.stringify(previous.input.attachments) === JSON.stringify(input.attachments)) {
    await checkTurnStatus()
    return
  }
  const time = Date.now()
  const user = reactive<TimelineMessage>({
    id: clientId(),
    role: 'user',
    name: '你',
    createdAt: time,
    clientTurnId: input.clientTurnId,
    blocks: parseMarkdownBlocks(input.text),
    attachments: view.files.flatMap((file) => file.metadata ? [file.metadata] : [])
  })
  await runChat(view, { input, user }, true)
}

async function checkTurnStatus() {
  const view = session.value
  const recovery = view.recovery
  if (!recovery || recovery.checking || view.generation) return
  const { sessionId, clientTurnId } = recovery.input
  recovery.checking = true
  recovery.note = ''
  try {
    const status = await fetchJarvisTurnStatus(sessionId, clientTurnId, { signal: pageRequests.signal })
    if (view.recovery !== recovery) return
    if (status.clientTurnId !== clientTurnId) throw new Error('Turn status does not match the requested turn')
    recovery.status = status
    if (status.state === 'complete') {
      savedTurns.finish(clientTurnId)
      chat.rememberAvailableSession(sessionId)
      view.recovery = undefined
      view.live = view.live.filter(item => item.clientTurnId !== clientTurnId)
      await loadHistory(sessionId)
    } else if (status.retryable) {
      recovery.note = tr('可以重试这条消息。', 'This message can be retried.')
    } else if (status.errorCode || status.state === 'inflight') {
      recovery.note = jarvisChatErrorMessage(locale.value, status.errorCode ?? 'turn_inflight', '')
    }
  } catch (cause) {
    if (!leaving) recovery.note = tr('无法查询对话状态，请稍后再查。', 'Turn status is unavailable. Check again shortly.')
  } finally { recovery.checking = false }
}

async function retryTurn() {
  const view = session.value
  const recovery = view.recovery
  if (!recovery?.status?.retryable || recovery.checking || view.generation || savingPersona.value) return
  recovery.input = rebindChatTurn(recovery.input, sessionBindings.get(recovery.input.sessionId))
  const draft = chatInput(view, recovery.input.sessionId, recovery.input.clientTurnId)
  const matchesDraft = draft.text === recovery.input.text &&
    JSON.stringify(draft.attachments) === JSON.stringify(recovery.input.attachments)
  await runChat(view, recovery, matchesDraft)
}

async function runChat(view: SessionView, recovery: TurnRecovery, clearDraft: boolean) {
  const { input, user } = recovery
  const { sessionId: id, clientTurnId } = input
  if (chat.signal.aborted) return
  const isRetry = view.recovery?.input.clientTurnId === clientTurnId
  if (capabilities.data.value?.turnStatus !== false) {
    chat.trackTurn({ sessionId: id, clientTurnId, createdAt: Date.now() })
  }
  const controller = new AbortController()
  view.generation = controller
  view.composerError = ''
  recovery.status = undefined
  recovery.note = undefined
  let accepted = false
  let uncertain = false
  const assistant = createAssistantMessage(Date.now(), sessionPersonaName(id))
  assistant.clientTurnId = input.clientTurnId
  const { applyFrame, flushDeltas } = createFrameHandler(view, id, assistant, user)
  try {
    await streamJarvisChat(
      input,
      {
        onAccepted() {
          if (controller.signal.aborted || chat.signal.aborted) return
          accepted = true
          view.live = view.live.filter(item => item.clientTurnId !== input.clientTurnId)
          appendLiveMessages(view, user, assistant)
          view.title ||= input.text.replace(/\s+/gu, ' ').slice(0, WEB_CHAT_TITLE_LIMIT)
          if (clearDraft) {
            view.draft = ''
            view.files = []
          }
          if (!leaving && id === activeSessionId.value) void scrollToLatest(true)
        },
        onEvent(event) {
          if (chat.signal.aborted) return
          applyFrame(event)
          if (event.type === 'turn_complete' && assistant.turn.status === 'finished') {
            savedTurns.finish(clientTurnId)
            chat.rememberAvailableSession(id)
          }
        }
      },
      { signal: controller.signal }
    )
  } catch (error) {
    flushDeltas()
    if (!controller.signal.aborted) {
      if (accepted) {
        assistant.turn.status = 'failed'
        assistant.turn.note = errorText(error)
      } else if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        if (!isRetry) savedTurns.finish(clientTurnId)
        view.composerError = error.status === 413
          ? '服务端拒收：消息与附件的完整请求超出限制。草稿和附件已保留。'
          : `服务端拒收，草稿和附件已保留。${errorText(error)}`
      } else {
        uncertain = true
        view.composerError = '未收到接收确认。草稿和附件已保留，请先查看会话记录再重发。'
      }
    }
  } finally {
    flushDeltas()
    if (!chat.signal.aborted) {
      if (accepted) {
        finishAssistantTurn(assistant.turn, controller.signal.aborted, '对话流已断开，未收到完成回执')
      } else if (controller.signal.aborted) {
        uncertain = true
        view.composerError = '已停止等待接收确认，草稿和附件已保留。'
      }
      if (assistant.turn.status === 'finished') view.recovery = undefined
      else if (capabilities.data.value?.turnStatus && (accepted || uncertain)) view.recovery = recovery
      view.generation = undefined
      if (!leaving) {
        void sessions.refresh()
        refreshLiveApprovals()
        void events.refresh()
        void loadHistory(id)
        if (id === activeSessionId.value) void scrollToLatest()
      }
    }
  }
}

function handleEnter(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void send()
}

function refreshMessageHistory() {
  lastMessageSync = Date.now()
  void loadHistory(activeSessionId.value)
  if (activeSessionId.value !== defaultSession) void loadHistory(defaultSession)
}

function refreshEventHistory() {
  lastEventSync = Date.now()
  refreshLiveApprovals()
  void events.refresh()
}

function syncVisible() {
  if (document.hidden || leaving) return
  const now = Date.now()
  const messageInterval = messageStreamHealthy ? reconciliationInterval : syncInterval
  const eventInterval = eventStreamHealthy ? reconciliationInterval : syncInterval
  if (now - lastMessageSync >= messageInterval) refreshMessageHistory()
  if (now - lastEventSync >= eventInterval) refreshEventHistory()
}

function stopVisibleSync() {
  clearInterval(syncTimer)
  clearTimeout(messageReconnect)
  clearTimeout(eventsReconnect)
  messageRequests?.abort()
  visibleRequests?.abort()
  visibleRequests = undefined
  listRequest?.abort()
  loadingSessions.value = false
  historyRequests.clear()
  for (const view of sessionViews.values()) {
    view.loading = false
    view.loadingOlder = false
  }
  streamRendering.onFlush = undefined
  for (const flush of streamRendering.flushes) flush()
}

function updateVisibility() {
  if (document.hidden) {
    stopVisibleSync()
    return
  }
  if (visibleRequests || leaving) return
  visibleRequests = new AbortController()
  streamRendering.onFlush = (id) => {
    if (id === activeSessionId.value) void scrollToLatest()
  }
  for (const flush of streamRendering.flushes) flush()
  lastMessageSync = lastEventSync = Date.now()
  eventStreamHealthy = false
  messageReconnectDelay = minReconnectDelay
  eventsReconnectDelay = minReconnectDelay
  authBlocked = false
  const id = activeSessionId.value
  void subscribeToMessages(id)
  if (id !== defaultSession) void loadHistory(defaultSession)
  void connectLiveEvents()
  syncTimer = setInterval(syncVisible, syncInterval)
}

onMounted(() => {
  compactViewport.addEventListener('change', syncSessionSidebar)
  const id = activeSessionId.value
  session.value.unreadReminders = 0
  if (route?.query.panel === 'verification' || route?.query.panel === 'approvals') {
    openDrawer(route.query.panel)
  }
  restoreTimeline(id)
  updateVisibility()
  document.addEventListener('visibilitychange', updateVisibility)
  window.addEventListener('online', syncVisible)
})
chat.signal.addEventListener('abort', () => {
  leaving = true
  stopVisibleSync()
  pageRequests.abort()
}, { once: true, signal: pageRequests.signal })
onBeforeUnmount(() => {
  leaving = true
  compactViewport.removeEventListener('change', syncSessionSidebar)
  document.removeEventListener('visibilitychange', updateVisibility)
  window.removeEventListener('online', syncVisible)
  stopVisibleSync()
  pageRequests.abort()
})
</script>

<template>
  <section class="jarvis" :aria-label="tr('对话工作台', 'Chat workbench')">
    <header class="jarvis-toolbar">
      <div class="toolbar-session">
        <NButton
          class="sessions-toggle"
          size="small"
          circle
          quaternary
          aria-controls="jarvis-sessions"
          :aria-expanded="sessionsExpanded"
          :aria-label="sessionsExpanded ? tr('收起会话列表', 'Hide sessions') : tr('展开会话列表', 'Show sessions')"
          :title="sessionsExpanded ? tr('收起会话列表', 'Hide sessions') : tr('展开会话列表', 'Show sessions')"
          @click="sessionsExpanded = !sessionsExpanded"
        >
          <template #icon><PanelLeft :size="17" /></template>
        </NButton>
        <h1 class="session-title" :title="activeSessionId">{{ sessionTitle }}</h1>
        <NButton
          size="small"
          circle
          quaternary
          :aria-label="tr('重命名会话', 'Rename session')"
          :disabled="Boolean(stream) || renaming || !knownSessions.has(activeSessionId)"
          @click="openTitleEditor"
        >
          <template #icon><Pencil :size="15" /></template>
        </NButton>
        <NSelect
          class="session-persona"
          size="small"
          :aria-label="tr('当前会话人设', 'Session persona')"
          :value="selectedPersonaId"
          :options="personaOptions"
          :loading="(sessionBindings.size ? session.loading : settings.loading.value) || savingPersona"
          :disabled="!(sessionBindings.size ? sessionBindings.has(activeSessionId) : personaSettings) || savingPersona || Boolean(stream)"
          :title="(sessionBindings.size ? catalog.error.value : settings.error.value) || undefined"
          :consistent-menu-width="false"
          @update:value="switchSessionPersona"
        />
      </div>
      <div class="toolbar-actions">
        <RouterLink :to="sessionLink('/workspace')" class="toolbar-link" :aria-label="tr('在工作台继续', 'Continue in workspace')" :title="tr('在工作台继续', 'Continue in workspace')">
          <MessageSquare :size="15" aria-hidden="true" /><span>{{ tr('工作台', 'Workspace') }}</span>
        </RouterLink>
        <RouterLink to="/personas" class="toolbar-link" :aria-label="tr('人设与绑定', 'Personas & bindings')" :title="tr('人设与绑定', 'Personas & bindings')">
          <Sparkles :size="15" aria-hidden="true" /><span>{{ tr('人设', 'Personas') }}</span>
        </RouterLink>
        <RouterLink to="/devices" class="toolbar-link" :aria-label="tr('设备与任务', 'Devices & tasks')" :title="tr('设备与任务', 'Devices & tasks')">
          <MonitorSmartphone :size="15" aria-hidden="true" /><span>{{ tr('设备', 'Devices') }}</span>
        </RouterLink>
        <NBadge :value="pendingCount" :max="99" :offset="[-10, 0]" type="warning">
          <NButton
            size="small"
            secondary
            :aria-expanded="drawerOpen && drawerTab === 'approvals'"
            :aria-label="isEn ? `Pending approvals, ${pendingCount}` : `待审批，${pendingCount} 项`"
            @click="openDrawer('approvals')"
          >
            <ShieldAlert :size="15" class="toolbar-action-icon" aria-hidden="true" />
            {{ tr('待审批', 'Approvals') }}
          </NButton>
        </NBadge>
        <NBadge :value="unknownApprovals.length" :max="99" :offset="[-10, 0]" type="error">
          <NButton
            size="small"
            secondary
            :aria-expanded="drawerOpen && drawerTab === 'verification'"
            :aria-label="isEn ? `Needs verification, ${unknownApprovals.length}` : `待核实，${unknownApprovals.length} 项`"
            @click="openDrawer('verification')"
          >
            <HelpCircle :size="15" class="toolbar-action-icon" aria-hidden="true" />
            {{ tr('待核实', 'Verify') }}
          </NButton>
        </NBadge>
        <NBadge :value="unreadEvents" :max="99" :offset="[-10, 0]" type="info">
          <NButton
            size="small"
            secondary
            :aria-expanded="drawerOpen && drawerTab === 'events'"
            :aria-label="unreadEvents ? (isEn ? `Events, ${unreadEvents} unread` : `事件流，${unreadEvents} 条未读事件`) : tr('事件流', 'Events')"
            @click="openDrawer('events')"
          >
            <Activity :size="15" class="toolbar-action-icon" aria-hidden="true" />
            {{ tr('事件流', 'Events') }}
          </NButton>
        </NBadge>
      </div>
    </header>

    <div v-if="unreadDefaultReminders" class="reminder-banner" role="status">
      <span>{{ isEn ? `${unreadDefaultReminders} new reminder(s) in default chat` : `Web 默认会话收到 ${unreadDefaultReminders} 条新提醒` }}</span>
      <NButton size="small" text type="primary" @click="selectSession(defaultSession)">{{ tr('查看提醒', 'View reminders') }}</NButton>
    </div>

    <form v-if="editingTitle" class="rename-session" @submit.prevent="saveTitle">
      <NInput
        v-model:value="titleInput"
        size="small"
        autofocus
        :maxlength="WEB_CHAT_TITLE_LIMIT"
        :input-props="{ 'aria-label': tr('会话标题', 'Session title') }"
        :placeholder="tr('输入会话标题', 'Enter session title')"
      />
      <NButton size="small" type="primary" attr-type="submit" :loading="renaming" :disabled="!titleInput.trim()"
        >{{ tr('保存标题', 'Save title') }}</NButton
      >
      <NButton size="small" @click="editingTitle = false">{{ tr('取消', 'Cancel') }}</NButton>
      <p v-if="titleError" class="danger-text" role="alert">{{ titleError }}</p>
    </form>

    <div class="jarvis-workspace">
      <aside
        v-show="sessionsExpanded"
        id="jarvis-sessions"
        class="sessions-panel"
        :aria-label="tr('会话列表', 'Sessions')"
      >
        <div class="sessions-content">
          <NButton type="primary" secondary block @click="newSession">
            <template #icon><Plus :size="17" /></template>
            {{ tr('新会话', 'New chat') }}
          </NButton>
          <NInput
            v-model:value="search"
            size="small"
            clearable
            :maxlength="160"
            :input-props="{ 'aria-label': tr('搜索会话', 'Search sessions') }"
            :placeholder="tr('搜索会话', 'Search sessions')"
          />
          <NAlert v-if="sessions.error.value" type="warning" :title="tr('无法读取会话', 'Unable to load sessions')">
            {{ sessions.error.value }}
            <NButton text size="tiny" @click="sessions.refresh">{{ tr('重试', 'Retry') }}</NButton>
          </NAlert>
          <ul class="session-list" :aria-label="tr('匹配的会话', 'Matching sessions')">
            <li v-for="item in sessionList" :key="item.id">
              <button
                type="button"
                :class="{ selected: item.id === activeSessionId }"
                :data-session-id="item.id"
                :aria-current="item.id === activeSessionId ? 'true' : undefined"
                @click="selectSession(item.id)"
              >
                <MessageSquare :size="15" />
                <span class="session-text">
                  <strong :title="item.title">{{ item.title }}</strong>
                  <small v-if="item.preview" class="session-preview" :title="item.preview">{{ item.preview }}</small>
                  <small v-if="item.lastSeq !== undefined || item.updatedAt">
                    {{ formatTime(item.updatedAt) }}
                  </small>
                  <small v-else>{{ tr('暂无记录', 'No messages') }}</small>
                  <small v-if="item.generating"> · {{ tr('正在生成', 'Generating') }}</small>
                </span>
              </button>
            </li>
            <li v-if="searchQuery && !sessionList.length && !sessions.loading.value" class="muted">
              {{ tr('未找到匹配的会话', 'No matching sessions') }}
            </li>
            <li v-if="sessionCursor">
              <NButton size="small" secondary block :loading="loadingSessions" @click="loadMoreSessions"
                >{{ tr('加载更多会话', 'Load more sessions') }}</NButton
              >
            </li>
            <li v-if="listError"><p class="danger-text" role="alert">{{ listError }}</p></li>
          </ul>
        </div>
      </aside>

      <section class="chat-panel" :aria-label="tr('对话时间线与输入', 'Conversation timeline and composer')">
        <div
          ref="timelineElement"
          class="timeline"
          @scroll.passive="onTimelineScroll"
        >
          <NButton
            v-if="session.beforeSeq !== null"
            class="older-messages"
            size="small"
            secondary
            :loading="session.loadingOlder"
            @click="loadOlder"
          >{{ tr('加载更早消息', 'Load older messages') }}</NButton>
          <div v-if="session.classification" class="turn-classification">
            <NTag v-if="session.classification.taskFirst" type="info" size="small">Task-First</NTag>
            <NTag v-if="session.classification.mode === 'owner_direct'" size="small"
              >Owner Direct</NTag
            >
          </div>
          <NSpin v-if="session.loading" class="timeline-state" size="small" />
          <NAlert v-if="session.error" type="warning" :title="tr('无法读取对话记录', 'Unable to load conversation')">
            {{ session.error }}
            <NButton
              text
              size="small"
              @click="loadHistory(activeSessionId)"
              >{{ tr('重试', 'Retry') }}</NButton
            >
          </NAlert>
          <NEmpty
            v-else-if="!session.loading && !timeline.length"
            class="timeline-state"
            :description="tr('暂无对话消息', 'No messages yet')"
          >
            <template #icon><MessageSquare :size="30" /></template>
          </NEmpty>
          <article
            v-for="entry in timeline"
            :key="entry.id"
            class="timeline-message"
            :class="{ 'user-message': entry.role === 'user' }"
          >
            <span v-if="entry.role === 'assistant'" class="assistant-icon"><HesperaMark variant="mono" /></span>
            <div class="message-body">
              <header class="message-meta">
                <strong>{{ entry.name }}</strong>
                <time>{{ formatTime(entry.createdAt) }}</time>
              </header>
              <div v-if="entry.notification" class="notification-receipt">
                <NTag type="info" size="small">
                  {{ entry.notification.kind === 'reminder' ? '日程提醒' : '主动通知' }}
                </NTag>
                <span>已记录到 Web {{ activeSessionId === defaultSession ? '默认会话' : '当前会话' }}</span>
                <span v-if="entry.notification.deliveredChannels.length">
                  已送达 {{ notificationTargets(entry.notification.deliveredChannels) }}
                </span>
                <span v-if="entry.notification.failedChannels.length">
                  发送失败 {{ notificationTargets(entry.notification.failedChannels) }}
                </span>
                <span v-if="entry.notification.deferredChannels?.length">
                  静默时段后投递 {{ notificationTargets(entry.notification.deferredChannels) }}
                  <template v-if="entry.notification.deferredUntil !== undefined">{{ formatTime(entry.notification.deferredUntil) }}</template>
                </span>
                <span v-if="(entry.notification.unknownChannels ?? (entry.notification.deferredChannels ? [] : entry.notification.pendingChannels))?.length">
                  待核实 {{ notificationTargets(entry.notification.unknownChannels ?? entry.notification.pendingChannels ?? []) }}
                </span>
                <span v-else-if="entry.notification.settled === false">外部渠道送达状态待核实</span>
                <span v-else-if="entry.notification.deliveryKnown === false">外部渠道送达状态未记录</span>
                <span v-else-if="entry.notification.externalSuppressed">本次未启用外部投递</span>
                <span v-else-if="entry.notification.externalConfigured === false">未配置可用的外部渠道</span>
                <span v-else-if="!entry.notification.deliveredChannels.length && !entry.notification.failedChannels.length && !entry.notification.deferredChannels?.length">
                  未通过外部渠道发送
                </span>
              </div>
              <details v-if="entry.turn?.reasoning" class="reasoning">
                <summary>思考过程</summary>
                <p>{{ entry.turn.reasoning }}</p>
              </details>

              <div v-if="entry.blocks.length || entry.attachments?.length" class="message-content">
                <template v-for="(block, index) in entry.blocks" :key="index">
                  <div v-if="block.type === 'code'" class="code-block">
                    <div class="code-header">
                      <NTag size="small" :bordered="false">{{ block.language || tr('纯文本', 'Plain text') }}</NTag>
                      <NButton text size="small" @click="copyText(block.code, tr('已复制代码', 'Code copied'))">
                        <template #icon><Copy :size="14" /></template>
                        {{ tr('复制代码', 'Copy code') }}
                      </NButton>
                    </div>
                    <pre><code>{{ block.code }}</code></pre>
                  </div>
                  <component
                    :is="
                      block.type === 'list'
                        ? block.ordered
                          ? 'ol'
                          : 'ul'
                        : block.type === 'heading'
                          ? 'h' + block.level
                          : 'p'
                    "
                    v-else
                  >
                    <component
                      :is="block.type === 'list' ? 'li' : 'span'"
                      v-for="(tokens, itemIndex) in block.type === 'list'
                        ? block.items
                        : [block.tokens]"
                      :key="itemIndex"
                    >
                      <template v-for="(token, tokenIndex) in tokens" :key="tokenIndex">
                        <a
                          v-if="token.type === 'link'"
                          :href="token.href"
                          target="_blank"
                          rel="noopener noreferrer"
                          >{{ token.label }}</a
                        >
                        <component :is="token.type === 'text' ? 'span' : token.type" v-else>{{
                          token.text
                        }}</component>
                      </template>
                    </component>
                  </component>
                </template>
                <div v-if="entry.attachments?.length" class="attachment-list">
                  <NTag v-for="(attachment, index) in entry.attachments" :key="index" size="small">
                    <template #icon><Paperclip :size="13" /></template>
                    {{ attachment.name || '未命名附件' }} · {{ attachmentAccess(attachment) }}
                  </NTag>
                </div>
              </div>

              <div v-for="tool in entry.turn?.tools" :key="tool.id" class="execution-card">
                <header class="card-heading">
                  <Terminal :size="16" />
                  <strong>{{ tool.name }}</strong>
                  <NTag v-if="tool.riskTier" :type="riskTiers[tool.riskTier].type" size="small">
                    {{ riskTiers[tool.riskTier].label }}
                  </NTag>
                  <NTag v-else size="small">风险未知</NTag>
                  <NTag :type="toolStatuses[tool.status].type" size="small">{{
                    toolStatuses[tool.status].label
                  }}</NTag>
                </header>
                <p v-if="tool.name === 'jarvis_reminder_create' && tool.status === 'succeeded'">
                  到期后会记录到 Web 默认会话。外部渠道以届时实际送达回执为准。
                </p>
                <details v-if="tool.output">
                  <summary>执行输出</summary>
                  <pre>{{ tool.output }}</pre>
                </details>
              </div>

              <article
                v-for="approval in entry.turn?.approvals"
                :key="approval.commitmentId"
                class="approval-card"
              >
                <header class="card-heading">
                  <ShieldAlert :size="18" />
                  <strong>高风险操作确认</strong>
                  <NTag size="small" type="warning">{{
                    approvalStatus(approval.commitmentId)
                  }}</NTag>
                </header>
                <p class="tool-name">{{ approval.toolName }}</p>
                <p>{{ approval.summary }}</p>
                <details v-if="approvalArguments(approval.commitmentId)" open>
                  <summary>操作参数</summary>
                  <pre>{{ approvalArguments(approval.commitmentId) }}</pre>
                </details>
                <p v-else class="muted">等待操作参数…</p>
                <details v-if="approvalOutput(approval.commitmentId)" open>
                  <summary>执行回执</summary>
                  <pre>{{ approvalOutput(approval.commitmentId) }}</pre>
                </details>
                <p
                  v-if="decisions.get(approval.commitmentId)?.error"
                  class="danger-text"
                  role="alert"
                >
                  {{ decisions.get(approval.commitmentId)?.error }}
                </p>
                <p v-if="effectiveApprovalStatus(approval.commitmentId) === 'unknown'">
                  {{ verificationGuide(approval.commitmentId) }}
                </p>
                <div v-else-if="effectiveApprovalStatus(approval.commitmentId) === 'awaiting_approval'" class="card-actions">
                  <NPopconfirm
                    :positive-text="tr('确认批准', 'Confirm approve')"
                    :negative-text="tr('取消', 'Cancel')"
                    @positive-click="decideApproval(approval.commitmentId, 'approve')"
                  >
                    <template #trigger>
                      <NButton
                        size="small"
                        type="warning"
                        :disabled="!canDecide(approval.commitmentId, 'approve')"
                        :loading="
                          decisions.get(approval.commitmentId)?.pending &&
                          decisions.get(approval.commitmentId)?.action === 'approve'
                        "
                        >{{ tr('批准执行', 'Approve') }}</NButton
                      >
                    </template>
                    {{ tr('此操作属于高风险确认，确定立即批准执行吗？', 'This action requires confirmation. Approve execution now?') }}
                  </NPopconfirm>
                  <NButton
                    size="small"
                    secondary
                    :disabled="!canDecide(approval.commitmentId, 'reject')"
                    :loading="
                      decisions.get(approval.commitmentId)?.pending &&
                      decisions.get(approval.commitmentId)?.action === 'reject'
                    "
                    @click="decideApproval(approval.commitmentId, 'reject')"
                    >{{ tr('拒绝', 'Decline') }}</NButton
                  >
                </div>
              </article>

              <small v-if="entry.turn?.status === 'streaming'" class="turn-note" role="status"
                >正在生成…</small
              >
              <small v-else-if="entry.turn?.status === 'stopped'" class="turn-note"
                >已停止生成</small
              >
              <small
                v-if="entry.turn?.note"
                class="turn-note"
                :class="{ 'danger-text': entry.turn.status === 'failed' }"
              >
                {{ entry.turn.note }}
              </small>
            </div>
          </article>
        </div>

        <form class="composer" @submit.prevent="send">
          <Transition name="voice">
            <div v-if="voiceOpen" id="jarvis-voice" class="composer-voice">
              <div class="composer-voice-content">
                <JarvisVoiceBar
                  :key="activeSessionId"
                  :session-id="activeSessionId"
                  :disabled="Boolean(stream) || session.loading || savingPersona"
                  v-on="voiceListeners"
                />
              </div>
            </div>
          </Transition>
          <div v-if="activeGenerations.length" class="background-turns" aria-label="正在生成的其他会话">
            <NButton
              v-for="{ id } in activeGenerations"
              :key="id"
              size="tiny"
              text
              @click="selectSession(id)"
            >{{ sessionLabel(id) }} 正在生成 · 返回</NButton>
          </div>
          <div v-if="!session.loading && !timeline.length" class="prompts">
            <NButton
              v-for="prompt in prompts"
              :key="prompt"
              size="small"
              secondary
              round
              :disabled="Boolean(stream)"
              @click="choosePrompt(prompt)"
              >{{ prompt }}</NButton
            >
            <NButton v-for="tool in toolSuggestions" :key="tool.id" size="small" secondary round
              @click="toolDialog?.open(tool.id)">{{ tool.label }}</NButton>
            <NButton v-if="capabilities.data.value?.approvals?.list" size="small" secondary round @click="openDrawer('approvals')">
              {{ tr('查看待审批操作', 'Review pending approvals') }}
            </NButton>
            <NButton v-if="capabilities.data.value?.reminders?.createInChat" size="small" secondary round
              @click="choosePrompt(tr('请帮我设置一个提醒', 'Help me set a reminder'))">{{ tr('设置提醒', 'Set a reminder') }}</NButton>
          </div>
          <div v-for="turn in savedSessionTurns" :key="turn.clientTurnId" class="composer-actions">
            <NButton size="small" secondary :disabled="Boolean(stream)" :loading="turn.checking" @click="savedTurns.check(turn)">
              {{ tr('查询发送状态', 'Check turn status') }}
            </NButton>
            <span role="status">{{ savedChatTurnMessage(turn, locale) }}</span>
          </div>
          <div v-if="session.recovery && !stream" class="composer-actions">
            <NButton size="small" secondary :loading="session.recovery.checking" @click="checkTurnStatus">
              {{ tr('查询发送状态', 'Check turn status') }}
            </NButton>
            <NButton v-if="session.recovery.status?.retryable" size="small" secondary :disabled="savingPersona" @click="retryTurn">
              {{ tr('重试上一条消息', 'Retry the same message') }}
            </NButton>
            <span v-if="session.recovery.note" role="status">{{ session.recovery.note }}</span>
          </div>
          <ul v-if="session.files.length" class="composer-attachments" :aria-label="tr('附件读取范围', 'Attachment access')">
            <li v-for="(item, index) in session.files" :key="fileKey(item)">
              <component :is="isImage(item.file) ? Image : File" :size="14" aria-hidden="true" />
              <span>{{ item.file.name }}</span>
              <small :class="{ 'danger-text': item.error || index >= WEB_CHAT_MAX_ATTACHMENTS }">
                {{ draftAccess(item, index) }}
              </small>
              <button
                type="button"
                class="remove-attachment"
                :aria-label="'移除 ' + item.file.name"
                :disabled="Boolean(stream)"
                @click="removeFile(index)"
              >
                <X :size="13" />
              </button>
            </li>
          </ul>
          <NInput
            ref="composer"
            v-model:value="session.draft"
            type="textarea"
            :maxlength="maxMessageLength"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :disabled="Boolean(stream)"
            :input-props="{ 'aria-label': tr('对话消息', 'Message') }"
            :placeholder="session.files.length ? tr('可添加说明，也可直接发送附件', 'Add a note or send attachments directly') : tr('输入消息', 'Type a message')"
            @keydown="handleEnter"
          />
          <p v-if="session.composerError || attachmentProblem" class="danger-text" role="status">
            {{ session.composerError || attachmentProblem }}
          </p>
          <div class="composer-actions">
            <input ref="attachmentInput" type="file" multiple hidden :accept="standardAttachments ? WEB_CHAT_FILE_ACCEPT : undefined" @change="addFiles" />
            <NButton
              size="small"
              quaternary
              :disabled="Boolean(stream)"
              @click="attachmentInput?.click()"
            >
              <template #icon><Paperclip :size="16" /></template>
              {{ tr('添加附件', 'Attach') }}
            </NButton>
            <NButton
              size="small"
              :secondary="voiceOpen"
              :quaternary="!voiceOpen"
              aria-controls="jarvis-voice"
              :aria-expanded="voiceOpen"
              @click="toggleVoice"
            >
              <template #icon><Mic :size="16" /></template>
              {{ tr('语音输入', 'Voice') }}
            </NButton>
            <small class="composer-shortcut">{{ tr('Enter 发送 · Shift + Enter 换行', 'Enter to send · Shift + Enter for newline') }}</small>
            <NButton
              v-if="stream"
              size="small"
              class="composer-send"
              secondary
              type="warning"
              @click="stream?.abort()"
            >
              <template #icon><Square :size="14" /></template>
              {{ tr('停止生成', 'Stop') }}
            </NButton>
            <NButton
              v-else
              size="small"
              class="composer-send"
              attr-type="submit"
              type="primary"
              :disabled="
                savingPersona ||
                Boolean(attachmentProblem) ||
                !Boolean(session.draft.trim() || session.files.length)
              "
            >
              <template #icon><Send :size="16" /></template>
              {{ tr('发送', 'Send') }}
            </NButton>
          </div>
        </form>
      </section>
    </div>

    <PlatformToolDialog v-if="toolSuggestions.length" ref="toolDialog" />
    <NDrawer v-model:show="drawerOpen" placement="right" width="min(440px, 100vw)">
      <NDrawerContent :title="tr('实时态势与审批', 'Live status & approvals')" closable>
        <NTabs v-model:value="drawerTab" type="line" animated>
          <NTabPane name="approvals" :tab="isEn ? `Approvals (${pendingCount})` : `待审批 (${pendingCount})`">
            <div class="drawer-list">
              <NAlert v-if="approvals.error.value" type="warning">{{
                approvals.error.value
              }}</NAlert>
              <NSpin
                v-if="approvals.loading.value && !reviewApprovals.length"
                class="timeline-state"
                size="small"
              />
              <NEmpty v-else-if="!reviewApprovals.length" :description="tr('暂无待审批操作', 'No pending approvals')" />
              <article v-for="item in reviewApprovals" :key="item.id" class="approval-card">
                <header class="card-heading">
                  <strong>{{ item.title }}</strong>
                  <NTag :type="riskTiers[item.riskTier].type" size="small">{{
                    riskTiers[item.riskTier].label
                  }}</NTag>
                  <NTag type="warning" size="small">{{ approvalStatus(item.id) }}</NTag>
                </header>
                <small v-if="item.createdAt" class="muted">{{ formatTime(item.createdAt) }}</small>
                <p v-if="item.summary">{{ item.summary }}</p>
                <details v-if="approvalArguments(item.id)">
                  <summary>{{ tr('操作参数', 'Arguments') }}</summary>
                  <pre>{{ approvalArguments(item.id) }}</pre>
                </details>
                <details v-if="approvalOutput(item.id)" open>
                  <summary>{{ tr('执行回执', 'Receipt') }}</summary>
                  <pre>{{ approvalOutput(item.id) }}</pre>
                </details>
                <p v-if="decisions.get(item.id)?.error" class="danger-text" role="alert">
                  {{ decisions.get(item.id)?.error }}
                </p>
                <div v-if="effectiveApprovalStatus(item.id) === 'awaiting_approval'" class="card-actions">
                  <NPopconfirm
                    v-if="item.riskTier === 'L2_CONFIRM_REQUIRED'"
                    :positive-text="tr('确认批准', 'Confirm approve')"
                    :negative-text="tr('取消', 'Cancel')"
                    @positive-click="decideApproval(item.id, 'approve')"
                  >
                    <template #trigger>
                      <NButton
                        size="small"
                        type="warning"
                        :disabled="!canDecide(item.id, 'approve')"
                        :loading="
                          decisions.get(item.id)?.pending &&
                          decisions.get(item.id)?.action === 'approve'
                        "
                        >{{ tr('批准执行', 'Approve') }}</NButton
                      >
                    </template>
                    {{ tr('此操作属于高风险确认，确定立即批准执行吗？', 'This action requires confirmation. Approve execution now?') }}
                  </NPopconfirm>
                  <NButton
                    v-else
                    size="small"
                    type="warning"
                    :disabled="!canDecide(item.id, 'approve')"
                    :loading="
                      decisions.get(item.id)?.pending &&
                      decisions.get(item.id)?.action === 'approve'
                    "
                    @click="decideApproval(item.id, 'approve')"
                    >{{ tr('批准执行', 'Approve') }}</NButton
                  >
                  <NButton
                    size="small"
                    secondary
                    :disabled="!canDecide(item.id, 'reject')"
                    :loading="
                      decisions.get(item.id)?.pending && decisions.get(item.id)?.action === 'reject'
                    "
                    @click="decideApproval(item.id, 'reject')"
                    >{{ tr('拒绝', 'Decline') }}</NButton
                  >
                </div>
              </article>
            </div>
          </NTabPane>

          <NTabPane name="verification" :tab="isEn ? `Verify (${unknownApprovals.length})` : `待核实 (${unknownApprovals.length})`">
            <div class="drawer-list">
              <NAlert v-if="approvals.error.value" type="warning">{{ approvals.error.value }}</NAlert>
              <NSpin v-if="approvals.loading.value && !unknownApprovals.length" class="timeline-state" size="small" />
              <NEmpty v-else-if="!unknownApprovals.length" :description="tr('暂无待核实事项', 'No items awaiting verification')" />
              <article v-for="item in unknownApprovals" :key="item.id" class="approval-card">
                <header class="card-heading">
                  <strong>{{ item.title }}</strong>
                  <NTag type="warning" size="small">{{ tr('结果未知', 'Unknown') }}</NTag>
                </header>
                <small v-if="allApprovals.get(item.id)?.updatedAt" class="muted">
                  {{ tr('最近回执', 'Latest receipt') }} {{ formatTime(allApprovals.get(item.id)?.updatedAt) }}
                </small>
                <details v-if="approvalArguments(item.id)">
                  <summary>{{ tr('操作参数', 'Arguments') }}</summary>
                  <pre>{{ approvalArguments(item.id) }}</pre>
                </details>
                <details v-if="approvalOutput(item.id)" open>
                  <summary>{{ tr('执行回执', 'Receipt') }}</summary>
                  <pre>{{ approvalOutput(item.id) }}</pre>
                </details>
                <p v-else class="muted">{{ tr('尚无可确认结果的执行回执', 'No confirmed execution receipt yet') }}</p>
                <p>{{ verificationGuide(item.id) }}</p>
              </article>
            </div>
          </NTabPane>

          <NTabPane name="events" :tab="tr('事件流', 'Events')">
            <div class="drawer-list">
              <NAlert v-if="liveStreamDisconnected" type="info"
                >{{ tr('实时事件流已断开，事件列表会定时刷新。', 'Live event stream disconnected. Refreshing periodically.') }}</NAlert
              >
              <NAlert v-if="events.error.value" type="warning">{{ events.error.value }}</NAlert>
              <NSpin
                v-if="events.loading.value && !events.data.value"
                class="timeline-state"
                size="small"
              />
              <NEmpty v-else-if="!recentEvents.length" :description="tr('暂无最近事件', 'No recent events')" />
              <article v-for="event in recentEvents" :key="event.id" class="drawer-card">
                <header class="card-heading">
                  <strong>{{ event.title }}</strong>
                  <NTag size="small" :type="eventTypes[event.severity]">{{ eventSeverityLabels[event.severity] }}</NTag>
                </header>
                <p>{{ event.summary }}</p>
                <small class="muted">{{ event.source }} · {{ formatTime(event.occurredAt) }}</small>
              </article>
            </div>
          </NTabPane>
        </NTabs>
        <template #footer>
          <nav class="drawer-links" :aria-label="tr('工作区页面', 'Workspace pages')">
            <RouterLink to="/devices">{{ tr('设备', 'Devices') }}</RouterLink>
            <RouterLink to="/memory">{{ tr('记忆', 'Memory') }}</RouterLink>
            <RouterLink to="/personas">{{ tr('人设', 'Personas') }}</RouterLink>
            <RouterLink to="/system">{{ tr('系统', 'System') }}</RouterLink>
          </nav>
        </template>
      </NDrawerContent>
    </NDrawer>
  </section>
</template>

<style scoped>
.jarvis {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.jarvis-toolbar,
.toolbar-session,
.toolbar-actions {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}
.jarvis-toolbar {
  flex: none;
  height: 52px;
  justify-content: space-between;
  padding-inline: var(--sp-4);
  border-bottom: 1px solid var(--c-border);
  background: var(--c-surface);
}
.toolbar-session {
  flex: 1;
  min-width: 0;
}
.sessions-toggle,
.toolbar-actions {
  flex: none;
}
.toolbar-actions :deep(.n-badge-sup) {
  pointer-events: none;
}
.session-title {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  margin: 0;
  font-size: 14px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-persona {
  width: 206px;
  flex: none;
}
.rename-session {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-4);
  border-bottom: 1px solid var(--c-border);
}
.rename-session > :deep(.n-input) {
  flex: 1;
  min-width: 80px;
  max-width: 420px;
}
.rename-session > p {
  flex-basis: 100%;
  margin: 0;
}
.reminder-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-2) var(--sp-4);
  border-bottom: 1px solid var(--c-border);
  background: var(--c-soft);
}
.toolbar-link {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--sp-1);
  padding: var(--sp-1);
  border-radius: var(--radius-sm);
  color: var(--c-muted);
  font-size: 13px;
}
.toolbar-link:hover {
  color: var(--c-text);
  background: var(--c-soft);
}
.toolbar-action-icon {
  margin-inline-end: var(--sp-1);
}
.jarvis-workspace {
  display: flex;
  flex: 1;
  min-height: 0;
  height: auto;
}
.sessions-panel,
.chat-panel {
  min-width: 0;
  min-height: 0;
}
.sessions-panel {
  display: flex;
  flex: 0 0 clamp(190px, 22%, 240px);
  border-inline-end: 1px solid var(--c-border);
  background: var(--c-surface);
}
.chat-panel {
  display: flex;
  flex: 1;
  flex-direction: column;
  background: var(--c-panel);
}
.sessions-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: var(--sp-3);
  min-width: 0;
  padding: var(--sp-3);
}
.session-list {
  margin: 0;
  padding: 0;
  list-style: none;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
}
.session-list button {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  width: 100%;
  padding: var(--sp-2);
  color: var(--c-text);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  text-align: left;
  margin-bottom: var(--sp-1);
}
.session-list button:hover {
  background: var(--c-soft);
}
.session-list button.selected {
  border-color: var(--c-border);
  background: var(--c-selected);
}
.session-list svg,
.execution-card svg {
  color: var(--c-accent);
}
.session-text {
  flex: 1;
  min-width: 0;
}
.session-text strong {
  display: block;
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.session-text small {
  color: var(--c-muted);
  font-size: 11px;
}
.session-preview {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.timeline {
  flex: 1;
  min-height: 0;
  padding: var(--sp-4) clamp(var(--sp-3), 3vw, var(--sp-6));
  overflow-y: auto;
  overscroll-behavior: contain;
  overflow-anchor: none;
  scrollbar-width: thin;
}
.older-messages {
  display: flex;
  margin: 0 auto var(--sp-3);
}
.notification-receipt {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--sp-2);
  margin-bottom: var(--sp-2);
  color: var(--c-muted);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.timeline-state {
  display: grid;
  place-items: center;
  min-height: 116px;
}
.timeline-message {
  display: flex;
  align-items: flex-start;
  gap: var(--sp-3);
  margin: 0 auto var(--sp-5);
  max-width: 920px;
}
.timeline-message:last-child {
  margin-bottom: 0;
}
.assistant-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: var(--sp-8);
  height: var(--sp-8);
  padding: 5px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--text);
  overflow: hidden;
}
.message-body {
  display: grid;
  flex: 1;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.message-meta,
.card-heading,
.card-actions,
.prompts,
.composer-actions,
.attachment-list,
.turn-classification {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--sp-2);
}
.turn-classification {
  max-width: 920px;
  margin: 0 auto var(--sp-3);
}
.message-meta {
  min-height: 30px;
  color: var(--c-muted);
  font-size: 11px;
}
.message-meta strong {
  color: var(--c-text);
  font-size: 13px;
}
.user-message .message-meta {
  justify-content: flex-end;
}
.user-message .message-content {
  justify-self: end;
  max-width: 90%;
  padding: 10px 14px;
  border: 1px solid var(--c-border);
  border-radius: 12px 4px 12px 12px;
  background: var(--c-selected);
}
.message-content {
  display: grid;
  min-width: 0;
  gap: 9px;
}
.message-content :is(p, li) {
  white-space: pre-wrap;
}
.message-content :is(ol, ul) {
  margin: 0;
  padding-left: 24px;
}
.message-content li + li {
  margin-top: 4px;
}
.message-content a {
  text-decoration: underline;
  text-underline-offset: 2px;
}
.message-content :not(pre) > code {
  padding: 2px 4px;
  border-radius: 4px;
  background: var(--c-soft);
}
.code-block,
.execution-card,
.approval-card,
.drawer-card {
  min-width: 0;
  border: 1px solid var(--c-border);
  border-radius: 9px;
  background: var(--c-soft);
}
.code-block {
  background: var(--c-bg);
}
.code-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--c-border);
}
.code-block pre {
  overflow-x: auto;
  margin: 0;
  padding: 10px 12px;
  white-space: pre;
}
.reasoning,
.turn-note {
  color: var(--c-muted);
  font-size: 12px;
}
.reasoning p {
  padding: 7px 10px;
  border-left: 2px solid var(--c-border);
  white-space: pre-wrap;
}
summary {
  cursor: pointer;
}
.execution-card,
.approval-card,
.drawer-card {
  display: grid;
  gap: 8px;
  padding: 12px;
  overflow-wrap: anywhere;
}
.approval-card {
  border-color: color-mix(in srgb, var(--c-border), #d78a32 45%);
  background: color-mix(in srgb, var(--c-panel), #d78a32 8%);
}
.tool-name {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-weight: 600;
}
.execution-card pre,
.approval-card pre {
  overflow: auto;
  max-height: 180px;
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--c-bg);
  font-size: 12px;
}
.composer {
  display: grid;
  flex: none;
  gap: var(--sp-2);
  padding: var(--sp-3) max(var(--sp-3), calc((100% - 920px) / 2));
  border-top: 1px solid var(--c-border);
}
.composer-voice {
  display: grid;
  grid-template-rows: 1fr;
}
.composer-voice-content {
  min-height: 0;
  overflow: hidden;
}
.voice-enter-active,
.voice-leave-active {
  transition:
    grid-template-rows 160ms ease,
    opacity 160ms ease;
}
.voice-enter-from,
.voice-leave-to {
  grid-template-rows: 0fr;
  opacity: 0;
}
.composer-shortcut {
  color: var(--c-muted);
}
.composer-send {
  margin-inline-start: auto;
}
.attachment-list {
  flex-wrap: nowrap;
  overflow-x: auto;
  scrollbar-width: thin;
}
.attachment-list > .n-tag {
  flex: none;
}
.composer-attachments {
  display: grid;
  gap: var(--sp-1);
  max-height: 110px;
  overflow: auto;
  margin: 0;
  padding: 0;
  list-style: none;
  scrollbar-width: thin;
}
.composer-attachments > li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, auto) auto;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-1) var(--sp-2);
  background: var(--c-soft);
  border-radius: var(--radius-sm);
  overflow-wrap: anywhere;
}
.background-turns {
  display: flex;
  flex-wrap: wrap;
  gap: var(--sp-2);
  max-height: 64px;
  overflow-y: auto;
}
.remove-attachment {
  display: inline-flex;
  align-items: center;
  margin-left: 4px;
  padding: 2px;
  color: var(--c-muted);
  border: 0;
  border-radius: 3px;
  background: transparent;
}
.remove-attachment:hover {
  color: var(--c-text);
}
.drawer-list {
  display: grid;
  gap: var(--sp-3);
}
.drawer-links {
  display: flex;
  justify-content: space-between;
  gap: var(--sp-3);
  width: 100%;
  font-size: 13px;
}
.drawer-links a {
  color: var(--c-muted);
}
.drawer-links a:hover {
  color: var(--c-accent);
}
@media (max-width: 1024px) {
  .jarvis-toolbar {
    height: auto;
    min-height: 52px;
    flex-wrap: wrap;
    padding-block: var(--sp-2);
    gap: var(--sp-2);
  }
  .toolbar-actions {
    flex-wrap: wrap;
    gap: var(--sp-2);
  }
  .session-persona {
    width: clamp(148px, 24vw, 206px);
  }
}
@media (max-width: 768px) {
  .jarvis-toolbar {
    height: auto;
    min-height: 52px;
    flex-wrap: wrap;
    padding-block: var(--sp-2);
    padding-inline: var(--sp-2);
  }
  .jarvis-toolbar,
  .toolbar-actions {
    gap: var(--sp-2);
  }
  .toolbar-session {
    flex-basis: 100%;
    flex-wrap: wrap;
    gap: var(--sp-1) var(--sp-2);
  }
  .toolbar-actions {
    max-width: 100%;
    flex-wrap: wrap;
  }
  .session-persona {
    flex: 1 1 140px;
    min-width: 132px;
    width: auto;
    max-width: 240px;
  }
  .session-title {
    font-size: 13px;
  }
  .toolbar-link span,
  .toolbar-action-icon {
    display: none;
  }
  .toolbar-actions .n-button {
    padding-inline: var(--sp-1);
    font-size: 12px;
  }
  .jarvis-workspace {
    flex-direction: column;
  }
  .sessions-panel {
    flex: 0 1 auto;
    max-height: min(280px, 44%);
    border-inline-end: 0;
    border-bottom: 1px solid var(--c-border);
  }
  .composer {
    padding-block: var(--sp-2);
  }
  .prompts {
    gap: var(--sp-1);
  }
  .prompts > .n-button {
    padding-inline: var(--sp-2);
  }
  .composer-shortcut {
    display: none;
  }
}
</style>
