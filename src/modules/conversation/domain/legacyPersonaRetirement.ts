/**
 * Hardcoded behaviors superseded in Phases 2–7 by AgentKernel,
 * PersonaExtensionPipeline, and QqParticipationPolicy.
 */
export const RETIRED_LEGACY_PERSONA_BEHAVIORS = Object.freeze([
  'hardcoded_mood_and_stamina_decay',
  'unprompted_group_chatter_wake_loop',
  'forced_human_delay_and_typos',
  'legacy_prompt_persona_override_in_task_turns',
  'cross_domain_memory_bleed_in_qq_groups',
] as const)

export function evaluateLegacyConversationBypass(input: {
  platform: string
  qqKernelEnabled: boolean
  ownerPrivateEnabled: boolean
  groupChatEnabled: boolean
  conversationKind: 'private' | 'group'
  isOwner: boolean
  isHostAdminCommand: boolean
}): {
  readonly routeToAgentKernel: boolean
  readonly allowLegacyEngine: boolean
  readonly reason: string
} {
  if (input.platform !== 'qq') {
    return { routeToAgentKernel: false, allowLegacyEngine: true, reason: 'non_qq_platform' }
  }
  if (input.isHostAdminCommand) {
    return { routeToAgentKernel: false, allowLegacyEngine: true, reason: 'host_admin_command' }
  }
  if (!input.qqKernelEnabled) {
    return { routeToAgentKernel: false, allowLegacyEngine: true, reason: 'qq_kernel_disabled' }
  }
  if (input.conversationKind === 'private' && input.isOwner && input.ownerPrivateEnabled) {
    return { routeToAgentKernel: true, allowLegacyEngine: false, reason: 'owner_private_kernel' }
  }
  if (input.conversationKind === 'group' && input.groupChatEnabled) {
    return { routeToAgentKernel: true, allowLegacyEngine: false, reason: 'group_public_kernel' }
  }
  if (input.conversationKind === 'private' && !input.isOwner && input.groupChatEnabled) {
    return { routeToAgentKernel: true, allowLegacyEngine: false, reason: 'public_private_kernel' }
  }

  return { routeToAgentKernel: false, allowLegacyEngine: true, reason: 'qq_conversation_disabled' }
}
