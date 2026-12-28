import type { PersonaText } from '../modules/conversation/domain/personaSource.js'

export type VoiceRenderKind =
  | 'morning_briefing'
  | 'evening_briefing'
  | 'reminder'
  | 'goal_finding'
  | 'group_welcome'
  | 'governance_warn'
  | 'approval_prompt'

export interface VoiceRenderRequest {
  readonly kind: VoiceRenderKind
  readonly facts: Readonly<Record<string, unknown>>
  readonly fallbackText: string
  readonly persona?: PersonaText | null
  readonly requiredTokens?: readonly string[]
  readonly maxChars?: number
  readonly signal?: AbortSignal
}

export interface VoiceRenderResult {
  readonly text: string
  readonly renderedByModel: boolean
  readonly fallbackReason?: string
}

export interface PersonaVoiceRenderer {
  render(request: VoiceRenderRequest): Promise<VoiceRenderResult>
}
