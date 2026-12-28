import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { DeviceGatewayFrame } from '../../../../plugin-sdk/contracts/deviceGateway.js'

type UpdateCommand = Extract<DeviceGatewayFrame, { type: 'update_command' }>
type UpdateStatus = Omit<Extract<DeviceGatewayFrame, { type: 'update_status' }>, 'type'>
type UpdateResult =
  | { ok: true; releaseDir: string }
  | { ok: false; phase: 'failed' | 'rolled_back'; detail: string }

export interface DeviceAutoUpdaterOptions {
  readonly installRoot: string
  readonly hubBaseUrl: string
  readonly currentVersion: string
  readonly entrypoint?: string
  readonly fetch?: typeof fetch
  readonly extractTarball?: (tarballPath: string, destDir: string) => Promise<void>
  readonly verifyRelease?: (releaseDir: string, entrypoint?: string) => Promise<boolean>
  readonly onStatus?: (status: UpdateStatus) => void | Promise<void>
  readonly onRestartRequested?: (nextReleaseDir: string) => void | Promise<void>
  readonly maxTarballBytes?: number
  readonly now?: () => number
}

const execFileAsync = promisify(execFile)
const defaultEntrypoint = 'scripts/run-server-ops-node.mjs'

export function deriveHubHttpBaseUrl(wsUrl: string): string {
  const url = new URL(wsUrl)
  if (!/^wss?:\/\//iu.test(wsUrl) || url.username || url.password || url.hash) {
    throw new TypeError('Invalid Hub WebSocket URL')
  }
  url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:'
  return url.origin
}

function isSafeReleasePath(name: string): boolean {
  return name.length > 0 && !name.startsWith('/') && !/[\\:\u0000-\u001f\u007f]/u.test(name) &&
    name.split('/').every(part => part !== '..' && (part === '.' || !/[. ]$/u.test(part)))
}

async function extractTarball(tarball: string, destDir: string): Promise<void> {
  const options = { shell: false as const, maxBuffer: 8 * 1024 * 1024, timeout: 60_000, killSignal: 'SIGKILL' as const }
  const { stdout: entries, stderr } = await execFileAsync('tar', ['-tzf', tarball], options)
  if (/removing leading/iu.test(stderr)) throw new Error('Unsafe path in release archive')
  for (const name of entries.split(/\r?\n/u).filter(Boolean)) {
    if (!isSafeReleasePath(name)) throw new Error('Unsafe path in release archive')
  }
  // Link targets and special files are outside the release format.
  const { stdout: details } = await execFileAsync('tar', ['-tvzf', tarball], options)
  if (details.split(/\r?\n/u).some(line => line && !/^[-d]/u.test(line))) {
    throw new Error('Unsupported entry type in release archive')
  }
  await execFileAsync('tar', ['-xzf', tarball, '-C', destDir], options)
}

async function importModuleCleanly(modulePath: string, args: readonly string[] = []): Promise<void> {
  const moduleUrl = pathToFileURL(modulePath).href
  await execFileAsync(process.execPath, [
    '--input-type=module', '-e', 'await import(process.argv[1])', moduleUrl, ...args,
  ], { shell: false, timeout: 15_000, killSignal: 'SIGKILL' })
}

export async function verifyRelease(releaseDir: string, entrypoint = path.join(releaseDir, defaultEntrypoint)): Promise<boolean> {
  try {
    const pkg: unknown = JSON.parse(await readFile(path.join(releaseDir, 'package.json'), 'utf8'))
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return false
    await execFileAsync(process.execPath, [entrypoint, '--help'], { shell: false, timeout: 15_000, killSignal: 'SIGKILL' })
    await importModuleCleanly(entrypoint, ['--help'])
    const companion = path.join(releaseDir, 'dist/backend/modules/devices/infrastructure/pcCompanionServer.js')
    try {
      await readFile(companion)
      await importModuleCleanly(companion)
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    }
    return true
  } catch {
    return false
  }
}

async function downloadTarball(response: Response, tarball: string, maxBytes: number) {
  const body = response.body
  try {
    if (!response.ok || !body) throw new Error(`Release download failed with HTTP ${response.status}`)
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error('Tarball exceeds the download size limit')

    const reader = body.getReader()
    const hash = createHash('sha256')
    let sizeBytes = 0
    try {
      const output = await open(tarball, 'wx', 0o600)
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          sizeBytes += value.byteLength
          if (sizeBytes > maxBytes) throw new Error('Tarball exceeds the download size limit')
          hash.update(value)
          await output.writeFile(value)
        }
      } finally {
        await output.close()
      }
      return { sizeBytes, sha256: hash.digest('hex') }
    } finally {
      reader.releaseLock()
    }
  } catch (error) {
    await body?.cancel().catch(() => {})
    throw error
  }
}

async function readIfPresent(read: () => Promise<string>): Promise<string | undefined> {
  try { return await read() } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

export function createDeviceAutoUpdater(options: DeviceAutoUpdaterOptions) {
  const { entrypoint = defaultEntrypoint } = options
  if (typeof entrypoint !== 'string' || !isSafeReleasePath(entrypoint)) throw new TypeError('Invalid OTA entrypoint')
  const installRoot = path.resolve(options.installRoot)
  const releasesDir = path.join(installRoot, 'releases')
  const currentPath = path.join(installRoot, 'current')
  const pointerPath = path.join(installRoot, '.current-release')
  const pendingPath = path.join(installRoot, '.pending-ota.json')
  const hub = new URL(options.hubBaseUrl)
  if ((hub.protocol !== 'http:' && hub.protocol !== 'https:') || hub.username || hub.password || hub.search || hub.hash) {
    throw new TypeError('Invalid Hub HTTP base URL')
  }
  const hubBaseUrl = hub.href.replace(/\/+$/u, '')
  const fetchRelease = options.fetch ?? fetch
  const extract = options.extractTarball ?? extractTarball
  const verify = options.verifyRelease ?? verifyRelease
  const now = options.now ?? Date.now
  const maxBytes = options.maxTarballBytes ?? 50 * 1024 * 1024
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('Invalid tarball size limit')
  let updating = false
  let currentVersion = options.currentVersion

  async function activateRelease(releaseDir: string, staging: string) {
    async function replaceLink(target: string, name: string) {
      const temporary = path.join(staging, name)
      await symlink(target, temporary, 'dir')
      await rename(temporary, currentPath)
    }

    async function replacePointer(contents: string, name: string) {
      const temporary = path.join(staging, name)
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 })
      await rename(temporary, pointerPath)
    }

    const previousPointer = await readIfPresent(() => readFile(pointerPath, 'utf8'))
    // Windows can reject renaming over a directory symlink even when Developer Mode allows its creation.
    if (previousPointer === undefined && process.platform !== 'win32') {
      const previousLink = await readIfPresent(() => readlink(currentPath))
      await replaceLink(releaseDir, 'next-link')
      return {
        verifyPath: async () => currentPath,
        previousReleaseDir: previousLink === undefined ? undefined : path.resolve(installRoot, previousLink),
        restore: () => previousLink === undefined ? unlink(currentPath) : replaceLink(previousLink, 'previous-link'),
      }
    }

    let previousReleaseDir = previousPointer === undefined ? undefined : path.resolve(installRoot, previousPointer.trim())
    if (previousPointer === undefined && (await stat(currentPath).catch(() => null))?.isDirectory()) {
      previousReleaseDir = await realpath(currentPath).catch(() => undefined)
    }
    await replacePointer(`${releaseDir}\n`, 'next-pointer')
    return {
      verifyPath: async () => path.resolve(installRoot, (await readFile(pointerPath, 'utf8')).replace(/\r?\n$/u, '')),
      previousReleaseDir,
      restore: () => previousPointer === undefined ? unlink(pointerPath) : replacePointer(previousPointer, 'previous-pointer'),
    }
  }

  async function writePendingReceipt(receipt: Record<string, unknown>): Promise<void> {
    const temporary = path.join(installRoot, `.pending-ota.${process.pid}.tmp`)
    await writeFile(temporary, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 })
    try { await rename(temporary, pendingPath) }
    catch (error) {
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  async function applyUpdate(command: UpdateCommand): Promise<UpdateResult> {
    if (updating) return { ok: false, phase: 'failed', detail: 'An update is already in progress' }
    updating = true
    let staging: string | undefined
    let newRelease: string | undefined
    let restore: (() => Promise<void>) | undefined
    let applying = false
    let pendingWritten = false

    async function cleanStaging(): Promise<void> {
      if (!staging) return
      await rm(staging, { recursive: true, force: true })
      staging = undefined
    }

    async function emit(phase: UpdateStatus['phase'], version = command.targetVersion, detail?: string): Promise<void> {
      try {
        await options.onStatus?.({ updateId: command.updateId, phase, version, ts: now(), ...(detail === undefined ? {} : { detail }) })
      } catch { /* Status delivery cannot interrupt activation or rollback. */ }
    }

    try {
      await emit('downloading')
      if (typeof command.downloadPath !== 'string' || !command.downloadPath.startsWith('/') ||
          command.downloadPath.startsWith('//') || /[\\\u0000-\u001f\u007f]/u.test(command.downloadPath)) {
        throw new Error('Invalid OTA download path')
      }
      if (typeof command.releaseId !== 'string' || !/^[a-z0-9._-]+$/iu.test(command.releaseId) || command.releaseId.endsWith('.')) {
        throw new Error('Invalid OTA release ID')
      }
      if (!Number.isSafeInteger(command.sizeBytes) || command.sizeBytes < 1 || command.sizeBytes > maxBytes) {
        throw new Error('Invalid OTA tarball size')
      }
      await mkdir(installRoot, { recursive: true })
      staging = await mkdtemp(path.join(installRoot, '.update-'))
      const tarball = path.join(staging, 'release.tar.gz')
      const response = await fetchRelease(`${hubBaseUrl}${command.downloadPath}`, {
        headers: { 'x-shiloh-ota-token': command.otaToken }, redirect: 'error', signal: AbortSignal.timeout(120_000),
      })
      const { sizeBytes, sha256 } = await downloadTarball(response, tarball, maxBytes)
      await emit('verifying')
      if (sizeBytes !== command.sizeBytes) throw new Error('OTA tarball size mismatch')
      if (typeof command.sha256 !== 'string' || sha256 !== command.sha256.toLowerCase()) {
        throw new Error('OTA tarball SHA-256 mismatch')
      }

      applying = true
      await emit('applying')
      const releaseDir = path.join(releasesDir, command.releaseId)
      await mkdir(releasesDir, { recursive: true })
      await mkdir(releaseDir)
      newRelease = releaseDir
      await extract(tarball, releaseDir)
      if (!await verify(releaseDir, path.join(releaseDir, entrypoint))) {
        throw new Error('Staged release verification failed')
      }

      const activation = await activateRelease(releaseDir, staging)
      restore = activation.restore
      const activePath = await activation.verifyPath()
      if (!await verify(activePath, path.join(activePath, entrypoint))) {
        throw new Error('Active release verification failed')
      }

      await emit('restarting')
      if (options.onRestartRequested) {
        await writePendingReceipt({
          updateId: command.updateId,
          releaseId: command.releaseId,
          targetVersion: command.targetVersion,
          previousReleaseDir: activation.previousReleaseDir ?? null,
          activatedAt: now(),
        })
        pendingWritten = true
        await options.onRestartRequested(releaseDir)
      }
      else await emit('succeeded')
      currentVersion = command.targetVersion
      return { ok: true, releaseDir }
    } catch (error) {
      let detail = errorDetail(error)
      let phase: 'failed' | 'rolled_back' = applying ? 'rolled_back' : 'failed'
      try {
        if (pendingWritten) await rm(pendingPath, { force: true })
        await restore?.()
        if (newRelease) await rm(newRelease, { recursive: true, force: true })
      } catch (rollbackError) {
        phase = 'failed'
        detail = `${detail}. Rollback failed: ${errorDetail(rollbackError)}`
      }
      await cleanStaging().catch(cleanupError => { detail = `${detail}. Update cleanup failed: ${errorDetail(cleanupError)}` })
      await emit(phase, currentVersion, detail)
      return { ok: false, phase, detail }
    } finally {
      await cleanStaging().catch(() => {})
      updating = false
    }
  }

  return { applyUpdate }
}
