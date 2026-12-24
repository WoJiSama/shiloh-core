import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService } from '../contracts/agentConsole.js'
import type { ButlerGoalTrackerPort, ButlerReflectionServicePort, GroupGovernanceStatusSnapshot } from '../contracts/butlerAutonomy.js'
import type { LivingMemoryStore, OpenLoopStatus, VibeScopeKind } from '../contracts/livingMemory.js'
import { validateGoalInput } from '../modules/kernel/domain/goalTrackerPolicy.js'
import { GoalTrackerError, type ButlerGoalTracker } from '../modules/kernel/infrastructure/butlerGoalTracker.js'
import { REFLECTION_REPORT_LIMIT, type ButlerReflectionService } from '../modules/memory/infrastructure/butlerReflectionService.js'
import type { ShilohJournalService } from '../modules/memory/infrastructure/shilohJournalService.js'

export interface StandalonePhase9ConsolePorts {
  readonly goalTracker?: Pick<ButlerGoalTracker, keyof ButlerGoalTrackerPort>
  readonly reflectionService?: Pick<ButlerReflectionService, keyof ButlerReflectionServicePort>
  readonly getGovernanceStatus?: () => GroupGovernanceStatusSnapshot | Promise<GroupGovernanceStatusSnapshot>
  readonly livingMemory?: LivingMemoryStore
  readonly journalService?: Pick<ShilohJournalService, 'generateTodayJournal' | 'getEntry' | 'listEntries'>
  readonly agentId?: string
  readonly onVibeSamplesChanged?: () => void | Promise<void>
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u
const dayKeyPattern = /^\d{4}-\d{2}-\d{2}$/u
const VIBE_SCOPE_KINDS: readonly VibeScopeKind[] = ['any', 'owner', 'private', 'group', 'device']
const OPEN_LOOP_STATUSES: readonly OpenLoopStatus[] = ['open', 'mentioned', 'resolved', 'expired']

function invalidRequest(): never {
  throw new AgentConsoleError('invalid_request')
}

function jsonObject(body: AgentConsoleJson, allowed: readonly string[]): Readonly<Record<string, AgentConsoleJson>> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) {
    return invalidRequest()
  }
  return body as Readonly<Record<string, AgentConsoleJson>>
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  return choices.find(candidate => candidate === value) ?? invalidRequest()
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  return invalidRequest()
}

function readId(value: string | undefined): string {
  return value !== undefined && idPattern.test(value) ? value : invalidRequest()
}

function readLimit(value: string | undefined): number {
  if (value === undefined) return REFLECTION_REPORT_LIMIT
  const limit = Number(value)
  if (!/^\d{1,2}$/u.test(value) || limit < 1 || limit > REFLECTION_REPORT_LIMIT) return invalidRequest()
  return limit
}

function readBoundedLimit(value: string | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback
  if (!/^\d{1,3}$/u.test(value)) return invalidRequest()
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) return invalidRequest()
  return limit
}

function optionalString(value: unknown, maxLength: number): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return invalidRequest()
  const trimmed = value.trim()
  if (trimmed.length > maxLength) return invalidRequest()
  return trimmed
}

function handleGoalError(error: unknown): never {
  if (error instanceof GoalTrackerError) {
    throw new AgentConsoleError(error.code === 'goal_not_found' ? 'not_found' : 'conflict')
  }
  throw error
}

export function createStandalonePhase9ConsoleServices(ports: StandalonePhase9ConsolePorts): readonly AgentConsoleService[] {
  const {
    goalTracker, reflectionService, getGovernanceStatus,
    livingMemory, journalService, agentId, onVibeSamplesChanged,
    allowsText, now = Date.now,
  } = ports
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.goals.read'(_request, context) {
      if (!goalTracker) throw new AgentConsoleError('unavailable')
      context.ensureCurrent()
      return { kind: 'json', value: await goalTracker.listGoals() as unknown as AgentConsoleJson }
    },

    async 'jarvis.goals.create'({ body }, context) {
      if (!goalTracker) throw new AgentConsoleError('unavailable')
      const { title, objective, intervalHours, notifyOnChange } = jsonObject(body, ['title', 'objective', 'intervalHours', 'notifyOnChange'])
      let input: ReturnType<typeof validateGoalInput>
      try { input = validateGoalInput({ title, objective, intervalHours, notifyOnChange }) } catch { return invalidRequest() }
      if (allowsText?.(input.title) === false || allowsText?.(input.objective) === false) return invalidRequest()
      context.ensureCurrent()
      const goal = await goalTracker.createGoal({ ...input, now: now(), ensureCurrent: () => context.ensureCurrent() })
      return { kind: 'json', value: { ok: true, goal: goal as unknown as AgentConsoleJson } }
    },

    async 'jarvis.goals.run'({ params, body }, context) {
      if (!goalTracker) throw new AgentConsoleError('unavailable')
      const id = readId(params.id)
      const force = optionalBoolean(jsonObject(body, ['force']).force) ?? true
      context.ensureCurrent()
      try {
        const result = await goalTracker.runGoalNow(id, { force, now: now(), signal: context.signal, ensureCurrent: () => context.ensureCurrent() })
        return { kind: 'json', value: { ok: true, ...result } as unknown as AgentConsoleJson }
      } catch (error) {
        return handleGoalError(error)
      }
    },

    async 'jarvis.goals.status'({ params, body }, context) {
      if (!goalTracker) throw new AgentConsoleError('unavailable')
      const id = readId(params.id)
      const status = choice(jsonObject(body, ['status']).status, ['active', 'paused', 'completed', 'cancelled'])
      context.ensureCurrent()
      try {
        const goal = await goalTracker.setGoalStatus(id, status, { now: now(), ensureCurrent: () => context.ensureCurrent() })
        if (!goal) throw new AgentConsoleError('not_found')
        return { kind: 'json', value: { ok: true, goal: goal as unknown as AgentConsoleJson } }
      } catch (error) {
        return handleGoalError(error)
      }
    },

    async 'jarvis.reflections.read'({ query }, context) {
      if (!reflectionService) throw new AgentConsoleError('unavailable')
      const limit = readLimit(query.limit)
      context.ensureCurrent()
      const reports = await reflectionService.listReports(limit)
      return { kind: 'json', value: { reports: reports as unknown as AgentConsoleJson } }
    },

    async 'jarvis.reflections.run'({ body }, context) {
      if (!reflectionService) throw new AgentConsoleError('unavailable')
      const request = jsonObject(body, ['kind', 'deliver', 'force'])
      const kind = request.kind === undefined ? 'manual' : choice(request.kind, ['weekly', 'manual'])
      const deliver = optionalBoolean(request.deliver) ?? false
      const force = optionalBoolean(request.force) ?? false
      context.ensureCurrent()
      const report = await reflectionService.runReflection(kind, { deliver, force, now: now(), signal: context.signal,
        ensureCurrent: () => context.ensureCurrent() })
      return { kind: 'json', value: { ok: true, report: report as unknown as AgentConsoleJson } }
    },

    async 'jarvis.reflections.resolve'({ params, body }, context) {
      if (!reflectionService) throw new AgentConsoleError('unavailable')
      const reportId = readId(params.reportId)
      const suggestionId = readId(params.suggestionId)
      const action = choice(jsonObject(body, ['action']).action, ['apply', 'dismiss'])
      context.ensureCurrent()
      const result = await reflectionService.resolveSuggestion(reportId, suggestionId, action, { now: now(), signal: context.signal,
        ensureCurrent: () => context.ensureCurrent() })
      if (!result.ok) {
        if (result.detail === 'not_found') throw new AgentConsoleError('not_found')
        if (result.detail === 'embedding_unavailable' || result.detail === 'redaction_unavailable') throw new AgentConsoleError('unavailable')
        throw new AgentConsoleError('conflict')
      }
      return { kind: 'json', value: result as unknown as AgentConsoleJson }
    },

    async 'jarvis.governance.read'(_request, context) {
      context.ensureCurrent()
      const status = await getGovernanceStatus?.()
      return { kind: 'json', value: {
        available: Boolean(status), enabled: Boolean(status?.enabled),
        groups: status?.groups.map(group => ({ ...group })) ?? [], events: status?.events.map(event => ({ ...event })) ?? [],
      } }
    },

    async 'jarvis.journal.read'({ query }, context) {
      if (!journalService && !(livingMemory && agentId)) throw new AgentConsoleError('unavailable')
      context.ensureCurrent()
      if (query.dayKey !== undefined) {
        if (!dayKeyPattern.test(query.dayKey)) return invalidRequest()
        const entry = journalService
          ? await journalService.getEntry(query.dayKey)
          : await livingMemory!.getJournalEntry(agentId!, query.dayKey)
        return { kind: 'json', value: { entry: (entry ?? null) as unknown as AgentConsoleJson } }
      }
      const limit = readBoundedLimit(query.limit, 30, 365)
      const entries = journalService
        ? await journalService.listEntries(limit)
        : await livingMemory!.listJournalEntries({ agentId: agentId!, limit })
      return { kind: 'json', value: { entries: entries as unknown as AgentConsoleJson } }
    },

    async 'jarvis.journal.generate'({ body }, context) {
      if (!journalService) throw new AgentConsoleError('unavailable')
      const force = optionalBoolean(jsonObject(body, ['force']).force) ?? true
      context.ensureCurrent()
      const entry = await journalService.generateTodayJournal({ force, now: now(), signal: context.signal })
      return { kind: 'json', value: { ok: true, entry: (entry ?? null) as unknown as AgentConsoleJson } }
    },

    async 'jarvis.vibe.read'({ query }, context) {
      if (!livingMemory || !agentId) throw new AgentConsoleError('unavailable')
      const limit = readBoundedLimit(query.limit, 50, 200)
      const personaId = query.personaId !== undefined ? readId(query.personaId) : undefined
      const scopeKind = query.scopeKind !== undefined ? choice(query.scopeKind, VIBE_SCOPE_KINDS) : undefined
      let enabledOnly: boolean | undefined
      if (query.enabledOnly !== undefined) {
        if (query.enabledOnly !== 'true' && query.enabledOnly !== 'false') return invalidRequest()
        enabledOnly = query.enabledOnly === 'true'
      }
      context.ensureCurrent()
      const samples = await livingMemory.listVibeSamples({
        agentId,
        ...(personaId !== undefined ? { personaId } : {}),
        ...(scopeKind !== undefined ? { scopeKind } : {}),
        ...(enabledOnly !== undefined ? { enabledOnly } : {}),
        limit,
      })
      return { kind: 'json', value: { samples: samples as unknown as AgentConsoleJson } }
    },

    async 'jarvis.vibe.save'({ body }, context) {
      if (!livingMemory || !agentId) throw new AgentConsoleError('unavailable')
      const input = jsonObject(body, ['id', 'personaId', 'scopeKind', 'scenarioTag', 'badExample', 'preferredExample', 'note', 'enabled'])
      const id = input.id !== undefined ? readId(typeof input.id === 'string' ? input.id : undefined) : undefined
      const personaId = input.personaId !== undefined ? readId(typeof input.personaId === 'string' ? input.personaId : undefined) : undefined
      const scopeKind = input.scopeKind !== undefined ? choice(input.scopeKind, VIBE_SCOPE_KINDS) : undefined
      const scenarioTag = optionalString(input.scenarioTag, 64)
      const badExample = optionalString(input.badExample, 300)
      const preferredExample = optionalString(input.preferredExample, 300)
      const note = optionalString(input.note, 200)
      const enabled = optionalBoolean(input.enabled)
      if (!preferredExample) return invalidRequest()
      for (const text of [preferredExample, badExample, scenarioTag, note]) {
        if (text && allowsText?.(text) === false) return invalidRequest()
      }
      context.ensureCurrent()
      const sample = await livingMemory.saveVibeSample({
        ...(id !== undefined ? { id } : {}),
        agentId,
        ...(personaId !== undefined ? { personaId } : {}),
        ...(scopeKind !== undefined ? { scopeKind } : {}),
        ...(scenarioTag !== undefined ? { scenarioTag } : {}),
        ...(badExample !== undefined ? { badExample } : {}),
        preferredExample,
        ...(note !== undefined ? { note } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        createdAt: now(),
      })
      await onVibeSamplesChanged?.()
      return { kind: 'json', value: { ok: true, sample: sample as unknown as AgentConsoleJson } }
    },

    async 'jarvis.vibe.delete'({ params }, context) {
      if (!livingMemory) throw new AgentConsoleError('unavailable')
      const id = readId(params.id)
      context.ensureCurrent()
      const deleted = await livingMemory.deleteVibeSample(id)
      if (!deleted) throw new AgentConsoleError('not_found')
      await onVibeSamplesChanged?.()
      return { kind: 'json', value: { ok: true } }
    },

    async 'jarvis.open-loops.read'({ query }, context) {
      if (!livingMemory || !agentId) throw new AgentConsoleError('unavailable')
      const limit = readBoundedLimit(query.limit, 50, 200)
      const subjectId = query.subjectId !== undefined ? optionalString(query.subjectId, 160) : undefined
      if (query.subjectId !== undefined && !subjectId) return invalidRequest()
      const status = query.status !== undefined ? choice(query.status, OPEN_LOOP_STATUSES) : undefined
      context.ensureCurrent()
      const openLoops = await livingMemory.listOpenLoops({
        agentId,
        ...(subjectId !== undefined ? { subjectId } : {}),
        ...(status !== undefined ? { statuses: [status] } : {}),
        limit,
      })
      return { kind: 'json', value: { openLoops: openLoops as unknown as AgentConsoleJson } }
    },
  }

  const allowedQueryByOperation: Readonly<Record<string, readonly string[]>> = {
    'jarvis.reflections.read': ['limit'],
    'jarvis.journal.read': ['dayKey', 'limit'],
    'jarvis.vibe.read': ['personaId', 'scopeKind', 'enabledOnly', 'limit'],
    'jarvis.open-loops.read': ['subjectId', 'status', 'limit'],
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    if (!handle) return []
    return [{ ...service, maxBodyBytes: 16_384, async handle(request, context) {
      const allowedQuery = allowedQueryByOperation[service.operation] ?? []
      if (Object.keys(request.query).some(key => !allowedQuery.includes(key))) return invalidRequest()
      return handle(request, context)
    } } satisfies AgentConsoleService]
  })
}
