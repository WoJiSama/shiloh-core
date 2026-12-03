import { sideLLMCall } from '../../dist/backend/adapters/sideLLM.js'
import { createMemoryManagerClass } from '../../dist/backend/modules/memory/infrastructure/memoryManager.js'

export function createMemoryCheckManager(config, redis) {
  const logger = { warn() {}, error() {} }
  const MemoryManager = createMemoryManagerClass({ llm: { call: sideLLMCall, logger }, logger, defaultRedis: redis })
  return new MemoryManager(config, { redis })
}
