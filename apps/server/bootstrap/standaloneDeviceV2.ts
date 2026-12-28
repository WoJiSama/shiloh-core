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
}

const subjectPrefix = 'device-job-v2:'

export function v2JobSubject(job: Job, riskTier: RiskTier): string {
  const claims = [
    'device-job-v2', job.taskId,
    job.workspaceId, job.profileId, job.capability, riskTier,
    job.sessionId ?? null, job.artifactId ?? null,
  ]
  return subjectPrefix + createHash('sha256').update(JSON.stringify(claims)).digest('hex')
}

function subjectOf(dispatch: Job | Cancel, riskTier: RiskTier): string {
  if (dispatch.type === 'job') return v2JobSubject(dispatch, riskTier)
  return v2JobSubject({ ...dispatch, type: 'job', capability: dispatch.jobCapability }, dispatch.jobRiskTier)
}

/** Binds the v2 transport to the standalone owner's registered devices and execution ledger. */
export function createStandaloneDeviceV2({
  tenantId, ownerUserId, database, registry, now, v1Path,
}: StandaloneDeviceV2Options) {
  const scope = { tenantId, ownerUserId }
  const executions = createExecutionStore(database)
  const attachments = new Map<Server, () => void>()

  function hasOwnedArtifact(executionId: string, artifactId: string): boolean {
    return !!database.prepare(`SELECT 1 FROM execution_artifacts
      WHERE tenant_id = ? AND owner_user_id = ? AND execution_id = ? AND artifact_id = ?
        AND revoked_at IS NULL AND expires_at > ?`)
      .get(tenantId, ownerUserId, executionId, artifactId, now())
  }

  const transport = createWsDeviceV2Server({
    now,
    authenticate(deviceId, token) {
      const device = registry.get(deviceId)
      if (!device || device.ownerUserId !== ownerUserId || device.revokedAt != null ||
          !/^[a-f0-9]{64}(?![\s\S])/u.test(device.sessionTokenHashHex)) return false
      return timingSafeEqual(Buffer.from(device.sessionTokenHashHex, 'hex'), createHash('sha256').update(token).digest())
    },
    authorizeJob(deviceId, job, riskTier) {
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
      return executions.startExecution({
        ...scope, deviceId, executionId: job.executionId, leaseGeneration: job.leaseGeneration, now: now(),
      }) === 'started'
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
      return executions.acceptReceipt({ ...scope, ...receipt, now: now() })
    },
    onStream(deviceId, stream) {
      const binding = { ...scope, executionId: stream.executionId, leaseGeneration: stream.leaseGeneration }
      const run = executions.getExecution(binding)
      const lease = executions.getLease(binding)
      return !!run && !!lease && run.deviceId === deviceId && lease.deviceId === deviceId &&
        run.status === 'running' && run.subject.startsWith(subjectPrefix) && run.leaseGeneration === stream.leaseGeneration &&
        lease.revokedAt === null && lease.expiresAt > now()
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
      return transport.close()
    },
  }
}
