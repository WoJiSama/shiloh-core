import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { CliLive } from '../../../packages/core/contracts/deviceProtocolV2.js'

const MAX_RUNS = 32
const MAX_EVENTS = 32
const MAX_BYTES = 32 * 1024
const MAX_REDACTION_WINDOW = 64 * 1024
const MAX_PENDING_FRAMES = 256
const INSPECTION_DELAY_MS = 150
const RETENTION_MS = 60_000
const detectableSecret = /(?:api[_ -]?key|access[_ -]?token|authorization|password|secret|bearer\s|sk-[\w-]{8}|-----BEGIN|[\p{Cf}\x00-\x1f\x7f])/iu

type Item = Pick<CliLive,'seq'|'kind'|'text'|'progress'>
type TextGuard = ((text: string) => boolean) & { readonly maxSecretLength?: number }
type Run = {
  watchId: string; epoch: number; expiresAt: number; allows: () => boolean; next: number
  items: Item[]; bytes: number; pending: Item[]; flushAt: number; recent: string; ended: boolean; readers: number
  watchChange?: (watching: boolean, cursor: {watchId: string; epoch: number; afterSeq: number}) => void
}

export class LiveSessionBroker {
  private readonly runs = new Map<string, Run>()
  private epoch = 0

  constructor(private readonly now = Date.now, private readonly allowsText: TextGuard = () => false) {}

  prune() {
    for (const [id, run] of this.runs) {
      if (run.expiresAt <= this.now() || !run.allows()) this.runs.delete(id)
    }
  }

  open(id: string, expiresAt: number, allows: () => boolean, watchChange?: Run['watchChange']) {
    this.prune()
    if (this.runs.size >= MAX_RUNS || this.runs.has(id) || expiresAt <= this.now() || !allows()) return false
    this.runs.set(id, { watchId: randomUUID(), epoch: ++this.epoch, expiresAt, allows,
      next: 0, items: [], bytes: 0, pending: [], flushAt: 0, recent: '', ended: false, readers: 0, ...(watchChange ? {watchChange} : {}) })
    return true
  }

  private safe(text: string) {
    return !detectableSecret.test(text) && this.allowsText(text)
  }

  private flush(run: Run) {
    if (this.safe(run.recent)) for (const item of run.pending) this.append(run,item)
    run.pending = []
    run.flushAt = 0
  }

  push(id: string, frame: CliLive) {
    this.prune()
    const run = this.runs.get(id)
    if (!run || run.ended || frame.seq < run.next || Buffer.byteLength(frame.text) > 2048) return false
    run.next = frame.seq + 1
    const configured = this.allowsText.maxSecretLength ?? 8192
    // The host filter also decodes escaped text. Keep enough wire characters
    // for an escaped credential, including a partially received escape.
    const overlap = Math.max(128,configured*6)
    const combined = run.recent + frame.text
    if (overlap > MAX_REDACTION_WINDOW || frame.kind === 'gap' || !this.safe(combined) ||
        run.pending.length === MAX_PENDING_FRAMES) {
      run.pending = []
      run.flushAt = 0
      run.recent = ''
    } else {
      run.recent = combined.slice(-overlap)
      const {seq,kind,text,progress} = frame
      if (!run.pending.length) run.flushAt = this.now() + INSPECTION_DELAY_MS
      run.pending.push({seq,kind,text,...progress === undefined ? {} : {progress}})
    }
    return true
  }

  private append(run: Run, item: Item) {
    run.items.push(item)
    run.bytes += Buffer.byteLength(item.text)
    while (run.items.length > MAX_EVENTS || run.bytes > MAX_BYTES) {
      run.bytes -= Buffer.byteLength(run.items.shift()!.text)
    }
  }

  finish(id: string) {
    this.prune()
    const run = this.runs.get(id)
    if (!run) return
    this.flush(run)
    run.recent = ''
    run.ended = true
    run.expiresAt = Math.min(run.expiresAt, this.now() + RETENTION_MS)
  }

  watching(id: string) {
    const run = this.runs.get(id)
    return run && run.readers > 0 && !run.ended
  }

  reconnect(id: string) {
    const run = this.runs.get(id)
    if (run && this.watching(id)) run.watchChange?.(true, {
      watchId: run.watchId, epoch: run.epoch, afterSeq: Math.max(0, run.next - 1),
    })
  }

  revoke(id: string) { this.runs.delete(id) }
  clear() { this.runs.clear() }

  watch(id: string, cursor: {watchId: string; epoch: number; seq: number} | undefined, signal: AbortSignal, current: () => Promise<boolean>) {
    this.prune()
    const run = this.runs.get(id)
    if (!run || run.readers >= 4 || cursor &&
        (cursor.watchId !== run.watchId || cursor.epoch !== run.epoch || cursor.seq >= run.next)) return
    const broker = this
    const identity = { watchId: run.watchId, epoch: run.epoch }
    return (async function* () {
      if (run.readers >= 4) return
      run.readers++
      const authorized = async () => {
        if (signal.aborted) return false
        broker.prune()
        return broker.runs.get(id) === run && await current() && broker.runs.get(id) === run && run.allows()
      }
      let seq = cursor ? cursor.seq + 1 : 0
      try {
        if (!await authorized()) return
        if (run.readers === 1) broker.reconnect(id)
        yield { event: 'watch', data: {...identity, seq: seq - 1} }
        while (await authorized()) {
          if (run.pending.length && broker.now() >= run.flushAt) broker.flush(run)
          const item = run.items.find(entry => entry.seq >= seq)
          const available = run.pending[0]?.seq ?? run.next
          if ((item?.seq ?? available) > seq) {
            const to = (item?.seq ?? available) - 1
            yield {event: 'live_gap', data: {...identity, seq: to, from: seq, to}}
            seq = to + 1
          } else if (item) {
            seq = item.seq + 1
            if (broker.safe(item.text)) yield {event: 'live', data: {...identity, ...item}}
            else yield {event: 'live_gap', data: {...identity, seq: item.seq, from: item.seq, to: item.seq}}
          } else if (run.ended) {
            yield {event: 'live_end', data: {...identity, seq: seq - 1}}
            return
          } else await wait(100, undefined, {signal}).catch(() => {})
        }
      } finally {
        run.readers--
        if (run.readers === 0) run.watchChange?.(false, {...identity, afterSeq: Math.max(0,run.next - 1)})
      }
    })()
  }
}
