import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs, { constants as flags } from 'node:fs'
import path from 'node:path'
import { validateSshTarget, type SshTarget } from './pinnedSsh.js'

const invalid = (): never => { throw new Error('SSH credential storage unavailable') }
const limit = 48 * 1024
const verify = (name: string, directory = false) => {
  const info = fs.lstatSync(name, { bigint: true })
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n || info.size > BigInt(limit)) invalid()
  if (process.platform !== 'win32' && (info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n))) invalid()
  if (fs.realpathSync.native(name) !== name) invalid()
  return info
}
function open(name:string, write = false) {
  const expected = verify(name)
  const fd = fs.openSync(name, (write ? flags.O_RDWR : flags.O_RDONLY) | (flags.O_NOFOLLOW ?? 0))
  try {
    const actual = fs.fstatSync(fd,{bigint:true})
    if (expected.dev !== actual.dev || expected.ino !== actual.ino || expected.size !== actual.size || actual.nlink !== 1n) invalid()
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}
function read(name:string) {
  const fd = open(name)
  try { return fs.readFileSync(fd) } finally { fs.closeSync(fd) }
}

/** Sealed records live outside the SQLite WAL and all Core recovery allowlists.
 * The root wrapping key is supplied as a private, independently managed 32-byte file.
 * Never memoize a cipher, decrypted target or SSH key. */
export function sshVault(dataDir:string, keyFile:string|undefined, partition?:string) {
  if (partition !== undefined && !/^[a-f0-9]{64}$/u.test(partition)) return invalid()
  const root = path.join(fs.realpathSync.native(dataDir),partition ? 'ssh-private-v1-' + partition : 'ssh-private-v1')
  function ensure() {
    if (!fs.existsSync(root)) fs.mkdirSync(root,{mode:0o700})
    verify(root,true)
  }
  function syncDirectory() {
    if (process.platform === 'win32') return
    const fd = fs.openSync(root, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  function file(deviceId:string) {
    if (!/^ssh-[a-f0-9-]{36}$/.test(deviceId)) invalid()
    ensure()
    return path.join(root,deviceId+'.sealed')
  }
  function master() {
    if (!keyFile || !path.isAbsolute(keyFile) || path.resolve(keyFile)!==keyFile ||
        !path.relative(dataDir,keyFile).startsWith('..'+path.sep)) return invalid()
    const value = read(keyFile)
    if (value.length !== 32) { value.fill(0); return invalid() }
    return value
  }
  function erase(id:string) {
    const name = file(id)
    let fd
    try { fd = open(name,true) } catch (e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return; throw e }
    try {
      fs.writeFileSync(fd,Buffer.alloc(fs.fstatSync(fd).size))
      fs.fsyncSync(fd)
      const actual=fs.fstatSync(fd,{bigint:true}), expected=verify(name)
      if (actual.ino!==expected.ino || actual.dev!==expected.dev) invalid()
    } finally { fs.closeSync(fd) }
    fs.unlinkSync(name)
    syncDirectory()
  }
  return {
    ready() {
      try { master().fill(0); return true } catch { return false }
    },
    store(deviceId:string,binding:string,target:SshTarget,identity:Buffer) {
      const name=file(deviceId), key=master(), nonce=randomBytes(12)
      try {
        const cipher=createCipheriv('aes-256-gcm',key,nonce)
        cipher.setAAD(Buffer.from(binding))
        const ciphertext=Buffer.concat([nonce,cipher.update(JSON.stringify(target)+'\n'),cipher.update(identity),cipher.final(),cipher.getAuthTag()])
        if (ciphertext.length>limit) invalid()
        const fd=fs.openSync(name,'wx',0o600)
        try { fs.writeFileSync(fd,ciphertext); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
        syncDirectory()
      } finally { key.fill(0) }
    },
    async use<T>(deviceId:string,binding:string,run:(target:SshTarget,identity:Buffer)=>Promise<T>) {
      const data=read(file(deviceId)),key=master()
      let plain:Buffer|undefined
      try {
        const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12))
        decipher.setAAD(Buffer.from(binding))
        decipher.setAuthTag(data.subarray(-16))
        plain=decipher.update(data.subarray(12,-16))
        decipher.final()
        key.fill(0)
        const at=plain.indexOf(10)
        if (at<=0 || at===plain.length-1) return invalid()
        const target=validateSshTarget(JSON.parse(plain.toString('utf8',0,at)))
        return await run(target,plain.subarray(at+1))
      } finally { plain?.fill(0); key.fill(0) }
    },
    erase,
  }
}
