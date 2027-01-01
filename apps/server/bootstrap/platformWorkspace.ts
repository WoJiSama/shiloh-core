import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, rename, rmdir, unlink, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { WorkflowRun } from '../../../packages/core/contracts/workflows.js'
import { requireHost, type HostFence } from '../../../packages/core/storage-sql/execution/infrastructure/platformHost.js'
import { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { platformHostActor, type HostActorOptions } from './platformHostActor.js'
import { safeRepositoryText } from './repositoryGit.js'
import { addWorkspaceExclude, mountWorkspaceAssets, readWorkspaceAssets, validateWorkspaceContext, workspaceAssetNamespace,
  type WorkspaceConsumer, type WorkspaceContext, type WorkspaceContextProvider } from './platformWorkspaceAssets.js'
import { canCloneWorkspaceRemote, checkGitIdle, cloneWorkspaceRemote, contains, missing, normalizeWorkspaceRemote,
  safePath, samePath, shaPattern, snapshotWorkspaceRepository, verifyBasis, verifyRepository, verifySnapshotBasis,
  verifyWindowsWorkspaceIdle, verifyWorktreePath, workspaceGit, workspaceStatus } from './platformWorkspaceGit.js'

export type { WorkspaceContextProvider } from './platformWorkspaceAssets.js'
const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const runIdentifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/u
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const statusReady = 'idle'
const slotAvailable = (status: string) => status === statusReady || status === 'dirty'
const busySlots = ['active', 'initializing', 'merging', 'reviewing', 'reassigning', 'expiring', 'cleaning']
const recoverableSlot = (status: string) => ['unknown', 'creating', 'quarantined', ...busySlots].includes(status)
const workspaceProcess = randomUUID()
const tables = {
  repository: 'project_repositories', workspace: 'project_workspaces', slot: 'project_slots', operation: 'project_operations',
} as const
type Table = (typeof tables)[keyof typeof tables]
type RecordRow = { record_id: string; state_code: string; revision_no: number | bigint; updated_ms: number | bigint; payload_json: string }
type RecordData<T> = { id: string; status: string; revision: number; updatedMs: number; data: T }
type Repository = { repositoryId: string; remote: string; basis: string; baseline?:string; location?: string;
  identity?: string; bare?: true; sourceIdentity?: string; sourceKey?: string }
type Project = { projectId: string; repositoryIds: string[]; assetRepositoryId?: string }
type Checkout = { repositoryId: string; root: string; branch: string; basis: string }
type SlotHolder = { hostId: string; ownerUserId: string; generation: number } | { processId: string }
type Slot = { slotId: string; projectId: string; runId: string; childId?: string; root: string; repositories: Checkout[];
  initialized?: true; assetSha256?: string; relocatedRepositoryIds?: string[]; archivedInPlace?: true; holder?: SlotHolder }
type RecoveryIssue = 'active' | 'directoryMissing' | 'directoryUnverified' | 'checkoutMissing' |
  'checkoutUnverified' | 'gitBusy' | 'windowsBusy' | 'contextUnverified'
type RecoveryCheckout = {
  repositoryId: string; issue?: RecoveryIssue; head?: string; changes?: string[]; changeCount?: number; unpushed?: boolean
}
const activePreparations = new WeakMap<SqlDatabase, Map<string, Set<string>>>()
type Cleanup = { slotId: string; slotVersion: number; fingerprint: string; dirty: boolean; expiresAt: number }
type FactsProposal = { projectId: string; architecture: string; expectedRevision: number; kind: 'facts' }
type LessonProposal = { projectId: string; summary: string; criteria: { repositoryId: string; path: string; keywords: string[] }; kind: 'lesson' }
type Proposal = FactsProposal | LessonProposal
type ExperienceLibrary = {
  drafts: (Omit<LessonProposal, 'projectId' | 'kind'> & { id: string; bucket: 'repo_lesson' })[]
  entries: unknown[]
}
type WorkspaceRequest = { consumer?:WorkspaceConsumer; taskBook?:string; projectId: string; repositoryId: string; runId: string; slotId?: string; childId?: string; fresh?: boolean; sourceRoot?: string }
type SubtaskReview = { projectId: string; runId: string; childId: string; repositoryId: string; merge: boolean; deadline?: number; signal?: AbortSignal }
type Options = HostActorOptions & {
  db: SqlDatabase
  env: NodeJS.ProcessEnv
  scope: DataScope
  now?: () => number
  hostFence?: HostFence
  contextProvider?: WorkspaceContextProvider
  allowsText?: (text: string) => boolean
  /** Optional additional host admission check for external processes on Windows. */
  verifyWindowsIdle?: (root: string) => Promise<boolean>
}

const id = (value: unknown) => {
  if (typeof value !== 'string' || !identifier.test(value) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(value)) throw new Error('workspace_identifier_invalid')
  return value
}
const runId = (value: unknown) => {
  if (typeof value !== 'string' || !runIdentifier.test(value)) throw new Error('workspace_run_invalid')
  return value
}
const sha = (value: unknown) => {
  if (typeof value !== 'string' || !shaPattern.test(value)) throw new Error('workspace_commit_invalid')
  return value
}
const array = (value: unknown) => {
  if (!Array.isArray(value) || !value.length || value.length > 12) throw new Error('workspace_repositories_invalid')
  const result = value.map(id)
  if (new Set(result).size !== result.length) throw new Error('workspace_repositories_invalid')
  return result
}
const confirmed = (input: unknown) => {
  if (input !== true) throw new Error('workspace_owner_confirmation_required')
}
function text(value: unknown, maximum: number) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > maximum) throw new Error('workspace_input_invalid')
  return value
}
function parse<T>(row: RecordRow): RecordData<T> {
  const revision = Number(row.revision_no)
  const updatedMs = Number(row.updated_ms)
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(updatedMs)) throw new Error('workspace_state_invalid')
  return { id: row.record_id, status: row.state_code, revision, updatedMs, data: JSON.parse(row.payload_json) as T }
}
const slotKey = (project: string, run: string, child?: string) => 'slot-' + hash(JSON.stringify([project, run.toLowerCase(), child])).slice(0, 48)
const branchName = (run: string, child?: string) => child ? `shiloh/subtask/${run}/${child}` : `shiloh/run/${run}`
const noStatus = (state: string) => state.length === 0
const mountManifest = (slot: Slot) => ({ version: 1, projectId: slot.projectId, runId: slot.runId, slotId: slot.slotId,
  repositoryIds: slot.repositories.map(repo => repo.repositoryId) })

export function createPlatformWorkspaceService(options: Options) {
  const { db, env, scope } = options
  const now = options.now ?? Date.now
  const owner = [scope.tenantId, scope.ownerUserId] as const
  const access = platformHostActor(options, scope)
  const host = options.hostFence
  const holder: SlotHolder = host
    ? { hostId: host.hostId, ownerUserId: host.hostScope?.ownerUserId ?? scope.ownerUserId, generation: host.generation }
    : { processId: workspaceProcess }
  const ownerDirectory = hash(JSON.stringify(owner)).slice(0, 32)
  const documents = new ScopedDocuments(db, scope)
  const coordinatorMerges = new Map<string, Promise<unknown>>()
  const preparations = new Map<string, Promise<Slot>>()
  const preparing = activePreparations.get(db) ?? new Map<string, Set<string>>()
  activePreparations.set(db, preparing)
  const preparationKey = (projectId: string, run: string) => JSON.stringify([...owner, projectId, run.toLowerCase()])
  const scanCandidates = new Map<string, { repositoryId: string; location: string; identity: string; expiresAt: number }>()
  const scopeFilter = 'tenant_id=? AND owner_user_id=?'
  function requireWorkspace() {
    if (!access.workspace) throw new Error('workspace_forbidden')
  }
  function requireScan() {
    requireWorkspace()
    if (!access.scan) throw new Error('workspace_scan_forbidden')
  }
  async function get<T>(table: Table, recordId: string) {
    requireWorkspace()
    const row = await db.one<RecordRow>(`SELECT record_id,state_code,revision_no,updated_ms,payload_json FROM ${table} WHERE ${scopeFilter} AND record_id=?`, [...owner, recordId])
    return row ? parse<T>(row) : undefined
  }
  async function required<T>(table: Table, recordId: string) {
    const row = await get<T>(table, recordId)
    if (!row) throw new Error('workspace_record_missing')
    return row
  }
  async function list<T>(table: Table) {
    requireWorkspace()
    const rows = await db.query<RecordRow>(`SELECT record_id,state_code,revision_no,updated_ms,payload_json FROM ${table} WHERE ${scopeFilter} ORDER BY updated_ms,record_id`, owner)
    return rows.map(row => parse<T>(row))
  }
  async function insert<T>(table: Table, recordId: string, status: string, data: T, sql: SqlExecutor = db) {
    const updatedMs = now()
    await sql.execute(`INSERT INTO ${table} (tenant_id,owner_user_id,actor_user_id,record_id,state_code,revision_no,updated_ms,payload_json) VALUES (?,?,?,?,?,?,?,?)`,
      [...owner, scope.actorUserId, recordId, status, 1, updatedMs, JSON.stringify(data)])
    return { id: recordId, status, revision: 1, updatedMs, data }
  }
  async function change<T>(table: Table, current: RecordData<T>, status: string, data = current.data, sql: SqlExecutor = db) {
    const updatedMs = now()
    const changed = await sql.execute(`UPDATE ${table} SET actor_user_id=?,state_code=?,revision_no=?,updated_ms=?,payload_json=? WHERE ${scopeFilter} AND record_id=? AND revision_no=? AND state_code=?`,
      [scope.actorUserId, status, current.revision + 1, updatedMs, JSON.stringify(data), ...owner, current.id, current.revision, current.status])
    if (changed !== 1) throw new Error('workspace_operation_conflict')
    return { id: current.id, status, revision: current.revision + 1, updatedMs, data }
  }
  function withoutHolder(slot: Slot) {
    const { holder: _holder, ...data } = slot
    return data
  }
  function changeSlot(row: RecordData<Slot>, status: string, data = row.data, sql: SqlExecutor = db) {
    return change(tables.slot, row, status,
      status === 'creating' || busySlots.includes(status) ? data : withoutHolder(data), sql)
  }
  async function globalManagedRoot() {
    if (!env.SHILOH_WORKSPACE_MANAGED_ROOT) throw new Error('workspace_managed_root_unconfigured')
    return (await safePath(env.SHILOH_WORKSPACE_MANAGED_ROOT, 'directory')).path
  }
  async function ownerRoot(root: string, create: boolean) {
    if (access.rootLayout) return root
    for (const name of ['.workspace-users', ownerDirectory]) {
      root = path.join(root, name)
      if (create) await mkdir(root, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      await safePath(root, 'directory')
    }
    return root
  }
  async function managedRoot() {
    requireWorkspace()
    return ownerRoot(await globalManagedRoot(), true)
  }
  async function scanRoots() {
    requireScan()
    const roots = (env.SHILOH_WORKSPACE_SCAN_ROOTS ?? '').split(path.delimiter).filter(Boolean)
    if (roots.length > 12) throw new Error('workspace_scan_roots_invalid')
    return Promise.all(roots.map(async root => (await safePath(root, 'directory')).path))
  }
  async function cacheRoot(create = false) {
    const explicit = env.SHILOH_WORKSPACE_REPO_CACHE_ROOT
    async function checkPrivate(location: string) {
      const current = await safePath(location, 'directory')
      if (process.platform !== 'win32' && ((await lstat(location)).mode & 0o077) !== 0) throw new Error('workspace_cache_permissions')
      return current.path
    }
    if (explicit) return ownerRoot(await checkPrivate(explicit), create)
    const home = (await safePath(os.homedir(), 'directory')).path
    let current = home
    for (const component of ['.shiloh', 'repo-cache']) {
      current = path.join(current, component)
      if (create) await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      await safePath(current, 'directory')
    }
    return ownerRoot(await checkPrivate(current), create)
  }
  async function enforceIsolation(location: string) {
    const managed = await globalManagedRoot()
    if (contains(location, managed) || contains(managed, location)) throw new Error('workspace_roots_overlap')
  }
  function repositoryView(data: Repository) {
    if (access.trusted) return data
    const { repositoryId, remote, basis, baseline } = data
    return { repositoryId, remote, basis, ...(baseline ? { baseline } : {}) }
  }
  function slotView(slot: Slot) {
    const { root, repositories, holder: _holder, ...data } = slot
    return { ...data, ...(access.trusted ? { root } : {}), repositories: repositories.map(({ root: checkoutRoot, ...checkout }) =>
      ({ ...checkout, ...(access.trusted ? { root: checkoutRoot } : {}) })) }
  }
  const sourceKey = (location: string) => hash(process.platform === 'win32' ? location.toLowerCase() : location)
  const cacheLocation = (root: string, repositoryId: string) => path.join(root,
    (access.rootLayout ? hash(JSON.stringify([owner, repositoryId])) : hash(repositoryId).slice(0, 32)) + '.git')
  async function resolveBase(root:string,registration:Repository) {
    if(registration.basis) { await verifyBasis(root,registration.basis);return registration.basis }
    if(!registration.baseline) throw new Error('workspace_base_required')
    const branch='refs/heads/'+registration.baseline
    await workspaceGit(root,['check-ref-format',branch])
    const commit=sha((await workspaceGit(root,['rev-parse','--verify',branch+'^{commit}'])).trim())
    await verifyBasis(root,commit)
    return commit
  }
  async function repository(repositoryId: string) {
    const row = await required<Repository>(tables.repository, id(repositoryId))
    if (row.status !== 'bound' || !row.data.location) throw new Error('workspace_repository_unbound')
    const { data } = row
    if (data.bare) {
      if (!samePath(data.location!, cacheLocation(await cacheRoot(), repositoryId))) {
        throw new Error('workspace_cache_binding_mismatch')
      }
    } else if (!access.trusted || !(await scanRoots()).some(root => contains(root, data.location!))) {
      throw new Error('workspace_repository_root_unapproved')
    }
    await enforceIsolation(data.location!)
    const git = await verifyRepository(data.location!, data.remote, data.bare)
    if (git.identity !== data.identity) throw new Error('workspace_repository_identity_changed')
    const basis=await resolveBase(git.root,data)
    return { data:{...data,basis}, git }
  }

  async function registerRepository(input: { repositoryId: unknown; remote: unknown; basis?: unknown; baseline?:unknown }) {
    requireWorkspace()
    const repositoryId = id(input.repositoryId)
    const baseline=input.baseline===undefined?undefined:text(input.baseline,96)
    if(baseline!==undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,95}$/u.test(baseline)) throw new Error('workspace_branch_invalid')
    if (!access.trusted && baseline && /^shiloh\//iu.test(baseline)) throw new Error('workspace_branch_invalid')
    if(baseline) await workspaceGit(await managedRoot(),['check-ref-format','refs/heads/'+baseline])
    const data = { repositoryId, remote: normalizeWorkspaceRemote(text(input.remote,1024)),
      basis:baseline && (input.basis===undefined||input.basis==='')?'':sha(input.basis),...(baseline?{baseline}:{}) }
    const existing = await get<Repository>(tables.repository, repositoryId)
    if (existing) {
      if (existing.data.remote !== data.remote || existing.data.basis !== data.basis || existing.data.baseline!==data.baseline) throw new Error('workspace_repository_registration_conflict')
      return repositoryView(existing.data)
    }
    return repositoryView((await insert(tables.repository, repositoryId, 'registered', data)).data)
  }
  async function findScanCandidates(registration: Repository) {
    const { remote } = registration
    const candidates = new Map<string, string>()
    const managed = await globalManagedRoot()
    const queue = (await scanRoots()).map(root => ({ root, depth: 0 }))
    let inspected = 0
    while (queue.length && inspected < 384 && candidates.size < 24) {
      const current = queue.shift()!
      inspected++
      if (contains(managed, current.root) || !(await safePath(current.root, 'directory').catch(() => undefined))) continue
      const dotGit = await lstat(path.join(current.root, '.git')).catch(error => { if (!missing(error)) throw error })
      if (dotGit) {
        try {
          await enforceIsolation(current.root)
          const git = await verifyRepository(current.root, remote)
          const basis = await resolveBase(git.root, registration)
          if (!access.trusted) await verifySnapshotBasis(git.root, basis)
          candidates.set(git.root, git.identity)
        } catch { /* Nonmatching or untrusted repositories are outside the candidate set. */ }
        continue
      }
      if (current.depth >= 3) continue
      const children = await readdir(current.root, { withFileTypes: true })
      const eligible = children.filter(child => child.isDirectory() && !child.isSymbolicLink() && !child.name.startsWith('.') && child.name !== 'node_modules')
        .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 128)
      for (const child of eligible) {
        if (queue.length >= 384) break
        queue.push({ root: path.join(current.root, child.name), depth: current.depth + 1 })
      }
    }
    return candidates
  }
  async function scanRepository(repositoryId: string) {
    requireScan()
    const registration = await required<Repository>(tables.repository, id(repositoryId))
    const found = await findScanCandidates(registration.data)
    const candidates = access.trusted ? [...found.keys()] : [...found].map(([location, identity]) => {
      if (scanCandidates.size >= 256) scanCandidates.delete(scanCandidates.keys().next().value!)
      const token = 'candidate-' + randomUUID()
      scanCandidates.set(token, { repositoryId, location, identity, expiresAt: now() + 15 * 60_000 })
      return token
    })
    return { repositoryId, candidates, canClone: !candidates.length && env.SHILOH_WORKSPACE_ALLOW_CLONE === '1' &&
      canCloneWorkspaceRemote(registration.data.remote, access.trusted) }
  }
  async function bindRepository(input: {repositoryId: string; location: unknown; confirmed?: unknown}) {
    requireScan()
    confirmed(input.confirmed)
    const row = await required<Repository>(tables.repository, id(input.repositoryId))
    const selection = text(input.location, 4096)
    const candidate = access.trusted ? undefined : scanCandidates.get(selection)
    if (candidate && (candidate.repositoryId !== row.id || candidate.expiresAt < now())) throw new Error('workspace_candidate_invalid')
    const location = candidate?.location ?? selection
    if (!path.isAbsolute(location) || !(await scanRoots()).some(root => contains(root, location))) throw new Error('workspace_repository_root_unapproved')
    await enforceIsolation(location)
    if (row.status === 'bound') {
      if (access.trusted ? !row.data.location || !samePath(location, row.data.location) : row.data.sourceKey !== sourceKey(location)) {
        throw new Error('workspace_repository_already_bound')
      }
      return repositoryView((await repository(input.repositoryId)).data)
    }
    if (row.status !== 'registered') throw new Error('workspace_repository_busy')
    const git = await verifyRepository(location, row.data.remote)
    if (candidate && candidate.identity !== git.identity) throw new Error('workspace_candidate_invalid')
    const basis = await resolveBase(git.root,row.data)
    if ((await list<Repository>(tables.repository)).some(other => other.id !== row.id &&
        (other.data.identity === git.identity || other.data.sourceIdentity === git.identity || other.data.location &&
          (contains(other.data.location, git.root) || contains(git.root, other.data.location))))) {
      throw new Error('workspace_repository_alias')
    }
    if (access.trusted) return repositoryView((await change(tables.repository, row, 'bound',
      { ...row.data, location: git.root, identity: git.identity })).data)
    await verifySnapshotBasis(git.root, basis)
    return createCachedRepository(row, async destination => {
      await snapshotWorkspaceRepository(git.root, destination, row.data.remote, basis, row.data.baseline)
      if ((await verifyRepository(git.root, row.data.remote)).identity !== git.identity) throw new Error('workspace_repository_identity_changed')
    }, { sourceIdentity: git.identity, sourceKey: sourceKey(git.root) })
  }
  async function cloneRepository(input: { repositoryId: string; confirmed?: unknown }) {
    requireWorkspace()
    confirmed(input.confirmed)
    const row = await required<Repository>(tables.repository, id(input.repositoryId))
    if (row.status !== 'registered' || env.SHILOH_WORKSPACE_ALLOW_CLONE !== '1' || !canCloneWorkspaceRemote(row.data.remote, access.trusted)) {
      throw new Error('workspace_clone_unavailable')
    }
    if (access.scan && (await findScanCandidates(row.data)).size) throw new Error('workspace_clone_local_candidate_exists')
    return createCachedRepository(row, (location, cache) => cloneWorkspaceRemote(cache, location, row.data.remote, access.trusted))
  }
  async function createCachedRepository(row: RecordData<Repository>, create: (location: string, cache: string) => Promise<unknown>,
    source?: Pick<Repository, 'sourceIdentity' | 'sourceKey'>) {
    const cache = await cacheRoot(true)
    await enforceIsolation(cache)
    if (access.scan && (await scanRoots()).some(root => contains(root, cache) || contains(cache, root))) throw new Error('workspace_roots_overlap')
    const location = cacheLocation(cache, row.id)
    if (await lstat(location).catch(error => { if (!missing(error)) throw error })) throw new Error('workspace_cache_exists')
    const creating = await change(tables.repository, row, 'cloning')
    try {
      await create(location, cache)
      const git = await verifyRepository(location, row.data.remote, true)
      await resolveBase(git.root,row.data)
      return repositoryView((await change(tables.repository, creating, 'bound',
        { ...row.data, ...source, location, identity: git.identity, bare: true })).data)
    } catch (error) {
      await change(tables.repository, creating, 'unknown').catch(() => {})
      throw error
    }
  }

  async function registerWorkspace(input: { projectId: unknown; repositoryIds: unknown; assetRepositoryId?: unknown }) {
    const projectId = id(input.projectId)
    const repositoryIds = array(input.repositoryIds)
    const assetRepositoryId = input.assetRepositoryId === undefined ? undefined : id(input.assetRepositoryId)
    if (assetRepositoryId && repositoryIds.includes(assetRepositoryId)) throw new Error('workspace_asset_repository_must_be_separate')
    const existing = await get<Project>(tables.workspace, projectId)
    if (existing) {
      if (JSON.stringify(existing.data.repositoryIds) !== JSON.stringify(repositoryIds) || existing.data.assetRepositoryId !== assetRepositoryId) {
        throw new Error('workspace_project_registration_conflict')
      }
      return existing.data
    }
    const bound = await Promise.all(repositoryIds.map(repository))
    if (assetRepositoryId) bound.push(await repository(assetRepositoryId))
    if (new Set(bound.map(repo => repo.git.identity)).size !== bound.length) throw new Error('workspace_repository_alias')
    return (await insert(tables.workspace, projectId, 'registered', {
      projectId, repositoryIds, ...(assetRepositoryId ? { assetRepositoryId } : {}),
    })).data
  }

  // User notes can add detail but cannot shadow host or pinned repository rules.
  function compose(...parts:WorkspaceContext[]) {
    const fields=(field:'rules'|'architecture')=>[...new Set(parts.map(part=>part[field]).filter(Boolean))].join('\n')
    const list=(field:'toolMemory'|'taskContext')=>[...new Set(parts.flatMap(part=>part[field]??[]))].slice(0,12)
    return validateWorkspaceContext({rules:fields('rules'),architecture:fields('architecture'),
      toolMemory:list('toolMemory'),taskContext:parts.flatMap(part=>part.taskContext??[])})
  }
  async function projectAssets(project: Project): Promise<WorkspaceContext> {
    if (!project.assetRepositoryId) return {}
    const asset = await repository(project.assetRepositoryId)
    const read = async (name: string) => {
      const object = asset.data.basis + ':' + name
      let size: number
      try { size = Number((await workspaceGit(asset.git.root, ['cat-file', '-s', object])).trim()) }
      catch (error) {
        if ((error as {code?: number}).code === 128) return
        throw error
      }
      if (!Number.isSafeInteger(size) || size < 0 || size > 16 * 1024) throw new Error('workspace_asset_invalid')
      const content = await workspaceGit(asset.git.root, ['cat-file', 'blob', object])
      if (Buffer.byteLength(content) !== size || /[\0\ufffd]/u.test(content) || !safeRepositoryText(content)) {
        throw new Error('workspace_asset_invalid')
      }
      return content
    }
    const [rules, architecture,skills,manifest] = await Promise.all([read('git-rules.md'), read('architecture.md'),read('skills.md'),read('projects.json')])
    return compose(validateWorkspaceContext({rules,architecture}),{architecture:[skills,manifest].filter(Boolean).join('\n')})
  }

  async function acquire(row: RecordData<Slot>, status: string) {
    if (!slotAvailable(row.status)) throw new Error('workspace_slot_unavailable')
    return db.transaction(async tx => {
      if (host) await requireHost(tx, scope, host, now())
      return changeSlot(row, status, { ...row.data, holder }, tx)
    }, { mode: 'write' })
  }
  async function validateSlotRoot(row: RecordData<Slot>, createOwnerRoot = true) {
    const slot = row.data
    const projectId = id(slot.projectId)
    const run = runId(slot.runId)
    const childId = slot.childId === undefined ? undefined : id(slot.childId)
    const currentProject = await required<Project>(tables.workspace, projectId)
    const managed = createOwnerRoot ? await managedRoot() : await ownerRoot(await globalManagedRoot(), false)
    const root = path.join(managed, slot.projectId + '-' + slot.runId + (slot.childId ? '-subtask-' + slot.childId : ''))
    if (!samePath(root, slot.root) || row.id !== slot.slotId || slot.slotId !== slotKey(projectId, run, childId) ||
        JSON.stringify(slot.repositories.map(repo => repo.repositoryId)) !== JSON.stringify(currentProject.data.repositoryIds)) {
      throw new Error('workspace_slot_binding_mismatch')
    }
    await safePath(root, 'directory')
    return root
  }
  async function validateCheckout(slot: Slot, root: string, checkout: Checkout) {
    if (!samePath(checkout.root, path.join(root, id(checkout.repositoryId))) ||
        checkout.branch !== branchName(slot.runId, slot.childId) || !shaPattern.test(checkout.basis)) {
      throw new Error('workspace_checkout_binding_mismatch')
    }
    const bound = await repository(checkout.repositoryId)
    const state = await verifyWorktreePath(checkout.root, bound.git, checkout.branch)
    return { checkout, ...bound, ...state }
  }
  async function validateSlot(row: RecordData<Slot>) {
    const root = await validateSlotRoot(row)
    return Promise.all(row.data.repositories.map(checkout => validateCheckout(row.data, root, checkout)))
  }
  async function proveWindowsIdle(root: string) {
    return process.platform !== 'win32' || await verifyWindowsWorkspaceIdle(root) &&
      (!options.verifyWindowsIdle || await options.verifyWindowsIdle(root))
  }
  async function reuseSlot(row: RecordData<Slot>, requireIdleProof = false) {
    const entries = await validateSlot(row)
    if (requireIdleProof && !await proveWindowsIdle(row.data.root)) {
      throw new Error('workspace_windows_idle_unverified')
    }
    return entries
  }
  type RunRequest = { projectId: string; runId: string; childId?: string; fresh?: boolean }
  async function prepareRun(input: RunRequest) {
    const key = slotKey(id(input.projectId), runId(input.runId), input.childId === undefined ? undefined : id(input.childId))
    const previous = preparations.get(key)
    if (previous) {
      await previous
      return provisionRun(input)
    }
    const pending = provisionRun(input)
    preparations.set(key, pending)
    try { return await pending }
    finally { if (preparations.get(key) === pending) preparations.delete(key) }
  }

  async function provisionRun(input: RunRequest): Promise<Slot> {
    const projectId = id(input.projectId)
    const run = runId(input.runId)
    const childId = input.childId === undefined ? undefined : id(input.childId)
    const slotId = slotKey(projectId, run, childId)
    const existing = await get<Slot>(tables.slot, slotId)
    if (existing && !['reused', 'reused-partial', 'expired-clean'].includes(existing.status)) {
      if (existing.data.runId !== run || !slotAvailable(existing.status)) throw new Error('workspace_slot_unavailable')
      await reuseSlot(existing, true)
      return existing.data
    }
    const project = await required<Project>(tables.workspace, projectId)
    const managed = await managedRoot()
    const root = path.join(managed, projectId + '-' + run + (childId ? '-subtask-' + childId : ''))
    let parent = childId ? await required<Slot>(tables.slot, slotKey(projectId, run)) : undefined
    if (parent && ['reused', 'reused-partial', 'expired-clean'].includes(parent.status)) {
      await prepareRun({ projectId, runId: run })
      parent = await required<Slot>(tables.slot, parent.id)
    }
    if (parent && !slotAvailable(parent.status) && parent.status !== 'active') throw new Error('workspace_parent_unavailable')
    const parentEntries = parent ? await validateSlot(parent) : undefined
    const sources = await Promise.all(project.data.repositoryIds.map(repository))
    const branch = branchName(run, childId)
    const data: Slot = { slotId, projectId, runId: run, ...(childId ? { childId } : {}), root,
      repositories: sources.map((source, index) => ({ repositoryId: source.data.repositoryId, root: path.join(root, source.data.repositoryId),
        branch, basis: existing?.data.repositories[index]?.basis ?? parentEntries?.[index]?.head ?? source.data.basis })) }
    if (existing && (existing.data.runId !== run || existing.data.root !== root ||
        JSON.stringify(existing.data.repositories) !== JSON.stringify(data.repositories))) throw new Error('workspace_slot_binding_mismatch')
    const previousRelocated = new Set(existing?.data.relocatedRepositoryIds)
    const prepKey = preparationKey(projectId, run)
    const reservations = preparing.get(prepKey) ?? new Set<string>()
    if (reservations.has(slotId)) throw new Error('workspace_slot_unavailable')
    reservations.add(slotId)
    preparing.set(prepKey, reservations)
    let creating: RecordData<Slot> | undefined
    try {
      creating = await db.transaction(async tx => {
        if (host) await requireHost(tx, scope, host, now())
        const creatingData = { ...data, holder }
        return existing ? changeSlot(existing, 'creating', creatingData, tx) :
          insert(tables.slot, slotId, 'creating', creatingData, tx)
      }, { mode: 'write' })
      if (existing?.status !== 'reused-partial') await mkdir(root, { mode: 0o700 })
      await safePath(root, 'directory')
      const reused = !existing && !input.fresh && !childId ? await reuseCleanCheckout(creating) : new Set<string>()
      for (const [index, source] of sources.entries()) {
        const checkout = data.repositories[index]!
        if (reused.has(checkout.repositoryId)) continue
        if (existing?.status === 'reused-partial' && !previousRelocated.has(checkout.repositoryId)) {
          await verifyWorktreePath(checkout.root, source.git, checkout.branch)
          continue
        }
        await checkGitIdle(source.git.common, source.git.common)
        await verifyBasis(source.git.root, checkout.basis)
        if (existing) {
          if ((await workspaceGit(source.git.root, ['rev-parse', '--verify', 'refs/heads/' + branch])).trim() !== checkout.basis) {
            throw new Error('workspace_reused_head_changed')
          }
          await workspaceGit(source.git.root, ['worktree', 'add', '--', checkout.root, branch])
        } else await workspaceGit(source.git.root, ['worktree', 'add', '-b', branch, '--', checkout.root, checkout.basis])
      }
      await validateSlot(creating)
      const ready = await changeSlot(creating, await slotCondition(creating))
      await expireCleanSlots(ready.id).catch(() => {})
      return ready.data
    } catch (error) {
      if (creating) await changeSlot(creating, 'unknown').catch(() => {})
      throw error
    } finally {
      reservations.delete(slotId)
      if (!reservations.size) preparing.delete(prepKey)
    }
  }

  async function resolveCliWorkspace(request: WorkspaceRequest) {
    const projectId = id(request.projectId)
    const run = runId(request.runId)
    const childId = request.childId === undefined ? undefined : id(request.childId)
    const slotId = slotKey(projectId, run, childId)
    const repositoryId = id(request.repositoryId)
    if (request.slotId !== undefined && request.slotId !== slotId) throw new Error('workspace_slot_binding_mismatch')
    const project = await required<Project>(tables.workspace, projectId)
    if (!project.data.repositoryIds.includes(repositoryId)) throw new Error('workspace_repository_not_in_project')
    if (request.sourceRoot && !samePath(request.sourceRoot, (await repository(repositoryId)).git.root)) {
      throw new Error('workspace_profile_binding_mismatch')
    }
    if (childId && !(await get<Slot>(tables.slot, slotKey(projectId, run)))) await prepareRun({ projectId, runId: run })
    await prepareRun({ projectId, runId: run, ...(childId ? { childId } : {}), ...(request.fresh ? { fresh: true } : {}) })
    let row = await required<Slot>(tables.slot,slotId)
    const temporary=!row.data.initialized && request.taskBook!==undefined
    if(temporary) {
      const book=request.taskBook!
      if(!book.trim()||Buffer.byteLength(book)>16384||!safeRepositoryText(book)||options.allowsText?.(book)===false)
        throw new Error('workspace_task_context_denied')
      const taskContext:string[]=[]
      let part=''
      for(const ch of book) {
        if(Buffer.byteLength(part+ch)>1024) { taskContext.push(part);part='' }
        part+=ch
      }
      if(part) taskContext.push(part)
      await initializeWorkspace({slotId,context:{taskContext}, ...(request.consumer?{consumer:request.consumer}:{})})
      row=await required<Slot>(tables.slot,slotId)
    }
    const active = await acquire(row, 'active')
    try {
      const entries = await validateSlot(active)
      const selected = entries.find(entry => entry.checkout.repositoryId === repositoryId)
      if (!selected) throw new Error('workspace_repository_not_in_project')
      const stored = active.data.initialized ? await readWorkspaceAssets(selected.checkout.root, {
        ...mountManifest(active.data), repositoryId,
      }) : {}
      if (active.data.assetSha256 && hash(JSON.stringify(stored)) !== active.data.assetSha256) {
        throw new Error('workspace_assets_review_changed')
      }
      const supplied = validateWorkspaceContext(await options.contextProvider?.getWorkspaceContext({
        projectId, runId: run, repositoryIds: entries.map(entry => entry.checkout.repositoryId), ...(request.consumer?{consumer:request.consumer}:{}),
      }))
      const facts = await documents.read<{ architecture: string }>('project_facts', projectId)
      const context = temporary ? stored : compose(supplied,await projectAssets(project.data),facts?.value??{},stored)
      if (request.consumer?.includeExperience === false && context.toolMemory?.length)
        throw new Error('workspace_experience_already_mounted')
      if(!safeRepositoryText(JSON.stringify(context))||options.allowsText?.(JSON.stringify(context))===false) throw new Error('workspace_context_denied')
      let released = false
      return {
        slotId,
        sourceRoot: selected.git.root,
        worktreeRoot: selected.checkout.root,
        childId,
        context,
        check: async () => {
          if (released) return false
          if (host) await requireHost(db, scope, host, now())
          await validateSlot(active)
          return true
        },
        release: async (unknown: boolean) => {
          if (released) return
          released = true
          if (host) await requireHost(db, scope, host, now())
          if(!unknown && temporary) {
            try {
              await detachGenerated(active)
              const {assetSha256:_digest,initialized:_init,...data}=active.data
              const candidate={...active,data}
              const settled=(await inspectSlot(candidate,true,false)).dirty?'dirty':statusReady
              await changeSlot(active, settled, data)
            } catch { await changeSlot(active, 'unknown') }
            return
          }
          const settled = unknown ? 'unknown' : await slotCondition(active).catch(() => 'unknown')
          await changeSlot(active, settled)
        },
      }
    } catch (error) {
      await changeSlot(active, row.status).catch(() => {})
      throw error
    }
  }

  const isAncestor = (root: string, ancestor: string, descendant: string) =>
    workspaceGit(root, ['merge-base', '--is-ancestor', ancestor, descendant]).then(() => true).catch(error => {
      if (error.code !== 1) throw error
      return false
    })

  async function inspectSubtaskDiff(root: string, basis: string, head: string) {
    if (!await isAncestor(root, basis, head)) throw new Error('workspace_subtask_basis_changed')
    const raw = ['--raw', '--full-index', '--abbrev=64', '-z', '--no-renames', '--no-ext-diff', '--no-textconv']
    const commits = (await workspaceGit(root, ['rev-list', '--max-count=33', basis + '..' + head])).trim().split('\n').filter(Boolean)
    if (commits.length > 32 || commits.some(commit => !shaPattern.test(commit))) throw new Error('workspace_subtask_diff_limit')
    const seen = new Set<string>()
    let remainingBytes = 2 * 1024 * 1024
    let remainingEntries = 300
    async function inspect(output: string) {
      const records = output.split('\0')
      if (records.pop() !== '' || records.length % 2 !== 0 || records.length > 200) throw new Error('workspace_subtask_diff_limit')
      remainingEntries -= records.length / 2
      if (remainingEntries < 0) throw new Error('workspace_subtask_diff_limit')
      for (let index = 0; index < records.length; index += 2) {
        const fields = /^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADM])$/u.exec(records[index]!)
        const filename = records[index + 1]!
        if (!fields || Buffer.byteLength(filename) > 400 ||
            /[\u0000-\u001f\u007f\ufffd\\:<>"|?*]/u.test(filename) ||
            filename.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/u.test(part) ||
              /^(?:\.git(?:attributes|modules|config)?$|\.env(?:\.|$)|\.shiloh(?:-workspace)?$|(?:secrets?|credentials?|id_(?:rsa|ed25519))(?:\.|$)|(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$))/iu.test(part)) ||
            !safeRepositoryText(filename)) throw new Error('workspace_subtask_diff_denied')
        if (fields[5] === 'D') continue
        const object = fields[4]!
        if (!shaPattern.test(object)) throw new Error('workspace_subtask_diff_denied')
        if (seen.has(object)) continue
        seen.add(object)
        const size = Number((await workspaceGit(root, ['cat-file', '-s', object])).trim())
        remainingBytes -= size
        if (!Number.isSafeInteger(size) || size < 0 || size > 1024 * 1024 || remainingBytes < 0) throw new Error('workspace_subtask_diff_limit')
        const blob = await workspaceGit(root, ['cat-file', 'blob', object])
        if (Buffer.byteLength(blob) !== size || /[\0\ufffd]/u.test(blob) || !safeRepositoryText(blob)) throw new Error('workspace_subtask_diff_denied')
      }
      return records.length / 2
    }
    const changes = await inspect(await workspaceGit(root, ['diff', ...raw, basis, head, '--']))
    for (const commit of commits) {
      const message = await workspaceGit(root, ['show', '--no-patch', '--format=%B', commit, '--'])
      if (Buffer.byteLength(message) > 16 * 1024 || !safeRepositoryText(message)) throw new Error('workspace_subtask_diff_denied')
      await inspect(await workspaceGit(root, ['diff-tree', '--root', '--no-commit-id', '-r', '-m', ...raw, commit, '--']))
    }
    return changes
  }

  async function performSubtaskReview(input: SubtaskReview) {
    checkReviewAuthority(input)
    const projectId = id(input.projectId)
    const run = runId(input.runId)
    const childId = id(input.childId)
    const repositoryId = id(input.repositoryId)
    const [task, child] = await Promise.all([
      required<Slot>(tables.slot, slotKey(projectId, run)),
      required<Slot>(tables.slot, slotKey(projectId, run, childId)),
    ])
    if (!slotAvailable(task.status) || !slotAvailable(child.status)) throw new Error('workspace_slot_unavailable')
    const [tasks, children] = await Promise.all([validateSlot(task), validateSlot(child)])
    const taskRepo = tasks.find(entry => entry.checkout.repositoryId === repositoryId)
    const childRepo = children.find(entry => entry.checkout.repositoryId === repositoryId)
    if (!taskRepo || !childRepo || taskRepo.git.identity !== childRepo.git.identity ||
        !noStatus(await workspaceStatus(childRepo.checkout.root))) throw new Error('workspace_subtask_review_unavailable')
    const count = await inspectSubtaskDiff(childRepo.checkout.root, childRepo.checkout.basis, childRepo.head)
    const expectedTaskHead = taskRepo.head
    const expectedChildHead = childRepo.head
    if (input.merge) await mergeSubtask({ slotId: child.id, repositoryId, expectedChildHead, expectedTaskHead, confirmed: true,
      ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    else if ((await verifyWorktreePath(childRepo.checkout.root, childRepo.git, childRepo.checkout.branch)).head !== expectedChildHead ||
        (await verifyWorktreePath(taskRepo.checkout.root, taskRepo.git, taskRepo.checkout.branch)).head !== expectedTaskHead) {
      throw new Error('workspace_merge_review_stale')
    }
    const changes = `${count} changed ${count === 1 ? 'file' : 'files'}`
    return { merged: input.merge, expectedTaskHead, expectedChildHead,
      summary: input.merge ? `Integrated the reviewed subtask (${changes}).` : `Subtask review covers ${changes}.` }
  }

  function checkReviewAuthority(input: { deadline?: number; signal?: AbortSignal }) {
    input.signal?.throwIfAborted()
    if (input.deadline !== undefined && (!Number.isSafeInteger(input.deadline) || now() >= input.deadline)) {
      throw new Error('workspace_merge_expired')
    }
  }

  async function reviewSubtask(input: SubtaskReview) {
    if (!input.merge) return performSubtaskReview(input)
    const key = slotKey(id(input.projectId), runId(input.runId))
    const previous = coordinatorMerges.get(key)
    const review = (previous ?? Promise.resolve()).catch(() => {}).then(() => performSubtaskReview(input))
    coordinatorMerges.set(key, review)
    try { return await review }
    finally { if (coordinatorMerges.get(key) === review) coordinatorMerges.delete(key) }
  }

  async function mergeSubtask(input: {
    slotId: string; repositoryId: string; expectedChildHead: string; expectedTaskHead: string; confirmed?: unknown;
    deadline?: number; signal?: AbortSignal
  }) {
    confirmed(input.confirmed)
    checkReviewAuthority(input)
    const childHead = sha(input.expectedChildHead)
    const taskHead = sha(input.expectedTaskHead)
    const repositoryId = id(input.repositoryId)
    const child = await required<Slot>(tables.slot, id(input.slotId))
    if (!child.data.childId) throw new Error('workspace_subtask_required')
    const task = await required<Slot>(tables.slot, slotKey(child.data.projectId, child.data.runId))
    const lockedTask = await acquire(task, 'merging')
    let lockedChild: RecordData<Slot> | undefined
    let mutating = false
    try {
      lockedChild = await acquire(child, 'reviewing')
      const [taskEntries, childEntries] = await Promise.all([validateSlot(lockedTask), validateSlot(lockedChild)])
      const taskRepo = taskEntries.find(entry => entry.checkout.repositoryId === repositoryId)
      const childRepo = childEntries.find(entry => entry.checkout.repositoryId === repositoryId)
      if (!taskRepo || !childRepo || taskRepo.head !== taskHead || childRepo.head !== childHead ||
          taskRepo.git.identity !== childRepo.git.identity) throw new Error('workspace_merge_review_stale')
      const target = taskRepo.checkout.root
      if (!noStatus(await workspaceStatus(target)) || !noStatus(await workspaceStatus(childRepo.checkout.root))) {
        throw new Error('workspace_merge_dirty')
      }
      await inspectSubtaskDiff(childRepo.checkout.root, childRepo.checkout.basis, childHead)
      if (!await isAncestor(target, childRepo.checkout.basis, taskHead)) throw new Error('workspace_subtask_basis_changed')
      let mergedHead = taskHead
      if (!await isAncestor(target, childHead, taskHead)) {
        const tree = (await workspaceGit(target, ['merge-tree', '--write-tree', taskHead, childHead]).catch(() => {
          throw new Error('workspace_merge_conflict')
        })).trim()
        if (!shaPattern.test(tree)) throw new Error('workspace_merge_unverified')
        mergedHead = (await workspaceGit(target, ['-c', 'user.name=Hespera', '-c', 'user.email=workspace@shiloh.invalid',
          'commit-tree', tree, '-p', taskHead, '-p', childHead, '-m', 'Merge reviewed Hespera subtask'])).trim()
        if (!shaPattern.test(mergedHead) ||
            (await verifyWorktreePath(target, taskRepo.git, taskRepo.checkout.branch)).head !== taskHead ||
            (await verifyWorktreePath(childRepo.checkout.root, childRepo.git, childRepo.checkout.branch)).head !== childHead ||
            !noStatus(await workspaceStatus(target))) throw new Error('workspace_merge_review_stale')
        checkReviewAuthority(input)
        const signal = input.deadline === undefined ? input.signal :
          AbortSignal.any([AbortSignal.timeout(Math.max(1, input.deadline - now())), ...(input.signal ? [input.signal] : [])])
        mutating = true
        await workspaceGit(target, ['-c', 'merge.autostash=false', 'merge', '--ff-only', '--no-overwrite-ignore', mergedHead], signal)
        if ((await verifyWorktreePath(target, taskRepo.git, taskRepo.checkout.branch)).head !== mergedHead) throw new Error('workspace_merge_unverified')
      }
      await changeSlot(lockedChild, await slotCondition(lockedChild))
      lockedChild = undefined
      await changeSlot(lockedTask, await slotCondition(lockedTask))
      return { slotId: task.id, childSlotId: child.id, repositoryId, head: mergedHead }
    } catch (error) {
      if (lockedChild) await changeSlot(lockedChild, child.status).catch(() => {})
      await changeSlot(lockedTask, mutating ? 'unknown' : task.status).catch(() => {})
      throw error
    }
  }

  async function initializeWorkspace(input: { slotId: string; context?: unknown; consumer?: WorkspaceConsumer }) {
    const row = await required<Slot>(tables.slot, id(input.slotId))
    const project = await required<Project>(tables.workspace, row.data.projectId)
    const provided = await options.contextProvider?.getWorkspaceContext({
      projectId: row.data.projectId, runId: row.data.runId, repositoryIds: row.data.repositories.map(repo => repo.repositoryId), ...(input.consumer?{consumer:input.consumer}:{}),
    })
    const facts = await documents.read<{ architecture: string }>('project_facts', project.id)
    const context = compose(validateWorkspaceContext(provided),await projectAssets(project.data),facts?.value??{},
      validateWorkspaceContext(input.context))
    const contextText = JSON.stringify(context)
    if (!safeRepositoryText(contextText) || options.allowsText?.(contextText) === false) throw new Error('workspace_context_denied')
    const locked = await acquire(row, 'initializing')
    try {
      const entries = await validateSlot(locked)
      for (const entry of entries) {
        if (await workspaceGit(entry.checkout.root, ['ls-files', '-z', '--', workspaceAssetNamespace])) {
          throw new Error('workspace_asset_namespace_tracked')
        }
        const existing = await lstat(path.join(entry.checkout.root, workspaceAssetNamespace)).catch(error => { if (!missing(error)) throw error })
        if (existing && !row.data.initialized) throw new Error('workspace_asset_namespace_occupied')
      }
      const rootMount = await lstat(path.join(row.data.root, workspaceAssetNamespace)).catch(error => { if (!missing(error)) throw error })
      if (rootMount && !row.data.initialized) throw new Error('workspace_asset_namespace_occupied')
      const manifest = mountManifest(row.data)
      await mountWorkspaceAssets(row.data.root, manifest, context)
      for (const entry of entries) {
        await addWorkspaceExclude(entry.checkout.root, entry.git.common)
        await mountWorkspaceAssets(entry.checkout.root, { ...manifest, repositoryId: entry.checkout.repositoryId }, context)
        await workspaceGit(entry.checkout.root, ['check-ignore', '--quiet', '--', workspaceAssetNamespace + '/manifest.json'])
      }
      await changeSlot(locked, 'dirty', { ...row.data, initialized: true, assetSha256: hash(JSON.stringify(context)) })
      const buckets = (['rules', 'architecture', 'toolMemory', 'taskContext'] as const).filter(key => context[key]?.length)
      return { slotId: row.id, buckets, suggestions: buckets.length ? [] : ['Add reviewed Git rules or workspace architecture.'] }
    } catch (error) {
      await changeSlot(locked, await slotCondition(locked).catch(() => 'unknown')).catch(() => {})
      throw error
    }
  }

  async function snapshotSlot(row: RecordData<Slot>) {
    return inspectSlot(row, true)
  }
  // Only detach intact generated anchors. Changed bytes and extra files stop reclamation.
  async function detachGenerated(row:RecordData<Slot>) {
    const entries=await reuseSlot(row,true)
    const manifest=mountManifest(row.data)
    const mounts=[{root:row.data.root,expected:manifest},...entries.map(({checkout})=>({
      root:checkout.root,expected:{...manifest,repositoryId:checkout.repositoryId}}))]
    const owned:{directory:string;files:{path:string;identity:string;digest:string}[]}[]=[]
    for(const {root,expected} of mounts) {
      const directory=path.join(root,workspaceAssetNamespace)
      await safePath(directory,'directory')
      const files=[]
      for(const name of await readdir(directory)) {
        if(!['manifest.json','git-rules.md','architecture.md','tool-memory.json','task-context.json'].includes(name))
          throw new Error('workspace_mount_extra_file')
        const file=path.join(directory,name)
        const pin=await safePath(file,'file')
        if((await lstat(file)).size>65536) throw new Error('workspace_mount_size')
        files.push({path:file,identity:pin.identity,digest:hash(await readFile(file,'utf8'))})
      }
      const context=await readWorkspaceAssets(root,expected)
      if(hash(JSON.stringify(context))!==row.data.assetSha256) throw new Error('workspace_mount_changed')
      owned.push({directory,files})
    }
    for(const {directory,files} of owned) {
      for(const file of files) {
        if((await safePath(file.path,'file')).identity!==file.identity || hash(await readFile(file.path,'utf8'))!==file.digest)
          throw new Error('workspace_mount_changed')
        await unlink(file.path)
      }
      await rmdir(directory)
    }
  }

  // Reassignment may carry operator-approved ignored directories, never arbitrary
  // ignored files. Deletion previews must still account for their complete contents.
  const approvedCaches = new Set((env.SHILOH_WORKSPACE_CACHE_DIRS ?? '').split(',').map(name => name.trim())
    .filter(name => ['.cache', '.gradle', 'node_modules', 'target'].includes(name)))
  async function trustedCache(root: string, change: string) {
    if (!change.startsWith('!! ') || !change.endsWith('/')) return false
    const name = change.slice(3,-1)
    if (!approvedCaches.has(name)) return false
    const directory = path.join(root, name)
    const pin = await safePath(directory, 'directory')
    let remaining = 20_000
    async function regularTree(dir: string, depth: number): Promise<boolean> {
      if (depth > 64) return false
      for (const item of await readdir(dir, { withFileTypes:true })) {
        if (--remaining < 0 || item.isSymbolicLink() || item.name.toLowerCase() === '.git') return false
        const child = path.join(dir,item.name)
        const info = await lstat(child)
        if (info.isDirectory()) {
          if (!await regularTree(child, depth + 1)) return false
        } else if (!info.isFile() || info.nlink !== 1) return false
      }
      return true
    }
    return await regularTree(directory,0) && (await safePath(directory,'directory')).identity === pin.identity
  }

  async function checkoutChanges(entry: Awaited<ReturnType<typeof validateCheckout>>) {
    const changes = (await workspaceStatus(entry.checkout.root, true)).split('\0').filter(Boolean)
    const remote = entry.head === entry.checkout.basis ? 'basis' :
      (await workspaceGit(entry.checkout.root, ['for-each-ref', '--count=1', '--contains', entry.head, '--format=%(refname)', 'refs/remotes/origin'])).trim()
    return { changes, unpushed: !remote }
  }

  async function inspectSlot(row: RecordData<Slot>, requireIdleProof: boolean, fingerprintContent = requireIdleProof) {
    const entries = await reuseSlot(row, requireIdleProof)
    const details = []
    const indexes = []
    let cached = false
    for (const entry of entries) {
      const state = await checkoutChanges(entry)
      const changes: string[] = []
      for (const change of state.changes) {
        if (!fingerprintContent && await trustedCache(entry.checkout.root, change)) cached = true
        else changes.push(change)
      }
      details.push({ repositoryId: entry.checkout.repositoryId, head: entry.head, changes, unpushed: state.unpushed })
      if (fingerprintContent) indexes.push(hash(await workspaceGit(entry.checkout.root, ['ls-files', '--stage', '-z'])))
    }
    const rootEntries = await readdir(row.data.root)
    const extras = rootEntries.filter(name => !row.data.repositories.some(repo => name === repo.repositoryId))
    const dirty = details.some(entry => entry.unpushed || entry.changes.length) || extras.length > 0
    return { entries, details, extras, dirty, cached, fingerprint: hash(JSON.stringify([details, extras, indexes,
      fingerprintContent && dirty ? await contentFingerprint(row.data) : ''])) }
  }

  async function holderActive(slot: Slot, sql: SqlExecutor) {
    const owner = slot.holder
    if (!owner) return false
    if ('processId' in owner) return owner.processId === workspaceProcess
    return !!await sql.one(`SELECT host_id FROM sql_platform_host WHERE ${scopeFilter}
      AND host_id=? AND generation_no=? AND expires_at>?`,
    [scope.tenantId, owner.ownerUserId, owner.hostId, owner.generation, now()])
  }

  async function relatedWorkActive(target: RecordData<Slot>, sql: SqlExecutor = db) {
    const slot = target.data
    if (preparing.get(preparationKey(slot.projectId, slot.runId))?.size) return true
    if (coordinatorMerges.has(slotKey(slot.projectId, slot.runId))) return true
    const workflow = await sql.one<{ state_code: string; run_json: string }>(`SELECT state_code,run_json FROM workflow_runs
      WHERE ${scopeFilter} AND run_id=?`, [...owner, slot.runId])
    if (workflow) {
      if (workflow.state_code === 'RUNNING' && !busySlots.includes(target.status)) return true
      const run = JSON.parse(workflow.run_json) as Pick<WorkflowRun, 'steps'>
      const at = now()
      if (run.steps?.some(step =>
        (step.mergeState === 'reviewing' && (step.mergeLeaseUntilMs ?? 0) > at) ||
        (step.state === 'RUNNING' && (step.leaseUntilMs ?? 0) > at))) return true
    }
    const executions = await sql.query<{ task_json: string }>(`SELECT t.task_json FROM sql_exec_runs r JOIN sql_exec_tasks t
      ON t.tenant_id=r.tenant_id AND t.owner_user_id=r.owner_user_id AND t.task_id=r.task_id
      WHERE r.tenant_id=? AND r.owner_user_id=? AND r.execution_state IN ('queued','running')`, owner)
    if (executions.some(({ task_json }) => JSON.parse(task_json).correlationId?.toLowerCase() === slot.runId.toLowerCase())) return true
    const activeStatuses = [...busySlots, 'creating']
    const held = await sql.query<{ payload_json: string }>(`SELECT payload_json FROM ${tables.slot}
      WHERE ${scopeFilter} AND state_code IN (${activeStatuses.map(() => '?').join(',')})`, [...owner, ...activeStatuses])
    for (const row of held) {
      const candidate = JSON.parse(row.payload_json) as Slot
      if (candidate.projectId === slot.projectId && candidate.runId.toLowerCase() === slot.runId.toLowerCase() &&
          await holderActive(candidate, sql)) return true
    }
    return false
  }

  function visibleRecoveryPaths(paths: string[]) {
    return paths.slice(0, 100).filter(value => value.length <= 512 && !/[\u0000-\u001f\u007f\ufffd]/u.test(value) &&
      safeRepositoryText(value) && options.allowsText?.(value) !== false)
  }

  async function inspectRecovery(row: RecordData<Slot>) {
    if (!recoverableSlot(row.status)) throw new Error('workspace_slot_unavailable')
    const issues: RecoveryIssue[] = []
    const repositories: RecoveryCheckout[] = []
    let fileCount = 0
    let files: string[] = []
    const slot = row.data
    if (await relatedWorkActive(row)) issues.push('active')
    else {
      let root: string | undefined
      try { root = await validateSlotRoot(row, false) }
      catch (error) { issues.push(missing(error) ? 'directoryMissing' : 'directoryUnverified') }
      if (root) {
        const rootNames = await readdir(root).catch(() => undefined)
        if (!rootNames) issues.push('directoryUnverified')
        else {
          const extras = rootNames.filter(name => !slot.repositories.some(repo => name === repo.repositoryId))
          fileCount = extras.length
          files = visibleRecoveryPaths(extras)
        }
        if (!await proveWindowsIdle(root).catch(() => false)) issues.push('windowsBusy')
        for (const checkout of slot.repositories) {
          const repositoryId = checkout.repositoryId
          let entry: Awaited<ReturnType<typeof validateCheckout>>
          try {
            entry = await validateCheckout(slot, root, checkout)
            const { changes, unpushed } = await checkoutChanges(entry)
            await checkGitIdle(entry.gitDirectory, entry.git.common)
            repositories.push({ repositoryId, head: entry.head, unpushed, changeCount: changes.length,
              changes: visibleRecoveryPaths(changes) })
          } catch (error) {
            const issue = error instanceof Error && error.message === 'workspace_git_busy' ? 'gitBusy' :
              missing(error) ? 'checkoutMissing' : 'checkoutUnverified'
            repositories.push({ repositoryId, issue })
            continue
          }
          if (slot.initialized) {
            try {
              const context = await readWorkspaceAssets(checkout.root, { ...mountManifest(slot), repositoryId })
              if (slot.assetSha256 && hash(JSON.stringify(context)) !== slot.assetSha256) throw new Error('workspace_assets_review_changed')
            } catch { issues.push('contextUnverified') }
          }
        }
        if (slot.initialized) {
          try {
            const context = await readWorkspaceAssets(root, mountManifest(slot))
            if (slot.assetSha256 && hash(JSON.stringify(context)) !== slot.assetSha256) throw new Error('workspace_assets_review_changed')
          } catch { issues.push('contextUnverified') }
        }
      }
    }
    const allVerified = issues.length === 0 && repositories.every(repo => !repo.issue)
    const hasChanges = fileCount > 0 || repositories.some(repo => repo.unpushed || repo.changeCount)
    return { ...slotView(slot), status: row.status, revision: row.revision, updatedMs: row.updatedMs,
      issues: [...new Set(issues)], repositories, files, fileCount,
      dirty: hasChanges ? true : allVerified ? false : null, canReconcile: allVerified,
      canArchive: !issues.includes('active') && !issues.includes('windowsBusy') && !repositories.some(repo => repo.issue === 'gitBusy'),
    }
  }

  async function inspectSlotRecovery(slotId: string) {
    return inspectRecovery(await required<Slot>(tables.slot, id(slotId)))
  }

  async function applySlotRecovery(input: { slotId: string; revision: unknown; decision: unknown; confirmed: unknown }) {
    confirmed(input.confirmed)
    if (input.decision !== 'reconcile' && input.decision !== 'archive') throw new Error('workspace_action_invalid')
    const row = await required<Slot>(tables.slot, id(input.slotId))
    if (row.revision !== input.revision) throw new Error('workspace_recovery_stale')
    const review = await inspectRecovery(row)
    const archiving = input.decision === 'archive'
    if (archiving ? !review.canArchive : !review.canReconcile) throw new Error('workspace_recovery_blocked')
    // Keep damaged checkouts and Git registrations in place. Even a partial checkout may contain an irreplaceable index.
    const status = archiving ? 'archived' : review.dirty ? 'dirty' : statusReady
    const next = archiving ? { ...row.data, archivedInPlace: true as const } : row.data
    await db.transaction(async tx => {
      if (host) await requireHost(tx, scope, host, now())
      if (await relatedWorkActive(row, tx)) throw new Error('workspace_recovery_blocked')
      await changeSlot(row, status, next, tx)
    }, { mode: 'write' })
    return { slotId: row.id, status, ...(archiving ? { archivedInPlace: true } : {}) }
  }

  async function contentFingerprint(slot: Slot) {
    const fingerprint = createHash('sha256')
    let files = 0
    let bytes = 0
    async function visit(directory: string, depth: number) {
      if (depth > 32) throw new Error('workspace_archive_limit')
      const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)
      for (const entry of entries) {
        if (depth === 1 && entry.name === '.git' && slot.repositories.some(repo => samePath(repo.root, directory))) continue
        if (++files > 20_000) throw new Error('workspace_archive_limit')
        const file = path.join(directory, entry.name)
        const info = await lstat(file, { bigint: true })
        if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile() && info.nlink === 1n)) throw new Error('workspace_archive_path_untrusted')
        fingerprint.update(JSON.stringify([path.relative(slot.root, file), info.mode.toString(), info.isDirectory() ? 'directory' : info.size.toString()]))
        if (info.isDirectory()) {
          await visit(file, depth + 1)
          continue
        }
        bytes += Number(info.size)
        if (bytes > 512 * 1024 * 1024) throw new Error('workspace_archive_limit')
        const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const before = await handle.stat({ bigint: true })
          if (info.dev !== before.dev || info.ino !== before.ino || info.mtimeNs !== before.mtimeNs ||
              info.size !== before.size || !before.isFile() || before.nlink !== 1n) throw new Error('workspace_archive_changed')
          const stream = handle.createReadStream({ autoClose: false })
          for await (const chunk of stream) fingerprint.update(chunk)
          const after = await handle.stat({ bigint: true })
          if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
            throw new Error('workspace_archive_changed')
          }
        } finally { await handle.close() }
      }
    }
    await visit(slot.root, 0)
    return fingerprint.digest('hex')
  }

  async function slotCondition(row: RecordData<Slot>) {
    return (await inspectSlot(row, false)).dirty ? 'dirty' : statusReady
  }

  async function reuseCleanCheckout(newSlot: RecordData<Slot>) {
    const wanted = new Map(newSlot.data.repositories.map(repo => [repo.repositoryId, repo]))
    const slots = await list<Slot>(tables.slot)
    const hasChildren = (row: RecordData<Slot>, rows: RecordData<Slot>[]) => rows.some(child => child.data.childId &&
      child.data.runId === row.data.runId && child.data.projectId === row.data.projectId && child.status !== 'archived')
    const overlap = (row: RecordData<Slot>) => row.data.repositories.filter(repo => wanted.get(repo.repositoryId)?.basis === repo.basis).length
    const candidates = slots.filter(row => row.status === statusReady && !row.data.childId && !hasChildren(row, slots) && overlap(row) > 0)
      .sort((a, b) => overlap(b) - overlap(a) || a.updatedMs - b.updatedMs)
    for (const candidate of candidates.slice(0, 12)) {
      const held = await acquire(candidate, 'reassigning').catch(() => undefined)
      if (!held) continue
      let moved = false
      try {
        const snapshot = await inspectSlot(held, true, false).catch(() => undefined)
        if (!snapshot || snapshot.dirty || (snapshot.cached && held.data.projectId !== newSlot.data.projectId) ||
            hasChildren(held, await list<Slot>(tables.slot)) ||
            snapshot.entries.some(repo => repo.head !== repo.checkout.basis)) {
          await changeSlot(held, snapshot?.dirty ? 'dirty' : candidate.status)
          continue
        }
        const relocated = new Set<string>()
        for (const entry of snapshot.entries) {
          const checkout = wanted.get(entry.checkout.repositoryId)
          if (!checkout || checkout.basis !== entry.checkout.basis) continue
          await verifyWorktreePath(entry.checkout.root, entry.git, entry.checkout.branch)
          moved = true
          await workspaceGit(entry.git.root, ['worktree', 'move', '--', entry.checkout.root, checkout.root])
          await workspaceGit(checkout.root, ['switch', '--no-guess', '-c', checkout.branch, checkout.basis])
          relocated.add(checkout.repositoryId)
        }
        const full = relocated.size === held.data.repositories.length
        if (full) await rmdir(held.data.root)
        await changeSlot(held, full ? 'reused' : 'reused-partial',
          { ...held.data, relocatedRepositoryIds: [...relocated] })
        return relocated
      } catch (error) {
        await changeSlot(held, moved ? 'unknown' : candidate.status).catch(() => {})
        if (moved) throw error
      }
    }
    return new Set<string>()
  }

  async function expireCleanSlots(exclude?: string) {
    requireWorkspace()
    const raw = env.SHILOH_WORKSPACE_IDLE_TTL_MS
    const ttl = Number(raw)
    if (!raw || !Number.isSafeInteger(ttl) || ttl < 1_000 || ttl > 30 * 86_400_000) return { expired: [] }
    const slots = await list<Slot>(tables.slot)
    const candidates = slots.filter(row => row.id !== exclude && row.status === statusReady && !row.data.childId &&
      row.updatedMs <= now() - ttl && !slots.some(child => child.data.childId && child.data.projectId === row.data.projectId &&
        child.data.runId === row.data.runId && child.status !== 'archived'))
    const expired = []
    for (const row of candidates.slice(0, 8)) {
      const held = await acquire(row, 'expiring').catch(() => undefined)
      if (!held) continue
      let removing = false
      try {
        const snapshot = await inspectSlot(held, true, false)
        if (snapshot.dirty || snapshot.cached || snapshot.entries.some(repo => repo.head !== repo.checkout.basis) ||
            (await list<Slot>(tables.slot)).some(child => child.data.childId && child.data.projectId === row.data.projectId &&
              child.data.runId === row.data.runId && child.status !== 'archived')) {
          await changeSlot(held, snapshot.dirty ? 'dirty' : statusReady)
          continue
        }
        for (const repo of snapshot.entries) {
          await verifyWorktreePath(repo.checkout.root, repo.git, repo.checkout.branch)
          removing = true
          await workspaceGit(repo.git.root, ['worktree', 'remove', '--', repo.checkout.root])
        }
        await rmdir(held.data.root)
        await changeSlot(held, 'expired-clean')
        expired.push(row.id)
      } catch {
        await changeSlot(held, removing ? 'unknown' : row.status).catch(() => {})
      }
    }
    return { expired }
  }

  async function previewCleanup(slotId: string) {
    const row = await required<Slot>(tables.slot, id(slotId))
    if (!slotAvailable(row.status)) throw new Error('workspace_slot_unavailable')
    const snapshot = await snapshotSlot(row)
    const token = randomUUID()
    await insert<Cleanup>(tables.operation, hash(token), 'cleanup-preview', { slotId: row.id, slotVersion: row.revision,
      fingerprint: snapshot.fingerprint, dirty: snapshot.dirty, expiresAt: now() + 15 * 60_000 })
    return { slotId: row.id, token, dirty: snapshot.dirty, repositories: snapshot.details, files: snapshot.extras,
      archiveRequired: snapshot.dirty }
  }

  async function archiveSlot(row: RecordData<Slot>, snapshot: Awaited<ReturnType<typeof snapshotSlot>>) {
    const parent = path.join(await managedRoot(), '.workspace-archives')
    await mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    await safePath(parent, 'directory')
    const archive = path.join(parent, (access.rootLayout ? row.id + '-' : '') + randomUUID())
    await mkdir(archive, { mode: 0o700 })
    const data = path.join(archive, 'files')
    await mkdir(data, { mode: 0o700 })
    let files = 0
    let bytes = 0
    async function copy(source: string, destination: string, depth: number) {
      if (depth > 32) throw new Error('workspace_archive_limit')
      await safePath(source, 'directory')
      const names = await readdir(source, { withFileTypes: true })
      for (const item of names) {
        if (item.name === '.git' && depth === 1 && row.data.repositories.some(repo => samePath(repo.root, source))) continue
        if (++files > 20_000) throw new Error('workspace_archive_limit')
        const from = path.join(source, item.name)
        const to = path.join(destination, item.name)
        if (item.isDirectory()) {
          await mkdir(to, { mode: 0o700 })
          await copy(from, to, depth + 1)
        } else {
          const pin = await safePath(from, 'file')
          const before = await lstat(from)
          bytes += before.size
          if (bytes > 512 * 1024 * 1024) throw new Error('workspace_archive_limit')
          await copyFile(from, to, constants.COPYFILE_EXCL)
          const copyHandle = await open(to, 'r+')
          try { await copyHandle.sync() } finally { await copyHandle.close() }
          const after = await lstat(from)
          if (before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
              (await safePath(from, 'file')).identity !== pin.identity) throw new Error('workspace_archive_changed')
        }
      }
    }
    await copy(row.data.root, data, 0)
    for (const entry of snapshot.entries) {
      const pack = path.join(archive, entry.checkout.repositoryId + '.bundle')
      await workspaceGit(entry.git.root, ['bundle', 'create', pack, 'refs/heads/' + entry.checkout.branch])
      await safePath(pack, 'file')
      const packHandle = await open(pack, 'r+')
      try { await packHandle.sync() } finally { await packHandle.close() }
      await workspaceGit(entry.git.root, ['bundle', 'verify', pack])
    }
    await mountArchiveManifest(archive, row.data, snapshot)
    return archive
  }

  async function mountArchiveManifest(archive: string, slot: Slot, snapshot: Awaited<ReturnType<typeof snapshotSlot>>) {
    const handle = await open(path.join(archive, 'archive.json'), 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify({ version: 1, slotId: slot.slotId, projectId: slot.projectId,
        runId: slot.runId, fingerprint: snapshot.fingerprint, repositories: snapshot.details }) + '\n')
      await handle.sync()
    } finally { await handle.close() }
    if (process.platform !== 'win32') {
      for (const directory of [archive, path.dirname(archive)]) {
        const descriptor = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try { await descriptor.sync() } finally { await descriptor.close() }
      }
    }
  }

  async function applyCleanup(input: { slotId: string; token: string; archive?: unknown }) {
    const operation = await required<Cleanup>(tables.operation, hash(text(input.token, 128)))
    if (operation.status !== 'cleanup-preview' || operation.data.slotId !== input.slotId ||
        operation.data.expiresAt < now()) throw new Error('workspace_cleanup_preview_invalid')
    const row = await required<Slot>(tables.slot, id(input.slotId))
    if (row.revision !== operation.data.slotVersion) throw new Error('workspace_cleanup_preview_stale')
    if (await relatedWorkActive(row)) throw new Error('workspace_slot_unavailable')
    const locked = await acquire(row, 'cleaning')
    let consuming: RecordData<Cleanup> | undefined
    let mutating = false
    let archive: string | undefined
    try {
      const snapshot = await snapshotSlot(locked)
      if (snapshot.fingerprint !== operation.data.fingerprint) throw new Error('workspace_cleanup_preview_stale')
      if (snapshot.dirty && input.archive !== true) throw new Error('workspace_cleanup_archive_required')
      consuming = await change(tables.operation, operation, 'cleanup-in-progress')
      if (snapshot.dirty) archive = await archiveSlot(locked, snapshot)
      if ((await snapshotSlot(locked)).fingerprint !== snapshot.fingerprint) throw new Error('workspace_cleanup_preview_stale')
      const worktreeArchive = archive ? path.join(archive, 'worktrees') : undefined
      if (worktreeArchive) {
        await mkdir(worktreeArchive, { mode: 0o700 })
        await safePath(worktreeArchive, 'directory')
      }
      mutating = true
      for (const entry of snapshot.entries) {
        await verifyWorktreePath(entry.checkout.root, entry.git, entry.checkout.branch)
        if (worktreeArchive) {
          // Moving through Git retains the real index, staged-only blobs and worktree admin state.
          await safePath(worktreeArchive, 'directory')
          await workspaceGit(entry.git.root, ['worktree', 'move', '--', entry.checkout.root,
            path.join(worktreeArchive, entry.checkout.repositoryId)])
        } else await workspaceGit(entry.git.root, ['worktree', 'remove', '--', entry.checkout.root])
      }
      if ((await readdir(row.data.root)).length === 0) await rmdir(row.data.root)
      else if (archive) {
        await safePath(row.data.root, 'directory')
        await safePath(archive, 'directory')
        await rename(row.data.root, path.join(archive, 'retained-root'))
      } else throw new Error('workspace_cleanup_root_changed')
      await changeSlot(locked, 'archived')
      await change(tables.operation, consuming, 'cleanup-completed')
      return { slotId: row.id, status: 'archived', ...(archive && access.trusted ? { archive } : {}),
        ...(archive && !access.trusted ? { archiveCreated: true } : {}) }
    } catch (error) {
      await changeSlot(locked, mutating ? 'unknown' : row.status).catch(() => {})
      if (consuming) await change(tables.operation, consuming, 'cleanup-failed').catch(() => {})
      throw error
    }
  }

  async function listCleanupCandidates() {
    const candidates = []
    for (const row of (await list<Slot>(tables.slot)).filter(row => row.status === statusReady).slice(0, 64)) {
      const snapshot = await inspectSlot(row, true, false).catch(() => undefined)
      if (snapshot && !snapshot.dirty && !snapshot.cached) candidates.push({ slotId: row.id, updatedMs: row.updatedMs })
    }
    return { candidates }
  }

  function approvedText(value: unknown, maximum: number) {
    const content = text(value, maximum).trim()
    if (!content || /[\0\ufffd]/u.test(content) || !safeRepositoryText(content) || options.allowsText?.(content) === false) {
      throw new Error('workspace_context_denied')
    }
    return content
  }
  async function proposeProjectFacts(input: { projectId: unknown; architecture: unknown }) {
    const project = await required<Project>(tables.workspace, id(input.projectId))
    const architecture = approvedText(input.architecture, 16 * 1024)
    const existing = await documents.read('project_facts', project.id)
    const proposalId = randomUUID()
    const data: FactsProposal = { projectId: project.id, architecture, expectedRevision: existing?.revision ?? 0, kind: 'facts' }
    await insert(tables.operation, proposalId, 'workspace-proposal', data)
    return { proposalId, ...data, status: 'pending' }
  }
  async function proposeRepositoryLesson(input: { projectId: unknown; repositoryId: unknown; summary: unknown; path: unknown; keywords: unknown }) {
    const project = await required<Project>(tables.workspace, id(input.projectId))
    const repositoryId = id(input.repositoryId)
    if (!project.data.repositoryIds.includes(repositoryId)) throw new Error('workspace_repository_not_in_project')
    const location = approvedText(input.path, 400)
    if (location.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/u.test(part))) {
      throw new Error('workspace_lesson_path_invalid')
    }
    if (!Array.isArray(input.keywords) || !input.keywords.length || input.keywords.length > 16) throw new Error('workspace_lesson_keywords_invalid')
    const keywords = [...new Set(input.keywords.map(word => approvedText(word, 64)))]
    const summary = approvedText(input.summary, 1200)
    const proposalId = randomUUID()
    const data: LessonProposal = { projectId: project.id, kind: 'lesson', summary, criteria: { repositoryId, path: location, keywords } }
    await insert(tables.operation, proposalId, 'workspace-proposal', data)
    return { proposalId, ...data, status: 'pending' }
  }
  async function decideWorkspaceProposal(input: { proposalId: unknown; decision: unknown; confirmed?: unknown }) {
    confirmed(input.confirmed)
    const decision = input.decision
    if (decision !== 'approve' && decision !== 'reject') throw new Error('workspace_proposal_decision_invalid')
    const current = await required<Proposal>(tables.operation, id(input.proposalId))
    if (current.status !== 'workspace-proposal') throw new Error('workspace_proposal_not_pending')
    const proposal = current.data
    const status = decision === 'reject' ? 'rejected' : proposal.kind === 'facts' ? 'approved' : 'experience-draft'
    await db.transaction(async tx => {
      await change(tables.operation, current, status, proposal, tx)
      if (decision === 'reject') return
      if (proposal.kind === 'facts') {
        await documents.save('project_facts', proposal.projectId, { architecture: proposal.architecture }, proposal.expectedRevision, tx)
      } else {
        const previous = await documents.read<ExperienceLibrary>('experience', 'owner', tx)
        const value = previous?.value ?? { entries: [], drafts: [] }
        if (value.drafts.length >= 128) throw new Error('workspace_experience_drafts_full')
        await documents.save('experience', 'owner', {
          entries: value.entries,
          drafts: [...value.drafts, { id: current.id, bucket: 'repo_lesson', summary: proposal.summary, criteria: proposal.criteria }],
        }, previous?.revision ?? 0, tx)
      }
    }, { mode: 'write' })
    return { proposalId: current.id, status }
  }

  async function getRun(input: { projectId: string; runId: string; childId?: string }) {
    const row = await required<Slot>(tables.slot, slotKey(id(input.projectId), runId(input.runId), input.childId === undefined ? undefined : id(input.childId)))
    return { ...slotView(row.data), status: row.status, updatedMs: row.updatedMs }
  }
  async function view() {
    const [repositories, workspaces, slots] = await Promise.all([
      list<Repository>(tables.repository), list<Project>(tables.workspace), list<Slot>(tables.slot),
    ])
    return {
      repositories: repositories.map(row => ({ repositoryId: row.id, remote: row.data.remote, basis: row.data.basis,baseline:row.data.baseline,
        ...(access.trusted && row.data.location ? { location: row.data.location } : {}), status: row.status })),
      workspaces: workspaces.map(row => row.data),
      slots: slots.map(row => ({ ...slotView(row.data), status: row.status, updatedMs: row.updatedMs })),
    }
  }
  async function listProposals(projectId: string) {
    await required<Project>(tables.workspace, id(projectId))
    const rows = await db.query<RecordRow>(`SELECT record_id,state_code,revision_no,updated_ms,payload_json FROM ${tables.operation}
      WHERE ${scopeFilter} AND state_code=? ORDER BY updated_ms DESC,record_id LIMIT 256`, [...owner, 'workspace-proposal'])
    const facts = await documents.read<{ architecture: string }>('project_facts', projectId)
    return { facts: facts?.value, factsRevision: facts?.revision ?? 0, proposals: rows.map(row => parse<Proposal>(row))
      .filter(row => row.data.projectId === projectId).map(row => ({ proposalId: row.id, ...row.data })) }
  }
  async function action(input: unknown) {
    requireWorkspace()
    try { return await performAction(input) }
    catch (error) {
      if (access.trusted || error instanceof Error && /^workspace_[a-z_]+$/u.test(error.message)) throw error
      throw new Error('workspace_host_operation_failed')
    }
  }
  async function performAction(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('workspace_action_invalid')
    const value = input as Record<string, unknown>
    switch (value.action) {
      case 'registerRepository': return registerRepository({ repositoryId: value.repositoryId, remote: value.remote, basis: value.basis, baseline:value.baseline })
      case 'scanRepository': return scanRepository(id(value.repositoryId))
      case 'bindRepository': return bindRepository({ repositoryId: id(value.repositoryId), location: value.location, confirmed: value.confirmed })
      case 'cloneRepository': return cloneRepository({ repositoryId: id(value.repositoryId), confirmed: value.confirmed })
      case 'registerWorkspace': return registerWorkspace({
        projectId: value.projectId, repositoryIds: value.repositoryIds, assetRepositoryId: value.assetRepositoryId,
      })
      case 'prepareRun': return slotView(await prepareRun({ projectId: id(value.projectId), runId: runId(value.runId),
        ...(value.childId === undefined ? {} : { childId: id(value.childId) }), ...(value.fresh === true ? { fresh: true } : {}) }))
      case 'initializeWorkspace': return initializeWorkspace({ slotId: id(value.slotId), context: value.context })
      case 'mergeSubtask': return mergeSubtask({ slotId: id(value.slotId), repositoryId: id(value.repositoryId),
        expectedTaskHead: sha(value.expectedTaskHead), expectedChildHead: sha(value.expectedChildHead), confirmed: value.confirmed })
      case 'previewCleanup': return previewCleanup(id(value.slotId))
      case 'applyCleanup': return applyCleanup({ slotId: id(value.slotId), token: text(value.token, 128), archive: value.archive })
      case 'inspectSlotRecovery': return inspectSlotRecovery(id(value.slotId))
      case 'applySlotRecovery': return applySlotRecovery({ slotId: id(value.slotId), revision: value.revision,
        decision: value.decision, confirmed: value.confirmed })
      case 'listCleanupCandidates': return listCleanupCandidates()
      case 'expireCleanSlots': return expireCleanSlots()
      case 'listProposals': return listProposals(id(value.projectId))
      case 'proposeProjectFacts': return proposeProjectFacts({ projectId: value.projectId, architecture: value.architecture })
      case 'proposeRepositoryLesson': return proposeRepositoryLesson({
        projectId: value.projectId, repositoryId: value.repositoryId, summary: value.summary, path: value.path, keywords: value.keywords,
      })
      case 'decideWorkspaceProposal': return decideWorkspaceProposal({
        proposalId: value.proposalId, decision: value.decision, confirmed: value.confirmed,
      })
      default: throw new Error('workspace_action_invalid')
    }
  }
  return { action, view, registerRepository, scanRepository, bindRepository, cloneRepository, registerWorkspace, prepareRun,
    getRun, resolveCliWorkspace, reviewSubtask, mergeSubtask, previewCleanup, applyCleanup, initializeWorkspace, listCleanupCandidates,
    expireCleanSlots, inspectSlotRecovery, applySlotRecovery, listProposals, proposeProjectFacts, proposeRepositoryLesson, decideWorkspaceProposal }
}
