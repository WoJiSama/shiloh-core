import { AGENT_CONSOLE_SERVICES } from '../../../packages/core/contracts/agentConsole.js'
import type { AgentConsoleJson, AgentConsoleService, AgentConsoleSseEvent } from '../../../packages/core/contracts/agentConsole.js'
import type { DeviceNodeGateway } from '../../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { JarvisEvent, JarvisEventBus } from '../../../packages/plugin-sdk/contracts/eventBus.js'
import type { JarvisLiveStreamEvent } from '../../../packages/plugin-sdk/contracts/jarvisSettings.js'
import { protectKernelText } from '../../../packages/plugin-sdk/modules/kernel/domain/kernelOutput.js'

export interface JarvisEventStreamServicePorts {
  readonly agentId: string
  readonly eventBus: JarvisEventBus
  readonly deviceGateway?: DeviceNodeGateway
  readonly ownerUserId?: string
  readonly allowsText?: (text: string) => boolean
  readonly sanitizeText?: (text: string) => string
  readonly heartbeatMs?: number
  readonly initialLimit?: number
  readonly maxBufferedEvents?: number
  readonly now?: () => number
}

function screenJsonValue(value: unknown, screen: (text: string) => string): unknown {
  if (typeof value === 'string') return screen(value)
  if (Array.isArray(value)) return value.map(item => screenJsonValue(item, screen))
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      result[screen(key)] = screenJsonValue(item, screen)
    }
    return result
  }
  return value
}

export function createStandaloneJarvisEventStreamService(ports: JarvisEventStreamServicePorts): AgentConsoleService {
  const definition = AGENT_CONSOLE_SERVICES.find(service => service.operation === 'jarvis.events.stream')
  if (!definition) throw new Error('Missing Jarvis event stream operation')

  const { agentId, eventBus, deviceGateway, ownerUserId, allowsText, heartbeatMs = 20_000, initialLimit = 50,
    maxBufferedEvents = 100, now = Date.now } = ports
  const capacity = Number.isFinite(maxBufferedEvents) ? Math.max(0, Math.trunc(maxBufferedEvents)) : 100
  const screenText = (value: string): string => protectKernelText(value, allowsText)
  const screenEvent = (event: JarvisEvent): JarvisEvent => ({
    ...event,
    title: screenText(event.title),
    summary: screenText(event.summary),
    payload: screenJsonValue(event.payload, screenText) as Readonly<Record<string, unknown>>,
  })

  function connectedDeviceCount(): number {
    const devices = deviceGateway?.listConnectedDevices() ?? []
    return (ownerUserId === undefined ? devices : devices.filter(device => device.ownerUserId === ownerUserId)).length
  }

  function frame(type: JarvisLiveStreamEvent['type'], data: JarvisLiveStreamEvent['data']): AgentConsoleSseEvent {
    const event: JarvisLiveStreamEvent = { type, at: now(), data }
    return { event: type, data: event as unknown as AgentConsoleJson }
  }

  function streamEvents(signal: AbortSignal): AsyncIterableIterator<AgentConsoleSseEvent> {
    const queue: AgentConsoleSseEvent[] = []
    let pending: ((event: AgentConsoleSseEvent | undefined) => void) | undefined
    let unsubscribe: (() => void) | undefined
    let timer: NodeJS.Timeout | undefined
    let stopped = false

    function stop(): void {
      stopped = true
      signal.removeEventListener('abort', stop)
      clearInterval(timer)
      timer = undefined
      queue.length = 0
      pending?.(undefined)
      pending = undefined
      const cleanup = unsubscribe
      unsubscribe = undefined
      cleanup?.()
    }

    function enqueue(event: AgentConsoleSseEvent): void {
      if (stopped) return
      if (pending) {
        const deliver = pending
        pending = undefined
        deliver(event)
        return
      }
      queue.push(event)
      if (queue.length > capacity) queue.shift()
    }

    async function* frames(): AsyncGenerator<AgentConsoleSseEvent, void> {
      if (stopped || signal.aborted) return
      signal.addEventListener('abort', stop, { once: true })
      try {
        const snapshot = frame('snapshot', {
          events: eventBus.listRecent({ agentId, limit: initialLimit }).map(screenEvent),
          stats: eventBus.getStats(),
          connectedDeviceCount: connectedDeviceCount(),
        })
        if (stopped) return
        unsubscribe = eventBus.subscribe(event => {
          if (!stopped && event.agentId === agentId) enqueue(frame('jarvis_event', { event: screenEvent(event) }))
        })
        if (stopped) return
        timer = setInterval(() => enqueue(frame('heartbeat', { connectedDeviceCount: connectedDeviceCount() })), heartbeatMs)
        timer.unref?.()
        yield snapshot
        while (!stopped) {
          const event = queue.shift() ?? await new Promise<AgentConsoleSseEvent | undefined>(resolve => { pending = resolve })
          if (stopped || event === undefined) return
          yield event
        }
      } finally {
        stop()
      }
    }

    const iterator = frames()
    return {
      [Symbol.asyncIterator]() { return this },
      next: () => iterator.next(),
      return() {
        // Release the resources and wake an idle read before the generator processes its return.
        stop()
        return iterator.return(undefined)
      },
    }
  }

  return {
    ...definition,
    async handle(_request, context) {
      return { kind: 'sse', stream: streamEvents(context.signal) }
    },
  }
}
