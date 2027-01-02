import { getCurrentScope, onScopeDispose, reactive, ref, watch } from 'vue'
import { authState } from './api'
import { jarvisChatStorage, jarvisChatUserKey, validChatSessionId, type PendingChatTurn } from './jarvisChatStorage'
import type {
  ActionRiskTier,
  JarvisApprovalReceipt,
  JarvisChatAttachment,
  JarvisChatAttachmentDto,
  JarvisChatInput,
  JarvisChatMessageDto,
  JarvisChatTurnStatus,
  JarvisSessionSummary,
  KernelTurnClassification,
  PendingApprovalSummary
} from './jarvisApi'
import type { MarkdownBlock } from './jarvisMarkdown'

export const defaultSession = 'default'
const liveMessageLimit = 100

export type ApprovalAction = 'approve' | 'reject'
export type ApprovalPreview = Omit<PendingApprovalSummary, 'argumentsJson'> & { argumentsJson?: string }
type ToolStatus = 'running' | 'succeeded' | 'failed' | 'unknown'

interface ToolCall {
  id: string
  name: string
  riskTier?: ActionRiskTier
  status: ToolStatus
  output?: string
}

export interface AssistantTurn {
  reasoning: string
  tools: ToolCall[]
  approvals: ApprovalPreview[]
  status: 'streaming' | 'finished' | 'stopped' | 'failed'
  note: string
}

export interface TimelineMessage {
  id: string
  seq?: number
  revision?: number
  role: JarvisChatMessageDto['role']
  name: string
  createdAt: number
  blocks: MarkdownBlock[]
  attachments?: readonly JarvisChatAttachmentDto[]
  attachmentAccessUpdated?: boolean
  notification?: JarvisChatMessageDto['notification']
  clientTurnId?: string
  turn?: AssistantTurn
}

export type AssistantMessage = TimelineMessage & { turn: AssistantTurn }

export interface DraftAttachment {
  file: File
  metadata?: JarvisChatAttachmentDto
  input?: JarvisChatAttachment
  error?: string
  reading?: boolean
}

export interface TurnRecovery {
  input: JarvisChatInput & { clientTurnId: string }
  user: TimelineMessage
  status?: JarvisChatTurnStatus
  checking?: boolean
  note?: string
}

export function rebindChatTurn<T extends JarvisChatInput>(
  input: T,
  binding: { personaId: string; revision: number } | undefined
): T {
  if (!binding || binding.revision < (input.revision ?? 0) ||
      (binding.revision === input.revision && binding.personaId === input.personaId)) return input
  return { ...input, personaId: binding.personaId, revision: binding.revision }
}

export interface SessionView {
  draft: string
  files: DraftAttachment[]
  history: TimelineMessage[]
  live: TimelineMessage[]
  recovery?: TurnRecovery
  loading: boolean
  loadingOlder: boolean
  initialized: boolean
  latestSeq: number
  historyEpoch: number
  revision?: number
  pendingHistoryUpdates: Map<string, { message: JarvisChatMessageDto; revision: number }>
  unreadReminders: number
  beforeSeq: number | null
  error: string
  composerError: string
  classification?: KernelTurnClassification
  generation?: AbortController
  scrollTop?: number
  title?: string
}

export interface ApprovalDecision {
  action: ApprovalAction
  pending: boolean
  basedOn?: number
  receipt?: JarvisApprovalReceipt
  error?: string
  conflict?: boolean
}

export function createSessionView(): SessionView {
  return {
    draft: '',
    files: [],
    history: [],
    live: [],
    loading: false,
    loadingOlder: false,
    initialized: false,
    latestSeq: 0,
    historyEpoch: 0,
    pendingHistoryUpdates: new Map(),
    unreadReminders: 0,
    beforeSeq: null,
    error: '',
    composerError: ''
  }
}

export function appendLiveMessages(view: SessionView, ...messages: TimelineMessage[]) {
  view.live.push(...messages)
  const overflow = view.live.length - liveMessageLimit
  if (overflow > 0) view.live.splice(0, overflow)
}

function createWorkspace(user: string) {
  const lifetime = new AbortController()
  const storage = jarvisChatStorage(user)
  const selected = storage.selection() ?? defaultSession
  const activeSessionId = ref(selected)
  const sessionViews = reactive(new Map([[defaultSession, createSessionView()]]))
  if (selected !== defaultSession) sessionViews.set(selected, createSessionView())
  const availableSessions = new Set([defaultSession])
  const knownSessions = reactive(new Map<string, JarvisSessionSummary>())
  const decisions = reactive(new Map<string, ApprovalDecision>())
  const streamedApprovals = reactive(new Map<string, ApprovalPreview>())
  const streamRendering = {
    flushes: new Set<() => void>(),
    onFlush: undefined as ((id: string) => void) | undefined
  }
  function select(id: string) {
    if (lifetime.signal.aborted || !validChatSessionId(id) || id === activeSessionId.value) return
    if (!sessionViews.has(id)) sessionViews.set(id, createSessionView())
    activeSessionId.value = id
    if (availableSessions.has(id)) storage.saveSelection(id)
  }
  function rememberAvailableSession(id: string) {
    if (lifetime.signal.aborted || !validChatSessionId(id) || availableSessions.has(id)) return
    availableSessions.add(id)
    if (activeSessionId.value === id) storage.saveSelection(id)
  }
  function forgetUnavailableSelection(id: string) {
    if (!lifetime.signal.aborted && !availableSessions.has(id)) storage.forgetSelection(id)
  }
  function trackTurn(turn: PendingChatTurn) {
    if (!lifetime.signal.aborted) storage.saveTurn(turn)
  }
  function finishTurn(clientTurnId: string) {
    if (!lifetime.signal.aborted) storage.forgetTurn(clientTurnId)
  }
  function dispose() {
    lifetime.abort()
    streamRendering.onFlush = undefined
    streamRendering.flushes.clear()
    for (const view of sessionViews.values()) {
      view.generation?.abort()
      Object.assign(view, createSessionView(), {
        recovery: undefined, classification: undefined, generation: undefined,
        revision: undefined, scrollTop: undefined, title: undefined
      })
    }
    sessionViews.clear()
    sessionViews.set(defaultSession, createSessionView())
    activeSessionId.value = defaultSession
    knownSessions.clear()
    decisions.clear()
    streamedApprovals.clear()
    availableSessions.clear()
  }
  return {
    activeSessionId, sessionViews, knownSessions, decisions, streamedApprovals, streamRendering,
    select, rememberAvailableSession, forgetUnavailableSelection, trackTurn, finishTurn,
    pendingTurns: () => lifetime.signal.aborted ? [] : storage.pendingTurns(),
    signal: lifetime.signal, dispose
  }
}

let retained: ReturnType<typeof createWorkspace> | undefined

function workspaceKey() {
  const identity = authState.value?.identity
  if (identity) return JSON.stringify([identity.tenantId, identity.userId, identity.sessionEpoch])
  return jarvisChatUserKey(authState.value)
}

watch(workspaceKey, () => {
  const previous = retained
  retained = undefined
  previous?.dispose()
}, { flush: 'sync' })

export function jarvisChatWorkspace() {
  const user = jarvisChatUserKey(authState.value)
  if (user) return (retained ??= createWorkspace(user))
  const workspace = createWorkspace('')
  if (getCurrentScope()) onScopeDispose(workspace.dispose)
  return workspace
}

function turnKey(message: TimelineMessage) {
  return message.clientTurnId ? `${message.role}:${message.clientTurnId}` : ''
}

export function mergeTimeline(view: SessionView): TimelineMessage[] {
  const localByTurn = new Map<string, TimelineMessage>()
  for (const item of view.live) {
    const key = turnKey(item)
    if (key) localByTurn.set(key, item)
  }
  const messages = view.history.map((saved) => {
    const key = turnKey(saved)
    const local = localByTurn.get(key)
    if (!local) return saved
    localByTurn.delete(key)
    return {
      ...saved,
      id: local.id,
      turn: local.turn,
      attachments: local.attachmentAccessUpdated ? local.attachments : saved.attachments
    }
  })
  return [...messages, ...view.live.filter((item) => !turnKey(item) || localByTurn.has(turnKey(item)))]
}
