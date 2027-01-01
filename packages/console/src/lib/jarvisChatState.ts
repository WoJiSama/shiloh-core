import { reactive, ref, watch } from 'vue'
import { WEB_SESSION_ID_PATTERN } from '../../../plugin-sdk/contracts/jarvisWeb'
import { authState } from './api'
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

function authKey() {
  const state = authState.value
  if (state?.identity) {
    const { tenantId, userId, sessionEpoch } = state.identity
    return 'user:' + JSON.stringify([tenantId, userId, sessionEpoch])
  }
  if (state?.username) return `user:${state.username}`
  if (state?.tokenWorks) {
    try {
      return `token:${localStorage.getItem('shiloh-console-token') ?? ''}`
    } catch {
      return 'token:'
    }
  }
  return ''
}

function storedSelection(key: string) {
  if (!key.startsWith('user:')) return defaultSession
  try {
    const id = sessionStorage.getItem(`shiloh-chat-selection:${key}`)
    if (id && WEB_SESSION_ID_PATTERN.test(id)) return id
  } catch {
    /* The session remains available through the address when storage is blocked. */
  }
  return defaultSession
}

function createWorkspace(key: string) {
  const selected = storedSelection(key)
  const activeSessionId = ref(selected)
  const sessionViews = reactive(new Map([[defaultSession, createSessionView()]]))
  if (selected !== defaultSession) sessionViews.set(selected, createSessionView())
  const knownSessions = reactive(new Map<string, JarvisSessionSummary>())
  const decisions = reactive(new Map<string, ApprovalDecision>())
  const streamedApprovals = reactive(new Map<string, ApprovalPreview>())
  const streamRendering = {
    flushes: new Set<() => void>(),
    onFlush: undefined as ((id: string) => void) | undefined
  }
  function select(id: string) {
    if (!sessionViews.has(id)) sessionViews.set(id, createSessionView())
    activeSessionId.value = id
    if (!key.startsWith('user:')) return
    try {
      sessionStorage.setItem(`shiloh-chat-selection:${key}`, id)
    } catch {
      /* Continue with the in-memory session and address. */
    }
  }
  return { activeSessionId, sessionViews, knownSessions, decisions, streamedApprovals, streamRendering, select }
}

let retained: ReturnType<typeof createWorkspace> | undefined
let retainedKey = ''

function clearWorkspace() {
  for (const view of retained?.sessionViews.values() ?? []) view.generation?.abort()
  retained = undefined
  const key = retainedKey
  retainedKey = ''
  if (!key.startsWith('user:')) return
  try {
    sessionStorage.removeItem(`shiloh-chat-selection:${key}`)
  } catch {
    /* Access to storage is optional. */
  }
}

watch(authKey, clearWorkspace, { flush: 'sync' })

export function jarvisChatWorkspace() {
  const key = authKey()
  if (!key) return createWorkspace(key)
  if (retainedKey !== key) clearWorkspace()
  retainedKey = key
  return (retained ??= createWorkspace(key))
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
