import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService } from '../contracts/agentConsole.js'
import type { ButlerGoalTrackerPort, ButlerReflectionServicePort, GroupGovernanceStatusSnapshot } from '../contracts/butlerAutonomy.js'
import { validateGoalInput } from '../modules/kernel/domain/goalTrackerPolicy.js'
import { GoalTrackerError, type ButlerGoalTracker } from '../modules/kernel/infrastructure/butlerGoalTracker.js'
import { REFLECTION_REPORT_LIMIT, type ButlerReflectionService } from '../modules/memory/infrastructure/butlerReflectionService.js'

export interface StandalonePhase9ConsolePorts {
  readonly goalTracker?: Pick<ButlerGoalTracker, keyof ButlerGoalTrackerPort>
  readonly reflectionService?: Pick<ButlerReflectionService, keyof ButlerReflectionServicePort>
  readonly getGovernanceStatus?: () => GroupGovernanceStatusSnapshot | Promise<GroupGovernanceStatusSnapshot>
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u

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

function handleGoalError(error: unknown): never {
  if (error instanceof GoalTrackerError) {
    throw new AgentConsoleError(error.code === 'goal_not_found' ? 'not_found' : 'conflict')
  }
  throw error
}

export function createStandalonePhase9ConsoleServices(ports: StandalonePhase9ConsolePorts): readonly AgentConsoleService[] {
  const { goalTracker, reflectionService, getGovernanceStatus, allowsText, now = Date.now } = ports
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
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    if (!handle) return []
    return [{ ...service, maxBodyBytes: 16_384, async handle(request, context) {
      const allowedQuery = service.operation === 'jarvis.reflections.read' ? ['limit'] : []
      if (Object.keys(request.query).some(key => !allowedQuery.includes(key))) return invalidRequest()
      return handle(request, context)
    } } satisfies AgentConsoleService]
  })
}
