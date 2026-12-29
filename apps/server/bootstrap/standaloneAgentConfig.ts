import { readStandaloneAgentConfig as readConfiguration } from './standaloneAgentConfigReader.js'
import { openLocalConsoleHost } from './localConsoleHost.js'

export { createStandaloneAgentCandidateValidator, type StandaloneSemanticMemoryConfig } from './standaloneAgentConfigReader.js'

/** Full local console composition. Portable hosts only need readStandardConfig. */
export function readStandaloneAgentConfig(...args: Parameters<typeof readConfiguration>) {
  const config=readConfiguration(...args)
  return Object.defineProperty(config, 'openLocalConsoleHost', {value:openLocalConsoleHost}) as
    typeof config & {readonly openLocalConsoleHost: typeof openLocalConsoleHost}
}
