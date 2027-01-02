import { createHash, createPrivateKey, randomUUID } from 'node:crypto'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { createPlatformDevices } from './platformDevices.js'
import { loadHeadlessRelease } from './headlessRelease.js'
import { pinnedSsh, validateSshTarget, type SshOperation, type SshTarget, type SshTransport } from './pinnedSsh.js'
import { safeRepositoryText } from './repositoryGit.js'
import { sshVault } from './sshVault.js'

type Operation = 'status' | 'exec' | 'repo_diff' | 'sftp_file_read' | 'sftp_file_write' | 'upgrade'
type Intent = {
  operation: Operation
  taskId: string
  approvalId: string
  expiresAt: number
  path?: string
  contentSha256?: string
  artifactSha256?: string
}
type Node = {
  deviceId: string
  name: string
  fingerprint: string
  binding: string
  pending?: Intent
  executionId?: string
  invitationId?: string
  fileWriteApprovalExpired?: true
}
type State = { status: string; version: number; node: Node }
type Row = { state_code: string; revision_no: number | bigint; payload_json: string }
type UpgradeStatus = 'pending' | 'online' | 'expired' | 'revoked'
type Guard = { ensureCurrent(): void; signal: AbortSignal }
type Options = {
  db: SqlDatabase
  scope: DataScope
  env: NodeJS.ProcessEnv
  devices: Pick<ReturnType<typeof createPlatformDevices>, 'nodesList'>
  signal: AbortSignal
  directory?: string
  rootOwnerUserId?: string
  allowsText?: (text: string) => boolean
  now?: () => number
  transport?: SshTransport
  enrollment?: {
    upgradeReady?(): boolean
    issueUpgrade(): { invitationId: string; bundle: string } | Promise<{ invitationId: string; bundle: string }>
    upgradeStatus(invitationId: string): Promise<UpgradeStatus>
    revokeUpgrade(invitationId: string): Promise<void>
  }
}
const capabilities = ['exec', 'repo_diff', 'sftp_file_read', 'sftp_file_write'].map(id => ({ id, riskTier: 'L2_CONFIRM_REQUIRED' }))
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const err = (code: ConstructorParameters<typeof AgentConsoleError>[0] = 'invalid_request'): never => { throw new AgentConsoleError(code) }
const nodeId = /^ssh-[a-f0-9-]{36}$/u
const uuid = /^[a-f0-9-]{36}$/u
function exact(body: Record<string, unknown>, ...fields: string[]) {
  if (Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) err()
}
function writablePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 240 &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,79}){0,11}$/u.test(value) &&
    !/(?:^|\/)(?:credentials?|id_(?:ed25519|rsa)|secrets?|passwd|auth|tokens?)(?:\.|\/|$)|\.(?:pem|key|p12|pfx|kdbx|sqlite|db)$/iu.test(value)
}

function isPrivateEd25519(value: Buffer) {
  if (!value.length || value.length > 32768) return false
  if (value.subarray(0, 40).toString('ascii').startsWith('-----BEGIN PRIVATE KEY-----')) {
    try { return createPrivateKey(value).asymmetricKeyType === 'ed25519' } catch { return false }
  }
  const format = /^-----BEGIN OPENSSH PRIVATE KEY-----\r?\n([a-zA-Z0-9+/=\r\n]+)\r?\n-----END OPENSSH PRIVATE KEY-----\s*$/u.exec(value.toString('utf8'))
  if (!format) return false
  const blob = Buffer.from(format[1]!, 'base64')
  try {
    const magic = Buffer.from('openssh-key-v1\0')
    if (!blob.subarray(0, magic.length).equals(magic)) return false
    let offset = magic.length
    const u32 = () => { const length = blob.readUInt32BE(offset); offset += 4; return length }
    const field = () => {
      const length = u32()
      const start = offset
      offset += length
      if (offset > blob.length) throw new Error('invalid_ssh_key')
      return blob.subarray(start, offset)
    }
    if (field().toString() !== 'none' || field().toString() !== 'none' || field().length || u32() !== 1) return false
    const pub = field()
    return pub.length === 51 && pub.toString('ascii', 4, 15) === 'ssh-ed25519' && field().length >= 128 && offset === blob.length
  } catch { return false }
  finally { blob.fill(0) }
}

export function createPlatformNodeOperations(options: Options) {
  const { db, scope, env, devices, signal } = options
  const now = options.now ?? Date.now
  const transport = options.transport ?? pinnedSsh
  const owner = [scope.tenantId, scope.ownerUserId] as const
  const directory = options.directory ?? env.SHILOH_SSH_VAULT_DIRECTORY
  const volatileWrites = new Map<string, { content: string; expiresAt: number }>()
  let vault: ReturnType<typeof sshVault> | undefined
  // Preserve the pre-directory layout for the original owner. Every new user gets a separate vault.
  const partition = options.rootOwnerUserId && scope.ownerUserId !== options.rootOwnerUserId ? digest(JSON.stringify(owner)) : undefined
  try { if (directory) vault = sshVault(directory, env.SHILOH_SSH_VAULT_KEY_FILE, partition) }
  catch { /* Missing credential storage makes SSH management unavailable. */ }
  const ready = () => Boolean((options.transport || process.platform === 'linux') && vault?.ready())
  const allowsText = (content: string) => safeRepositoryText(content) && options.allowsText?.(content) !== false
  const bindingOf = (id: string, target: SshTarget) => digest(JSON.stringify([...owner, id, target]))
  const guard = (context?: Guard) => {
    context?.ensureCurrent()
    if (signal.aborted || context?.signal.aborted) err('forbidden')
  }
  const decode = (row: Row): State => ({ status: row.state_code, version: Number(row.revision_no), node: JSON.parse(row.payload_json) as Node })

  async function get(id: string) {
    const row = await db.one<Row>('SELECT state_code,revision_no,payload_json FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id=?',
      [...owner, id])
    return row ? decode(row) : undefined
  }
  async function all() {
    return (await db.query<Row>('SELECT state_code,revision_no,payload_json FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id LIKE ? AND state_code<>? ORDER BY updated_ms,record_id LIMIT 128',
      [...owner, 'ssh-%', 'retired'])).map(decode)
  }
  async function audit(tx: SqlExecutor, deviceId: string, action: string, intent?: Intent, executionId?: string) {
    await tx.execute('INSERT INTO node_operations (tenant_id,owner_user_id,actor_user_id,record_id,state_code,revision_no,updated_ms,payload_json) VALUES (?,?,?,?,?,?,?,?)',
      [...owner, scope.actorUserId, 'audit-' + randomUUID(), 'receipt', 1, now(), JSON.stringify({
        deviceId, action, ...(intent ? { operation: intent.operation, taskId: intent.taskId, artifactSha256: intent.artifactSha256,
          contentSha256: intent.contentSha256 } : {}), ...(executionId ? { executionId } : {}),
      })])
  }
  async function commit(current: State, status: string, action: string, node = current.node, context?: Guard) {
    guard(context)
    return db.transaction(async tx => {
      guard(context)
      const count = await tx.execute('UPDATE node_operations SET actor_user_id=?,state_code=?,revision_no=?,updated_ms=?,payload_json=? WHERE tenant_id=? AND owner_user_id=? AND record_id=? AND state_code=? AND revision_no=?',
        [scope.actorUserId, status, current.version + 1, now(), JSON.stringify(node), ...owner, node.deviceId, current.status, current.version])
      if (count !== 1) return err('conflict')
      await audit(tx, node.deviceId, action, node.pending ?? current.node.pending, node.executionId ?? current.node.executionId)
      guard(context)
      return { status, version: current.version + 1, node }
    }, { mode: 'write' })
  }

  async function expirePending(current: State | undefined, context?: Guard) {
    while (current?.status === 'pending' && current.node.pending) {
      const { pending, ...node } = current.node
      const expired = pending.expiresAt <= now()
      const lostWrite = pending.operation === 'sftp_file_write' && !volatileWrites.has(pending.taskId)
      if (!expired && !lostWrite) break
      try {
        const settled = await commit(current, 'idle', 'expired',
          lostWrite && !expired ? { ...node, fileWriteApprovalExpired: true } : node, context)
        volatileWrites.delete(pending.taskId)
        return settled
      } catch (error) {
        if (!(error instanceof AgentConsoleError) || error.code !== 'conflict') throw error
        guard(context)
        current = await get(node.deviceId)
      }
    }
    return current
  }

  function stageRelease() {
    if (!options.enrollment || options.enrollment.upgradeReady?.() === false) return err('unavailable')
    try { return loadHeadlessRelease(env) } catch { return err('unavailable') }
  }
  const upgrade = async (node: Node) => node.invitationId && options.enrollment
    ? options.enrollment.upgradeStatus(node.invitationId).catch(() => 'pending' as const) : 'idle' as const

  async function list() {
    const configured = devices.nodesList()
    const rows = await all()
    const nodes = await Promise.all(rows.map(async state => {
      const row = await expirePending(state)
      if (!row || row.status === 'registering' || row.status === 'retired') return
      const node = row.node
      const pending = row.status === 'pending' && node.pending && node.pending.expiresAt > now() ? node.pending : undefined
      const uncertain = ['unknown', 'quarantined', 'reconciling'].includes(row.status) ||
        row.status === 'running' && (node.pending?.expiresAt ?? 0) <= now()
      return {
        deviceId: node.deviceId, name: node.name, platform: 'linux', transport: 'ssh' as const, online: false,
        status: uncertain ? 'unknown' : row.status === 'running' ? 'running' : 'on_demand',
        capabilities, fingerprint: node.fingerprint, upgrade: await upgrade(node),
        ...(pending ? { pending } : {}),
        ...(node.fileWriteApprovalExpired ? { fileWriteApprovalExpired: true as const } : {}),
        ...(uncertain && node.pending && node.executionId ? { unknown: {
          taskId: node.pending.taskId, executionId: node.executionId, operation: node.pending.operation,
        } } : {}),
      }
    }))
    let upgradeReady = false
    const sshReady = ready()
    if (sshReady && options.enrollment) {
      try { stageRelease().artifact.fill(0); upgradeReady = true } catch { /* Release evidence gates installation. */ }
    }
    return { ...configured, nodes: [...configured.nodes, ...nodes.filter(node => node !== undefined)], sshReady, upgradeReady }
  }

  async function add(body: Record<string, unknown>, context?: Guard) {
    exact(body, 'action', 'name', 'target', 'privateKey', 'confirmed')
    if (!ready() || !vault) return err('unavailable')
    const { name, privateKey } = body
    if (body.confirmed !== true || typeof name !== 'string' || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) ||
        !name.trim() || !allowsText(name) || typeof privateKey !== 'string' || Buffer.byteLength(privateKey) > 32768) return err()
    let target: SshTarget
    try { target = validateSshTarget(body.target) } catch { return err() }
    const id = 'ssh-' + randomUUID()
    const key = Buffer.from(privateKey)
    const node: Node = { deviceId: id, name: name.trim(), fingerprint: target.fingerprint, binding: bindingOf(id, target) }
    const reservation: State = { status: 'registering', version: 1, node }
    try {
      if (!isPrivateEd25519(key)) return err()
      await db.transaction(async tx => {
        guard(context)
        const ownerRow = await tx.one('SELECT user_id FROM platform_users WHERE tenant_id=? AND owner_user_id=? AND user_id=?' + tx.forUpdate,
          [...owner, scope.ownerUserId])
        if (!ownerRow) return err('forbidden')
        const count = await tx.one<{ total: number | bigint }>('SELECT COUNT(*) AS total FROM node_operations WHERE tenant_id=? AND owner_user_id=? AND record_id LIKE ? AND state_code<>?',
          [...owner, 'ssh-%', 'retired'])
        if (!count || Number(count.total) >= 128) return err('unavailable')
        await tx.execute('INSERT INTO node_operations (tenant_id,owner_user_id,actor_user_id,record_id,state_code,revision_no,updated_ms,payload_json) VALUES (?,?,?,?,?,?,?,?)',
          [...owner, scope.actorUserId, id, reservation.status, reservation.version, now(), JSON.stringify(node)])
      }, { mode: 'write' })
      guard(context)
      vault.store(id, node.binding, target, key)
      try { await commit(reservation, 'idle', 'registered', node, context) }
      catch (error) { vault.erase(id); throw error }
      return { status: 'registered', deviceId: id }
    } finally { key.fill(0) }
  }

  async function request(current: State, body: Record<string, unknown>, context?: Guard) {
    const operation = body.operation as Operation
    const isWrite = operation === 'sftp_file_write'
    const isFile = isWrite || operation === 'sftp_file_read'
    exact(body, 'action', 'deviceId', 'operation', ...(isFile ? ['path'] : []), ...(isWrite ? ['content'] : []))
    if (!['exec', 'repo_diff', 'sftp_file_read', 'sftp_file_write', 'upgrade'].includes(operation)) return err()
    if (!['idle', 'expired', 'revoked'].includes(await upgrade(current.node))) return err('conflict')
    const location = body.path
    const content = body.content
    if (isFile && (!writablePath(location) || !allowsText(location))) return err()
    if (isWrite && (typeof content !== 'string' || Buffer.byteLength(content) > 8192 || content.includes('\0') || !allowsText(content))) return err()
    let sha256: string | undefined
    if (operation === 'upgrade') {
      const release = stageRelease()
      sha256 = release.sha256
      release.artifact.fill(0)
    }
    const pending: Intent = { operation, taskId: randomUUID(), approvalId: randomUUID(), expiresAt: now() + 300000,
      ...(isFile ? { path: location as string } : {}), ...(isWrite ? { contentSha256: digest(content as string) } : {}),
      ...(sha256 ? { artifactSha256: sha256 } : {}),
    }
    const { executionId: _executionId, fileWriteApprovalExpired: _expiredWrite, ...node } = current.node
    for (const [id, value] of volatileWrites) if (value.expiresAt <= now()) volatileWrites.delete(id)
    if (isWrite) volatileWrites.set(pending.taskId, { content: content as string, expiresAt: pending.expiresAt })
    try {
      await commit(current, 'pending', 'requested', { ...node, pending }, context)
    } catch (error) {
      volatileWrites.delete(pending.taskId)
      throw error
    }
    return { status: 'pending', taskId: pending.taskId, approvalId: pending.approvalId, expiresAt: pending.expiresAt }
  }

  async function invoke(node: Node, operation: SshOperation, expiresAt: number, context?: Guard) {
    if (!vault) return err('unavailable')
    const timeout = Math.min(90000, expiresAt - now())
    if (timeout <= 0) return { status: 'unknown' as const }
    guard(context)
    const stop = AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(context ? [context.signal] : [])])
    return vault.use(node.deviceId, node.binding, async (target, key) => {
      if (bindingOf(node.deviceId, target) !== node.binding || target.fingerprint !== node.fingerprint) return err('forbidden')
      guard(context)
      const answer = await transport(target, key, operation, stop)
      if (stop.aborted) return { status: 'unknown' as const }
      const output = answer.output
      if (answer.status !== 'succeeded' || typeof output !== 'string' || Buffer.byteLength(output) > 8192 ||
          output.includes('PRIVATE KEY') || output.includes('\0') || !allowsText(output) || Buffer.from(output).includes(key)) {
        return { status: answer.status }
      }
      return { status: answer.status, output }
    })
  }

  async function approve(current: State, intent: Intent, context?: Guard) {
    let operation: SshOperation | undefined
    let release: ReturnType<typeof loadHeadlessRelease> | undefined
    const location = intent.path
    if (intent.operation === 'upgrade') {
      release = stageRelease()
      if (release.sha256 !== intent.artifactSha256 || !['idle', 'expired', 'revoked'].includes(await upgrade(current.node))) {
        release.artifact.fill(0)
        return err('conflict')
      }
    } else if (intent.operation === 'sftp_file_write') {
      const content = volatileWrites.get(intent.taskId)
      if (!content || digest(content.content) !== intent.contentSha256 || !location) return err('conflict')
      operation = { kind: 'sftp_file_write', path: location, content: content.content }
    } else if (intent.operation === 'sftp_file_read') {
      if (!location) return err('conflict')
      operation = { kind: 'sftp_file_read', path: location }
    } else operation = { kind: intent.operation }
    const node = { ...current.node, executionId: randomUUID() }
    let running = await commit(current, 'running', 'approved', node, context).catch(error => {
      release?.artifact.fill(0)
      throw error
    })
    volatileWrites.delete(intent.taskId)
    let result: Awaited<ReturnType<SshTransport>> = { status: 'unknown' }
    try {
      if (release && options.enrollment) {
        const invitation = await options.enrollment.issueUpgrade()
        if (!uuid.test(invitation.invitationId) || !/^[a-zA-Z0-9_-]{1,2048}$/u.test(invitation.bundle)) return err('unavailable')
        try {
          running = await commit(running, 'running', 'installer_bound', { ...node, invitationId: invitation.invitationId }, context)
        } catch (error) {
          await options.enrollment.revokeUpgrade(invitation.invitationId).catch(() => {})
          throw error
        }
        operation = { kind: 'install', ...release, bundle: invitation.bundle }
      }
      if (!operation) return err('unavailable')
      result = await invoke(running.node, operation, intent.expiresAt, context)
      if (intent.operation === 'upgrade') {
        result = { status: result.status === 'succeeded' && await upgrade(running.node) === 'online' ? 'succeeded' : 'unknown' }
      }
    } catch { result = { status: 'unknown' } }
    finally { release?.artifact.fill(0) }
    if (signal.aborted || context?.signal.aborted) return { status: 'unknown' }
    const { pending: _pending, executionId: _executionId, ...settled } = running.node
    await commit(running, result.status === 'unknown' ? 'unknown' : 'idle', result.status,
      result.status === 'unknown' ? running.node : settled, context)
    return result
  }

  async function action(input: unknown, context?: Guard) {
    guard(context)
    if (!input || typeof input !== 'object' || Array.isArray(input)) return err()
    const body = input as Record<string, unknown>
    if (body.action === 'add') return add(body, context)
    const { deviceId } = body
    if (typeof deviceId !== 'string' || !nodeId.test(deviceId)) return err()
    let current = await expirePending(await get(deviceId), context)
    if (!current || current.status === 'retired' || current.status === 'quarantined') return err('conflict')
    const intent = current.node.pending
    if (['running', 'reconciling'].includes(current.status) && intent && intent.expiresAt <= now()) {
      current = await commit(current, 'unknown', 'lease_expired', current.node, context)
    }
    const node = current.node
    if (body.action === 'erase' || body.action === 'retire-unknown') {
      const retire = body.action === 'retire-unknown'
      exact(body, 'action', 'deviceId', ...(retire ? ['executionId'] : []))
      if (retire ? current.status !== 'unknown' || body.executionId !== node.executionId :
          !['idle', 'registering', 'erasing'].includes(current.status)) return err('conflict')
      const upgraded = await upgrade(node)
      if (!retire && upgraded === 'pending') return err('conflict')
      if (!vault) return err('unavailable')
      const erasing = current.status === 'erasing' ? current : await commit(current, 'erasing', 'erase_requested', node, context)
      if (retire && node.invitationId) await options.enrollment?.revokeUpgrade(node.invitationId)
      guard(context)
      vault.erase(deviceId)
      await commit(erasing, 'retired', 'key_erased', { deviceId, name: '', fingerprint: '', binding: '' }, context)
      return { status: !retire && upgraded === 'online' ? 'headless-daemon' : 'retired' }
    }
    if (!ready()) return err('unavailable')
    if (body.action === 'request' && current.status === 'idle') return request(current, body, context)
    if (body.action === 'status' && current.status === 'idle') {
      exact(body, 'action', 'deviceId')
      const expiresAt = now() + 15000
      const pending: Intent = { operation: 'status', taskId: randomUUID(), approvalId: randomUUID(), expiresAt }
      const running = await commit(current, 'running', 'status_requested', { ...node, pending, executionId: randomUUID() }, context)
      let result: Awaited<ReturnType<SshTransport>> = { status: 'unknown' }
      try { result = await invoke(node, { kind: 'status' }, expiresAt, context) } catch { /* Probe has no trusted output. */ }
      if (signal.aborted || context?.signal.aborted) return { status: 'unknown' }
      await commit(running, 'idle', 'status_' + result.status, node, context)
      return result
    }
    if (body.action === 'reconcile' && current.status === 'unknown' && intent && node.executionId) {
      exact(body, 'action', 'deviceId', 'taskId', 'executionId')
      if (body.taskId !== intent.taskId || body.executionId !== node.executionId) return err('conflict')
      if (intent.operation !== 'upgrade' && intent.operation !== 'sftp_file_write' && intent.operation !== 'status') return { status: 'unknown' }
      const reconciling = await commit(current, 'reconciling', 'reconcile_requested', node, context)
      let proven = false
      try {
        if (intent.operation === 'status') proven = true
        if (intent.operation === 'upgrade') proven = await upgrade(node) === 'online'
        if (intent.operation === 'sftp_file_write' && intent.path) {
          const result = await invoke(node, { kind: 'sftp_file_read', path: intent.path }, now() + 15000, context)
          proven = result.status === 'succeeded' && result.output !== undefined && digest(result.output) === intent.contentSha256
        }
      } catch { /* The original result is still unproven. */ }
      const { pending: _pending, executionId: _executionId, ...settled } = node
      if (signal.aborted || context?.signal.aborted) return { status: 'unknown' }
      await commit(reconciling, proven ? 'idle' : 'unknown', proven ? 'reconciled' : 'still_unknown', proven ? settled : node, context)
      return { status: proven ? 'succeeded' : 'unknown' }
    }
    if (body.action !== 'approve' && body.action !== 'deny') return err('conflict')
    exact(body, 'action', 'deviceId', 'taskId', 'approvalId')
    if (current.status !== 'pending' || !intent || body.taskId !== intent.taskId ||
        body.approvalId !== intent.approvalId || intent.expiresAt <= now()) return err('conflict')
    if (body.action === 'deny') {
      const { pending: _pending, ...rest } = node
      await commit(current, 'idle', 'denied', rest, context)
      volatileWrites.delete(intent.taskId)
      return { status: 'denied' }
    }
    return approve(current, intent, context)
  }
  return { action, list }
}
