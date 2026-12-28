import { createHash } from 'node:crypto'
import type { AgentLifeThreadContext, AgentLifeThreadProvider } from '../../../../../packages/plugin-sdk/contracts/agentLifeThread.js'
import type { GenericLifeInterest } from '../../../../../packages/plugin-sdk/contracts/personaExtension.js'
import type { LongTermMemoryEntry, UnifiedStoragePort, UnifiedScopeKey } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { mergeLifeInterestUpdate, normalizeGenericLifeInterests } from '../../../../../packages/plugin-sdk/modules/persona/domain/genericLifeInterests.js'
import { readPersonalFollowFeed } from '../../simulation/infrastructure/agentPersonalFollow.js'

export interface InterestSources {
  readonly anime?: { provider: AgentLifeThreadProvider; context: (signal: AbortSignal) => AgentLifeThreadContext }
  readonly readFeed?: typeof readPersonalFollowFeed
}

async function readInterestEntries(storage: UnifiedStoragePort, scope: UnifiedScopeKey, now: number, allows: (text: string) => boolean) {
  const entries = await storage.longTerm.listEntries({
    viewerScope: scope, entryTrustDomain: scope.trustDomain, exactScopeOnly: scope.trustDomain === 'public',
    kinds: ['self_note'], statuses: ['active'], includeEmbeddings: false, limit: 80, now,
  })
  const interests = new Map<string, { item: GenericLifeInterest; entry: LongTermMemoryEntry }>()
  for (const entry of entries) {
    if (!entry.tags.some(tag => tag === 'interest' || tag === 'life_interest') || !allows(entry.content)) continue
    let parsed: unknown
    try { parsed = JSON.parse(entry.content) } catch { parsed = entry.content }
    const values = typeof parsed === 'string' ? [{ id: entry.id, title: parsed, sourceId: entry.id,
      kind: 'custom', addedAt: entry.createdAt, lastSyncAt: entry.updatedAt }] : Array.isArray(parsed) ? parsed : [parsed]
    for (const item of normalizeGenericLifeInterests(values)) {
      if (!interests.has(item.id) && allows(JSON.stringify(item)) && [item.title, ...item.notes].every(allows)) interests.set(item.id, { item, entry })
    }
  }
  return [...interests.values()].filter(({ item }) => item.status === 'active').slice(0, 12)
}

export async function listLifeInterests(storage: UnifiedStoragePort, scope: UnifiedScopeKey, now: number, allows: (text: string) => boolean) {
  return (await readInterestEntries(storage, scope, now, allows)).map(({ item }) => item)
}

/** Only a previously recorded source is eligible. The model may select its ID, never a URL or query. */
export async function exploreInterest(input: {
  storage: UnifiedStoragePort; scope: UnifiedScopeKey; item: GenericLifeInterest; sources: InterestSources
  now: number; signal: AbortSignal; allows: (text: string) => boolean; isCurrent?: () => boolean
}): Promise<string | null> {
  const { storage, scope, sources, signal, now, allows } = input
  const live = () => !signal.aborted && input.isCurrent?.() !== false
  let item = input.item
  if (!live() || scope.trustDomain !== 'owner' || !allows(item.title) || !allows(JSON.stringify(item))) return null
  const generation = await storage.longTerm.getDeletionGeneration?.(scope.agentId)
  let notes: string[] = []
  if (item.kind === 'github' || item.kind === 'steam') {
    if (!item.sourceUrl || !allows(item.sourceUrl)) return null
    const rows = await (sources.readFeed ?? readPersonalFollowFeed)(item.sourceUrl, live, { signal })
    notes = rows.filter(row => [row.title, row.url, row.summary].every(allows))
      .map(row => row.title.trim().slice(0, 140)).filter(Boolean).slice(0, 2)
  } else if (item.kind === 'anime' && sources.anime) {
    const { provider, context } = sources.anime
    const guard = context(signal)
    if (!/^\d+$/u.test(item.sourceId)) {
      const match = await provider.resolve({ title: item.title }, guard)
      if (!live() || !match.ok || !allows(match.title)) return null
      item = { ...item, sourceId: match.sourceId, title: match.title }
    }
    const update = await provider.sync({ sourceId: item.sourceId, title: item.title }, guard)
    if ('error' in update || !guard.isCurrent()) return null
    notes = update.newNotes.filter(note => note.startsWith('〔官方〕') && allows(note))
  }
  const fresh = notes.filter(note => !item.notes.includes(note) && allows(note))
  if (!fresh.length) return null
  const content = JSON.stringify(mergeLifeInterestUpdate(item, { newNotes: fresh, now }))
  const slice = '看了《' + item.title + '》的更新，' + fresh[0]
  if (!allows(content) || !allows(slice)) return null
  signal.throwIfAborted()
  const current = (await readInterestEntries(storage, scope, now, allows)).find(value => value.item.id === item.id)
  if (!live() || !current || JSON.stringify(current.item) !== JSON.stringify(input.item)) return null
  const { entry } = current
  const { authorId, messageId } = entry.provenance
  await storage.longTerm.upsertEntry({
    ...(generation === undefined ? {} : { expectedDeletionGeneration: generation }),
    scope: entry.scope, ...(entry.subjectId ? { subjectId: entry.subjectId } : {}),
    kind: 'self_note', content, tags: ['life_interest', 'source_update'], portable: false, epistemic: 'observed',
    provenance: { sourceScopeKey: entry.scopeKey, occurredAt: now,
      ...(authorId ? { authorId } : {}), ...(messageId ? { messageId } : {}),
      receiptId: 'feed:' + createHash('sha256').update(JSON.stringify([item.id, fresh])).digest('hex') }, now,
  })
  return slice
}
