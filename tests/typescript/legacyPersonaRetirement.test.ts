import assert from 'node:assert/strict'
import test from 'node:test'

import {
  evaluateLegacyConversationBypass,
  RETIRED_LEGACY_PERSONA_BEHAVIORS,
} from '../../apps/server/modules/conversation/domain/legacyPersonaRetirement.js'

type ConversationBypassInput = Parameters<typeof evaluateLegacyConversationBypass>[0]

const ownerQqDm = {
  platform: 'qq',
  qqKernelEnabled: true,
  ownerPrivateEnabled: true,
  groupChatEnabled: true,
  conversationKind: 'private',
  isOwner: true,
  isHostAdminCommand: false,
} satisfies ConversationBypassInput

const conversationCases: readonly {
  name: string
  overrides: Partial<ConversationBypassInput>
  routeToAgentKernel: boolean
  reason: string
}[] = [
  {
    name: 'routes an owner QQ DM through AgentKernel with group chat disabled',
    overrides: { groupChatEnabled: false },
    routeToAgentKernel: true,
    reason: 'owner_private_kernel',
  },
  {
    name: 'routes an owner message in a QQ group through the public kernel route',
    overrides: { conversationKind: 'group', ownerPrivateEnabled: false },
    routeToAgentKernel: true,
    reason: 'group_public_kernel',
  },
  {
    name: 'routes a non-owner QQ DM through the public private kernel route',
    overrides: { isOwner: false, ownerPrivateEnabled: false },
    routeToAgentKernel: true,
    reason: 'public_private_kernel',
  },
  {
    name: 'gives QQ # host admin commands priority over the enabled kernel route',
    overrides: { isHostAdminCommand: true },
    routeToAgentKernel: false,
    reason: 'host_admin_command',
  },
  {
    name: 'preserves the host admin command reason with the QQ kernel disabled',
    overrides: { isHostAdminCommand: true, qqKernelEnabled: false },
    routeToAgentKernel: false,
    reason: 'host_admin_command',
  },
  {
    name: 'keeps DingTalk on its existing adapter path',
    overrides: { platform: 'dingtalk' },
    routeToAgentKernel: false,
    reason: 'non_qq_platform',
  },
  {
    name: 'falls back when the QQ kernel is disabled',
    overrides: { qqKernelEnabled: false },
    routeToAgentKernel: false,
    reason: 'qq_kernel_disabled',
  },
  {
    name: 'falls back for an owner QQ DM when owner private routing is disabled',
    overrides: { ownerPrivateEnabled: false },
    routeToAgentKernel: false,
    reason: 'qq_conversation_disabled',
  },
  {
    name: 'falls back for a QQ group when group chat routing is disabled',
    overrides: { conversationKind: 'group', groupChatEnabled: false },
    routeToAgentKernel: false,
    reason: 'qq_conversation_disabled',
  },
  {
    name: 'falls back for a non-owner QQ DM when group chat routing is disabled',
    overrides: { isOwner: false, groupChatEnabled: false },
    routeToAgentKernel: false,
    reason: 'qq_conversation_disabled',
  },
]

for (const { name, overrides, routeToAgentKernel, reason } of conversationCases) {
  test(name, () => {
    assert.deepEqual(evaluateLegacyConversationBypass({ ...ownerQqDm, ...overrides }), {
      routeToAgentKernel,
      allowLegacyEngine: !routeToAgentKernel,
      reason,
    })
  })
}

test('the frozen retirement catalog contains all five legacy persona behaviors', () => {
  assert.equal(Object.isFrozen(RETIRED_LEGACY_PERSONA_BEHAVIORS), true)
  assert.deepEqual(RETIRED_LEGACY_PERSONA_BEHAVIORS, [
    'hardcoded_mood_and_stamina_decay',
    'unprompted_group_chatter_wake_loop',
    'forced_human_delay_and_typos',
    'legacy_prompt_persona_override_in_task_turns',
    'cross_domain_memory_bleed_in_qq_groups',
  ])
})
