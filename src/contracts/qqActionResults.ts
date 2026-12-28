export interface AgentGiftResult {
  readonly state: 'confirmed' | 'failed' | 'unknown'
  readonly completed: 0 | 1
  readonly code?: string
}

export type AgentRedPacketPhase = 'claimed' | 'password_pending' | 'password_confirmed' | 'grab_pending' | 'finished'
export interface AgentRedPacketResult {
  readonly state: 'confirmed' | 'failed' | 'unknown' | 'cancelled' | 'skipped'
  readonly phase: AgentRedPacketPhase
  readonly code: string
  readonly passwordConfirmed: boolean
  readonly grabbed: boolean
  readonly amountFen?: number
}
