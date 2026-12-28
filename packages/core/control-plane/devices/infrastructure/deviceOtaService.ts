import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { DeviceNodeGateway } from '../../../../plugin-sdk/contracts/deviceGateway.js'
import type { DeviceOtaServicePort, DeviceUpdateRecord, DeviceUpdateStatus, DeviceUpdateStore, NodeReleaseManifest } from '../../../contracts/deviceOta.js'
import type { JarvisEventBus, JarvisEventInput } from '../../../../plugin-sdk/contracts/eventBus.js'

const releaseIdPattern = /^[a-zA-Z0-9._-]{1,64}$/u
const sha256Pattern = /^[a-fA-F0-9]{64}$/u
const terminalStatuses = new Set<DeviceUpdateStatus>(['succeeded', 'rolled_back', 'failed', 'unknown'])
const updateHistoryLimit = 1000

export interface DeviceOtaServiceOptions {
  readonly releaseDir?: string
  readonly gateway: DeviceNodeGateway
  readonly updateStore?: DeviceUpdateStore
  readonly eventBus?: JarvisEventBus
  readonly agentId: string
  readonly downloadPathPrefix?: string
  readonly tokenTtlMs?: number
  readonly staleUpdateTimeoutMs?: number
  readonly now?: () => number
}

interface DownloadGrant {
  readonly tokenHash: Buffer
  readonly deviceId: string
  readonly manifest: NodeReleaseManifest
  readonly expiresAt: number
  remainingDownloads: number
}

function validReleaseId(id: string): boolean {
  return releaseIdPattern.test(id) && id !== '.' && id !== '..'
}

function releaseManifest(value: unknown): NodeReleaseManifest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { schema, releaseId, version, commit, createdAt, tarballFile, sha256, sizeBytes, files } = value as Record<string, unknown>
  if (schema !== 1 || typeof releaseId !== 'string' || !validReleaseId(releaseId) ||
      typeof version !== 'string' || !version.trim() || version.length > 128 || /[\u0000-\u001f\u007f]/u.test(version) ||
      typeof tarballFile !== 'string' || !tarballFile || tarballFile.trim() !== tarballFile ||
      tarballFile.endsWith('.') || tarballFile.includes('..') || /[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(tarballFile) ||
      typeof sha256 !== 'string' || !sha256Pattern.test(sha256) ||
      typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 ||
      typeof commit !== 'string' || typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
      !files || typeof files !== 'object' || Array.isArray(files) ||
      Object.values(files).some(digest => typeof digest !== 'string')) return null
  return { schema, releaseId, version, commit, createdAt, tarballFile, sha256, sizeBytes, files: files as Record<string, string> }
}

function releaseFile(directory: string, name: string): string | null {
  const file = realpathSync(join(directory, name))
  return dirname(file) === directory ? file : null
}

function createMemoryUpdateStore(): DeviceUpdateStore {
  const records = new Map<string, DeviceUpdateRecord>()
  return {
    create(record) {
      records.set(record.updateId, record)
      if (records.size > updateHistoryLimit) {
        const oldest = records.keys().next()
        if (!oldest.done) records.delete(oldest.value)
      }
    },
    updateStatus(updateId, status, detail, updatedAt) {
      const record = records.get(updateId)
      if (!record) return false
      const next = { ...record, status, updatedAt }
      if (detail === undefined) delete next.detail
      else next.detail = detail
      records.set(updateId, next)
      return true
    },
    get: id => records.get(id) ?? null,
    list({ ownerUserId, deviceId, limit } = {}) {
      return [...records.values()].reverse()
        .filter(record => (ownerUserId === undefined || record.ownerUserId === ownerUserId) &&
          (deviceId === undefined || record.deviceId === deviceId))
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
    },
  }
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest()
}

async function verifyTarball(file: FileHandle, manifest: NodeReleaseManifest): Promise<boolean> {
  const { sizeBytes, sha256 } = manifest
  const before = await file.stat({ bigint: true })
  if (!before.isFile() || before.size !== BigInt(sizeBytes)) return false

  const hash = createHash('sha256')
  const chunk = Buffer.alloc(Math.min(64 * 1024, sizeBytes))
  for (let position = 0; position < sizeBytes;) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, sizeBytes - position), position)
    if (bytesRead === 0) return false
    hash.update(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  const after = await file.stat({ bigint: true })
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs &&
    hash.digest('hex') === sha256.toLowerCase()
}

export function createDeviceOtaService(options: DeviceOtaServiceOptions): DeviceOtaServicePort & {
  attachHttpDownloadRoute(server: Server): () => void
  handleDownloadRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>
} {
  const {
    gateway, updateStore = createMemoryUpdateStore(), eventBus, agentId, tokenTtlMs = 5 * 60_000,
    staleUpdateTimeoutMs = Math.max(tokenTtlMs, 10 * 60_000), now = Date.now,
  } = options
  const releaseDir = options.releaseDir ? resolve(options.releaseDir) : undefined
  const prefix = (options.downloadPathPrefix ?? '/ws/devices/ota').replace(/\/+$/u, '')
  if (!prefix.startsWith('/') || prefix.startsWith('//') || /[?#\\]/u.test(prefix)) throw new TypeError('Invalid OTA download path prefix')
  if (!Number.isSafeInteger(tokenTtlMs) || tokenTtlMs <= 0) throw new TypeError('Invalid OTA token TTL')
  if (!Number.isSafeInteger(staleUpdateTimeoutMs) || staleUpdateTimeoutMs <= 0) throw new TypeError('Invalid OTA stale update timeout')
  const grants = new Map<string, DownloadGrant>()

  function getLatestRelease(): NodeReleaseManifest | null {
    if (releaseDir === undefined) return null
    try {
      const directory = realpathSync(releaseDir)
      const manifestFile = releaseFile(directory, 'node-release-manifest.json')
      if (!manifestFile || !statSync(manifestFile).isFile()) return null
      const manifest = releaseManifest(JSON.parse(readFileSync(manifestFile, 'utf8')))
      if (!manifest) return null
      const tarball = releaseFile(directory, manifest.tarballFile)
      if (!tarball) return null
      const file = statSync(tarball)
      return file.isFile() && file.size === manifest.sizeBytes ? manifest : null
    } catch {
      return null
    }
  }

  async function publish(event: JarvisEventInput): Promise<void> {
    try { await eventBus?.publish(event) } catch { /* The update record remains available when event delivery fails. */ }
  }

  function reconcileStaleUpdates(at: number): void {
    for (const record of updateStore.list({ limit: updateHistoryLimit })) {
      if (terminalStatuses.has(record.status)) continue
      const timeoutMs = record.status === 'queued' ? tokenTtlMs : staleUpdateTimeoutMs
      if (at - record.updatedAt <= timeoutMs) continue

      grants.delete(record.updateId)
      if (!updateStore.updateStatus(record.updateId, 'failed', 'update_timeout', at)) continue
      void publish({
        category: 'device_alert', source: 'device_ota', severity: 'warn', title: 'Device update timed out',
        summary: `Update for ${record.deviceId} timed out during ${record.status}`,
        payload: { deviceId: record.deviceId, updateId: record.updateId, releaseId: record.releaseId,
          status: 'failed', version: record.targetVersion, detail: 'update_timeout' },
        trustDomain: 'owner', agentId, occurredAt: at,
      })
    }
  }

  function requestedRelease(req: IncomingMessage): string | undefined {
    const pathname = req.url?.split('?', 1)[0]
    const route = `${prefix}/`
    // Match the raw path so URL normalization cannot hide encoded or literal dot segments.
    if (req.method === 'GET' && pathname?.startsWith(route)) return pathname.slice(route.length)
  }

  async function serveDownload(releaseId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'no-store')
    const end = (status: number) => {
      res.statusCode = status
      res.end()
    }
    if (!validReleaseId(releaseId)) return end(400)
    const token = req.headers['x-shiloh-ota-token']
    if (typeof token !== 'string' || !sha256Pattern.test(token)) return end(401)
    const presentedHash = hashToken(token)
    const at = now()
    const match = [...grants].find(([, grant]) => grant.manifest.releaseId === releaseId && grant.expiresAt > at &&
      timingSafeEqual(grant.tokenHash, presentedHash))
    if (!match) return end(401)
    const [updateId, grant] = match
    const { manifest } = grant

    let file: FileHandle | undefined
    try {
      const tarball = releaseDir === undefined ? null : releaseFile(realpathSync(releaseDir), manifest.tarballFile)
      if (!tarball) return end(404)
      file = await open(tarball, 'r')
      if (!await verifyTarball(file, manifest)) return end(503)
      if (res.destroyed) return
      // Recheck and consume in the same synchronous step after verification.
      if (grants.get(updateId) !== grant || grant.expiresAt <= now()) return end(401)
      grant.remainingDownloads--
      if (grant.remainingDownloads === 0) grants.delete(updateId)

      res.statusCode = 200
      res.setHeader('Content-Type', 'application/gzip')
      res.setHeader('X-Shiloh-Sha256', manifest.sha256)
      res.setHeader('Content-Length', manifest.sizeBytes)
      await pipeline(file.createReadStream({ start: 0, end: manifest.sizeBytes - 1 }), res)
    } catch (error) {
      if (res.destroyed) return
      if (res.headersSent) res.destroy()
      else end(error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 404 : 503)
    } finally {
      await file?.close().catch(() => {})
    }
  }

  return {
    getLatestRelease,
    async triggerUpdate(request) {
      if (request.confirmed !== true) throw new Error('confirmation_required')
      const startedAt = now()
      reconcileStaleUpdates(startedAt)
      const manifest = getLatestRelease()
      if (!manifest) throw new Error('no_release_available')
      const ownerDevices = gateway.listConnectedDevices().filter(device => device.ownerUserId === request.ownerUserId)
      const connected = new Map(ownerDevices.map(device => [device.deviceId, device]))
      const skipped: { deviceId: string; reason: string }[] = []
      const dispatched: DeviceUpdateRecord[] = []
      const targets = request.deviceIds?.length ? [...new Set(request.deviceIds)] : request.allOutdated ? [...connected.keys()] : null
      if (!targets) throw new Error('no_target_devices')

      const at = request.now ?? startedAt
      for (const [id, grant] of grants) {
        if (grant.expiresAt <= startedAt) grants.delete(id)
      }
      for (const deviceId of targets) {
        const device = connected.get(deviceId)
        if (!device) {
          skipped.push({ deviceId, reason: 'offline_or_not_found' })
          continue
        }
        if (request.allOutdated && device.version === manifest.version) {
          skipped.push({ deviceId, reason: 'already_up_to_date' })
          continue
        }

        const updateId = randomUUID()
        const otaToken = randomBytes(32).toString('hex')
        const record: DeviceUpdateRecord = {
          updateId, deviceId, ownerUserId: request.ownerUserId, releaseId: manifest.releaseId,
          fromVersion: device.version, targetVersion: manifest.version, status: 'queued', createdAt: at, updatedAt: at,
        }
        updateStore.create(record)
        grants.set(updateId, { deviceId, manifest, tokenHash: hashToken(otaToken), expiresAt: now() + tokenTtlMs, remainingDownloads: 2 })

        let delivered = false
        try {
          if (gateway.listConnectedDevices().some(current => current.deviceId === deviceId && current.ownerUserId === request.ownerUserId)) {
            delivered = await gateway.sendToDevice?.(deviceId, {
              type: 'update_command', updateId, targetVersion: manifest.version, releaseId: manifest.releaseId,
              sha256: manifest.sha256, downloadPath: `${prefix}/${manifest.releaseId}`, otaToken, sizeBytes: manifest.sizeBytes,
            }) ?? false
          }
        } catch { /* A transport error is a failed dispatch. */ }
        if (delivered) dispatched.push(record)
        else {
          grants.delete(updateId)
          const latest = updateStore.get(updateId)
          if (latest && !terminalStatuses.has(latest.status)) {
            updateStore.updateStatus(updateId, 'failed', 'send_failed', Math.max(latest.updatedAt, now()))
          }
          skipped.push({ deviceId, reason: 'send_failed' })
        }
      }

      await publish({
        category: 'device_alert', source: 'device_ota', severity: 'info', title: 'Device updates dispatched',
        summary: `Dispatched ${dispatched.length} device updates for ${manifest.version}. Skipped ${skipped.length} devices.`,
        payload: { releaseId: manifest.releaseId, targetVersion: manifest.version, dispatched: dispatched.length, skipped: skipped.length },
        trustDomain: 'owner', agentId, occurredAt: at,
      })
      return { releaseId: manifest.releaseId, targetVersion: manifest.version, dispatched, skipped }
    },
    handleUpdateStatus(deviceId, status) {
      const receivedAt = now()
      reconcileStaleUpdates(receivedAt)
      const record = updateStore.get(status.updateId)
      if (!record || record.deviceId !== deviceId) return
      const terminal = terminalStatuses.has(status.phase)
      if (terminal) grants.delete(status.updateId)
      if (terminalStatuses.has(record.status)) return
      const at = Math.max(record.updatedAt, receivedAt)
      if (!updateStore.updateStatus(status.updateId, status.phase, status.detail, at) || !terminal) return
      void publish({
        category: 'device_alert', source: 'device_ota', severity: status.phase === 'succeeded' ? 'info' : 'warn',
        title: 'Device update finished', summary: `Update for ${deviceId}: ${status.phase}`,
        payload: { deviceId, updateId: status.updateId, releaseId: record.releaseId, status: status.phase, version: status.version },
        trustDomain: 'owner', agentId, occurredAt: at,
      })
    },
    listUpdates(options) {
      reconcileStaleUpdates(now())
      return updateStore.list(options)
    },
    async handleDownloadRequest(req, res) {
      const releaseId = requestedRelease(req)
      if (releaseId === undefined) return false
      await serveDownload(releaseId, req, res)
      return true
    },
    attachHttpDownloadRoute(server) {
      const previousEmit = server.emit
      const hadOwnEmit = Object.hasOwn(server, 'emit')
      let attached = true
      // Intercept the request event before EventEmitter invokes the HTTP listeners.
      function emit(this: Server, event: string | symbol, ...args: unknown[]): boolean {
        if (attached && event === 'request') {
          const [req, res] = args as [IncomingMessage, ServerResponse]
          const releaseId = requestedRelease(req)
          if (releaseId !== undefined) {
            void serveDownload(releaseId, req, res).catch(() => res.destroy())
            return true
          }
        }
        return Reflect.apply(previousEmit, this, [event, ...args])
      }
      server.emit = emit
      return () => {
        attached = false
        if (server.emit === emit) {
          if (hadOwnEmit) server.emit = previousEmit
          else Reflect.deleteProperty(server, 'emit')
        }
      }
    },
  }
}
