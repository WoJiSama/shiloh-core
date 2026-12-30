interface CacheEntry {
  tags: ReadonlySet<string>
  controller: AbortController
  promise: Promise<unknown>
  expiresAt: number
}

export class ConsoleQueryCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly invalidationListeners = new Set<(tags: readonly string[]) => void>()

  constructor(private readonly capacity = 64, private readonly ttlMs = 15_000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || !Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError('Invalid query cache limits')
    }
  }

  get<T>(key: string, tags: readonly string[], load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cached = this.entries.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      this.entries.delete(key)
      this.entries.set(key, cached)
      return cached.promise as Promise<T>
    }
    if (cached) this.entries.delete(key)
    while (this.entries.size >= this.capacity) {
      const oldest = this.entries.keys().next().value as string
      this.remove(oldest)
    }
    const controller = new AbortController()
    const entry: CacheEntry = {
      tags: new Set(tags),
      controller,
      expiresAt: Infinity,
      promise: Promise.resolve().then(() => {
        controller.signal.throwIfAborted()
        return load(controller.signal)
      }).then(
        (value) => {
          controller.signal.throwIfAborted()
          entry.expiresAt = Date.now() + this.ttlMs
          return value
        },
        (error: unknown) => {
          if (this.entries.get(key) === entry) this.entries.delete(key)
          throw error
        },
      ),
    }
    this.entries.set(key, entry)
    return entry.promise as Promise<T>
  }

  invalidate(tags: readonly string[]): void {
    if (!tags.length) return
    const invalid = new Set(tags)
    for (const [key, entry] of this.entries) {
      if ([...entry.tags].some((tag) => invalid.has(tag))) this.remove(key)
    }
    for (const listener of this.invalidationListeners) listener(tags)
  }

  subscribe(listener: (tags: readonly string[]) => void): () => void {
    this.invalidationListeners.add(listener)
    return () => { this.invalidationListeners.delete(listener) }
  }

  clear(notify=true): void {
    const tags = new Set<string>()
    for (const [key, entry] of this.entries) {
      for (const tag of entry.tags) tags.add(tag)
      this.remove(key)
    }
    if (notify && tags.size) for (const listener of this.invalidationListeners) listener([...tags])
  }

  private remove(key: string): void {
    const entry = this.entries.get(key)
    this.entries.delete(key)
    entry?.controller.abort()
  }
}

export const consoleQueries = new ConsoleQueryCache()
