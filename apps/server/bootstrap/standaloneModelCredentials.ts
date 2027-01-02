import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Only the encrypted value travels with the versioned host configuration.
// Keep the independent master key in the instance's private data directory.
function masterKey(directory: string, create: boolean) {
  const file = path.join(directory, '.shiloh-model-key')
  if (create && !fs.existsSync(file)) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, randomBytes(32))
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    if (process.platform !== 'win32') {
      const dir = fs.openSync(directory, 'r')
      try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
    }
  }
  const before = fs.lstatSync(file)
  if (!before.isFile()) throw new Error('模型密钥文件无效')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fs.fstatSync(fd)
    if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() || stat.nlink !== 1 || stat.size !== 32 ||
        process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) throw new Error('模型密钥文件无效')
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

export function modelDataDir(hostFile: string, instance: string, dataDir: unknown) {
  return path.resolve(path.dirname(hostFile), typeof dataDir === 'string' && dataDir ? dataDir : 'data/' + instance)
}

interface Binding { directory: string; instance: string; slot: string; baseUrl: string }
function context(binding: Binding) {
  return Buffer.from(JSON.stringify(['shiloh-model-v1', binding.instance, binding.slot, binding.baseUrl]))
}

export function sealModelKey(binding: Binding, key: string): string {
  return seal(binding.directory, context(binding), key)
}

function seal(directory: string, aad: Buffer, key: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey(directory, true), iv)
  cipher.setAAD(aad)
  const encrypted = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')
}

function unseal(directory: string, aad: Buffer, sealed: string) {
  const data = Buffer.from(sealed, 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', masterKey(directory, false), data.subarray(0, 12))
  decipher.setAAD(aad)
  decipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
}

export function openModelKey(binding: Binding, sealed: unknown, required: boolean): string {
  if (typeof sealed !== 'string' || !/^[A-Za-z0-9_-]{39,10960}$/u.test(sealed)) throw new Error('模型凭据格式无效')
  try {
    return unseal(binding.directory, context(binding), sealed)
  } catch {
    if (!required) return ''
    throw new Error('无法读取模型凭据，请检查实例数据目录中的模型密钥文件及渠道地址')
  }
}

interface PrivateBinding {
  directory: string
  instance: string
  tenantId: string
  ownerUserId: string
  channelId: string
  baseUrl: string
}

function privateContext(binding: PrivateBinding) {
  return Buffer.from(JSON.stringify([
    'shiloh-private-model-v1', binding.instance, binding.tenantId, binding.ownerUserId, binding.channelId, binding.baseUrl,
  ]))
}

export function sealPrivateModelKey(binding: PrivateBinding, key: string) {
  return 'v1.' + seal(binding.directory, privateContext(binding), key)
}

export function openPrivateModelKey(binding: PrivateBinding, sealed: unknown): string | undefined {
  if (typeof sealed !== 'string' || !/^v1\.[A-Za-z0-9_-]{39,10960}$/u.test(sealed)) return
  try { return unseal(binding.directory, privateContext(binding), sealed.slice(3)) } catch { return }
}

interface SharedBinding extends PrivateBinding { slot: string }

function sharedContext(binding: SharedBinding) {
  return Buffer.from(JSON.stringify([
    'shiloh-shared-model-v1', binding.instance, binding.tenantId, binding.ownerUserId, binding.channelId, binding.slot, binding.baseUrl,
  ]))
}

export function sealSharedModelKey(binding: SharedBinding, key: string) {
  return 'v1.' + seal(binding.directory, sharedContext(binding), key)
}

export function openSharedModelKey(binding: SharedBinding, sealed: unknown): string | undefined {
  if (typeof sealed !== 'string' || !/^v1\.[A-Za-z0-9_-]{39,10960}$/u.test(sealed)) return
  try { return unseal(binding.directory, sharedContext(binding), sealed.slice(3)) } catch { return }
}
