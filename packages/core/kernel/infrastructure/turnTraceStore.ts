import type {
  KernelToolCallTrace,
  KernelTurnFailure,
  KernelTurnTrace,
  KernelTurnTraceStats,
  KernelTurnTraceStorePort,
} from '../../../plugin-sdk/contracts/agentKernel.js'
import { createAtomicJsonFile } from '../modules/storage/infrastructure/atomicJsonFile.js'
import { screenKernelTraceIdentifier, summarizeKernelTraceText } from '../../../plugin-sdk/modules/kernel/domain/kernelOutput.js'

interface TraceState {
  readonly schema: 1
  readonly traces: readonly KernelTurnTrace[]
}

type TraceFilter = NonNullable<Parameters<KernelTurnTraceStorePort['listTraces']>[0]>

function decodeState(value: unknown): TraceState {
  const state = value as Partial<TraceState> | null
  if (state?.schema !== 1 || !Array.isArray(state.traces)) throw new Error('Invalid kernel turn trace snapshot')
  return state as TraceState
}

function resultLimit(limit = 50): number {
  return Number.isFinite(limit) ? Math.max(0, Math.min(400, Math.trunc(limit))) : 50
}

function isFailedTool({ status }: KernelToolCallTrace): boolean {
  return status === 'failed' || status === 'unknown'
}

export function createKernelTurnTraceStore({ filePath, maxEntries = 400, allowsText, now = Date.now }: {
  readonly filePath: string
  readonly maxEntries?: number
  readonly allowsText?: (text: string) => boolean
  readonly now?: () => number
}): KernelTurnTraceStorePort {
  const file = createAtomicJsonFile<TraceState>(filePath, decodeState, () => ({ schema: 1, traces: [] }))
  const capacity = Number.isFinite(maxEntries) ? Math.max(0, Math.trunc(maxEntries)) : 400
  const screen = (text: string) => screenKernelTraceIdentifier(text, allowsText)

  function prepareTrace(trace: KernelTurnTrace): KernelTurnTrace {
    const skipReason = summarizeKernelTraceText(trace.skipReason, allowsText)
    const errorSummary = summarizeKernelTraceText(trace.errorSummary, allowsText)
    const completedAt = Number.isFinite(trace.completedAt) ? trace.completedAt : now()
    const { usage } = trace
    return {
      turnId: screen(trace.turnId), agentId: screen(trace.agentId), scopeKey: screen(trace.scopeKey),
      trustDomain: trace.trustDomain, platform: screen(trace.platform), mode: trace.mode,
      intent: trace.intent, taskFirst: trace.taskFirst, status: trace.status,
      ...(skipReason === undefined ? {} : { skipReason }),
      ...(trace.errorCode === undefined ? {} : { errorCode: screen(trace.errorCode) }),
      ...(errorSummary === undefined ? {} : { errorSummary }),
      startedAt: Number.isFinite(trace.startedAt) ? trace.startedAt : completedAt, completedAt,
      durationMs: trace.durationMs, rounds: trace.rounds, toolCallsExecuted: trace.toolCallsExecuted,
      ...(usage ? { usage: {
        ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
        ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
        ...(usage.cachedTokens === undefined ? {} : { cachedTokens: usage.cachedTokens }),
        ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      } } : {}),
      recalledMemories: trace.recalledMemories.map(({ id, rrfScore, vectorScore, bm25Score, injected, truncated, viaSpeakerCard }) => ({
        id: screen(id), rrfScore, vectorScore, bm25Score,
        ...(typeof injected === 'boolean' ? { injected } : {}),
        ...(typeof truncated === 'boolean' ? { truncated } : {}),
        ...(viaSpeakerCard === true ? { viaSpeakerCard } : {}),
      })),
      toolCalls: trace.toolCalls.map(tool => {
        const summary = summarizeKernelTraceText(tool.errorSummary, allowsText)
        return { name: screen(tool.name), riskTier: tool.riskTier, status: tool.status, durationMs: tool.durationMs,
          ...(tool.approvedByLeaseId ? { approvedByLeaseId: screen(tool.approvedByLeaseId) } : {}),
          ...(summary === undefined ? {} : { errorSummary: summary }) }
      }),
      pendingApprovalIds: trace.pendingApprovalIds.map(screen),
      activePersonaExtensions: trace.activePersonaExtensions.map(screen),
      suppressedPersonaExtensions: trace.suppressedPersonaExtensions.map(screen),
    }
  }

  async function matchingTraces({ agentId, scopeKey, platform, status, sinceMs }: TraceFilter = {}): Promise<KernelTurnTrace[]> {
    const { traces } = await file.load()
    return traces.filter(trace => (agentId === undefined || trace.agentId === agentId) &&
      (scopeKey === undefined || trace.scopeKey === scopeKey) && (platform === undefined || trace.platform === platform) &&
      (status === undefined || trace.status === status) && (sinceMs === undefined || trace.completedAt >= sinceMs))
  }

  return {
    async record(trace) {
      const entry = prepareTrace(trace)
      await file.serialize(async () => {
        const { traces } = await file.load()
        const newest = [entry, ...traces].sort((a, b) => b.completedAt - a.completedAt).slice(0, capacity)
        await file.replace({ schema: 1, traces: newest })
      })
    },

    async listTraces(filter) {
      return (await matchingTraces(filter)).slice(0, resultLimit(filter?.limit))
    },

    async listRecentTurnFailures(sinceMs, options) {
      // Preserve observation order when completion timestamps tie.
      const traces = (await matchingTraces({ sinceMs, ...(options?.agentId === undefined ? {} : { agentId: options.agentId }) })).reverse()
      const failures: KernelTurnFailure[] = []
      for (const trace of traces) {
        const failedTools = [...new Set(trace.toolCalls.filter(isFailedTool).map(tool => tool.name))]
        if (trace.status === 'failed' || failedTools.length) {
          failures.push({ turnId: trace.turnId, platform: trace.platform, failedTools, occurredAt: trace.completedAt,
            ...(trace.errorCode === undefined ? {} : { errorCode: trace.errorCode }) })
        }
      }
      return failures.sort((a, b) => b.occurredAt - a.occurredAt).slice(0, resultLimit(options?.limit))
    },

    async summarizeStats(filter): Promise<KernelTurnTraceStats> {
      const traces = await matchingTraces(filter)
      const totalTurns = traces.length
      const byStatus: Record<KernelTurnTrace['status'], number> = {
        completed: 0, skipped: 0, awaiting_approval: 0, aborted: 0, failed: 0,
      }
      let totalDurationMs = 0
      let totalInputTokens = 0
      let totalCachedTokens = 0
      const durations: number[] = []
      const failedTools = new Map<string, number>()
      for (const trace of traces) {
        byStatus[trace.status]++
        totalDurationMs += trace.durationMs
        durations.push(trace.durationMs)
        totalInputTokens += trace.usage?.inputTokens ?? 0
        totalCachedTokens += trace.usage?.cachedTokens ?? 0
        for (const tool of trace.toolCalls.filter(isFailedTool)) {
          failedTools.set(tool.name, (failedTools.get(tool.name) ?? 0) + 1)
        }
      }
      durations.sort((a, b) => a - b)
      // Nearest-rank percentiles report observed durations.
      const percentile = (p: number) => durations[Math.ceil(p * totalTurns) - 1] ?? 0
      return {
        totalTurns, byStatus, avgDurationMs: totalTurns ? totalDurationMs / totalTurns : 0,
        p50DurationMs: percentile(0.5), p95DurationMs: percentile(0.95), totalInputTokens, totalCachedTokens,
        cacheHitRatio: totalInputTokens ? totalCachedTokens / totalInputTokens : 0,
        topFailedTools: [...failedTools].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
          .slice(0, 10).map(([name, count]) => ({ name, count })),
      }
    },

    waitForIdle: () => file.serialize(async () => {}),
  }
}
