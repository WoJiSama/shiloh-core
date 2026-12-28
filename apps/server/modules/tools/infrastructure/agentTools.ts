import type { AgentInteractionPlan, AgentInteractionResult } from '../../../../../packages/plugin-sdk/contracts/agentInteraction.js'
import { normalizeAgentInteractionResult, validateAgentInteractionPlan } from '../../../../../plugins/channel-qq/modules/tools/infrastructure/agentInteractions.js'
import type { AgentDiagnostics } from '../../../../../plugins/channel-qq/modules/runtime/infrastructure/agentDiagnostics.js'
import type { AgentFileBytes, AgentFileListing, AgentFileRequest } from '../../../../../packages/plugin-sdk/contracts/agentFiles.js'
import { snapshotAgentFileRequest, validateAgentFileBytes, validateAgentFileListing } from '../../../../../plugins/channel-qq/modules/content/infrastructure/agentFileBytes.js'
import { fileTextFailureSteps, type FileTextFailureCode } from '../../content/infrastructure/agentFileTextTypes.js'
import type { AgentTool, AgentToolContext, AgentToolDeliveryGuard, AgentToolRegistry, AgentToolMessage, AgentToolResult } from '../../../../../packages/plugin-sdk/contracts/agentTool.js'
import type { ConversationMemberSnapshot, ConversationMembersSnapshot, MessageImage } from '../../../../../packages/plugin-sdk/contracts/platformConnection.js'
import { isPlatformAccount, isPlatformIdentifier, samePlatformNamespace } from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import type { DeliveryReceipt } from '../../../../../packages/plugin-sdk/contracts/delivery.js'
import type { AgentFileUpload, FileDeliveryReceipt } from '../../../../../packages/plugin-sdk/contracts/agentFileDelivery.js'
import type { AgentAudioBytes, AgentVideoBytes } from '../../../../../packages/plugin-sdk/contracts/agentMedia.js'
import type { AgentVideoInput } from '../../../../../packages/plugin-sdk/contracts/agentVideo.js'
import { validateAgentVideoInput } from '../../../../../plugins/channel-qq/modules/media/domain/agentVideoInput.js'
import type { AgentMusicCard } from '../../../../../packages/plugin-sdk/contracts/agentMusic.js'
import type { AgentVideoCard } from '../../../../../packages/plugin-sdk/contracts/agentVideoCard.js'
import { validateAgentVideoCard } from '../../../../../plugins/channel-qq/modules/media/infrastructure/agentVideoCard.js'
import type { AgentMediaRelayPlan } from '../../../../../packages/plugin-sdk/contracts/agentMediaRelay.js'
import type { PlatformUserRef } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import { validateAgentMediaRelayPlan } from '../../../../../plugins/channel-qq/modules/media/domain/agentMediaRelayPlan.js'
import { sanitizeFinalReplyText, looksLikeToolArguments } from '../../../../../packages/plugin-sdk/modules/conversation/domain/replySanitizer.js'
import { validateAgentMusicCard } from '../../../../../plugins/channel-qq/modules/media/infrastructure/agentMusicCard.js'
import { validateAgentAudioBytes, validateAgentVideoBytes } from '../../../../../plugins/channel-qq/modules/media/infrastructure/agentMediaBytes.js'
import { normalizeDeliveryReceipt } from '../../../../../plugins/channel-qq/modules/messaging/domain/deliveryReceipt.js'
import { normalizeFileDeliveryReceipt, validateAgentFileUpload } from '../../../../../plugins/channel-qq/modules/messaging/infrastructure/agentFileDelivery.js'
import type { MessageBundleItem } from '../../../../../packages/plugin-sdk/contracts/platformMessage.js'
import { validateAgentToolImage } from '../../../../../packages/plugin-sdk/modules/image/infrastructure/agentToolImage.js'
import { validateMessageBundle } from '../../../../../plugins/channel-qq/modules/messaging/infrastructure/messageBundle.js'
import { validateAgentToolMessage } from '../../messaging/infrastructure/agentToolMessage.js'
import { AbstractTool, type ReportToolFailure, type ToolExecutionFailure, type ToolExecutionObserver } from '../../toolSupport/infrastructure/AbstractTool.js'
import { abortableAgentWeb } from '../../../../../packages/core/butler/tools/infrastructure/agentPublicWeb.js'
import { observedSearchFailure } from './agentWebTools.js'
import { agentToolInputValidator, isAgentToolInput, type ToolParameterIssue } from '../../../../../packages/core/control-plane/tools/infrastructure/agentToolSchema.js'
import { authorizeAgentToolContext, isAgentToolEffect } from '../../../../../packages/core/control-plane/tools/infrastructure/agentToolAuthorization.js'

const maxChars = 16_000
const outcome = (status: 'success' | 'error' | 'unknown', content: string) => ({ kind: 'tool_outcome', status, content })
const memberFailureCodes = new Map([
  ['invalid_target', 'member_lookup_invalid_target'],
  ['needs_clarification', 'member_lookup_needs_clarification'],
  ['not_found', 'member_lookup_not_found'],
  ['forbidden', 'member_lookup_forbidden'],
  ['unavailable', 'member_lookup_unavailable'],
])

function memberFailureCode(value: unknown): string | undefined {
  const content = value && typeof value === 'object' ? (value as { content?: unknown }).content : undefined
  if (typeof content !== 'string') return
  try {
    const result: { status?: string; unavailable?: string } | null = JSON.parse(content)
    if (result?.status === 'unavailable') {
      if (result.unavailable === 'list') return 'member_lookup_list_unavailable'
      if (result.unavailable === 'detail') return 'member_lookup_detail_unavailable'
    }
    return result?.status && memberFailureCodes.get(result.status) || undefined
  } catch { return undefined }
}
function fileTextFailure(value: unknown): FileTextFailureCode | undefined {
  const content = value && typeof value === 'object' ? (value as { content?: unknown }).content : undefined
  if (typeof content !== 'string') return
  try {
    const code: unknown = JSON.parse(content)?.code
    if (typeof code === 'string' && Object.hasOwn(fileTextFailureSteps, code)) return code as FileTextFailureCode
  } catch { /* Only fixed failure codes enter diagnostics. */ }
}

/** Adapt public host tools into the existing policy and durable action executor. */
export function createAgentTools(registry: AgentToolRegistry | undefined, ports: {
  signal: AbortSignal
  checkCurrent?(check: () => boolean): boolean
  diagnostics?: Pick<AgentDiagnostics, 'emit' | 'traceId'>
  /** Dynamic host credential check before any public tool receives model arguments. */
  allowsInput?(input: string): boolean
  observeWebRead?(result: AgentToolResult, context: Pick<AgentToolContext, 'binding' | 'actor' | 'request' | 'signal' | 'isCurrent'>, turn: AbortSignal): Promise<void>
  context(event: unknown, name: string, origin: 'builtin' | 'custom'): (Omit<AgentToolContext, 'signal' | 'sendImage' | 'sendFile' | 'sendAudio' | 'sendVideo' | 'sendMusic' | 'sendVideoCard' | 'sendMediaRelay' | 'interact' | 'isSourceAvailable' | 'readImages' | 'sendBundle' | 'sendMessage' | 'readMember' | 'listMembers' | 'readHistory' | 'readFile' | 'readVideo' | 'listFiles'> & {
    readFile?(input: AgentFileRequest, isCurrent: () => boolean, signal: AbortSignal): Promise<AgentFileBytes>
    /** The current check lives for the turn; signal ends only this individual call. */
    readVideo?(isCurrent: () => boolean, signal: AbortSignal): Promise<AgentVideoInput>
    listFiles?(input: { readonly query?: string; readonly folderPath?: string }, isCurrent: () => boolean, signal: AbortSignal): Promise<AgentFileListing>
    readHistory?(input: Record<string, unknown>, isCurrent: () => boolean, signal: AbortSignal): Promise<string>
    sendImage?(image: MessageImage, isCurrent?: () => boolean): Promise<DeliveryReceipt>
    sendFile?(file: AgentFileUpload, isCurrent: () => boolean, signal: AbortSignal): Promise<FileDeliveryReceipt>
    sendAudio?(audio: AgentAudioBytes, isCurrent: () => boolean, signal: AbortSignal): Promise<DeliveryReceipt>
    sendVideo?(video: AgentVideoBytes, isCurrent: () => boolean, signal: AbortSignal): Promise<DeliveryReceipt>
    sendMusic?(music: AgentMusicCard, isCurrent: () => boolean, signal: AbortSignal): Promise<DeliveryReceipt>
    sendVideoCard?(card: AgentVideoCard, isCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>): Promise<DeliveryReceipt>
    sendMediaRelay?(plan: AgentMediaRelayPlan, isCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>): Promise<DeliveryReceipt>
    interact?(plan: AgentInteractionPlan, isCurrent: () => boolean, signal: AbortSignal, ensureCurrent?: () => Promise<void>): Promise<AgentInteractionResult>
    isSourceAvailable?(source: { readonly messageId: string; readonly author: PlatformUserRef }, isCurrent: () => boolean, signal: AbortSignal): Promise<boolean>
    readImages?(sourceSeq: number, isCurrent?: () => boolean, signal?: AbortSignal): Promise<readonly { readonly mime: string; readonly base64: string }[]>
    sendBundle?(items: readonly MessageBundleItem[], isCurrent?: () => boolean): Promise<DeliveryReceipt>
    sendMessage?(message: AgentToolMessage, isCurrent: () => boolean, signal: AbortSignal): Promise<DeliveryReceipt>
    readMember?(userId: string, isCurrent: () => boolean, signal: AbortSignal): Promise<ConversationMemberSnapshot | undefined>
    listMembers?(isCurrent: () => boolean, signal: AbortSignal): Promise<ConversationMembersSnapshot | undefined>
  }) | undefined
  onStart?(event: unknown, cancel: () => void): () => void
}) {
  const diagnose = (event: Parameters<AgentDiagnostics['emit']>[0]) => { try { ports.diagnostics?.emit(event) } catch { /* diagnostics never affect tools */ } }
  const classify = (value: unknown): 'succeeded' | 'failed' | 'unknown' => {
    if (typeof value === 'string') return value.startsWith('error:') ? 'failed' : 'unknown'
    if (!value || typeof value !== 'object') return 'unknown'
    const row = value as Record<string, unknown>
    return row.status === 'unknown' || row.unknown === true ? 'unknown'
      : row.status === 'error' || row.status === 'failed' || row.ok === false ? 'failed'
        : row.status === 'success' || row.status === 'succeeded' || row.ok === true ? 'succeeded' : 'unknown'
  }
  let instances = new Map<string, AbstractTool>()
  let builtIn: string[] = []
  let cached = new Map<string, { definition: AgentTool; origin: string; instance: AbstractTool }>()
  function refresh() {
    const next = new Map<string, AbstractTool>()
    const nextCache = new Map<string, { definition: AgentTool; origin: string; instance: AbstractTool }>()
    const nextBuiltIn: string[] = []
    for (const [origin, definitions] of [['builtin', registry?.builtIn ?? []], ['custom', registry?.custom ?? []]] as const) {
      for (const definition of definitions) {
        if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/u.test(definition.name) || definition.name.startsWith('sim') ||
            ['commitmentTool', 'delegateMemoryTool'].includes(definition.name) || next.has(definition.name) ||
            !definition.description?.trim() || definition.description.length > 4000 || typeof definition.execute !== 'function' ||
            definition.dataPolicy !== undefined && definition.dataPolicy !== 'ephemeral') {
          throw new Error('Agent 工具需要唯一且非保留的名称、说明和执行方法')
        }
        const existing = cached.get(definition.name)
        if (existing?.definition === definition && existing.origin === origin) {
          next.set(definition.name, existing.instance); nextCache.set(definition.name, existing)
          if (origin === 'builtin') nextBuiltIn.push(definition.name)
          continue
        }
        const schema = JSON.stringify(definition.parameters)
        if (!schema || schema.length > maxChars || definition.parameters.type !== 'object' ||
            !isAgentToolInput(definition.parameters.properties) ||
            !Array.isArray(definition.parameters.required) ||
            definition.parameters.required.some(key => typeof key !== 'string' || !Object.hasOwn(definition.parameters.properties, key))) {
          throw new Error('Agent 工具需要有界的对象参数定义')
        }
        const effect = definition.effect
        if (!isAgentToolEffect(effect)) throw new Error('Agent 工具声明的副作用无效')
        const validateInput = agentToolInputValidator(definition)
        const execute = definition.execute.bind(definition)
        const dataPolicy = definition.dataPolicy
        const authorization = { ...(effect === undefined ? {} : { effect }), ...(dataPolicy ? { dataPolicy } : {}) }
        const timeoutMs = definition.timeoutMs === undefined ? 45_000 : definition.timeoutMs
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240_000) throw new Error('Agent 工具执行时限需要为 1 到 240000 毫秒的整数')
        class HostTool extends AbstractTool {
          constructor() {
            super()
            this.name = definition.name
            this.description = definition.description
            this.parameters = JSON.parse(schema)
            this.agentDiagnosesExecution = ports.diagnostics !== undefined
            if (dataPolicy) this.agentDataPolicy = dataPolicy
          }
          override async execute(input: unknown, event: unknown, observe?: ToolExecutionObserver): Promise<unknown> {
            if (!ports.diagnostics) return super.execute(input, event, observe)
            const started = Date.now()
            diagnose({ stage: 'tool', operation: this.name, outcome: 'started' })
            try {
              let invalid: ToolParameterIssue | undefined, error: unknown, returned: ToolExecutionFailure | undefined
              const result = await super.execute(input, event, { invalid: issue => { invalid = issue }, failed: failure => { error = failure },
                returnedFailure: failure => { returned ??= failure } })
              error = returned?.error ?? error
              const status = classify(result)
              const builtinFailure = status === 'failed' && origin === 'builtin'
              const memberFailure = builtinFailure && this.name === 'memberInfoTool' ? memberFailureCode(result) : undefined
              const fileFailure = builtinFailure && this.name === 'fileTextTool' ? fileTextFailure(result) : undefined
              const details = invalid ? { ...invalid, result: 'not_dispatched' as const } :
                returned?.details ?? (fileFailure ? { step: fileTextFailureSteps[fileFailure], result: 'discarded' as const } : undefined)
              diagnose({ stage: 'tool', operation: this.name, outcome: status, code: invalid ? 'tool_schema_invalid' : status === 'succeeded' ? 'completed' : returned?.code ?? memberFailure ?? fileFailure ?? `returned_${status}`,
                durationMs: Date.now() - started, ...(details ? { details } : {}), ...(error === undefined ? {} : { error }),
                ...(returned?.httpStatus === undefined ? {} : { httpStatus: returned.httpStatus }) })
              return result
            } catch (error) {
              diagnose({ stage: 'tool', operation: this.name, outcome: 'unknown', code: 'tool_threw', error, durationMs: Date.now() - started })
              throw error
            }
          }
          override normalizeParameters(input: unknown) {
            if (!isAgentToolInput(input)) throw new Error('工具参数必须是对象')
            return super.normalizeParameters(input)
          }
          override validateParameters(input: Record<string, unknown>, onInvalid?: (issue: ToolParameterIssue) => void) {
            return validateInput(input, onInvalid) || '工具参数不符合声明的 Schema'
          }
          private resolveScope(input: Record<string, unknown>, event: unknown) {
            const originalScope = ports.context(event, this.name, origin)
            const definitionCurrent = () => {
              try { return (origin === 'builtin' ? registry?.builtIn : registry?.custom)?.includes(definition) === true }
              catch { return false }
            }
            const current = () => definitionCurrent() && originalScope?.isCurrent() === true
            const isCurrent = () => ports.checkCurrent ? ports.checkCurrent(current) : current()
            if (!originalScope || !isCurrent() || ports.signal.aborted) return '工具所属回合已失效，未执行'
            if (ports.allowsInput?.(JSON.stringify(input)) === false) return '工具参数包含宿主禁止外发的内容，未执行'
            const scope = authorizeAgentToolContext(authorization, input, { ...originalScope, isCurrent }, { custom: origin === 'custom' })
            return scope ?? (effect === 'sendMusic'
              ? '发送音乐需要当前群的真人请求和音乐投递权限，未执行'
              : '当前执行主体或会话缺少工具所需权限，未执行')
          }
          override agentPreflight(input: Record<string, unknown>, event: unknown, onInvalid?: (issue: ToolParameterIssue) => void): string | undefined {
            const validation = this.validateParameters(input, onInvalid)
            if (validation !== true) return validation
            const scope = this.resolveScope(input, event)
            return typeof scope === 'string' ? scope : undefined
          }
          override async func(input: Record<string, unknown>, event: unknown, reportFailure?: ReportToolFailure) {
            const scope = this.resolveScope(input, event)
            if (typeof scope === 'string') return outcome('error', scope)
            const cancel = new AbortController()
            const inherited = (event as { _agentToolSignal?: AbortSignal })._agentToolSignal
            const signal = AbortSignal.any([cancel.signal, ports.signal, AbortSignal.timeout(timeoutMs), ...(inherited ? [inherited] : [])])
            // Binding/config changes have no event emitter; fence an in-flight request too.
            const timer = setInterval(() => { if (!scope.isCurrent()) cancel.abort() }, 25)
            let usedHistory = false
            let fileDeliveryUnknown = false
            let mediaDeliveryUnknown = false
            let release: (() => void) | undefined
            try {
              release = ports.onStart?.(event, () => cancel.abort())
              const ensureCurrent = async () => {
                try {
                  signal.throwIfAborted()
                  if (!scope.isCurrent()) throw new Error('stale tool')
                  await scope.ensureCurrent?.()
                  signal.throwIfAborted()
                  if (!scope.isCurrent()) throw new Error('stale tool')
                } catch { cancel.abort(); throw new Error('工具权限已失效') }
              }
              const ensureMediaKnown = () => { if (mediaDeliveryUnknown || fileDeliveryUnknown) throw new Error('投递结果未知，核实前不重复执行或发送') }
              const deliverFromSource = async (sourceGuard: AgentToolDeliveryGuard | undefined,
                send: (current: () => boolean) => Promise<DeliveryReceipt>): Promise<DeliveryReceipt> => {
                const deliverySignal = AbortSignal.any([signal, ...(sourceGuard ? [sourceGuard.signal] : [])])
                const current = () => {
                  try { return !deliverySignal.aborted && scope.isCurrent() && sourceGuard?.isCurrent() !== false }
                  catch { return false }
                }
                const check = () => { if (!current()) throw new Error('发送来源已失效') }
                const ensure = async () => {
                  check()
                  await abortableAgentWeb(ensureCurrent(), deliverySignal); check()
                  if (sourceGuard?.ensureCurrent) {
                    await abortableAgentWeb(Promise.resolve().then(() => { check(); return sourceGuard.ensureCurrent!() }), deliverySignal)
                    check()
                  }
                }
                await ensure(); ensureMediaKnown()
                let attempted = false, receipt: DeliveryReceipt | undefined
                try {
                  const delivered = normalizeDeliveryReceipt(await abortableAgentWeb(Promise.resolve().then(() => {
                    check(); ensureMediaKnown(); attempted = true
                    return send(current)
                  }), deliverySignal))
                  receipt = delivered
                  if (delivered.state === 'unknown') mediaDeliveryUnknown = true
                  await ensure()
                  return delivered
                } catch (error) {
                  // A cancelled queue can still finish later. Fence every later send
                  // until the host has an explicit failure, including caught errors.
                  if (attempted && receipt?.state !== 'failed') mediaDeliveryUnknown = true
                  throw error
                }
              }
              const sendImage = scope.sendImage
                ? async (image: MessageImage, sourceGuard?: AgentToolDeliveryGuard) => {
                  if (signal.aborted || !scope.isCurrent()) throw new Error('工具权限已失效')
                  ensureMediaKnown()
                  const validated = validateAgentToolImage(image)
                  return deliverFromSource(sourceGuard, current => scope.sendImage!(validated, current))
                } : undefined
              const sendFile = dataPolicy !== 'ephemeral' && scope.sendFile ? async (file: AgentFileUpload) => {
                ensureMediaKnown()
                const owned = validateAgentFileUpload(file)
                if (usedHistory) throw new Error('临时资料回合不允许上传文件')
                await ensureCurrent()
                const receipt = normalizeFileDeliveryReceipt(await scope.sendFile!(owned, () => !signal.aborted && scope.isCurrent(), signal))
                if (receipt.state === 'unknown') fileDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const sendAudio = dataPolicy !== 'ephemeral' && scope.sendAudio ? async (audio: AgentAudioBytes) => {
                ensureMediaKnown()
                const owned = validateAgentAudioBytes(audio)
                if (usedHistory) throw new Error('临时资料回合不允许发送音频')
                await ensureCurrent()
                const receipt = normalizeDeliveryReceipt(await scope.sendAudio!(owned, () => !signal.aborted && scope.isCurrent(), signal))
                if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const sendMusic = dataPolicy !== 'ephemeral' && scope.sendMusic ? async (music: AgentMusicCard) => {
                ensureMediaKnown()
                const owned = validateAgentMusicCard(music)
                if (usedHistory) throw new Error('临时资料回合不允许发送音乐卡片')
                await ensureCurrent()
                const receipt = normalizeDeliveryReceipt(await scope.sendMusic!(owned, () => !signal.aborted && scope.isCurrent(), signal))
                if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const sendVideo = dataPolicy !== 'ephemeral' && scope.sendVideo ? async (video: AgentVideoBytes) => {
                ensureMediaKnown()
                const owned = validateAgentVideoBytes(video)
                if (usedHistory) throw new Error('临时资料回合不允许发送视频')
                await ensureCurrent()
                const receipt = normalizeDeliveryReceipt(await scope.sendVideo!(owned, () => !signal.aborted && scope.isCurrent(), signal))
                if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const sendVideoCard = dataPolicy !== 'ephemeral' && scope.sendVideoCard && scope.actor.kind === 'user' && scope.binding.target?.kind === 'group'
                ? async (card: AgentVideoCard, sourceGuard?: { signal: AbortSignal; isCurrent(): boolean; ensureCurrent?(): Promise<void> }) => {
                  ensureMediaKnown()
                  if (usedHistory) throw new Error('临时资料回合不允许发送视频卡片')
                  const owned = validateAgentVideoCard(card, text => ports.allowsInput?.(text) !== false)
                  const deliverySignal = AbortSignal.any([signal, ...(sourceGuard ? [sourceGuard.signal] : [])])
                  const current = () => !deliverySignal.aborted && scope.isCurrent() && sourceGuard?.isCurrent() !== false
                  await ensureCurrent()
                  await sourceGuard?.ensureCurrent?.()
                  if (!current()) throw new Error('视频卡片来源已失效')
                  const ensure = async () => { await ensureCurrent(); await sourceGuard?.ensureCurrent?.(); if (!current()) throw new Error('视频卡片来源已失效') }
                  const receipt = normalizeDeliveryReceipt(await scope.sendVideoCard!(owned, current, deliverySignal, ensure))
                  if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                  await ensureCurrent()
                  return receipt
                } : undefined
              const sendMediaRelay = dataPolicy !== 'ephemeral' && scope.sendMediaRelay && scope.actor.kind === 'user' && scope.binding.target?.kind === 'group' ? async (plan: AgentMediaRelayPlan,
                sourceGuard?: { readonly signal: AbortSignal; isCurrent(): boolean; ensureCurrent?(): Promise<void> }) => {
                ensureMediaKnown()
                if (usedHistory) throw new Error('临时资料回合不允许发送媒体转发')
                const allowsText = (text: string) => sanitizeFinalReplyText(text) === text && !looksLikeToolArguments(text) && ports.allowsInput?.(text) !== false
                const owned = validateAgentMediaRelayPlan(plan, { allowsText })
                const texts = owned.items.map(item => item.parts.flatMap(part => part.kind === 'text' ? [part.text] : []).join('')).filter(Boolean)
                if ([...texts, texts.join('\n')].some(text => !allowsText(text))) throw new Error('媒体转发文字未通过完整内容检查')
                const deliverySignal = AbortSignal.any([signal, ...(sourceGuard ? [sourceGuard.signal] : [])])
                const current = () => !deliverySignal.aborted && scope.isCurrent() && sourceGuard?.isCurrent() !== false
                const ensure = async () => {
                  await ensureCurrent()
                  await sourceGuard?.ensureCurrent?.()
                  if (usedHistory) throw new Error('临时资料回合不允许发送媒体转发')
                  ensureMediaKnown()
                  if (!current()) throw new Error('媒体转发来源已失效')
                }
                await ensure()
                const receipt = normalizeDeliveryReceipt(await scope.sendMediaRelay!(owned, current, deliverySignal, ensure))
                if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const isSourceAvailable = scope.isSourceAvailable && scope.actor.kind === 'user' && scope.binding.target?.kind === 'group' ? async (source: { readonly messageId: string; readonly author: PlatformUserRef }) => {
                try {
                  const descriptors = Object.getOwnPropertyDescriptors(source), author = descriptors.author?.value as unknown
                  if (!source || Reflect.ownKeys(descriptors).some(key => key !== 'messageId' && key !== 'author') ||
                      !Object.hasOwn(descriptors.messageId ?? {}, 'value') || !Object.hasOwn(descriptors.author ?? {}, 'value') ||
                      !isPlatformIdentifier(descriptors.messageId.value) || descriptors.messageId.value === '0' || !author || typeof author !== 'object') return false
                  const fields = Object.getOwnPropertyDescriptors(author)
                  if (Reflect.ownKeys(fields).some(key => typeof key !== 'string' || !['platform', 'namespace', 'id'].includes(key)) || ['platform', 'namespace', 'id'].some(key => !Object.hasOwn(fields[key] ?? {}, 'value'))) return false
                  const owned = Object.freeze({ messageId: descriptors.messageId.value as string, author: Object.freeze({ platform: fields.platform!.value as string, namespace: fields.namespace!.value as string, id: fields.id!.value as string }) })
                  if (!isPlatformAccount(owned.author) || !samePlatformNamespace(owned.author, scope.binding.target.account)) return false
                  if (ports.allowsInput?.(JSON.stringify(owned)) === false) return false
                  await ensureCurrent()
                  const available = await scope.isSourceAvailable!(owned, () => !signal.aborted && scope.isCurrent(), signal)
                  await ensureCurrent()
                  return available === true
                } catch { return false }
              } : undefined
              const readImages = scope.readImages
                ? async (sourceSeq: number) => {
                  await ensureCurrent()
                  if (!Number.isSafeInteger(sourceSeq) || sourceSeq < 1) throw new Error('请使用本轮可见的附图消息正整数序号')
                  const images = await scope.readImages!(sourceSeq, () => !signal.aborted && scope.isCurrent(), signal)
                  await ensureCurrent()
                  if (!Array.isArray(images) || images.length > 2) throw new Error('消息图片读取结果无效或超出数量上限')
                  return images.map(validateAgentToolImage)
                } : undefined
              const sendBundle = scope.sendBundle
                ? async (items: readonly MessageBundleItem[], sourceGuard?: AgentToolDeliveryGuard) => {
                  if (signal.aborted || !scope.isCurrent()) throw new Error('工具权限已失效')
                  ensureMediaKnown()
                  // Own immutable bytes/text before an asynchronous authorization wait.
                  const validated = validateMessageBundle(items)
                  return deliverFromSource(sourceGuard, current => scope.sendBundle!(validated, current))
                } : undefined
              const readMember = scope.readMember ? async (userId: string) => {
                if (!isPlatformIdentifier(userId)) throw new Error('成员标识无效')
                await ensureCurrent()
                const result = await scope.readMember!(userId, () => !signal.aborted && scope.isCurrent(), signal)
                await ensureCurrent()
                return result
              } : undefined
              const listMembers = scope.listMembers ? async () => {
                await ensureCurrent()
                const result = await scope.listMembers!(() => !signal.aborted && scope.isCurrent(), signal)
                await ensureCurrent()
                return result
              } : undefined
              const readHistory = scope.readHistory ? async (input: Record<string, unknown>) => {
                usedHistory = true
                // Snapshot model arguments before awaiting authorization.
                const owned: Record<string, unknown> = JSON.parse(JSON.stringify(input))
                await ensureCurrent()
                const result = await scope.readHistory!(owned, () => !signal.aborted && scope.isCurrent(), signal)
                await ensureCurrent()
                return result
              } : undefined
              const readFile = dataPolicy === 'ephemeral' && scope.readFile ? async (input: AgentFileRequest) => {
                usedHistory = true
                const owned = snapshotAgentFileRequest(input)
                await ensureCurrent()
                const result = await scope.readFile!(owned, () => !signal.aborted && scope.isCurrent(), signal)
                await ensureCurrent()
                return validateAgentFileBytes(result)
              } : undefined
              const readVideo = dataPolicy === 'ephemeral' && scope.actor.kind === 'user' && scope.binding.target.kind === 'group' && scope.readVideo ? async () => {
                usedHistory = true
                await ensureCurrent()
                // Keep definition/config authority alive after this tool's timeout
                // controller is released; the read signal still bounds this call.
                const result = await scope.readVideo!(scope.isCurrent, signal)
                await ensureCurrent()
                return validateAgentVideoInput(result)
              } : undefined
              const listFiles = dataPolicy === 'ephemeral' && scope.listFiles ? async (input: { readonly query?: string; readonly folderPath?: string }) => {
                usedHistory = true
                if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'query' && key !== 'folderPath')) throw new Error('文件目录选择参数无效')
                const owned = JSON.parse(JSON.stringify(input)) as { query?: string; folderPath?: string }
                for (const key of ['query', 'folderPath'] as const) if (owned[key] !== undefined && (typeof owned[key] !== 'string' || owned[key]!.length > 1024 || /[\u0000-\u001f\u007f]/u.test(owned[key]!))) throw new Error('文件目录选择参数无效')
                await ensureCurrent()
                const result = await scope.listFiles!(Object.freeze(owned), () => !signal.aborted && scope.isCurrent(), signal)
                await ensureCurrent()
                return validateAgentFileListing(result)
              } : undefined
              const sendMessage = scope.sendMessage ? async (message: AgentToolMessage) => {
                ensureMediaKnown()
                const owned = validateAgentToolMessage(message)
                await ensureCurrent()
                const receipt = normalizeDeliveryReceipt(await scope.sendMessage!(owned, () => !signal.aborted && scope.isCurrent(), signal))
                if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                await ensureCurrent()
                return receipt
              } : undefined
              const interact = dataPolicy !== 'ephemeral' && scope.interact ? async (plan: AgentInteractionPlan): Promise<AgentInteractionResult> => {
                ensureMediaKnown()
                if (usedHistory) throw new Error('临时资料回合不允许外部互动')
                const owned = validateAgentInteractionPlan(plan, scope.binding.target.account)
                await ensureCurrent()
                const result = normalizeAgentInteractionResult(await scope.interact!(owned, () => !signal.aborted && scope.isCurrent(), signal, ensureCurrent), owned.operations.length)
                if (result.state === 'unknown') mediaDeliveryUnknown = true
                return result
              } : undefined
              let abort: (() => void) | undefined
              const result = await Promise.race([
                Promise.resolve().then(async () => {
                  await ensureCurrent()
                  const { binding, actor, request, botUserId, privatePeer, persona, recordUsage } = scope
                  const result = await execute(input, {
                    binding, actor, signal, isCurrent: () => !signal.aborted && scope.isCurrent(), ensureCurrent,
                    ...(request ? { request } : {}),
                    ...(botUserId ? { botUserId } : {}),
                    ...(privatePeer ? { privatePeer } : {}),
                    ...(persona ? { persona } : {}),
                    ...(recordUsage ? { recordUsage } : {}),
                    ...(scope.qzoneAffinity ? { qzoneAffinity: scope.qzoneAffinity } : {}),
                    ...(scope.qzoneCandidates ? { qzoneCandidates: scope.qzoneCandidates } : {}),
                    ...(scope.reviewQqText ? { reviewQqText: scope.reviewQqText } : {}),
                    ...(scope.qzone ? { qzone: scope.qzone } : {}),
                    ...(sendImage ? { sendImage } : {}),
                    ...(sendFile ? { sendFile } : {}),
                    ...(sendAudio ? { sendAudio } : {}),
                    ...(sendVideo ? { sendVideo } : {}),
                    ...(sendMusic ? { sendMusic } : {}),
                    ...(sendVideoCard ? { sendVideoCard } : {}),
                    ...(sendMediaRelay ? { sendMediaRelay } : {}),
                    ...(interact ? { interact } : {}),
                    ...(scope.runQqAction ? { runQqAction: async (kind, operation) => {
                      ensureMediaKnown()
                      if (usedHistory) throw new Error('临时资料不能授权QQ扩展动作')
                      await ensureCurrent()
                      const receipt = await scope.runQqAction!(kind, async guard => {
                        const current = () => !signal.aborted && scope.isCurrent() && guard.isCurrent()
                        const ensure = async () => { await ensureCurrent(); await guard.ensureCurrent(); if (!current()) throw new Error('QQ扩展动作已失效') }
                        return operation({ signal: AbortSignal.any([signal, guard.signal]), isCurrent: current, ensureCurrent: ensure })
                      })
                      if (receipt.state === 'unknown') mediaDeliveryUnknown = true
                      return receipt
                    } } : {}),
                    ...(isSourceAvailable ? { isSourceAvailable } : {}),
                    ...(readImages ? { readImages } : {}),
                    ...(sendBundle ? { sendBundle } : {}),
                    ...(sendMessage ? { sendMessage } : {}),
                    ...(readMember ? { readMember } : {}),
                    ...(listMembers ? { listMembers } : {}),
                    ...(readHistory ? { readHistory } : {}),
                    ...(readFile ? { readFile } : {}),
                    ...(readVideo ? { readVideo } : {}),
                    ...(listFiles ? { listFiles } : {}),
                  })
                  if (result && origin === 'builtin' && this.name === 'searchInformationTool') {
                    const failure = observedSearchFailure(result)
                    if (failure) reportFailure?.(failure)
                  }
                  await ensureCurrent()
                  if (ports.observeWebRead && origin === 'builtin' && this.name === 'webParserTool' && inherited && result) {
                    await ports.observeWebRead(result, { binding, actor, signal, isCurrent: () => !signal.aborted && scope.isCurrent(),
                      ...(request ? { request } : {}) }, inherited)
                    await ensureCurrent()
                  }
                  return result
                }),
                new Promise<never>((_resolve, reject) => {
                  abort = () => reject(new Error('Agent tool cancelled'))
                  signal.addEventListener('abort', abort, { once: true })
                  if (signal.aborted) abort()
                }),
              ]).finally(() => { if (abort) signal.removeEventListener('abort', abort) })
              if (signal.aborted || !scope.isCurrent()) return outcome('unknown', '执行期间回合已失效，迟到结果不再使用；核实前不重复执行')
              if (fileDeliveryUnknown) return outcome('unknown', '文件上传结果未知，核实前不重复执行或发送')
              if (mediaDeliveryUnknown) return outcome('unknown', '媒体投递结果未知，请核实后再操作')
              if (!result || !['succeeded', 'failed', 'unknown'].includes(result.status) || typeof result.content !== 'string') {
                return outcome('unknown', '工具没有返回有效执行回执，核实前不重复执行')
              }
              return outcome(result.status === 'succeeded' ? 'success' : result.status === 'failed' ? 'error' : 'unknown', result.content.slice(0, usedHistory ? 32_000 : maxChars))
            } catch (error) {
              const timedOut = signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError'
              reportFailure?.({ code: timedOut ? 'tool_timeout' : signal.aborted ? 'tool_cancelled' : 'tool_threw', outcome: 'unknown', error })
              return outcome('unknown', '工具执行未能确认结果，核实前不重复执行')
            } finally { clearInterval(timer); cancel.abort(); release?.() }
          }
        }
        const instance = new HostTool()
        next.set(instance.name, instance)
        nextCache.set(instance.name, { definition, origin, instance })
        if (origin === 'builtin') nextBuiltIn.push(instance.name)
      }
    }
    instances = next; builtIn = nextBuiltIn; cached = nextCache
  }
  refresh()
  return {
    listRegistryToolNames: () => { refresh(); return { builtIn: [...builtIn], all: [...instances.keys()] } },
    isExtraToolAutonomous: (name: string) => { refresh(); return builtIn.includes(name) },
    getExtraTools: (names: string[]) => { refresh(); return [...new Set(names)].flatMap(name => instances.has(name) ? [instances.get(name)!] : []) },
  }
}
