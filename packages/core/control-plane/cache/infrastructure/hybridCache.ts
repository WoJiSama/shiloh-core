import { createClient } from '@redis/client'
import { randomUUID } from 'node:crypto'

export interface CacheConnection {
  open(): Promise<void>
  send<T>(args: string[]): Promise<T>
  destroy(): void
}
type State = 'local' | 'closed' | 'open' | 'half-open' | 'stopped'
interface Settings {
  namespace: string
  url?: string
  maxEntries?: number
  deadlineMs?: number
  connect?: (url: string, fault: () => void) => CacheConnection
  notify(event: 'redis_unavailable' | 'redis_recovered'): Promise<void>
  retryMs?: number
}
function connect(url: string, fault: () => void): CacheConnection {
  const client = createClient({ url, socket: { connectTimeout: 1900, reconnectStrategy: false },
    disableOfflineQueue: true, commandsQueueMaxLength: 256 })
  client.on('error', fault)
  return { async open() { await client.connect() }, send: <T>(args: string[]) => client.sendCommand<T>(args),
    destroy() { if (client.isOpen) client.destroy() } }
}

// A lease owns one fault subscription, never the transport. Share even an
// in-progress handshake; isolate test/custom transports from the default one.
type Factory = NonNullable<Settings['connect']>
interface SharedRedis {
  socket: CacheConnection
  ready: Promise<void>
  subscribers: Set<() => void>
}
const pools = new WeakMap<Factory, Map<string, SharedRedis>>()
function borrow(factory: Factory, url: string, onFault: () => void): CacheConnection {
  const pool = pools.get(factory) ?? new Map<string, SharedRedis>()
  pools.set(factory, pool)
  let entry = pool.get(url)
  if (!entry) {
    const subscribers = new Set<() => void>()
    const socket = factory(url, () => {
      for (const listener of [...subscribers]) listener()
    })
    const ready = socket.open().then(async () => {
      if (await socket.send(['PING']) !== 'PONG') throw new Error('Invalid probe')
    })
    entry = { socket, ready, subscribers }
    pool.set(url, entry)
  }
  const leased = entry
  leased.subscribers.add(onFault)
  return {
    open: () => leased.ready,
    send: <T>(args: string[]) => leased.socket.send<T>(args),
    destroy() {
      if (!leased.subscribers.delete(onFault) || leased.subscribers.size) return
      if (pool.get(url) === leased) pool.delete(url)
      leased.socket.destroy()
    },
  }
}

/** Advisory state only. No permissions, access tokens, live CLI events or primary leases. */
export class HybridCache {
  private memory = new Map<string, { value: string; expires: number }>()
  private state: State = 'local'
  private conn: CacheConnection | undefined
  private generation = 0
  private epoch = randomUUID()
  private failures = 0
  private retry: NodeJS.Timeout | undefined
  private limit: number
  private deadline: number
  private notices = Promise.resolve()
  private alertFailed = false

  constructor(private options: Settings) {
    this.limit = options.maxEntries ?? 2048
    this.deadline = options.deadlineMs ?? 2000
    if (!/^[\w.-]{1,128}$/.test(options.namespace) || !Number.isInteger(this.limit) || this.limit < 1 || this.limit > 100000 ||
      !Number.isInteger(this.deadline) || this.deadline < 1 || this.deadline > 2000) throw new Error('Invalid cache options')
  }
  status() { return { state: this.state, generation: this.generation, entries: this.memory.size, alertFailed: this.alertFailed } }
  private notice(event: 'redis_unavailable' | 'redis_recovered') {
    this.notices = this.notices.then(() => this.options.notify(event)).catch(() => { this.alertFailed = true })
  }
  private discard() {
    this.generation++
    const conn = this.conn
    this.conn = undefined
    try { conn?.destroy() } catch { /* already disconnected */ }
  }
  private fault(generation: number) {
    if (generation !== this.generation || this.state === 'stopped') return
    this.state = 'open'
    this.discard()
    if (!this.failures++) this.notice('redis_unavailable')
    clearTimeout(this.retry)
    const backoff = Math.min(60000, (this.options.retryMs ?? 1000) * 2 ** Math.min(8, this.failures - 1))
    this.retry = setTimeout(() => { void this.start() }, backoff)
    this.retry.unref()
  }
  private async bounded<T>(gen: number, work: () => Promise<T>, fallback: () => T): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis deadline')), this.deadline)
      }), work()])
      return gen === this.generation ? result : fallback()
    } catch {
      this.fault(gen)
      return fallback()
    } finally { clearTimeout(timer) }
  }
  async start() {
    if (!this.options.url || !['local','open'].includes(this.state)) return
    clearTimeout(this.retry)
    this.state = 'half-open'
    const gen = ++this.generation
    const url = this.options.url
    const ok = await this.bounded(gen, async () => {
      const c = borrow(this.options.connect ?? connect, url, () => this.fault(gen))
      this.conn = c
      await c.open()
      return true
    }, () => false)
    if (!ok || gen !== this.generation) return
    // Invalidate stale remote entries after fallback deletions. All entries also carry a bounded TTL.
    this.epoch = randomUUID()
    this.state = 'closed'
    if (this.failures) this.notice('redis_recovered')
    this.failures = 0
  }
  private prefix() { return 'shiloh:' + this.options.namespace + ':' + this.epoch + ':' }
  private key(key: string) {
    if (!/^[a-zA-Z0-9_.:/-]{1,384}$/.test(key)) throw new Error('Invalid cache key')
    return this.prefix() + key
  }
  private local(key: string) {
    const row = this.memory.get(key)
    this.memory.delete(key)
    if (!row || row.expires <= Date.now()) return null
    this.memory.set(key, row)
    return row.value
  }
  private remember(key: string, value: string, ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 86400000 || Buffer.byteLength(value) > 16384) throw new Error('Invalid cache entry')
    this.memory.delete(key)
    this.memory.set(key, { value, expires: Date.now() + ms })
    if (this.memory.size > this.limit) this.memory.delete(this.memory.keys().next().value!)
  }
  async get(key: string) {
    const full = this.key(key), c = this.conn
    const fallback = () => this.local(key)
    if (!c || this.state !== 'closed') return fallback()
    return this.bounded(this.generation, async () => await c.send<string | null>(['GET', full]) ?? fallback(), fallback)
  }
  async set(key: string, value: string, ms: number) {
    const full = this.key(key), c = this.conn
    this.remember(key, value, ms)
    if (c && this.state === 'closed') await this.bounded(this.generation,
      () => c.send(['SET',full,value,'PX',String(ms)]), () => null)
  }
  async delete(key: string) {
    const full = this.key(key), c = this.conn
    this.memory.delete(key)
    if (c && this.state === 'closed') await this.bounded(this.generation, () => c.send(['UNLINK',full]), () => null)
  }
  async invalidate(prefix: string) {
    const full = this.key(prefix), c = this.conn, gen = this.generation
    for (const k of this.memory.keys()) if (k.startsWith(prefix)) this.memory.delete(k)
    if (!c || this.state !== 'closed') return
    await this.bounded(gen, async () => {
      let cursor = '0'
      do {
        const [next, keys] = await c.send<[string,string[]]>(['SCAN',cursor,'MATCH',full+'*','COUNT','100'])
        if (gen !== this.generation) return
        if (keys.length) await c.send(['UNLINK', ...keys])
        cursor = next
      } while (cursor !== '0' && gen === this.generation)
    }, () => undefined)
  }
  /** An optimization only. Always claim the protected action in the database too. */
  async tryOnce(key: string, ttlMs: number) {
    const full = this.key(key), c = this.conn
    if (this.local(key) !== null) return false
    this.remember(key, '1', ttlMs)
    return !c || this.state !== 'closed' || this.bounded(this.generation,
      async () => await c.send(['SET',full,'1','PX',String(ttlMs),'NX']) === 'OK', () => true)
  }
  async close() {
    this.state = 'stopped'
    clearTimeout(this.retry)
    this.discard()
    this.memory.clear()
    await this.notices
  }
}
