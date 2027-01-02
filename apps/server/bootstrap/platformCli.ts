import { readPlatformCiEvidence, validatePlatformCiPolicy, type PlatformCiPolicy } from './platformCiEvidence.js'
import type { createPlatformWorkspaceService } from './platformWorkspace.js'
import { workspaceContextPrompt } from './platformWorkspaceAssets.js'
import { platformHostActor, type HostActorOptions } from './platformHostActor.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify, TextDecoder } from 'node:util'
import type { WorkflowClaim, WorkflowCompletion, WorkflowTaskBook } from '../../../packages/core/contracts/workflows.js'
import { validateHandoff, validateTaskBook } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import {
  cliEnvironment, createHostCliAdapterRegistry,
  type HostCliKind, type HostCliMode,
} from '../../../packages/core/control-plane/jobs/hostCliAdapterRegistry.js'

const exec = promisify(execFile)
const tools = { codex: 'codex', agy: 'agy', deepseekHarness: 'dsh' } as const
const runIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u
const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const samePath = (a: string, b: string) => process.platform === 'win32'
  ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b)
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const worktreeOptions = ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
  '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
  '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'credential.helper=']
const activeWorktrees = new Set<string>()
let agyReservation: { owner: symbol } | undefined
let agyExecuting = false

type Profile = { executable: string; sha256: string; version: string; readOnly?: boolean; controlledWrite?: boolean;
  allowNativeSubagents?: boolean; restrictedMode?: HostCliMode; dshProfile?: 'headless' | 'acp' }
type Workspace = { workspaceId: string; root: string; worktreeDirectory?: string; taskBookDirectory?: string; modelEgress: true;
  profiles: Partial<Record<HostCliKind, Profile>>; ci?: PlatformCiPolicy }
type HostCliInventory = {
  source: 'host' | 'isolated-host'
  enabled: boolean
  status?: 'host_config_missing' | 'host_config_unavailable'
  profiles: {
    adapter: HostCliKind; workspaceId: string; version: string; pin: string
    readOnly: boolean; controlledWrite: boolean; busy: boolean | null
  }[]
}
interface Settings extends HostActorOptions {
  readonly deviceId: string
  readonly hostEnabled?: () => boolean
  readonly env: NodeJS.ProcessEnv
  readonly allowsText: (text: string) => boolean
  readonly fetchCi?: typeof fetch
  readonly inspectAgySlot?: () => Promise<boolean>
  readonly experience?: (claim: WorkflowClaim) => Promise<readonly string[]>
  readonly workspaceService?: Pick<ReturnType<typeof createPlatformWorkspaceService>, 'resolveCliWorkspace'>
}
type Registry = Pick<ReturnType<typeof createHostCliAdapterRegistry>, 'run'> & { close?: () => void }
function within(root: string, child: string) {
  const relative = path.relative(root, child)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
async function canonical(location: string, kind: 'directory' | 'file') {
  if (!path.isAbsolute(location)) throw new Error('host_path_not_absolute')
  const actual = await realpath(location)
  const info = await lstat(location)
  if (!samePath(actual, path.resolve(location)) || info.isSymbolicLink() ||
      (kind === 'file' ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) throw new Error('host_path_not_trusted')
  return actual
}

async function readBounded(location: string, max: number, signal?: AbortSignal) {
  const actual = await canonical(location, 'file')
  const expected = await lstat(actual)
  const handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const info = await handle.stat()
    if (info.dev !== expected.dev || info.ino !== expected.ino || info.size > max) throw new Error('host_file_out_of_bounds')
    const buffer = Buffer.alloc(max + 1)
    let used = 0
    while (used < buffer.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used)
      if (!bytesRead) break
      used += bytesRead
    }
    if (used > max) throw new Error('host_file_out_of_bounds')
    return buffer.subarray(0, used)
  } finally { await handle.close() }
}

function withoutKeys(value: unknown, keys: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}
function parsePolicy(raw: unknown): Workspace[] {
  if (!withoutKeys(raw, ['workspaces'])) throw new Error('host_cli_config_invalid')
  const { workspaces } = raw as { workspaces: Workspace[] }
  if (!Array.isArray(workspaces) || workspaces.length > 128) throw new Error('host_cli_config_invalid')
  const registered = new Set<string>()
  for (const workspace of workspaces) {
    if (!withoutKeys(workspace, ['workspaceId', 'root', 'worktreeDirectory', 'taskBookDirectory', 'modelEgress', 'profiles', 'ci']) ||
        typeof workspace.workspaceId !== 'string' || !idPattern.test(workspace.workspaceId) || registered.has(workspace.workspaceId) ||
        workspace.modelEgress !== true || ![workspace.root, workspace.worktreeDirectory ?? workspace.root, workspace.taskBookDirectory ?? workspace.root]
          .every(value => typeof value === 'string' && path.isAbsolute(value)) ||
        !withoutKeys(workspace.profiles, ['codex', 'agy', 'dsh']) ||
        (workspace.ci !== undefined && !validatePlatformCiPolicy(workspace.ci))) throw new Error('host_cli_config_invalid')
    registered.add(workspace.workspaceId)
    for (const [tool, profile] of Object.entries(workspace.profiles)) {
      if (!profile || !withoutKeys(profile, ['executable', 'sha256', 'version', 'readOnly', 'controlledWrite', 'allowNativeSubagents', 'restrictedMode', 'dshProfile']) ||
          (profile.dshProfile !== undefined && (tool !== 'dsh' || !['headless', 'acp'].includes(profile.dshProfile))) ||
          (tool !== 'codex' && (profile.readOnly === profile.controlledWrite ||
            profile.restrictedMode !== (profile.controlledWrite ? 'controlled_write' : 'read_only') ||
            (!!profile.allowNativeSubagents && !profile.controlledWrite))) ||
          typeof profile.executable !== 'string' || !path.isAbsolute(profile.executable) ||
          typeof profile.version !== 'string' || !profile.version.trim() || profile.version.length > 256 ||
          typeof profile.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(profile.sha256) ||
          [profile.readOnly, profile.controlledWrite, profile.allowNativeSubagents].some(flag => flag !== undefined && typeof flag !== 'boolean')) {
        throw new Error('host_cli_config_invalid')
      }
    }
  }
  return workspaces
}

async function taskBookText(claim: WorkflowClaim, workspace: Workspace, signal: AbortSignal): Promise<string> {
  // Approval may supply a reviewed upstream plan. Pick one direct predecessor deterministically.
  const supplied = [...claim.blackboard.input].reverse().map(item => item.output.taskBook).find(Boolean) ??
    claim.blackboard.trigger.taskBook
  if (!supplied) {
    if (!claim.node.goal?.trim()) throw new Error('host_cli_task_book_missing')
    return claim.node.goal
  }
  const book = validateTaskBook(supplied)
  const withLaneGoal = (content: string) => claim.laneId && claim.phase !== 'execute' && claim.node.goal?.trim()
    ? claim.node.goal + '\n\n' + content : content
  if ('content' in book) return withLaneGoal(book.content)
  if (!workspace.taskBookDirectory) throw new Error('host_cli_task_book_path_not_approved')
  const directory = await canonical(workspace.taskBookDirectory, 'directory')
  const file = path.resolve(directory, book.path)
  if (!within(directory, file)) throw new Error('host_cli_task_book_path_not_approved')
  const content = await readBounded(file, 64 * 1024, signal)
  if (digest(content) !== book.sha256) throw new Error('host_cli_task_book_digest_mismatch')
  const text = decoder.decode(content)
  if (!text.trim() || text.includes('\0')) throw new Error('host_cli_task_book_invalid')
  return withLaneGoal(text)
}

function git(root: string, signal: AbortSignal, args: string[]) {
  return exec('git', [...worktreeOptions, ...args], {
    cwd: root, signal, shell: false, windowsHide: true, timeout: 8000, maxBuffer: 256 * 1024, encoding: 'utf8',
    env: { ...cliEnvironment(), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_CONFIG_COUNT: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' },
  }).then(result => result.stdout)
}

async function repositoryIdentity(workspace: Workspace, signal: AbortSignal) {
  const root = await canonical(workspace.root, 'directory')
  const marker = await lstat(path.join(root, '.git')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const output = await git(root, signal, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(error => {
    // A plain directory can still be enrolled for read-only review.
    if (!marker && !Object.values(workspace.profiles).some(profile => profile.controlledWrite) && error.code === 128) return
    throw error
  })
  if (!output) return { root }
  const candidate = output.trimEnd()
  if (!path.isAbsolute(candidate) || candidate.includes('�')) throw new Error('host_cli_git_identity_unverified')
  const common = await realpath(candidate)
  const info = await stat(common, { bigint: true })
  if (!info.isDirectory()) throw new Error('host_cli_git_identity_unverified')
  return { root, common, physicalId: info.ino ? String(info.dev) + ':' + String(info.ino) : undefined }
}

async function ensureWorktree(workspace: Workspace, root: string, runId: string, signal: AbortSignal, create=true) {
  if (!workspace.worktreeDirectory || !runIdPattern.test(runId)) throw new Error('host_cli_worktree_not_approved')
  const directory = await canonical(workspace.worktreeDirectory, 'directory')
  const configuredRoot = await git(root, signal, ['rev-parse', '--show-toplevel'])
  if (!samePath(configuredRoot.trimEnd(), root)) throw new Error('host_cli_repository_root_required')
  if (samePath(root, directory) || within(root, directory) || within(directory, root)) throw new Error('host_cli_worktree_not_independent')
  const worktree = path.join(directory, runId)
  const branch = 'shiloh/run/' + runId
  const commonArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir']
  const listing = await git(root, signal, ['worktree', 'list', '--porcelain', '-z'])
  const registrations = listing.split('\0\0').map(block => block.split('\0'))
  const known = registrations.find(block => block[0]?.startsWith('worktree ') && samePath(block[0].slice(9), worktree))
  if (!known) {
    if (!create) throw new Error('host_cli_worktree_not_registered')
    const config = await git(root, signal, ['config', '--local', '--no-includes', '--name-only', '--list', '-z'])
    if (config.split('\0').some(entry => /^(?:filter\.|core\.attributesfile$|core\.worktree$|include\.|includeif\.|extensions\.worktreeconfig$)/iu.test(entry))) {
      throw new Error('host_cli_git_config_not_approved')
    }
    const existing = await lstat(worktree).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) throw new Error('host_cli_worktree_already_exists')
    // Targets are fixed and roots were locally approved. No prune, force, reset or remove is run.
    await git(root, signal, ['worktree', 'add', '-b', branch, '--', worktree, 'HEAD'])
  } else if (!known.includes('branch refs/heads/' + branch) || known.some(line => /^(?:bare|locked|prunable)(?: |$)/u.test(line))) {
    throw new Error('host_cli_worktree_binding_mismatch')
  }
  await canonical(worktree, 'directory')
  const [primaryCommon, worktreeCommon, gitTop, actualBranch] = await Promise.all([
    git(root, signal, commonArgs), git(worktree, signal, commonArgs),
    git(worktree, signal, ['rev-parse', '--show-toplevel']), git(worktree, signal, ['symbolic-ref', 'HEAD']),
  ])
  if (!samePath(primaryCommon.trimEnd(), worktreeCommon.trimEnd()) || !samePath(gitTop.trimEnd(), worktree) ||
      actualBranch.trimEnd() !== 'refs/heads/' + branch) throw new Error('host_cli_worktree_binding_mismatch')
  return worktree
}

async function pendingFiles(root: string, signal: AbortSignal) {
  const output = await git(root, signal, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'])
  return output.split('\0').filter(line => line.length > 3).map(line => line.slice(3))
}

async function cleanHead(root: string, signal: AbortSignal): Promise<string | undefined> {
  const [status, rev] = await Promise.all([
    git(root, signal, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']),
    git(root, signal, ['rev-parse', '--verify', 'HEAD']),
  ])
  const head = rev.trim()
  if (!status && /^[a-f0-9]{40}$/u.test(head)) return head
}

async function agyIdle() {
  if (process.platform === 'win32') {
    const system = process.env.SystemRoot
    if (!system) return false
    const output = await exec(path.join(system, 'System32', 'tasklist.exe'), ['/fo', 'csv', '/nh'], {
      shell: false, windowsHide: true, timeout: 2000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8',
    })
    const lines = output.stdout.trim().split(/\r?\n/u)
    return lines.every(line => /^"[^"]+",/u.test(line) && !/^"[^"]*(?:antigravity|\bagy\.exe)[^"]*"/iu.test(line))
  }
  if (process.platform !== 'linux') return false
  const output = await exec('ps', ['-e', '-o', 'comm='], { shell: false, timeout: 2000, maxBuffer: 512 * 1024, encoding: 'utf8' })
  return output.stdout.trim().length > 0 && !/(?:^|\n)\s*(?:agy\s*(?:\n|$)|[^\n]*antigravity)/iu.test(output.stdout)
}

function failure(claim: WorkflowClaim, reason: string, status: 'failure' | 'unknown' = 'failure'): WorkflowCompletion {
  return { leaseId: claim.leaseId, status, output: { errors: [reason] },
    ...(status === 'failure' && reason !== 'host_cli_plan_missing' ? { notStarted: true } : {}) }
}

export function createPlatformCli(options: Settings, suppliedRegistry?: Registry) {
  const access = platformHostActor(options)
  const actor = options.actor
  const isolatedRoot = options.env.SHILOH_ISOLATED_CLI_ROOT
  // Only the operator can provision a confined launcher and its pinned policy.
  // A delegated subject never receives the installation's native profile or home.
  const compartment = !access.trusted && actor && isolatedRoot && path.isAbsolute(isolatedRoot)
    ? path.join(isolatedRoot, digest(JSON.stringify([actor.tenantId, actor.actorUserId]))) : undefined
  const configPath = compartment ? path.join(compartment, 'config.json') : options.env.SHILOH_HOST_CLI_CONFIG
  const registry: Registry = suppliedRegistry ?? createHostCliAdapterRegistry(Date.now, compartment ? path.join(compartment,'home') : undefined)
  const reservationOwner = Symbol()
  const paths = new Map<string, string>()
  const repositories = new Map<string, Awaited<ReturnType<typeof repositoryIdentity>>>()
  const inspectSlot = options.inspectAgySlot ?? agyIdle
  async function reserveAgySlot() {
    if (admissionDenied(options.deviceId) || !configPath || agyReservation || agyExecuting) return
    const reservation = { owner: reservationOwner }
    agyReservation = reservation
    const release = () => { if (agyReservation === reservation) agyReservation = undefined }
    try {
      if (await inspectSlot() === true) return release
    } catch { /* Uncertain native process state is not an idle slot. */ }
    release()
  }
  async function checkRepositories(workspaces: Workspace[], signal: AbortSignal) {
    const checked = []
    for (const workspace of workspaces) {
      checked.push([workspace.workspaceId, await repositoryIdentity(workspace, signal)] as const)
    }
    // No await between checking current admissions and pinning the identities.
    const combined = new Map(repositories)
    for (const [id, current] of checked) {
      const old = combined.get(id)
      if (old && (!samePath(old.root, current.root) || !samePath(old.common ?? '', current.common ?? '') ||
          old.physicalId !== current.physicalId)) throw new Error('host_cli_repository_changed')
      for (const [otherId, other] of combined) {
        if (otherId !== id && (samePath(current.root, other.root) ||
            (current.common && other.common && samePath(current.common, other.common)) ||
            (current.physicalId && current.physicalId === other.physicalId))) {
          throw new Error('host_cli_duplicate_repository')
        }
      }
      combined.set(id, current)
    }
    for (const [id, current] of checked) repositories.set(id, current)
  }
  function eligible(claim: WorkflowClaim) {
    const node = claim.node
    return !!configPath && path.isAbsolute(configPath) && node.kind === 'cli' && node.target?.deviceId === options.deviceId &&
      admissionDenied(node.target.deviceId) === undefined &&
      Object.hasOwn(tools, node.target.tool) && (node.target.permission === 'read-only' || node.target.permission === 'worktree') &&
      (!node.target.allowNativeSubagents || node.target.permission === 'worktree') &&
      (claim.phase !== 'plan' || node.target.permission === 'read-only') &&
      (claim.phase !== 'execute' || node.target.permission === 'worktree') &&
      (node.target.tool !== 'agy' || (node.target.permission === 'read-only' && !claim.sessionRef))
  }
  function admissionDenied(deviceId: string) {
    if (actor?.signal.aborted || options.hostEnabled?.()===false || !access.canExecute(deviceId)) return 'host_cli_device_execute_forbidden'
    if (!access.trusted && (!compartment || !access.workspace)) return 'host_cli_isolation_unavailable'
  }

  async function loadPolicy(signal: AbortSignal) {
    if (!configPath) throw new Error('host_cli_not_configured')
    const file = await canonical(configPath, 'file')
    const info = await stat(file)
    if (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0)) {
      throw new Error('host_cli_config_not_owned')
    }
    const workspaces = parsePolicy(JSON.parse(decoder.decode(await readBounded(file, 128 * 1024, signal))))
    if (compartment) {
      const directories = [isolatedRoot!, compartment, path.join(compartment,'bin'), path.join(compartment,'home'), path.join(compartment,'workspaces')]
      for (const directory of directories) {
        const info = await stat(await canonical(directory, 'directory'))
        if (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077))) throw new Error('host_cli_isolation_unavailable')
      }
      for (const workspace of workspaces) {
        const roots = path.join(compartment,'workspaces')
        if (workspace.ci || workspace.taskBookDirectory || !within(roots,workspace.root) ||
            workspace.worktreeDirectory && !within(roots,workspace.worktreeDirectory)) throw new Error('host_cli_workspace_denied')
        for (const [tool,profile] of Object.entries(workspace.profiles)) {
          const binary = path.join(compartment,'bin',tool+(process.platform==='win32'?'.exe':''))
          if (!samePath(profile.executable,binary) || profile.allowNativeSubagents) throw new Error('host_cli_launcher_denied')
          const info = await stat(await canonical(binary,'file'))
          if (process.platform!=='win32' && (info.uid!==process.getuid?.() || info.mode & 0o022)) throw new Error('host_cli_launcher_denied')
        }
      }
    }
    return workspaces
  }

  async function config(signal: AbortSignal) {
    const workspaces = await loadPolicy(signal)
    await checkRepositories(workspaces, signal)
    if (compartment) for (const {common} of repositories.values()) {
      if (common && !within(path.join(compartment,'workspaces'),common)) throw new Error('host_cli_repository_denied')
    }
    return workspaces
  }

  async function inventoryPolicy(signal: AbortSignal): Promise<HostCliInventory> {
    const source = access.trusted ? 'host' : 'isolated-host'
    const empty: HostCliInventory = { source, enabled: false, profiles: [] }
    if (actor?.signal.aborted || signal.aborted || !access.canExecute(options.deviceId) || !access.workspace) {
      return empty
    }
    if (!configPath || (!access.trusted && !compartment)) return { ...empty, status: 'host_config_missing' }
    try {
      // Execution separately verifies physical repository identity, workspace state and the native binary.
      const workspaces = await loadPolicy(signal)
      if (actor?.signal.aborted || signal.aborted) return empty
      const profiles: HostCliInventory['profiles'] = []
      for (const workspace of workspaces) {
        for (const adapter of Object.values(tools)) {
          const profile = workspace.profiles[adapter]
          if (!profile) continue
          const usesApprovedLauncher = path.basename(profile.executable).toLowerCase() ===
            adapter + (process.platform === 'win32' ? '.exe' : '')
          profiles.push({
            adapter, workspaceId: workspace.workspaceId, version: profile.version,
            readOnly: usesApprovedLauncher && profile.readOnly === true,
            controlledWrite: usesApprovedLauncher && adapter !== 'agy' && profile.controlledWrite === true &&
              !!(workspace.worktreeDirectory || options.workspaceService),
            busy: adapter === 'agy' && agyReservation?.owner === reservationOwner ? true : null,
            pin: digest(JSON.stringify([workspace.workspaceId, workspace.root, workspace.worktreeDirectory, workspace.taskBookDirectory,
              adapter, profile.executable, profile.sha256, profile.version, profile.readOnly, profile.controlledWrite,
              profile.restrictedMode, profile.dshProfile, profile.allowNativeSubagents])),
          })
        }
      }
      return profiles.length ? { source, enabled: admissionDenied(options.deviceId) === undefined, profiles }
        : { ...empty, status: 'host_config_missing' }
    } catch (error) {
      if (actor?.signal.aborted || signal.aborted) return empty
      return { ...empty, status: (error as NodeJS.ErrnoException)?.code === 'ENOENT'
        ? 'host_config_missing' : 'host_config_unavailable' }
    }
  }

  async function execute(claim: WorkflowClaim, signal: AbortSignal, publish: (text: string) => void): Promise<WorkflowCompletion> {
    if (!eligible(claim)) return failure(claim, admissionDenied(claim.node.target?.deviceId ?? '') ?? 'host_cli_not_eligible')
    if (signal.aborted || claim.leaseUntilMs <= Date.now()) return failure(claim, 'host_cli_lease_expired')
    const target = claim.node.target!
    const adapter = tools[target.tool]
    const mode: HostCliMode = target.permission === 'worktree' ? 'controlled_write' : 'read_only'
    const allowNativeSubagents = target.allowNativeSubagents === true
    let worktreeRoot: string | undefined
    let activeKey: string | undefined
    let running = false
    let managed: Awaited<ReturnType<NonNullable<Settings['workspaceService']>['resolveCliWorkspace']>> | undefined
    let workspaceUncertain = false
    let releaseAgy: (() => void) | undefined
    if (adapter === 'agy') {
      if (agyReservation?.owner !== reservationOwner) {
        releaseAgy = await reserveAgySlot()
        if (!releaseAgy) return failure(claim, 'host_cli_agy_slot_unavailable')
      }
      if (agyExecuting) {
        releaseAgy?.()
        return failure(claim, 'host_cli_agy_slot_unavailable')
      }
      agyExecuting = true
    }
    try {
      const workspace = (await config(signal)).find(item => item.workspaceId === target.workspaceId)
      const profile = workspace?.profiles[adapter]
      if (!workspace || !profile || (mode === 'read_only' ? !profile.readOnly : !profile.controlledWrite) ||
          (allowNativeSubagents && !profile.allowNativeSubagents) ||
          (adapter !== 'codex' && (profile.restrictedMode !== mode || !!profile.allowNativeSubagents !== allowNativeSubagents))) {
        return failure(claim, 'host_cli_profile_not_approved')
      }
      const root = await canonical(workspace.root, 'directory')
      let prompt = await taskBookText(claim, workspace, signal)
      if (!options.allowsText(prompt)) return failure(claim, 'host_cli_task_book_denied')
      if (claim.workspace) {
        if (!options.workspaceService) return failure(claim, 'host_cli_workspace_unavailable')
        managed = await options.workspaceService.resolveCliWorkspace({ ...claim.workspace, runId: claim.runId, sourceRoot: root,taskBook:prompt,
          consumer:{tool:target.tool,device:target.deviceId,includeExperience:target.includeExperience!==false} })
        if (!samePath(root, managed.sourceRoot)) return failure(claim, 'host_cli_workspace_profile_mismatch')
        const context = workspaceContextPrompt(
          managed.context.taskContext?.join('')===prompt?{...managed.context,taskContext:[]}:managed.context,adapter,options.allowsText)
        if (context && options.allowsText(prompt + context)) prompt += context
      }
      // Bind native resume identifiers to adapter + device + workspace.
      const sessionNamespace = digest(JSON.stringify([...(compartment && actor ? [actor.tenantId,actor.actorUserId] : []),
        options.deviceId, target.workspaceId, adapter,
        ...(claim.laneId ? [claim.laneId, profile.sha256, profile.version, target.permission] : []),
        ...(managed ? [managed.slotId] : [])])).slice(0, 32)
      const resumePrefix = 'cli-' + sessionNamespace + ':'
      const sessionId = target.continueSession && claim.sessionRef?.startsWith(resumePrefix)
        ? claim.sessionRef.slice(resumePrefix.length) : undefined
      if (target.continueSession && !sessionId) return failure(claim, 'host_cli_resume_binding_mismatch')
      if (signal.aborted || claim.leaseUntilMs <= Date.now()) return failure(claim, 'host_cli_lease_expired')
      if (mode === 'controlled_write' && managed) {
        worktreeRoot = managed.worktreeRoot
      } else if (mode === 'controlled_write') {
        const key = root + '\0' + claim.runId
        activeKey = process.platform === 'win32' ? key.toLowerCase() : key
        if (activeWorktrees.has(activeKey)) {
          activeKey = undefined
          return failure(claim, 'host_cli_worktree_busy')
        }
        activeWorktrees.add(activeKey)
        const previous = paths.get(key)
        if (previous && (!workspace.worktreeDirectory || !samePath(path.join(workspace.worktreeDirectory, claim.runId), previous))) {
          return failure(claim, 'host_cli_worktree_binding_mismatch')
        }
        if (!previous && paths.size >= 4096) return failure(claim, 'host_cli_worktree_capacity')
        worktreeRoot = await ensureWorktree(workspace, root, claim.runId, signal)
        paths.set(key, worktreeRoot)
      }
      let reviewRoot = mode === 'read_only' && managed ? managed.worktreeRoot : root
      if (!managed && mode==='read_only' && workspace.worktreeDirectory && runIdPattern.test(claim.runId)) {
        const existing=await lstat(path.join(workspace.worktreeDirectory,claim.runId)).catch(error=>{
          if(error.code!=='ENOENT') throw error
        })
        if (existing || paths.has(root+'\0'+claim.runId)) {
          reviewRoot=await ensureWorktree(workspace,root,claim.runId,signal,false)
        }
      }
      const experience: string[] = []
      if (!managed && target.includeExperience && adapter === 'codex' && options.experience) {
        let remaining = 400
        for (const entry of (await options.experience(claim)).slice(0, 3)) {
          const cost = Buffer.byteLength(entry)
          if (cost && cost <= remaining && !entry.includes('\0') && options.allowsText(entry)) {
            experience.push(entry)
            remaining -= cost
          }
        }
      }
      const ciHead = mode === 'read_only' && workspace.ci ? await cleanHead(reviewRoot, signal).catch(() => undefined) : undefined
      let final: string | undefined
      running = true
      const native = await registry.run({
        adapter, mode, workspaceRoot: reviewRoot, prompt, signal, expiresAt: claim.leaseUntilMs, modelEgress: true,
        responseFormat: claim.phase === 'plan' ? 'plan' : 'handoff',
        allowNativeSubagents,
        ...(experience.length ? { experience } : {}),
        runId: claim.runId, ...(worktreeRoot === undefined ? {} : { worktreeRoot }),
        ...(managed ? { workspaceSlotId: managed.slotId, ...(managed.childId ? { workspaceChildId: managed.childId } : {}) } : {}),
        ...(sessionId === undefined ? {} : { sessionId }),
        profile: {
          executable: profile.executable, sha256: profile.sha256, version: profile.version,
          ...(profile.restrictedMode ? { restrictedMode: profile.restrictedMode, nativeSubagents: !!profile.allowNativeSubagents } : {}),
          ...(profile.dshProfile ? { dshProfile: profile.dshProfile } : {}),
          authorize: async facts => {
            if (admissionDenied(target.deviceId) || facts.adapter !== adapter || facts.mode !== mode || facts.allowNativeSubagents !== allowNativeSubagents ||
                !samePath(facts.workspaceRoot, worktreeRoot ?? reviewRoot)) return false
            const current = (await config(signal)).find(item => item.workspaceId === target.workspaceId)
            return JSON.stringify(current) === JSON.stringify(workspace) && (!managed || await managed.check())
          },
          ...(adapter === 'agy' ? { agyIdle: inspectSlot } : {}),
        },
        allowLiveText: options.allowsText,
        onLive: text => { if (!signal.aborted) publish(text) },
        onFinal: text => { final = text },
      })
      workspaceUncertain = native.status === 'unknown' || signal.aborted
      const artifacts = ['sha256:' + native.evidenceSha256]
      if (native.status !== 'succeeded') return {
        leaseId: claim.leaseId, status: native.status === 'unknown' ? 'unknown' : 'failure',
        ...(native.status === 'failed' && native.notStarted ? { notStarted: true } : {}),
        output: { errors: [native.reason], artifacts },
      }
      if (signal.aborted) return failure(claim, 'host_cli_outcome_interrupted', 'unknown')
      if (claim.phase === 'plan' && !final) return failure(claim, 'host_cli_plan_missing')
      // Only explicit handoff JSON and approved plan text may become workflow state.
      let handoff = validateHandoff({})
      if (claim.phase !== 'plan' && final?.trimStart().startsWith('{') && options.allowsText(final)) {
        try {
          const payload = JSON.parse(final) as { summary?: unknown; taskBook?: unknown; verdict?: unknown }
          const data: Record<string, unknown> = {}
          for (const field of ['summary', 'taskBook', 'verdict'] as const) if (payload[field] !== undefined) data[field] = payload[field]
          if (typeof payload.taskBook === 'string') {
            // The native author supplies the words. The host supplies the digest.
            data.taskBook = { content: payload.taskBook, sha256: digest(payload.taskBook) }
          }
          handoff = validateHandoff(data)
        } catch { /* Keep the native receipt and omit unverified handoff fields. */ }
      }
      const plan: WorkflowTaskBook | undefined = claim.phase === 'plan' && final
        ? validateTaskBook({ content: final, sha256: digest(final) }) : undefined
      const observedSession = native.sessionId && resumePrefix.length + native.sessionId.length <= 128
        ? resumePrefix + native.sessionId : undefined
      let ciGreen: boolean | undefined
      if (ciHead && workspace.ci) {
        const policyBeforeQuery = (await config(signal)).find(item => item.workspaceId === target.workspaceId)
        if (JSON.stringify(policyBeforeQuery) === JSON.stringify(workspace) &&
            ciHead === await cleanHead(reviewRoot, signal).catch(() => undefined)) {
          ciGreen = await readPlatformCiEvidence(workspace.ci, ciHead, { env: options.env, signal,
            ...(options.fetchCi ? { fetch: options.fetchCi } : {}),
          })
          if (ciHead !== await cleanHead(reviewRoot, signal).catch(() => undefined)) ciGreen = undefined
        }
      }
      const changedFiles = worktreeRoot || reviewRoot !== root ? (await pendingFiles(worktreeRoot ?? reviewRoot, signal))
        .filter(name => Buffer.byteLength(name) <= 512 && options.allowsText(name)).flatMap(name => {
          try { validateHandoff({ changedFiles: [name] }); return [name] } catch { return [] }
        }).slice(0, 16) : []
      return { leaseId: claim.leaseId, status: 'success', output: {
        ...handoff, ...(plan ? { taskBook: plan } : {}), artifacts, exitCode: 0,
        ...(observedSession ? { sessionRef: observedSession } : {}),
        ...(changedFiles.length ? { changedFiles } : {}),
        ...(ciGreen === undefined ? {} : { ciGreen }),
      } }
    } catch {
      workspaceUncertain = running
      const unknown = running || (!managed && worktreeRoot !== undefined)
      return failure(claim, unknown ? 'host_cli_outcome_unverified' : 'host_cli_admission_failed', unknown ? 'unknown' : 'failure')
    } finally {
      try { await managed?.release(workspaceUncertain).catch(() => { /* An unresolved slot stays unavailable. */ }) }
      finally {
        if (activeKey) activeWorktrees.delete(activeKey)
        if (adapter === 'agy') agyExecuting = false
        releaseAgy?.()
      }
    }
  }
  return { eligible, execute, reserveAgySlot, inventoryPolicy, close: () => registry.close?.() }
}
