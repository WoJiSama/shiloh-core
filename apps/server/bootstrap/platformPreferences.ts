import { createHash, randomUUID } from 'node:crypto'
import {
  AGENT_CONSOLE_SERVICES, AgentConsoleError, type AgentConsoleContext, type AgentConsoleJson, type AgentConsoleService,
} from '../../../packages/core/contracts/agentConsole.js'
import type { WorkflowClaim } from '../../../packages/core/contracts/workflows.js'
import type { ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import type { JarvisSettingsData } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { DEFAULT_BUTLER_MEMORY_SETTINGS, DEFAULT_JARVIS_SETTINGS, validateJarvisSettingsData } from '../modules/storage/infrastructure/jarvisSettingsStore.js'

type Documents = Pick<ScopedDocuments, 'read' | 'save'>
type SwitchMode = 'ask' | 'auto_quiet' | 'auto_notify'
type Notifications = { alerts: boolean; morningBrief: boolean; morningTime: string; accountSwitch: SwitchMode }
type Settings = { settings: JarvisSettingsData; updatedAt: number; automaticMemory?: boolean }
type Bucket = 'global_pref' | 'env_stack' | 'repo_lesson' | 'cold_archive'
type Entry = { id: string; bucket: Bucket; summary: string; criteria: Record<string, AgentConsoleJson>; feedback?: string[]; misses?: number }
type Experience = { entries: Entry[]; drafts: Entry[] }
type Clip = { seq: number; entryId: string; deviceId: string; sourceApp: string; text: string | null; createdAt: number }
type Clipboard = { cursor: number; entries: Clip[] }
const day = 86_400_000
const defaults: Notifications = { alerts: false, morningBrief: false, morningTime: '08:00', accountSwitch: 'auto_quiet' }
const key = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/u.test(v)
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const record = (v: unknown): v is Record<string, AgentConsoleJson> => !!v && typeof v === 'object' && !Array.isArray(v)
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
function invalid(): never { throw new AgentConsoleError('invalid_request') }
function conflict(): never { throw new AgentConsoleError('conflict') }

export async function readPlatformNotificationPolicy(documents: Documents, timestamp = Date.now()) {
  const [prefs, jarvis] = await Promise.all([
    documents.read<Notifications>('preferences', 'notifications'), documents.read<Settings>('preferences', 'jarvis'),
  ])
  const settings = jarvis?.value.settings ?? DEFAULT_JARVIS_SETTINGS
  const hours = settings.quietHours
  const localIso = new Date(timestamp + hours.timezoneOffsetHours * 3600000).toISOString()
  const localHour = Number(localIso.slice(11, 13))
  const within = hours.sleepFrom <= hours.sleepTo
    ? localHour >= hours.sleepFrom && localHour < hours.sleepTo
    : localHour >= hours.sleepFrom || localHour < hours.sleepTo
  return { ...defaults, ...prefs?.value, revision: prefs?.revision ?? 0,
    quiet: settings.doNotDisturb === true || hours.enabled && within, localDate: localIso.slice(0, 10), localTime: localIso.slice(11, 16) }
}

export function createPlatformPreferences(options: {
  documents: Documents
  allowsText(text: string): boolean
  now?: () => number
  noticeItems?: () => Promise<{ kind: string; at: number; count: number }[]>
  /** Resolves a trusted session/persona scope in the current owner partition. */
  resolveExperienceScope?: (sessionId: string, personaId: string, context: AgentConsoleContext) => Promise<string | undefined>
}) {
  const { documents, allowsText, now = Date.now } = options
  async function save(ctx: AgentConsoleContext, kind: string, id: string, value: unknown, revision: number) {
    await ctx.reauthorize?.()
    ctx.ensureCurrent()
    try { return await documents.save(kind, id, value, revision) }
    catch (error) {
      const code = (error as { code?: string })?.code
      if ((error as Error)?.message === 'Concurrent document change' ||
          ['23505', 'ER_DUP_ENTRY', 'ERR_SQLITE_ERROR'].includes(code ?? '') &&
          (await documents.read(kind, id))?.revision !== revision) return conflict()
      throw error
    }
  }
  async function settings() {
    const stored = await documents.read<Settings>('preferences', 'jarvis')
    const value = stored?.value.settings ?? DEFAULT_JARVIS_SETTINGS
    // Existing platform settings predate the automatic worker. Never opt old sessions into a new model call on upgrade.
    return { ...value, memoryConsolidation: {
      ...(value.memoryConsolidation ?? DEFAULT_BUTLER_MEMORY_SETTINGS), enabled: stored?.value.automaticMemory === true,
    }, schema: 1, version: stored?.revision ?? 0, updatedAt: stored?.value.updatedAt ?? 0 }
  }
  async function notifications() {
    const { quiet, localDate, localTime, ...values } = await readPlatformNotificationPolicy(documents, now())
    return { ...values, items: (await options.noticeItems?.() ?? []).slice(0, 50) }
  }
  async function selected(query: Readonly<Record<string, string>>, ctx: AgentConsoleContext) {
    if (!Object.keys(query).length) return 'owner'
    if (Object.keys(query).length !== 2 || !validId(query.sessionId) || !validId(query.personaId)) return invalid()
    const resolved = await options.resolveExperienceScope?.(query.sessionId, query.personaId, ctx)
    if (!resolved) throw new AgentConsoleError('forbidden')
    return key([resolved, query.personaId])
  }
  async function readExperience(id: string) {
    const stored = await documents.read<Experience>('experience', id)
    return { revision: stored?.revision ?? 0, value: stored?.value ?? { entries: [], drafts: [] } }
  }
  function parseEntry(raw: AgentConsoleJson | undefined): Entry {
    if (!record(raw) || !['global_pref','env_stack','repo_lesson'].includes(String(raw.bucket)) ||
        typeof raw.summary !== 'string' || !raw.summary.trim() || Buffer.byteLength(raw.summary) > (raw.bucket === 'global_pref' ? 160 : 1200) ||
        !record(raw.criteria) || !allowsText(JSON.stringify(raw))) return invalid()
    const criteria = raw.criteria
    if (raw.bucket === 'global_pref' && Object.keys(criteria).length) return invalid()
    if (raw.bucket === 'env_stack' && (!record(criteria.environment) || !Object.keys(criteria.environment).length ||
        Object.entries(criteria.environment).some(([k, v]) => !validId(k) || !validId(v)))) return invalid()
    if (raw.bucket === 'repo_lesson' && (!validId(criteria.repositoryId) || typeof criteria.path !== 'string' ||
        !criteria.path.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/u.test(part)) ||
        !Array.isArray(criteria.keywords) || !criteria.keywords.length || criteria.keywords.length > 16 ||
        criteria.keywords.some(v => typeof v !== 'string' || !v.trim() || v.length > 64))) return invalid()
    return { id: randomUUID(), bucket: raw.bucket as Bucket, summary: raw.summary.trim(), criteria }
  }
  function matching(entries: Entry[], draft: Entry) {
    return entries.filter(item => item.bucket === draft.bucket && normalize(item.summary) === normalize(draft.summary))
  }
  function experienceView(value: Experience) {
    const fields = ({ id, bucket, summary, criteria }: Entry) => ({ id, bucket, summary, criteria })
    return { entries: value.entries.map(fields), drafts: value.drafts.map(item => ({
      ...fields(item), source: 'manual', mergeWith: matching(value.entries, item).map(match => match.id),
    })) }
  }
  async function experience(claim: WorkflowClaim) {
    if (!claim.node.target?.includeExperience) return []
    const query = normalize(claim.node.goal ?? '')
    const { value } = await readExperience('owner')
    // Match only local facts, never environment variables supplied by a task or arbitrary process.env keys.
    const facts: Record<string, string> = { platform: process.platform, arch: process.arch,
      node: process.versions.node, tool: claim.node.target.tool, device: claim.node.target.deviceId }
    const priority = { repo_lesson: 3, env_stack: 2, global_pref: 1, cold_archive: 0 }
    const selected = value.entries.filter(item => {
      if (!allowsText(item.summary)) return false
      if (item.bucket === 'env_stack') {
        const match = item.criteria.environment
        return record(match) && Object.keys(match).length > 0 &&
          Object.entries(match).every(([key, value]) => Object.hasOwn(facts, key) && facts[key] === value)
      }
      return item.bucket === 'global_pref' || item.bucket === 'repo_lesson' &&
        item.criteria.repositoryId === (claim.workspace?.repositoryId ?? claim.node.target?.workspaceId) &&
        Array.isArray(item.criteria.keywords) && item.criteria.keywords.some(word => typeof word === 'string' && query.includes(normalize(word)))
    }).sort((a, b) => priority[b.bucket] - priority[a.bucket])
    let bytes = 0
    const result: string[] = []
    for (const { summary } of selected) {
      const size = Buffer.byteLength(summary) + (result.length ? 1 : 0)
      if (bytes + size > 400 || result.includes(summary)) continue
      bytes += size
      result.push(summary)
      if (result.length === 3) break
    }
    return result
  }

  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.settings.read'() { return json({ settings: await settings() }) },
    async 'jarvis.settings.write'({ body }, ctx) {
      if (!record(body) || typeof body.expectedVersion !== 'number' || !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0) return invalid()
      let value: JarvisSettingsData
      try { value = validateJarvisSettingsData(body.settings, allowsText) } catch { return invalid() }
      const updatedAt = now()
      const automaticMemory = Object.hasOwn(body.settings as object, 'memoryConsolidation') && value.memoryConsolidation?.enabled === true
      const version = await save(ctx, 'preferences', 'jarvis', { settings: value, updatedAt, automaticMemory }, body.expectedVersion)
      return json({ ok: true, settings: { ...value, schema: 1, version, updatedAt } })
    },
    async 'notifications.read'() { return json(await notifications()) },
    async 'notifications.change'({ body }, ctx) {
      if (!record(body) || Object.keys(body).length !== 5 ||
          typeof body.alerts !== 'boolean' || typeof body.morningBrief !== 'boolean' ||
          typeof body.morningTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(body.morningTime) ||
          !['ask', 'auto_quiet', 'auto_notify'].includes(String(body.accountSwitch)) ||
          typeof body.revision !== 'number' || !Number.isSafeInteger(body.revision) || body.revision < 0) return invalid()
      const { revision, ...values } = body
      await save(ctx, 'preferences', 'notifications', values, revision)
      return json(await notifications())
    },
    async 'experience.read'({ query }, ctx) {
      return json(experienceView((await readExperience(await selected(query, ctx))).value))
    },
    async 'experience.update'({ query, body }, ctx) {
      if (!record(body)) return invalid()
      const id = await selected(query, ctx)
      const { revision, value } = await readExperience(id)
      if (body.action === 'save') {
        if (value.drafts.length >= 100) return conflict()
        const entry = parseEntry(body.proposal)
        if (matching(value.drafts, entry).length) return conflict()
        value.drafts.push(entry)
      } else if (body.action === 'decision' && validId(body.id) && typeof body.approve === 'boolean') {
        const draft = value.drafts.find(item => item.id === body.id)
        if (!draft) throw new AgentConsoleError('not_found')
        const merges = matching(value.entries, draft)
        const merge = merges.find(item => item.id === body.mergeId)
        if (body.approve && ((merges.length && !merge) || (body.mergeId !== undefined && !merge))) return conflict()
        if (body.approve) {
          if (merge) { merge.summary = draft.summary; merge.criteria = draft.criteria }
          else {
            if (value.entries.length >= 200 || (draft.bucket === 'global_pref' &&
                value.entries.filter(item => item.bucket === 'global_pref').length >= 10)) return conflict()
            value.entries.push(draft)
          }
        }
        value.drafts = value.drafts.filter(item => item !== draft)
      } else if (body.action === 'feedback' && validId(body.id) && validId(body.executionId) && typeof body.helpful === 'boolean') {
        const item = value.entries.find(entry => entry.id === body.id)
        if (!item) throw new AgentConsoleError('not_found')
        item.feedback ??= []
        if (!item.feedback.includes(body.executionId)) {
          item.feedback = [...item.feedback.slice(-127), body.executionId]
          item.misses = body.helpful ? 0 : (item.misses ?? 0) + 1
          if (item.misses >= 2) item.bucket = 'cold_archive'
        }
      } else if (body.action === 'promote') throw new AgentConsoleError('forbidden')
      else return invalid()
      await save(ctx, 'experience', id, value, revision)
      return json(experienceView(value))
    },
  }

  const services = AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
  services.push({
    operation: 'transfers.clipboard', path: '/api/transfers/clipboard', method: 'POST', scope: 'global', maxBodyBytes: 6 * 256 * 1024 + 2048,
    async handle({ body }, ctx) {
      if (!record(body)) return invalid()
      const stored = await documents.read<Clipboard>('preferences', 'clipboard')
      const value = stored?.value ?? { cursor: 0, entries: [] }
      const timestamp = now()
      if (body.action === 'pull') {
        const cursor = body.cursor
        if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0 || cursor > value.cursor) return invalid()
        const changes = value.entries.filter(item => item.seq > cursor)
        return json({ cursor: value.cursor, more: false, auto: false,
          entries: changes.filter(item => item.text !== null && item.createdAt > timestamp - 7 * day).map(({ seq, ...item }) => item),
          tombstones: changes.filter(item => item.text === null || item.createdAt <= timestamp - 7 * day).map(item => item.entryId),
        })
      }
      if (!['publish','delete'].includes(String(body.action)) || typeof body.entryId !== 'string' || !uuid.test(body.entryId)) return invalid()
      const entryId = body.entryId.toLowerCase()
      const existing = value.entries.find(item => item.entryId === entryId)
      if (body.action === 'publish') {
        if (body.mode !== 'manual' || typeof body.sourceApp !== 'string' || !body.sourceApp.trim() ||
            Buffer.byteLength(body.sourceApp) > 128 || /[\x00-\x1f\x7f]|password|bitwarden|keepass/iu.test(body.sourceApp) ||
            typeof body.text !== 'string' || !body.text.length || body.text.includes('\0') ||
            Buffer.byteLength(body.text) > 256 * 1024 || !allowsText(body.text)) return invalid()
        if (existing) {
          if (existing.text !== null && (existing.text !== body.text || existing.sourceApp !== body.sourceApp)) return conflict()
          return json({ ok: true })
        }
      } else if (existing?.text === null) return json({ ok: true })
      value.entries = value.entries.filter(item => item.entryId !== entryId && item.createdAt > timestamp - 7 * day)
      value.entries.push({ seq: ++value.cursor, entryId, deviceId: 'console', sourceApp: String(body.sourceApp ?? ''),
        text: body.action === 'delete' ? null : String(body.text), createdAt: timestamp })
      while (value.entries.length > 128 || Buffer.byteLength(JSON.stringify(value)) > 950 * 1024) value.entries.shift()
      await save(ctx, 'preferences', 'clipboard', value, stored?.revision ?? 0)
      return json({ ok: true })
    },
  })
  return { services, notifications, settings, experience, quietAt: async (at = now()) => (await readPlatformNotificationPolicy(documents, at)).quiet }
}

function json(value: unknown) { return { kind: 'json' as const, value: value as AgentConsoleJson } }
