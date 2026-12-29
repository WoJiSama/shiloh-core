import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor, SqlValue } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowDefinition } from '../../../packages/core/contracts/workflows.js'
import { evaluateGate, validateGateTarget, type GateEvidence, type GateTarget, type GateVerdict } from '../../../packages/core/control-plane/automation/verificationGate.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import type { ButlerReflectionReport, GoalTrackFinding, ReflectionSuggestion, TrackedGoalDto } from '../../../packages/plugin-sdk/contracts/butlerAutonomy.js'
import type { ButlerBriefingReport } from '../../../packages/plugin-sdk/contracts/butlerBrain.js'
import type { LongTermMemoryEntry } from '../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { readPlatformNotificationPolicy } from './platformPreferences.js'
import { createGitHubChecks } from './githubChecks.js'
import { screenOfflineReport } from './offlineReport.js'
import type { PlatformHub } from './platformHub.js'

type Handler = NonNullable<AgentConsoleService['handle']>
type Goal = { goal: TrackedGoalDto; evidence?: string }
type Report<T> = { report: T; noticeId?: string }
type Gate = { id: string; fullName: string; target: GateTarget }
type Observation = { binding: string; verdict: GateVerdict; checkedAt: number }
const day = 86_400_000, hour = 3_600_000, week = 7 * day
const owner = 'tenant_id=? AND owner_user_id=?'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase()
function bad(): never { throw new AgentConsoleError('invalid_request') }
function absent(): never { throw new AgentConsoleError('not_found') }
function conflict(): never { throw new AgentConsoleError('conflict') }
function denied(): never { throw new AgentConsoleError('forbidden') }
function id(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) return bad()
  return value
}
function body(input: AgentConsoleJson | undefined, fields: readonly string[]): Record<string, AgentConsoleJson> {
  if (input == null) return {} as Record<string, AgentConsoleJson>
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key))) return bad()
  return input as Record<string, AgentConsoleJson>
}
function flag(value: unknown, fallback = false) {
  if (value !== undefined && typeof value !== 'boolean') return bad()
  return value ?? fallback
}
function choice<T extends string>(value: unknown, values: readonly T[]): T { return values.find(item => item === value) ?? bad() }
function integer(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) return bad()
  return value
}
function queryNum(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (!/^\d{1,3}$/u.test(value)) return bad()
  return integer(Number(value), max)
}
function configuredGates(env: NodeJS.ProcessEnv, allowsText: (value: string) => boolean): Gate[] {
  if (!env.SHILOH_VERIFICATION_GATES) return []
  const raw: unknown = JSON.parse(env.SHILOH_VERIFICATION_GATES)
  if (!Array.isArray(raw) || raw.length > 32 || !allowsText(JSON.stringify(raw))) return bad()
  const gates = raw.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 8 ||
        !('id' in value) || !('fullName' in value) || typeof value.fullName !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/u.test(value.fullName) ||
        value.fullName.endsWith('/.') || value.fullName.endsWith('/..')) return bad()
    const { id: key, fullName, ...target } = value
    if (!validateGateTarget(target)) return bad()
    return { id: id(key), fullName, target }
  })
  if (new Set(gates.map(gate => gate.id)).size !== gates.length) return bad()
  return gates
}
async function localReport(file: string | undefined, allowsText: (value: string) => boolean) {
  if (!file || !path.isAbsolute(file)) return undefined
  try {
    if (path.relative(file, await realpath(file)) !== '') return undefined
    const info = await lstat(file)
    if (!info.isFile() || info.nlink !== 1 || info.size < 1 || info.size > 1024 * 1024) return undefined
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat()
      if (!before.isFile() || before.nlink !== 1 || before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size) return undefined
      const bytes = Buffer.alloc(before.size + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      const after = await handle.stat()
      if (bytesRead !== before.size || after.mtimeMs !== before.mtimeMs || after.size !== before.size) return undefined
      return { report: screenOfflineReport(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')), allowsText),
        generatedAt: Math.floor(after.mtimeMs), fingerprint: digest(bytes.subarray(0, bytesRead).toString('base64')) }
    } finally { await handle.close() }
  } catch { return undefined }
}

export function createPlatformButler(hub: PlatformHub, db: SqlDatabase, env = process.env): AgentConsoleService[] {
  const { auth, models: { allowsText }, documents } = hub
  const scope = auth.scope
  const keys = [scope.tenantId, scope.ownerUserId] as const
  const agentKey = createHash('sha256').update(auth.agentId).digest('hex')
  const butler = platformRecords(db, scope, 'butler_records')
  const automation = platformRecords(db, scope, 'automation_rules')
  const evaluation = platformRecords(db, scope, 'evaluation_records')
  const gates = configuredGates(env, allowsText)
  const token = env.SHILOH_CHECKS_READ_TOKEN
  const checks = createGitHubChecks(token ? { token } : {})
  const checking = new Set<string>()
  async function authority(context: AgentConsoleContext) {
    context.ensureCurrent()
    if (!hub.current()) return denied()
    return auth.authenticatedOwner('console', context.principal.id, context.signal)
  }
  const write = async <T>(context: AgentConsoleContext, run: (tx: SqlExecutor) => Promise<T>) => {
    const actor = await authority(context)
    return db.transaction(async tx => {
      await auth.assertCurrent(tx, actor)
      context.ensureCurrent()
      if (!hub.current()) return denied()
      return run(tx)
    }, { mode: 'write', signal: context.signal })
  }
  function json(value: unknown) {
    const raw = JSON.stringify(value)
    if (!allowsText(raw)) return denied()
    return { kind: 'json' as const, value: JSON.parse(raw) as AgentConsoleJson }
  }
  function text(value: unknown, max: number) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) || !allowsText(value)) return bad()
    return value.trim()
  }
  async function queue(tx: SqlExecutor, noticeId: string, message: string, at: number) {
    if (!allowsText(message)) return denied()
    const suffix = tx.dialect === 'mysql' ? ' ON DUPLICATE KEY UPDATE notice_id=notice_id' :
      ' ON CONFLICT (tenant_id,owner_user_id,notice_id) DO NOTHING'
    const statement = 'INSERT INTO platform_notices (tenant_id,owner_user_id,actor_user_id,notice_id,notice_kind,payload_json,created_ms,delivered_ms) VALUES (?,?,?,?,?,?,?,0)'
    await tx.execute(statement + suffix, [...keys, scope.actorUserId, noticeId, 'butler', JSON.stringify({ message }), at])
  }
  async function delivered(noticeId?: string) {
    if (!noticeId) return false
    const row = await db.one<{ delivered_ms: number | string }>(
      'SELECT delivered_ms FROM platform_notices WHERE ' + owner + ' AND notice_id=?', [...keys, noticeId])
    return Number(row?.delivered_ms ?? 0) > 0
  }
  async function settings() {
    const stored = await documents.read<{ settings?: {
      goalTracking?: { maxRunsPerDay?: number; defaultIntervalHours?: number; notifyOnFindings?: boolean }
      briefing?: { includeCommitments?: boolean; includeDevices?: boolean; includeTasks?: boolean }
    } }>('preferences', 'jarvis')
    const goal = stored?.value.settings?.goalTracking
    return { maxRunsPerDay: goal?.maxRunsPerDay ?? 4, intervalHours: goal?.defaultIntervalHours ?? 24,
      notifyOnChange: goal?.notifyOnFindings ?? true, briefing: stored?.value.settings?.briefing }
  }
  async function health(at: number) {
    const group = async (query: string, params: SqlValue[]) => new Map((await db.query<{ state: string; count: number | string }>(query, params))
      .map(row => [row.state, Number(row.count)]))
    const [c, e, pending, w] = await Promise.all([
      group('SELECT record_state state,COUNT(*) count FROM p3_memory_commitments WHERE ' + owner + ' AND agent_id=? GROUP BY record_state', [...keys, agentKey]),
      group('SELECT execution_state state,COUNT(*) count FROM sql_exec_runs WHERE ' + owner + ' AND queued_at>=? GROUP BY execution_state', [...keys, at - week]),
      db.one<{ count: number | string }>('SELECT COUNT(*) count FROM sql_exec_approvals WHERE ' + owner + ' AND approval_state=?', [...keys, 'pending']),
      group('SELECT state_code state,COUNT(*) count FROM workflow_runs WHERE ' + owner + ' AND created_ms>=? GROUP BY state_code', [...keys, at - week]),
    ])
    const devices = hub.devices.status()
    const online = devices.filter(device => device.online).length
    return { commitments: (c.get('pending') ?? 0) + (c.get('claimed') ?? 0) + (c.get('executing') ?? 0),
      devices: { online, offline: devices.length - online },
      active: (e.get('queued') ?? 0) + (e.get('running') ?? 0) + (w.get('RUNNING') ?? 0),
      paused: w.get('PAUSED') ?? 0,
      execution: { windowDays: 7, completedCommitments: c.get('completed') ?? 0, failedCommitments: c.get('failed') ?? 0,
        unknownCommitments: c.get('unknown') ?? 0, pendingApprovals: Number(pending?.count ?? 0) + (c.get('awaiting_approval') ?? 0),
        recentTasksCompleted: (e.get('succeeded') ?? 0) + (w.get('SUCCEEDED') ?? 0), recentTasksFailed: e.get('failed') ?? 0 } }
  }
  async function memoryHealth(at: number) {
    const rows = await db.query<{ payload_json: string }>('SELECT payload_json FROM p3_memory_entries WHERE ' + owner +
      ' AND agent_id=? AND record_state=? ORDER BY event_ms DESC,record_id LIMIT 2000', [...keys, agentKey, 'active'])
    const entries = rows.map(row => (JSON.parse(row.payload_json) as { entry: LongTermMemoryEntry }).entry)
      .filter(entry => entry.expiresAt === null || entry.expiresAt > at)
    const fingerprints = new Map<string, number>()
    let duplicates = 0
    for (const entry of entries) {
      const key = digest([entry.scopeKey, entry.kind, normalize(entry.content)])
      const count = fingerprints.get(key) ?? 0
      duplicates += count
      fingerprints.set(key, count + 1)
    }
    return { totalActive: entries.length, ownerActive: entries.filter(entry => entry.scope.trustDomain === 'owner').length,
      publicActive: entries.filter(entry => entry.scope.trustDomain === 'public').length,
      missingEmbeddingCount: entries.filter(entry => entry.embedding === null).length, duplicateCandidatePairs: duplicates,
      staleLowConfidenceCount: entries.filter(entry => entry.confidence < 0.35 && entry.updatedAt < at - 90 * day).length }
  }
  async function inspectGoal(tx: SqlExecutor, goal: TrackedGoalDto, definitions: WorkflowDefinition[]) {
    const terms = normalize(goal.objective).split(/[^\p{L}\p{N}._:-]+/u)
    const ids = definitions.filter(({ graph }) => normalize(graph.title) === normalize(goal.title) || terms.includes(normalize(graph.id)))
      .map(({ graph }) => graph.id).slice(0, 32)
    if (!ids.length) return { signature: digest([]), summary: 'No workflow matches the goal title or a workflow ID in its objective.' }
    const rows = await tx.query<{ run_id: string; workflow_id: string; state_code: string }>('SELECT run_id,workflow_id,state_code FROM workflow_runs WHERE ' + owner +
      ' AND workflow_id IN (' + ids.map(() => '?').join(',') + ') ORDER BY created_ms DESC,run_id DESC LIMIT 64', [...keys, ...ids])
    const latest = new Map<string, typeof rows[number]>()
    for (const row of rows) if (!latest.has(row.workflow_id)) latest.set(row.workflow_id, row)
    return { signature: digest([...latest].sort(([a], [b]) => a.localeCompare(b))),
      summary: ids.map(workflow => workflow + ': ' + (latest.get(workflow)?.state_code.toLowerCase() ?? 'no runs')).join('\n') }
  }
  function ruleSource(definition: WorkflowDefinition) {
    const trigger = definition.graph.nodes.find(node => node.kind === 'trigger')
    if (trigger?.triggerMode === 'schedule' && trigger.schedule) return { kind: 'cron', expression: trigger.schedule, timezone: 'owner local' }
    if (trigger?.triggerMode === 'github') return { kind: 'github' }
    if (trigger?.triggerMode === 'idle-quota') return { kind: 'idle_quota_window' }
    return undefined
  }
  function version(graphHash: string, revision: number, state?: string) { return digest([graphHash, revision, state ?? 'enabled']) }
  async function ruleSnapshot(definitions: WorkflowDefinition[]) {
    const rules = (await Promise.all(definitions.map(async definition => {
      const source = ruleSource(definition)
      if (!source) return undefined
      const selected = await automation.get(definition.graph.id)
      const lane = definition.graph.lanes?.find(item => item.binding.kind === 'cli')?.binding
      const target = lane?.kind === 'cli' ? lane.target : definition.graph.nodes.find(node => node.target)?.target
      return { id: definition.graph.id, title: definition.graph.title, repositoryId: lane?.kind === 'cli' ? lane.repositoryId ?? '' : '',
        targetRef: '', workspaceId: target?.workspaceId ?? '', version: version(definition.hash, selected?.revision ?? 0, selected?.state),
        approved: selected?.state !== 'disabled', source }
    }))).filter(rule => rule !== undefined)
    const ids = new Set(rules.map(rule => rule.id))
    const rows = ids.size ? await db.query<{ run_id: string; workflow_id: string; state_code: string; created_ms: number | string }>(
      'SELECT run_id,workflow_id,state_code,created_ms FROM workflow_runs WHERE ' + owner +
      ' ORDER BY created_ms DESC,run_id DESC LIMIT 500', keys) : []
    return { rules, records: rows.filter(row => ids.has(row.workflow_id)).slice(0, 100)
      .map(row => ({ receivedAt: Number(row.created_ms), result: row.state_code.toLowerCase(),
        metadata: { ruleId: row.workflow_id, taskId: row.run_id, event: 'workflow_run' } })) }
  }
  async function evaluationSnapshot(context: AgentConsoleContext) {
    const local = await localReport(env.SHILOH_EVAL_REPORT, allowsText)
    if (local && (await evaluation.get<typeof local>('offline-report'))?.value.fingerprint !== local.fingerprint) {
      await write(context, async tx => {
        const store = platformRecords(tx, scope, 'evaluation_records')
        const existing = await store.get<typeof local>('offline-report', true)
        if (existing?.value.fingerprint !== local.fingerprint) await store.put('offline-report', 'offline-report', local, existing?.revision)
      })
    }
    const saved = local ?? (await evaluation.get<NonNullable<typeof local>>('offline-report'))?.value
    const states = await Promise.all(gates.map(async gate => {
      const observation = (await evaluation.get<Observation>('gate:' + digest(gate.id)))?.value
      const current = observation?.binding === digest(gate) ? observation : undefined
      return { id: gate.id, ...gate.target, status: current?.verdict.status ?? 'waiting',
        reason: current?.verdict.reason ?? 'not_checked', checkedAt: current?.checkedAt ?? null }
    }))
    return { report: saved?.report ?? null, generatedAt: saved?.generatedAt ?? null, gates: states }
  }

  async function traffic(context: AgentConsoleContext, query: Record<string, string>, account?: string) {
    await authority(context)
    if (Object.keys(query).some(key => key !== 'days' && (key !== 'qq' || !account))) return bad()
    const days = queryNum(query.days, 7, 30), shift = 8 * hour
    const end = Math.floor((Date.now() + shift) / day), start = end - days + 1
    const dates = Array.from({ length: days }, (_, index) => new Date((start + index) * day).toISOString().slice(0, 10))
    const attr = (...parts: string[]) => db.dialect === 'postgres' ? "(payload_json::jsonb #>> '{" + parts.join(',') + "}')"
      : db.dialect === 'mysql' ? "JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$." + parts.join('.') + "'))"
        : "json_extract(payload_json,'$." + parts.join('.') + "')"
    const cast = 'CAST(' + attr('createdAt') + (db.dialect === 'mysql' ? ' AS SIGNED)' : ' AS BIGINT)')
    const bucket = 'FLOOR((' + cast + '+' + shift + ')/' + day + '.0)'
    const scopeKey = attr('scopeKey'), scopeKind = attr('scope', 'scopeKind'), scopeId = attr('scope', 'scopeId')
    const params: SqlValue[] = [...keys, agentKey, start * day - shift]
    if (account) params.push(account)
    const counts = await db.query<{ scope_key: string; scope_kind: string; scope_id: string; bucket: number | string; role_code: string; count: number | string }>(
      'SELECT ' + scopeKey + ' scope_key,' + scopeKind + ' scope_kind,' + scopeId + ' scope_id,' + bucket +
      ' bucket,record_state role_code,COUNT(*) count FROM p3_memory_messages WHERE ' + owner +
      ' AND agent_id=? AND ' + cast + ">=? AND record_state IN ('user','assistant') AND " + attr('recalledAt') +
      (db.dialect === 'mysql' ? " IN ('null')" : ' IS NULL') + (account ? ' AND ' + attr('scope', 'accountId') + '=?' : '') +
      ' GROUP BY ' + scopeKey + ',' + scopeKind + ',' + scopeId + ',' + bucket + ',record_state ORDER BY scope_key,bucket,role_code LIMIT 5000', params)
    const rows = new Map<string, { scopeKey: string; connectionId: string; id: string; daily: { date: string; received: number; sent: number; failed: number; unknown: number }[] }>()
    const totals = dates.map(day => ({ day, recv: 0, send: 0, fail: 0 }))
    const todayGroups: Record<string, { recv: number; send: number }> = Object.create(null)
    for (const value of counts) {
      const index = Number(value.bucket) - start
      if (index < 0 || index >= dates.length || typeof value.scope_key !== 'string' || !allowsText(value.scope_key)) continue
      const row = rows.get(value.scope_key) ?? { scopeKey: value.scope_key, connectionId: account ?? '', id: value.scope_id,
        daily: dates.map(date => ({ date, received: 0, sent: 0, failed: 0, unknown: 0 })) }
      const dir = value.role_code === 'user' ? 'recv' : 'send', count = Number(value.count)
      row.daily[index]![dir === 'recv' ? 'received' : 'sent'] += count
      totals[index]![dir] += count
      if (value.scope_kind === 'group' && index === dates.length - 1) {
        const group = todayGroups[value.scope_id] ??= { recv: 0, send: 0 }
        group[dir] += count
      }
      rows.set(value.scope_key, row)
    }
    return json({ dates, rows: [...rows.values()], startedAt: start * day - shift,
      stats: { total: totals.reduce((sum, row) => ({ recv: sum.recv + row.recv, send: sum.send + row.send, fail: 0 }),
        { recv: 0, send: 0, fail: 0 }), week: totals, todayGroups } })
  }

  const handlers: Record<string, Handler> = {
    async 'overview.read'(_request, context) {
      const actor = await authority(context)
      const [status, definitions] = await Promise.all([health(Date.now()), hub.engine.list(actor)])
      return json({ readiness: hub.current(), agentId: auth.agentId, devices: hub.devices.status(),
        activeTasks: status.active, pausedWorkflows: status.paused, pendingApprovals: status.execution.pendingApprovals,
        workflows: definitions.length, commitments: status.commitments })
    },
    'stats.read': ({ query }, context) => traffic(context, query),
    'bot-stats.read': ({ query }, context) => {
      if (!/^[1-9]\d{4,11}$/u.test(query.qq ?? '')) return bad()
      return traffic(context, query, query.qq)
    },
    async 'jarvis.goals.read'(_request, context) {
      await authority(context)
      const config = await settings(), { localDate } = await readPlatformNotificationPolicy(documents)
      const [goals, counter] = await Promise.all([butler.list<Goal>('goal', 128), butler.get<{ count: number }>('goal-day:' + localDate)])
      return json({ goals: goals.map(row => row.value.goal), runsToday: counter?.value.count ?? 0, maxRunsPerDay: config.maxRunsPerDay })
    },
    async 'jarvis.goals.create'(request, context) {
      const data = body(request.body, ['title', 'objective', 'intervalHours', 'notifyOnChange'])
      const config = await settings(), at = Date.now()
      const goal: TrackedGoalDto = { id: randomUUID(), title: text(data.title, 160), objective: text(data.objective, 2000),
        intervalHours: data.intervalHours === undefined ? config.intervalHours : integer(data.intervalHours, 720),
        status: 'active', notifyOnChange: flag(data.notifyOnChange, config.notifyOnChange), createdAt: at, updatedAt: at, nextRunAt: at, runCount: 0 }
      await write(context, async tx => {
        const store = platformRecords(tx, scope, 'butler_records')
        if ((await store.list<Goal>('goal', 128)).length >= 128) return conflict()
        await store.put('goal:' + goal.id, 'goal', { goal } satisfies Goal)
      })
      return json({ ok: true, goal })
    },
    async 'jarvis.goals.status'({ body: input, params }, context) {
      const key = 'goal:' + id(params.id)
      const status = choice(body(input, ['status']).status, ['active', 'paused', 'completed', 'cancelled'] as const)
      return write(context, async tx => {
        const store = platformRecords(tx, scope, 'butler_records')
        const row = await store.get<Goal>(key, true) ?? absent(), goal = row.value.goal
        if (goal.status === status) return json({ ok: true, goal })
        if (goal.status === 'cancelled' || goal.status === 'completed') return conflict()
        const at = Date.now(), updated = { ...goal, status, updatedAt: at, nextRunAt: status === 'active' ? at : goal.nextRunAt }
        await store.put(row.id, 'goal', { ...row.value, goal: updated }, row.revision)
        return json({ ok: true, goal: updated })
      })
    },
    async 'jarvis.goals.run'({ body: input, params }, context) {
      const key = 'goal:' + id(params.id), force = flag(body(input, ['force']).force, true)
      const actor = await authority(context)
      const [definitions, config, policy] = await Promise.all([hub.engine.list(actor), settings(), readPlatformNotificationPolicy(documents)])
      return write(context, async tx => {
        const store = platformRecords(tx, scope, 'butler_records')
        const row = await store.get<Goal>(key, true) ?? absent(), goal = row.value.goal, at = Date.now()
        if (goal.status !== 'active' || !force && goal.nextRunAt > at) return conflict()
        const counterId = 'goal-day:' + policy.localDate
        const counter = await store.get<{ count: number }>(counterId, true), count = counter?.value.count ?? 0
        if (count >= config.maxRunsPerDay) return conflict()
        const observed = await inspectGoal(tx, goal, definitions)
        const finding: GoalTrackFinding = { ranAt: at, changed: observed.signature !== row.value.evidence, summary: observed.summary }
        const updated = { ...goal, runCount: goal.runCount + 1, updatedAt: at, nextRunAt: at + goal.intervalHours * hour, lastFinding: finding }
        await store.put(key, 'goal', { goal: updated, evidence: observed.signature }, row.revision)
        await store.put(counterId, 'goal-day', { count: count + 1 }, counter?.revision)
        if (finding.changed && goal.notifyOnChange && !policy.quiet) await queue(tx, digest([key, updated.runCount]), goal.title + '\n' + finding.summary, at)
        return json({ ok: true, goal: updated, finding })
      })
    },
    async 'jarvis.reflections.read'({ query }, context) {
      await authority(context)
      if (Object.keys(query).some(key => key !== 'limit')) return bad()
      const records = await butler.list<Report<ButlerReflectionReport>>('reflection', queryNum(query.limit, 12, 50))
      return json({ reports: await Promise.all(records.map(async ({ value }) => ({ ...value.report, delivered: await delivered(value.noticeId) }))) })
    },
    async 'jarvis.reflections.run'({ body: input }, context) {
      await authority(context)
      const data = body(input, ['kind', 'deliver', 'force'])
      const kind = choice(data.kind ?? 'manual', ['weekly', 'manual'] as const), wantsDelivery = flag(data.deliver), force = flag(data.force)
      const at = Date.now()
      const [snapshot, memory, policy] = await Promise.all([health(at), memoryHealth(at), readPlatformNotificationPolicy(documents)])
      const prior = (await butler.list<Report<ButlerReflectionReport>>('reflection', 20)).find(item =>
        item.value.report.kind === kind && item.value.report.generatedAt >= at - (kind === 'weekly' ? week : hour))
      if (prior && !force && (!wantsDelivery || prior.value.noticeId)) return json({
        ok: true, report: { ...prior.value.report, delivered: await delivered(prior.value.noticeId) },
      })
      const suggestions: ReflectionSuggestion[] = []
      if (snapshot.execution.pendingApprovals > 0) suggestions.push({ id: randomUUID(), kind: 'workflow_tip',
        title: 'Review pending approvals', detail: 'Open Tasks and review the requests waiting for your decision.', status: 'pending' })
      if (snapshot.execution.recentTasksFailed > 0 || snapshot.execution.unknownCommitments > 0) suggestions.push({
        id: randomUUID(), kind: 'workflow_tip', title: 'Review unsuccessful work',
        detail: 'Inspect failed tasks and commitments with unknown outcomes before retrying them.', status: 'pending',
      })
      const report: ButlerReflectionReport = {
        id: randomUUID(), generatedAt: at, kind,
        summary: snapshot.execution.recentTasksCompleted + ' tasks completed, ' + snapshot.execution.recentTasksFailed +
          ' failed, and ' + snapshot.execution.pendingApprovals + ' approvals are pending.',
        delivered: false, suppressedByQuietHours: wantsDelivery && policy.quiet, memoryHealth: memory,
        executionHealth: snapshot.execution, suggestions,
      }
      const noticeId = wantsDelivery && !policy.quiet ? digest(['reflection', report.id]) : undefined
      await write(context, async tx => {
        await platformRecords(tx, scope, 'butler_records').put('reflection:' + report.id, 'reflection', { report, noticeId })
        if (noticeId) await queue(tx, noticeId, report.summary, at)
      })
      return json({ ok: true, report })
    },
    async 'jarvis.reflections.resolve'({ body: input, params }, context) {
      const key = 'reflection:' + id(params.reportId), suggestionId = id(params.suggestionId)
      const action = choice(body(input, ['action']).action, ['apply', 'dismiss'] as const)
      return write(context, async tx => {
        const store = platformRecords(tx, scope, 'butler_records')
        const row = await store.get<Report<ButlerReflectionReport>>(key, true) ?? absent()
        const target = row.value.report.suggestions.find(suggestion => suggestion.id === suggestionId) ?? absent()
        if (target.status !== 'pending' || target.kind !== 'workflow_tip') return conflict()
        const at = Date.now(), status = action === 'apply' ? 'applied' : 'dismissed'
        const report: ButlerReflectionReport = { ...row.value.report, suggestions: row.value.report.suggestions.map(suggestion =>
          suggestion.id === target.id ? { ...suggestion, status, resolvedAt: at } : suggestion) }
        await store.put(key, 'reflection', { ...row.value, report }, row.revision)
        if (action === 'apply') await store.put('accepted-tip:' + suggestionId, 'accepted-tip',
          { reportId: report.id, title: target.title, detail: target.detail, acceptedAt: at })
        return json({ ok: true, report })
      })
    },
    async 'jarvis.briefing.run'({ body: input }, context) {
      await authority(context)
      const data = body(input, ['kind', 'deliver', 'force'])
      const kind = choice(data.kind ?? 'manual', ['morning', 'evening', 'manual'] as const)
      const wantsDelivery = flag(data.deliver), force = flag(data.force, true), at = Date.now()
      const [snapshot, policy, config] = await Promise.all([health(at), readPlatformNotificationPolicy(documents), settings()])
      const key = 'briefing:' + kind + ':' + policy.localDate
      const prior = await butler.get<Report<ButlerBriefingReport>>(key)
      if (prior && !force && (!wantsDelivery || prior.value.noticeId)) return json({
        ok: true, report: { ...prior.value.report, delivered: await delivered(prior.value.noticeId) },
      })
      const stats = { upcomingCommitments: snapshot.commitments, pendingApprovals: snapshot.execution.pendingApprovals,
        onlineDevices: snapshot.devices.online, offlineDevices: snapshot.devices.offline,
        recentTasks: snapshot.execution.recentTasksCompleted + snapshot.execution.recentTasksFailed }
      const title = kind === 'morning' ? 'Morning briefing' : kind === 'evening' ? 'Evening recap' : 'Briefing'
      const lines = [stats.pendingApprovals + ' approvals pending.']
      if (config.briefing?.includeCommitments !== false) lines.push(stats.upcomingCommitments + ' commitments in progress or upcoming.')
      if (config.briefing?.includeDevices !== false) lines.push(stats.onlineDevices + ' devices online, ' + stats.offlineDevices + ' offline.')
      if (config.briefing?.includeTasks !== false) lines.push(stats.recentTasks + ' tasks reached a recorded outcome in the past week.')
      const report: ButlerBriefingReport = { kind, generatedAt: at, title, content: lines.join('\n'), delivered: false,
        suppressedByQuietHours: wantsDelivery && policy.quiet, stats }
      const noticeId = wantsDelivery && !policy.quiet ? digest([key, at]) : undefined
      await write(context, async tx => {
        const store = platformRecords(tx, scope, 'butler_records')
        const previous = await store.get<Report<ButlerBriefingReport>>(key, true)
        if (previous?.revision !== prior?.revision) return conflict()
        await store.put(key, 'briefing', { report, noticeId }, prior?.revision)
        if (noticeId) await queue(tx, noticeId, title + '\n' + report.content, at)
      })
      return json({ ok: true, report })
    },
    async 'automation.list'(_request, context) {
      return json(await ruleSnapshot(await hub.engine.list(await authority(context))))
    },
    async 'automation.decision'({ body: input }, context) {
      const data = body(input, ['ruleId', 'version', 'approve']), ruleId = id(data.ruleId)
      if (typeof data.version !== 'string' || !/^[a-f0-9]{64}$/u.test(data.version) || typeof data.approve !== 'boolean') return bad()
      const definitions = await hub.engine.list(await authority(context))
      const definition = definitions.find(item => item.graph.id === ruleId) ?? absent()
      if (!ruleSource(definition)) return absent()
      await write(context, async tx => {
        const locked = await tx.one<{ graph_hash: string }>('SELECT graph_hash FROM workflow_definitions WHERE ' +
          owner + ' AND workflow_id=?' + tx.forUpdate, [...keys, ruleId])
        if (locked?.graph_hash !== definition.hash) return conflict()
        const store = platformRecords(tx, scope, 'automation_rules')
        const previous = await store.get(ruleId, true)
        if (data.version !== version(definition.hash, previous?.revision ?? 0, previous?.state)) return conflict()
        const state = data.approve ? 'enabled' : 'disabled'
        if (state !== previous?.state) await store.put(ruleId, state, { graphHash: definition.hash, changedAt: Date.now() }, previous?.revision)
      })
      return json(await ruleSnapshot(definitions))
    },
    async 'evaluations.list'(_request, context) {
      await authority(context)
      return json(await evaluationSnapshot(context))
    },
    async 'evaluations.check'({ body: input }, context) {
      await authority(context)
      const data = body(input, ['id', 'expectedCommitSha']), gateId = id(data.id)
      const gate = gates.find(candidate => candidate.id === gateId) ?? absent()
      if (data.expectedCommitSha !== gate.target.expectedCommitSha || checking.has(gate.id)) return conflict()
      checking.add(gate.id)
      try {
        let evidence: GateEvidence
        try { evidence = await checks.inspect(gate.target, gate.fullName, context.signal) }
        catch { evidence = { status: 'unavailable' } }
        const verdict = evaluateGate(gate.target, evidence), key = 'gate:' + digest(gate.id)
        await write(context, async tx => {
          const store = platformRecords(tx, scope, 'evaluation_records')
          const existing = await store.get<Observation>(key, true)
          await store.put(key, 'gate', { verdict, binding: digest(gate), checkedAt: Date.now() }, existing?.revision)
        })
        return json(await evaluationSnapshot(context))
      } finally { checking.delete(gate.id) }
    },
  }
  return AGENT_CONSOLE_SERVICES.flatMap(service => handlers[service.operation]
    ? [{ ...service, handle: handlers[service.operation]! }] : [])
}
