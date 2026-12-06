import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4 } from 'node:net'
import type { AddressInfo } from 'node:net'
import { dirname, resolve } from 'node:path'
import type { DeviceGatewayFrame } from '../../../contracts/deviceGateway.js'
import type { PcDesktopScreenCapture, PcDesktopWindowInfo } from '../../../contracts/pcDesktopNode.js'
import { parseDeviceGatewayFrame } from '../domain/deviceProtocol.js'
import { pcCompanionContentSecurityPolicy, pcCompanionHtml } from './pcCompanionUi.js'
import type { PcDesktopNodeHandle } from './pcDesktopNode.js'

type Frame<T extends DeviceGatewayFrame['type']> = Extract<DeviceGatewayFrame, { type: T }>
type Attachment = NonNullable<Frame<'client_prompt'>['attachments']>[number]
type ReplyApproval = NonNullable<Frame<'client_reply'>['pendingApprovals']>[number]
type PendingApproval = ReplyApproval & Partial<Frame<'companion_state'>['pendingApprovals'][number]>
type RecentTask = Omit<Frame<'companion_state'>['recentTasks'][number], 'targetDeviceId'> & { readonly targetDeviceId?: string }
type Presence = Omit<Frame<'presence_hint'>, 'type'>
type Notification = Frame<'ui_notify'> & { readonly ts: number }
type EventName = 'state' | 'message' | 'presence' | 'notify' | 'task_progress'

interface CompanionMessage {
  readonly id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly author: string
  readonly text: string
  readonly status?: Frame<'client_reply'>['status']
  readonly attachments?: readonly Omit<Attachment, 'base64'>[]
  readonly pendingApprovals?: readonly ReplyApproval[]
  readonly ts: number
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
  readonly now?: () => number
}

export interface PcCompanionServerHandle {
  readonly port: number
  readonly token: string
  readonly url: string
  setConnected(connected: boolean): void
  handleClientReply(frame: Frame<'client_reply'>): void
  handleCompanionState(frame: Frame<'companion_state'>): void
  handleTaskProgress(frame: Frame<'task_progress'>): void
  handlePresenceHint(frame: Frame<'presence_hint'>): void
  handleUiNotify(frame: Frame<'ui_notify'>): void
  close(): Promise<void>
}

const cookieName = 'shiloh_companion'
const maxPromptBytes = 8 * 1024 * 1024
const maxJsonBytes = 64 * 1024
const maxRecentTasks = 40
const maxReplyApprovals = 80
const maxEventStreams = 16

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

function readFrame<T extends 'client_prompt' | 'task_submit' | 'approval_decision'>(
  input: { type: T } & Record<string, unknown>,
): Frame<T> {
  try { return parseDeviceGatewayFrame(input) as Frame<T> } catch { throw new HttpError(400, 'invalid_request') }
}

function truncateText(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')
}

async function writeSessionFile(filePath: string, contents: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(contents, 'utf8')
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

async function removeSessionFile(filePath: string, contents: string): Promise<void> {
  try {
    if (await readFile(filePath, 'utf8') === contents) await rm(filePath, { force: true })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}

export async function createPcCompanionServer(options: PcCompanionServerOptions): Promise<PcCompanionServerHandle> {
  const { deviceId, deviceName, hubConsoleUrl, node, port = 17890, now = Date.now,
    captureScreen, readClipboard, readActiveWindow } = options
  const consoleUrl = new URL(hubConsoleUrl)
  if ((consoleUrl.protocol !== 'http:' && consoleUrl.protocol !== 'https:') || consoleUrl.username || consoleUrl.password) {
    throw new TypeError('Invalid Hub console URL')
  }
  const sessionFile = options.sessionFile === undefined ? undefined : resolve(options.sessionFile)
  const token = randomBytes(32).toString('hex')
  const tokenBytes = Buffer.from(token, 'hex')
  const clients = new Set<ServerResponse>()
  const state = {
    deviceId, deviceName, hubConsoleUrl,
    allowScreenCapture: options.allowScreenCapture === true && captureScreen !== undefined,
    connected: node.getStatus().connected,
    personaName: '希洛',
    presence: { state: 'idle', ts: now() } as Presence,
    devices: [] as Frame<'companion_state'>['devices'],
    pendingApprovals: [] as readonly PendingApproval[],
    recentTasks: [] as readonly RecentTask[],
    messages: [] as CompanionMessage[],
    notifications: [] as Notification[],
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

  function appendMessage(message: CompanionMessage): void {
    const existing = state.messages.findIndex(item => item.id === message.id)
    if (existing === -1) state.messages.push(message)
    else state.messages[existing] = message
    if (state.messages.length > 80) state.messages.shift()
    broadcast('message', message)
  }

  function setPresence(presence: Presence): void {
    state.presence = presence
    broadcast('presence', presence)
  }

  function updateTask(task: RecentTask): void {
    state.recentTasks = [task, ...state.recentTasks.filter(item => item.taskId !== task.taskId)].slice(0, maxRecentTasks)
    broadcast('task_progress', task)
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
    const { type: _type, ...input } = readFrame({
      type: 'client_prompt', requestId, prompt: note ? `${text}\n\n${note}` : text, targetDeviceId, attachments,
    })
    const ts = now()
    const message = { id: requestId, role: 'user', author: deviceName, text, ts } as const
    if (input.targetDeviceId && input.targetDeviceId !== deviceId) {
      const { type: _taskType, ...task } = readFrame({
        type: 'task_submit', taskId: requestId, title: truncateText(text.replace(/\s+/gu, ' '), 160),
        targetDeviceId: input.targetDeviceId, instruction: input.prompt,
      })
      if (!await node.submitCrossDeviceTask(task)) throw new HttpError(503, 'node_offline')
      appendMessage(message)
      const progress = state.recentTasks.find(item => item.taskId === requestId)
      updateTask({ targetDeviceId: task.targetDeviceId, status: 'queued', updatedAt: ts, ...progress, taskId: requestId, title: task.title })
      return { ok: true, requestId, mode: 'task' }
    }

    const presenceBeforeSend = state.presence
    if (!await node.sendClientPrompt({ requestId, prompt: input.prompt, ...(input.attachments && { attachments: input.attachments }) })) {
      throw new HttpError(503, 'node_offline')
    }
    const attachmentPreviews = input.attachments?.map(({ base64: _base64, ...metadata }) => metadata)
    appendMessage({ ...message, ...(attachmentPreviews?.length && { attachments: attachmentPreviews }) })
    if (state.presence === presenceBeforeSend) setPresence({ state: 'thinking', ts })
    return { ok: true, requestId, mode: 'prompt' }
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
    const hasCookie = request.headers.cookie?.split(';').some(cookie => {
      const entry = cookie.trim()
      return entry.startsWith(`${cookieName}=`) && validToken(entry.slice(cookieName.length + 1))
    })

    if (request.method === 'GET' && url.pathname === '/') {
      const hasQueryToken = validToken(url.searchParams.get('token'))
      if (!hasCookie && !hasQueryToken) throw new HttpError(401, 'unauthorized')
      if (hasQueryToken) response.setHeader('Set-Cookie', `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`)
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': pcCompanionContentSecurityPolicy,
      })
      response.end(pcCompanionHtml)
      return
    }

    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'not_found')
    const origin = request.headers.origin
    const localOrigin = origin === undefined ? undefined : loopbackOrigin(origin)
    if (request.headers['sec-fetch-site'] === 'cross-site' || origin !== undefined && !localOrigin) {
      throw new HttpError(403, 'forbidden')
    }
    if (!validToken(request.headers['x-companion-token'])) {
      if (!hasCookie) throw new HttpError(401, 'unauthorized')
      if (localOrigin && localOrigin !== hostOrigin) throw new HttpError(403, 'forbidden')
    }

    if (request.method === 'GET') {
      if (url.pathname === '/api/state') return sendJson(response, 200, state)
      if (url.pathname === '/api/events') return subscribe(response)
    }
    if (request.method !== 'POST') throw new HttpError(404, 'not_found')
    const body = await readJson(request, url.pathname === '/api/prompt' ? maxPromptBytes : maxJsonBytes)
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
      case '/api/sync':
        await node.requestCompanionSync(randomUUID())
        return sendJson(response, 200, { ok: true })
      case '/api/context/screen': {
        if (!state.allowScreenCapture || !captureScreen) throw new HttpError(403, 'screen_capture_disabled')
        const { mime, width, height, base64 } = await captureScreen()
        return sendJson(response, 200, { ok: true, mime, width, height, base64 })
      }
      case '/api/context/clipboard': {
        if (!readClipboard) throw new HttpError(501, 'context_unavailable')
        return sendJson(response, 200, { ok: true, text: truncateText(await readClipboard(), 8000) })
      }
      case '/api/context/window': {
        if (!readActiveWindow) throw new HttpError(501, 'context_unavailable')
        return sendJson(response, 200, { ok: true, window: await readActiveWindow() })
      }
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
    try { await writeSessionFile(sessionFile, sessionContents) } catch (error) {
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
      if (!connected) state.presence = { state: 'idle', ts: now() }
      broadcast('state', state)
    },
    handleClientReply(frame) {
      const personaChanged = !!frame.personaName && frame.personaName !== state.personaName
      if (frame.personaName) state.personaName = frame.personaName
      if (frame.pendingApprovals?.length) {
        const approvals = new Map(state.pendingApprovals.map(approval => [approval.id, approval]))
        for (const approval of frame.pendingApprovals) approvals.set(approval.id, { ...approvals.get(approval.id), ...approval })
        const pending = [...approvals.values()]
        state.pendingApprovals = [
          ...pending.filter(approval => approval.riskTier !== undefined),
          ...pending.filter(approval => approval.riskTier === undefined).slice(-maxReplyApprovals),
        ]
      }
      appendMessage({
        id: `reply:${frame.requestId}`, role: 'assistant', author: state.personaName, text: frame.reply,
        status: frame.status, ts: frame.ts, ...(frame.pendingApprovals && { pendingApprovals: frame.pendingApprovals }),
      })
      if (state.presence.state === 'thinking') {
        setPresence({ state: frame.status === 'completed' ? 'idle' : 'alert', ts: frame.ts })
      }
      if (personaChanged || frame.pendingApprovals?.length) broadcast('state', state)
    },
    handleCompanionState(frame) {
      state.personaName = frame.personaName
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
    handlePresenceHint({ type: _type, ...presence }) { setPresence(presence) },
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
          if (sessionFile) await removeSessionFile(sessionFile, sessionContents)
        })
      }
      return closing
    },
  }
}
