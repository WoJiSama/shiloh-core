import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { isAbsolute, join, normalize, resolve } from 'node:path'

const releaseFailure = 'Headless release unavailable'
const artifactLimit = 2 * 1024 * 1024
const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex')

function readReleaseFile(directory: string, name: string, limit: number): Buffer {
  const path = join(directory, name)
  const info = lstatSync(path)
  if (!info.isFile() || info.size === 0 || info.size > limit) throw new Error(releaseFailure)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.dev !== info.dev || file.ino !== info.ino || file.size !== info.size) {
      throw new Error(releaseFailure)
    }
    const buffer = Buffer.alloc(file.size + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (!count) break
      length += count
    }
    if (length !== file.size) throw new Error(releaseFailure)
    return buffer.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

function decodeBase64(value: string, length: number): Buffer {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== length || bytes.toString('base64') !== value) throw new Error(releaseFailure)
  return bytes
}

/** Read and authenticate a locally staged, fully pinned headless release. */
export function loadHeadlessRelease(env: Readonly<Record<string, string | undefined>>): { artifact: Buffer; sha256: string } {
  try {
    const {
      SHILOH_HEADLESS_RELEASE_DIR: directory,
      SHILOH_HEADLESS_RELEASE_PUBLIC_KEY: key,
      SHILOH_HEADLESS_RELEASE_SOURCE: source,
      SHILOH_HEADLESS_RELEASE_COMMIT: commit,
      SHILOH_HEADLESS_RELEASE_VERSION: version,
    } = env
    if (!directory || !isAbsolute(directory) || directory.startsWith('//') || directory.startsWith('\\\\') ||
        normalize(directory) !== directory || resolve(directory) !== directory ||
        realpathSync.native(directory) !== directory || !lstatSync(directory).isDirectory() ||
        !key || !source || !/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+(?![\s\S])/u.test(source) ||
        !commit || !/^[a-f0-9]{40}(?![\s\S])/u.test(commit) ||
        !version || !/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?![\s\S])/u.test(version)) {
      throw new Error(releaseFailure)
    }
    const publicKey = createPublicKey({
      key: Buffer.concat([spkiPrefix, decodeBase64(key, 32)]), format: 'der', type: 'spki',
    })
    const manifest = readReleaseFile(directory, 'manifest.json', 4096)
    const signature = decodeBase64(readReleaseFile(directory, 'manifest.sig', 88).toString('utf8'), 64)
    if (!verify(null, manifest, publicKey, signature)) throw new Error(releaseFailure)
    const { size, sha256 } = JSON.parse(manifest.toString('utf8'))
    const expected = { format: 1, channel: 'headless-daemon', platform: 'linux', artifact: 'headless.mjs', version, source, commit, size, sha256 }
    if (!Number.isSafeInteger(size) || size <= 0 || size > artifactLimit ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/u.test(sha256) ||
        !manifest.equals(Buffer.from(JSON.stringify(expected)))) {
      throw new Error(releaseFailure)
    }

    const artifact = readReleaseFile(directory, 'headless.mjs', size)
    if (artifact.length !== size || createHash('sha256').update(artifact).digest('hex') !== sha256) {
      throw new Error(releaseFailure)
    }
    return { artifact, sha256 }
  } catch {
    throw new Error(releaseFailure)
  }
}
