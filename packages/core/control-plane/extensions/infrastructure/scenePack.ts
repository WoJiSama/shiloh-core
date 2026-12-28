import { createHash } from 'node:crypto'
import { types } from 'node:util'
import { SHILOH_PLUGIN_API } from '../../../../plugin-sdk/contracts/pluginSdk.js'
import type { CapabilityDeclaration, OfficialPlugin, PluginData, PluginInvocation, PluginRisk } from '../../../../plugin-sdk/contracts/pluginSdk.js'
import type { CompileScenePackOptions, PackSchema, PackTool, PackToolLock, ScenePack, ScenePackMetadata } from '../../../../plugin-sdk/contracts/scenePack.js'
import { validatePluginId } from '../../../contracts/modules/storage/domain/pluginNamespace.js'

const risks: readonly PluginRisk[] = ['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED']
const limits = { maxSteps: 16, maxInputBytes: 256 * 1024, maxOutputBytes: 256 * 1024, timeoutMs: 60_000 }
const manifestBytes = 128 * 1024
const metadataByPlugin = new WeakMap<OfficialPlugin, ScenePackMetadata>()
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/u
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor'])

function invalid(reason: string): never {
  throw new Error(`Invalid ScenePack: ${reason}`)
}

/** Copy inert JSON and produce a canonical shape without evaluating properties or toJSON. */
function snapshot(value: unknown, maxBytes: number, label: string): PluginData {
  let remaining = maxBytes
  function charge(bytes: number): void {
    remaining -= bytes
    if (remaining < 0) invalid(`${label} exceeds byte budget`)
  }

  function copy(item: unknown, depth: number): PluginData {
    if (depth > 24) invalid(`${label} exceeds nesting limit`)
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)) || typeof item === 'string') {
      if (typeof item === 'string' && item.length > remaining) invalid(`${label} exceeds byte budget`)
      charge(Buffer.byteLength(JSON.stringify(item)))
      return item
    }
    if (typeof item !== 'object' || types.isProxy(item)) invalid(`${label} must contain JSON data`)
    const proto = Object.getPrototypeOf(item)
    const array = Array.isArray(item)
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) invalid(`${label} must contain plain JSON data`)

    function property(key: string): unknown {
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(`${label} has an invalid property`)
      return descriptor.value
    }

    const keys = Reflect.ownKeys(item)
    charge(2 + Math.max(0, keys.length - (array ? 2 : 1)))
    if (array) {
      if (keys.length !== item.length + 1) invalid(`${label} contains an invalid array`)
      return Array.from({ length: item.length }, (_, index) => copy(property(String(index)), depth + 1))
    }
    if (keys.some(key => typeof key !== 'string' || forbiddenKeys.has(key))) invalid(`${label} has an invalid property key`)
    return Object.fromEntries((keys as string[]).sort().map(key => {
      charge(Buffer.byteLength(JSON.stringify(key)) + 1)
      return [key, copy(property(key), depth + 1)]
    }))
  }

  return copy(value, 0)
}

type DataObject = { readonly [key: string]: PluginData }
function object(value: PluginData | undefined, label: string): DataObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object`)
  return value as DataObject
}

function exact(value: PluginData | undefined, label: string, required: readonly string[], optional: readonly string[] = []): DataObject {
  const result = object(value, label)
  if (required.some(key => !Object.hasOwn(result, key)) || Object.keys(result).some(key => !required.includes(key) && !optional.includes(key))) {
    invalid(`${label} has missing or unsupported fields`)
  }
  return result
}

function list(value: PluginData | undefined, label: string, max: number): readonly PluginData[] {
  if (!Array.isArray(value) || value.length > max) invalid(`${label} must be a bounded array`)
  return value
}

function identifier(value: PluginData | undefined, label: string): string {
  if (typeof value !== 'string' || value !== value.trim() || !idPattern.test(value) || forbiddenKeys.has(value)) invalid(`${label} has an invalid identifier`)
  return value
}

function uniqueIds(value: PluginData | undefined, label: string, max = 64): readonly string[] {
  const ids = list(value, label, max).map(entry => identifier(entry, label))
  if (new Set(ids).size !== ids.length) invalid(`${label} contains duplicate identifiers`)
  return ids
}

function risk(value: PluginData | undefined): PluginRisk {
  if (!risks.includes(value as PluginRisk)) invalid('invalid risk')
  return value as PluginRisk
}

function validateSchema(value: PluginData | undefined, depth = 0): PackSchema {
  if (depth > 8) invalid('schema exceeds nesting limit')
  const schema = object(value, 'schema')
  switch (schema.type) {
    case 'null':
    case 'boolean':
    case 'number':
    case 'integer':
    case 'string':
      exact(schema, 'scalar schema', ['type'])
      return { type: schema.type }
    case 'array':
      exact(schema, 'array schema', ['type', 'items'])
      return { type: 'array', items: validateSchema(schema.items, depth + 1) }
    case 'object': {
      exact(schema, 'object schema', ['type', 'properties', 'required'])
      const properties = object(schema.properties, 'schema properties')
      const required = uniqueIds(schema.required, 'required properties')
      if (Object.keys(properties).length > 64 || required.some(key => !Object.hasOwn(properties, key))) invalid('invalid schema properties')
      return { type: 'object', required, properties: Object.fromEntries(Object.entries(properties).map(([key, entry]) =>
        [identifier(key, 'schema property'), validateSchema(entry, depth + 1)])) }
    }
    default:
      return invalid('unsupported schema type')
  }
}

export { matches as matchesPackSchema }
function matches(schema: PackSchema, value: PluginData): boolean {
  switch (schema.type) {
    case 'null': return value === null
    case 'integer': return typeof value === 'number' && Number.isSafeInteger(value)
    case 'array': return Array.isArray(value) && value.every(item => matches(schema.items, item))
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      return schema.required.every(key => Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
        Object.hasOwn(schema.properties, key) && matches(schema.properties[key]!, item))
    }
    default: return typeof value === schema.type
  }
}

function validateUi(value: PluginData): void {
  const ui = exact(value, 'console UI', ['title', 'fields'])
  function isLabel(value: PluginData | undefined): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 160
  }
  if (!isLabel(ui.title)) invalid('invalid UI title')
  const keys = new Set<string>()
  for (const entry of list(ui.fields, 'UI fields', 32)) {
    const field = exact(entry, 'UI field', ['component', 'key', 'label'], ['required', 'options'])
    const key = identifier(field.key, 'UI key')
    const component = field.component
    if (keys.has(key) || !isLabel(field.label) || (field.required !== undefined && typeof field.required !== 'boolean')) invalid('invalid UI field')
    keys.add(key)
    if (typeof component !== 'string' || !['text', 'textarea', 'number', 'select', 'toggle'].includes(component)) invalid('unsupported UI component')
    if (component === 'select') {
      const options = list(field.options, 'UI options', 32)
      if (!options.length || !options.every(isLabel) || new Set(options).size !== options.length) invalid('invalid UI options')
    } else if (field.options !== undefined) {
      invalid('only select fields accept options')
    }
  }
}

export function createScenePackToolLock(tool: PackTool): PackToolLock {
  const { id, version, source, definition, permissions } = tool
  const normalized = snapshot({ id, version, source, definition, risk: tool.risk, permissions: [...permissions].sort() }, manifestBytes, 'tool definition')
  return { id, fingerprint: createHash('sha256').update(JSON.stringify(normalized)).digest('hex') }
}

function staticText(value: PluginData | undefined): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 16_384) invalid('invalid static pack text')
  const text = value.normalize('NFKC')
  const activeContent = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[<>]|%[0-9a-f]{2}|&(?:#|[a-z]+\s*;)|\\[ux][{0-9a-f]|(?:javascript|vbscript|data):|[\x60~]{3}|^\s*#!|\$\(|\$\{|\{\{|\]\s*\(|^\s*\[[^\]]+\]:/imu
  const credentials = /(?:\b(?:password|secret|api[-_ ]?key|access[-_ ]?token|private[-_ ]?key|authorization)\s*[:=]\s*\S|\bbearer\s+[a-z0-9._~-]{8,}|\b(?:sk-|gh[pousr]_|github_pat_|AKIA[0-9A-Z]{8})|-----BEGIN\s+(?:[A-Z ]+ )?PRIVATE KEY-----)/iu
  const command = /^\s*(?:[$>]\s*)?(?:powershell|pwsh|cmd(?:\.exe)?|bash|sh|curl|wget|node|npm|npx|python\d*|eval|exec|import|require)\b(?:\s+[-./\w]|\s*\()/imu
  if (activeContent.test(text) || credentials.test(text) || command.test(text)) invalid('unsafe content in static pack text')
  return value
}

function freezeExample(value: PluginData): PluginData {
  if (typeof value === 'string' && value.trim()) staticText(value)
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && item.trim()) staticText(key + ': ' + item)
      freezeExample(item)
    }
    Object.freeze(value)
  }
  return value
}

function compileMetadata(
  pack: DataObject,
  scenes: ReadonlyMap<string, ScenePack['scenes'][number]>,
  maxInputBytes: number,
  maxOutputBytes: number,
): ScenePackMetadata {
  const skill = pack['SKILL.md'] === undefined ? undefined : staticText(pack['SKILL.md'])
  const promptIds = new Set<string>()
  const prompts = pack.prompts === undefined ? undefined : list(pack.prompts, 'prompts', 32).map(entry => {
    const prompt = exact(entry, 'prompt', ['id', 'text'])
    const id = identifier(prompt.id, 'prompt')
    if (promptIds.has(id)) invalid('duplicate prompt ID')
    promptIds.add(id)
    return Object.freeze({ id, text: staticText(prompt.text) })
  })
  const evals = pack.evals === undefined ? undefined : list(pack.evals, 'evals', 32).map(entry => {
    const example = exact(entry, 'eval', ['sceneId', 'input', 'expected'])
    const sceneId = identifier(example.sceneId, 'eval scene')
    const scene = scenes.get(sceneId)
    if (!scene) invalid('eval references unknown scene')
    const input = snapshot(example.input, maxInputBytes, 'eval input')
    const expected = snapshot(example.expected, maxOutputBytes, 'eval output')
    if (!matches(scene.inputSchema, input) || !matches(scene.outputSchema, expected)) invalid('eval schema mismatch')
    return Object.freeze({ sceneId, input: freezeExample(input), expected: freezeExample(expected) })
  })
  return Object.freeze({
    ...(skill === undefined ? {} : { 'SKILL.md': skill }),
    ...(prompts === undefined ? {} : { prompts: Object.freeze(prompts) }),
    ...(evals === undefined ? {} : { evals: Object.freeze(evals) }),
  })
}

export function getScenePackMetadata(plugin: OfficialPlugin): ScenePackMetadata | undefined {
  return metadataByPlugin.get(plugin)
}

function verifiedCapability(id: string, locks: ReadonlyMap<string, string>, options: CompileScenePackOptions): PackTool {
  const tool = options.resolveTool(id)
  if (!tool || tool.id !== id || !['core', 'official', 'mcp'].includes(tool.source.kind)) invalid(`unavailable or unsupported tool ${id}`)
  identifier(tool.source.id, 'tool source')
  if (tool.source.kind === 'mcp' && !options.approvedMcp(tool.source.id)) invalid(`unapproved MCP source for ${id}`)
  if (createScenePackToolLock(tool).fingerprint !== locks.get(id)) invalid(`tool lock mismatch for ${id}`)
  return tool
}

function withinBudget<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    function onAbort(): void { reject(signal.reason) }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function compileScenePack(raw: unknown, options: CompileScenePackOptions): OfficialPlugin {
  const pack = exact(snapshot(raw, manifestBytes, 'manifest'), 'pack', ['manifest', 'tools.lock', 'policy', 'budgets', 'scenes'], ['ui', 'SKILL.md', 'prompts', 'evals'])
  const manifest = exact(pack.manifest, 'manifest', ['id', 'version', 'apiVersion'])
  const id = validatePluginId(identifier(manifest.id, 'pack'))
  const { version } = manifest
  if (manifest.apiVersion !== SHILOH_PLUGIN_API || typeof version !== 'string' || version.length > 64 || version !== version.trim() || !versionPattern.test(version)) invalid('invalid manifest version')
  if (pack.ui !== undefined) validateUi(pack.ui)

  const budgets = exact(pack.budgets, 'budgets', Object.keys(limits))
  function budget(key: keyof typeof limits): number {
    const value = budgets[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > limits[key]) invalid(`invalid ${key} budget`)
    return value
  }
  const maxSteps = budget('maxSteps')
  const maxInputBytes = budget('maxInputBytes')
  const maxOutputBytes = budget('maxOutputBytes')
  const timeoutMs = budget('timeoutMs')

  const policy = exact(pack.policy, 'policy', ['allow', 'deny', 'raiseRisk'])
  const allow = new Set(uniqueIds(policy.allow, 'allow list'))
  const deny = new Set(uniqueIds(policy.deny, 'deny list'))
  const raised = object(policy.raiseRisk, 'risk overrides')
  const locks = new Map<string, string>()
  for (const entry of list(pack['tools.lock'], 'tools.lock', 64)) {
    const lock = exact(entry, 'tool lock', ['id', 'fingerprint'])
    const toolId = identifier(lock.id, 'tool lock')
    if (!allow.has(toolId) || locks.has(toolId) || typeof lock.fingerprint !== 'string' || !/^[0-9a-f]{64}$/u.test(lock.fingerprint)) invalid('invalid tool lock')
    locks.set(toolId, lock.fingerprint)
  }
  if ([...allow].some(toolId => !deny.has(toolId) && !locks.has(toolId))) invalid('allowed tools require locks')

  const tools = new Map<string, PackTool>()
  for (const toolId of locks.keys()) {
    if (!deny.has(toolId)) tools.set(toolId, verifiedCapability(toolId, locks, options))
  }
  for (const [toolId, level] of Object.entries(raised)) {
    const tool = tools.get(toolId)
    if (!tool || risks.indexOf(risk(level)) < risks.indexOf(risk(tool.risk))) invalid('risk override must raise or preserve an allowed tool risk')
  }

  const scenes = new Map<string, ScenePack['scenes'][number]>()
  const capabilities: CapabilityDeclaration[] = []
  for (const entry of list(pack.scenes, 'scenes', 32)) {
    const scene = exact(entry, 'scene', ['id', 'inputSchema', 'outputSchema', 'steps'])
    const sceneId = identifier(scene.id, 'scene')
    if (!sceneId.startsWith(`${id}.`) || scenes.has(sceneId) || options.resolveTool(sceneId)) invalid('scene ID must be unique within the pack namespace')
    const inputSchema = validateSchema(scene.inputSchema)
    const outputSchema = validateSchema(scene.outputSchema)
    const steps = list(scene.steps, 'scene steps', maxSteps).map<ScenePack['scenes'][number]['steps'][number]>((entry, index) => {
      const step = exact(entry, 'scene step', ['toolId', 'input'])
      const toolId = identifier(step.toolId, 'step tool')
      if (deny.has(toolId) || !tools.has(toolId)) invalid(`tool denied or missing from allow list: ${toolId}`)
      if (step.input !== 'request' && (step.input !== 'previous' || index === 0)) invalid('invalid step input source')
      return { toolId, input: step.input }
    })
    if (new Set(steps.map(step => step.toolId)).size !== steps.length) invalid('scene contains duplicate tool steps')
    if (!steps.length) invalid('scene must have at least one step')
    let highestRisk = 0
    const permissions = new Set<string>()
    for (const { toolId } of steps) {
      if (toolId.startsWith(`${id}.`)) invalid('scene cannot reference its own pack namespace')
      const tool = tools.get(toolId)!
      highestRisk = Math.max(highestRisk, risks.indexOf(risk(tool.risk)), risks.indexOf(risk(Object.hasOwn(raised, toolId) ? raised[toolId] : tool.risk)))
      for (const permission of tool.permissions) permissions.add(identifier(permission, 'tool permission'))
    }
    capabilities.push(Object.freeze({ id: sceneId, version, risk: risks[highestRisk]!, permissions: Object.freeze([...permissions].sort()) }))
    scenes.set(sceneId, { id: sceneId, inputSchema, outputSchema, steps })
  }
  if (!scenes.size) invalid('pack must declare at least one scene')

  const metadata = compileMetadata(pack, scenes, maxInputBytes, maxOutputBytes)
  const plugin: OfficialPlugin = Object.freeze({
    manifest: Object.freeze({ id, version, apiVersion: SHILOH_PLUGIN_API, kind: 'pack' as const, capabilities: Object.freeze(capabilities), tables: Object.freeze([]) }),
    configure(settings: PluginData) {
      if (settings !== null) exact(snapshot(settings, manifestBytes, 'settings'), 'settings', [])
    },
    activate() {},
    async invoke(request: PluginInvocation): Promise<PluginData> {
      const scene = scenes.get(request.capabilityId)
      if (!scene) invalid('unknown scene')
      const timeout = new AbortController()
      const signal = AbortSignal.any([request.signal, timeout.signal])
      const expiresAt = performance.now() + timeoutMs
      const expire = () => timeout.abort(new Error('ScenePack runtime budget exceeded'))
      const deadline = setTimeout(expire, timeoutMs)
      function checkDeadline(): void {
        if (performance.now() >= expiresAt) expire()
        signal.throwIfAborted()
      }
      try {
        checkDeadline()
        const input = snapshot(request.input, maxInputBytes, 'scene input')
        if (!matches(scene.inputSchema, input)) invalid('scene input schema mismatch')
        for (const toolId of tools.keys()) verifiedCapability(toolId, locks, options)
        let output: PluginData = null
        let remainingOutputBytes = maxOutputBytes
        for (const step of scene.steps) {
          const stepInput = snapshot(step.input === 'request' ? input : output, maxInputBytes, 'step input')
          const result = await withinBudget(signal, () => {
            verifiedCapability(step.toolId, locks, options)
            checkDeadline()
            return options.dispatcher.dispatch({ ...request, capabilityId: step.toolId, input: stepInput, signal })
          })
          output = snapshot(result, remainingOutputBytes, 'scene output')
          remainingOutputBytes -= Buffer.byteLength(JSON.stringify(output))
        }
        checkDeadline()
        if (!matches(scene.outputSchema, output)) invalid('scene output schema mismatch')
        return output
      } finally {
        clearTimeout(deadline)
      }
    },
    drain() {},
    deactivate() {},
    dispose() {},
  })
  metadataByPlugin.set(plugin, metadata)
  return plugin
}
