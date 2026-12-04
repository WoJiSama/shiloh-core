<script setup lang="ts">
import {
  computed,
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
  NSelect,
  NSpin,
  NTabs,
  NTabPane,
  NTag,
  useMessage
} from 'naive-ui'
import {
  Bot,
  Activity,
  Copy,
  File,
  Image,
  MessageSquare,
  Mic,
  MonitorSmartphone,
  PanelLeft,
  Paperclip,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  X
} from 'lucide-vue-next'
import { RouterLink } from 'vue-router'
import JarvisVoiceBar from '../components/JarvisVoiceBar.vue'
import { ApiError } from '../lib/api'
import { clientId } from '../lib/clientId'
import { errorText, useOpsResource } from '../lib/operations'
import {
  approveJarvisAction,
  fetchJarvisApprovals,
  fetchJarvisEvents,
  fetchJarvisMessages,
  fetchJarvisSessions,
  rejectJarvisAction,
  streamJarvisChat,
  type ActionRiskTier,
  type JarvisApprovalItem,
  type JarvisApprovalReceipt,
  type JarvisChatAttachment,
  type JarvisChatMessageDto,
  type JarvisEvent,
  type JarvisSseFrame,
  type KernelTurnClassification,
  type PendingApprovalSummary
} from '../lib/jarvisApi'
import { parseMarkdownBlocks, type MarkdownBlock } from '../lib/jarvisMarkdown'
import {
  fetchJarvisPersonas,
  fetchJarvisSettings,
  saveJarvisSettings,
  streamJarvisLiveEvents,
  type JarvisLiveStreamEvent,
  type JarvisSettingsSnapshot,
  type VoiceSessionEvent
} from '../lib/jarvisPhase5Api'

type DrawerTab = 'approvals' | 'events'
type ApprovalAction = 'approve' | 'reject'
type ApprovalPreview = Omit<PendingApprovalSummary, 'argumentsJson'> & { argumentsJson?: string }
type ApprovalQueueItem = Pick<JarvisApprovalItem, 'id' | 'title' | 'status' | 'riskTier'> & {
  createdAt?: number
  summary?: string
}
type ToolStatus = 'running' | 'succeeded' | 'failed' | 'unknown'

interface ToolCall {
  id: string
  name: string
  riskTier?: ActionRiskTier
  status: ToolStatus
  output?: string
}

interface AssistantTurn {
  reasoning: string
  tools: ToolCall[]
  approvals: ApprovalPreview[]
  status: 'streaming' | 'finished' | 'stopped' | 'failed'
  note: string
}

interface TimelineMessage {
  id: string
  role: JarvisChatMessageDto['role']
  name: string
  createdAt: number
  blocks: MarkdownBlock[]
  attachments?: string[]
  turn?: AssistantTurn
}

type AssistantMessage = TimelineMessage & { turn: AssistantTurn }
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
  }
}

interface SessionView {
  draft: string
  files: File[]
  history: TimelineMessage[]
  live: TimelineMessage[]
  loading: boolean
  error: string
  classification?: KernelTurnClassification
}

interface ApprovalDecision {
  action: ApprovalAction
  pending: boolean
  receipt?: JarvisApprovalReceipt
  error?: string
}

const defaultSession = 'default'
const maxMessageLength = 32000
const maxRequestBytes = 2 * 1024 * 1024
const eventLimit = 50
const prompts = ['检查服务器状态', '查看 NAS 磁盘', '查看待审批操作']
const toolStatuses = {
  running: { label: '运行中', type: 'info' },
  succeeded: { label: '已完成', type: 'success' },
  failed: { label: '失败', type: 'error' },
  unknown: { label: '未知', type: 'warning' }
} as const
const riskTiers = {
  L0_READ: { label: 'L0', type: 'success' },
  L1_SAFE_WRITE: { label: 'L1', type: 'info' },
  L2_CONFIRM_REQUIRED: { label: 'L2', type: 'warning' }
} as const
const approvalStatuses = {
  pending: '待执行',
  awaiting_approval: '待批准',
  claimed: '准备执行',
  executing: '执行中',
  completed: '已完成',
  failed: '失败',
  unknown: '结果未知',
  cancelled: '已拒绝',
  executed: '已执行'
} as const
const eventTypes = { info: 'info', warn: 'warning', critical: 'error' } as const
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
})

const toast = useMessage()
const sessions = useOpsResource((signal) => fetchJarvisSessions({ signal }), 30000)
const approvals = useOpsResource((signal) => fetchJarvisApprovals(true, { signal }), 8000)
const events = useOpsResource((signal) => fetchJarvisEvents(eventLimit, { signal }), 10000)
const settings = useOpsResource((signal) => fetchJarvisSettings({ signal }))
const catalog = useOpsResource((signal) => fetchJarvisPersonas({ signal }))
const personaSettings = shallowRef<JarvisSettingsSnapshot>()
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
    return personaNames.value.get(id) ?? personaNames.value.get('default') ?? '希洛'
  }
  return id === 'default' ? '希洛' : id
})
const personaOptions = computed(() => [
  { value: '', label: `跟随全局默认（${globalPersonaName.value}）` },
  ...Array.from(personaNames.value, ([value, label]) => ({ value, label }))
])

watch(settings.data, (snapshot) => {
  if (snapshot && snapshot.version >= (personaSettings.value?.version ?? 0)) {
    personaSettings.value = snapshot
  }
})

const sessionViews = reactive(new Map([[defaultSession, createSessionView()]]))
const activeSessionId = ref(defaultSession)
const sessionTitle = computed(() =>
  activeSessionId.value === defaultSession ? '默认会话' : activeSessionId.value
)
const selectedPersonaId = computed(() => sessionPersonaId(activeSessionId.value))
const session = computed(() => sessionViews.get(activeSessionId.value)!)
const timeline = computed(() => [...session.value.history, ...session.value.live])
const sessionList = computed(() => {
  const saved = new Map((sessions.data.value ?? []).map((item) => [item.sessionId, item]))
  const ids = new Set([defaultSession, ...saved.keys(), ...sessionViews.keys()])
  return Array.from(ids, (id) => ({
    id,
    lastSeq: saved.get(id)?.lastSeq,
    updatedAt: saved.get(id)?.updatedAt ?? sessionViews.get(id)?.live.at(-1)?.createdAt
  })).sort((a, b) => {
    if (a.id === defaultSession) return -1
    if (b.id === defaultSession) return 1
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
})
const compactViewport = window.matchMedia('(max-width: 768px)')
const sessionsExpanded = ref(!compactViewport.matches)
const voiceOpen = ref(false)
const historyControllers = new Map<string, AbortController>()
const stream = shallowRef<{ sessionId: string; controller: AbortController }>()
const composerError = ref('')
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
const decisions = reactive(new Map<string, ApprovalDecision>())
const streamedApprovals = reactive(new Map<string, ApprovalPreview>())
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
  () =>
    approvalQueue.value.filter(
      (item) => item.status === 'awaiting_approval' && !decisions.get(item.id)?.receipt
    ).length
)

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
  const bindings = personaSettings.value?.personaBindings?.sessionPersonas
  return bindings && Object.hasOwn(bindings, sessionId) ? bindings[sessionId] : ''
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
  if (!snapshot || savingPersona.value || stream.value || personaId === selectedPersonaId.value)
    return
  savingPersona.value = true
  try {
    try {
      personaSettings.value = await saveSessionPersona(snapshot, id, personaId)
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.status !== 409 || leaving) throw cause
      const latest = await fetchJarvisSettings({ signal: pageRequests.signal })
      if (leaving) return
      personaSettings.value = latest
      personaSettings.value = await saveSessionPersona(latest, id, personaId)
    }
    if (!leaving) toast.success(personaId ? '会话人设已更新' : '会话已跟随全局默认人设')
  } catch (cause) {
    if (!leaving && cause instanceof ApiError && cause.status === 409) {
      toast.error('设置已再次更新，请重试切换人设。')
      void settings.refresh()
    } else if (!leaving) {
      toast.error(`保存会话人设失败。${errorText(cause)}`)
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

function createSessionView(): SessionView {
  return { draft: '', files: [], history: [], live: [], loading: false, error: '' }
}

function formatTime(time?: number) {
  return time ? timeFormat.format(time) : '—'
}

function isNearTimelineEnd() {
  const element = timelineElement.value
  return !element || element.scrollHeight - element.scrollTop - element.clientHeight < 64
}

async function scrollToLatest(force = false) {
  if (force) followTimeline = true
  await nextTick()
  const element = timelineElement.value
  if (element && followTimeline) element.scrollTop = element.scrollHeight
}

async function loadHistory(id: string) {
  const view = sessionViews.get(id)!
  if (view.loading || view.live.length) return
  const controller = new AbortController()
  historyControllers.set(id, controller)
  view.loading = true
  view.error = ''
  try {
    const messages = await fetchJarvisMessages(id, 100, { signal: controller.signal })
    if (controller.signal.aborted) return
    view.history = messages
      .sort((a, b) => a.seq - b.seq)
      .map((message) => ({
        id: message.id,
        role: message.role,
        name:
          message.role === 'user'
            ? '你'
            : message.senderName || (message.role === 'assistant' ? sessionPersonaName(id) : ''),
        createdAt: message.createdAt,
        blocks: parseMarkdownBlocks(message.text)
      }))
    if (id === activeSessionId.value) void scrollToLatest(true)
  } catch (error) {
    if (!controller.signal.aborted) view.error = errorText(error)
  } finally {
    view.loading = false
    historyControllers.delete(id)
  }
}

function selectSession(id: string, isNew = false) {
  const changed = activeSessionId.value !== id
  if (changed) finishVoiceTimeline(activeSessionId.value, true)
  if (!sessionViews.has(id)) sessionViews.set(id, createSessionView())
  activeSessionId.value = id
  if (compactViewport.matches) sessionsExpanded.value = false
  if (changed) {
    composerError.value = ''
    void scrollToLatest(true)
  }
  if (!isNew && changed) void loadHistory(id)
}

function newSession() {
  selectSession('web-' + clientId(), true)
  void nextTick(() => composer.value?.focus())
}

function openDrawer(tab: DrawerTab) {
  drawerTab.value = tab
  drawerOpen.value = true
}

watch([drawerOpen, drawerTab], ([open, tab]) => {
  if (!open) return
  if (tab === 'approvals') void approvals.refresh()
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
  if (frame.type === 'snapshot' && Array.isArray(frame.data.events)) {
    eventSnapshot.value = frame.data.events.filter(isEventListItem).slice(0, eventLimit)
  }
  if (frame.type !== 'jarvis_event') return
  const event = frame.data.event ?? frame.data
  if (!isEventListItem(event) || liveEvents.value.some((item) => item.id === event.id)) return
  liveEvents.value = [event, ...liveEvents.value].slice(0, eventLimit)
  if (!drawerOpen.value || drawerTab.value !== 'events') unreadEvents.value += 1
  if (event.category === 'approval_update') refreshLiveApprovals()
}

async function connectLiveEvents() {
  const { signal } = pageRequests
  await streamJarvisLiveEvents({ onEvent: applyLiveEvent }, { signal }).catch(() => {})
  if (!signal.aborted) liveStreamDisconnected.value = true
}

function canReview(item: JarvisApprovalItem) {
  return item.status === 'awaiting_approval' || item.status === 'unknown'
}

function canDecide(id: string, action: ApprovalAction) {
  const item = allApprovals.value.get(id)
  const decision = decisions.get(id)
  if (action === 'approve' && !item?.payloadJson && !streamedApprovals.get(id)?.argumentsJson) {
    return false
  }
  return !decision?.pending && !decision?.receipt && (!item || canReview(item))
}

function approvalStatus(id: string) {
  const decision = decisions.get(id)
  if (decision?.pending) return decision.action === 'approve' ? '执行中' : '拒绝中'
  const status = decision?.receipt?.status ?? allApprovals.value.get(id)?.status
  return status ? approvalStatuses[status] : '待批准'
}

function approvalOutput(id: string) {
  const item = allApprovals.value.get(id)
  return decisions.get(id)?.receipt?.output ?? item?.resultJson ?? item?.failureReason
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
  const decision = reactive<ApprovalDecision>({ action, pending: true })
  decisions.set(id, decision)
  try {
    decision.receipt = await (action === 'approve'
      ? approveJarvisAction(id)
      : rejectJarvisAction(id))
  } catch (error) {
    decision.error =
      error instanceof ApiError && error.status === 409
        ? '当前状态无法审批，请查看最新回执'
        : errorText(error)
  } finally {
    decision.pending = false
    void approvals.refresh()
    void events.refresh()
  }
}

async function copyText(text: string, label: string) {
  try {
    if (!navigator.clipboard) throw new Error('剪贴板不可用')
    await navigator.clipboard.writeText(text)
  } catch {
    const field = document.createElement('textarea')
    const focused = document.activeElement
    field.value = text
    field.style.position = 'fixed'
    field.style.opacity = '0'
    document.body.appendChild(field)
    try {
      field.select()
      if (!document.execCommand('copy')) throw new Error('无法复制')
    } catch {
      toast.error('复制失败，请手动选中文本')
      return
    } finally {
      field.remove()
      if (focused instanceof HTMLElement) focused.focus()
    }
  }
  toast.success(label)
}

function choosePrompt(prompt: string) {
  session.value.draft = prompt
  composer.value?.focus()
}

function addFiles(event: Event) {
  const input = event.target as HTMLInputElement
  session.value.files.push(...Array.from(input.files ?? []))
  input.value = ''
}

function isImage(file: File) {
  return file.type.startsWith('image/')
}

function encodeAttachment(file: File, signal: AbortSignal): Promise<JarvisChatAttachment> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const reader = new FileReader()
    const abort = () => reader.abort()
    signal.addEventListener('abort', abort, { once: true })
    reader.onloadend = () => signal.removeEventListener('abort', abort)
    reader.onerror = () => reject(reader.error ?? new Error('读取附件失败'))
    reader.onabort = () => reject(signal.reason)
    reader.onload = () => {
      const dataUrl = String(reader.result)
      resolve({
        kind: isImage(file) ? 'image' : 'file',
        name: file.name,
        mime: file.type || 'application/octet-stream',
        base64: dataUrl.slice(dataUrl.indexOf(',') + 1)
      })
    }
    reader.readAsDataURL(file)
  })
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

function createFrameHandler(view: SessionView, id: string, assistant: AssistantMessage) {
  const response = assistant.turn
  let reply = ''
  return (frame: JarvisSseFrame) => {
    switch (frame.type) {
      case 'turn_classified':
        view.classification = frame.classification
        break
      case 'reasoning_delta':
        response.reasoning += frame.delta
        break
      case 'text_delta':
        reply += frame.delta
        assistant.blocks = parseMarkdownBlocks(reply)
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
        void approvals.refresh()
        break
      case 'error':
        response.note = frame.message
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
    if (id === activeSessionId.value) void scrollToLatest()
  }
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
  personaName: string
) {
  const view = sessionViews.get(id)!
  const user = reactive<TimelineMessage>({
    id: clientId(),
    role: 'user',
    name: '你',
    createdAt,
    blocks: parseMarkdownBlocks(transcript)
  })
  const assistant = createAssistantMessage(createdAt, personaName)
  view.live.push(user, assistant)
  void scrollToLatest(true)
  return { user, assistant, applyFrame: createFrameHandler(view, id, assistant) }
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
      current.personaName
    ))
    if (event.type === 'kernel_event') {
      messages.applyFrame(event.event)
    } else {
      messages.user.blocks = parseMarkdownBlocks(event.transcript)
      messages.applyFrame({ type: 'turn_complete', result: event.result })
    }
  }
}

function finishVoiceTimeline(id: string, interrupted = false) {
  const current = voiceTimeline
  if (!current || id !== activeSessionId.value) return
  voiceTimeline = undefined
  if (current.messages) {
    finishAssistantTurn(
      current.messages.assistant.turn,
      interrupted || current.interrupted,
      '语音流已断开，未收到完成回执'
    )
  }
  if (!leaving) {
    void sessions.refresh()
    refreshLiveApprovals()
  }
}

async function send() {
  const view = session.value
  const id = activeSessionId.value
  const draft = view.draft.trim()
  const files = [...view.files]
  if (stream.value || savingPersona.value || view.loading || (!draft && !files.length)) return
  const text = draft || '请查看附件'
  if (files.reduce((bytes, file) => bytes + 4 * Math.ceil(file.size / 3), 0) > maxRequestBytes) {
    composerError.value = '附件超出控制台上传限制'
    return
  }

  const controller = new AbortController()
  stream.value = { sessionId: id, controller }
  composerError.value = ''
  let turn: AssistantTurn | undefined
  try {
    const attachments = await Promise.all(
      files.map((file) => encodeAttachment(file, controller.signal))
    )
    if (controller.signal.aborted) return
    const time = Date.now()
    const assistant = createAssistantMessage(time, sessionPersonaName(id))
    turn = assistant.turn
    view.live.push(
      {
        id: clientId(),
        role: 'user',
        name: '你',
        createdAt: time,
        blocks: parseMarkdownBlocks(text),
        attachments: files.map((file) => file.name)
      },
      assistant
    )
    view.draft = ''
    view.files = []
    if (id === activeSessionId.value) void scrollToLatest(true)

    await streamJarvisChat(
      { sessionId: id, text, ...(attachments.length ? { attachments } : {}) },
      { onEvent: createFrameHandler(view, id, assistant) },
      { signal: controller.signal }
    )
  } catch (error) {
    if (!controller.signal.aborted) {
      if (turn) {
        turn.status = 'failed'
        turn.note =
          error instanceof ApiError && error.status === 413
            ? '消息和附件超出控制台上传限制'
            : errorText(error)
      } else if (id === activeSessionId.value) {
        composerError.value = errorText(error)
      }
    }
  } finally {
    if (turn) finishAssistantTurn(turn, controller.signal.aborted, '对话流已断开，未收到完成回执')
    stream.value = undefined
    if (!leaving) {
      void sessions.refresh()
      void approvals.refresh()
      void events.refresh()
      if (id === activeSessionId.value) void scrollToLatest()
    }
  }
}

function handleEnter(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  void send()
}

onMounted(() => {
  compactViewport.addEventListener('change', syncSessionSidebar)
  void loadHistory(defaultSession)
  void connectLiveEvents()
})
onBeforeUnmount(() => {
  leaving = true
  compactViewport.removeEventListener('change', syncSessionSidebar)
  pageRequests.abort()
  stream.value?.controller.abort()
  for (const controller of historyControllers.values()) controller.abort()
})
</script>

<template>
  <section class="jarvis" aria-label="对话工作台">
    <header class="jarvis-toolbar">
      <div class="toolbar-session">
        <NButton
          class="sessions-toggle"
          size="small"
          circle
          quaternary
          aria-controls="jarvis-sessions"
          :aria-expanded="sessionsExpanded"
          :aria-label="sessionsExpanded ? '收起会话列表' : '展开会话列表'"
          :title="sessionsExpanded ? '收起会话列表' : '展开会话列表'"
          @click="sessionsExpanded = !sessionsExpanded"
        >
          <template #icon><PanelLeft :size="17" /></template>
        </NButton>
        <h1 class="session-title" :title="activeSessionId">{{ sessionTitle }}</h1>
        <NSelect
          class="session-persona"
          size="small"
          aria-label="当前会话人设"
          :value="selectedPersonaId"
          :options="personaOptions"
          :loading="settings.loading.value || savingPersona"
          :disabled="!personaSettings || savingPersona || Boolean(stream)"
          :title="settings.error.value || undefined"
          :consistent-menu-width="false"
          @update:value="switchSessionPersona"
        />
      </div>
      <div class="toolbar-actions">
        <RouterLink to="/personas" class="toolbar-link" aria-label="人设与绑定" title="人设与绑定">
          <Sparkles :size="15" aria-hidden="true" /><span>人设</span>
        </RouterLink>
        <RouterLink to="/devices" class="toolbar-link" aria-label="设备与任务" title="设备与任务">
          <MonitorSmartphone :size="15" aria-hidden="true" /><span>设备</span>
        </RouterLink>
        <NBadge :value="pendingCount" :max="99" :offset="[-10, 0]" type="warning" show-zero>
          <NButton
            size="small"
            secondary
            :aria-expanded="drawerOpen && drawerTab === 'approvals'"
            :aria-label="`L2 待审批，${pendingCount} 项`"
            @click="openDrawer('approvals')"
          >
            <ShieldAlert :size="15" class="toolbar-action-icon" aria-hidden="true" />
            L2 待审批
          </NButton>
        </NBadge>
        <NBadge :value="unreadEvents" :max="99" :offset="[-10, 0]" type="info">
          <NButton
            size="small"
            secondary
            :aria-expanded="drawerOpen && drawerTab === 'events'"
            :aria-label="unreadEvents ? `事件流，${unreadEvents} 条未读事件` : '事件流'"
            @click="openDrawer('events')"
          >
            <Activity :size="15" class="toolbar-action-icon" aria-hidden="true" />
            事件流
          </NButton>
        </NBadge>
      </div>
    </header>

    <div class="jarvis-workspace">
      <aside
        v-show="sessionsExpanded"
        id="jarvis-sessions"
        class="sessions-panel"
        aria-label="会话列表"
      >
        <div class="sessions-content">
          <NButton type="primary" secondary block @click="newSession">
            <template #icon><Plus :size="17" /></template>
            新会话
          </NButton>
          <NAlert v-if="sessions.error.value" type="warning" title="无法读取会话">
            {{ sessions.error.value }}
            <NButton text size="tiny" @click="sessions.refresh">重试</NButton>
          </NAlert>
          <ul class="session-list">
            <li v-for="item in sessionList" :key="item.id">
              <button
                type="button"
                :class="{ selected: item.id === activeSessionId }"
                :aria-current="item.id === activeSessionId ? 'true' : undefined"
                @click="selectSession(item.id)"
              >
                <MessageSquare :size="15" />
                <span class="session-text">
                  <strong :title="item.id">{{ item.id }}</strong>
                  <small v-if="item.lastSeq !== undefined || item.updatedAt">
                    {{ item.lastSeq === undefined ? '' : '#' + item.lastSeq }}
                    {{ formatTime(item.updatedAt) }}
                  </small>
                  <small v-else>暂无记录</small>
                </span>
              </button>
            </li>
          </ul>
        </div>
      </aside>

      <section class="chat-panel" aria-label="对话时间线与输入">
        <div
          ref="timelineElement"
          class="timeline"
          @scroll.passive="followTimeline = isNearTimelineEnd()"
        >
          <div v-if="session.classification" class="turn-classification">
            <NTag v-if="session.classification.taskFirst" type="info" size="small">Task-First</NTag>
            <NTag v-if="session.classification.mode === 'owner_direct'" size="small"
              >Owner Direct</NTag
            >
          </div>
          <NSpin v-if="session.loading" class="timeline-state" size="small" />
          <NAlert v-if="session.error" type="warning" title="无法读取对话记录">
            {{ session.error }}
            <NButton
              v-if="!session.live.length"
              text
              size="small"
              @click="loadHistory(activeSessionId)"
              >重试</NButton
            >
          </NAlert>
          <NEmpty
            v-else-if="!session.loading && !timeline.length"
            class="timeline-state"
            description="暂无对话消息"
          >
            <template #icon><MessageSquare :size="30" /></template>
          </NEmpty>
          <article
            v-for="entry in timeline"
            :key="entry.id"
            class="timeline-message"
            :class="{ 'user-message': entry.role === 'user' }"
          >
            <span v-if="entry.role === 'assistant'" class="assistant-icon"><Bot :size="17" /></span>
            <div class="message-body">
              <header class="message-meta">
                <strong>{{ entry.name }}</strong>
                <time>{{ formatTime(entry.createdAt) }}</time>
              </header>
              <details v-if="entry.turn?.reasoning" class="reasoning">
                <summary>思考过程</summary>
                <p>{{ entry.turn.reasoning }}</p>
              </details>

              <div v-if="entry.blocks.length || entry.attachments?.length" class="message-content">
                <template v-for="(block, index) in entry.blocks" :key="index">
                  <div v-if="block.type === 'code'" class="code-block">
                    <div class="code-header">
                      <NTag size="small" :bordered="false">{{ block.language || '纯文本' }}</NTag>
                      <NButton text size="small" @click="copyText(block.code, '已复制代码')">
                        <template #icon><Copy :size="14" /></template>
                        复制代码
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
                  <NTag v-for="(name, index) in entry.attachments" :key="index" size="small">
                    <template #icon><Paperclip :size="13" /></template>
                    {{ name }}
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
                  <strong>L2 高危操作确认</strong>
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
                <div class="card-actions">
                  <NButton
                    size="small"
                    type="warning"
                    :disabled="!canDecide(approval.commitmentId, 'approve')"
                    :loading="
                      decisions.get(approval.commitmentId)?.pending &&
                      decisions.get(approval.commitmentId)?.action === 'approve'
                    "
                    @click="decideApproval(approval.commitmentId, 'approve')"
                    >批准执行</NButton
                  >
                  <NButton
                    size="small"
                    secondary
                    :disabled="!canDecide(approval.commitmentId, 'reject')"
                    :loading="
                      decisions.get(approval.commitmentId)?.pending &&
                      decisions.get(approval.commitmentId)?.action === 'reject'
                    "
                    @click="decideApproval(approval.commitmentId, 'reject')"
                    >拒绝</NButton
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
          <div v-if="!session.loading && !timeline.length" class="prompts">
            <NButton
              v-for="prompt in prompts"
              :key="prompt"
              size="small"
              secondary
              round
              :disabled="stream?.sessionId === activeSessionId"
              @click="choosePrompt(prompt)"
              >{{ prompt }}</NButton
            >
          </div>
          <div v-if="session.files.length" class="attachment-list">
            <NTag v-for="(file, index) in session.files" :key="index" size="small">
              <template #icon
                ><Image v-if="isImage(file)" :size="14" /><File v-else :size="14"
              /></template>
              <span class="attachment-name" :title="file.name">{{ file.name }}</span>
              <button
                type="button"
                class="remove-attachment"
                :aria-label="'移除 ' + file.name"
                :disabled="stream?.sessionId === activeSessionId"
                @click="session.files.splice(index, 1)"
              >
                <X :size="13" />
              </button>
            </NTag>
          </div>
          <NInput
            ref="composer"
            v-model:value="session.draft"
            type="textarea"
            :maxlength="maxMessageLength"
            :autosize="{ minRows: 2, maxRows: 5 }"
            :disabled="stream?.sessionId === activeSessionId"
            :input-props="{ 'aria-label': '对话消息' }"
            :placeholder="session.files.length ? '可添加说明，也可直接发送附件' : '输入消息'"
            @keydown="handleEnter"
          />
          <p v-if="composerError" class="danger-text" role="alert">{{ composerError }}</p>
          <div class="composer-actions">
            <input ref="attachmentInput" type="file" multiple hidden @change="addFiles" />
            <NButton
              size="small"
              quaternary
              :disabled="stream?.sessionId === activeSessionId"
              @click="attachmentInput?.click()"
            >
              <template #icon><Paperclip :size="16" /></template>
              添加附件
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
              语音输入
            </NButton>
            <small class="composer-shortcut">Enter 发送 · Shift + Enter 换行</small>
            <NButton
              v-if="stream"
              size="small"
              class="composer-send"
              secondary
              type="warning"
              @click="stream.controller.abort()"
            >
              <template #icon><Square :size="14" /></template>
              停止生成
            </NButton>
            <NButton
              v-else
              size="small"
              class="composer-send"
              attr-type="submit"
              type="primary"
              :disabled="
                session.loading ||
                savingPersona ||
                !Boolean(session.draft.trim() || session.files.length)
              "
            >
              <template #icon><Send :size="16" /></template>
              发送
            </NButton>
          </div>
        </form>
      </section>
    </div>

    <NDrawer v-model:show="drawerOpen" placement="right" width="min(440px, 100vw)">
      <NDrawerContent title="实时态势与审批" closable>
        <NTabs v-model:value="drawerTab" type="line" animated>
          <NTabPane name="approvals" tab="待审批">
            <div class="drawer-list">
              <NAlert v-if="approvals.error.value" type="warning">{{
                approvals.error.value
              }}</NAlert>
              <NSpin
                v-if="approvals.loading.value && !approvalQueue.length"
                class="timeline-state"
                size="small"
              />
              <NEmpty v-else-if="!approvalQueue.length" description="暂无待审批操作" />
              <article v-for="item in approvalQueue" :key="item.id" class="approval-card">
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
                  <summary>操作参数</summary>
                  <pre>{{ approvalArguments(item.id) }}</pre>
                </details>
                <details v-if="approvalOutput(item.id)" open>
                  <summary>执行回执</summary>
                  <pre>{{ approvalOutput(item.id) }}</pre>
                </details>
                <p v-if="decisions.get(item.id)?.error" class="danger-text" role="alert">
                  {{ decisions.get(item.id)?.error }}
                </p>
                <div class="card-actions">
                  <NButton
                    size="small"
                    type="warning"
                    :disabled="!canDecide(item.id, 'approve')"
                    :loading="
                      decisions.get(item.id)?.pending &&
                      decisions.get(item.id)?.action === 'approve'
                    "
                    @click="decideApproval(item.id, 'approve')"
                    >批准执行</NButton
                  >
                  <NButton
                    size="small"
                    secondary
                    :disabled="!canDecide(item.id, 'reject')"
                    :loading="
                      decisions.get(item.id)?.pending && decisions.get(item.id)?.action === 'reject'
                    "
                    @click="decideApproval(item.id, 'reject')"
                    >拒绝</NButton
                  >
                </div>
              </article>
            </div>
          </NTabPane>

          <NTabPane name="events" tab="事件流">
            <div class="drawer-list">
              <NAlert v-if="liveStreamDisconnected" type="info"
                >实时事件流已断开，事件列表会定时刷新。</NAlert
              >
              <NAlert v-if="events.error.value" type="warning">{{ events.error.value }}</NAlert>
              <NSpin
                v-if="events.loading.value && !events.data.value"
                class="timeline-state"
                size="small"
              />
              <NEmpty v-else-if="!recentEvents.length" description="暂无最近事件" />
              <article v-for="event in recentEvents" :key="event.id" class="drawer-card">
                <header class="card-heading">
                  <strong>{{ event.title }}</strong>
                  <NTag size="small" :type="eventTypes[event.severity]">{{ event.severity }}</NTag>
                </header>
                <p>{{ event.summary }}</p>
                <small class="muted">{{ event.source }} · {{ formatTime(event.occurredAt) }}</small>
              </article>
            </div>
          </NTabPane>
        </NTabs>
        <template #footer>
          <nav class="drawer-links" aria-label="工作区页面">
            <RouterLink to="/devices">设备</RouterLink>
            <RouterLink to="/memory">记忆</RouterLink>
            <RouterLink to="/personas">人设</RouterLink>
            <RouterLink to="/system">系统</RouterLink>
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
.timeline {
  flex: 1;
  min-height: 0;
  padding: var(--sp-4) clamp(var(--sp-3), 3vw, var(--sp-6));
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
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
  border: 1px solid var(--c-border);
  border-radius: var(--radius-md);
  background: var(--c-selected);
  color: var(--c-accent);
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
.attachment-name {
  display: inline-block;
  max-width: 18ch;
  overflow: hidden;
  text-overflow: ellipsis;
  vertical-align: middle;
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
  .session-persona {
    width: 172px;
  }
}
@media (max-width: 768px) {
  .jarvis-toolbar {
    padding-inline: var(--sp-2);
  }
  .jarvis-toolbar,
  .toolbar-actions {
    gap: var(--sp-2);
  }
  .toolbar-session {
    gap: var(--sp-1);
  }
  .session-persona {
    width: clamp(78px, 25vw, 172px);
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
    max-height: min(220px, 34%);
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
