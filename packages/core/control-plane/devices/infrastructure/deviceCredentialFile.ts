import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

interface DeviceCredential {
  readonly schema: 1
  readonly deviceId: string
  readonly sessionToken: string
  readonly updatedAt: number
}

function validateCredential(value: unknown): DeviceCredential {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid device credential')
  const { schema, deviceId, sessionToken, updatedAt } = value as Partial<DeviceCredential>
  if (schema !== 1 || typeof deviceId !== 'string' || !deviceId.trim() ||
      typeof sessionToken !== 'string' || !sessionToken.trim() ||
      typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new Error('Invalid device credential')
  }
  return { schema, deviceId, sessionToken, updatedAt }
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function checkCredentialPath(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink()) throw new Error('Device credential path is a symbolic link')
    if (!info.isFile()) throw new Error('Device credential path must be a regular file')
    return true
  } catch (error) {
    if (isMissingFile(error)) return false
    throw error
  }
}

export async function loadDeviceCredential(filePath: string, expectedDeviceId: string): Promise<DeviceCredential | null> {
  if (!await checkCredentialPath(filePath)) return null
  try {
    const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      if (!(await file.stat()).isFile()) throw new Error('Device credential path must be a regular file')
      // Windows does not support O_NOFOLLOW for open().
      if (!constants.O_NOFOLLOW && !await checkCredentialPath(filePath)) return null
      const contents = await file.readFile('utf8')
      let parsed: unknown
      try { parsed = JSON.parse(contents) } catch { throw new Error('Invalid device credential JSON') }
      const record = validateCredential(parsed)
      if (record.deviceId !== expectedDeviceId) throw new Error('Device credential ID mismatch')
      return record
    } finally {
      await file.close()
    }
  } catch (error) {
    if (isMissingFile(error)) return null
    throw error
  }
}

export async function saveDeviceCredential(
  filePath: string,
  { deviceId, sessionToken, updatedAt = Date.now() }: { deviceId: string; sessionToken: string; updatedAt?: number },
): Promise<void> {
  const record = validateCredential({ schema: 1, deviceId, sessionToken, updatedAt })
  const parent = dirname(filePath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await checkCredentialPath(filePath)
  const temporary = join(parent, `.credentials-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(`${JSON.stringify(record)}\n`, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await checkCredentialPath(filePath)
    await rename(temporary, filePath)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
