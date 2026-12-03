import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentBindingSnapshot } from '../../src/contracts/agentBinding.js'
import { defaultAgentGroupPolicy } from '../../src/modules/groupAdmin/domain/agentGroupPolicy.js'
import { createAgentGroupControl } from '../../src/modules/groupAdmin/infrastructure/agentGroupControl.js'
import {
  evaluateLegacyConversationBypass,
  RETIRED_LEGACY_PERSONA_BEHAVIORS,
} from '../../src/modules/conversation/domain/legacyPersonaRetirement.js'
import {
  isLegacyAutonomousOutreachAllowed,
  resolveLegacySimulationPolicy,
  type LegacySimulationJobFlags,
} from '../../src/modules/simulation/domain/legacySimulationRetirement.js'

const allJobsRequested = Object.freeze({
  simulation_turn: true,
  simulation_subscription_poll: true,
  simulation_reflection: true,
  cognition_consolidation: true,
  simulation_health_check: true,
  simulation_meme_extract: true,
  simulation_person_profile_extract: true,
} satisfies LegacySimulationJobFlags)

const retiredJobs = [
  'simulation_turn',
  'simulation_subscription_poll',
  'simulation_reflection',
  'cognition_consolidation',
  'simulation_meme_extract',
  'simulation_person_profile_extract',
] as const

test('retirement disables simulation and all six legacy jobs while preserving health monitoring', () => {
  assert.deepEqual(resolveLegacySimulationPolicy({
    retireLegacyPersonaLoop: true,
    requestedJobs: allJobsRequested,
    simulationEnabled: true,
  }), {
    effectiveSimulationEnabled: false,
    jobs: {
      simulation_turn: false,
      simulation_subscription_poll: false,
      simulation_reflection: false,
      cognition_consolidation: false,
      simulation_health_check: true,
      simulation_meme_extract: false,
      simulation_person_profile_extract: false,
    },
    retiredJobs,
    reason: 'retired_by_phase7_agent_kernel',
  })
})

test('retirement preserves a disabled health check and lists jobs already disabled', () => {
  const policy = resolveLegacySimulationPolicy({
    retireLegacyPersonaLoop: true,
    requestedJobs: { ...allJobsRequested, simulation_turn: false, simulation_health_check: false },
  })

  assert.equal(policy.jobs.simulation_health_check, false)
  assert.deepEqual(policy.retiredJobs, retiredJobs)
})

test('legacy opt-in passes through job flags and enables simulation by default', () => {
  const requestedJobs = { ...allJobsRequested, simulation_subscription_poll: false, simulation_meme_extract: false }

  assert.deepEqual(resolveLegacySimulationPolicy({ retireLegacyPersonaLoop: false, requestedJobs }), {
    effectiveSimulationEnabled: true,
    jobs: requestedJobs,
    retiredJobs: [],
    reason: 'legacy_simulation_opt_in',
  })
})

test('legacy opt-in respects explicitly disabled simulation and passes through job flags', () => {
  assert.deepEqual(resolveLegacySimulationPolicy({
    retireLegacyPersonaLoop: false,
    requestedJobs: allJobsRequested,
    simulationEnabled: false,
  }), {
    effectiveSimulationEnabled: false,
    jobs: allJobsRequested,
    retiredJobs: [],
    reason: 'legacy_simulation_opt_in',
  })
})

test('legacy autonomous outreach is allowed only with legacy opt-in', () => {
  assert.equal(isLegacyAutonomousOutreachAllowed(true), false)
  assert.equal(isLegacyAutonomousOutreachAllowed(false), true)
})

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

test('groupControl.tick performs zero Redis SCANs when no group enables groupGuard and a single batched SCAN when enabled', async () => {
  const makeBinding = (groupId: string): AgentBindingSnapshot => ({
    source: 'configured',
    id: `bind-${groupId}`,
    revision: 'rev-1',
    agentId: 'shiloh',
    personaId: 'default',
    connectionId: 'qq-main',
    target: { account: { platform: 'qq', namespace: 'global', id: '10000' }, kind: 'group', id: groupId },
  })
  const bindings = [makeBinding('100001'), makeBinding('100002'), makeBinding('100003')]
  const scanCalls: Array<{ MATCH: string; COUNT: number }> = []
  const store = {
    async get() { return null },
    async set() { return 'OK' },
    async del() { return 0 },
    async eval() { return 1 },
    async *scanIterator(opts: { MATCH: string; COUNT: number }) {
      scanCalls.push(opts)
      yield []
    },
  }

  const disabledControl = createAgentGroupControl({
    store,
    base: () => defaultAgentGroupPolicy,
    current: () => true,
    policyCurrent: () => true,
    manager: async () => false,
    readyMember: async () => false,
    source: async () => undefined,
    send: async () => ({ state: 'sent', messageId: 'm-1' }),
    allowsText: () => true,
    report: () => {},
  })
  await disabledControl.tick(bindings)
  assert.equal(scanCalls.length, 0, 'must perform zero Redis SCAN calls when groupGuard is disabled across all groups')

  const enabledControl = createAgentGroupControl({
    store,
    base: () => ({
      ...defaultAgentGroupPolicy,
      rules: { 'groupGuard.enabled': true },
    }),
    current: () => true,
    policyCurrent: () => true,
    manager: async () => false,
    readyMember: async () => false,
    source: async () => undefined,
    send: async () => ({ state: 'sent', messageId: 'm-2' }),
    allowsText: () => true,
    report: () => {},
  })
  await enabledControl.tick(bindings)
  assert.equal(scanCalls.length, 1, 'must collapse per-group scans into a single Redis SCAN across all enabled groups')
  assert.equal(scanCalls[0]?.MATCH, 'agent:group-control:v1:guard:*')
  assert.equal(scanCalls[0]?.COUNT, 500)
})
