export interface UnifiedEmbeddingResult {
  readonly vector: readonly number[]
  readonly model: string
}

export interface UnifiedEmbeddingPort {
  readonly configured: boolean
  readonly model?: string
  embed(text: string, options?: { readonly signal?: AbortSignal }): Promise<UnifiedEmbeddingResult | null>
  embedBatch?(
    texts: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (UnifiedEmbeddingResult | null)[]>
}
