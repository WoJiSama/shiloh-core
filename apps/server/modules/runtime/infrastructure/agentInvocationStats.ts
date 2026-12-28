import { createHash } from 'node:crypto'
import type { AgentBindingSnapshot } from '../../../../../packages/plugin-sdk/contracts/agentBinding.js'
import type { AgentDiagnosticEvent } from '../../../../../packages/plugin-sdk/contracts/agentDiagnostics.js'
import type { CommitmentRedisLike } from '../../../../../packages/core/contracts/commitments.js'
import { agentConversationKey } from '../../../../../packages/plugin-sdk/modules/runtime/domain/agentBindings.js'
import {
  classifyInvocationEvent,
  emptyInvocationCounts,
  invocationKey,
  isInvocationOutcome,
  mergeInvocationCatalog,
  type InvocationCatalogEntry,
  type InvocationCounts,
  type InvocationKind,
  type InvocationMeta,
  type InvocationOutcome,
  type InvocationSeriesRecord,
} from '../domain/invocationStats.js'

const DAY_MS = 86_400_000
const RETENTION_SECONDS = 7_862_400
const BASELINE_DAYS = 30
const STARTED_KEY = 'agent:invocations:v1:started-at'
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u

const beijingDay = (at: number): string => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10)
const hashOf = (value: string): string => createHash('sha256').update(value).digest('hex')
const agentHash = (agentId: string): string => hashOf(agentId).slice(0, 32)
const scopeHash = (binding: AgentBindingSnapshot): string => hashOf(agentConversationKey(binding))

const globalDayKey = (date: string): string => 'agent:invocations:v1:day:' + date
const globalMetaKey = (): string => 'agent:invocations:v1:meta'
const agentDayKey = (agentId: string, date: string): string => `agent:invocations:v1:agent:${agentHash(agentId)}:${date}`
const agentMetaKey = (agentId: string): string => `agent:invocations:v1:agent-meta:${agentHash(agentId)}`
const scopeDayKey = (binding: AgentBindingSnapshot, date: string): string => `agent:invocations:v1:scope:${scopeHash(binding)}:${date}`
const scopeMetaKey = (binding: AgentBindingSnapshot): string => `agent:invocations:v1:scope-meta:${scopeHash(binding)}`

const RECORD_SCRIPT = `
  local prefix = ARGV[1]
  local outcome = ARGV[2]
  local atStr = ARGV[3]
  local failureCode = ARGV[4]
  local ttl = tonumber(ARGV[5])
  local countField = prefix .. ':' .. outcome
  for i = 1, #KEYS, 2 do
    local dayKey = KEYS[i]
    local metaKey = KEYS[i + 1]
    redis.call('HINCRBY', dayKey, countField, 1)
    redis.call('EXPIRE', dayKey, ttl)
    local prevLast = tonumber(redis.call('HGET', metaKey, prefix .. ':lastAt') or '0')
    local atNum = tonumber(atStr) or 0
    if atNum >= prevLast then
      redis.call('HSET', metaKey, prefix .. ':lastAt', atStr)
    end
    if outcome == 'succeeded' then
      local prevOk = tonumber(redis.call('HGET', metaKey, prefix .. ':lastSucceededAt') or '0')
      if atNum >= prevOk then
        redis.call('HSET', metaKey, prefix .. ':lastSucceededAt', atStr)
      end
    elseif outcome == 'failed' or outcome == 'unknown' then
      local prevFail = tonumber(redis.call('HGET', metaKey, prefix .. ':lastFailedAt') or '0')
      if atNum >= prevFail then
        redis.call('HSET', metaKey, prefix .. ':lastFailedAt', atStr)
        if failureCode ~= '' then
          redis.call('HSET', metaKey, prefix .. ':lastFailureCode', failureCode)
        end
      end
    end
    redis.call('EXPIRE', metaKey, ttl)
  end
  return 1
`

const READ_SCRIPT = `
  local out = {}
  out[1] = redis.call('GET', KEYS[1])
  for i = 2, #KEYS do
    out[i] = redis.call('HGETALL', KEYS[i])
  end
  return out
`

export type InvocationQueryView =
  | { readonly kind: 'global' }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'scope'; readonly binding: AgentBindingSnapshot }

function decodeHash(raw: unknown): Map<string, string> {
  const entries = new Map<string, string>()
  if (Array.isArray(raw)) {
    for (let index = 0; index + 1 < raw.length; index += 2) {
      const field = raw[index], value = raw[index + 1]
      if (typeof field === 'string' && value !== undefined && value !== null) entries.set(field, String(value))
    }
    return entries
  }
  if (raw && typeof raw === 'object') {
    for (const [field, value] of Object.entries(raw)) {
      if (value !== undefined && value !== null) entries.set(field, String(value))
    }
  }
  return entries
}

function parseFieldIdentity(field: string): { kind: InvocationKind; name: string; suffix: string } | undefined {
  const first = field.indexOf(':')
  const last = field.lastIndexOf(':')
  if (first <= 0 || last <= first) return undefined
  const kind = field.slice(0, first)
  if (kind !== 'tool' && kind !== 'job') return undefined
  const name = field.slice(first + 1, last)
  const suffix = field.slice(last + 1)
  if (!name || !suffix) return undefined
  return { kind, name, suffix }
}

type MutableCounts = { total: number; succeeded: number; failed: number; unknown: number; cancelled: number }
type MutableMeta = { lastAt?: number; lastSucceededAt?: number; lastFailedAt?: number; lastFailureCode?: string }

function toTimestamp(value: string): number | undefined {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function createAgentInvocationStats(redis: Pick<CommitmentRedisLike, 'eval'>, now = Date.now) {
  return {
    async start(): Promise<void> {
      await redis.eval("return redis.call('SET', KEYS[1], ARGV[1], 'NX')", {
        keys: [STARTED_KEY],
        arguments: [String(now())],
      })
    },

    async record(event: AgentDiagnosticEvent): Promise<void> {
      const classified = classifyInvocationEvent(event)
      if (!classified) return
      const at = Number.isSafeInteger(event.at) && event.at > 0 ? event.at : now()
      const date = beijingDay(at)
      const prefix = invocationKey(classified.kind, classified.name)
      const failureCode = (classified.outcome === 'failed' || classified.outcome === 'unknown') &&
        typeof event.code === 'string' && SAFE_CODE.test(event.code) ? event.code : ''
      const keys = event.scope.kind === 'conversation'
        ? [
          globalDayKey(date), globalMetaKey(),
          agentDayKey(event.scope.binding.agentId, date), agentMetaKey(event.scope.binding.agentId),
          scopeDayKey(event.scope.binding, date), scopeMetaKey(event.scope.binding),
        ]
        : [globalDayKey(date), globalMetaKey()]
      await redis.eval(RECORD_SCRIPT, {
        keys,
        arguments: [prefix, classified.outcome, String(at), failureCode, String(RETENTION_SECONDS)],
      })
    },

    async query(input: {
      readonly view: InvocationQueryView
      readonly days: number
      readonly catalog: readonly InvocationCatalogEntry[]
    }) {
      const windowDays = Math.max(1, Math.min(BASELINE_DAYS, Math.trunc(input.days)))
      const dates30d = Array.from({ length: BASELINE_DAYS }, (_, index) => beijingDay(now() - index * DAY_MS))
      const metaKey = input.view.kind === 'global'
        ? globalMetaKey()
        : input.view.kind === 'agent'
          ? agentMetaKey(input.view.agentId)
          : scopeMetaKey(input.view.binding)
      const dayKeys = dates30d.map(date => input.view.kind === 'global'
        ? globalDayKey(date)
        : input.view.kind === 'agent'
          ? agentDayKey(input.view.agentId, date)
          : scopeDayKey(input.view.binding, date))
      const raw = await redis.eval(READ_SCRIPT, { keys: [STARTED_KEY, metaKey, ...dayKeys], arguments: [] })
      if (!Array.isArray(raw) || raw.length !== dayKeys.length + 2) {
        throw new Error('调用统计暂时无法读取')
      }
      const startedRaw = Number(raw[0])
      const startedAt = Number.isSafeInteger(startedRaw) && startedRaw > 0 ? startedRaw : now()
      const metaHash = decodeHash(raw[1])
      const metaByKey = new Map<string, MutableMeta>()
      const knownKeys = new Map<string, { kind: InvocationKind; name: string }>()

      for (const [field, value] of metaHash) {
        const parsed = parseFieldIdentity(field)
        if (!parsed) continue
        const key = invocationKey(parsed.kind, parsed.name)
        knownKeys.set(key, { kind: parsed.kind, name: parsed.name })
        const entry = metaByKey.get(key) ?? {}
        if (parsed.suffix === 'lastAt') {
          const ts = toTimestamp(value)
          if (ts !== undefined) entry.lastAt = ts
        } else if (parsed.suffix === 'lastSucceededAt') {
          const ts = toTimestamp(value)
          if (ts !== undefined) entry.lastSucceededAt = ts
        } else if (parsed.suffix === 'lastFailedAt') {
          const ts = toTimestamp(value)
          if (ts !== undefined) entry.lastFailedAt = ts
        } else if (parsed.suffix === 'lastFailureCode' && SAFE_CODE.test(value)) {
          entry.lastFailureCode = value
        }
        metaByKey.set(key, entry)
      }

      const dailyByKey = new Map<string, MutableCounts[]>()
      for (let dayIndex = 0; dayIndex < dates30d.length; dayIndex++) {
        const dayHash = decodeHash(raw[dayIndex + 2])
        for (const [field, value] of dayHash) {
          const parsed = parseFieldIdentity(field)
          if (!parsed || !isInvocationOutcome(parsed.suffix)) continue
          const count = Number(value)
          if (!Number.isSafeInteger(count) || count <= 0) continue
          const key = invocationKey(parsed.kind, parsed.name)
          knownKeys.set(key, { kind: parsed.kind, name: parsed.name })
          let series = dailyByKey.get(key)
          if (!series) {
            series = dates30d.map(() => ({ ...emptyInvocationCounts() }))
            dailyByKey.set(key, series)
          }
          const bucket = series[dayIndex]!
          const outcome: InvocationOutcome = parsed.suffix
          bucket[outcome] += count
          bucket.total += count
        }
      }

      const records: InvocationSeriesRecord[] = []
      for (const [key, identity] of knownKeys) {
        const series = dailyByKey.get(key)
        const meta: InvocationMeta | undefined = metaByKey.get(key)
        records.push({
          kind: identity.kind,
          name: identity.name,
          daily30d: dates30d.map((date, index) => {
            const counts: InvocationCounts = series?.[index] ?? emptyInvocationCounts()
            return { date, ...counts }
          }),
          ...(meta ? { meta } : {}),
        })
      }

      const merged = mergeInvocationCatalog({ catalog: input.catalog, records, dates30d, windowDays })
      return {
        startedAt,
        timezone: 'Asia/Shanghai' as const,
        days: windowDays,
        dates: dates30d.slice(0, windowDays),
        summary: merged.summary,
        items: merged.items,
      }
    },
  }
}

export type AgentInvocationStats = ReturnType<typeof createAgentInvocationStats>
