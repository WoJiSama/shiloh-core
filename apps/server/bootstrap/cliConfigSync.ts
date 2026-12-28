import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { AgentConsoleError, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import type { PlatformIdentity } from '../../../packages/core/contracts/platformIdentity.js'
import { runSqliteTransaction } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteDatabase.js'

import { readMemoryDeletionGeneration } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteMemoryDeletion.js'
import type { ExperienceScope } from './standaloneExperience.js'

const maxSnapshotBytes = 64 * 1024
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const digestPattern = /^[0-9a-f]{64}$/
const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i

type Item =
  | { kind: 'prompt' | 'skill'; id: string; text: string }
  | { kind: 'mcp'; id: string; reference: string }
type Tuple = { generation: number; version: number; digest: string }
type Snapshot = Tuple & { protocol: 1; source: string; items: Item[] }
type Manifest = { snapshot: Snapshot; deviceIds: Set<string>; policyDigest: string }
type ClientState = 'uninitialized' | 'managed' | 'drifted' | 'revoked'
type Report = Tuple & { deviceId: string; state: ClientState; reportedAt: number }
type Head = Tuple & { policyDigest: string }
type Status = 'disabled' | 'invalid' | 'stale' | 'ready' | 'unavailable'

interface Options {
  db: DatabaseSync
  identity: PlatformIdentity
  env: Readonly<Record<string, string | undefined>>
  now(): number
  signal: AbortSignal
  allowsText(text: string): boolean
  authenticate(id: string, token: string): boolean
  allowsPromotion?(id:string):boolean
}

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && identifier.exec(value)?.[0] === value
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// This is a plain-text transport. No runtime interprets these values as code or as an MCP definition.
export function isInertConfigText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= 8192 &&
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]/u.test(value) &&
    !/\}\}|%>|#!|-----begin|api[_-]key|access_token|powershell|pwsh|cmd\.exe|invoke-expression|invoke-webrequest|eval\(|exec\(|child_process|os\.system|subprocess|javascript:|stdio|&&|\|\||<\/?script/iu.test(value) &&
    !/(?:^|[^A-Za-z0-9])(?:data:|sk-|ghp_|github_pat_|xox[baprs]-)|:\/\/[^/\s]*@|\bbearer\s+\S|(?:^|\n)\s*python2\s/iu.test(value) &&
    !/[\x60]|~~~|\$\{|\$\(|\{\{|\{%|<%|<\?|<\/?script\b/i.test(value) &&
    !/\b(?:stdio|powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|Invoke-Expression|Invoke-WebRequest)\b|(?:^|\n)[ \t]*(?:#!|(?:sudo|curl|wget|bash|sh|python3?|node(?:\.exe)?|npm|npx|pip3?|winget|chmod|eval|exec|install)[ \t]+)|\b(?:npm|pip3?|brew|apt(?:-get)?|winget|choco|cargo|gem)\s+install\b/im.test(value) &&
    !/(?:api[_ -]?key|client[_ -]?secret|password|passwd|token|authorization|command|args|script|executable|install|env)[\s"']*[:=]|\bbearer\s+[A-Za-z0-9_.-]{12,}|-----BEGIN [^-]*PRIVATE KEY-----|(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}|\b(?:https?|ssh):\/\/[^/\s]+@/i.test(value)
}

function checksum(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
}

function readManifest(raw: string, source: string, allowsText: Options['allowsText']): Manifest | undefined {
  if (Buffer.byteLength(raw) > maxSnapshotBytes) return
  const data: unknown = JSON.parse(raw)
  if (!object(data, ['generation', 'version', 'deviceIds', 'items']) ||
      !positive(data.generation) || !positive(data.version) ||
      !Array.isArray(data.deviceIds) || data.deviceIds.length > 256 ||
      !Array.isArray(data.items) || data.items.length > 32) return

  const deviceIds = new Set<string>()
  for (const id of data.deviceIds) {
    if (!isIdentifier(id) || id === source || deviceIds.has(id)) return
    deviceIds.add(id)
  }

  const items: Item[] = []
  const ids = new Set<string>()
  for (const item of data.items as unknown[]) {
    if (object(item, ['kind', 'id', 'reference']) && item.kind === 'mcp' &&
        isIdentifier(item.id) && isIdentifier(item.reference)) {
      items.push({ kind: 'mcp', id: item.id, reference: item.reference })
    } else if (object(item, ['kind', 'id', 'text']) && (item.kind === 'prompt' || item.kind === 'skill') &&
        isIdentifier(item.id) && isInertConfigText(item.text) && allowsText(item.text)) {
      items.push({ kind: item.kind, id: item.id, text: item.text })
    } else {
      return
    }
    const key = items[items.length - 1]!
    const qualifiedId = key.kind + ':' + key.id.toLowerCase()
    if (ids.has(qualifiedId)) return
    ids.add(qualifiedId)
  }

  const { generation, version } = data
  const digest = checksum([source, generation, version, items.map(item =>
    [item.kind, item.id, item.kind === 'mcp' ? item.reference : item.text])])
  const snapshot: Snapshot = { protocol: 1, source, generation, version, digest, items }
  if (Buffer.byteLength(JSON.stringify(snapshot)) > maxSnapshotBytes) return
  return { snapshot, deviceIds, policyDigest: checksum([...deviceIds].sort()) }
}

function compare(a: Tuple, b: Tuple): number {
  return a.generation === b.generation ? a.version - b.version : a.generation - b.generation
}

function readReport(data: Record<string, AgentConsoleJson>, deviceId: string, source: string,
    reportedAt: number): Report {
  const { generation, version, digest, state } = data
  if (!object(data, ['deviceId', 'source', 'generation', 'version', 'digest', 'state']) ||
      data.deviceId !== deviceId ||
      (state !== 'uninitialized' && state !== 'managed' && state !== 'drifted' && state !== 'revoked') ||
      typeof generation !== 'number' || typeof version !== 'number' || typeof digest !== 'string') {
    throw new AgentConsoleError('invalid_request')
  }
  const initial = generation === 0 && version === 0 && digest === ''
  const valid = positive(generation) && positive(version) && digest.length === 64 && digestPattern.test(digest)
  if (!(initial && state !== 'managed') && !(valid && state !== 'uninitialized')) {
    throw new AgentConsoleError('invalid_request')
  }
  if (data.source !== source) throw new AgentConsoleError('conflict')
  return { deviceId, generation, version, digest, state, reportedAt }
}

function drift(report: Report, snapshot: Snapshot | undefined): string {
  if (report.state === 'revoked') return 'revoked'
  if (!snapshot) return 'unavailable'
  if (report.state === 'drifted') return 'local_drift'
  if (report.state === 'uninitialized') return 'uninitialized'
  const order = compare(report, snapshot)
  if (order < 0) return 'behind'
  if (order > 0) return 'ahead'
  return report.digest === snapshot.digest ? 'in_sync' : 'diverged'
}

export function createCliConfigSync({ db, identity, env, now, signal, allowsText, authenticate, allowsPromotion }: Options) {
  const source = identity.deviceId
  const scope = JSON.stringify([identity.tenantId, identity.ownerUserId, identity.agentId, source])
  const selectHead = db.prepare('SELECT generation,version,digest,policy_digest AS policyDigest FROM cli_config_sync_heads WHERE scope=?')
  const writeHead = db.prepare('INSERT OR REPLACE INTO cli_config_sync_heads VALUES (?,?,?,?,?)')
  const readReports = db.prepare('SELECT device_id AS deviceId,generation,version,digest,state,reported_at AS reportedAt FROM cli_config_sync_reports WHERE scope=? ORDER BY device_id')
  const writeReport = db.prepare('INSERT OR REPLACE INTO cli_config_sync_reports VALUES (?,?,?,?,?,?,?)')

  function load(): { status: Status; manifest?: Manifest } {
    if (signal.aborted) return { status: 'unavailable' }
    const raw = env.SHILOH_CLI_CONFIG_SYNC
    if (!raw?.trim()) return { status: 'disabled' }
    try {
      const manifest = readManifest(raw, source, allowsText)
      if (manifest) return { status: 'ready', manifest }
    } catch {
      // JSON and outbound policy failures do not expose administrator configuration.
    }
    return { status: 'invalid' }
  }

  function acceptHead(manifest: Manifest, persist: boolean): Status {
    const { snapshot, policyDigest } = manifest
    const head = selectHead.get(scope) as Head | undefined
    const order = head ? compare(snapshot, head) : 1
    if (order < 0 || (order === 0 && head &&
        (head.digest !== snapshot.digest || head.policyDigest !== policyDigest))) return 'stale'
    if (persist && order > 0) writeHead.run(scope, snapshot.generation, snapshot.version, snapshot.digest, policyDigest)
    return 'ready'
  }

  // Commit administrator-approved versions at startup even if every device was removed.
  const startup = load().manifest
  if (startup) runSqliteTransaction(db, () => acceptHead(startup, true))

  function receive(req: IncomingMessage, body: Record<string, AgentConsoleJson>): AgentConsoleJson {
    const id = req.headers['x-shiloh-device']
    const auth = req.headers.authorization
    const match = typeof auth === 'string' && bearer.exec(auth)
    const hasDuplicateAuth = req.headersDistinct.authorization?.length !== 1 ||
      req.headersDistinct['x-shiloh-device']?.length !== 1
    if (!isIdentifier(id) || id === source || !match || match[0] !== auth || !match[1] ||
        hasDuplicateAuth || !authenticate(id, match[1])) throw new AgentConsoleError('forbidden')

    const { status, manifest } = load()
    if (status === 'disabled') throw new AgentConsoleError('forbidden')
    if (!manifest) throw new AgentConsoleError('unavailable')

    const report = readReport(body, id, source, now())
    const { snapshot } = manifest
    const outcome = runSqliteTransaction(db, () => {
      if (acceptHead(manifest, true) !== 'ready') return 'unavailable'
      if (!manifest.deviceIds.has(id)) return 'forbidden'
      writeReport.run(scope, id, report.generation, report.version, report.digest, report.state, report.reportedAt)
      const order = compare(report, snapshot)
      if (order > 0 || (order === 0 && report.digest !== snapshot.digest)) return 'conflict'
      return 'ready'
    })
    if (outcome !== 'ready') throw new AgentConsoleError(outcome)
    return { ...snapshot }
  }

  function diagnostics(): AgentConsoleJson {
    const configuration = load()
    const status = configuration.manifest ? acceptHead(configuration.manifest, false) : configuration.status
    const snapshot = configuration.manifest?.snapshot
    const reports = readReports.all(scope) as unknown as Report[]
    const devices = reports.map(({ digest, ...report }) => {
      const revoked = status === 'disabled' ||
        (status === 'ready' && configuration.manifest && !configuration.manifest.deviceIds.has(report.deviceId))
      return { ...report, drift: revoked ? 'revoked' : drift({ ...report, digest }, status === 'ready' ? snapshot : undefined) }
    })
    return { status, source, generation: snapshot?.generation ?? null, version: snapshot?.version ?? null, devices }
  }

  async function requestPromotion(experience:ExperienceScope,
    input:{deviceId:string;entryId:string;reference:string;generation:number},requestSignal:AbortSignal) {
    const {deviceId,entryId,reference,generation}=input
    if (!isIdentifier(deviceId) || !isIdentifier(entryId) || !isInertConfigText(reference) || !allowsText(reference) ||
        experience.agentId!==identity.agentId || experience.tenantId!==identity.tenantId ||
        experience.ownerUserId!==identity.ownerUserId || typeof allowsPromotion!=='function') throw new AgentConsoleError('forbidden')
    const stop=AbortSignal.any([signal,requestSignal])
    const deadline=now()+30_000
    let expected:string|undefined
    while (!stop.aborted && now()<deadline) {
      const {manifest}=load()
      if (!allowsPromotion(deviceId) || !manifest?.deviceIds.has(deviceId) || acceptHead(manifest,false)!=='ready' ||
        readMemoryDeletionGeneration(db,identity.agentId)!==generation ||
        db.prepare(`SELECT 1 FROM memory_redactions WHERE agent_id=? AND subject_id IN (?,?)
          AND (scope_key='' OR scope_key=?) AND disabled=1`)
          .get(identity.agentId,experience.subjectId,identity.ownerUserId,experience.scopeKey)) throw new AgentConsoleError('forbidden')
      const item=manifest.snapshot.items.find(item=>item.kind==='prompt' && item.id===entryId && item.text===reference)
      if (!item || (expected!==undefined && expected!==manifest.snapshot.digest)) throw new AgentConsoleError('conflict')
      expected=manifest.snapshot.digest
      const report=(readReports.all(scope) as unknown as Report[]).find(row=>row.deviceId===deviceId)
      if (report?.state==='managed' && compare(report,manifest.snapshot)===0 && report.digest===expected) {
        return checksum([scope,deviceId,entryId,expected])
      }
      await delay(350,undefined,{signal:stop})
    }
    stop.throwIfAborted()
    throw new AgentConsoleError('unavailable')
  }

  return { receive, diagnostics, requestPromotion }
}
