import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { pinnedSsh, pinnedSshArgs, runWorkspaceSftp, validateSshTarget } from '../../apps/server/bootstrap/pinnedSsh.js'

function uint(...values: number[]) {
  const buffer = Buffer.alloc(4 * values.length)
  values.forEach((value, index) => buffer.writeUInt32BE(value, index * 4))
  return buffer
}

function string(value: string) {
  return Buffer.concat([uint(Buffer.byteLength(value)), Buffer.from(value)])
}

const publicKey = Buffer.concat([string('ssh-ed25519'), uint(32), Buffer.alloc(32, 1)])
const pin = {
  host: '192.0.2.1', port: 2222, user: 'shiloh',
  hostKey: 'ssh-ed25519 ' + publicKey.toString('base64'),
  fingerprint: 'SHA256:' + createHash('sha256').update(publicKey).digest('base64').slice(0, -1),
}

test('verification requires both canonical host-key pins and rejects injection fields', () => {
  assert.deepEqual(validateSshTarget({ ...pin, jump: { ...pin, host: '2001:DB8::1' } }), {
    ...pin, jump: { ...pin, host: '2001:db8::1' },
  })
  for (const invalid of [
    { ...pin, host: 'example.org\n' },
    { ...pin, host: 'host;false' },
    { ...pin, user: 'root' },
    { ...pin, user: 'shiloh\n' },
    { ...pin, port: '22' },
    { ...pin, jump: { ...pin, jump: pin } },
    { ...pin, jump: undefined },
    { ...pin, proxyCommand: 'something' },
    { ...pin, fingerprint: pin.fingerprint + '=' },
    { ...pin, fingerprint: 'SHA256:' + 'A'.repeat(43) },
    { ...pin, hostKey: pin.hostKey + ' key comment' },
  ]) assert.throws(() => validateSshTarget(invalid), /Invalid pinned SSH endpoint/)
  assert.throws(() => validateSshTarget({ ...pin, get host() { throw new Error('unexpected getter') } }),
    /Invalid pinned SSH endpoint/)
})

test('direct and jump clients require explicit host key files and disable ambient identity and forwarding', () => {
  const base = '/dev/shm/shiloh-ssh-AbCd10'
  const direct = pinnedSshArgs(pin, base, 'sftp_file_read')
  assert.deepEqual(direct.slice(-4), ['-s', '--', pin.host, 'sftp'])
  for (const option of ['StrictHostKeyChecking=yes', 'GlobalKnownHostsFile=/dev/null', 'UserKnownHostsFile=' + base + '/known_hosts',
    'HostKeyAlgorithms=ssh-ed25519', 'HostKeyAlias=shiloh-target', 'IdentityAgent=none', 'ForwardAgent=no', 'ClearAllForwardings=yes',
    'ProxyCommand=none', 'UpdateHostKeys=no', 'ControlPath=none']) assert.ok(direct.includes(option))
  assert.deepEqual(direct.slice(0, 2), ['-F', '/dev/null'])
  const jumped = pinnedSshArgs({ ...pin, host: '2001:db8::1', jump: pin }, base, 'exec')
  const proxy = jumped.find(value => value.startsWith('ProxyCommand='))
  assert.match(proxy!, /HostKeyAlias=shiloh-jump/)
  assert.match(proxy!, /StrictHostKeyChecking=yes/)
  assert.match(proxy!, /'-W' '\[2001:db8::1\]:2222'/)
  assert.match(proxy!, /IdentityAgent=none/)
  assert.throws(() => pinnedSshArgs(pin, '/tmp/plaintext', 'exec'))
  assert.equal(pinnedSshArgs(pin, base, 'exec').at(-1), '/usr/bin/uname -sr && exec /usr/bin/uptime')
  const install = pinnedSshArgs(pin, base, 'install').at(-1)!
  assert.match(install, /^exec \/usr\/bin\/python3 -I -c /)
  assert.match(install, /"--enroll-stdin", "--enroll-only"/)
  assert.match(install, /os\.O_EXCL \| os\.O_NOFOLLOW/)
  assert.match(install, /hashlib\.sha256\(artifact\)/)
  assert.match(install, /systemctl \+ \["enable", "--now", unit\]/)
})

const home = '/home/shiloh'
const workspace = home + '/shiloh-workspace'
const file = workspace + '/notes.txt'

function mockSftp(options: { malicious?: string; disconnect?: number; exists?: boolean } = {}) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const requests: number[] = []
  const send = (type: number, id: number, ...parts: Buffer[]) => {
    const response = Buffer.concat([Buffer.from([type]), uint(id), ...parts])
    stdout.write(Buffer.concat([uint(response.length), response]))
  }
  const attrs = (id: number, mode: number, size: number) => send(105, id, uint(7, 0, size, 1000, 1000, mode))
  stdin.on('data', (request: Buffer) => {
    assert.equal(request.readUInt32BE(), request.length - 4)
    const type = request.readUInt8(4)
    const id = request.readUInt32BE(5)
    requests.push(type)
    if (options.disconnect === type) return stdout.end()
    if (type === 1) return stdout.write(Buffer.concat([uint(5), Buffer.from([2]), uint(3)]))
    if (type === 16 || type === 7 || type === 3) {
      const length = request.readUInt32BE(9)
      const path = request.toString('utf8', 13, 13 + length)
      assert.ok(['.', home, workspace, file].includes(path))
      if (type === 16) return send(104, id, uint(1), string(path === '.' ? home : path))
      if (type === 7) {
        if (options.malicious === path) return attrs(id, 0o120777, 0)
        if (path === file && !options.exists) return send(101, id, uint(2))
        return attrs(id, path === file ? 0o100600 : 0o040700, path === file ? 4 : 0)
      }
      const flags = request.readUInt32BE(13 + length)
      assert.equal(flags, options.exists ? 1 : 2 | 8 | 32)
      return send(102, id, string('handle'))
    }
    if (type === 8) return attrs(id, 0o100600, options.exists ? 4 : 0)
    if (type === 5) return send(103, id, string('text'))
    if (type === 6 || type === 4) return send(101, id, uint(0))
    assert.fail('Unexpected request type ' + type)
  })
  return { stdin, stdout, requests }
}

test('SFTP reads tiny UTF-8 text and refuses symlink traversal', async () => {
  const read = mockSftp({ exists: true })
  assert.equal(await runWorkspaceSftp(read, ['notes.txt'], undefined, () => assert.fail()), 'text')
  assert.deepEqual(read.requests.slice(-4), [3, 8, 5, 4])
  for (const malicious of [home, workspace, file]) {
    const link = mockSftp({ exists: true, malicious })
    await assert.rejects(runWorkspaceSftp(link, ['notes.txt'], undefined, () => assert.fail()))
    assert.ok(!link.requests.includes(3))
  }
  const unchecked = mockSftp()
  await assert.rejects(runWorkspaceSftp(unchecked, ['..', 'notes.txt'], undefined, () => assert.fail()))
  assert.deepEqual(unchecked.requests, [])
})

test('SFTP writes only with exclusive create and marks disconnect after dispatch for reconciliation', async () => {
  const input = Buffer.from('text')
  const existing = mockSftp({ exists: true })
  await assert.rejects(runWorkspaceSftp(existing, ['notes.txt'], input, () => assert.fail()))
  assert.ok(!existing.requests.includes(3))
  const opened = mockSftp()
  let marked = 0
  assert.equal(await runWorkspaceSftp(opened, ['notes.txt'], input, () => { marked++ }), undefined)
  assert.equal(marked, 1)
  assert.deepEqual(opened.requests.slice(-4), [3, 8, 6, 4])
  const disconnect = mockSftp({ disconnect: 6 })
  await assert.rejects(runWorkspaceSftp(disconnect, ['notes.txt'], input, () => { marked++ }), /disconnected/)
  assert.equal(marked, 2)
})

test('canceled requests and invalid operations fail closed without a client', async () => {
  const controller = new AbortController()
  controller.abort()
  const key = Buffer.from('-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n')
  assert.deepEqual(await pinnedSsh(pin, key, { kind: 'exec' }, controller.signal), { status: 'failed' })
  const signal = new AbortController().signal
  assert.deepEqual(await pinnedSsh(pin, key, { kind: 'sftp_file_read', path: '../escape' }, signal), { status: 'failed' })
  assert.deepEqual(await pinnedSsh(pin, key, {
    kind: 'install', artifact: Buffer.from('not-verified'), sha256: '1'.repeat(64), bundle: 'base64url',
  }, signal), { status: 'failed' })
})
