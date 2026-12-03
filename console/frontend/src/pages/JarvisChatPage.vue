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
  NFormItem,
  NInput,
  NModal,
  NSelect,
  NSpin,
  NTabs,
  NTabPane,
  NTag,
  useMessage
} from 'naive-ui'
import {
  Bot,
  ChevronDown,
  Copy,
  File,
  Image,
  List,
  MessageSquare,
  PanelRight,
  Paperclip,
  Plus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Unplug,
  X
} from 'lucide-vue-next'
import JarvisSettingsPanel from '../components/JarvisSettingsPanel.vue'
import JarvisVoiceBar from '../components/JarvisVoiceBar.vue'
import { ApiError } from '../lib/api'
import { clientId } from '../lib/clientId'
import { errorText, useOpsResource } from '../lib/operations'
import {
  approveJarvisAction,
  fetchJarvisApprovals,
  fetchJarvisDevices,
  fetchJarvisEvents,
  fetchJarvisMessages,
  fetchJarvisSessions,
  pairJarvisDevice,
  rejectJarvisAction,
  revokeJarvisDevice,
  streamJarvisChat,
  type ActionRiskTier,
  type DevicePlatformKind,
  type JarvisApprovalItem,
  type JarvisApprovalReceipt,
  type JarvisChatAttachment,
  type JarvisChatMessageDto,
  type JarvisDevicePairing,
  type JarvisDeviceSummary,
  type JarvisEvent,
  type JarvisSseFrame,
  type KernelTurnClassification,
  type PendingApprovalSummary
} from '../lib/jarvisApi'
import { parseMarkdownBlocks, type MarkdownBlock } from '../lib/jarvisMarkdown'
import {
  streamJarvisLiveEvents,
  type JarvisLiveStreamEvent,
  type VoiceSessionEvent
} from '../lib/jarvisPhase5Api'

type DrawerTab = 'approvals' | 'devices' | 'events' | 'settings'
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
const platforms: { value: DevicePlatformKind; label: string }[] = [
  { value: 'linux_server', label: 'Linux 服务器' },
  { value: 'nas', label: 'NAS' },
  { value: 'windows_pc', label: 'Windows' },
  { value: 'macos_pc', label: 'macOS' },
  { value: 'android', label: 'Android' },
  { value: 'ios', label: 'iOS' },
  { value: 'smart_home', label: '智能家居' },
  { value: 'custom', label: '自定义' }
]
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
const devices = useOpsResource((signal) => fetchJarvisDevices({ signal }), 10000)
const events = useOpsResource((signal) => fetchJarvisEvents(eventLimit, { signal }), 10000)

const sessionViews = reactive(new Map([[defaultSession, createSessionView()]]))
const activeSessionId = ref(defaultSession)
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
const sessionsExpanded = ref(false)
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

const revokedDevices = reactive(new Map<string, number>())
const revoking = reactive(new Set<string>())
const connectedDevices = computed(() =>
  (devices.data.value ?? []).filter(
    (device) => revokedDevices.get(device.deviceId) !== device.connectedAt
  )
)
const liveEventController = new AbortController()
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
const pairingOpen = ref(false)
const pairingBusy = ref(false)
const pairingError = ref('')
const pairingTicket = shallowRef<JarvisDevicePairing>()
const pairingForm = reactive({
  deviceId: '',
  name: '',
  platform: 'linux_server' as DevicePlatformKind
})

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
            : message.role === 'assistant'
              ? '贾维斯'
              : message.senderName,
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
  sessionsExpanded.value = false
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
  if (tab === 'devices') void devices.refresh()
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
  const { signal } = liveEventController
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

function openPairing() {
  pairingForm.deviceId = ''
  pairingForm.name = ''
  pairingForm.platform = 'linux_server'
  pairingError.value = ''
  pairingOpen.value = true
}

watch(pairingOpen, (open) => {
  if (!open) pairingTicket.value = undefined
})

async function pairDevice() {
  const deviceId = pairingForm.deviceId.trim()
  const name = pairingForm.name.trim()
  if (!deviceId || !name || pairingBusy.value || pairingTicket.value) return
  pairingBusy.value = true
  pairingError.value = ''
  try {
    pairingTicket.value = await pairJarvisDevice({ deviceId, name, platform: pairingForm.platform })
    void events.refresh()
  } catch (error) {
    pairingError.value = errorText(error)
  } finally {
    pairingBusy.value = false
  }
}

async function revokeDevice(device: JarvisDeviceSummary) {
  if (revoking.has(device.deviceId)) return
  revoking.add(device.deviceId)
  try {
    const result = await revokeJarvisDevice(device.deviceId)
    if (!result.revoked) throw new Error('设备已断开或已吊销')
    revokedDevices.set(device.deviceId, device.connectedAt)
    toast.success('已吊销设备')
  } catch (error) {
    toast.error(errorText(error))
  } finally {
    revoking.delete(device.deviceId)
    void devices.refresh()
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

function createAssistantMessage(createdAt: number) {
  return reactive<AssistantMessage>({
    id: clientId(),
    role: 'assistant',
    name: '贾维斯',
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

function createVoiceMessages(id: string, transcript: string, createdAt: number) {
  const view = sessionViews.get(id)!
  const user = reactive<TimelineMessage>({
    id: clientId(),
    role: 'user',
    name: '你',
    createdAt,
    blocks: parseMarkdownBlocks(transcript)
  })
  const assistant = createAssistantMessage(createdAt)
  view.live.push(user, assistant)
  void scrollToLatest(true)
  return { user, assistant, applyFrame: createFrameHandler(view, id, assistant) }
}

function applyVoiceEvent(id: string, event: VoiceSessionEvent) {
  if (leaving || id !== activeSessionId.value) return
  const current = (voiceTimeline ??= { transcript: '', interrupted: false })
  if (event.type === 'asr_final') current.transcript = event.text
  if (event.type === 'barge_in' || (event.type === 'state_changed' && event.to === 'interrupted')) {
    current.interrupted = true
  }
  if (event.type === 'error') current.messages?.applyFrame(event)
  if (event.type === 'kernel_event' || event.type === 'turn_complete') {
    if (event.type === 'turn_complete') current.transcript = event.transcript
    const messages = (current.messages ??= createVoiceMessages(id, current.transcript, event.at))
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
  const text = view.draft.trim()
  const files = [...view.files]
  if (stream.value || view.loading || !text) return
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
    const assistant = createAssistantMessage(time)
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
      void devices.refresh()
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
  void loadHistory(defaultSession)
  void connectLiveEvents()
})
onBeforeUnmount(() => {
  leaving = true
  liveEventController.abort()
  stream.value?.controller.abort()
  for (const controller of historyControllers.values()) controller.abort()
})
</script>

<template>
  <section class="jarvis" aria-labelledby="jarvis-title">
    <header class="jarvis-header">
      <div class="jarvis-heading">
        <span class="jarvis-mark"><Sparkles :size="23" /></span>
        <div class="heading-text">
          <h1 id="jarvis-title">贾维斯</h1>
          <p :title="activeSessionId">
            当前会话 <strong>{{ activeSessionId }}</strong>
          </p>
        </div>
      </div>
      <div class="header-actions">
        <NTag v-if="session.classification?.taskFirst" type="info" size="small">Task-First</NTag>
        <NTag v-if="session.classification?.mode === 'owner_direct'" size="small"
          >Owner Direct</NTag
        >
        <NBadge :value="unreadEvents" :max="99" type="info">
          <NButton
            secondary
            :aria-expanded="drawerOpen"
            :aria-label="unreadEvents ? `控制面板，${unreadEvents} 条未读事件` : undefined"
            @click="drawerOpen = !drawerOpen"
          >
            <template #icon><PanelRight :size="17" /></template>
            控制面板
          </NButton>
        </NBadge>
      </div>
    </header>

    <div class="jarvis-workspace">
      <aside class="sessions-panel" aria-label="贾维斯会话">
        <button
          class="sessions-toggle"
          type="button"
          aria-controls="jarvis-sessions"
          :aria-expanded="sessionsExpanded"
          @click="sessionsExpanded = !sessionsExpanded"
        >
          <List :size="17" />
          会话
          <ChevronDown :size="16" :class="{ expanded: sessionsExpanded }" />
        </button>
        <div id="jarvis-sessions" class="sessions-content" :class="{ expanded: sessionsExpanded }">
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
          <div class="session-metrics">
            <button type="button" @click="openDrawer('devices')">
              <Unplug :size="15" /> 在线设备
              <NTag size="small" type="success">{{
                devices.data.value ? connectedDevices.length : '—'
              }}</NTag>
            </button>
            <button type="button" @click="openDrawer('approvals')">
              <ShieldAlert :size="15" /> L2 待审批
              <NTag size="small" type="warning">{{
                approvals.data.value || pendingCount ? pendingCount : '—'
              }}</NTag>
            </button>
          </div>
        </div>
      </aside>

      <section class="chat-panel" aria-label="贾维斯对话">
        <div
          ref="timelineElement"
          class="timeline"
          @scroll.passive="followTimeline = isNearTimelineEnd()"
        >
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
          <JarvisVoiceBar
            :key="activeSessionId"
            :session-id="activeSessionId"
            :disabled="Boolean(stream) || session.loading"
            v-on="voiceListeners"
          />
          <div class="prompts">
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
            :placeholder="session.files.length ? '输入消息以发送附件' : '输入消息'"
            @keydown="handleEnter"
          />
          <p v-if="composerError" class="danger-text" role="alert">{{ composerError }}</p>
          <div class="composer-actions">
            <input ref="attachmentInput" type="file" multiple hidden @change="addFiles" />
            <NButton
              quaternary
              :disabled="stream?.sessionId === activeSessionId"
              @click="attachmentInput?.click()"
            >
              <template #icon><Paperclip :size="16" /></template>
              添加附件
            </NButton>
            <small class="composer-shortcut">Enter 发送 · Shift + Enter 换行</small>
            <NButton v-if="stream" secondary type="warning" @click="stream.controller.abort()">
              <template #icon><Square :size="14" /></template>
              停止生成
            </NButton>
            <NButton
              v-else
              attr-type="submit"
              type="primary"
              :disabled="session.loading || !session.draft.trim()"
            >
              <template #icon><Send :size="16" /></template>
              发送
            </NButton>
          </div>
        </form>
      </section>
    </div>

    <NDrawer v-model:show="drawerOpen" placement="right" width="min(460px, 100vw)">
      <NDrawerContent title="贾维斯控制面板" closable>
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

          <NTabPane name="devices" tab="设备节点">
            <div class="drawer-list">
              <NButton type="primary" secondary block @click="openPairing">
                <template #icon><Plus :size="17" /></template>
                配对新设备
              </NButton>
              <NAlert v-if="devices.error.value" type="warning">{{ devices.error.value }}</NAlert>
              <NSpin
                v-if="devices.loading.value && !devices.data.value"
                class="timeline-state"
                size="small"
              />
              <NEmpty v-else-if="!connectedDevices.length" description="暂无在线设备" />
              <article
                v-for="device in connectedDevices"
                :key="device.deviceId"
                class="drawer-card"
              >
                <header class="card-heading">
                  <strong>{{ device.name }}</strong>
                  <NTag size="small" type="success">在线</NTag>
                </header>
                <p class="muted">
                  {{
                    platforms.find((item) => item.value === device.platform)?.label ??
                    device.platform
                  }}
                  · {{ device.deviceId }}
                </p>
                <small class="muted">最近心跳 {{ formatTime(device.lastHeartbeatAt) }}</small>
                <ul v-if="device.capabilities.length" class="capabilities">
                  <li
                    v-for="capability in device.capabilities"
                    :key="capability.name"
                    :title="capability.description"
                  >
                    <span>{{ capability.name }}</span>
                    <NTag
                      size="small"
                      :type="riskTiers[capability.declaredRiskTier ?? 'L2_CONFIRM_REQUIRED'].type"
                      >{{
                        riskTiers[capability.declaredRiskTier ?? 'L2_CONFIRM_REQUIRED'].label
                      }}</NTag
                    >
                  </li>
                </ul>
                <NButton
                  size="small"
                  type="error"
                  secondary
                  :loading="revoking.has(device.deviceId)"
                  @click="revokeDevice(device)"
                >
                  一键吊销
                </NButton>
              </article>
            </div>
          </NTabPane>

          <NTabPane name="events" :tab="unreadEvents ? `事件流 (${unreadEvents})` : '事件流'">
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

          <NTabPane name="settings" tab="设置" display-directive="show:lazy">
            <JarvisSettingsPanel />
          </NTabPane>
        </NTabs>
      </NDrawerContent>
    </NDrawer>

    <NModal
      v-model:show="pairingOpen"
      preset="card"
      title="配对新设备"
      class="pairing-modal"
      :closable="!pairingBusy"
      :close-on-esc="!pairingBusy"
      :mask-closable="!pairingBusy"
    >
      <div v-if="pairingTicket" class="pairing-result">
        <p>一次性配对码</p>
        <code>{{ pairingTicket.pairingCode }}</code>
        <small class="muted">{{ formatTime(pairingTicket.expiresAt) }} 到期</small>
        <NButton secondary @click="copyText(pairingTicket.pairingCode, '已复制配对码')">
          <template #icon><Copy :size="15" /></template>
          复制配对码
        </NButton>
      </div>
      <form v-else @submit.prevent="pairDevice">
        <NFormItem label="设备 ID">
          <NInput
            v-model:value="pairingForm.deviceId"
            placeholder="例如 nas-home"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem label="设备名称">
          <NInput
            v-model:value="pairingForm.name"
            placeholder="例如 家庭 NAS"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NFormItem label="平台">
          <NSelect
            v-model:value="pairingForm.platform"
            :options="platforms"
            :disabled="pairingBusy"
          />
        </NFormItem>
        <NAlert v-if="pairingError" type="error">{{ pairingError }}</NAlert>
        <NButton
          type="primary"
          attr-type="submit"
          :disabled="!pairingForm.name.trim() || !pairingForm.deviceId.trim()"
          :loading="pairingBusy"
          >生成配对码</NButton
        >
      </form>
    </NModal>
  </section>
</template>

<style scoped>
.jarvis {
  min-width: 0;
}
.jarvis-header,
.jarvis-heading,
.header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}
.jarvis-header {
  justify-content: space-between;
  margin-bottom: 18px;
}
.jarvis-heading,
.heading-text {
  min-width: 0;
}
.jarvis-mark,
.assistant-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 46px;
  height: 46px;
  border: 1px solid var(--c-border);
  border-radius: 13px;
  background: var(--c-selected);
  color: var(--c-accent);
}
.heading-text p {
  max-width: min(46ch, 50vw);
  overflow: hidden;
  color: var(--c-muted);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.heading-text strong {
  color: var(--c-text);
  font-weight: 500;
}
.header-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.jarvis-workspace {
  display: grid;
  grid-template-columns: minmax(180px, 220px) minmax(0, 1fr);
  gap: 14px;
  height: max(530px, calc(100dvh - 190px));
}
.sessions-panel,
.chat-panel {
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--c-border);
  border-radius: 13px;
  background: var(--c-panel);
}
.sessions-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  padding: 13px;
}
.session-list,
.capabilities {
  margin: 0;
  padding: 0;
  list-style: none;
}
.session-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
}
.session-list button,
.session-metrics button,
.sessions-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px;
  color: var(--c-text);
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  text-align: left;
}
.session-list button {
  margin-bottom: 3px;
}
.sessions-toggle {
  display: none;
}
.session-list button:hover,
.session-metrics button:hover {
  background: var(--c-soft);
}
.session-list button.selected {
  border-color: var(--c-border);
  background: var(--c-selected);
}
.session-list svg,
.session-metrics svg,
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
.session-metrics {
  padding-top: 8px;
  border-top: 1px solid var(--c-border);
}
.session-metrics button {
  font-size: 12px;
}
.session-metrics .n-tag {
  margin-left: auto;
}
.chat-panel {
  display: grid;
  grid-template-rows: minmax(0, 1fr) auto;
}
.timeline {
  padding: clamp(13px, 2.3vw, 26px);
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
  gap: 10px;
  margin: 0 auto 22px;
  max-width: 920px;
}
.timeline-message:last-child {
  margin-bottom: 0;
}
.assistant-icon {
  width: 30px;
  height: 30px;
  border-radius: 9px;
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
.attachment-list {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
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
  gap: 9px;
  padding: 12px clamp(10px, 2vw, 22px);
  border-top: 1px solid var(--c-border);
}
.composer-actions {
  justify-content: space-between;
}
.composer-shortcut {
  margin-right: auto;
  color: var(--c-muted);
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
.drawer-list,
.pairing-result {
  display: grid;
  gap: 12px;
  padding-top: 6px;
}
.drawer-card > .n-button,
.pairing-result > .n-button {
  justify-self: start;
}
.capabilities li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
}
.pairing-modal {
  width: min(420px, calc(100vw - 28px));
}
.pairing-modal :is(form > .n-alert, form > .n-button) {
  margin-top: 8px;
}
.pairing-result code {
  padding: 9px 12px;
  border: 1px solid var(--c-border);
  border-radius: 8px;
  background: var(--c-soft);
  overflow-wrap: anywhere;
  user-select: all;
}
@media (max-width: 720px) {
  .jarvis-workspace {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
    gap: 9px;
    height: max(480px, calc(100dvh - 175px));
  }
  .sessions-toggle {
    display: flex;
    padding: 9px 12px;
  }
  .sessions-toggle svg:last-child {
    margin-left: auto;
  }
  .sessions-toggle .expanded {
    rotate: 180deg;
  }
  .sessions-content:not(.expanded) {
    display: none;
  }
  .sessions-content {
    height: auto;
    padding-top: 5px;
  }
  .session-list {
    max-height: 140px;
  }
  .session-metrics {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .composer-shortcut {
    display: none;
  }
}
@media (max-width: 450px) {
  .jarvis-header {
    flex-wrap: wrap;
    gap: 9px;
    margin-bottom: 12px;
  }
  .header-actions {
    justify-content: flex-start;
  }
  .jarvis-mark {
    width: 38px;
    height: 38px;
  }
  .heading-text p {
    max-width: calc(100vw - 86px);
  }
}
</style>
