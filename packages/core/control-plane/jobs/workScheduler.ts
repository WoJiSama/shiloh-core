/** Lower numbers run first. Round-robin by admission time among available slots. */
export const priorities = { interactive: 0, explicit: 1, due: 2, briefing: 3, background: 4 } as const
type Slot = { agentId: string; deviceId: string; profileId: string }
type Ticket = Slot & { signal: AbortSignal; priority: number; run(): Promise<void>; dropped(): void }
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
        !Number.isInteger(ticket.priority) || ticket.priority < 0 || ticket.priority > 4) return false
    this.queue.push(ticket)
    this.queue.sort((a,b) => a.priority - b.priority)
    queueMicrotask(() => this.pump())
    return true
  }
  private available(ticket: Ticket) {
    return this.running.size < this.limits.global && (['agentId','deviceId','profileId'] as const).every(key =>
      [...this.running].filter(row => row[key] === ticket[key]).length < this.limits[key])
  }
  private pump() {
    for (const row of [...this.queue]) {
      if (this.closed || row.signal.aborted) {
        this.queue.splice(this.queue.indexOf(row),1)
        row.dropped()
      } else if (this.available(row)) {
        this.running.add(row)
        this.queue.splice(this.queue.indexOf(row),1)
        void Promise.resolve().then(() => row.run()).catch(() => row.dropped()).finally(() => {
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
