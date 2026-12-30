import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { KernelTurnTrace, KernelTurnTraceStats, KernelTurnTraceStorePort } from '../../../packages/plugin-sdk/contracts/agentKernel.js'
import type { GroupGovernanceChallengeResolution, GroupGovernanceStatusSnapshot } from '../../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { LivingMemoryStore, VibeScopeKind } from '../../../packages/plugin-sdk/contracts/livingMemory.js'
import { protectKernelText } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'

export interface StandalonePhase9ConsolePorts {
  readonly getGovernanceStatus?: (groupId?: string) => GroupGovernanceStatusSnapshot | Promise<GroupGovernanceStatusSnapshot>
  readonly resolveGovernanceChallenge?: (input: GroupGovernanceChallengeResolution) => boolean | Promise<boolean>
  readonly livingMemory?: LivingMemoryStore
  readonly turnTraceStore?: KernelTurnTraceStorePort
  readonly agentId?: string
  readonly onVibeSamplesChanged?: () => void | Promise<void>
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}

export type Phase9ConsoleServicePorts = StandalonePhase9ConsolePorts

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u
const platformPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
const VIBE_SCOPE_KINDS: readonly VibeScopeKind[] = ['any', 'owner', 'private', 'group', 'device']
const TRACE_STATUSES: readonly KernelTurnTrace['status'][] = ['completed', 'skipped', 'awaiting_approval', 'aborted', 'failed']
const HOUR_MS = 3_600_000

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

function readOptionalBoundedInt(value: string | undefined, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d{1,3}$/u.test(value)) return invalidRequest()
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return invalidRequest()
  return parsed
}

function scrubTrace(trace: KernelTurnTrace, screenText: (text: string) => string): KernelTurnTrace {
  return {
    ...trace,
    turnId: screenText(trace.turnId),
    agentId: screenText(trace.agentId),
    scopeKey: screenText(trace.scopeKey),
    platform: screenText(trace.platform),
    ...(trace.skipReason === undefined ? {} : { skipReason: screenText(trace.skipReason) }),
    ...(trace.errorCode === undefined ? {} : { errorCode: screenText(trace.errorCode) }),
    ...(trace.errorSummary === undefined ? {} : { errorSummary: screenText(trace.errorSummary) }),
    recalledMemories: trace.recalledMemories.map(mem => ({ ...mem, id: screenText(mem.id) })),
    toolCalls: trace.toolCalls.map(tool => ({
      ...tool,
      name: screenText(tool.name),
      ...(tool.errorSummary === undefined ? {} : { errorSummary: screenText(tool.errorSummary) }),
    })),
    pendingApprovalIds: trace.pendingApprovalIds.map(screenText),
    activePersonaExtensions: trace.activePersonaExtensions.map(screenText),
    suppressedPersonaExtensions: trace.suppressedPersonaExtensions.map(screenText),
  }
}

function scrubTraceStats(stats: KernelTurnTraceStats, screenText: (text: string) => string): KernelTurnTraceStats {
  return {
    ...stats,
    byStatus: { ...stats.byStatus },
    topFailedTools: stats.topFailedTools.map(tool => ({ name: screenText(tool.name), count: tool.count })),
  }
}

export function createStandalonePhase9ConsoleServices(ports: StandalonePhase9ConsolePorts): readonly AgentConsoleService[] {
  const {
    getGovernanceStatus, resolveGovernanceChallenge,
    livingMemory, turnTraceStore, agentId, onVibeSamplesChanged,
    allowsText, now = Date.now,
  } = ports
  const screenText = (value: string): string => protectKernelText(value, allowsText)
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.governance.read'({ query }, context) {
      const groupId = query.groupId === undefined ? undefined : readId(query.groupId)
      context.ensureCurrent()
      const status = await getGovernanceStatus?.(groupId)
      return { kind: 'json', value: {
        available: Boolean(status), enabled: Boolean(status?.enabled),
        groups: status?.groups.map(group => ({ ...group })) ?? [],
        events: status?.events.filter(event => groupId === undefined || event.groupId === groupId).map(event => ({ ...event })) ?? [],
        pendingVerifications: status?.pendingVerifications?.filter(item => groupId === undefined || item.groupId === groupId)
          .map(({ groupId, userId, userName, occurredAt, challengeId, expiresAt, dryRun }) => ({
            groupId, userId, ...(userName === undefined ? {} : { userName }), occurredAt, challengeId, expiresAt, dryRun,
          })) ?? [],
      } }
    },

    async 'jarvis.governance.resolve'({ body }, context) {
      if (!resolveGovernanceChallenge) throw new AgentConsoleError('unavailable')
      const input = jsonObject(body, ['groupId', 'userId', 'challengeId', 'action'])
      const id = (value: unknown) => readId(typeof value === 'string' ? value : undefined)
      const resolution = {
        groupId: id(input.groupId), userId: id(input.userId), challengeId: id(input.challengeId),
        action: choice(input.action, ['allow', 'cancel'] as const),
      }
      context.ensureCurrent()
      if (!await resolveGovernanceChallenge(resolution)) throw new AgentConsoleError('not_found')
      return { kind: 'json', value: { ok: true } }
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
      let sample
      try {
        sample = await livingMemory.saveVibeSample({
          ...(id !== undefined ? { id, requireExisting: true } : {}),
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
      } catch (error) {
        if (error instanceof Error) {
          if (error.message === 'vibe_sample_missing' || error.message === 'vibe_sample_source_unavailable') {
            throw new AgentConsoleError('not_found')
          }
          if (error.message === 'vibe_sample_scope_invalid') return invalidRequest()
          if (['vibe_sample_agent_mismatch', 'vibe_sample_duplicate', 'vibe_sample_capacity'].includes(error.message)) {
            throw new AgentConsoleError('conflict')
          }
        }
        throw error
      }
      await onVibeSamplesChanged?.()
      return { kind: 'json', value: { ok: true, sample: sample as unknown as AgentConsoleJson } }
    },

    async 'jarvis.vibe.delete'({ params }, context) {
      if (!livingMemory || !agentId) throw new AgentConsoleError('unavailable')
      const id = readId(params.id)
      context.ensureCurrent()
      const deleted = await livingMemory.deleteVibeSample(id, agentId)
      if (!deleted) throw new AgentConsoleError('not_found')
      await onVibeSamplesChanged?.()
      return { kind: 'json', value: { ok: true } }
    },

    async 'jarvis.traces.read'({ query }, context) {
      const limit = readBoundedLimit(query.limit, 30, 100)
      const platform = query.platform !== undefined ? optionalString(query.platform, 64) : undefined
      if (query.platform !== undefined && (!platform || !platformPattern.test(platform))) return invalidRequest()
      const status = query.status !== undefined ? choice(query.status, TRACE_STATUSES) : undefined
      const sinceHours = readOptionalBoundedInt(query.sinceHours, 1, 720)
      context.ensureCurrent()
      if (!turnTraceStore) {
        return { kind: 'json', value: { available: false, traces: [], stats: null } }
      }
      const sinceMs = sinceHours === undefined ? undefined : Math.max(0, now() - sinceHours * HOUR_MS)
      const [rawTraces, rawStats] = await Promise.all([
        turnTraceStore.listTraces({
          ...(agentId !== undefined ? { agentId } : {}),
          ...(platform !== undefined ? { platform } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(sinceMs !== undefined ? { sinceMs } : {}),
          limit,
        }),
        turnTraceStore.summarizeStats({
          ...(agentId !== undefined ? { agentId } : {}),
          ...(sinceMs !== undefined ? { sinceMs } : {}),
        }),
      ])
      return {
        kind: 'json',
        value: {
          available: true,
          traces: rawTraces.map(trace => scrubTrace(trace, screenText)) as unknown as AgentConsoleJson,
          stats: scrubTraceStats(rawStats, screenText) as unknown as AgentConsoleJson,
        },
      }
    },
  }

  const allowedQueryByOperation: Readonly<Record<string, readonly string[]>> = {
    'jarvis.governance.read': ['groupId'],
    'jarvis.vibe.read': ['personaId', 'scopeKind', 'enabledOnly', 'limit'],
    'jarvis.traces.read': ['limit', 'platform', 'status', 'sinceHours'],
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    if (!handle) return []
    return [{ ...service, maxBodyBytes: 16_384, async handle(request, context) {
      const allowedQuery = allowedQueryByOperation[service.operation] ?? []
      if (Object.keys(request.query).some(key => !allowedQuery.includes(key))) return invalidRequest()
      const result = await handle(request, context)
      if (result.kind !== 'json' || !allowsText) return result
      const safe = JSON.stringify(result.value, (_key, value: unknown) =>
        typeof value === 'string' ? screenText(value) : value)
      if (!allowsText(safe)) throw new AgentConsoleError('unavailable')
      return { kind: 'json', value: JSON.parse(safe) as AgentConsoleJson }
    } } satisfies AgentConsoleService]
  })
}
