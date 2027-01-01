import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, realpath, rm, statfs, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { posix } from 'node:path'

export type SshEndpoint = { host: string; port: number; user: string; hostKey: string; fingerprint: string }
export type SshTarget = SshEndpoint & { jump?: SshEndpoint }
export type SshOperation =
  | { kind: 'status' | 'repo_diff' | 'exec' }
  | { kind: 'sftp_file_read'; path: string }
  | { kind: 'sftp_file_write'; path: string; content: string }
  | { kind: 'install'; artifact: Buffer; sha256: string; bundle: string }

type SshResult = { status: 'succeeded' | 'failed' | 'unknown'; output?: string }
export type SshTransport = (target: SshTarget, key: Buffer, op: SshOperation, signal: AbortSignal) => Promise<SshResult>

const endpointFields = ['host', 'port', 'user', 'hostKey', 'fingerprint']
const invalid = () => new Error('Invalid pinned SSH endpoint')

function endpoint(input: unknown, allowJump: boolean): SshEndpoint & { jump?: SshEndpoint } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  if (![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw invalid()
  const fields = Object.getOwnPropertyDescriptors(input)
  const allowed = allowJump ? [...endpointFields, 'jump'] : endpointFields
  if (Reflect.ownKeys(fields).some(key => typeof key !== 'string' || !allowed.includes(key) || !('value' in fields[key]!))) throw invalid()
  const { host, port, user, hostKey, fingerprint, jump } = Object.fromEntries(
    Object.entries(fields).map(([name, descriptor]) => [name, descriptor.value as unknown]),
  )
  if (typeof host !== 'string' || host.length > 253 || !(isIP(host) ||
    host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?![\s\S])/i.test(label))) || host.includes('%') ||
    typeof user !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}(?![\s\S])/.test(user) || user === 'root' ||
    typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
    typeof hostKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey) ||
    typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw invalid()
  const blob = Buffer.from(hostKey.slice(12), 'base64')
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.toString('utf8', 4, 15) !== 'ssh-ed25519' ||
    blob.readUInt32BE(15) !== 32 || 'ssh-ed25519 ' + blob.toString('base64') !== hostKey ||
    'SHA256:' + createHash('sha256').update(blob).digest('base64').slice(0, -1) !== fingerprint) throw invalid()
  const result = { host: host.toLowerCase(), port, user, hostKey, fingerprint }
  return fields.jump ? { ...result, jump: endpoint(jump, false) } : result
}

export function validateSshTarget(input: unknown): SshTarget {
  return endpoint(input, true)
}

const maxText = 8192
const maxArtifact = 8 * 1024 * 1024
const fixedCommands = {
  status: 'exec /usr/bin/uptime',
  exec: '/usr/bin/uname -sr && exec /usr/bin/uptime',
  repo_diff: 'cd "$HOME/shiloh-workspace" && exec /usr/bin/git --no-pager -c core.fsmonitor=false diff --cached --stat --no-ext-diff --no-textconv --',
}

function workspacePath(path: string): string[] {
  if (typeof path !== 'string' || path.length > 240) throw new Error('Invalid workspace path')
  const components = path.split('/')
  if (components.length > 12 || !components.every(part => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(?![\s\S])/.test(part))) {
    throw new Error('Invalid workspace path')
  }
  return components
}

const installScript = String.raw`
import hashlib, json, os, re, stat, subprocess, sys
os.umask(0o077)
quiet = dict(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
systemctl = ["/usr/bin/systemctl", "--user"]
stdin = sys.stdin.buffer
header = json.loads(stdin.readline(256))
length, digest = header
assert 0 < length <= 8 * 1024 * 1024 and re.fullmatch(r"[0-9a-f]{64}", digest)
artifact = stdin.read(length)
bundle = stdin.read(4097)
assert len(artifact) == length and hashlib.sha256(artifact).hexdigest() == digest
assert re.fullmatch(rb"[A-Za-z0-9_-]{1,4095}\n", bundle)

home = os.environ["HOME"]
uid = os.getuid()
assert uid != 0 and re.fullmatch(r"/[A-Za-z0-9_./-]+", home) and os.path.realpath(home) == home
def directory(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent)
        except FileExistsError:
            pass
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    info = os.fstat(fd)
    assert info.st_uid == uid and (info.st_mode & 0o022) == 0
    return fd

def new_file(parent, name, data, mode):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=parent)
    with os.fdopen(fd, "wb") as output:
        output.write(data)
        output.flush()
        os.fsync(output.fileno())

home_fd = directory(None, home)
unit = "shiloh-headless.service"
load = subprocess.run(systemctl + ["show", "--property=LoadState", "--value", unit],
                      check=False, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
assert load.stdout.strip() == b"not-found"
config = directory(home_fd, ".config", True)
systemd = directory(config, "systemd", True)
units = directory(systemd, "user", True)
try:
    os.stat(unit, dir_fd=units, follow_symlinks=False)
except FileNotFoundError:
    pass
else:
    raise RuntimeError("unit already exists")

os.mkdir(".shiloh-headless", mode=0o700, dir_fd=home_fd)
app = directory(home_fd, ".shiloh-headless")
os.mkdir("state", mode=0o700, dir_fd=app)
new_file(app, "host-agent.mjs", artifact, 0o400)
binary = home + "/.shiloh-headless/host-agent.mjs"
state = home + "/.shiloh-headless/state"

subprocess.run(["/usr/bin/systemd-run", "--user", "--wait", "--pipe", "--collect", "--quiet",
                "--unit=shiloh-headless-enroll", "--property=RuntimeMaxSec=35", "--property=UnsetEnvironment=NODE_OPTIONS NODE_PATH",
                "--setenv=XDG_STATE_HOME=" + state, "/usr/bin/node", binary, "--enroll-stdin", "--enroll-only"],
               input=bundle,
               check=True, timeout=35, **quiet)
unit_config = ("[Unit]\nDescription=Hespera Headless Host\n"
               "[Service]\nType=exec\nEnvironment=XDG_STATE_HOME=" + state +
               "\nExecStart=/usr/bin/node " + binary +
               "\nUnsetEnvironment=NODE_OPTIONS NODE_PATH\nRestart=on-failure\nNoNewPrivileges=true\nUMask=0077\n"
               "[Install]\nWantedBy=default.target\n")
new_file(units, unit, unit_config.encode("ascii"), 0o600)
subprocess.run(systemctl + ["daemon-reload"], check=True, timeout=10, **quiet)
subprocess.run(systemctl + ["enable", "--now", unit], check=True, timeout=10, **quiet)
`

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function prepare(op: SshOperation): { input?: Buffer; components?: string[] } {
  switch (op.kind) {
    case 'status':
    case 'exec':
    case 'repo_diff':
      return {}
    case 'sftp_file_read':
      return { components: workspacePath(op.path) }
    case 'sftp_file_write': {
      if (typeof op.content !== 'string' || op.content.includes('\0') || Buffer.byteLength(op.content) > maxText) {
        throw new Error('Invalid workspace text')
      }
      return { components: workspacePath(op.path), input: Buffer.from(op.content) }
    }
    case 'install': {
      if (!Buffer.isBuffer(op.artifact) || op.artifact.length === 0 || op.artifact.length > maxArtifact ||
        typeof op.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(op.sha256) ||
        typeof op.bundle !== 'string' || !/^[A-Za-z0-9_-]{1,4095}(?![\s\S])/.test(op.bundle)) throw new Error('Invalid install input')
      const artifact = Buffer.from(op.artifact)
      if (createHash('sha256').update(artifact).digest('hex') !== op.sha256) throw new Error('Install digest mismatch')
      const input = Buffer.concat([Buffer.from(JSON.stringify([artifact.length, op.sha256]) + '\n'), artifact, Buffer.from(op.bundle + '\n')])
      return { input }
    }
    default:
      throw new Error('Invalid SSH operation')
  }
}

function sshOptions(endpoint: SshEndpoint, alias: string, directory: string) {
  const options = [
    'BatchMode=yes', 'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'VerifyHostKeyDNS=no',
    'HostKeyAlgorithms=ssh-ed25519', 'GlobalKnownHostsFile=/dev/null',
    'UserKnownHostsFile=' + directory + '/known_hosts', 'HostKeyAlias=' + alias, 'CheckHostIP=no',
    'IdentitiesOnly=yes', 'IdentityAgent=none', 'PreferredAuthentications=publickey',
    'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'GSSAPIAuthentication=no',
    'HostbasedAuthentication=no', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes',
    'PermitLocalCommand=no', 'ControlMaster=no', 'ControlPath=none', 'ProxyUseFdpass=no',
    'CanonicalizeHostname=no', 'ConnectTimeout=10', 'ServerAliveInterval=5', 'ServerAliveCountMax=2',
  ]
  return ['-F', '/dev/null', '-T', '-e', 'none', '-i', directory + '/identity',
    '-p', String(endpoint.port), '-l', endpoint.user, ...options.flatMap(option => ['-o', option])]
}

export function pinnedSshArgs(candidate: SshTarget, directory: string, operation: SshOperation['kind']) {
  const target = validateSshTarget(candidate)
  if (!/^\/dev\/shm\/shiloh-ssh-[A-Za-z0-9]{6}(?![\s\S])/.test(directory)) throw new Error('Invalid SSH directory')
  const args = sshOptions(target, 'shiloh-target', directory)
  if (target.jump) {
    const forward = isIP(target.host) === 6 ? '[' + target.host + ']' : target.host
    const proxyArgs = [...sshOptions(target.jump, 'shiloh-jump', directory), '-W', forward + ':' + target.port, '--', target.jump.host]
    // ProxyCommand is interpreted by a local shell and expands OpenSSH % tokens first.
    args.push('-o', 'ProxyCommand=/usr/bin/ssh ' + proxyArgs.map(value => shellQuote(value.replaceAll('%', '%%'))).join(' '))
  } else {
    args.push('-o', 'ProxyCommand=none')
  }
  let command: string
  switch (operation) {
    case 'status':
    case 'exec':
    case 'repo_diff':
      command = fixedCommands[operation]
      break
    case 'install':
      command = 'exec /usr/bin/python3 -I -c ' + shellQuote(installScript)
      break
    case 'sftp_file_read':
    case 'sftp_file_write':
      args.push('-s')
      command = 'sftp'
      break
    default:
      throw new Error('Invalid SSH operation')
  }
  return [...args, '--', target.host, command]
}

async function privateDirectory() {
  const root = '/dev/shm'
  if (process.platform !== 'linux' || await realpath(root) !== root) throw new Error('Linux tmpfs required')
  const info = await lstat(root)
  if (!info.isDirectory() || info.uid !== 0 || !(info.mode & 0o1000) || (await statfs(root)).type !== 0x01021994) {
    throw new Error('Linux tmpfs required')
  }
  return mkdtemp(root + '/shiloh-ssh-')
}

function makeClient(args: string[]) {
  return spawn('/usr/bin/ssh', args, {
    detached: true, stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', SSH_ASKPASS_REQUIRE: 'never' },
  })
}

function stopClient(child: ChildProcessWithoutNullStreams) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // The detached process group may already have exited.
  }
}

const sftp = {
  init: 1, version: 2, open: 3, close: 4, read: 5, write: 6, lstat: 7, fstat: 8, realpath: 16,
  status: 101, handle: 102, data: 103, name: 104, attrs: 105,
}

function uint(value: number) {
  const data = Buffer.alloc(4)
  data.writeUInt32BE(value)
  return data
}

function sftpString(value: Buffer | string) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value)
  return Buffer.concat([uint(buffer.length), buffer])
}

class Packet {
  constructor(private data: Buffer) {}

  uint() {
    const value = this.data.readUInt32BE()
    this.data = this.data.subarray(4)
    return value
  }

  byte() {
    const value = this.data.readUInt8()
    this.data = this.data.subarray(1)
    return value
  }

  string() {
    const length = this.uint()
    if (length > this.data.length) throw new Error('Invalid SFTP packet')
    const value = this.data.subarray(0, length)
    this.data = this.data.subarray(length)
    return value
  }

  attrs() {
    const fields = this.uint()
    if (!(fields & 2) || !(fields & 4)) throw new Error('Missing SFTP owner or mode')
    const size = fields & 1 ? this.uint() * 2 ** 32 + this.uint() : undefined
    const uid = this.uint()
    this.uint()
    const mode = this.uint()
    return { size, uid, mode }
  }
}

class SftpError extends Error {
  constructor(readonly code: number) { super('SFTP request failed') }
}

class SftpSession {
  private buffered: Buffer = Buffer.alloc(0)
  private readonly chunks
  private id = 0

  constructor(private readonly client: Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout'>) {
    this.chunks = client.stdout[Symbol.asyncIterator]()
  }

  private async read(length: number) {
    while (this.buffered.length < length) {
      const chunk = await this.chunks.next()
      if (chunk.done) throw new Error('SFTP disconnected')
      if (!Buffer.isBuffer(chunk.value) || this.buffered.length + chunk.value.length > 131072) throw new Error('Invalid SFTP data')
      this.buffered = Buffer.concat([this.buffered, chunk.value])
    }
    const result = this.buffered.subarray(0, length)
    this.buffered = this.buffered.subarray(length)
    return result
  }

  private async packet(type: number, expected: number, parts: Buffer[], id?: number) {
    const data = Buffer.concat([Buffer.from([type]), ...parts])
    await new Promise<void>((resolve, reject) => this.client.stdin.write(Buffer.concat([uint(data.length), data]), error => {
      if (error) reject(new Error('SFTP disconnected'))
      else resolve()
    }))
    const size = (await this.read(4)).readUInt32BE()
    if (size === 0 || size > 65536) throw new Error('Invalid SFTP packet size')
    const response = new Packet(await this.read(size))
    const responseType = response.byte()
    if (id !== undefined && response.uint() !== id) throw new Error('Invalid SFTP request id')
    if (responseType === sftp.status) {
      const code = response.uint()
      if (code !== 0) throw new SftpError(code)
    }
    if (responseType !== expected) throw new Error('Unexpected SFTP response')
    return response
  }

  async init() {
    const response = await this.packet(sftp.init, sftp.version, [uint(3)])
    if (response.uint() !== 3) throw new Error('SFTP v3 required')
  }

  request(type: number, expected: number, ...parts: Buffer[]) {
    const id = ++this.id
    return this.packet(type, expected, [uint(id), ...parts], id)
  }

  async realpath(path: string) {
    const result = await this.request(sftp.realpath, sftp.name, sftpString(path))
    if (result.uint() !== 1) throw new Error('Invalid SFTP path response')
    return new TextDecoder('utf-8', { fatal: true }).decode(result.string())
  }

  async lstat(path: string) {
    return (await this.request(sftp.lstat, sftp.attrs, sftpString(path))).attrs()
  }
}

// The remote account must have an isolated workspace and no independent writers
// or preexisting links to files outside it. SFTP v3 cannot make a path walk atomic.
export async function runWorkspaceSftp(
  client: Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout'>,
  components: string[], input: Buffer | undefined, markMutation: () => void,
): Promise<string | undefined> {
  components = workspacePath(components.join('/'))
  const session = new SftpSession(client)
  await session.init()
  const home = await session.realpath('.')
  if (!/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+(?![\s\S])/.test(home) || posix.normalize(home) !== home) {
    throw new Error('Invalid SFTP home')
  }
  const directory = async (name: string, owner?: number) => {
    const attrs = await session.lstat(name)
    if ((attrs.mode & 0o170000) !== 0o040000 || (attrs.mode & 0o022) !== 0 ||
      (owner !== undefined && attrs.uid !== owner) || attrs.uid === 0 || (await session.realpath(name)) !== name) {
      throw new SftpError(3)
    }
    return attrs.uid
  }
  const owner = await directory(home)
  let current = home + '/shiloh-workspace'
  await directory(current, owner)
  for (const part of components.slice(0, -1)) {
    current += '/' + part
    await directory(current, owner)
  }
  const path = current + '/' + components.at(-1)
  const regular = (attrs: { mode: number; uid: number; size?: number | undefined }) => {
    if ((attrs.mode & 0o170000) !== 0o100000 || (attrs.mode & 0o022) !== 0 || attrs.uid !== owner ||
      attrs.size === undefined || attrs.size > maxText) throw new SftpError(3)
    return attrs.size
  }
  if (input === undefined) {
    regular(await session.lstat(path))
    if (await session.realpath(path) !== path) throw new SftpError(3)
  } else {
    // Only a missing path may be written, and the server enforces exclusive create.
    try {
      await session.lstat(path)
      throw new SftpError(3)
    } catch (error) {
      if (!(error instanceof SftpError) || error.code !== 2) throw error
    }
    markMutation()
  }
  const flags = input === undefined ? 1 : 2 | 8 | 32
  const opened = await session.request(sftp.open, sftp.handle, sftpString(path), uint(flags),
    input === undefined ? uint(0) : Buffer.concat([uint(4), uint(0o600)]))
  const handle = sftpString(opened.string())
  const size = regular((await session.request(sftp.fstat, sftp.attrs, handle)).attrs())
  let output: string | undefined
  if (input !== undefined) {
    if (size !== 0) throw new Error('Unexpected new file size')
    if (input.length > 0) await session.request(sftp.write, sftp.status, handle, Buffer.alloc(8), sftpString(input))
  } else {
    const chunks: Buffer[] = []
    let offset = 0
    while (offset < size) {
      const read = await session.request(sftp.read, sftp.data, handle, uint(0), uint(offset), uint(size - offset))
      const data = read.string()
      if (!data.length || data.length > size - offset) throw new Error('Invalid SFTP read size')
      chunks.push(data)
      offset += data.length
    }
    output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    if (output.includes('\0')) throw new SftpError(3)
  }
  await session.request(sftp.close, sftp.status, handle)
  return output
}

async function runCommand(child: ChildProcessWithoutNullStreams, input: Buffer | undefined, report: boolean) {
  child.stdin.end(input)
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of child.stdout) {
    if (!report) continue
    length += chunk.length
    if (length > maxText) throw new Error('SSH output limit')
    chunks.push(chunk)
  }
  return report ? Buffer.concat(chunks).toString('utf8') : undefined
}

export const pinnedSsh: SshTransport = async (candidate, key, op, signal) => {
  let directory: string | undefined
  let child: ChildProcessWithoutNullStreams | undefined
  let closed: Promise<number | null> | undefined
  let dispatched = false
  let mutated = false
  let removeAbort: (() => void) | undefined
  try {
    const target = validateSshTarget(candidate)
    const kind = op.kind
    const request = prepare(op)
    if (signal.aborted || !Buffer.isBuffer(key) || key.length < 32 || key.length > 32768 ||
      !/^-----BEGIN (?:OPENSSH PRIVATE KEY|PRIVATE KEY)-----\r?\n/.test(key.subarray(0, 64).toString('ascii'))) return { status: 'failed' }
    directory = await privateDirectory()
    const hostLines = ['shiloh-target ' + target.hostKey]
    if (target.jump) hostLines.push('shiloh-jump ' + target.jump.hostKey)
    await writeFile(directory + '/known_hosts', hostLines.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
    await writeFile(directory + '/identity', key, { mode: 0o600, flag: 'wx' })
    if (signal.aborted) return { status: 'failed' }
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(kind === 'install' ? 80000 : 25000)])
    child = makeClient(pinnedSshArgs(target, directory, kind))
    const client = child
    closed = new Promise(resolve => client.once('close', resolve))
    client.on('error', () => {})
    client.stdin.on('error', () => {})
    client.stderr.resume()
    const abort = () => stopClient(client)
    lifetime.addEventListener('abort', abort, { once: true })
    removeAbort = () => lifetime.removeEventListener('abort', abort)
    if (lifetime.aborted) abort()
    dispatched = client.pid !== undefined
    mutated = kind === 'install' && dispatched
    const output = request.components
      ? await runWorkspaceSftp(client, request.components, request.input, () => { mutated = true })
      : await runCommand(client, request.input, kind !== 'install')
    client.stdin.end()
    const exit = await closed
    if (!dispatched) return { status: 'failed' }
    if (exit === null || exit === 255 || lifetime.aborted) return { status: 'unknown' }
    if (exit !== 0) return { status: mutated ? 'unknown' : 'failed' }
    return output === undefined ? { status: 'succeeded' } : { status: 'succeeded', output }
  } catch (error) {
    const rejected = error instanceof SftpError && !mutated
    return { status: rejected || !dispatched ? 'failed' : 'unknown' }
  } finally {
    removeAbort?.()
    if (child && child.exitCode === null && child.signalCode === null) stopClient(child)
    await closed
    if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 2 })
  }
}
