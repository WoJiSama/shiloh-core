import { AGENT_CONSOLE_SERVICES, AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleResponse, AgentConsoleService } from '../../../packages/core/contracts/agentConsole.js'
import type { CapabilityExtensionRegistry } from '../../../packages/plugin-sdk/contracts/capabilityExtension.js'
import type { JarvisSettingsData, JarvisSettingsSnapshot, JarvisSettingsStore } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { validateJarvisSettingsData } from '../modules/storage/infrastructure/jarvisSettingsStore.js'

function readSettingsWrite(input: AgentConsoleJson, allowsText?: (text: string) => boolean): { expectedVersion: number; settings: JarvisSettingsData } {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'expectedVersion' && key !== 'settings')) throw new AgentConsoleError('invalid_request')
  const { expectedVersion, settings } = input as Readonly<Record<string, AgentConsoleJson>>
  if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new AgentConsoleError('invalid_request')
  }
  try {
    return { expectedVersion, settings: validateJarvisSettingsData(settings, allowsText) }
  } catch (error) {
    if (error instanceof TypeError) throw new AgentConsoleError('invalid_request')
    throw error
  }
}

export function createStandaloneJarvisSettingsServices(options: {
  store: JarvisSettingsStore
  extensionRegistry?: CapabilityExtensionRegistry
  listPersonas?: () => readonly { readonly id: string; readonly name: string }[]
  onSaved?: (snapshot: JarvisSettingsSnapshot) => void | Promise<void>
  allowsText?: (text: string) => boolean
  now?: () => number
}): readonly AgentConsoleService[] {
  const { store, extensionRegistry, listPersonas, onSaved, allowsText, now } = options
  let pendingWrite = Promise.resolve()
  const handlers: Record<string, NonNullable<AgentConsoleService['handle']>> = {
    async 'jarvis.settings.read'() {
      const snapshot = await store.load()
      return { kind: 'json', value: { settings: snapshot as unknown as AgentConsoleJson } }
    },

    async 'jarvis.settings.write'({ body }, context) {
      const { expectedVersion, settings } = readSettingsWrite(body, allowsText)
      // Apply the saved versions in order, including when the callback does asynchronous work.
      const write = pendingWrite.then(async (): Promise<AgentConsoleResponse> => {
        const at = now?.()
        context.ensureCurrent()
        const result = await store.save(settings, { expectedVersion, ...(at === undefined ? {} : { now: at }) })
        if (!result.ok) throw new AgentConsoleError('conflict')
        await onSaved?.(result.snapshot)
        return { kind: 'json', value: { ok: true, settings: result.snapshot as unknown as AgentConsoleJson } }
      })
      pendingWrite = write.then(() => undefined, () => undefined)
      return write
    },

    async 'jarvis.extensions.read'() {
      return { kind: 'json', value: {
        available: Boolean(extensionRegistry),
        extensions: extensionRegistry?.listManifests().map(manifest => ({ ...manifest })) ?? [],
      } }
    },

    async 'jarvis.personas.read'() {
      return { kind: 'json', value: {
        available: Boolean(listPersonas),
        personas: listPersonas?.().map(item => ({ id: item.id, name: item.name })) ?? [],
      } }
    },
  }

  return AGENT_CONSOLE_SERVICES.flatMap(service => {
    const handle = handlers[service.operation]
    return handle ? [{ ...service, handle }] : []
  })
}
