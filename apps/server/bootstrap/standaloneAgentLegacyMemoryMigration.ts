import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { copyFile, mkdtemp, chmod, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@redis/client'
const failure = (detail: string): never => { throw new Error(`旧原文归档来源：${detail}`) }
function safeFile(file: string, maximum: number) {
  const absolute = path.resolve(file), root = path.parse(absolute).root
  let current = root
  for (const piece of absolute.slice(root.length).split(path.sep)) {
    current = path.join(current, piece)
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) return failure('来源材料含符号链接')
  }
  const stat = fs.statSync(absolute, { bigint: true })
  if (!stat.isFile() || stat.size > BigInt(maximum)) return failure('来源材料类型或大小无效')
  return { file: absolute, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') }
}
async function captureFile(file: string, maximum: number) {
  const snapshot = safeFile(file, maximum), digest = createHash('sha256')
  for await (const bytes of fs.createReadStream(snapshot.file)) digest.update(bytes)
  const sha256 = digest.digest('hex')
  const isCurrent = () => { try { return safeFile(file, maximum).stamp === snapshot.stamp } catch { return false } }
  if (!isCurrent()) return failure('来源材料读取期间改变')
  return { ...snapshot, sha256, isCurrent }
}
export async function withFrozenLegacyRedis<T>(rdbFile: string, expectedHash: string,
  run: (client: NonNullable<ReturnType<typeof createClient>>) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-legacy-'))), socket = path.join(directory, 's'), file = path.join(directory, 'snapshot.rdb')
  let child: ReturnType<typeof spawn> | undefined, client: ReturnType<typeof createClient> | undefined, exited: Promise<unknown> | undefined
  try {
    await chmod(directory, 0o700); await copyFile(rdbFile, file); await chmod(file, 0o600)
    if ((await captureFile(file, 512 * 1024 * 1024)).sha256 !== expectedHash) return failure('RDB读取期间改变')
    child = spawn('redis-server', ['--port', '0', '--unixsocket', socket, '--unixsocketperm', '700', '--dir', directory,
      '--dbfilename', 'snapshot.rdb', '--save', '', '--appendonly', 'no', '--daemonize', 'no', '--protected-mode', 'yes'], { stdio: 'ignore' })
    exited = once(child, 'exit').catch(() => {})
    const deadline = Date.now() + 15_000
    while (!fs.existsSync(socket)) {
      if (Date.now() >= deadline || child.exitCode !== null || child.signalCode !== null) return failure('隔离RDB快照无法打开')
      await delay(25)
    }
    client = createClient({ socket: { path: socket, reconnectStrategy: false, connectTimeout: 3000 }, disableOfflineQueue: true, commandOptions: { timeout: 3000 } })
    client.on('error', () => {}); await client.connect()
    let ready = false
    while (Date.now() < deadline) {
      try { ready = await client.ping() === 'PONG'; if (ready) break } catch { /* RDB loading still owns the same bounded deadline. */ }
      await delay(25)
    }
    if (!ready) return failure('隔离RDB快照尚未就绪')
    return await run(client)
  } finally {
    if (client?.isOpen) await client.close().catch(() => client?.destroy())
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    if (exited) await Promise.race([exited, delay(2000)])
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited }
    await rm(directory, { recursive: true, force: true })
  }
}
