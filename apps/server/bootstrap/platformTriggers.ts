import { boundTargets } from '../../../packages/core/control-plane/workflows/infrastructure/workflowGraph.js'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { WorkflowDefinition } from '../../../packages/core/contracts/workflows.js'
import type { WorkflowEngine } from '../../../packages/core/control-plane/workflows/infrastructure/workflowEngine.js'
import type { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { AutomationWebhookError, createAutomationWebhook, type WebhookSpec } from './automationWebhook.js'

/** Unmodified definitions keep their default schedule. An explicit approval is bound to exactly one graph. */
export function automationStatus(rule: {state: string; value: {graphHash: string}} | undefined, hash: string) {
  const needsReapproval = rule?.state === 'enabled' && rule.value.graphHash !== hash
  return { approved: !rule || (rule.state === 'enabled' && !needsReapproval), needsReapproval }
}

const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const ref = /^refs\/(?:heads|tags|pull)\/[A-Za-z0-9_./-]{1,240}$/u
const webhookSecret = /^SHILOH_HOOK_[A-Z0-9_]{1,64}$/u
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const bodyDigest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
function error(status: number): never { throw new AutomationWebhookError(status, 'Workflow trigger rejected') }
const int = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
const validId = (value: unknown): value is string => typeof value === 'string' && id.test(value)
const exact = (row: object, allowed: readonly string[]) => Object.keys(row).every(key => allowed.includes(key))

interface GithubRule extends Omit<WebhookSpec, 'kind'> { workflowId: string; repositoryId: string; targetRef: string }
type QuotaSubject = { provider: 'codex' | 'agy' | 'deepseekHarness'; deviceId: string; profileId: string; window: '5h' | 'weekly' }
interface IdleRule extends QuotaSubject {
  workflowId: string; withinMs: number; minimumRemainingPercent: number; interactiveReserve: number; units: number
}
/** Written only by a trusted host-side quota observer after authenticating its provider evidence. */
export interface WorkflowQuotaEvidence extends QuotaSubject {
  readonly source: 'provider_official'
  readonly windowId: string
  readonly observedMs: number
  readonly resetMs: number
  readonly limit: number
  readonly remaining: number
  readonly unresolved: boolean
  readonly cooldownUntilMs: number
}
export const workflowQuotaEvidenceId = (subject: QuotaSubject) => digest([subject.provider, subject.deviceId, subject.profileId, subject.window])

function rules<T>(text: string | undefined, validator: (value: T) => boolean) {
  if (text === undefined || text === '') return [] as T[]
  if (text.length > 65_536) error(400)
  const value: unknown = JSON.parse(text)
  if (!Array.isArray(value) || value.length > 64 || value.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !validator(row))) error(400)
  return value as T[]
}
const githubFields = ['workflowId','repositoryId','targetRef','secretEnv','hosts','events','trustedProxies']
const idleFields = ['workflowId','provider','deviceId','profileId','window','withinMs','minimumRemainingPercent','interactiveReserve','units']
function validIdle(row: IdleRule) {
  return exact(row, idleFields) && validId(row.workflowId) && ['codex','agy','deepseekHarness'].includes(row.provider) &&
    validId(row.deviceId) && validId(row.profileId) && (row.window === '5h' || row.window === 'weekly') &&
    int(row.withinMs, 60_000, row.window === '5h' ? 18_000_000 : 86_400_000) &&
    int(row.minimumRemainingPercent, 1, 100) && int(row.interactiveReserve, 1, 1_000_000) && int(row.units, 1, 1_000_000)
}

function fresh(value: WorkflowQuotaEvidence | undefined, rule: IdleRule, now: number): value is WorkflowQuotaEvidence {
  return !!value && value.source === 'provider_official' && value.provider === rule.provider && value.deviceId === rule.deviceId &&
    value.profileId === rule.profileId && value.window === rule.window && validId(value.windowId) &&
    int(value.observedMs, Math.max(0, now - 15 * 60_000), now) && int(value.resetMs, now + 1, now + rule.withinMs) &&
    int(value.limit, 1, 1_000_000_000) && int(value.remaining, 0, value.limit) && value.unresolved === false &&
    int(value.cooldownUntilMs, 0, now) && value.remaining >= rule.units + rule.interactiveReserve &&
    (value.remaining - rule.units) * 100 >= value.limit * rule.minimumRemainingPercent
}

export function createPlatformTriggers(options: {
  env: NodeJS.ProcessEnv
  engine: Pick<WorkflowEngine, 'get' | 'trigger'>
  scheduler: AuthorizationContext
  schedule(runId: string): void
  current(): boolean
  enabled?(id:string,hash:string):Promise<boolean>
  documents: Pick<ScopedDocuments, 'read' | 'save'>
  now?: () => number
}) {
  const { env, engine, scheduler, schedule, current, documents } = options
  const now = options.now ?? Date.now
  const webhook = createAutomationWebhook({ now })
  const hooks = rules<GithubRule>(env.SHILOH_WORKFLOW_GITHUB, row =>
    exact(row, githubFields) && validId(row.workflowId) && typeof row.repositoryId === 'string' && /^[1-9]\d{0,15}$/u.test(row.repositoryId) &&
    typeof row.targetRef === 'string' && ref.test(row.targetRef) && !row.targetRef.includes('..') && !row.targetRef.includes('//') &&
    typeof row.secretEnv === 'string' && webhookSecret.test(row.secretEnv))
  const hookMap = new Map(hooks.map(row => [row.workflowId, row]))
  if (hookMap.size !== hooks.length || new Set(hooks.map(row => row.secretEnv)).size !== hooks.length) error(400)
  for (const rule of hooks) webhook.validate({ ...rule, kind: 'github' })
  const idleRules = rules<IdleRule>(env.SHILOH_WORKFLOW_IDLE_QUOTA, validIdle)
  if (new Set(idleRules.map(rule => rule.workflowId)).size !== idleRules.length) error(400)

  function assertCurrent() {
    if (!current() || scheduler.signal.aborted) error(503)
  }
  async function definition(workflowId: string, mode: 'github' | 'idle-quota') {
    const result = await engine.get(scheduler, workflowId)
    if (!result || result.graph.nodes.find(node => node.kind === 'trigger')?.triggerMode !== mode) error(404)
    return result
  }
  async function bindDelivery(key: string, expected: string) {
    const kind = 'workflow_github_delivery'
    const stored = await documents.read<string>(kind, key)
    if (stored) {
      if (stored.value !== expected) error(409)
      return
    }
    try { await documents.save(kind, key, expected, 0) }
    catch {
      const concurrent = await documents.read<string>(kind, key)
      if (concurrent?.value !== expected) error(concurrent ? 409 : 503)
    }
  }
  async function fire(rule: WorkflowDefinition, requestId: string) {
    assertCurrent()
    if (options.enabled && !await options.enabled(rule.graph.id,rule.hash)) return
    const stored = await engine.trigger(scheduler, rule.graph.id, { requestId },rule.hash)
    assertCurrent()
    schedule(stored.id)
  }

  return {
    async observe(raw:Buffer, signature:string|undefined) {
      assertCurrent()
      const secret=env.SHILOH_QUOTA_OBSERVER_KEY
      if (!secret || Buffer.byteLength(secret)<32 || !signature || !/^[0-9a-f]{64}$/u.test(signature) ||
          !timingSafeEqual(createHmac('sha256',secret).update('shiloh:quota:v1\n').update(raw).digest(),Buffer.from(signature,'hex'))) error(403)
      const event=JSON.parse(raw.toString('utf8')) as WorkflowQuotaEvidence
      if (!event || !exact(event,['provider','deviceId','profileId','window','source','windowId','observedMs','resetMs',
          'limit','remaining','unresolved','cooldownUntilMs']) || event.source!=='provider_official' ||
          !validId(event.windowId) || !int(event.observedMs,now()-900000,now()) || !int(event.resetMs,now()+1) ||
          !int(event.limit,1,1e9) || !int(event.remaining,0,event.limit) || typeof event.unresolved!=='boolean' ||
          !int(event.cooldownUntilMs,0)) error(400)
      const key=workflowQuotaEvidenceId(event)
      if (!idleRules.some(rule=>workflowQuotaEvidenceId(rule)===key)) error(403)
      const previous=await documents.read<WorkflowQuotaEvidence>('workflow_quota_evidence',key)
      if (previous && previous.value.observedMs>=event.observedMs) error(409)
      assertCurrent()
      await documents.save('workflow_quota_evidence',key,event,previous?.revision??0)
    },
    async github(req: IncomingMessage, raw: Buffer, workflowId: string) {
      assertCurrent()
      const policy = hookMap.get(workflowId)
      if (!policy) error(404)
      const spec = { ...policy, kind: 'github' as const }
      webhook.preflight(req, spec)
      const event = webhook.verify(req, spec, raw, env[policy.secretEnv] ?? '')
      if (event.repositoryId !== policy.repositoryId || event.targetRef !== policy.targetRef) error(403)
      const rule = await definition(workflowId, 'github')
      if (event.untrusted && (boundTargets(rule.graph).some(target=>target.permission!=='read-only') || rule.graph.nodes.some(node=>node.kind==='coordinator'))) error(403)
      const body = bodyDigest(raw)
      const requestId = digest(['workflow-github', workflowId, body])
      assertCurrent()
      // The signed body controls the run ID. The unsigned delivery header can only bind to a single signed body.
      await bindDelivery(digest([workflowId, event.deliveryId]), requestId)
      await fire(rule, requestId)
    },

    async idle() {
      if (!current() || scheduler.signal.aborted) return
      for (const rule of idleRules) {
        assertCurrent()
        const evidenceId = workflowQuotaEvidenceId(rule)
        const evidence = (await documents.read<WorkflowQuotaEvidence>('workflow_quota_evidence', evidenceId))?.value
        if (!fresh(evidence, rule, now())) continue
        const workflow = await definition(rule.workflowId, 'idle-quota')
        const cli = boundTargets(workflow.graph)
        if (workflow.graph.nodes.some(node=>node.kind==='coordinator') || workflow.graph.lanes?.some(l=>l.binding.kind==='cli' && l.continueSession!==false) ||
          !cli.length || cli.length > rule.units || cli.some(target => target.deviceId !== rule.deviceId || target.tool !== rule.provider ||
          target.permission !== 'read-only' || target.continueSession === true) ||
          workflow.graph.limits.maxBudget > rule.units || workflow.graph.limits.maxTimeMs > evidence.resetMs - now()) continue
        const latest = (await documents.read<WorkflowQuotaEvidence>('workflow_quota_evidence', evidenceId))?.value
        if (!fresh(latest, rule, now()) || latest.windowId !== evidence.windowId || workflow.graph.limits.maxTimeMs > latest.resetMs - now()) continue
        const requestId = digest(['workflow-idle-quota', evidenceId, evidence.windowId])
        const claimKind = 'workflow_idle_quota_claim'
        const claim = await documents.read<string>(claimKind, requestId)
        if (claim && claim.value !== rule.workflowId) continue
        if (!claim) {
          try { await documents.save(claimKind, requestId, rule.workflowId, 0) }
          catch { if ((await documents.read<string>(claimKind, requestId))?.value !== rule.workflowId) continue }
        }
        await fire(workflow, requestId)
      }
    },
  }
}
