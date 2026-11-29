import type { CognitionLink, CognitionSource, CognitionState } from '../../../contracts/agentCognition.js'
import { COGNITION_LIMITS, cognitionLinkIsDependency } from './cognitionState.js'

/** Pressure eviction may only shorten retention; evidence younger than this always stays. */
export const COGNITION_RETENTION_MIN_AGE_MS = 12 * 60 * 60 * 1000
/** Share of the source cap at which the oldest unreferenced sources are retired early, and the
 * share they are trimmed back to. The pass runs inside every write, so nothing collects between sweeps. */
export const COGNITION_PRESSURE_HIGH = 0.9, COGNITION_PRESSURE_LOW = 0.8

export interface CognitionRetentionPolicy { readonly retentionMs: number }

export interface CognitionRetentionResult {
  readonly state: CognitionState
  /** Ids absent from `state` that were active in the input. */
  readonly retired: ReadonlySet<string>
  /** Sources left before their retention expired to stay under the cap. */
  readonly pressure: boolean
}

const order = (left: CognitionSource, right: CognitionSource) => left.occurredAt - right.occurredAt || left.id.localeCompare(right.id)

/**
 * Retain the evidence closure first, then drop aged raw sources. `value` must already validate.
 *
 * Nodes, revocation tombstones, invalidation rules and checkpoints are never removed, nor is a
 * source they cite. An evidence link keeps its evidence only while the record it supports is
 * itself retained. What remains is raw material for consolidation: recall renders nodes, never
 * source text, and the chat history keeps the original messages.
 */
export function retainCognitionSources(value: CognitionState, policy: CognitionRetentionPolicy, now: number): CognitionRetentionResult {
  if (!policy || !Number.isSafeInteger(policy.retentionMs) || policy.retentionMs <= 0 || !Number.isSafeInteger(now) || now < 0) throw new Error('认知保留策略无效')
  const { sources, links, nodes, invalidations } = value
  const pressure = sources.length >= Math.floor(COGNITION_LIMITS.sources * COGNITION_PRESSURE_HIGH)
  const expiredBefore = now - policy.retentionMs
  if (!pressure && !sources.some(source => source.status === 'active' && source.occurredAt <= expiredBefore)) {
    return { state: value, retired: new Set(), pressure: false }
  }
  const byId = new Map(sources.map(source => [source.id, source])), byNode = new Map(nodes.map(node => [node.id, node]))
  const cited = new Set(invalidations.flatMap(rule => rule.sourceIds ?? []))
  for (const node of nodes) for (const id of node.sourceIds) cited.add(id)
  const eligible = (source: CognitionSource) => source.occurredAt <= expiredBefore ||
    pressure && source.occurredAt <= now - COGNITION_RETENTION_MIN_AGE_MS
  const evictable = new Set(sources.filter(source => source.status === 'active' && !cited.has(source.id) && eligible(source)).map(source => source.id))
  // Evidence that something retained still depends on is forced to stay.
  const forced = new Set<string>()
  for (let changed = true; changed;) {
    changed = false
    for (const link of links) {
      const supported = !byId.has(link.to) || !evictable.has(link.to) || forced.has(link.to)
      if (!supported || !cognitionLinkIsDependency(link, byNode)) continue
      for (const id of [link.from, ...link.sourceIds]) {
        if (evictable.has(id) && !forced.has(id)) { forced.add(id); changed = true }
      }
    }
  }
  const free = sources.filter(source => evictable.has(source.id) && !forced.has(source.id)).sort(order)
  const retired = new Set<string>(), low = Math.floor(COGNITION_LIMITS.sources * COGNITION_PRESSURE_LOW)
  let remaining = sources.length, squeezed = false
  // Oldest first. Expired sources always go; under pressure the rest go until the ledger is back at the low share.
  for (const source of free) {
    const expired = source.occurredAt <= expiredBefore
    if (!expired && remaining <= low) break
    retired.add(source.id); remaining--
    if (!expired) squeezed = true
  }
  // An expression left without any supporter can no longer be re-verified, so it leaves with them.
  for (let changed = true; changed;) {
    changed = false
    for (const source of sources) {
      if (source.kind !== 'self-expression' || forced.has(source.id) || retired.has(source.id) || !evictable.has(source.id)) continue
      if (links.some(link => link.to === source.id && !retired.has(link.from) && !link.sourceIds.some(id => retired.has(id)))) continue
      retired.add(source.id); squeezed = true; changed = true
    }
  }
  if (!retired.size) return { state: value, retired, pressure: false }
  const kept = (link: CognitionLink) => !retired.has(link.from) && !retired.has(link.to) && !link.sourceIds.some(id => retired.has(id))
  return { state: { ...value, sources: sources.filter(source => !retired.has(source.id)), links: links.filter(kept) }, retired, pressure: squeezed }
}
