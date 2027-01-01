import { automationStatus } from './platformTriggers.js'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { SqlDatabase, SqlExecutor, SqlValue } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowDefinition } from '../../../packages/core/contracts/workflows.js'
import { evaluateGate, validateGateTarget, type GateEvidence, type GateTarget, type GateVerdict } from '../../../packages/core/control-plane/automation/verificationGate.js'
import { platformRecords } from '../../../packages/core/storage-sql/sql/infrastructure/platformRecords.js'
import { createGitHubChecks } from './githubChecks.js'
import { screenOfflineReport } from './offlineReport.js'
import type { PlatformHub } from './platformHub.js'

type Handler = NonNullable<AgentConsoleService['handle']>
type Gate = { id: string; fullName: string; target: GateTarget }
type Observation = { binding: string; verdict: GateVerdict; checkedAt: number }
const day = 86_400_000, hour = 3_600_000, week = 7 * day
const owner = 'tenant_id=? AND owner_user_id=?'
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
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
  const { auth, models: { allowsText } } = hub
  const scope = auth.scope
  const keys = [scope.tenantId, scope.ownerUserId] as const
  const agentKey = createHash('sha256').update(auth.agentId).digest('hex')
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
      const selected = await automation.get<{graphHash: string}>(definition.graph.id)
      const lane = definition.graph.lanes?.find(item => item.binding.kind === 'cli')?.binding
      const target = lane?.kind === 'cli' ? lane.target : definition.graph.nodes.find(node => node.target)?.target
      return { id: definition.graph.id, title: definition.graph.title, repositoryId: lane?.kind === 'cli' ? lane.repositoryId ?? '' : '',
        targetRef: '', workspaceId: target?.workspaceId ?? '', version: version(definition.hash, selected?.revision ?? 0, selected?.state),
        ...automationStatus(selected, definition.hash), source }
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
        const previous = await store.get<{graphHash: string}>(ruleId, true)
        if (data.version !== version(definition.hash, previous?.revision ?? 0, previous?.state)) return conflict()
        const state = data.approve ? 'enabled' : 'disabled'
        if (state !== previous?.state || (data.approve && automationStatus(previous, definition.hash).needsReapproval)) {
          await store.put(ruleId, state, { graphHash: definition.hash, changedAt: Date.now() }, previous?.revision)
        }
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
