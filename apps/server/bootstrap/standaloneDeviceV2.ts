import { createHash, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Duplex } from 'node:stream'
import type { Cancel, Job, RiskTier } from '../../../packages/core/contracts/deviceProtocolV2.js'
import type { DeviceRegistryStore } from '../../../packages/core/contracts/deviceOta.js'
import { DEVICE_PROTOCOL_V2_PATH } from '../../../packages/core/control-plane/devices/domain/deviceProtocolV2.js'
import { createWsDeviceV2Server } from '../../../packages/core/control-plane/devices/infrastructure/wsDeviceV2Server.js'
import { createExecutionStore } from '../../../packages/core/storage-sqlite/storage/infrastructure/sqliteExecutionStore.js'

export interface StandaloneDeviceV2Options {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly database: DatabaseSync
  readonly registry: DeviceRegistryStore
  readonly now: () => number
  readonly v1Path: string
  /** Invoked synchronously inside the same transaction as a newly accepted receipt. */
  readonly persistWindow?: (deviceId: string, job: Job, wire: string) => void
  readonly enrollment?: {
    secure(req: IncomingMessage): boolean
    authenticate(deviceId: string, token: string): boolean | undefined
    allows(deviceId: string, capability: string): boolean
  }
}

const subjectPrefix = 'device-job-v2:'

export function v2JobSubject(job: Job, riskTier: RiskTier): string {
  const claims = [
    'device-job-v2', job.taskId,
    job.workspaceId, job.profileId, job.capability, riskTier,
    job.sessionId ?? null, job.artifactId ?? null,
  ]
  return subjectPrefix + (job.capability.startsWith('session.') ? 'collection:' : '') + createHash('sha256').update(JSON.stringify(claims)).digest('hex')
}

function subjectOf(dispatch: Job | Cancel, riskTier: RiskTier): string {
  if (dispatch.type === 'job') return v2JobSubject(dispatch, riskTier)
  return v2JobSubject({ ...dispatch, type: 'job', capability: dispatch.jobCapability }, dispatch.jobRiskTier)
}

/** Binds the v2 transport to the standalone owner's registered devices and execution ledger. */
export function createStandaloneDeviceV2({
  tenantId, ownerUserId, database, registry, now, v1Path, enrollment, persistWindow,
}: StandaloneDeviceV2Options) {
  const scope = { tenantId, ownerUserId }
  const executions = createExecutionStore(database)
  type Window = { job: Job; wire: string; complete: boolean; streamId?: string }
  const windows = new Map<string, Window>()
  const attachments = new Map<Server, () => void>()

  function hasOwnedArtifact(executionId: string, artifactId: string): boolean {
    return !!database.prepare(`SELECT 1 FROM execution_artifacts
      WHERE tenant_id = ? AND owner_user_id = ? AND execution_id = ? AND artifact_id = ?
        AND revoked_at IS NULL AND expires_at > ?`)
      .get(tenantId, ownerUserId, executionId, artifactId, now())
  }

  const transport = createWsDeviceV2Server({
    now,
    ...(enrollment ? { trustedTransport: enrollment.secure, allowCapability: enrollment.allows } : {}),
    authenticate(deviceId, token) {
      const enrolled = enrollment?.authenticate(deviceId, token)
      if (enrolled !== undefined) return enrolled
      const device = registry.get(deviceId)
      if (!device || device.ownerUserId !== ownerUserId || device.revokedAt != null ||
          !/^[a-f0-9]{64}(?![\s\S])/u.test(device.sessionTokenHashHex)) return false
      return timingSafeEqual(Buffer.from(device.sessionTokenHashHex, 'hex'), createHash('sha256').update(token).digest())
    },
    authorizeJob(deviceId, job, riskTier) {
      if (job.type === 'job' && job.capability.startsWith('session.') && (!persistWindow || !job.sessionId)) return false
      if (enrollment && !enrollment.allows(deviceId, job.capability)) return false
      const binding = { ...scope, executionId: job.executionId, leaseGeneration: job.leaseGeneration }
      const run = executions.getExecution(binding)
      const lease = executions.getLease(binding)
      const currentTime = now()
      if (!run || !lease || run.taskId !== job.taskId || run.deviceId !== deviceId ||
          lease.deviceId !== deviceId || run.leaseGeneration !== job.leaseGeneration ||
          lease.revokedAt !== null || lease.expiresAt <= currentTime || lease.expiresAt !== job.expiresAt ||
          run.deadlineMs <= currentTime || run.workspaceId !== job.workspaceId || run.subject !== subjectOf(job, riskTier)) return false
      if (job.artifactId !== undefined && !hasOwnedArtifact(job.executionId, job.artifactId)) return false
      return run.status === (job.type === 'job' ? 'queued' : 'running')
    },
    startJob(deviceId, job) {
      const collect = job.capability.startsWith('session.')
      for (const [id, window] of windows) if (window.job.expiresAt <= now()) windows.delete(id)
      if (collect && windows.size >= 64) return false
      const started = executions.startExecution({
        ...scope, deviceId, executionId: job.executionId, leaseGeneration: job.leaseGeneration, now: now(),
      }) === 'started'
      if (started && collect) windows.set(job.executionId, { job: { ...job }, wire: '', complete: false })
      return started
    },
    acceptReceipt(receipt) {
      const run = executions.getExecution({ ...scope, executionId: receipt.executionId })
      if (!run?.subject.startsWith(subjectPrefix)) throw new Error('v2 execution subject required')
      const recorded = receipt.artifactId === undefined ? false : executions.listReceipts(run).some(entry =>
        entry.source === 'device' && entry.deviceId === receipt.deviceId && entry.leaseGeneration === receipt.leaseGeneration &&
        entry.artifactId === receipt.artifactId && entry.status === receipt.status && entry.evidenceSha256 === receipt.evidenceSha256)
      if (!recorded && receipt.artifactId !== undefined && !hasOwnedArtifact(receipt.executionId, receipt.artifactId)) {
        throw new Error('execution receipt artifact binding mismatch')
      }
      const result = executions.acceptReceipt({ ...scope, ...receipt, now: now() }, () => {
        if (receipt.status !== 'succeeded' || !run.subject.startsWith(subjectPrefix + 'collection:')) return
        const window = windows.get(receipt.executionId)
        if (!persistWindow || !window?.complete || createHash('sha256').update(window.wire).digest('hex') !== receipt.evidenceSha256) {
          throw new Error('missing or incomplete collection window')
        }
        return persistWindow(receipt.deviceId, window.job, window.wire)
      })
      windows.delete(receipt.executionId)
      return result
    },
    onStream(deviceId, stream) {
      const binding = { ...scope, executionId: stream.executionId, leaseGeneration: stream.leaseGeneration }
      const run = executions.getExecution(binding)
      const lease = executions.getLease(binding)
      // A settled execution may replay before its ACK. Validate sequencing
      // without persisting a second copy or invoking the consumer.
      if (run?.deviceId === deviceId && run.leaseGeneration === stream.leaseGeneration && run.status !== 'running') {
        return executions.listReceipts(run).some(row => row.source === 'device')
      }
      const valid = !!run && !!lease && run.deviceId === deviceId && lease.deviceId === deviceId &&
        run.status === 'running' && run.subject.startsWith(subjectPrefix) && run.leaseGeneration === stream.leaseGeneration &&
        lease.revokedAt === null && lease.expiresAt > now()
      if (!valid) return false
      const window = windows.get(stream.executionId)
      if (!window) return !run.subject.startsWith(subjectPrefix + 'collection:')
      if (stream.sequence === 0) {
        window.streamId = stream.streamId
        window.wire = ''
        window.complete = false
      }
      if (window.streamId !== stream.streamId || window.complete || stream.sequence > 160) throw new Error('collection sequence mismatch')
      window.wire += stream.text ?? ''
      if (Buffer.byteLength(window.wire) > 135168) throw new Error('collection exceeds byte limit')
      window.complete = stream.kind === 'end'
      return true
    },
  })

  return {
    ...transport,
    attachToHttpServer(server: Server): () => void {
      const existing = attachments.get(server)
      if (existing) return existing
      const detachTransport = transport.attachToHttpServer(server)
      function rejectUnmatched(req: IncomingMessage, socket: Duplex): void {
        let pathname: string | undefined
        try { pathname = new URL(req.url ?? '/', 'http://localhost').pathname } catch { /* Reject malformed targets. */ }
        const rawPath = req.url?.split('?')[0]
        if (pathname === v1Path || rawPath === DEVICE_PROTOCOL_V2_PATH) return
        socket.on('error', () => socket.destroy())
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy())
      }
      const detach = () => {
        if (attachments.get(server) !== detach) return
        attachments.delete(server)
        server.off('upgrade', rejectUnmatched)
        detachTransport()
      }
      attachments.set(server, detach)
      server.on('upgrade', rejectUnmatched)
      return detach
    },
    close() {
      for (const detach of attachments.values()) detach()
      windows.clear()
      return transport.close()
    },
  }
}
