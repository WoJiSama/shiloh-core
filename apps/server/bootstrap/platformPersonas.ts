import { createHash } from 'node:crypto'
import { AgentConsoleError, type AgentConsoleJson } from '../../../packages/core/contracts/agentConsole.js'
import { randomUUID } from 'node:crypto'
import type { AuthorizationContext } from '../../../packages/core/contracts/authorization.js'
import type { SqlExecutor } from '../../../packages/core/contracts/persistence.js'
import type { PlatformAuthority, ScopedDocuments } from '../../../packages/core/storage-sql/sql/infrastructure/identity.js'
import { WEB_SESSION_ID_PATTERN } from '../../../packages/plugin-sdk/contracts/jarvisWeb.js'

export interface PersonaLibrary {
  personas: Record<string, AgentConsoleJson>[]
  groupBindings: Record<string, string>
  accountBindings: Record<string, string>
  privateBinding: string
}
const fields = ['identity', 'tone', 'notes', 'description', 'personality', 'background', 'systemPrompt', 'speakingStyle'] as const
const lists = ['speechStyle', 'preferences', 'boundaries'] as const
const invalid = () => new AgentConsoleError('invalid_request')
const conflict = () => new AgentConsoleError('conflict')
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const roleId = (value: unknown): value is string => typeof value === 'string' && WEB_SESSION_ID_PATTERN.test(value)
export const personaLibraryKind = 'owner_personas'
export const personaUsedKind = 'owner_persona_used'
export const roleDocumentKind = 'conversation_role'
export const defaultPersonaName = (agentId: string) => agentId === 'shiloh' ? 'Hespera' : agentId
export const personaLibraryKey = (agentId: string) => createHash('sha256').update(agentId).digest('hex')

export function createPersonaLibrary(documents: ScopedDocuments, auth: PlatformAuthority, source: unknown, base: Record<string, unknown>,
  allows: (text: string) => boolean,
  protectedRoles: (previous: PersonaLibrary, tx: SqlExecutor) => Promise<readonly string[]>) {
  const key = personaLibraryKey(auth.agentId)
  const safe = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) && allows(value)
  const safeObject = (value: unknown) => object(value) ? value : {}
  function normalize(rows: unknown, strict: boolean) {
    if (!Array.isArray(rows) || rows.length > 500) throw invalid()
    const seen = new Set<string>()
    const names = new Set<string>()
    const personas: PersonaLibrary['personas'] = []
    for (const value of rows) {
      if (!object(value) || !roleId(value.id) || value.id === 'default' ||
        !safe(value.id, 128) || !safe(value.name, 200) || !value.name.trim() ||
        seen.has(value.id) || names.has(value.name.trim().toLowerCase())) {
        if (strict) throw invalid()
        continue
      }
      if (strict && Object.keys(value).some(field => !['id','name','moods', ...fields, ...lists].includes(field))) throw invalid()
      const row: Record<string, AgentConsoleJson> = { id: value.id, name: value.name.trim() }
      for (const field of fields) {
        if (value[field] === undefined) continue
        if (safe(value[field], 32768)) row[field] = value[field] as string
        else if (strict) throw invalid()
      }
      for (const field of lists) {
        const list = value[field]
        if (list === undefined) continue
        if (Array.isArray(list) && list.length <= 256 && list.every(item => safe(item, 1000))) row[field] = list
        else if (strict) throw invalid()
      }
      if (value.moods !== undefined) {
        const moods = value.moods
        const mood = (item: unknown): item is Record<string, AgentConsoleJson> => object(item) &&
          Object.keys(item).every(key => ['name','hint','probability'].includes(key)) && safe(item.name, 200) && !!item.name.trim() &&
          safe(item.hint, 2000) && !!item.hint.trim() && (item.probability === undefined ||
            typeof item.probability === 'number' && Number.isFinite(item.probability) && item.probability >= 0 && item.probability <= 1)
        if (Array.isArray(moods) && moods.length <= 100 && moods.every(mood)) row.moods = moods
        else if (strict) throw invalid()
      }
      seen.add(value.id)
      names.add(value.name.trim().toLowerCase())
      personas.push(row)
    }
    return personas
  }
  function bindingMap(value: unknown, valid: ReadonlySet<AgentConsoleJson>, strict: boolean) {
    if (!object(value) || Object.keys(value).length > 500) {
      if (strict) throw invalid()
      return {}
    }
    const entries = Object.entries(value).filter(([id, role]) => roleId(id) && safe(id, 128) &&
      typeof role === 'string' && valid.has(role))
    if (strict && entries.length !== Object.keys(value).length) throw invalid()
    return Object.fromEntries(entries) as Record<string, string>
  }
  const seedSource = safeObject(source)
  const personas = normalize(seedSource.personas ?? [], false)
  const seedIds = new Set(['default', ...personas.map(row => row.id!)])
  const seed: PersonaLibrary = {
    personas, groupBindings: bindingMap(seedSource.groupBindings, seedIds, false),
    accountBindings: bindingMap(seedSource.accountBindings, seedIds, false),
    privateBinding: typeof seedSource.privateBinding === 'string' && seedIds.has(seedSource.privateBinding) ? seedSource.privateBinding : '',
  }
  async function read(tx?: SqlExecutor) {
    const stored = await documents.read<PersonaLibrary>(personaLibraryKind, key, tx)
    const original=stored?.value??seed
    const library=auth.scope.ownerUserId===auth.rootScope.ownerUserId ? original :
      {personas:original.personas,privateBinding:'',groupBindings:{},accountBindings:{}}
    return {library,revision:stored?.revision??0}
  }
  const view = (library: PersonaLibrary, revision: number) => ({ ...library, revision: String(revision), basePersona: {
    name: safe(base.name, 200) && base.name.trim() ? base.name : defaultPersonaName(auth.agentId),
    ...(safe(base.identity, 32768) ? { identity: base.identity } : {}), ...(safe(base.tone, 32768) ? { tone: base.tone } : {}),
  } })
  async function save(value: unknown, actor: AuthorizationContext, transaction: <T>(work: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
    guard: () => void) {
    if (actor.role!=='owner') throw new AgentConsoleError('forbidden')
    if (!object(value) || Object.keys(value).some(key => !['personas','revision','groupBindings','accountBindings','privateBinding'].includes(key)) ||
      typeof value.revision !== 'string' || !/^(0|[1-9]\d{0,14})$/u.test(value.revision)) throw invalid()
    const expected = Number(value.revision)
    const personas = normalize(value.personas, true)
    const valid = new Set(['default', ...personas.map(row => row.id!)])
    return transaction(async tx => {
      guard()
      await auth.assertCurrent(tx, actor)
      const current = await read(tx)
      if (expected !== current.revision) throw conflict()
      const groupBindings = value.groupBindings === undefined ? current.library.groupBindings : bindingMap(value.groupBindings, valid, true)
      const accountBindings = value.accountBindings === undefined ? current.library.accountBindings : bindingMap(value.accountBindings, valid, true)
      const privateBinding = value.privateBinding === undefined ? current.library.privateBinding : value.privateBinding
      if (typeof privateBinding !== 'string' || (privateBinding !== '' && !valid.has(privateBinding)) ||
        [...Object.values(groupBindings), ...Object.values(accountBindings)].some(role => !valid.has(role))) throw conflict()
      const next = { personas, groupBindings, accountBindings, privateBinding }
      // A second administrator can edit shared templates, never the original user's bindings.
      const original=auth.scope.ownerUserId===auth.rootScope.ownerUserId ? undefined :
        (await documents.read<PersonaLibrary>(personaLibraryKind,key,tx))?.value??seed
      if (original && [...Object.values(original.groupBindings),...Object.values(original.accountBindings),original.privateBinding]
        .some(role=>role && !valid.has(role))) throw conflict()
      if ((await protectedRoles(current.library, tx)).some(role => !valid.has(role))) throw conflict()
      guard()
      const revision = await documents.save(personaLibraryKind, key, original ? {...original,personas} : next, current.revision, tx)
      return view(next, revision)
    })
  }
  return {
    seed, read, async view() { const data = await read(); return view(data.library, data.revision) }, save,
    async add(name: string, actor: AuthorizationContext, transaction: Parameters<typeof save>[2], guard: () => void) {
      if (actor.role !== 'owner') throw new AgentConsoleError('forbidden')
      const current = await read()
      if (current.library.personas.some(row => String(row.name).toLowerCase() === name.toLowerCase())) throw conflict()
      await save({ revision: String(current.revision), personas: [...current.library.personas, { id: randomUUID(), name }] },
        actor, transaction, guard)
    },
  }
}
