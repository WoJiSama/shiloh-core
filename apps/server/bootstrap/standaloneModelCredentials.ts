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
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey(binding.directory, true), iv)
  cipher.setAAD(context(binding))
  const encrypted = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url')
}

export function openModelKey(binding: Binding, sealed: unknown, required: boolean): string {
  if (typeof sealed !== 'string' || !/^[A-Za-z0-9_-]{39,10960}$/u.test(sealed)) throw new Error('模型凭据格式无效')
  try {
    const data = Buffer.from(sealed, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', masterKey(binding.directory, false), data.subarray(0, 12))
    decipher.setAAD(context(binding))
    decipher.setAuthTag(data.subarray(12, 28))
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
  } catch {
    if (!required) return ''
    throw new Error('无法读取模型凭据，请检查实例数据目录中的模型密钥文件及渠道地址')
  }
}
