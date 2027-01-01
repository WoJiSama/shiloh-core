import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { AddressInfo } from 'node:net'
import { dirname, join, relative, resolve } from 'node:path'
import type { DeviceGatewayFrame, ShilohMoodKind } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type { PcDesktopDiskInfo, PcDesktopProcessInfo, PcDesktopScreenCapture, PcDesktopWindowInfo } from '../../../contracts/pcDesktopNode.js'
import { companionDisplayText } from '../../../../plugin-sdk/modules/devices/domain/companionPresentation.js'
import { parseDeviceGatewayFrame } from '../../../../plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { pcCompanionContentSecurityPolicy, pcCompanionHtml } from './pcCompanionUi.js'
import type { PcDesktopNodeHandle } from './pcDesktopNode.js'

export { pcCompanionContentSecurityPolicy } from './pcCompanionUi.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>
type Attachment = NonNullable<Frame<'client_prompt'>['attachments']>[number]
type ReplyApproval = NonNullable<Frame<'client_reply'>['pendingApprovals']>[number]
type PendingApproval = ReplyApproval & Partial<Frame<'companion_state'>['pendingApprovals'][number]>
type RecentTask = Omit<Frame<'companion_state'>['recentTasks'][number], 'targetDeviceId'> & { readonly targetDeviceId?: string }
type Presence = Omit<Frame<'presence_hint'>, 'type'>
type Mood = Omit<Frame<'companion_mood'>, 'type'>
type ToolStep = Pick<Frame<'client_tool_event'>, 'toolCallId' | 'toolName' | 'phase' | 'summary' | 'ts'>
type Notification = Frame<'ui_notify'> & { readonly ts: number }
type EventName = 'state' | 'message' | 'presence' | 'notify' | 'task_progress' |
  'stream_delta' | 'tool_event' | 'mood' | 'bubble' | 'history' | 'avatar_updated'

interface CompanionMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly author: string
  readonly text: string
  readonly status?: Frame<'client_reply'>['status'] | 'streaming'
  readonly streaming?: boolean
  readonly toolSteps?: readonly ToolStep[]
  readonly attachments?: readonly (Omit<Attachment, 'base64'> & { readonly previewUrl?: string })[]
  readonly pendingApprovals?: readonly ReplyApproval[]
  readonly ts: number
}

interface TranscriptMessage extends CompanionMessage {
  readonly historyId?: string
  readonly promptText?: string
}

export interface PcCompanionServerOptions {
  readonly deviceId: string
  readonly deviceName: string
  readonly hubConsoleUrl: string
  readonly node: PcDesktopNodeHandle
  readonly port?: number
  readonly sessionFile?: string
  readonly allowScreenCapture?: boolean
  readonly captureScreen?: () => Promise<PcDesktopScreenCapture>
  readonly readClipboard?: () => Promise<string>
  readonly readActiveWindow?: () => Promise<PcDesktopWindowInfo>
  readonly avatarsDir?: string
  readonly readSystemInfo?: () => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>
  readonly listProcesses?: (options?: { sortBy?: 'memory' | 'cpu'; limit?: number }) => readonly PcDesktopProcessInfo[] | Promise<readonly PcDesktopProcessInfo[]>
  readonly listDisks?: () => readonly PcDesktopDiskInfo[] | Promise<readonly PcDesktopDiskInfo[]>
  readonly onExternalWindowUpdated?: (windowInfo: PcDesktopWindowInfo) => void
  readonly now?: () => number
}

export interface PcCompanionServerHandle {
  readonly port: number
  readonly token: string
  readonly url: string
  setConnected(connected: boolean): void
  handleClientStreamDelta(frame: Frame<'client_stream_delta'>): void
  handleClientToolEvent(frame: Frame<'client_tool_event'>): void
  handleClientReply(frame: Frame<'client_reply'>): void
  handleCompanionMood(frame: Frame<'companion_mood'>): void
  handleCompanionBubble(frame: Frame<'companion_bubble'>): void
  handleCompanionHistory(frame: Frame<'companion_history'>): void
  handleCompanionState(frame: Frame<'companion_state'>): void
  handleTaskProgress(frame: Frame<'task_progress'>): void
  handlePresenceHint(frame: Frame<'presence_hint'>): void
  handleUiNotify(frame: Frame<'ui_notify'>): void
  close(): Promise<void>
}

const cookieName = 'shiloh_companion'
const maxPromptBytes = 8 * 1024 * 1024
const maxJsonBytes = 64 * 1024
const maxAvatarBodyBytes = 3 * 1024 * 1024
const maxAvatarBytes = 2 * 1024 * 1024
const maxPreviewBytes = 12 * 1024 * 1024
const maxExternalWindowAgeMs = 5 * 60_000
const externalWindowFutureSkewMs = 5_000
const historyMatchWindowMs = 5 * 60_000
const maxMessages = 80
const maxTranscripts = 8
const maxToolSteps = 16
const maxBubbles = 20
const maxRecentTasks = 40
const maxReplyApprovals = 80
const maxEventStreams = 16
const avatarMoods = ['idle', 'happy', 'thinking', 'working', 'alert', 'sleepy'] as const satisfies readonly ShilohMoodKind[]
const supportedMoods = [...avatarMoods, 'curious', 'amused', 'cozy', 'focused'] as const satisfies readonly ShilohMoodKind[]
const avatarExtensions = ['gif', 'webp', 'png'] as const
type AvatarExtension = typeof avatarExtensions[number]
type RasterImage = { readonly bytes: Buffer; readonly mime: string }

class HttpError extends Error {
  constructor(readonly status: number, code: string) {
    super(code)
  }
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

function loopbackOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    const { hostname } = url
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash &&
        (hostname === 'localhost' || hostname === '[::1]' || isIPv4(hostname) && hostname.startsWith('127.'))) {
      return url.origin
    }
  } catch { /* Invalid origins are rejected. */ }
  return undefined
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > maxBytes) throw new HttpError(413, 'payload_too_large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) throw new HttpError(413, 'payload_too_large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  let data: unknown
  try { data = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) } catch { throw new HttpError(400, 'invalid_json') }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'invalid_request')
  return data as Record<string, unknown>
}

function readFrame<T extends 'client_prompt' | 'task_submit' | 'approval_decision' | 'companion_set_session' | 'companion_request_history' | 'companion_presence'>(
  input: { type: T } & Record<string, unknown>,
): Frame<T> {
  try { return parseDeviceGatewayFrame(input) as Frame<T> } catch { throw new HttpError(400, 'invalid_request') }
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

async function writeAtomicFile(filePath: string, contents: string | Buffer): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(contents)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, filePath)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function removeSessionFile(filePath: string, contents: string): Promise<void> {
  try {
    if (await readFile(filePath, 'utf8') === contents) await rm(filePath, { force: true })
  } catch (error) {
    if (!isMissing(error)) throw error
  }
}

function personaSlug(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/u.test(value) || value.includes('..') || value.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(value)) return undefined
  return value
}

function isAvatarMood(value: unknown): value is ShilohMoodKind {
  return supportedMoods.some(mood => mood === value)
}

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function avatarExtension(bytes: Buffer): AvatarExtension | undefined {
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'png'
  const gif = bytes.toString('latin1', 0, 6)
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'gif'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return undefined
}

function sendImage(response: ServerResponse, image: RasterImage): void {
  response.writeHead(200, { 'Content-Type': image.mime, 'Content-Length': image.bytes.length })
  response.end(image.bytes)
}

async function avatarDirectory(root: string, persona: string, create: boolean): Promise<string> {
  if (!(await lstat(root)).isDirectory()) throw new HttpError(400, 'invalid_avatar_path')
  const parent = await realpath(root)
  const directory = join(parent, persona)
  if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error?.code !== 'EEXIST') throw error
  })
  if (!(await lstat(directory)).isDirectory() || relative(directory, await realpath(directory)) !== '') {
    throw new HttpError(400, 'invalid_avatar_path')
  }
  return directory
}

async function readAvatar(root: string, persona: string, mood: ShilohMoodKind, headerOnly = false): Promise<RasterImage | undefined> {
  let directory: string
  try { directory = await avatarDirectory(root, persona, false) } catch { return undefined }
  for (const extension of avatarExtensions) {
    const path = join(directory, `${mood}.${extension}`)
    try {
      const entry = await lstat(path)
      if (!entry.isFile() || entry.nlink > 1 || entry.size > maxAvatarBytes || relative(path, await realpath(path)) !== '') continue
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev || stat.size !== entry.size) continue
        const bytes = Buffer.alloc(headerOnly ? Math.min(entry.size, 12) : entry.size)
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
        if (bytesRead === bytes.length && avatarExtension(bytes) === extension) return { bytes, mime: `image/${extension}` }
      } finally { await file.close() }
    } catch { /* Missing or unreadable skins fall through. */ }
  }
  return undefined
}

function externalWindow(body: Record<string, unknown>, now: number): PcDesktopWindowInfo {
  const { appName, title, pid, capturedAt = now } = body
  if (typeof appName !== 'string' || appName.length > 256 || typeof title !== 'string' || title.length > 1024 ||
      typeof capturedAt !== 'number' || !Number.isSafeInteger(capturedAt) || capturedAt < 0 || capturedAt > now + externalWindowFutureSkewMs ||
      pid !== undefined && (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > 0xffffffff)) {
    throw new HttpError(400, 'invalid_request')
  }
  const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  const app = clean(appName)
  if (!app) throw new HttpError(400, 'invalid_request')
  return { appName: app, title: clean(title), ...(pid === undefined ? {} : { pid }), capturedAt }
}

function isCompanionWindow(window: PcDesktopWindowInfo): boolean {
  return window.appName.toLowerCase() === 'shilohcompanion'
}

function publicMessage({ historyId: _historyId, promptText: _promptText, ...message }: TranscriptMessage): CompanionMessage {
  return message
}

function reconcileHistory(records: Frame<'companion_history'>['messages'], previous: readonly TranscriptMessage[],
  outstanding: ReadonlyMap<string, string>, ts: number): TranscriptMessage[] {
  const unique = [...new Map(records.map(record => [record.id, record])).values()]
  const knownIds = new Map(previous.map(message => [message.historyId ?? message.id, message]))
  const newRecords = unique.filter(record => !knownIds.has(record.id))
  const candidates = previous.filter(message => !message.historyId && !message.streaming &&
    (message.promptText !== undefined || message.role === 'assistant' && !!message.text))
  const textByCandidate = new Map(candidates.map(message => [message,
    message.promptText === undefined ? message.text : companionDisplayText(message.promptText, undefined, 16_000)]))
  // SQLite assigns its own IDs. Carry local decorations over only for an unambiguous recent match.
  const matches = (record: CompanionMessage, message: TranscriptMessage) => record.role === message.role &&
    record.text === textByCandidate.get(message) && (record.role === 'user' || record.author === message.author) &&
    Math.abs(record.ts - message.ts) <= historyMatchWindowMs
  const retained = new Set<TranscriptMessage>()
  const history = unique.map(record => {
    let local = knownIds.get(record.id)
    if (!local) {
      const matching = candidates.filter(candidate => matches(record, candidate))
      if (matching.length === 1 && newRecords.filter(other => matches(other, matching[0]!)).length === 1) local = matching[0]
    }
    if (!local || local.streaming) return { ...record, historyId: record.id }
    retained.add(local)
    const { id, attachments, toolSteps, status, streaming, pendingApprovals } = local
    return { ...record, id, historyId: record.id, ...(attachments && { attachments }), ...(toolSteps && { toolSteps }),
      ...(status && { status }), ...(streaming !== undefined && { streaming }), ...(pendingApprovals && { pendingApprovals }) }
  })
  const live = previous.filter(message => !retained.has(message) && (message.streaming || outstanding.has(message.id) ||
    !message.historyId && (message.ts > ts || message.status === 'failed' || message.status === 'awaiting_approval')))
  return [...history, ...live].slice(-maxMessages)
}

export async function createPcCompanionServer(options: PcCompanionServerOptions): Promise<PcCompanionServerHandle> {
  const { deviceId, deviceName, hubConsoleUrl, node, port = 17890, now = Date.now,
    captureScreen, readClipboard, readActiveWindow, readSystemInfo, listProcesses, listDisks } = options
  const consoleUrl = new URL(hubConsoleUrl)
  if ((consoleUrl.protocol !== 'http:' && consoleUrl.protocol !== 'https:') || consoleUrl.username || consoleUrl.password) {
    throw new TypeError('Invalid Hub console URL')
  }
  const sessionFile = options.sessionFile === undefined ? undefined : resolve(options.sessionFile)
  const avatarsDir = options.avatarsDir === undefined ? undefined : resolve(options.avatarsDir)
  const token = randomBytes(32).toString('hex')
  const tokenBytes = Buffer.from(token, 'hex')
  const clients = new Set<ServerResponse>()
  const transcripts = new Map<string, TranscriptMessage[]>()
  const requestSessions = new Map<string, string>()
  const previews = new Map<string, RasterImage>()
  let hasAuthoritativeMood = false
  let avatarWrites = Promise.resolve()
  const startedAt = now()
  const state = {
    deviceId, deviceName, hubConsoleUrl,
    allowScreenCapture: options.allowScreenCapture === true && captureScreen !== undefined,
    connected: node.getStatus().connected,
    activeSessionId: 'default',
    personaId: 'default',
    personaName: 'Hespera',
    mood: { mood: 'idle', activity: 'idle', personaId: 'default', personaName: 'Hespera', ts: startedAt } as Mood,
    presence: { state: 'idle', ts: startedAt } as Presence,
    availablePersonas: [] as NonNullable<Frame<'companion_state'>['availablePersonas']>,
    availableSessions: [] as NonNullable<Frame<'companion_state'>['availableSessions']>,
    checkInBubblesEnabled: false,
    devices: [] as Frame<'companion_state'>['devices'],
    pendingApprovals: [] as readonly PendingApproval[],
    recentTasks: [] as readonly RecentTask[],
    get messages() { return (transcripts.get(this.activeSessionId) ?? []).map(publicMessage) },
    bubbles: [] as Frame<'companion_bubble'>[],
    notifications: [] as Notification[],
    lastExternalWindow: null as PcDesktopWindowInfo | null,
    avatarVersion: 0,
  }

  function validToken(value: unknown): boolean {
    return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) && timingSafeEqual(tokenBytes, Buffer.from(value, 'hex'))
  }

  function writeEvent(response: ServerResponse, data: string): void {
    if (response.writableLength > maxPromptBytes) response.destroy()
    else if (!response.destroyed && !response.writableEnded) response.write(data)
  }

  function broadcast(event: EventName, data: unknown): void {
    if (!clients.size) return
    const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) writeEvent(client, message)
  }

  function subscribe(response: ServerResponse): void {
    if (clients.size >= maxEventStreams) throw new HttpError(503, 'event_stream_limit')
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' })
    clients.add(response)
    response.once('close', () => clients.delete(response))
    writeEvent(response, `event: state\ndata: ${JSON.stringify(state)}\n\n`)
  }

  function saveTranscript(sessionId: string, messages: TranscriptMessage[]): void {
    transcripts.delete(sessionId)
    transcripts.set(sessionId, messages.slice(-maxMessages))
    if (transcripts.size > maxTranscripts) {
      const oldest = [...transcripts.keys()].find(id => id !== state.activeSessionId)!
      transcripts.delete(oldest)
    }
    if (previews.size) {
      const retained = new Set<string>()
      for (const transcript of transcripts.values()) {
        for (const message of transcript) {
          for (const attachment of message.attachments ?? []) {
            if (attachment.previewUrl) retained.add(attachment.previewUrl)
          }
        }
      }
      let bytes = 0
      for (const [url, image] of [...previews].reverse()) {
        if (!retained.has(url) || bytes + image.bytes.length > maxPreviewBytes) previews.delete(url)
        else bytes += image.bytes.length
      }
    }
  }

  function appendMessage(sessionId: string, message: TranscriptMessage, event: EventName = 'message', frame?: DeviceGatewayFrame): void {
    const messages = [...(transcripts.get(sessionId) ?? [])]
    const existing = messages.findIndex(item => item.id === message.id)
    if (existing !== -1) messages[existing] = message
    else {
      const replyIndex = message.role === 'user' ? messages.findIndex(item => item.id === `reply:${message.id}`) : -1
      messages.splice(replyIndex === -1 ? messages.length : replyIndex, 0, message)
    }
    saveTranscript(sessionId, messages)
    if (sessionId === state.activeSessionId) {
      const visible = publicMessage(message)
      broadcast(event, frame ? { ...frame, message: visible } : visible)
    }
  }

  function streamingReply(sessionId: string, requestId: string, ts: number): TranscriptMessage | undefined {
    const id = `reply:${requestId}`
    const message = transcripts.get(sessionId)?.find(item => item.id === id)
    if (message && !message.streaming) return undefined
    return message ?? { id, role: 'assistant', author: state.personaName, text: '', streaming: true, status: 'streaming', ts }
  }

  function updatePersona(personaId: string, personaName: string): void {
    state.personaId = personaId
    state.personaName = personaName
    state.mood = { ...state.mood, personaId, personaName }
  }

  function setPresence(presence: Presence): void {
    state.presence = presence
    broadcast('presence', presence)
  }

  function updateTask(task: RecentTask): void {
    state.recentTasks = [task, ...state.recentTasks.filter(item => item.taskId !== task.taskId)].slice(0, maxRecentTasks)
    broadcast('task_progress', task)
  }

  function attachmentPreviews(requestId: string, attachments: readonly Attachment[]) {
    return attachments.map(({ base64, ...metadata }, index) => {
      const { kind, mime } = metadata
      if (kind !== 'image' || !mime || !base64) return metadata
      const bytes = Buffer.from(base64, 'base64')
      const rasterMime = avatarExtension(bytes)
      const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      if (mime !== (jpeg ? 'image/jpeg' : `image/${rasterMime}`) || !jpeg && rasterMime === undefined) return metadata
      const previewUrl = `/api/attachment/${requestId}/${index}`
      previews.set(previewUrl, { bytes, mime })
      return { ...metadata, previewUrl }
    })
  }

  async function submitPrompt(body: Record<string, unknown>) {
    const { prompt = '', contextNote, targetDeviceId, attachments } = body
    if (typeof prompt !== 'string' || contextNote !== undefined && typeof contextNote !== 'string') {
      throw new HttpError(400, 'invalid_request')
    }
    const text = prompt.trim() || (Array.isArray(attachments) && attachments.length ? '请查看附件' : '')
    if (!text) throw new HttpError(400, 'invalid_request')
    const note = contextNote?.trim()
    const requestId = randomUUID()
    const sessionId = state.activeSessionId
    const { type: _type, ...input } = readFrame({
      type: 'client_prompt', requestId, sessionId, prompt: note ? `${text}\n\n${note}` : text, targetDeviceId, attachments,
    })
    const ts = now()
    const message = { id: requestId, role: 'user', author: deviceName, text, ts } as const
    if (input.targetDeviceId && input.targetDeviceId !== deviceId) {
      const { type: _taskType, ...task } = readFrame({
        type: 'task_submit', taskId: requestId, title: truncateText(text.replace(/\s+/gu, ' '), 160),
        targetDeviceId: input.targetDeviceId, instruction: input.prompt,
      })
      if (!await node.submitCrossDeviceTask(task)) throw new HttpError(503, 'node_offline')
      appendMessage(sessionId, message)
      const progress = state.recentTasks.find(item => item.taskId === requestId)
      updateTask({ targetDeviceId: task.targetDeviceId, status: 'queued', updatedAt: ts, ...progress, taskId: requestId, title: task.title })
      return { ok: true, requestId, mode: 'task' }
    }

    const presenceBeforeSend = state.presence
    if (requestSessions.size >= maxTranscripts * maxMessages) requestSessions.delete(requestSessions.keys().next().value!)
    requestSessions.set(requestId, sessionId)
    try {
      if (!await node.sendClientPrompt({ requestId, sessionId, prompt: input.prompt, ...(input.attachments && { attachments: input.attachments }) })) {
        throw new HttpError(503, 'node_offline')
      }
    } catch (error) {
      requestSessions.delete(requestId)
      throw error
    }
    const attachmentsWithPreviews = input.attachments?.length ? attachmentPreviews(requestId, input.attachments) : undefined
    appendMessage(sessionId, { ...message, promptText: input.prompt, ...(attachmentsWithPreviews && { attachments: attachmentsWithPreviews }) })
    if (!hasAuthoritativeMood && state.presence === presenceBeforeSend && requestSessions.has(requestId)) {
      setPresence({ state: 'thinking', ts })
    }
    return { ok: true, requestId, mode: 'prompt' }
  }

  function cacheExternalWindow(window: PcDesktopWindowInfo): void {
    if (state.lastExternalWindow && window.capturedAt < state.lastExternalWindow.capturedAt) return
    state.lastExternalWindow = window
    options.onExternalWindowUpdated?.(window)
  }

  async function contextWindow(): Promise<PcDesktopWindowInfo> {
    let window: PcDesktopWindowInfo
    try {
      if (!readActiveWindow) throw new HttpError(501, 'context_unavailable')
      window = externalWindow({ ...await readActiveWindow() }, now())
    } catch (error) {
      if (state.lastExternalWindow) return state.lastExternalWindow
      throw error
    }
    if (isCompanionWindow(window)) {
      const cached = state.lastExternalWindow
      if (cached && now() - cached.capturedAt <= maxExternalWindowAgeMs) return cached
    } else {
      cacheExternalWindow(window)
    }
    return window
  }

  function avatarUrl(personaId: string, mood: ShilohMoodKind, avatarVersion = state.avatarVersion): string {
    return `/api/avatar/${personaId}/${mood}?v=${avatarVersion}`
  }

  async function listAvatars(personaId: string) {
    await avatarWrites
    const avatarVersion = state.avatarVersion
    const custom = await Promise.all(avatarMoods.map(async mood => [mood,
      avatarsDir && await readAvatar(avatarsDir, personaId, mood, true) ? avatarUrl(personaId, mood, avatarVersion) : null] as const))
    return { ok: true, personaId, avatarVersion, moods: Object.fromEntries(custom) }
  }

  async function effectiveAvatar(personaId: string, mood: ShilohMoodKind): Promise<RasterImage> {
    await avatarWrites
    if (avatarsDir) {
      for (const key of new Set([`${personaId}/${mood}`, `default/${mood}`, `${personaId}/idle`, 'default/idle'])) {
        const [persona, variant] = key.split('/') as [string, ShilohMoodKind]
        const image = await readAvatar(avatarsDir, persona, variant)
        if (image) return image
      }
    }
    throw new HttpError(404, 'not_found')
  }

  async function updateAvatar({ personaId = 'default', mood, base64, remove }: Record<string, unknown>) {
    const persona = personaSlug(personaId)
    if (!persona || !isAvatarMood(mood) || remove !== undefined && typeof remove !== 'boolean') {
      throw new HttpError(400, 'invalid_request')
    }
    let bytes: Buffer | undefined
    let extension: AvatarExtension | undefined
    if (remove === true) {
      if (base64 !== undefined) throw new HttpError(400, 'invalid_request')
    } else {
      if (typeof base64 !== 'string' || !base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) {
        throw new HttpError(400, 'invalid_image')
      }
      bytes = Buffer.from(base64, 'base64')
      if (bytes.length > maxAvatarBytes) throw new HttpError(413, 'payload_too_large')
      extension = avatarExtension(bytes)
      if (!extension || bytes.toString('base64') !== base64) throw new HttpError(400, 'invalid_image')
    }
    const root = avatarsDir
    if (!root) throw new HttpError(501, 'avatars_unavailable')
    const write = avatarWrites.then(async () => {
      if (bytes) await mkdir(root, { recursive: true, mode: 0o700 })
      let directory: string | undefined
      try { directory = await avatarDirectory(root, persona, !!bytes) } catch (error) {
        if (!isMissing(error) || bytes) throw error
      }
      if (directory) {
        const previous: { path: string; extension: AvatarExtension }[] = []
        for (const kind of avatarExtensions) {
          const path = join(directory, `${mood}.${kind}`)
          const entry = await lstat(path).catch(error => { if (!isMissing(error)) throw error })
          if (!entry) continue
          if (!entry.isFile() || entry.nlink > 1 || relative(path, await realpath(path)) !== '') {
            throw new HttpError(400, 'invalid_avatar_path')
          }
          previous.push({ path, extension: kind })
        }
        const staged: { path: string; backup: string }[] = []
        try {
          for (const old of previous) {
            if (old.extension === extension) continue
            const backup = `${old.path}.${randomUUID()}.tmp`
            await rename(old.path, backup)
            staged.push({ path: old.path, backup })
          }
          if (bytes && extension) await writeAtomicFile(join(directory, `${mood}.${extension}`), bytes)
        } catch (error) {
          await Promise.allSettled(staged.map(({ path, backup }) => rename(backup, path)))
          throw error
        }
        await Promise.allSettled(staged.map(({ backup }) => unlink(backup)))
      }
      state.avatarVersion++
      const url = avatarUrl(persona, mood)
      broadcast('avatar_updated', { personaId: persona, mood, url, avatarVersion: state.avatarVersion })
      return { ok: true, url, avatarVersion: state.avatarVersion }
    })
    avatarWrites = write.then(() => {}, () => {})
    return write
  }

  async function quickResources() {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => readSystemInfo?.()),
      Promise.resolve().then(() => listProcesses?.({ sortBy: 'memory', limit: 8 })),
      Promise.resolve().then(() => listDisks?.()),
    ])
    const [system, processes, disks] = results
    return {
      ok: true, capturedAt: now(), system: system.status === 'fulfilled' ? system.value ?? null : null,
      topProcesses: processes.status === 'fulfilled' ? processes.value?.slice(0, 8) ?? [] : [],
      disks: disks.status === 'fulfilled' ? disks.value ?? [] : [],
    }
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    const hostOrigin = loopbackOrigin(`http://${request.headers.host}`)
    if (!hostOrigin) throw new HttpError(403, 'forbidden')
    if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw new HttpError(400, 'invalid_request')
    const url = new URL(request.url, hostOrigin)
    if (url.origin !== hostOrigin) throw new HttpError(400, 'invalid_request')
    const origin = request.headers.origin
    const localOrigin = origin === undefined ? undefined : loopbackOrigin(origin)
    if (request.headers['sec-fetch-site'] === 'cross-site' || origin !== undefined && !localOrigin) {
      throw new HttpError(403, 'forbidden')
    }
    const hasCookie = request.headers.cookie?.split(';').some(cookie => {
      const entry = cookie.trim()
      return entry.startsWith(`${cookieName}=`) && validToken(entry.slice(cookieName.length + 1))
    })
    const hasHeaderToken = validToken(request.headers['x-companion-token'])
    if (localOrigin && localOrigin !== hostOrigin && !hasHeaderToken) throw new HttpError(403, 'forbidden')

    if (request.method === 'GET' && url.pathname === '/') {
      const hasQueryToken = validToken(url.searchParams.get('token'))
      if (!hasCookie && !hasQueryToken && !hasHeaderToken) throw new HttpError(401, 'unauthorized')
      if (hasQueryToken) response.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`)
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pcCompanionContentSecurityPolicy,
      })
      response.end(pcCompanionHtml)
      return
    }

    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found')
    if (!hasHeaderToken && !hasCookie) throw new HttpError(401, 'unauthorized')

    if (request.method === 'GET') {
      if (url.pathname === '/api/state') return sendJson(response, 200, state)
      if (url.pathname === '/api/events') return subscribe(response)
      if (url.pathname === '/api/quick/resources') return sendJson(response, 200, await quickResources())
      if (url.pathname === '/api/avatars') {
        return sendJson(response, 200, await listAvatars(personaSlug(url.searchParams.get('persona')) ?? 'default'))
      }
      const avatar = /^\/api\/avatar\/([^/]*)\/([^/]+)$/u.exec(url.pathname)
      if (avatar) {
        let persona: string
        let mood: string
        try {
          persona = decodeURIComponent(avatar[1]!)
          mood = decodeURIComponent(avatar[2]!)
        } catch { throw new HttpError(404, 'not_found') }
        if (persona.includes('..') || /[/\\]/u.test(persona) || !isAvatarMood(mood)) throw new HttpError(404, 'not_found')
        return sendImage(response, await effectiveAvatar(personaSlug(persona) ?? 'default', mood))
      }
      const attachment = previews.get(url.pathname)
      if (attachment) return sendImage(response, attachment)
    }
    if (request.method !== 'POST') throw new HttpError(404, 'not_found')
    if (url.pathname === '/api/context/external-window' &&
        !/^application\/json(?:\s*;\s*charset\s*=\s*[^;]+)?\s*$/iu.test(request.headers['content-type'] ?? '')) {
      throw new HttpError(415, 'unsupported_media_type')
    }
    const body = await readJson(request, url.pathname === '/api/prompt' ? maxPromptBytes :
      url.pathname === '/api/avatar' ? maxAvatarBodyBytes : maxJsonBytes)
    switch (url.pathname) {
      case '/api/prompt':
        return sendJson(response, 200, await submitPrompt(body))
      case '/api/approval': {
        const { type: _type, ...decision } = readFrame({
          type: 'approval_decision', requestId: randomUUID(), commitmentId: body.commitmentId, action: body.action, reason: body.reason,
        })
        if (!await node.sendApprovalDecision(decision)) throw new HttpError(503, 'node_offline')
        return sendJson(response, 200, { ok: true, requestId: decision.requestId })
      }
      case '/api/session': {
        const { type: _type, ...input } = readFrame({ ...body, type: 'companion_set_session', requestId: randomUUID() })
        if (!await node.setCompanionSession(input)) throw new HttpError(503, 'node_offline')
        return sendJson(response, 200, { ok: true, requestId: input.requestId })
      }
      case '/api/history': {
        const { type: _type, ...input } = readFrame({
          ...body, type: 'companion_request_history', requestId: randomUUID(), sessionId: body.sessionId ?? state.activeSessionId,
        })
        if (!await node.requestCompanionHistory(input)) throw new HttpError(503, 'node_offline')
        return sendJson(response, 200, { ok: true, requestId: input.requestId })
      }
      case '/api/sync':
        await Promise.all([
          node.requestCompanionSync(randomUUID()),
          node.requestCompanionHistory({ requestId: randomUUID(), sessionId: state.activeSessionId, limit: 40 }),
        ])
        return sendJson(response, 200, { ok: true })
      case '/api/presence': {
        const { type: _type, ...input } = readFrame({
          type: 'companion_presence', focusState: body.focusState, ts: now(),
        })
        const sent = node.reportCompanionPresence
          ? await node.reportCompanionPresence(input)
          : await node.sendFrame({ type: 'companion_presence', ...input })
        if (!sent) throw new HttpError(503, 'node_offline')
        return sendJson(response, 200, { ok: true, focusState: input.focusState, ts: input.ts })
      }
      case '/api/avatar':
        return sendJson(response, 200, await updateAvatar(body))
      case '/api/context/screen': {
        if (!state.allowScreenCapture || !captureScreen) throw new HttpError(403, 'screen_capture_disabled')
        const { mime, width, height, base64 } = await captureScreen()
        return sendJson(response, 200, { ok: true, mime, width, height, base64 })
      }
      case '/api/context/clipboard': {
        if (!readClipboard) throw new HttpError(501, 'context_unavailable')
        return sendJson(response, 200, { ok: true, text: truncateText(await readClipboard(), 8000) })
      }
      case '/api/context/external-window': {
        const window = externalWindow(body, now())
        if (isCompanionWindow(window)) throw new HttpError(400, 'invalid_request')
        cacheExternalWindow(window)
        return sendJson(response, 200, { ok: true, window })
      }
      case '/api/context/window':
        return sendJson(response, 200, { ok: true, window: await contextWindow() })
      default: throw new HttpError(404, 'not_found')
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
    void handleRequest(request, response).catch(error => {
      if (response.destroyed) return
      if (response.headersSent) return response.destroy()
      if (error instanceof HttpError) {
        if (error.status === 413) request.resume()
        sendJson(response, error.status, { error: error.message })
      } else {
        sendJson(response, 500, { error: 'internal_error' })
      }
    })
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const { port: actualPort } = server.address() as AddressInfo

  function stopListening(): Promise<void> {
    for (const client of clients) client.end()
    clients.clear()
    return new Promise((settle, reject) => {
      server.close(error => { if (error) reject(error); else settle() })
      server.closeAllConnections()
    })
  }

  const sessionContents = JSON.stringify({ schema: 1, port: actualPort, token, deviceId, hubConsoleUrl, pid: process.pid, updatedAt: now() }) + '\n'
  if (sessionFile) {
    try {
      await mkdir(dirname(sessionFile), { recursive: true })
      await writeAtomicFile(sessionFile, sessionContents)
    } catch (error) {
      await stopListening()
      throw error
    }
  }
  const keepAlive = setInterval(() => {
    for (const client of clients) writeEvent(client, ': keepalive\n\n')
  }, 25_000).unref()
  let closing: Promise<void> | undefined

  return {
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    setConnected(connected) {
      if (state.connected === connected) return
      state.connected = connected
      if (!connected) {
        const ts = now()
        hasAuthoritativeMood = false
        state.presence = { state: 'idle', ts }
        state.mood = { mood: 'idle', activity: 'idle', personaId: state.personaId, personaName: state.personaName, ts }
        for (const [sessionId, messages] of transcripts) {
          transcripts.set(sessionId, messages.map(message => message.streaming
            ? { ...message, text: message.text || '连接中断', status: 'failed', streaming: false }
            : message))
        }
      }
      broadcast('state', state)
    },
    handleClientStreamDelta(frame) {
      const message = streamingReply(frame.sessionId, frame.requestId, frame.ts)
      if (!message) return
      appendMessage(frame.sessionId, { ...message, author: frame.personaName || message.author,
        text: truncateText(message.text + frame.delta, 32_000) }, 'stream_delta', frame)
    },
    handleClientToolEvent(frame) {
      const message = streamingReply(frame.sessionId, frame.requestId, frame.ts)
      if (!message) return
      const { toolCallId, toolName, phase, summary, ts } = frame
      const toolStep = { toolCallId, toolName, phase, ts, ...(summary === undefined ? {} : { summary }) }
      const toolSteps = [...message.toolSteps ?? []]
      const existing = toolSteps.findIndex(step => step.toolCallId === toolCallId)
      if (existing === -1) toolSteps.push(toolStep)
      else {
        const previous = toolSteps[existing]!
        if (previous.ts > ts || previous.phase !== 'start' && phase === 'start') return
        toolSteps[existing] = { ...previous, ...toolStep }
      }
      appendMessage(frame.sessionId, { ...message, toolSteps: toolSteps.slice(-maxToolSteps) }, 'tool_event', frame)
    },
    handleClientReply(frame) {
      const id = `reply:${frame.requestId}`
      const sessionId = requestSessions.get(frame.requestId) ?? [...transcripts].find(([, messages]) =>
        messages.some(message => message.id === id))?.[0] ?? state.activeSessionId
      requestSessions.delete(frame.requestId)
      const previous = transcripts.get(sessionId)?.find(message => message.id === id)
      const { pendingApprovals: _previousApprovals, ...existing } = previous ?? {}
      const active = sessionId === state.activeSessionId
      const personaChanged = active && !!frame.personaName && frame.personaName !== state.personaName
      if (personaChanged) updatePersona(state.personaId, frame.personaName!)
      if (frame.pendingApprovals?.length) {
        const approvals = new Map(state.pendingApprovals.map(approval => [approval.id, approval]))
        for (const approval of frame.pendingApprovals) approvals.set(approval.id, { ...approvals.get(approval.id), ...approval })
        const pending = [...approvals.values()]
        state.pendingApprovals = [
          ...pending.filter(approval => approval.riskTier !== undefined),
          ...pending.filter(approval => approval.riskTier === undefined).slice(-maxReplyApprovals),
        ]
      }
      appendMessage(sessionId, {
        ...existing, id, role: 'assistant', author: frame.personaName || previous?.author || state.personaName,
        text: companionDisplayText(frame.reply), status: frame.status, streaming: false, ts: frame.ts,
        ...(frame.pendingApprovals === undefined ? {} : { pendingApprovals: frame.pendingApprovals }),
      })
      if (active && !hasAuthoritativeMood && state.presence.state === 'thinking') {
        setPresence({ state: frame.status === 'completed' ? 'idle' : 'alert', ts: frame.ts })
      }
      if (personaChanged || frame.pendingApprovals?.length) broadcast('state', state)
    },
    handleCompanionMood({ type: _type, mood, activity, personaId, personaName, detail, ts }) {
      hasAuthoritativeMood = true
      state.personaId = personaId
      state.personaName = personaName
      state.mood = { mood, activity, personaId, personaName, ...(detail ? { detail } : {}), ts }
      state.presence = { state: activity, ...(detail ? { detail } : {}), ts }
      broadcast('mood', state.mood)
    },
    handleCompanionBubble(frame) {
      if (state.bubbles.some(bubble => bubble.bubbleId === frame.bubbleId)) return
      state.bubbles = [...state.bubbles, frame].slice(-maxBubbles)
      broadcast('bubble', frame)
    },
    handleCompanionHistory(frame) {
      state.activeSessionId = frame.sessionId
      updatePersona(frame.personaId, frame.personaName)
      const previous = transcripts.get(frame.sessionId) ?? []
      saveTranscript(frame.sessionId, reconcileHistory(frame.messages, previous, requestSessions, frame.ts))
      broadcast('history', { ...frame, messages: state.messages })
      broadcast('state', state)
    },
    handleCompanionState(frame) {
      state.activeSessionId = frame.activeSessionId ?? state.activeSessionId
      updatePersona(frame.personaId ?? state.personaId, frame.personaName)
      if (frame.mood !== undefined && !hasAuthoritativeMood) {
        const activity = frame.mood === 'thinking' || frame.mood === 'working' || frame.mood === 'alert' ? frame.mood : 'idle'
        state.mood = { ...state.mood, mood: frame.mood, activity, ts: frame.ts }
        state.presence = { state: activity, ts: frame.ts }
      }
      if (frame.availablePersonas !== undefined) state.availablePersonas = frame.availablePersonas
      if (frame.availableSessions !== undefined) state.availableSessions = frame.availableSessions
      if (frame.checkInBubblesEnabled !== undefined) state.checkInBubblesEnabled = frame.checkInBubblesEnabled
      state.devices = frame.devices
      const summaries = new Map(state.pendingApprovals.map(approval => [approval.id, approval.summary]))
      state.pendingApprovals = frame.pendingApprovals.map(approval => {
        const summary = summaries.get(approval.id)
        return summary === undefined ? approval : { ...approval, summary }
      })
      const currentTasks = new Map(state.recentTasks.map(task => [task.taskId, task]))
      state.recentTasks = frame.recentTasks.slice(0, maxRecentTasks).map(task => {
        const current = currentTasks.get(task.taskId)
        return current?.summary !== undefined && current.updatedAt > task.updatedAt ? { ...current, title: task.title } : task
      })
      broadcast('state', state)
    },
    handleTaskProgress({ taskId, status, summary, targetDeviceId, updatedAt }) {
      const task = state.recentTasks.find(item => item.taskId === taskId)
      if (task?.summary !== undefined && task.updatedAt > updatedAt) return
      const target = targetDeviceId ?? task?.targetDeviceId
      updateTask({
        taskId, status, summary, updatedAt, title: task?.title ?? (truncateText(summary, 160) || '跨设备任务'),
        ...(target !== undefined && { targetDeviceId: target }),
      })
    },
    handlePresenceHint({ type: _type, ...presence }) { if (!hasAuthoritativeMood) setPresence(presence) },
    handleUiNotify(frame) {
      const notification = { ...frame, ts: now() }
      state.notifications.push(notification)
      if (state.notifications.length > 20) state.notifications.shift()
      broadcast('notify', notification)
    },
    close() {
      if (!closing) {
        clearInterval(keepAlive)
        closing = stopListening().finally(async () => {
          await avatarWrites
          if (sessionFile) await removeSessionFile(sessionFile, sessionContents)
        })
      }
      return closing
    },
  }
}
