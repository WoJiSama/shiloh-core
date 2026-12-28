import type { ConversationAddress, PlatformAccountRef } from '../../plugin-sdk/contracts/agentBinding.js'

/** Evidence persisted by the previous cognition ledger. */
export interface CognitionSource {
  id: string
  agentId: string
  conversation: ConversationAddress
  kind: 'message' | 'self-expression' | 'receipt'
  nativeId: string
  authorId: string
  occurredAt: number
  content: string
  revision: number
  participantIds: string[]
  /** The owning runtime still verifies the original record before every use. */
  status: 'active' | 'revoked'
}

export type CognitionNodeKind = 'experience' | 'observation' | 'interest' | 'opinion' | 'habit' | 'procedure' | 'page' | 'goal' | 'receipt' | 'person'
export interface CognitionNode {
  id: string
  kind: CognitionNodeKind
  content: string
  topic: string
  epistemic: 'reported' | 'observed' | 'inferred' | 'desired'
  conversation: ConversationAddress
  audience: 'scene' | 'self'
  sourceIds: string[]
  sourceVersions: Record<string, number>
  status: 'active' | 'superseded' | 'invalid'
  supersedes?: string
  createdAt: number
  updatedAt: number
}

export type CognitionRelation = 'supports' | 'contradicts' | 'refines' | 'participates' | 'motivates' | 'result' | 'related'
export interface CognitionLink {
  id: string
  from: string
  to: string
  /** goal -> receipt `result` records association; the raw receipt proves the outcome. */
  kind: CognitionRelation
  sourceIds: string[]
}

export interface CognitionInvalidation {
  id: string
  account?: PlatformAccountRef
  conversation?: ConversationAddress
  sourceIds?: string[]
  authorId?: string
  before: number
}

export interface CognitionState {
  version: 1
  agentId: string
  revision: number
  privacyRevision: number
  sources: CognitionSource[]
  nodes: CognitionNode[]
  links: CognitionLink[]
  invalidations: CognitionInvalidation[]
  /** Input fingerprints, checkpointed atomically with the resulting changes. */
  processed: string[]
}

export interface CognitionGuard {
  isCurrent(): boolean
  signal?: AbortSignal
  ensureCurrent?(signal?: AbortSignal): Promise<void>
}

export interface CognitionRedis {
  get(key: string): Promise<unknown>
  set(key: string, value: string, options?: { NX?: boolean; EX?: number; PX?: number }): Promise<unknown>
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}
