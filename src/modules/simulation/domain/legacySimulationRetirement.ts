export interface LegacySimulationJobFlags {
  readonly simulation_turn: boolean
  readonly simulation_subscription_poll: boolean
  readonly simulation_reflection: boolean
  readonly cognition_consolidation: boolean
  readonly simulation_health_check: boolean
  readonly simulation_meme_extract: boolean
  readonly simulation_person_profile_extract: boolean
}

const retiredJobFlags = {
  simulation_turn: false,
  simulation_subscription_poll: false,
  simulation_reflection: false,
  cognition_consolidation: false,
  simulation_meme_extract: false,
  simulation_person_profile_extract: false,
} as const satisfies Omit<LegacySimulationJobFlags, 'simulation_health_check'>

const retiredJobs = Object.freeze(Object.keys(retiredJobFlags) as (keyof typeof retiredJobFlags)[])

export function resolveLegacySimulationPolicy(input: {
  retireLegacyPersonaLoop: boolean
  requestedJobs: LegacySimulationJobFlags
  simulationEnabled?: boolean
}): {
  readonly effectiveSimulationEnabled: boolean
  readonly jobs: LegacySimulationJobFlags
  readonly retiredJobs: readonly (keyof LegacySimulationJobFlags)[]
  readonly reason: string
} {
  if (input.retireLegacyPersonaLoop) {
    return {
      effectiveSimulationEnabled: false,
      jobs: {
        ...retiredJobFlags,
        simulation_health_check: input.requestedJobs.simulation_health_check,
      },
      retiredJobs,
      reason: 'retired_by_phase7_agent_kernel',
    }
  }

  return {
    effectiveSimulationEnabled: input.simulationEnabled !== false,
    jobs: input.requestedJobs,
    retiredJobs: [],
    reason: 'legacy_simulation_opt_in',
  }
}

export function isLegacyAutonomousOutreachAllowed(retireLegacyPersonaLoop: boolean): boolean {
  return !retireLegacyPersonaLoop
}
