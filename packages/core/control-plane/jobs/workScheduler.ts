import type { StreamingModelProvider } from '../../../plugin-sdk/contracts/agentKernel.js'

/** Lower numbers run first. FIFO within each priority among available slots. */
export const priorities = { interactive: 0, explicit: 1, due: 2, briefing: 3, background: 4 } as const
type Slot = { agentId: string; deviceId: string; profileId: string }
type Admission = Slot & { signal: AbortSignal; priority: number; preserveInteractive?:boolean }
type Ticket = Admission & { run(): Promise<void>; dropped(): void }
export class WorkScheduler {
  private readonly running = new Set<Ticket>()
  private readonly queue: Ticket[] = []
  private readonly drain = new Set<() => void>()
  private closed = false
  constructor(private readonly limits = { global: 8, agentId: 4, deviceId: 2, profileId: 1, pending: 128 }) {
    if (!Object.values(limits).every(v => Number.isSafeInteger(v) && v > 0)) throw new Error('Invalid work limits')
  }
  submit(ticket: Ticket) {
    if (this.closed || this.queue.length >= this.limits.pending || ticket.signal.aborted ||
        !Number.isInteger(ticket.priority) || ticket.priority < 0 || ticket.priority > 4 || (ticket.preserveInteractive && ticket.priority!==priorities.background)) return false
    this.queue.push(ticket)
    this.queue.sort((a,b) => a.priority - b.priority)
    queueMicrotask(() => this.pump())
    return true
  }
  /** The caller owns a running slot until it closes the stream or operation. */
  acquire(request: Admission): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const stop = () => {
        const index = this.queue.indexOf(ticket)
        if (index >= 0) this.queue.splice(index,1)
        ticket.dropped()
      }
      const cleanup = () => request.signal.removeEventListener('abort', stop)
      const ticket: Ticket = {
        ...request,
        dropped() {
          cleanup()
          reject(request.signal.aborted ? request.signal.reason : new Error('Work scheduler unavailable'))
        },
        async run() {
          cleanup()
          request.signal.throwIfAborted()
          await new Promise<void>(release => resolve(release))
        },
      }
      if (!this.submit(ticket)) return ticket.dropped()
      request.signal.addEventListener('abort',stop,{once:true})
    })
  }
  private available(ticket: Ticket) {
    const reserve=ticket.preserveInteractive?1:0
    return this.running.size < this.limits.global-reserve && (['agentId','deviceId','profileId'] as const).every(key =>
      [...this.running].filter(row => row[key] === ticket[key]).length < this.limits[key]-
        (key==='profileId'?0:Math.min(reserve,this.limits[key]-1)))
  }
  private pump() {
    for (const row of [...this.queue]) {
      if (!this.queue.includes(row)) continue
      if (this.closed || row.signal.aborted) {
        this.queue.splice(this.queue.indexOf(row),1)
        row.dropped()
      } else if (this.available(row)) {
        this.running.add(row)
        this.queue.splice(this.queue.indexOf(row),1)
        void Promise.resolve().then(() => {
          if (this.closed || row.signal.aborted) return row.dropped()
          return row.run()
        }).catch(() => row.dropped()).finally(() => {
          this.running.delete(row)
          this.pump()
        })
      }
    }
    if (!this.running.size && !this.queue.length) {
      for (const resolve of this.drain) resolve()
      this.drain.clear()
    }
  }
  async close() {
    this.closed = true
    this.pump()
    if (this.running.size) await new Promise<void>(resolve => this.drain.add(resolve))
  }
}

/** A single admission wraps the entire provider retry budget and all received chunks. */
export function scheduledModel(scheduler: WorkScheduler, provider: StreamingModelProvider,
    admission: Omit<Admission,'profileId'>): StreamingModelProvider {
  return {
    ...(provider.forTurn ? {
      forTurn(context?: {agentId:string;sessionId:string}) {
        return scheduledModel(scheduler, provider.forTurn!(context),
          { ...admission, agentId: context?.agentId ?? admission.agentId })
      },
    } : {}),
    async *streamCompletion(request, options) {
      const signal = options?.signal ? AbortSignal.any([options.signal,admission.signal]) : admission.signal
      const release = await scheduler.acquire({...admission, signal, profileId:'model:'+request.model})
      try {
        signal.throwIfAborted()
        if (options?.isCurrent?.() === false) throw new Error('Model request no longer current')
        await options?.ensureCurrent?.()
        signal.throwIfAborted()
        yield* provider.streamCompletion(request, { ...options, signal })
      } finally { release() }
    },
  }
}
