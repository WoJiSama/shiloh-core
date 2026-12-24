import type { DeviceGatewayFrame, DeviceToolDescriptor } from '../../../contracts/deviceGateway.js'
import { WEB_SESSION_ID_PATTERN } from '../../../contracts/jarvisWeb.js'

const deviceIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/u
const toolNamePattern = /^[a-zA-Z_][a-zA-Z0-9_.-]{1,63}$/u
const maxPromptAttachments = 4
const maxPromptBase64Bytes = 6_000_000
const attachmentMimePattern = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/u
const attachmentBase64Pattern = /^[a-zA-Z0-9+/]*={0,2}$/u

type PromptAttachment = NonNullable<Extract<DeviceGatewayFrame, { type: 'client_prompt' }>['attachments']>[number]

export function validateDeviceId(id: unknown): string {
  if (typeof id !== 'string' || !deviceIdPattern.test(id)) throw new TypeError('Invalid device ID')
  return id
}

function validateToolName(name: unknown): string {
  if (typeof name !== 'string' || !toolNamePattern.test(name)) throw new TypeError('Invalid device tool name')
  return name
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(`Invalid ${label}`)
  }
  const fields: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (typeof key !== 'string' || !field?.enumerable || !Object.hasOwn(field, 'value')) {
      throw new TypeError(`Invalid ${label} field`)
    }
    fields[key] = field.value
  }
  return fields
}

function checkFields(fields: Record<string, unknown>, names: readonly string[]): void {
  if (Object.keys(fields).some(name => !names.includes(name))) throw new TypeError('Unexpected device protocol field')
}

function copyJson(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || ancestors.has(value)) throw new TypeError('Invalid JSON in device tool parameters')
  ancestors.add(value)
  const copy = Array.isArray(value)
    ? Object.freeze(Array.from(value, item => copyJson(item, ancestors)))
    : copyParameters(value, ancestors)
  ancestors.delete(value)
  return copy
}

function copyParameters(value: unknown, ancestors: Set<object>): Readonly<Record<string, unknown>> {
  const fields = plainRecord(value, 'device tool parameters')
  return Object.freeze(Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, copyJson(item, ancestors)])))
}

export function validateDeviceToolDescriptor(descriptor: DeviceToolDescriptor): DeviceToolDescriptor {
  const fields = plainRecord(descriptor, 'device tool descriptor')
  checkFields(fields, ['name', 'description', 'parameters', 'declaredRiskTier', 'readOnly', 'reversible', 'timeoutMs'])
  const name = validateToolName(fields.name)
  const { description, declaredRiskTier, readOnly, reversible, timeoutMs } = fields
  if (typeof description !== 'string' || !description.trim() || description.length > 512) {
    throw new TypeError('Invalid device tool description')
  }
  if (declaredRiskTier !== undefined && declaredRiskTier !== 'L0_READ' && declaredRiskTier !== 'L1_SAFE_WRITE' &&
      declaredRiskTier !== 'L2_CONFIRM_REQUIRED') {
    throw new TypeError('Invalid device tool risk tier')
  }
  if (readOnly !== undefined && typeof readOnly !== 'boolean' || reversible !== undefined && typeof reversible !== 'boolean') {
    throw new TypeError('Invalid device tool risk flags')
  }
  if (timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000)) {
    throw new TypeError('Invalid device tool timeout')
  }
  return Object.freeze({
    name,
    description,
    parameters: copyParameters(fields.parameters, new Set()),
    ...(declaredRiskTier === undefined ? {} : { declaredRiskTier }),
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(reversible === undefined ? {} : { reversible }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

export function sanitizeDeviceCapabilities(list: readonly DeviceToolDescriptor[], maxTools = 64): DeviceToolDescriptor[] {
  if (!Array.isArray(list) || !Number.isSafeInteger(maxTools) || maxTools < 0 || list.length > maxTools) {
    throw new TypeError('Invalid device capability list or tool count')
  }
  const names = new Set<string>()
  const capabilities: DeviceToolDescriptor[] = []
  for (const descriptor of list) {
    const tool = validateDeviceToolDescriptor(descriptor)
    if (names.has(tool.name)) throw new TypeError('Duplicate device tool name')
    names.add(tool.name)
    capabilities.push(tool)
  }
  return capabilities
}

export function buildDeviceKernelToolName(deviceId: string, toolName: string): string {
  // Escape underscores inside both components so the separator stays unambiguous.
  const encode = (value: string) => value.replace(/[._:]/gu, character => '_' + character.charCodeAt(0).toString(16))
  return `device__${encode(validateDeviceId(deviceId))}__${encode(validateToolName(toolName))}`
}

function readText(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

export function readDeviceFrameIdentifier(value: unknown, label: string, maxLength = 128): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /\p{Cc}/u.test(value)) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

export function readWebSessionId(value: unknown): string {
  if (typeof value !== 'string' || !WEB_SESSION_ID_PATTERN.test(value)) throw new TypeError('Invalid session ID')
  return value
}

export function readDeviceFrameInteger(value: unknown, label: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

function readBoundedText(value: unknown, label: string, maxLength: number, minLength = 1): string {
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength) {
    throw new TypeError(`Invalid ${label}`)
  }
  return value
}

function readPromptAttachments(value: unknown): readonly PromptAttachment[] {
  if (!Array.isArray(value) || value.length > maxPromptAttachments) throw new TypeError('Invalid client prompt attachments')
  const attachments: PromptAttachment[] = []
  let remainingBase64Bytes = maxPromptBase64Bytes
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index)
    if (!item || !Object.hasOwn(item, 'value')) throw new TypeError('Invalid client prompt attachment')
    const fields = plainRecord(item.value, 'client prompt attachment')
    checkFields(fields, ['kind', 'name', 'mime', 'base64'])
    const { kind, base64 } = fields
    if (kind !== 'image' && kind !== 'file') throw new TypeError('Invalid attachment kind')

    const name = fields.name === undefined ? undefined : readText(fields.name, 256, 'attachment name').trim()
    if (name !== undefined && (name === '.' || name === '..' || /[\p{Cc}\p{Cf}<>:"/\\|?*]/u.test(name))) {
      throw new TypeError('Invalid attachment name')
    }
    const mime = fields.mime === undefined ? undefined : readText(fields.mime, 128, 'attachment MIME type').trim()
    if (mime !== undefined && !attachmentMimePattern.test(mime)) throw new TypeError('Invalid attachment MIME type')
    if (base64 !== undefined) {
      if (typeof base64 !== 'string' || base64.length > remainingBase64Bytes ||
          base64.length % 4 !== 0 || !attachmentBase64Pattern.test(base64)) throw new TypeError('Invalid attachment Base64')
      remainingBase64Bytes -= base64.length
    }
    attachments.push({
      kind,
      ...(name === undefined ? {} : { name }),
      ...(mime === undefined ? {} : { mime: mime.toLowerCase() }),
      ...(base64 === undefined ? {} : { base64 }),
    })
  }
  return attachments
}

export function parseDeviceGatewayFrame(raw: unknown): DeviceGatewayFrame {
  let value = raw
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw) } catch { throw new TypeError('Invalid device frame JSON') }
  }
  const fields = plainRecord(value, 'device frame')
  switch (fields.type) {
    case 'auth_hello':
      checkFields(fields, ['type', 'deviceId', 'token', 'version', 'capabilities'])
      if (typeof fields.deviceId !== 'string' || !Array.isArray(fields.capabilities)) throw new TypeError('Invalid device hello')
      return {
        type: 'auth_hello',
        deviceId: validateDeviceId(fields.deviceId),
        token: readText(fields.token, 256, 'device token'),
        version: readText(fields.version, 128, 'device version'),
        capabilities: sanitizeDeviceCapabilities(fields.capabilities),
      }
    case 'register_capabilities':
      checkFields(fields, ['type', 'capabilities'])
      if (!Array.isArray(fields.capabilities)) throw new TypeError('Invalid device capabilities')
      return { type: 'register_capabilities', capabilities: sanitizeDeviceCapabilities(fields.capabilities) }
    case 'heartbeat_ping':
    case 'heartbeat_pong':
      checkFields(fields, ['type', 'ts'])
      if (typeof fields.ts !== 'number' || !Number.isSafeInteger(fields.ts) || fields.ts < 0) throw new TypeError('Invalid heartbeat timestamp')
      return { type: fields.type, ts: fields.ts }
    case 'tool_result': {
      checkFields(fields, ['type', 'requestId', 'status', 'content'])
      const { status, content } = fields
      if (status !== 'succeeded' && status !== 'failed' && status !== 'unknown' || typeof content !== 'string') {
        throw new TypeError('Invalid device tool result')
      }
      return { type: 'tool_result', requestId: readText(fields.requestId, 128, 'device request ID'), status, content }
    }
    case 'client_prompt': {
      checkFields(fields, ['type', 'requestId', 'prompt', 'sessionId', 'targetDeviceId', 'attachments'])
      const { requestId, prompt, sessionId, targetDeviceId, attachments } = fields
      return {
        type: fields.type,
        requestId: readDeviceFrameIdentifier(requestId, 'device request ID'),
        prompt: readBoundedText(prompt, 'client prompt', 16_000),
        ...(sessionId === undefined ? {} : { sessionId: readDeviceFrameIdentifier(sessionId, 'session ID') }),
        ...(targetDeviceId === undefined ? {} : { targetDeviceId: validateDeviceId(targetDeviceId) }),
        ...(attachments === undefined ? {} : { attachments: readPromptAttachments(attachments) }),
      }
    }
    case 'approval_decision': {
      checkFields(fields, ['type', 'requestId', 'commitmentId', 'action', 'reason'])
      const { requestId, commitmentId, action, reason } = fields
      if (action !== 'approve' && action !== 'reject') throw new TypeError('Invalid approval action')
      return {
        type: fields.type,
        requestId: readDeviceFrameIdentifier(requestId, 'device request ID'),
        commitmentId: readDeviceFrameIdentifier(commitmentId, 'commitment ID'),
        action,
        ...(reason === undefined ? {} : { reason: readBoundedText(reason, 'approval reason', 1_000, 0) }),
      }
    }
    case 'companion_sync':
      checkFields(fields, ['type', 'requestId'])
      return { type: fields.type, requestId: readDeviceFrameIdentifier(fields.requestId, 'device request ID') }
    case 'companion_request_history': {
      checkFields(fields, ['type', 'requestId', 'sessionId', 'limit'])
      const { requestId, sessionId } = fields
      const limit = fields.limit === undefined ? undefined : readDeviceFrameInteger(fields.limit, 'history limit', 1)
      if (limit !== undefined && limit > 50) throw new TypeError('Invalid history limit')
      return {
        type: fields.type,
        requestId: readDeviceFrameIdentifier(requestId, 'device request ID'),
        ...(sessionId === undefined ? {} : { sessionId: readWebSessionId(sessionId) }),
        ...(limit === undefined ? {} : { limit }),
      }
    }
    case 'companion_set_session': {
      checkFields(fields, ['type', 'requestId', 'sessionId', 'personaId', 'checkInBubblesEnabled'])
      const { requestId, sessionId, personaId, checkInBubblesEnabled } = fields
      if (checkInBubblesEnabled !== undefined && typeof checkInBubblesEnabled !== 'boolean') {
        throw new TypeError('Invalid check-in bubble preference')
      }
      return {
        type: fields.type,
        requestId: readDeviceFrameIdentifier(requestId, 'device request ID'),
        ...(sessionId === undefined ? {} : { sessionId: readWebSessionId(sessionId) }),
        ...(personaId === undefined ? {} : { personaId: personaId === null ? null : readDeviceFrameIdentifier(personaId, 'persona ID') }),
        ...(checkInBubblesEnabled === undefined ? {} : { checkInBubblesEnabled }),
      }
    }
    case 'companion_presence': {
      checkFields(fields, ['type', 'focusState', 'ts'])
      const { focusState, ts } = fields
      if (focusState !== 'normal' && focusState !== 'deep_focus' && focusState !== 'fullscreen_game' && focusState !== 'away') {
        throw new TypeError('Invalid companion focus state')
      }
      return {
        type: fields.type,
        focusState,
        ts: readDeviceFrameInteger(ts, 'presence timestamp'),
      }
    }
    case 'task_submit': {
      checkFields(fields, ['type', 'taskId', 'title', 'targetDeviceId', 'instruction', 'priority'])
      const { taskId, title, targetDeviceId, instruction, priority } = fields
      if (priority !== undefined && priority !== 'low' && priority !== 'normal' && priority !== 'high') {
        throw new TypeError('Invalid task priority')
      }
      return {
        type: fields.type,
        taskId: readDeviceFrameIdentifier(taskId, 'task ID'),
        title: readBoundedText(title, 'task title', 160),
        targetDeviceId: validateDeviceId(targetDeviceId),
        instruction: readBoundedText(instruction, 'task instruction', 8_000),
        ...(priority === undefined ? {} : { priority }),
      }
    }
    case 'update_status': {
      checkFields(fields, ['type', 'updateId', 'phase', 'version', 'detail', 'ts'])
      const { updateId, phase, version, detail, ts } = fields
      if (phase !== 'downloading' && phase !== 'verifying' && phase !== 'applying' && phase !== 'restarting' &&
          phase !== 'succeeded' && phase !== 'rolled_back' && phase !== 'failed') {
        throw new TypeError('Invalid device update phase')
      }
      return {
        type: fields.type,
        updateId: readDeviceFrameIdentifier(updateId, 'update ID'),
        phase,
        version: readDeviceFrameIdentifier(version, 'update version'),
        ...(detail === undefined ? {} : { detail: readBoundedText(detail, 'update detail', 1_000, 0) }),
        ts: readDeviceFrameInteger(ts, 'update timestamp'),
      }
    }
    default:
      throw new TypeError('Unsupported incoming device frame type')
  }
}
