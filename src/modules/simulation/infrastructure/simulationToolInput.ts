import { isProxy } from 'node:util/types'
import type { AbstractTool } from '../../toolSupport/infrastructure/AbstractTool.js'
import { compileToolInputSchema, isAgentToolInput, type ToolParameterIssue } from '../../tools/infrastructure/agentToolSchema.js'
import { normalizeStringArrayInput } from '../domain/paramTolerance.js'

// Includes JSON escaping for a full workspace draft and its source references.
export const SIMULATION_TOOL_INPUT_MAX_CHARS = 128_000
const validators = new Map<string, ReturnType<typeof compileToolInputSchema>>()
const schemaError = '工具参数不符合声明的 JSON Schema，未执行'

/**
 * The send tool accepts the shapes models use for one message list: nested arrays and text segments.
 * Every other item is left for schema validation, which keeps finish arguments strict.
 */
export function normalizeMessageTextItems(value: unknown): unknown {
  const list = normalizeStringArrayInput(value)
  if (!Array.isArray(list)) return list
  const member = (object: object, key: string) => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  }
  const textOf = (item: object) => {
    if (isProxy(item)) return undefined
    const keys = Reflect.ownKeys(item)
    // A text-only wrapper has the same meaning as one message string.
    if (keys.length === 1) return member(item, 'text')
    if (keys.length === 2 && member(item, 'type') === 'text') {
      const data = member(item, 'data')
      return data && typeof data === 'object' && !isProxy(data) && Reflect.ownKeys(data).length === 1 ? member(data, 'text') : member(item, 'text')
    }
    return undefined
  }
  const flatten = (item: unknown, depth: number): unknown[] => {
    if (typeof item === 'string') return [item]
    if (Array.isArray(item)) return depth < 3 ? item.flatMap(entry => flatten(entry, depth + 1)) : [item]
    const text = item && typeof item === 'object' ? textOf(item) : undefined
    return typeof text === 'string' ? [text] : [item]
  }
  const flat = list.flatMap(item => flatten(item, 0))
  // Keep the caller's array when nothing changed.
  return flat.length === list.length && flat.every((item, index) => item === list[index]) ? list : flat
}

/** Only in-tree tools use their model-facing schema as the runtime contract. */
export function prepareSimulationToolInput(tool: AbstractTool, input: Record<string, unknown>, event?: unknown,
  onInvalid?: (issue: ToolParameterIssue) => void, parameters = tool.parameters): Record<string, unknown> | string {
  if (!isAgentToolInput(input)) { onInvalid?.({ rule: 'type' }); return schemaError }
  let phase = 'normalization'
  try {
    const normalized = typeof tool.normalizeParameters === 'function' ? tool.normalizeParameters(input, { event }) : input
    if (!isAgentToolInput(normalized)) { onInvalid?.({ rule: 'normalization' }); return schemaError }
    phase = 'schema_unavailable'
    // Scene tools are recreated per turn. Reuse compiled validators for identical definitions.
    const schema = JSON.stringify(parameters)
    let validate = validators.get(schema)
    if (!validate) {
      validate = compileToolInputSchema(parameters, SIMULATION_TOOL_INPUT_MAX_CHARS)
      if (validators.size < 128) validators.set(schema, validate)
    }
    if (!validate(normalized, onInvalid)) return schemaError
    phase = 'business_rule'
    let described = false
    const validation = tool.validateParameters?.(normalized, onInvalid && (issue => { described = true; onInvalid(issue) })) ?? true
    if (validation !== true && !described) onInvalid?.({ rule: phase })
    return validation === true ? normalized : validation
  } catch { onInvalid?.({ rule: phase }); return schemaError }
}
