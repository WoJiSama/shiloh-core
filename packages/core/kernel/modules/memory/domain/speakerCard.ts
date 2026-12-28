/**
 * Pure domain builder for concise, privacy-safe speaker memory cards.
 * Zero Node/infra/third-party imports (enforced by scripts/check-boundaries.mjs).
 */
import type {
  LongTermMemoryEntry,
  LongTermMemoryKind,
  MemoryEpistemic,
  MemoryRedactionRule,
  UnifiedScopeKey,
} from '../../../../../plugin-sdk/contracts/unifiedStorage.js'
import {
  canScopeReadLongTermEntry,
  isEntryRedactedByRules,
  tokenizeForSearch,
} from '../../../../../plugin-sdk/modules/storage/domain/unifiedStorageDomain.js'

export interface SpeakerCardInput {
  readonly viewerScope: UnifiedScopeKey
  readonly senderId: string
  readonly senderName: string
  readonly entries: readonly LongTermMemoryEntry[]
  readonly redactions?: readonly MemoryRedactionRule[]
  readonly now: number
  readonly maxItems?: number
  readonly maxChars?: number
}

export interface SpeakerCardResult {
  readonly memoryIds: readonly string[]
  readonly text: string
}

const DEFAULT_MAX_ITEMS = 3
const DEFAULT_MAX_CHARS = 260
const SPEAKER_CARD_KINDS: ReadonlySet<LongTermMemoryKind> = new Set([
  'person_fact',
  'preference',
  'relationship',
])
const EPISTEMIC_RANK: Record<MemoryEpistemic, number> = {
  confirmed: 4,
  observed: 3,
  reported: 2,
  inferred: 1,
}

function sanitizeLine(value: string): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

function normalizeForDedupe(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function truncateCodePoints(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value
  if (maxUnits <= 1) return maxUnits === 1 ? '…' : ''
  const chars = Array.from(value)
  let out = ''
  const limit = maxUnits - 1
  for (const ch of chars) {
    if (out.length + ch.length > limit) break
    out += ch
  }
  return out ? `${out.trimEnd()}…` : ''
}

function isNearDuplicate(
  candidateKey: string,
  candidateTokens: ReadonlySet<string>,
  accepted: readonly { key: string; tokens: ReadonlySet<string> }[],
): boolean {
  for (const existing of accepted) {
    if (candidateKey === existing.key) return true
    const minLen = Math.min(candidateKey.length, existing.key.length)
    const maxLen = Math.max(candidateKey.length, existing.key.length)
    if (
      minLen >= 6
      && minLen / maxLen >= 0.7
      && (candidateKey.includes(existing.key) || existing.key.includes(candidateKey))
    ) {
      return true
    }
    if (candidateTokens.size >= 3 && existing.tokens.size >= 3) {
      let intersection = 0
      for (const token of candidateTokens) {
        if (existing.tokens.has(token)) intersection++
      }
      const union = candidateTokens.size + existing.tokens.size - intersection
      if (union > 0 && intersection / union >= 0.8) return true
    }
  }
  return false
}

function computeQualityScore(entry: Pick<LongTermMemoryEntry, 'importance' | 'confidence'>): number {
  const importance = Number.isFinite(entry.importance) ? entry.importance : 0
  const confidence = Number.isFinite(entry.confidence) ? entry.confidence : 0
  return importance * 0.6 + confidence * 0.4
}

export function buildSpeakerCard(input: SpeakerCardInput): SpeakerCardResult | null {
  const senderId = String(input.senderId ?? '').trim()
  if (!senderId) return null

  const maxItems = input.maxItems ?? DEFAULT_MAX_ITEMS
  const maxChars = input.maxChars ?? DEFAULT_MAX_CHARS
  if (!Number.isFinite(maxItems) || maxItems <= 0) return null
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null

  const itemLimit = Math.floor(maxItems)
  const charLimit = Math.floor(maxChars)
  const redactions = input.redactions ?? []

  const candidates: Array<{
    readonly entry: LongTermMemoryEntry
    readonly text: string
    readonly epistemicRank: number
    readonly qualityScore: number
  }> = []

  for (const entry of input.entries) {
    if (entry.subjectId !== senderId) continue
    if (!SPEAKER_CARD_KINDS.has(entry.kind)) continue
    if (!canScopeReadLongTermEntry(input.viewerScope, entry, { now: input.now })) continue
    if (redactions.length > 0 && isEntryRedactedByRules(entry, redactions)) continue

    const text = sanitizeLine(entry.content)
    if (!text) continue

    candidates.push({
      entry,
      text,
      epistemicRank: EPISTEMIC_RANK[entry.epistemic],
      qualityScore: computeQualityScore(entry),
    })
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    if (a.epistemicRank !== b.epistemicRank) return b.epistemicRank - a.epistemicRank
    if (a.qualityScore !== b.qualityScore) return b.qualityScore - a.qualityScore
    if (a.entry.updatedAt !== b.entry.updatedAt) return b.entry.updatedAt - a.entry.updatedAt
    return a.entry.id.localeCompare(b.entry.id)
  })

  const cleanName = sanitizeLine(input.senderName) || senderId
  const prefix = `关于 ${cleanName}：`
  if (prefix.length >= charLimit) return null

  const separator = '；'
  const acceptedKeys: Array<{ key: string; tokens: ReadonlySet<string> }> = []
  const selectedIds: string[] = []
  const selectedItems: string[] = []
  let currentLength = prefix.length

  for (const candidate of candidates) {
    if (selectedItems.length >= itemLimit) break
    const key = normalizeForDedupe(candidate.text)
    if (!key) continue
    const tokens = new Set(tokenizeForSearch(candidate.text))
    if (isNearDuplicate(key, tokens, acceptedKeys)) continue

    const addedSep = selectedItems.length > 0 ? separator.length : 0
    const remaining = charLimit - currentLength - addedSep
    if (remaining <= 0) break

    let itemText = candidate.text
    if (itemText.length > remaining) {
      if (selectedItems.length > 0) break
      if (remaining < 4) return null
      itemText = truncateCodePoints(itemText, remaining)
      if (!itemText) return null
    }

    acceptedKeys.push({ key, tokens })
    selectedIds.push(candidate.entry.id)
    selectedItems.push(itemText)
    currentLength += addedSep + itemText.length
  }

  if (selectedIds.length === 0) return null

  return {
    memoryIds: selectedIds,
    text: `${prefix}${selectedItems.join(separator)}`,
  }
}
