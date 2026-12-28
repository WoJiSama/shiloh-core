import type { UnifiedEmbeddingPort, UnifiedEmbeddingResult } from '../../../../../packages/plugin-sdk/contracts/butlerBrain.js'
import { EmbeddingGateway } from './EmbeddingGateway.js'

export type UnifiedEmbeddingConfig = {
  readonly apiUrl?: string
  readonly apiKey?: string
  readonly model?: string
  readonly batchSize?: number
  readonly timeoutMs?: number
}

export function createUnifiedEmbeddingAdapter(options: {
  resolveConfig: () => UnifiedEmbeddingConfig | null | undefined
  fetch?: typeof fetch
  logger?: { warn?(msg: string): void }
}): UnifiedEmbeddingPort & { dispose(): void } {
  let active: { key: string; gateway: EmbeddingGateway } | undefined
  let disposed = false

  function disposeGateway(): void {
    const gateway = active?.gateway
    active = undefined
    gateway?.dispose()
  }

  function resolveGateway(config: UnifiedEmbeddingConfig | null | undefined): EmbeddingGateway | undefined {
    const { apiUrl, apiKey, model, batchSize, timeoutMs } = config ?? {}
    if (disposed || !apiUrl?.trim() || !apiKey?.trim() || apiKey.includes('sk-xxx') || !model?.trim()) {
      disposeGateway()
      return undefined
    }

    const key = `${apiUrl}|${apiKey}|${model}`
    if (active?.key !== key) {
      disposeGateway()
      active = {
        key,
        gateway: new EmbeddingGateway({
          apiUrl, apiKey, model,
          ...(batchSize === undefined ? {} : { batchSize }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(options.fetch === undefined ? {} : { fetchFn: options.fetch }),
          ...(options.logger === undefined ? {} : { logger: options.logger }),
        }),
      }
    }
    return active.gateway
  }

  async function embedBatch(
    texts: readonly string[],
    callOptions?: { readonly signal?: AbortSignal },
  ): Promise<readonly (UnifiedEmbeddingResult | null)[]> {
    const gateway = resolveGateway(options.resolveConfig())
    if (gateway?.configured()) {
      try {
        const vectors = await gateway.embedBatch([...texts], callOptions)
        if (gateway === resolveGateway(options.resolveConfig())) {
          return vectors.map(vector => vector === null ? null : { vector: Array.from(vector), model: gateway.model })
        }
      } catch {
        // Recall can continue with BM25 when the embedding provider fails.
      }
    }
    return Array.from(texts, () => null)
  }

  const adapter: UnifiedEmbeddingPort & { dispose(): void } = {
    get configured() {
      return resolveGateway(options.resolveConfig())?.configured() ?? false
    },
    async embed(text, callOptions) {
      return (await embedBatch([text], callOptions))[0] ?? null
    },
    embedBatch,
    dispose() {
      disposed = true
      disposeGateway()
    },
  }

  // The port's optional model property can be read before configuration is available.
  return Object.defineProperty(adapter, 'model', {
    enumerable: true,
    get(): UnifiedEmbeddingPort['model'] {
      const config = options.resolveConfig()
      resolveGateway(config)
      return config?.model
    },
  })
}
