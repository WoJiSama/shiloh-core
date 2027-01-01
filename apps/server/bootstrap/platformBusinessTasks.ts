import { AgentConsoleError, type AgentConsoleContext, type AgentConsoleGuard, type AgentConsoleJson,
  type AgentConsoleRequest, type AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import { canonicalJson, hasTaskPermission, type BusinessTaskAction, type BusinessTaskSubmission,
  type TaskPermission, type TaskWorkflowProgressCommand } from '../../../packages/core/contracts/businessTasks.js'
import type { SqlDatabase } from '../../../packages/core/contracts/persistence.js'
import { taskWorkflowPolicy } from '../../../packages/core/control-plane/workflows/infrastructure/taskWorkflowHotEdit.js'
import { BusinessTaskStore, type TaskCaller } from '../../../packages/core/storage-sql/tasks/infrastructure/businessTaskStore.js'
import type { PlatformUsers } from './platformUsers.js'

const taskRoutes = [
  ['GET', '', 'list'], ['POST', '', 'submit'], ['GET', '/:taskId', 'read'],
  ['POST', '/:taskId/transition', 'transition'], ['POST', '/:taskId/workflow', 'workflow.update'],
  ['GET', '/:taskId/revisions', 'revisions'],
] as const
type Operation = typeof taskRoutes[number][2]
type Principal = { actor: AuthorizationContext } | { secret: string }
type Response = { kind: 'json'; value: AgentConsoleJson; status: number }
const json = (value: unknown, status = 200): Response => ({ kind: 'json', value: value as AgentConsoleJson, status })
const invalid = (): never => { throw new AgentConsoleError('validation_error') }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
function only(value: unknown, ...fields: string[]) {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key))) return invalid()
  return value
}
function integer(value: unknown, min = 1): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : invalid()
}
function decimal(value: string) {
  if (!/^[1-9][0-9]*$/u.test(value)) return invalid()
  return integer(Number(value))
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(value)) return invalid()
  return value
}
function submission(body: unknown, key?: string) {
  if (!key || !/^[\x21-\x7e]{1,128}$/u.test(key)) return invalid()
  const data = only(body, 'title', 'description', 'subject_ref', 'packId', 'submitterUserId', 'baselineWorkflowId', 'workflowGraph', 'attachments')
  if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 512 ||
    data.description !== undefined && (typeof data.description !== 'string' || data.description.length > 65536) ||
    !object(data.subject_ref) || data.workflowGraph !== undefined && (!object(data.workflowGraph) || data.baselineWorkflowId !== undefined) ||
    data.attachments !== undefined && (!Array.isArray(data.attachments) || data.attachments.length > 100 || !data.attachments.every(object))) return invalid()
  for (const field of ['packId', 'submitterUserId', 'baselineWorkflowId']) if (data[field] !== undefined) id(data[field])
  return { input: data as unknown as BusinessTaskSubmission, key }
}
function action(body: unknown): BusinessTaskAction {
  if (!object(body)) return invalid()
  const expectedVersion = integer(body.expectedVersion)
  if (body.action === 'transition') {
    only(body, 'action', 'expectedVersion', 'status')
    if (typeof body.status !== 'string' || !['PENDING','RUNNING','WAITING','CLOSED','FAILED','CANCELLED'].includes(body.status)) return invalid()
    return body as BusinessTaskAction
  }
  only(body, 'action', 'expectedVersion')
  if (body.action !== 'retry' && body.action !== 'approve' && body.action !== 'reject') return invalid()
  return { action: body.action, expectedVersion }
}

export function taskCapability(operation: string, allowed: readonly TaskPermission[]) {
  const has = (p: TaskPermission) => hasTaskPermission(allowed, p)
  if (operation.startsWith('platform.roles.')) return has('roles.manage')
  if (operation.startsWith('platform.clients.')) return has('clients.manage')
  if (!operation.startsWith('business-tasks.')) return true
  if (operation === 'business-tasks.submit') return has('tasks.submit')
  if (!has('tasks.read.own') && !has('tasks.read.all')) return false
  if (operation === 'business-tasks.workflow.update') return has('tasks.edit_workflow')
  if (operation === 'business-tasks.transition') return has('tasks.transition') || has('tasks.approve')
  return true
}

/** This facade is shared by all personal views. Only baseline reads use the caller's personal scope. */
export function createBusinessTasks(db: SqlDatabase, directory: PlatformUsers) {
  const access = directory.taskAccess, root = directory.auth.rootScope
  async function handle(op: Operation, principal: Principal, request: AgentConsoleRequest, guard: AgentConsoleGuard) {
    const { body, params, query } = request
    only(query, ...(op === 'list' ? ['cursor','limit'] : op === 'revisions' ? ['before'] : []))
    if (request.method === 'GET') only(body)
    else canonicalJson(body)
    const mode = 'secret' in principal && request.method === 'GET' ? 'read' : 'write'
    return db.transaction(async tx => {
      guard.ensureCurrent()
      let caller: TaskCaller
      if ('secret' in principal) {
        const client = await access.authenticateClientIn(tx, principal.secret, mode)
        caller = { userId: client.defaultSubmitterUserId, permissions: client.permissions, client }
      } else {
        const actor = principal.actor
        if (op === 'submit' && object(body) && body.submitterUserId !== undefined && body.submitterUserId !== actor.actorUserId) {
          await access.lockDirectory(tx)
        }
        caller = { userId: actor.actorUserId, permissions: await access.assertUser(tx, actor) }
      }
      const store = new BusinessTaskStore(tx, root, taskWorkflowPolicy)
      let response: Response
      if (op === 'list') {
        const limit = query.limit === undefined ? 25 : decimal(query.limit)
        if (limit > 100) return invalid()
        const match = query.cursor === undefined ? undefined : /^([1-9][0-9]*):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u.exec(query.cursor)
        if (match === null) return invalid()
        response = json(await store.list(caller, limit, match && { createdMs: decimal(match[1]!), taskId: match[2]! }))
      } else if (op === 'submit') {
        const { input, key } = submission(body, request.idempotencyKey)
        const { task, created } = await store.submit(caller, input, key)
        response = json({ task }, created ? 201 : 200)
      } else {
        const taskId = id(params.taskId)
        if (op === 'read') response = json({ task: await store.get(caller, taskId) })
        else if (op === 'revisions') response = json(await store.revisions(caller, taskId,
          query.before === undefined ? undefined : decimal(query.before)))
        else if (op === 'transition') response = json({ task: await store.transition(caller, taskId, action(body)) })
        else {
          const edit = only(body, 'expectedWorkflowRevision', 'workflowGraph')
          if (!object(edit.workflowGraph)) return invalid()
          response = json({ task: await store.edit(caller, taskId, integer(edit.expectedWorkflowRevision, 0), edit.workflowGraph) })
        }
      }
      guard.ensureCurrent()
      return response
    }, { signal: guard.signal, mode })
  }

  function services(resolve: (ctx: AgentConsoleContext) => Promise<AuthorizationContext>): AgentConsoleService[] {
    const result: AgentConsoleService[] = taskRoutes.map(([method, suffix, op]) => ({
      method, path: '/api/tasks' + suffix, operation: 'business-tasks.' + op, scope: 'global',
      async handle(request, ctx) {
        if (ctx.principal.via !== 'session') throw new AgentConsoleError('forbidden')
        return handle(op, { actor: await resolve(ctx) }, request, ctx)
      },
    }))
    for (const kind of ['roles','clients'] as const) for (const method of ['GET','POST'] as const) {
      result.push({ method, scope: 'global', path: '/api/platform/' + (kind === 'roles' ? 'roles' : 'external-clients'),
        operation: 'platform.' + kind + (method === 'GET' ? '.read' : '.change'),
        async handle(request, ctx) {
          if (ctx.principal.via !== 'session') throw new AgentConsoleError('forbidden')
          only(request.query)
          const actor = await resolve(ctx)
          const check = () => ctx.ensureCurrent()
          if (method === 'GET') return json(kind === 'roles' ? await access.listRoles(actor) : await access.listClients(actor))
          canonicalJson(request.body)
          return json(kind === 'roles' ? await access.manageRoles(actor, request.body, check) : await access.manageClients(actor, request.body, check))
        },
      })
    }
    return result
  }

  async function external(secret: string, request: AgentConsoleRequest, guard: AgentConsoleGuard) {
    guard.ensureCurrent()
    const match = /^\/api\/external\/tasks(?:\/([^/]+)(\/(?:workflow|transition|revisions))?)?$/u.exec(request.pathname)
    if (!match) throw new AgentConsoleError('not_found')
    const suffix = match[1] ? '/:taskId' + (match[2] ?? '') : ''
    const route = taskRoutes.find(([method, path]) => request.method === method && path === suffix)
    if (!route) throw new AgentConsoleError('method_not_allowed')
    return handle(route[2], { secret }, { ...request, params: match[1] ? { taskId: match[1] } : {} }, guard)
  }
  /**
   * Internal progress sink for a trusted business worker. Submission queues a business attempt.
   * It never dispatches this graph through the personal workflow scheduler. A controller starts
   * the attempt via transition, then its worker reports actual outcomes with the current version.
   * No HTTP operation accepts a worker command or pointer snapshot.
   */
  function advance(taskId: string, runId: string, expectedRunVersion: number, command: TaskWorkflowProgressCommand) {
    return db.transaction(tx => new BusinessTaskStore(tx, root, taskWorkflowPolicy)
      .advance(root.actorUserId, taskId, runId, expectedRunVersion, command))
  }
  return { services, external, advance }
}
