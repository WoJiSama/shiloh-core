import { readStandaloneAgentConfig as readConfiguration } from './standaloneAgentConfigReader.js'
import { openLocalConsoleHost } from './localConsoleHost.js'

export { createStandaloneAgentCandidateValidator, type StandaloneSemanticMemoryConfig } from './standaloneAgentConfigReader.js'

/** The compatibility adapter is available to full builds. The assembly, not
 * the availability of this adapter, determines which runtime is opened. */
export function readStandaloneAgentConfig(...args: Parameters<typeof readConfiguration>) {
  const config=readConfiguration(...args)
  return Object.defineProperties(config, {
    openLocalConsoleHost: { value: openLocalConsoleHost },
    hostMode: { value: config.assembly === 'legacy-compatible' ? 'compat' : 'standard', enumerable: true },
    hostEnvironment: { value: args[1] },
  }) as
    typeof config & {readonly hostMode: 'standard' | 'compat'; readonly hostEnvironment: NodeJS.ProcessEnv; readonly openLocalConsoleHost: typeof openLocalConsoleHost}
}
