import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { PcDesktopPlatform } from '../../../contracts/pcDesktopNode.js'

const maxActiveJobs = 8
const bufferCapacity = 128 * 1024
const maxTimeoutMs = 30 * 60 * 1000
const receiptTtlMs = 24 * 60 * 60 * 1000
const maxReceipts = 32
const maxStopWaitMs = 5_000
const maxReceiptFileBytes = 64 * 1024
const windowsJobBootTimeoutMs = 10_000

type TerminalState = 'exited' | 'failed' | 'stopped' | 'timed_out' | 'interrupted'
type JobState = 'running' | 'stopping' | TerminalState
type StopState = 'stopped' | 'timed_out'

interface JobReceipt {
  jobId: string
  pid: number
  startedAt: string
  finishedAt: string | null
  state: JobState
  exitCode: number | null
}

interface JobOutput {
  bytes: Buffer
  cursor: number
}

interface Job {
  receipt: JobReceipt
  output?: JobOutput
  timeout?: NodeJS.Timeout | undefined
  groupPoll?: NodeJS.Timeout | undefined
  stopping?: Promise<void> | undefined
  stopIntent?: StopState | undefined
  stopUnverified?: boolean
  closed?: boolean
  spawnError?: boolean
  child?: ChildProcess
}

// The supervisor joins a private Job Object before launching the executable.
// Windows tracks descendants even after their original parent exits.
const windowsJobApi = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'ShilohPcJob'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$module = $assembly.DefineDynamicModule('Native')
$type = $module.DefineType('WindowsNative', [Reflection.TypeAttributes]::Public)
function Import-Method($name, [type]$result, [type[]]$parameters) {
  $method = $type.DefinePInvokeMethod($name, 'kernel32.dll', 'Public, Static, PinvokeImpl', [Reflection.CallingConventions]::Standard, $result, $parameters, [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $method.SetImplementationFlags('PreserveSig')
}
Import-Method 'CreateJobObjectW' ([IntPtr]) @([IntPtr], [string])
Import-Method 'SetInformationJobObject' ([bool]) @([IntPtr], [int], [IntPtr], [int])
Import-Method 'AssignProcessToJobObject' ([bool]) @([IntPtr], [IntPtr])
Import-Method 'GetCurrentProcess' ([IntPtr]) @()
Import-Method 'OpenJobObjectW' ([IntPtr]) @([uint32], [bool], [string])
Import-Method 'TerminateJobObject' ([bool]) @([IntPtr], [uint32])
Import-Method 'QueryInformationJobObject' ([bool]) @([IntPtr], [int], [IntPtr], [int], [IntPtr])
Import-Method 'CloseHandle' ([bool]) @([IntPtr])
Import-Method 'IsProcessInJob' ([bool]) @([IntPtr], [IntPtr], [bool].MakeByRefType())
$native = $type.CreateType()
function Get-MemberCount($job, $accounting) {
  # JobObjectBasicAccountingInformation: ActiveProcesses at byte 40 of the 48-byte record.
  if (!$native::QueryInformationJobObject($job, 1, $accounting, 48, [IntPtr]::Zero)) {
    throw 'Cannot query Windows Job Object'
  }
  [Runtime.InteropServices.Marshal]::ReadInt32($accounting, 40)
}
`

const windowsNodeWorker = `
const { spawn } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { executable, args } = JSON.parse(Buffer.from(readFileSync(0, 'ascii'), 'base64').toString('utf8'))
const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
child.once('spawn', () => {
  process.stdout.write('SHILOH_PC_JOB_READY ' + child.pid + '\\n')
  child.stdout.pipe(process.stdout, { end: false })
  child.stderr.pipe(process.stderr, { end: false })
})
child.once('error', () => {
  process.stderr.write('Could not start the PC job executable\\n')
  process.exitCode = 127
})
child.once('exit', (code) => { process.exitCode = code ?? 1 })
`

const windowsJobLaunch = windowsJobApi + `
$configuration = [Console]::In.ReadLine() | ConvertFrom-Json
$job = $native::CreateJobObjectW([IntPtr]::Zero, $configuration.name)
if ($job -eq [IntPtr]::Zero) { throw 'Cannot create Windows Job Object' }
# JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64 and 112 on x86.
# Set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE in the flags at byte 16.
$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
$limits = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
try {
  [Runtime.InteropServices.Marshal]::Copy([byte[]]::new($size), 0, $limits, $size)
  [Runtime.InteropServices.Marshal]::WriteInt32($limits, 16, 0x2000)
  if (!$native::SetInformationJobObject($job, 9, $limits, $size)) { throw 'Cannot configure Windows Job Object' }
  if (!$native::AssignProcessToJobObject($job, $native::GetCurrentProcess())) { throw 'Cannot join Windows Job Object' }
} finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($limits) }
$worker = New-Object Diagnostics.ProcessStartInfo
$worker.FileName = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($configuration.node))
$worker.Arguments = '-e "${windowsNodeWorker.replaceAll("'", "''")}"'
$worker.UseShellExecute = $false
$worker.CreateNoWindow = $true
$worker.RedirectStandardInput = $true
$worker.RedirectStandardOutput = $true
$worker.RedirectStandardError = $true
$process = [Diagnostics.Process]::Start($worker)
$process.StandardInput.Write($configuration.input)
$process.StandardInput.Close()
$stdout = $process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())
$stderr = $process.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
$process.WaitForExit()
$accounting = [Runtime.InteropServices.Marshal]::AllocHGlobal(48)
try {
  while ((Get-MemberCount $job $accounting) -gt 1) { Start-Sleep -Milliseconds 50 }
} finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($accounting) }
[void]$stdout.GetAwaiter().GetResult()
[void]$stderr.GetAwaiter().GetResult()
exit $process.ExitCode
`

function powershellArgs(script: string): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')]
}

function windowsJobName(jobId: string): string {
  return 'Local\\ShilohPcJob_' + jobId
}

function windowsJobStop(jobId: string): string {
  return windowsJobApi + `
# JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE.
$job = $native::OpenJobObjectW(12, $false, '${windowsJobName(jobId)}')
if ($job -eq [IntPtr]::Zero) { throw 'Cannot open Windows Job Object' }
$accounting = [Runtime.InteropServices.Marshal]::AllocHGlobal(48)
$membersSize = 8 + [IntPtr]::Size * 256
$members = [Runtime.InteropServices.Marshal]::AllocHGlobal($membersSize)
try {
  $sentClose = $false
  # JobObjectBasicProcessIdList: two DWORD counts followed by ULONG_PTR process IDs.
  if ($native::QueryInformationJobObject($job, 3, $members, $membersSize, [IntPtr]::Zero)) {
    $count = [Runtime.InteropServices.Marshal]::ReadInt32($members, 4)
    for ($index = 0; $index -lt $count; $index++) {
      $memberId = [Runtime.InteropServices.Marshal]::ReadIntPtr($members, 8 + [IntPtr]::Size * $index).ToInt32()
      try {
        $member = [Diagnostics.Process]::GetProcessById($memberId)
        try {
          $belongs = $false
          if ($native::IsProcessInJob($member.Handle, $job, [ref]$belongs) -and $belongs) {
            $sentClose = $member.CloseMainWindow() -or $sentClose
          }
        } finally { $member.Dispose() }
      } catch { # A member can exit or deny access while the job is queried.
      }
    }
  }
  if ($sentClose) { Start-Sleep -Milliseconds 500 }
  if ((Get-MemberCount $job $accounting) -gt 0 -and !$native::TerminateJobObject($job, 1)) {
    throw 'Cannot terminate Windows Job Object'
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(3)
  while ((Get-MemberCount $job $accounting) -gt 0) {
    if ([DateTime]::UtcNow -gt $deadline) { throw 'Windows Job Object still has active members' }
    Start-Sleep -Milliseconds 25
  }
} finally {
  [Runtime.InteropServices.Marshal]::FreeHGlobal($members)
  [Runtime.InteropServices.Marshal]::FreeHGlobal($accounting)
  [void]$native::CloseHandle($job)
}
`
}

function awaitWindowsJobReady(child: ChildProcess, output: JobOutput, configuration: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let header = Buffer.alloc(0)
    let settled = false
    const timer = setTimeout(() => { complete() }, windowsJobBootTimeoutMs)
    function complete(pid?: number): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout?.off('data', handleHeader)
      child.off('close', handleClose)
      if (pid !== undefined) {
        child.stdout?.on('data', (chunk: Buffer) => appendOutput(output, chunk))
        resolve(pid)
      } else {
        child.kill()
        reject(new Error('Could not initialize the Windows PC job process group'))
      }
    }
    function handleClose(): void { complete() }
    function handleHeader(chunk: Buffer): void {
      header = Buffer.concat([header, chunk])
      const lineEnd = header.indexOf(10)
      if (lineEnd < 0) {
        if (header.length > 64) complete()
        return
      }
      const match = /^SHILOH_PC_JOB_READY ([1-9][0-9]{0,9})$/.exec(header.toString('ascii', 0, lineEnd))
      if (!match) {
        complete()
        return
      }
      appendOutput(output, header.subarray(lineEnd + 1))
      complete(Number(match[1]))
    }
    child.stdout?.on('data', handleHeader)
    child.once('close', handleClose)
    child.stdin?.on('error', () => complete())
    child.stdin?.end(configuration + '\n')
  })
}

async function loadReceiptFile(stateFile: string): Promise<unknown> {
  const handle = await open(stateFile, 'r')
  try {
    const buffer = Buffer.alloc(maxReceiptFileBytes + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size <= maxReceiptFileBytes) return JSON.parse(buffer.toString('utf8', 0, size))
  } finally {
    await handle.close()
  }
}

function appendOutput(output: JobOutput, chunk: Buffer): void {
  const retained = chunk.subarray(Math.max(0, chunk.length - bufferCapacity))
  const start = (output.cursor + chunk.length - retained.length) % bufferCapacity
  const firstLength = Math.min(retained.length, bufferCapacity - start)
  retained.copy(output.bytes, start, 0, firstLength)
  retained.copy(output.bytes, 0, firstLength)
  output.cursor += chunk.length
}

function outputPage(output: JobOutput | undefined, requestedCursor: number | undefined, limit: number) {
  const end = output?.cursor ?? 0
  const oldestCursor = Math.max(0, end - bufferCapacity)
  const cursor = Math.min(end, Math.max(oldestCursor, requestedCursor ?? oldestCursor))
  let nextCursor = Math.min(end, cursor + limit)
  let data = Buffer.alloc(0)
  if (output && nextCursor > cursor) {
    const offset = cursor % bufferCapacity
    const firstLength = Math.min(nextCursor - cursor, bufferCapacity - offset)
    data = Buffer.concat([
      output.bytes.subarray(offset, offset + firstLength),
      output.bytes.subarray(0, nextCursor - cursor - firstLength),
    ])
    // Leave a partial UTF-8 character for the next page when the page can still make progress.
    if (nextCursor < end) {
      let boundary = nextCursor
      while (boundary > cursor && ((output.bytes[boundary % bufferCapacity] ?? 0) & 0xc0) === 0x80) boundary--
      if (boundary > cursor && boundary < nextCursor) {
        data = data.subarray(0, boundary - cursor)
        nextCursor = boundary
      }
    }
  }
  return {
    output: data.toString('utf8'),
    cursor,
    nextCursor,
    oldestCursor,
    outputTruncated: (requestedCursor ?? 0) < oldestCursor,
    hasMoreOutput: nextCursor < end,
  }
}

function isTerminal(state: JobState): state is TerminalState {
  return state !== 'running' && state !== 'stopping'
}

function readReceipt(raw: unknown, now: number): JobReceipt | undefined {
  if (!raw || typeof raw !== 'object') return
  const item = raw as Partial<JobReceipt>
  if (typeof item.jobId !== 'string' || !/^[a-f0-9-]{36}$/.test(item.jobId)
    || typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid < 1
    || typeof item.startedAt !== 'string' || !Number.isFinite(Date.parse(item.startedAt))) return
  switch (item.state) {
    case 'running':
    case 'stopping':
      return {
        jobId: item.jobId,
        pid: item.pid,
        startedAt: item.startedAt,
        finishedAt: new Date(now).toISOString(),
        state: 'interrupted',
        exitCode: null,
      }
    case 'exited':
    case 'failed':
    case 'stopped':
    case 'timed_out':
    case 'interrupted':
      if (typeof item.finishedAt !== 'string' || !(Date.parse(item.finishedAt) >= now - receiptTtlMs)) return
      return {
        jobId: item.jobId,
        pid: item.pid,
        startedAt: item.startedAt,
        finishedAt: item.finishedAt,
        state: item.state,
        exitCode: typeof item.exitCode === 'number' && Number.isInteger(item.exitCode) ? item.exitCode : null,
      }
  }
}

function readOptionalText(input: unknown, label: string, maxLength: number): string | undefined {
  if (input === undefined) return
  if (typeof input !== 'string' || !input.trim() || input.includes('\0') || input.length > maxLength) {
    throw new Error('Invalid PC job ' + label)
  }
  return input
}

function readNumber(input: unknown, label: string, min: number, max: number): number | undefined {
  if (input === undefined) return
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min || input > max) {
    throw new Error('Invalid PC job ' + label)
  }
  return input
}

function parseStart(input: Record<string, unknown>, windows: boolean, systemRoot: string) {
  const executable = readOptionalText(input.executable, 'executable', 4096)
  const command = readOptionalText(input.command, 'command', windows ? 8_000 : 32_768)
  const cwd = readOptionalText(input.cwd, 'cwd', 4096)
  const timeoutMs = readNumber(input.timeoutMs, 'timeoutMs', 1, maxTimeoutMs) ?? maxTimeoutMs
  if (Boolean(executable) === Boolean(command) || (command && input.args !== undefined)) {
    throw new Error('Provide either executable and optional args, or command')
  }
  if (executable) {
    const args = input.args === undefined ? [] : input.args
    if (!Array.isArray(args) || args.length > 128
      || args.some((arg) => typeof arg !== 'string' || arg.includes('\0') || arg.length > 8192)) {
      throw new Error('Invalid PC job args')
    }
    return { executable, args: args as string[], cwd, timeoutMs }
  }
  if (!windows) return { executable: '/bin/sh', args: ['-c', command!], cwd, timeoutMs }
  const args = powershellArgs([
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    command,
  ].join('\n'))
  return {
    executable: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args,
    cwd,
    timeoutMs,
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (signal === 0 && code === 'EPERM') return true
    throw error
  }
}

async function waitFor(check: () => boolean, durationMs: number): Promise<boolean> {
  const until = Date.now() + durationMs
  while (!check()) {
    if (Date.now() >= until) return false
    await sleep(25)
  }
  return true
}

export function createPcJobManager({ stateDir, platform, env }: {
  stateDir?: string | undefined
  platform: PcDesktopPlatform
  env: NodeJS.ProcessEnv
}) {
  const jobs = new Map<string, Job>()
  const stateFile = stateDir ? path.join(stateDir, '.pc-jobs.json') : undefined
  const windows = platform === 'windows_pc'
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows'
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  let pendingWrite = Promise.resolve()
  let reservations = 0

  function prune(): void {
    const expiry = Date.now() - receiptTtlMs
    const terminal = [...jobs.values()].filter(({ receipt }) => isTerminal(receipt.state))
      .sort((a, b) => Date.parse(b.receipt.finishedAt ?? '') - Date.parse(a.receipt.finishedAt ?? ''))
    terminal.forEach(({ receipt }, index) => {
      if (index >= maxReceipts || Date.parse(receipt.finishedAt ?? '') < expiry) jobs.delete(receipt.jobId)
    })
  }

  function persist(): Promise<void> {
    if (!stateDir || !stateFile) return Promise.resolve()
    const payload = JSON.stringify([...jobs.values()].map(({ receipt }) => receipt))
    pendingWrite = pendingWrite.then(async () => {
      const temporary = stateFile + '.' + randomUUID() + '.tmp'
      try {
        await mkdir(stateDir, { recursive: true })
        await writeFile(temporary, payload, { flag: 'wx', mode: 0o600 })
        await rename(temporary, stateFile)
      } catch {
        await rm(temporary, { force: true }).catch(() => {})
      }
    })
    return pendingWrite
  }

  const ready = (async () => {
    if (!stateFile) return
    try {
      const stored = await loadReceiptFile(stateFile)
      if (!Array.isArray(stored)) return
      const now = Date.now()
      for (const item of stored) {
        const receipt = readReceipt(item, now)
        if (receipt) jobs.set(receipt.jobId, { receipt })
      }
      prune()
      // Write the interrupted receipts once so future restarts preserve their expiry.
      if (stored.some((item) => item?.state === 'running' || item?.state === 'stopping')
        || stored.length !== jobs.size) await persist()
    } catch {
      // The manager can accept new jobs if the state file is missing or unreadable.
    }
  })()

  function finish(job: Job, state: TerminalState): void {
    const { receipt } = job
    if (isTerminal(receipt.state)) return
    clearTimeout(job.timeout)
    clearTimeout(job.groupPoll)
    delete job.child
    receipt.state = state
    receipt.finishedAt = new Date().toISOString()
    prune()
    void persist()
  }

  async function killWindowsTree(job: Job): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      execFile(powershell, powershellArgs(windowsJobStop(job.receipt.jobId)), {
        env, windowsHide: true, timeout: maxStopWaitMs,
      }, (error) => {
        if (error) reject(new Error('Could not verify that the PC job process tree stopped'))
        else resolve()
      })
    })
  }

  async function stopOwnedWindowsSupervisor(job: Job): Promise<void> {
    const child = job.child
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
    const taskkill = path.win32.join(systemRoot, 'System32', 'taskkill.exe')
    try {
      await new Promise<void>((resolve) => {
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
          env, windowsHide: true, timeout: maxStopWaitMs,
        }, () => resolve())
      })
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  }

  function terminate(job: Job, state: StopState): Promise<void> {
    if (job.stopping) return job.stopping
    if (isTerminal(job.receipt.state)) return Promise.resolve()
    job.receipt.state = 'stopping'
    job.stopIntent ??= state
    job.stopping = Promise.resolve().then(async () => {
      clearTimeout(job.groupPoll)
      try {
        if (windows) {
          try {
            await killWindowsTree(job)
          } catch (error) {
            await stopOwnedWindowsSupervisor(job).catch(() => {})
            throw error
          }
        } else {
          const pid = job.receipt.pid
          signalGroup(pid, 'SIGTERM')
          if (!(await waitFor(() => !signalGroup(pid, 0), 750))) signalGroup(pid, 'SIGKILL')
          if (!(await waitFor(() => !signalGroup(pid, 0), maxStopWaitMs))) {
            throw new Error('Could not verify that the PC job process group stopped')
          }
        }
        if (!(await waitFor(() => job.closed === true, maxStopWaitMs))) {
          throw new Error('Could not verify that the PC job exited')
        }
        job.stopUnverified = false
        finish(job, job.stopIntent ?? state)
        await pendingWrite
      } catch (error) {
        // Preserve an unverified state. A later natural exit can still produce an exit receipt.
        job.stopUnverified = true
        job.receipt.state = 'running'
        throw error
      } finally {
        job.stopping = undefined
        if (job.closed && !isTerminal(job.receipt.state)) settleNaturalExit(job)
      }
    })
    return job.stopping
  }

  function startTimeout(job: Job, delayMs: number): void {
    job.timeout = setTimeout(() => {
      void terminate(job, 'timed_out').catch(() => {
        if (!isTerminal(job.receipt.state) && !(windows && job.closed)) startTimeout(job, maxStopWaitMs)
      })
    }, delayMs)
    job.timeout.unref()
  }

  function settleNaturalExit(job: Job): void {
    if (job.stopping) return
    if (!windows && signalGroup(job.receipt.pid, 0)) {
      job.groupPoll = setTimeout(() => settleNaturalExit(job), 200)
      job.groupPoll.unref()
      return
    }
    finish(job, job.spawnError ? 'failed' : 'exited')
  }

  return {
    async start(input: Record<string, unknown>) {
      await ready
      const { executable, args, cwd, timeoutMs } = parseStart(input, windows, systemRoot)
      prune()
      const active = [...jobs.values()].filter(({ receipt }) => !isTerminal(receipt.state)).length
      if (active + reservations >= maxActiveJobs) throw new Error('PC job concurrency limit reached')
      reservations++
      let job: Job
      try {
        const jobId = randomUUID()
        const child = spawn(windows ? powershell : executable, windows ? powershellArgs(windowsJobLaunch) : args, {
          cwd, env, shell: false, detached: !windows, windowsHide: true, stdio: [windows ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        })
        const output = { bytes: Buffer.alloc(bufferCapacity), cursor: 0 }
        const startedAt = new Date().toISOString()
        job = {
          child,
          output,
          receipt: {
            jobId, pid: child.pid ?? 0, startedAt, finishedAt: null, state: 'running', exitCode: null,
          },
        }
        if (!windows) child.stdout?.on('data', (chunk: Buffer) => appendOutput(output, chunk))
        child.stderr?.on('data', (chunk: Buffer) => appendOutput(output, chunk))
        child.on('error', () => { job.spawnError = true })
        child.once('exit', (code) => {
          job.receipt.exitCode = code
        })
        child.once('close', () => {
          job.closed = true
          if (jobs.has(job.receipt.jobId)) settleNaturalExit(job)
        })
        await new Promise<void>((resolve, reject) => {
          child.once('spawn', resolve)
          child.once('error', () => reject(new Error('Could not start PC job')))
        })
        if (windows) {
          job.receipt.pid = await awaitWindowsJobReady(child, output, JSON.stringify({
            name: windowsJobName(jobId),
            node: Buffer.from(process.execPath).toString('base64'),
            input: Buffer.from(JSON.stringify({ executable, args })).toString('base64'),
          }))
          job.receipt.startedAt = new Date().toISOString()
        }
        jobs.set(job.receipt.jobId, job)
        startTimeout(job, timeoutMs)
      } finally {
        reservations--
      }
      await persist()
      return { ...job.receipt }
    },
    async status(input: Record<string, unknown>) {
      await ready
      prune()
      const id = readOptionalText(input.jobId, 'jobId', 64)
      const cursor = readNumber(input.cursor, 'cursor', 0, Number.MAX_SAFE_INTEGER)
      const limit = readNumber(input.limitBytes, 'limitBytes', 1, bufferCapacity) ?? 4 * 1024
      if (!id) return { jobs: [...jobs.values()].map(({ receipt }) => ({ ...receipt })) }
      const job = jobs.get(id)
      if (!job) throw new Error('PC job not found')
      return { ...job.receipt, stopUnverified: job.stopUnverified ?? false, ...outputPage(job.output, cursor, limit) }
    },
    async stop(input: Record<string, unknown>) {
      await ready
      prune()
      const id = readOptionalText(input.jobId, 'jobId', 64)
      const job = id === undefined ? undefined : jobs.get(id)
      if (!job) throw new Error(id === undefined ? 'PC jobId is required' : 'PC job not found')
      await terminate(job, 'stopped')
      return { ...job.receipt }
    },
  }
}
