import type { ActionRiskEvaluationInput } from '../../../../../plugin-sdk/contracts/deviceGateway.js'
import type { DeviceTaskLease } from '../../../../../plugin-sdk/contracts/unifiedStorage.js'
import { classifyPcPathSensitivity, isDestructiveCommandPattern, isPathWithinCanonicalRoots } from './pcDesktopPolicy.js'

export const DEVICE_TASK_LEASE_TOOL_KINDS = ['pc_write_file', 'pc_launch_app', 'pc_run_shell', 'pc_job_start'] as const
const leaseToolKinds = new Set<string>(DEVICE_TASK_LEASE_TOOL_KINDS)
const sensitivePathTools = new Set([
  'pc_read_file', 'pc_list_dir', 'pc_search_files', 'pc_stat_path', 'pc_open_target', 'pc_inspect_tool_help',
])

export function getPcParameterApprovalReason(toolName: string, input: Readonly<Record<string, unknown>>): string | undefined {
  if (toolName === 'pc_kill_process' || toolName === 'pc_lock_screen') return 'high_risk_desktop_action'
  if (sensitivePathTools.has(toolName) && !(toolName === 'pc_open_target' && input.kind === 'url')) {
    const paths = [input.path, input.root, input.target, input.cwd, input.executable, input.appName, input.query]
    if (paths.some(value => typeof value === 'string' && classifyPcPathSensitivity(value) === 'sensitive')) {
      return 'sensitive_desktop_path'
    }
  }
  if (toolName === 'pc_run_shell' || toolName === 'pc_job_start' || toolName === 'pc_launch_app') {
    const command = typeof input.command === 'string'
      ? input.command
      : [input.executable, input.appName, ...(Array.isArray(input.args) ? input.args : [])]
          .filter((value): value is string => typeof value === 'string').join(' ')
    if (isDestructiveCommandPattern(command)) return 'destructive_desktop_command'
  }
  return undefined
}

function resolveLeasePath(value: unknown, cwd?: string): string | undefined {
  if (typeof value !== 'string' || !value || value !== value.trim() || /[\p{Cc}*?"<>|%$~]/u.test(value)) return undefined
  const windows = /^[a-z]:[\\/]/iu.test(value) || (cwd !== undefined && /^[a-z]:\//iu.test(cwd))
  if (!windows && value.includes('\\')) return undefined
  const normalized = windows ? value.replaceAll('\\', '/') : value
  // Reject device/UNC namespaces, alternate data streams and drive-relative paths.
  if (normalized.startsWith('//') || (windows && /^\/(?!\/)/u.test(normalized)) ||
      normalized.replace(/^[a-z]:\//iu, '').includes(':')) return undefined
  const root = normalized.match(/^(?:[a-z]:\/|\/)/iu)?.[0]
  if (!root && !cwd) return undefined
  const absolute = root ? normalized : `${cwd}/${normalized}`
  const prefix = absolute.match(/^(?:[a-z]:\/|\/)/iu)?.[0]
  if (!prefix) return undefined
  const parts: string[] = []
  for (const part of absolute.slice(prefix.length).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      // ".." may resolve differently through a symbolic link or junction.
      return undefined
    } else {
      // Win32 strips trailing dots/spaces and may interpret DOS names as devices.
      if (windows && (/[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) {
        return undefined
      }
      parts.push(part)
    }
  }
  return prefix + parts.join('/')
}

export function isValidLeaseWorkingDir(workingDir: string): boolean {
  return resolveLeasePath(workingDir) !== undefined && classifyPcPathSensitivity(workingDir) === 'normal'
}

function containedPath(value: unknown, root: string, cwd?: string, restrictGit = false): boolean {
  const resolved = resolveLeasePath(value, cwd)
  return typeof value === 'string' && resolved !== undefined &&
    classifyPcPathSensitivity(value) === 'normal' && classifyPcPathSensitivity(resolved) === 'normal' &&
    (!restrictGit || (!/(?:^|[\\/])\.git(?:[\\/]|$)/iu.test(value) && !/(?:^|\/)\.git(?:\/|$)/iu.test(resolved))) &&
    isPathWithinCanonicalRoots(resolved, [root], /^[a-z]:\//iu.test(root))
}

function tokenizeSimpleCommand(command: string, windows: boolean): string[] | undefined {
  // Shell quoting, escapes, substitutions, operators, globbing and environment assignments need individual approval.
  if (!/^[\p{L}\p{N}._/\\: -]+$/u.test(command) || (!windows && command.includes('\\'))) return undefined
  return command.trim().split(/ +/u)
}

function executionArguments(input: Readonly<Record<string, unknown>>, toolName: string, cwd: string): readonly string[] | undefined {
  if (typeof input.command === 'string' && input.executable === undefined && input.args === undefined) {
    return tokenizeSimpleCommand(input.command, /^[a-z]:\//iu.test(cwd))
  }
  if (toolName === 'pc_job_start' && input.command === undefined && typeof input.executable === 'string' &&
      (input.args === undefined || (Array.isArray(input.args) && input.args.every(arg => typeof arg === 'string')))) {
    return [input.executable, ...((input.args ?? []) as string[])]
  }
  return undefined
}

function executionMatches(args: readonly string[], pathAllowed: (path: string) => boolean, restrictGit: boolean): boolean {
  const [executable, ...operands] = args
  if (!executable) return false
  if (!isBareExecutable(executable) && !pathAllowed(executable)) return false
  const name = executable.split(/[\\/]/u).at(-1)!.toLowerCase().replace(/\.exe$/u, '')
  // Publishing or sending data to another destination is outside a local workspace grant.
  if ((name === 'git' && operands.some(arg => /^push$/iu.test(arg))) ||
      /^(?:git-push|scp|sftp|rsync|curl|wget|invoke-webrequest|invoke-restmethod|send-mailmessage)$/u.test(name) ||
      operands.some(arg => /^(?:publish|upload)$/iu.test(arg))) return false

  if (/^(?:sh|bash|zsh|dash|fish|cmd|powershell|pwsh|wscript|cscript|env|sudo|su|doas|xargs|start-process|invoke-expression|eval|exec|source|call|wsl|ssh|docker|podman|kubectl)$/u.test(name)) {
    return false
  }
  if (operands.some(arg =>
    /^(?:--?(?:eval|evaluate|print|execute|command|encoded[-]?command|require|import|loader|git-dir|work-tree|config-env|prefix|cwd|directory|project-directory)(?:=|$)|-[cepr]$)/iu
      .test(arg))) {
    return false
  }
  if (restrictGit && (/(?:^|[-_.])(?:commit|push)(?:[-_.]|$)/u.test(name) ||
      (name === 'git' && (!operands[0] || !/^(?:status|diff|log|show|add|grep|ls-files|rev-parse)$/u.test(operands[0]))) ||
      operands.some(arg => /(?:^|[-_.])(?:commit|push)(?:[-_.]|$)/iu.test(arg)))) {
    return false
  }

  return operands.every(arg => {
    if (/^-[a-z]$|^--[a-z][a-z\d-]*$|^--$/iu.test(arg)) return true
    const longOption = arg.match(/^--[a-z][a-z\d-]*=(.+)$/iu)
    if (longOption) return isPlainOperand(longOption[1]!, pathAllowed)
    return !arg.startsWith('-') && isPlainOperand(arg, pathAllowed)
  })
}

function isBareExecutable(value: string): boolean {
  return /^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u.test(value)
}

function isPlainOperand(value: string, pathAllowed: (path: string) => boolean): boolean {
  // Reject inline code, response files, Windows switches and unrecognized assignments.
  return !/[@;&=`()[\]{}!#]/u.test(value) && pathAllowed(value)
}

function matchConstraints(constraints: readonly string[]): { restrictGit: boolean } | undefined {
  let restrictGit = false
  for (const constraint of constraints) {
    const text = constraint.trim().toLowerCase().replace(/[。.!！]$/u, '')
    if (/^(?:no[-_ ]commit|no commits|do not commit|don't commit|先别提交|不要提交|禁止提交|不提交)$/u.test(text)) {
      restrictGit = true
    } else if (!/^(?:workspace[- ]only|working directory only|只在本目录操作|仅在工作目录内操作)$/u.test(text)) {
      return undefined
    }
  }
  return { restrictGit }
}

function leaseCoversAction(lease: DeviceTaskLease, toolName: string, input: Readonly<Record<string, unknown>>): boolean {
  const root = resolveLeasePath(lease.workingDir)
  const constraints = matchConstraints(lease.constraints)
  if (!root || !constraints || !isValidLeaseWorkingDir(lease.workingDir)) return false
  const { restrictGit } = constraints
  if (toolName === 'pc_write_file') return containedPath(input.path, root, undefined, restrictGit)
  if (toolName === 'pc_launch_app') {
    if (input.args !== undefined || typeof input.appName !== 'string' ||
        (input.cwd !== undefined && !containedPath(input.cwd, root, undefined, restrictGit))) return false
    if (restrictGit && /(?:^|[\\/._-])(?:commit|push)(?:[._-]|$)/iu.test(input.appName)) return false
    return containedPath(input.appName, root, undefined, restrictGit) ||
      (input.cwd !== undefined && isBareExecutable(input.appName))
  }
  if (!containedPath(input.cwd, root, undefined, restrictGit)) return false
  const cwd = resolveLeasePath(input.cwd)
  if (cwd === undefined) return false
  const args = executionArguments(input, toolName, cwd)
  return args !== undefined && executionMatches(args,
    path => containedPath(path, root, cwd, restrictGit), restrictGit)
}

export function selectTaskLease(input: ActionRiskEvaluationInput, toolName: string): DeviceTaskLease | undefined {
  const { input: args, scope, ownerUserId, taskId, parentTaskId, executionSubject, workspaceId, deviceId, taskLeases, now } = input
  if (!args || !ownerUserId || !deviceId || now === undefined || !Number.isFinite(now) || scope.trustDomain !== 'owner' ||
      !leaseToolKinds.has(toolName)) return undefined

  const generation = input.leaseGeneration ?? 1
  if (!Number.isSafeInteger(generation) || generation < 1 ||
      (parentTaskId !== undefined && (!taskId || taskId === parentTaskId || !executionSubject || !workspaceId ||
        input.leaseGeneration === undefined))) return undefined
  const matches = taskLeases?.filter(lease =>
    lease.ownerUserId === ownerUserId && lease.deviceId === deviceId && lease.taskId === taskId &&
    lease.parentTaskId === parentTaskId && lease.executionSubject === executionSubject && lease.workspaceId === workspaceId &&
    (lease.leaseGeneration ?? 1) === generation &&
    lease.scope.trustDomain === scope.trustDomain && lease.scope.agentId === scope.agentId &&
    lease.scope.scopeKind === scope.scopeKind && lease.scope.scopeId === scope.scopeId &&
    lease.revokedAt === undefined && lease.createdAt <= now && lease.expiresAt > now)
  if (matches?.length !== 1) return undefined
  const [lease] = matches
  return lease?.allowedToolKinds.includes(toolName) && leaseCoversAction(lease, toolName, args) ? lease : undefined
}
