import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import type { HostCliOutcome, HostCliRequest } from './hostCliTypes.js'
import { DshAcpTurn } from './hostCliDsh.js'
import { sensitiveCliText } from './cliLiveWindow.js'

type Spawned = ReturnType<typeof launch>
type ScopedAcpRequest = HostCliRequest & { workspaceSlotId?: string }
const releasesProcess = (request: ScopedAcpRequest) =>
  request.mode === 'controlled_write' || request.workspaceSlotId !== undefined
function launch(file: string, cwd: string, env: NodeJS.ProcessEnv) {
  return spawn(file, ['--profile', 'acp'], {
    cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
  })
}
type Pending = {
  request: ScopedAcpRequest
  resolve: (outcome: HostCliOutcome) => void
  digest: ReturnType<typeof createHash>
  consumed: number
  abort: () => void
}
type Entry = {
  key: string
  child: Spawned
  protocol: DshAcpTurn
  current: Pending | undefined
  timer: NodeJS.Timeout | undefined
  deadline: number
  closing: boolean
}

const reason = (code: string): HostCliOutcome => ({
  status: 'failed', notStarted: true, reason: code, evidenceSha256: createHash('sha256').update(code).digest('hex'),
})

/** A persistent agent must stay inside the original read-only lease and workspace.
 * Writers are never left alive while the workflow releases its exclusive lock.
 */
export function createDshAcpPool(now: () => number, environment: () => NodeJS.ProcessEnv,
  terminate: (child: Spawned) => void, start = launch) {
  const entries = new Set<Entry>()
  let closed = false

  function take(entry: Entry) {
    clearTimeout(entry.timer)
    const current = entry.current
    entry.current = undefined
    current?.request.signal.removeEventListener('abort', current.abort)
    return current
  }
  function stop(entry: Entry, code: string, exited = false) {
    if (entry.closing) return
    entry.closing = true
    entries.delete(entry)
    const current = take(entry)
    if (!exited) terminate(entry.child)
    entry.child.stdin.destroy()
    entry.child.stdout.destroy()
    current?.resolve({ status: 'unknown', reason: code, evidenceSha256: current.digest.digest('hex') })
  }

  function finish(entry: Entry) {
    const { protocol } = entry
    if (!entry.current || entry.closing || !protocol.sessionId || protocol.terminal !== 'succeeded') return
    if (entry.current.request.signal.aborted || now() >= entry.deadline) return stop(entry, 'native_authority_expired')
    const current = take(entry)!
    const { request } = current
    const text = protocol.output
    protocol.output = undefined
    if (releasesProcess(request)) stop(entry, 'native_turn_completed', true)
    else {
      entry.timer = setTimeout(() => stop(entry, 'native_idle'), Math.min(30_000, Math.max(1, entry.deadline - now())))
      entry.timer.unref()
    }
    try {
      if (text?.trim() && !sensitiveCliText.test(text) && !/[\t\r]/u.test(text) &&
          request.allowLiveText?.(text) === true) {
        if (Buffer.byteLength(text) <= 2048) request.onLive?.(text)
        if (Buffer.byteLength(text) <= 8192) request.onFinal?.(text)
      }
    } catch { /* Observers cannot change the outcome. */ }
    current.resolve({ status: 'succeeded', reason: 'native_turn_succeeded', sessionId: protocol.sessionId,
      evidenceSha256: current.digest.digest('hex') })
  }

  function attach(entry: Entry) {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const child = entry.child
    let pending = ''
    child.on('error', () => stop(entry, 'native_launch_failed'))
    child.on('close', code => {
      if (code === 0 && entry.current && releasesProcess(entry.current.request) && entry.protocol.terminal) finish(entry)
      else stop(entry, 'native_completion_unverified', true)
    })
    child.stdin.on('error', () => stop(entry, 'native_input_failed'))
    child.stdout.on('error', () => stop(entry, 'native_output_failed'))
    child.stdout.on('data', (chunk: Buffer) => {
      const current = entry.current
      if (!current) return stop(entry, 'native_unsolicited_output')
      current.consumed += chunk.length
      if (current.consumed > 16 * 1024 * 1024) return stop(entry, 'native_output_limit')
      current.digest.update(chunk)
      try {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
        pending = lines.pop() ?? ''
        if (pending.length > 256 * 1024) throw new Error()
        for (const line of lines) {
          if (!line.trim()) continue
          if (line.length > 256 * 1024) throw new Error()
          entry.protocol.read(JSON.parse(line))
        }
        if (entry.protocol.terminal) {
          if (pending || decoder.decode()) throw new Error()
          if (releasesProcess(current.request)) child.stdin.end()
          else finish(entry)
        }
      } catch { stop(entry, 'malformed_native_output') }
    })
  }

  async function run(file: string, cwd: string, request: ScopedAcpRequest): Promise<HostCliOutcome> {
    if (closed || request.signal.aborted || request.expiresAt <= now()) return reason('native_authority_expired')
    const key = JSON.stringify([file, request.profile.sha256, request.profile.version, request.runId, cwd,
      request.mode, !!request.allowNativeSubagents, request.workspaceSlotId])
    let existing: Entry | undefined
    if (request.sessionId) {
      existing = [...entries].find(e => e.protocol.sessionId === request.sessionId)
      if (existing?.current) return reason('native_session_busy')
      if (existing && (existing.key !== key || existing.deadline <= now())) {
        stop(existing, 'native_scope_changed')
        existing = undefined
      }
    }
    if (!existing && entries.size >= 8) return reason('native_session_capacity')
    if (!existing) {
      const child = start(file, cwd, environment())
      const protocol = new DshAcpTurn(cwd, request.sessionId, request.prompt,
        frame => child.stdin.write(JSON.stringify(frame) + '\n'))
      existing = { child, key, protocol, deadline: request.expiresAt, closing: false, timer: undefined, current: undefined }
      entries.add(existing)
      attach(existing)
    }
    const entry = existing
    clearTimeout(entry.timer)
    entry.deadline = Math.min(entry.deadline, request.expiresAt)
    return new Promise(resolve => {
      const abort = () => stop(entry, 'native_cancelled')
      entry.current = { request, resolve, abort, digest: createHash('sha256'), consumed: 0 }
      request.signal.addEventListener('abort', abort, { once: true })
      entry.timer = setTimeout(() => stop(entry, 'native_deadline'), Math.min(2_147_483_647, Math.max(1, entry.deadline - now())))
      try {
        if (entry.protocol.terminal) entry.protocol.resume(request.prompt)
        else entry.protocol.start()
      } catch { stop(entry, 'native_input_failed') }
    })
  }

  return { run, close() {
    closed = true
    for (const entry of entries) stop(entry, 'native_shutdown')
  } }
}
