import { createHash } from 'node:crypto'

import type { KernelToolContext, KernelToolDefinition, KernelToolExecutionResult } from '../../../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { UnifiedEmbeddingPort } from '../../../../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { DeviceNodeGateway } from '../../../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { CrossDeviceOrchestratorPort, DeviceOtaServicePort } from '../../../../../packages/core/contracts/deviceOta.js'
import type { VibeScopeKind } from '../../../../../packages/plugin-sdk/contracts/livingMemory.js'
import type { CommitmentRecord, UnifiedCommitmentStatus, UnifiedScopeKey, UnifiedStoragePort } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { computeNextRecurringSchedule } from '../../../../../packages/core/control-plane/events/domain/eventPolicy.js'
import { canScopeReadLongTermEntry, serializeUnifiedScopeKey } from '../../../../../packages/plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'
import { GOAL_INTERVAL_LIMIT, GOAL_OBJECTIVE_LIMIT, GOAL_TITLE_LIMIT, validateGoalInput } from '../../../../../packages/plugin-sdk/modules/kernel/domain/goalTrackerPolicy.js'
import { ToolInputError } from '../../../../../packages/core/kernel/domain/toolInputError.js'
import { GoalTrackerError, type ButlerGoalTracker } from '../../../../../packages/core/butler/kernel/infrastructure/butlerGoalTracker.js'
import { createRemoteOpsTools } from '../../../../../packages/core/kernel/infrastructure/remoteOpsTools.js'

export interface JarvisBuiltinToolsOptions {
  readonly storage: UnifiedStoragePort
  readonly agentId: string
  readonly ownerUserId: string
  readonly embeddingPort?: UnifiedEmbeddingPort
  readonly timezoneOffsetHours?: () => number
  readonly getTimezoneOffsetHours?: () => number
  readonly webSearch?: (query: string, signal: AbortSignal, context?: KernelToolContext) => Promise<string>
  readonly deviceGateway?: DeviceNodeGateway
  readonly getOtaService?: () => DeviceOtaServicePort | undefined
  readonly getCrossDeviceOrchestrator?: () => CrossDeviceOrchestratorPort | undefined
  readonly goalTracker?: Pick<ButlerGoalTracker, 'createGoal' | 'listGoals'> &
    Partial<Pick<ButlerGoalTracker, 'setGoalStatus' | 'runGoalNow' | 'updateGoal'>>
  readonly allowsText?: (text: string) => boolean
  readonly onVibeSamplesChanged?: () => void | Promise<void>
  readonly now?: () => number
}

const memoryKinds = ['person_fact', 'preference', 'self_note', 'knowledge'] as const
const vibeScopeKinds: readonly VibeScopeKind[] = ['any', 'owner', 'private', 'group', 'device']
const activeCommitmentStatuses: readonly UnifiedCommitmentStatus[] = ['pending', 'awaiting_approval', 'claimed', 'executing']
const maxMemoryLength = 1000
const maxQueryLength = 400
const maxIdLength = 160
const maxTitleLength = 160
const maxCronLength = 128
const maxResults = 20
const maxWebResultLength = 8000
const maxDigestGroups = 8
const maxDigestMessageLength = 180
const maxDigestHighlights = 6
const maxDigestSummaryLength = 320
const urlPattern = /https?:\/\/[^\s<>]+/iu
const controlCharsPattern = /[\u0000-\u001f\u007f-\u009f]+/gu
const goalStatusByAction = { pause: 'paused', resume: 'active', complete: 'completed', cancel: 'cancelled' } as const
const goalActions = ['pause', 'resume', 'complete', 'cancel', 'run_now', 'update'] as const
const hourMs = 3_600_000
const maxDateMs = 8_640_000_000_000_000
const weekdayFormatter = new Intl.DateTimeFormat('en', { weekday: 'long', timeZone: 'UTC' })
const isoDateTime = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u

function objectParameters(properties: Record<string, unknown> = {}, required: readonly string[] = []) {
  return { type: 'object', additionalProperties: false, properties, required }
}

function textParameter(maxLength: number) {
  return { type: 'string', minLength: 1, maxLength }
}

const limitParameter = { type: 'integer', minimum: 1, maximum: maxResults }

function readText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || !value.trim()) throw new ToolInputError(`Invalid ${field}`)
  return value.trim()
}

function readLimit(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new ToolInputError('Invalid limit')
  return Math.min(value, maxResults)
}

function readBoundedInt(value: unknown, field: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ToolInputError(`Invalid ${field}`)
  }
  return value
}

function truncateDigestText(text: string, maxLength: number): string {
  return text.replace(controlCharsPattern, ' ').replace(/\s+/gu, ' ').trim().slice(0, maxLength)
}

function matchesDigestGroupId(scopeId: string, groupId: string): boolean {
  return scopeId === groupId
    || scopeId === `qq:shared:${groupId}`
    || (scopeId.startsWith('qq:account:') && scopeId.endsWith(`:${groupId}`))
}

function readScheduleAtIso(value: unknown): number {
  const text = readText(value, 'scheduleAtIso', 40)
  const date = isoDateTime.exec(text)?.[1]
  if (!date) throw new ToolInputError('Invalid scheduleAtIso')
  const midnight = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) {
    throw new ToolInputError('Invalid scheduleAtIso')
  }
  return Date.parse(text)
}

function isValidScheduleAt(value: number | undefined, at: number): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= at && value <= maxDateMs
}

function canWriteOwnerScope(context: KernelToolContext, agentId: string): boolean {
  return context.scope.trustDomain === 'owner' && context.scope.agentId === agentId
}

function succeeded(data: Record<string, unknown>): KernelToolExecutionResult {
  return { status: 'succeeded', content: JSON.stringify(data), data }
}

function failed(content: string): KernelToolExecutionResult {
  return { status: 'failed', content }
}

function commitmentSummary({ id, title, kind, status, scheduleAt, cronExpr }: CommitmentRecord) {
  return { id, title: title.slice(0, maxTitleLength), kind, status, scheduleAt, cronExpr }
}

function reminderRequestIdentity({ platform, turnId, scope, senderId, clientTurnId, platformMessageId }: KernelToolContext) {
  // Existing QQ records hash the turn ID directly. Devices in Web sessions use a device-qualified platform ID.
  if (platform === 'qq') return turnId.startsWith('qq:') ? turnId : undefined
  if ((platform === 'web' || platform === 'device') && (clientTurnId || platformMessageId)) {
    return [platform, serializeUnifiedScopeKey(scope), senderId, clientTurnId, platformMessageId]
  }
}

export function createJarvisBuiltinTools(options: JarvisBuiltinToolsOptions): readonly KernelToolDefinition[] {
  const {
    storage: { working, longTerm, commitments, living }, agentId, ownerUserId, embeddingPort, timezoneOffsetHours, getTimezoneOffsetHours, webSearch,
    deviceGateway, getOtaService, getCrossDeviceOrchestrator, goalTracker, allowsText, onVibeSamplesChanged, now = Date.now,
  } = options
  const resolveTimezoneOffset = () => timezoneOffsetHours?.() ?? getTimezoneOffsetHours?.() ?? 8
  const ownerTarget: UnifiedScopeKey = { agentId, trustDomain: 'owner', scopeKind: 'owner', scopeId: ownerUserId }
  const tools: KernelToolDefinition[] = [
    {
      name: 'jarvis_current_time',
      description: 'Read the current UTC time and the local time and weekday in the configured timezone.',
      parameters: objectParameters(),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute() {
        const timestampMs = now()
        const offset = resolveTimezoneOffset()
        const local = new Date(timestampMs + offset * hourMs)
        return succeeded({ utcIso: new Date(timestampMs).toISOString(),
          localTime: local.toISOString().slice(0, 19).replace('T', ' '), weekday: weekdayFormatter.format(local),
          timestampMs, timezoneOffsetHours: offset })
      },
    },
    {
      name: 'jarvis_memory_search',
      description: 'Search long-term memories visible in the current trust domain.',
      parameters: objectParameters({ query: textParameter(maxQueryLength), limit: limitParameter }, ['query']),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        const { scope } = context
        if (scope.agentId !== agentId) return failed('Permission denied for this agent')
        const queryText = readText(input.query, 'query', maxQueryLength)
        const limit = readLimit(input.limit, 10)
        const at = now()
        await context.ensureCurrent()
        const embedding = embeddingPort?.configured
          ? await embeddingPort.embed(queryText, context.signal ? { signal: context.signal } : undefined).catch(() => null)
          : null
        await context.ensureCurrent()
        // Owner storage searches can also rank Public entries. Retrieve the full search window before filtering.
        const hits = await longTerm.hybridSearch({
          viewerScope: scope, queryText, limit: scope.trustDomain === 'owner' ? 100 : limit, now: at, minVectorSimilarity: 0.38,
          ...(context.platform === 'qq' && scope.scopeId.startsWith('qq:account:') ? { exactScopeOnly: true } : {}),
          ...(embedding ? { queryEmbedding: embedding.vector, embeddingModel: embedding.model } : {}),
        })
        return succeeded({ hits: hits.filter(({ entry }) => entry.scope.trustDomain === scope.trustDomain &&
          canScopeReadLongTermEntry(scope, entry, { now: at })).slice(0, limit).map(({ entry, rrfScore }) => ({
          id: entry.id, kind: entry.kind, content: entry.content.slice(0, maxMemoryLength), score: rrfScore, confidence: entry.confidence,
        })) })
      },
    },
    {
      name: 'jarvis_memory_remember',
      description: 'Save a confirmed Owner memory. Defaults to a self note when no kind is specified.',
      parameters: objectParameters({ content: textParameter(maxMemoryLength), kind: { type: 'string', enum: memoryKinds },
        subjectId: textParameter(maxIdLength) }, ['content']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const content = readText(input.content, 'content', maxMemoryLength)
        const kind = input.kind === undefined ? 'self_note' : memoryKinds.find(candidate => candidate === input.kind)
        if (!kind) throw new ToolInputError('Invalid memory kind')
        const subjectId = input.subjectId === undefined ? undefined : readText(input.subjectId, 'subjectId', maxIdLength)
        const at = now()
        const generation = await longTerm.getDeletionGeneration?.(context.scope.agentId)
        const provenance = { sourceScopeKey: serializeUnifiedScopeKey(context.scope), authorId: context.senderId, occurredAt: at }
        await context.ensureCurrent()
        const embedding = embeddingPort?.configured
          ? await embeddingPort.embed(content, context.signal ? { signal: context.signal } : undefined).catch(() => null)
          : null
        await context.ensureCurrent()
        const entry = await longTerm.upsertEntry({ scope: context.scope, kind, content, epistemic: 'confirmed', provenance, now: at,
          ...(generation === undefined ? {} : { expectedDeletionGeneration: generation }),
          ...(subjectId === undefined ? {} : { subjectId }),
          ...(embedding ? { embedding: embedding.vector, embeddingModel: embedding.model } : {}),
        })
        return succeeded({ id: entry.id, kind: entry.kind, embedded: Boolean(embedding) })
      },
    },
    {
      name: 'jarvis_memory_forget',
      description: 'Forget an Owner memory by ID. A matching subject ID also hides older memories for that subject in the same scope.',
      parameters: objectParameters({ memoryId: textParameter(maxIdLength), subjectId: textParameter(maxIdLength) }, ['memoryId']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const memoryId = readText(input.memoryId, 'memoryId', maxIdLength)
        const subjectId = input.subjectId === undefined ? undefined : readText(input.subjectId, 'subjectId', maxIdLength)
        const entry = await longTerm.getEntry(memoryId)
        if (!entry || entry.scope.agentId !== agentId || entry.scope.trustDomain !== 'owner' ||
            entry.scope.ownerUserId !== context.scope.ownerUserId ||
            ((context.scope.ownerUserId !== undefined ||
              (context.platform === 'qq' && context.scope.scopeId.startsWith('qq:account:'))) &&
              entry.scopeKey !== serializeUnifiedScopeKey(context.scope))) return failed('Memory not found')
        const at = now()
        if (subjectId !== undefined) {
          if (entry.subjectId !== subjectId) return failed('Subject ID does not match the memory')
          await context.ensureCurrent()
          if (options.storage.redactSubject) {
            await options.storage.redactSubject({
              agentId,
              subjectId,
              scope: entry.scope,
              disabled: true,
              now: at,
            })
          } else {
            const previous = (await longTerm.getRedactions(agentId, subjectId)).find(rule => rule.scopeKey === entry.scopeKey)
            await longTerm.recordRedaction({
              agentId,
              subjectId,
              scopeKey: entry.scopeKey,
              disabled: previous?.disabled ?? false,
              erasedBeforeAt: Math.max(1, at, entry.createdAt),
              updatedAt: Math.max(at, previous?.updatedAt ?? at),
            })
            await longTerm.purgeSubject(agentId, subjectId, entry.scope, at)
            await living?.purgeOpenLoopsBySubject({ agentId, subjectId, scopeKey: entry.scopeKey })
          }
        } else if (entry.status !== 'superseded' && entry.status !== 'redacted') {
          await context.ensureCurrent()
          if (longTerm.redactEntry) {
            await longTerm.redactEntry(memoryId, { agentId, now: at })
          } else {
            await longTerm.upsertEntry({ scope: entry.scope, kind: entry.kind, content: 'Forgotten memory', supersedesId: memoryId,
              epistemic: 'confirmed', provenance: { sourceScopeKey: entry.scopeKey, occurredAt: at }, now: at, expiresAt: 0 })
          }
        }
        return succeeded({ memoryId, forgotten: true })
      },
    },
    {
      name: 'jarvis_reminder_create',
      description: 'Create an Owner reminder or recurring task. An ISO time or delay can set the first run of a recurring task. Use the receipt to explain where the reminder will appear.',
      parameters: objectParameters({ title: textParameter(maxTitleLength), note: textParameter(maxMemoryLength),
        delaySeconds: { type: 'number', minimum: 0 }, scheduleAtIso: { type: 'string', format: 'date-time' },
        cronExpr: textParameter(maxCronLength) }, ['title']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const title = readText(input.title, 'title', maxTitleLength)
        const note = input.note === undefined ? undefined : readText(input.note, 'note', maxMemoryLength)
        const at = now()
        let scheduleAt: number | undefined
        if (input.delaySeconds !== undefined) {
          const { delaySeconds } = input
          if (typeof delaySeconds !== 'number' || !Number.isFinite(delaySeconds) || delaySeconds < 0) throw new ToolInputError('Invalid delaySeconds')
          scheduleAt = at + Math.round(delaySeconds * 1000)
          if (!isValidScheduleAt(scheduleAt, at)) throw new ToolInputError('Invalid delaySeconds')
        }
        if (input.scheduleAtIso !== undefined) {
          scheduleAt = readScheduleAtIso(input.scheduleAtIso)
          if (!isValidScheduleAt(scheduleAt, at)) throw new ToolInputError('scheduleAtIso must be current or future')
        }
        const cronExpr = input.cronExpr === undefined ? undefined : readText(input.cronExpr, 'cronExpr', maxCronLength)
        if (cronExpr !== undefined) {
          const next = computeNextRecurringSchedule(cronExpr, at, resolveTimezoneOffset())
          if (!isValidScheduleAt(next, at)) throw new ToolInputError('Invalid cronExpr')
          scheduleAt ??= next
        }
        if (scheduleAt === undefined) throw new ToolInputError('A reminder schedule is required')
        await context.ensureCurrent()
        const request = reminderRequestIdentity(context)
        const idempotencyKey = request !== undefined ?
          `${context.platform}-reminder:${createHash('sha256').update(JSON.stringify([request, title, note,
            input.scheduleAtIso !== undefined ? scheduleAt : input.delaySeconds, cronExpr,
            input.scheduleAtIso !== undefined])).digest('hex')}` : undefined
        const { record } = await commitments.create({ agentId, trustDomain: 'owner', target: ownerTarget, createdBy: context.senderId,
          kind: cronExpr === undefined ? 'reminder' : 'recurring_task', riskTier: 'L1_SAFE_WRITE', title,
          payloadJson: JSON.stringify({ note, ...(context.platform === 'qq' ? { qqAccountId: context.accountId } : {}) }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }), scheduleAt,
          ...(cronExpr === undefined ? {} : { cronExpr }), now: at })
        return succeeded({ ...commitmentSummary(record),
          notification: { sessionId: 'default', channel: 'web_timeline', external: 'configured_channels' },
          deliveryNote: '到期后会记录到 Web 默认会话。外部渠道以届时实际送达回执为准。',
        })
      },
    },
    {
      name: 'jarvis_reminder_list',
      description: 'List pending, awaiting approval, claimed, and executing commitments visible in the current trust domain.',
      parameters: objectParameters({ limit: limitParameter }),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        const { scope } = context
        if (scope.agentId !== agentId) return failed('Permission denied for this agent')
        const limit = readLimit(input.limit, maxResults)
        await context.ensureCurrent()
        const records = await commitments.list({ agentId, statuses: activeCommitmentStatuses,
          ...(scope.trustDomain === 'public' ? { target: scope, limit } : {}) })
        return succeeded({ commitments: records.filter(record => record.agentId === agentId && record.trustDomain === scope.trustDomain)
          .slice(0, limit).map(commitmentSummary) })
      },
    },
    {
      name: 'jarvis_reminder_cancel',
      description: 'Cancel an Owner commitment by ID.',
      parameters: objectParameters({ id: textParameter(maxIdLength) }, ['id']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const id = readText(input.id, 'id', maxIdLength)
        const record = await commitments.get(id)
        if (!record || record.agentId !== agentId || record.trustDomain !== 'owner') return failed('Commitment not found')
        await context.ensureCurrent()
        const cancelled = await commitments.cancel(id, 'cancelled_by_owner', now())
        return cancelled ? succeeded(commitmentSummary(cancelled)) : failed('Commitment cannot be cancelled')
      },
    },
    {
      name: 'shiloh_group_digest',
      description: 'Owner-only read-only digest of recent public group discussions visible to Shiloh (mentions of owner, active topics, shared links, and highlights). Strictly one-way: never exposes owner data to groups.',
      parameters: objectParameters({
        hours: { type: 'integer', minimum: 1, maximum: 72 },
        groupId: textParameter(maxIdLength),
        keyword: textParameter(120),
        limitPerGroup: { type: 'integer', minimum: 1, maximum: 25 },
      }),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        if (context.scope.trustDomain !== 'owner' || context.scope.agentId !== agentId) {
          return failed('Permission denied. Owner scope required')
        }
        const hours = readBoundedInt(input.hours, 'hours', 1, 72, 24)
        const groupId = input.groupId === undefined ? undefined : readText(input.groupId, 'groupId', maxIdLength)
        const keyword = input.keyword === undefined ? undefined : readText(input.keyword, 'keyword', 120)
        const limitPerGroup = readBoundedInt(input.limitPerGroup, 'limitPerGroup', 1, 25, 12)
        const at = now()
        const cutoff = at - hours * hourMs
        await context.ensureCurrent()
        if (!working.listSessions) {
          return succeeded({ hours, groupsScanned: 0, groups: [] })
        }
        const sessions = await working.listSessions({ trustDomain: 'public', agentId, scopeKind: 'group', limit: 30 })
        const matchedSessions = groupId === undefined
          ? sessions
          : sessions.filter(session => matchesDigestGroupId(session.scope.scopeId, groupId))
        const keywordLower = keyword?.toLowerCase()
        const ownerLower = ownerUserId.trim().toLowerCase()
        const groups: Array<{
          scopeId: string
          activeSummary: string
          messageCount: number
          highlights: Array<{ senderName: string; role: string; text: string; createdAt: number }>
          recentMessages: Array<{ senderName: string; role: string; text: string; createdAt: number }>
        }> = []

        for (const session of matchedSessions) {
          if (groups.length >= maxDigestGroups) break
          const messages = await working.listRecentMessages(session.scope, {
            limit: Math.max(limitPerGroup * 3, 60),
            includeRecalled: false,
            now: at,
          })
          const inWindow = messages.filter(message =>
            message.recalledAt === null
            && message.createdAt >= cutoff
            && message.createdAt <= at
            && allowsText?.(message.text) !== false
            && (!keywordLower || message.text.toLowerCase().includes(keywordLower)),
          )
          if (!inWindow.length) continue
          const formatMessage = (message: (typeof inWindow)[number]) => ({
            senderName: truncateDigestText(message.senderName, 60),
            role: message.role,
            text: truncateDigestText(message.text, maxDigestMessageLength),
            createdAt: message.createdAt,
          })
          const highlights = inWindow
            .filter(message =>
              (ownerLower.length > 0 && message.text.toLowerCase().includes(ownerLower))
              || urlPattern.test(message.text),
            )
            .slice(-maxDigestHighlights)
            .map(formatMessage)
          const recentMessages = inWindow.slice(-limitPerGroup).map(formatMessage)
          const safeSummary = allowsText?.(session.activeSummary) === false
            ? ''
            : truncateDigestText(session.activeSummary, maxDigestSummaryLength)
          groups.push({
            scopeId: session.scope.scopeId,
            activeSummary: safeSummary,
            messageCount: inWindow.length,
            highlights,
            recentMessages,
          })
        }
        return succeeded({ hours, groupsScanned: matchedSessions.length, groups })
      },
    },
    {
      name: 'shiloh_vibe_feedback',
      description: 'Owner-only tool to record a tone/style preference sample (vibe tuning) so Shiloh adapts her phrasing to your taste over time.',
      parameters: objectParameters({
        preferredExample: textParameter(240),
        badExample: textParameter(240),
        scenarioTag: textParameter(60),
        scopeKind: { type: 'string', enum: vibeScopeKinds },
        note: textParameter(160),
        personaId: textParameter(80),
      }, ['preferredExample']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        if (!living) return failed('Living memory store is unavailable')
        const preferredExample = readText(input.preferredExample, 'preferredExample', 240)
        const badExample = input.badExample === undefined ? undefined : readText(input.badExample, 'badExample', 240)
        const scenarioTag = input.scenarioTag === undefined ? undefined : readText(input.scenarioTag, 'scenarioTag', 60)
        const scopeKind = input.scopeKind === undefined
          ? undefined
          : vibeScopeKinds.find(candidate => candidate === input.scopeKind)
        if (input.scopeKind !== undefined && !scopeKind) throw new ToolInputError('Invalid scopeKind')
        const note = input.note === undefined ? undefined : readText(input.note, 'note', 160)
        const personaId = input.personaId === undefined ? undefined : readText(input.personaId, 'personaId', 80)
        for (const text of [preferredExample, badExample, scenarioTag, note]) {
          if (text && allowsText?.(text) === false) return failed('Input rejected by safety policy')
        }
        await context.ensureCurrent()
        const saved = await living.saveVibeSample({
          agentId,
          preferredExample,
          ...(badExample === undefined ? {} : { badExample }),
          ...(scenarioTag === undefined ? {} : { scenarioTag }),
          ...(scopeKind === undefined ? {} : { scopeKind }),
          ...(note === undefined ? {} : { note }),
          ...(personaId === undefined ? {} : { personaId }),
          createdAt: now(),
        })
        await onVibeSamplesChanged?.()
        return succeeded({ id: saved.id, saved: true })
      },
    },
    {
      name: 'shiloh_journal_read',
      description: "Owner-only read-only tool to view Shiloh's recent evening journal entries written from real interactions.",
      parameters: objectParameters({
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      }),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        if (context.scope.trustDomain !== 'owner' || context.scope.agentId !== agentId) {
          return failed('Permission denied. Owner scope required')
        }
        const limit = readBoundedInt(input.limit, 'limit', 1, 30, 7)
        await context.ensureCurrent()
        const entries = living ? await living.listJournalEntries({ agentId, limit }) : []
        return succeeded({ entries })
      },
    },
  ]

  if (goalTracker) {
    tools.push({
      name: 'shiloh_list_goals',
      description: 'List the Owner’s tracked goals, latest findings, and daily goal tracking budget.',
      parameters: objectParameters(),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        if (Object.keys(input).length) throw new ToolInputError('Unexpected list goals arguments')
        await context.ensureCurrent()
        return succeeded(await goalTracker.listGoals())
      },
    })
    if (typeof goalTracker.setGoalStatus === 'function') tools.push({
      name: 'shiloh_manage_goal',
      description: 'Pause, resume, complete, cancel, run, or update an Owner tracked goal.',
      parameters: objectParameters({
        goalId: textParameter(maxIdLength),
        action: { type: 'string', enum: goalActions },
        intervalHours: { type: 'integer', minimum: 1, maximum: GOAL_INTERVAL_LIMIT },
        notifyOnChange: { type: 'boolean' }, objective: { ...textParameter(GOAL_OBJECTIVE_LIMIT), minLength: 4 },
        force: { type: 'boolean', description: 'Allow run_now to bypass the schedule, daily budget, disabled tracking, or quiet hours.' },
      }, ['goalId', 'action']),
      riskTier: 'L1_SAFE_WRITE',
      timeoutMs: 120_000,
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const allowed = ['goalId', 'action', 'intervalHours', 'notifyOnChange', 'objective', 'force']
        if (Object.keys(input).some(key => !allowed.includes(key))) throw new ToolInputError('Unexpected manage goal arguments')
        const goalId = readText(input.goalId, 'goalId', maxIdLength)
        const action = goalActions.find(value => value === input.action)
        if (!action) throw new ToolInputError('Invalid goal action')
        if (input.force !== undefined && typeof input.force !== 'boolean') throw new ToolInputError('Invalid force')
        await context.ensureCurrent()
        const ensureCurrent = () => {
          context.signal?.throwIfAborted()
          if (!context.isCurrent()) throw new Error('Goal management authority expired')
        }
        try {
          if (action === 'run_now') {
            if (!goalTracker.runGoalNow) return failed('Immediate goal runs are unavailable')
            const { goal, finding } = await goalTracker.runGoalNow(goalId, {
              force: input.force === true, now: now(), ...(context.signal ? { signal: context.signal } : {}), ensureCurrent,
            })
            return succeeded({ goal, finding })
          }
          if (action === 'update') {
            if (!goalTracker.updateGoal) return failed('Goal updates are unavailable')
            const { objective, intervalHours, notifyOnChange } = input
            if (objective !== undefined && typeof objective !== 'string') throw new ToolInputError('Invalid objective')
            if (intervalHours !== undefined && typeof intervalHours !== 'number') throw new ToolInputError('Invalid intervalHours')
            if (notifyOnChange !== undefined && typeof notifyOnChange !== 'boolean') throw new ToolInputError('Invalid notifyOnChange')
            const goal = await goalTracker.updateGoal(goalId, {
              ...(objective === undefined ? {} : { objective }),
              ...(intervalHours === undefined ? {} : { intervalHours }),
              ...(notifyOnChange === undefined ? {} : { notifyOnChange }),
            }, { now: now(), ensureCurrent })
            return goal ? succeeded({ goal }) : failed('Goal not found')
          }
          const goal = await goalTracker.setGoalStatus!(goalId, goalStatusByAction[action], { now: now(), ensureCurrent })
          return goal ? succeeded({ goal }) : failed('Goal not found')
        } catch (error) {
          if (error instanceof GoalTrackerError) return failed(error.code)
          throw error
        }
      },
    })
    tools.push({
      name: 'shiloh_track_goal',
      description: 'Create a recurring Owner goal to monitor a topic for developments. Use when the Owner asks to keep tracking something, such as “帮我持续追踪”.',
      parameters: objectParameters({ title: textParameter(GOAL_TITLE_LIMIT),
        objective: { ...textParameter(GOAL_OBJECTIVE_LIMIT), minLength: 4 },
        intervalHours: { type: 'integer', minimum: 1, maximum: GOAL_INTERVAL_LIMIT },
        notifyOnChange: { type: 'boolean' },
      }, ['title', 'objective']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        if (Object.keys(input).some(key => !['title', 'objective', 'intervalHours', 'notifyOnChange'].includes(key))) {
          throw new ToolInputError('Unexpected track goal arguments')
        }
        let goal
        try {
          goal = validateGoalInput({ title: input.title, objective: input.objective, intervalHours: input.intervalHours,
            notifyOnChange: input.notifyOnChange })
        } catch (error) {
          if (error instanceof TypeError) return failed(error.message)
          throw error
        }
        await context.ensureCurrent()
        return succeeded({ goal: await goalTracker.createGoal({ ...goal, now: now(), ensureCurrent: () => {
          context.signal?.throwIfAborted()
          if (!context.isCurrent()) throw new Error('Goal creation authority expired')
        } }) })
      },
    })
  }

  if (webSearch) {
    tools.push({
      name: 'jarvis_web_search',
      description: 'Search the web using the configured provider.',
      parameters: objectParameters({ query: textParameter(maxQueryLength) }, ['query']),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(input, context) {
        const query = readText(input.query, 'query', maxQueryLength)
        const signal = context.signal ?? new AbortController().signal
        await context.ensureCurrent()
        signal.throwIfAborted()
        try {
          const result = await webSearch(query, signal, context)
          signal.throwIfAborted()
          return { status: 'succeeded', content: result.slice(0, maxWebResultLength) }
        } catch {
          signal.throwIfAborted()
          return failed('Web search failed')
        }
      },
    })
  }

  if (deviceGateway) {
    if (options.storage.remoteOps) {
      tools.push(...createRemoteOpsTools(options.storage.remoteOps, deviceGateway, agentId, ownerUserId, now))
    }
    tools.push({
      name: 'jarvis_device_list',
      description: 'List paired Owner devices (online and offline), versions, capabilities, and available OTA update version.',
      parameters: objectParameters(),
      riskTier: 'L0_READ',
      readOnly: true,
      async execute(_input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        await context.ensureCurrent()
        const latestRelease = getOtaService?.()?.getLatestRelease() ?? null
        const devices = (deviceGateway.listKnownDevices?.(ownerUserId)
          ?? deviceGateway.listConnectedDevices().filter(d => d.ownerUserId === ownerUserId).map(d => ({
            ...d, online: true, lastSeenAt: d.lastHeartbeatAt,
          }))).filter(d => !context.targetDeviceId || d.deviceId === context.targetDeviceId).map(d => ({
          deviceId: d.deviceId,
          name: d.name,
          platform: d.platform,
          version: d.version,
          online: d.online,
          outdated: Boolean(latestRelease && d.version !== latestRelease.version),
          lastSeenAt: d.lastSeenAt,
          capabilities: d.capabilities.map(c => c.name),
        }))
        return succeeded({
          latestNodeVersion: latestRelease?.version ?? null,
          devices,
        })
      },
    })
  }

  if (getCrossDeviceOrchestrator) {
    tools.push({
      name: 'jarvis_device_dispatch_task',
      description: 'Delegate a multi-step or asynchronous cross-device task and track its progress. For a single read or action on an online device, call its device__<deviceId>__<tool> directly.',
      parameters: objectParameters({
        targetDeviceId: textParameter(64),
        title: textParameter(maxTitleLength),
        instruction: textParameter(4000),
      }, ['targetDeviceId', 'title', 'instruction']),
      riskTier: 'L1_SAFE_WRITE',
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        if (context.targetDeviceId || (context.delegationDepth ?? 0) >= 1) return failed('Nested cross-device task dispatch is not allowed')
        const orchestrator = getCrossDeviceOrchestrator()
        if (!orchestrator) return failed('Cross-device orchestrator is unavailable')
        const targetDeviceId = readText(input.targetDeviceId, 'targetDeviceId', 64)
        const title = readText(input.title, 'title', maxTitleLength)
        const instruction = readText(input.instruction, 'instruction', 4000)
        await context.ensureCurrent()
        try {
          const task = await orchestrator.submitTask({
            ownerUserId,
            sourceDeviceId: context.scope.scopeId.startsWith('device:') ? context.scope.scopeId.slice(7) : 'hub',
            targetDeviceId,
            title,
            instruction,
            now: now(),
          })
          return succeeded({ taskId: task.taskId, status: task.status, targetDeviceId: task.targetDeviceId, resultSummary: task.resultSummary ?? '' })
        } catch (error) {
          return failed(error instanceof Error ? error.message : 'Cross-device task failed')
        }
      },
    })
  }

  if (getOtaService) {
    tools.push({
      name: 'jarvis_device_update',
      description: 'Trigger a controlled SHA-256 verified OTA update on one or all outdated Owner devices (requires Owner L2 approval).',
      parameters: objectParameters({
        deviceIds: { type: 'array', items: textParameter(64), maxItems: 64 },
        allOutdated: { type: 'boolean' },
      }),
      riskTier: 'L2_CONFIRM_REQUIRED',
      reversible: true,
      async execute(input, context) {
        if (!canWriteOwnerScope(context, agentId)) return failed('Permission denied. Owner scope required')
        const ota = getOtaService()
        if (context.targetDeviceId) return failed('Device updates are unavailable inside a targeted task')
        if (!ota) return failed('Device OTA service is unavailable')
        const rawIds = input.deviceIds
        const deviceIds = Array.isArray(rawIds) ? rawIds.map(id => readText(id, 'deviceId', 64)) : undefined
        const allOutdated = typeof input.allOutdated === 'boolean' ? input.allOutdated : (!deviceIds || deviceIds.length === 0)
        await context.ensureCurrent()
        try {
          const result = await ota.triggerUpdate({
            ownerUserId,
            ...(deviceIds?.length ? { deviceIds } : {}),
            allOutdated,
            confirmed: true,
            now: now(),
          })
          return succeeded({
            releaseId: result.releaseId,
            targetVersion: result.targetVersion,
            dispatchedCount: result.dispatched.length,
            skipped: result.skipped,
          })
        } catch (error) {
          return failed(error instanceof Error ? error.message : 'Device update failed')
        }
      },
    })
  }

  return tools
}
