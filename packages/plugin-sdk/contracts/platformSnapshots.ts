import type { ConversationAddress, PlatformUserRef } from './agentBinding.js'

export interface MessageImage {
  readonly mime: string
  readonly base64: string
  /** Optional platform-neutral rendering hint; native parameters belong to adapters. */
  readonly presentation?: 'sticker'
}

export interface ConversationMemberProfile {
  readonly nickname?: string
  readonly conversationName?: string
  readonly title?: string
  readonly level?: string
  /** Verified platform timestamps in milliseconds; missing or zero values are omitted. */
  readonly joinedAt?: number
  readonly lastSpokeAt?: number
  readonly mutedUntil?: number
  readonly gender?: 'male' | 'female' | 'unknown'
  readonly age?: number
  readonly region?: string
}

export interface ConversationMember {
  readonly user: PlatformUserRef
  readonly displayName: string
  readonly role: 'owner' | 'admin' | 'member' | 'unknown'
  /** Lists expose only names; individual reads may include additional platform-provided details. */
  readonly profile?: ConversationMemberProfile
}

export interface ConversationMemberSnapshot {
  readonly target: ConversationAddress
  readonly observedAt: number
  readonly member: ConversationMember
}

export interface ConversationMembersSnapshot {
  readonly target: ConversationAddress
  readonly observedAt: number
  readonly members: readonly ConversationMember[]
  readonly complete: true
}
