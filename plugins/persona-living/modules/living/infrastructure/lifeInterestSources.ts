import type { GenericLifeInterest } from '../../../../../packages/plugin-sdk/contracts/personaExtension.js'
import type { LongTermMemoryEntry, UnifiedStoragePort, UnifiedScopeKey } from '../../../../../packages/plugin-sdk/contracts/unifiedStorage.js'
import { normalizeGenericLifeInterests } from '../../../../../packages/plugin-sdk/modules/persona/domain/genericLifeInterests.js'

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
