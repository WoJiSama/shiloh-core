import {
  DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES,
  deviceProtocolV2Schema,
  type Capability,
  type DeviceProtocolV2Frame,
  type RiskTier,
} from '../../../contracts/deviceProtocolV2.js'

export const DEVICE_PROTOCOL_V2_VERSION = 2
export const DEVICE_PROTOCOL_V2_PATH = '/ws/devices/v2'
export { DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES }

type Schema = {
  readonly $ref?: string
  readonly type?: string
  readonly const?: unknown
  readonly enum?: readonly unknown[]
  readonly properties?: Readonly<Record<string, Schema>>
  readonly required?: readonly string[]
  readonly additionalProperties?: false
  readonly items?: Schema
  readonly uniqueItems?: boolean
  readonly minItems?: number
  readonly maxItems?: number
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly if?: Schema
  readonly then?: Schema
  readonly else?: Schema
  readonly not?: Schema
  readonly allOf?: readonly Schema[]
}

const definitions: Readonly<Record<string, Schema>> = deviceProtocolV2Schema.$defs
const patterns = new Map<string, RegExp>()
const referencePrefix = '#/$defs/'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function matches(schema: Schema, value: unknown): boolean {
  if (schema.$ref) return matches(definitions[schema.$ref.slice(referencePrefix.length)]!, value)
  if (Object.hasOwn(schema, 'const')) return value === schema.const
  if (schema.enum) return schema.enum.includes(value)
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.allOf && !schema.allOf.every(item => matches(item, value))) return false
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false
    const length = [...value].length
    if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) return false
    if (!schema.pattern) return true
    let pattern = patterns.get(schema.pattern)
    if (!pattern) {
      pattern = new RegExp(schema.pattern, 'u')
      patterns.set(schema.pattern, pattern)
    }
    return pattern.test(value)
  }
  if (schema.type === 'integer') {
    return typeof value === 'number' && Number.isSafeInteger(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
  }
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
      value.length <= (schema.maxItems ?? Infinity) &&
      (!schema.uniqueItems || new Set(value).size === value.length) &&
      value.every(item => matches(schema.items!, item))
  }
  if (!isRecord(value)) return false
  if (schema.required?.some(key => !Object.hasOwn(value, key))) return false
  if (schema.not && matches(schema.not, value)) return false
  for (const [key, field] of Object.entries(value)) {
    if (schema.properties && Object.hasOwn(schema.properties, key)) {
      if (!matches(schema.properties[key]!, field)) return false
    } else if (schema.additionalProperties === false) return false
  }
  const conditional = schema.if && (matches(schema.if, value) ? schema.then : schema.else)
  return !conditional || matches(conditional, value)
}

const frameSchemas = new Map(deviceProtocolV2Schema.oneOf.map(({ $ref }) => {
  const schema = definitions[$ref.slice(referencePrefix.length)]!
  return [schema.properties!.type!.const, schema]
}))

export function validateDeviceProtocolV2Frame(value: unknown): DeviceProtocolV2Frame {
  const schema = isRecord(value) && frameSchemas.get(value.type)
  if (!schema || !matches(schema, value)) throw new TypeError('Invalid device protocol v2 frame')
  return value as unknown as DeviceProtocolV2Frame
}

export function parseDeviceProtocolV2Frame(raw: string): DeviceProtocolV2Frame {
  if (Buffer.byteLength(raw) > DEVICE_PROTOCOL_V2_MAX_FRAME_BYTES) throw new TypeError('Device frame too large')
  return validateDeviceProtocolV2Frame(JSON.parse(raw))
}

const riskOrder: readonly RiskTier[] = ['L0_READ', 'L1_SAFE_WRITE', 'L2_CONFIRM_REQUIRED']
const riskFloors = new Map<string, RiskTier>([
  ['device.status', 'L0_READ'],
  ['session.index', 'L0_READ'],
  ['session.collect', 'L2_CONFIRM_REQUIRED'],
  ['artifact.metadata', 'L0_READ'],
  ['session.watch.v1', 'L2_CONFIRM_REQUIRED'],
  ['session.live.v1', 'L2_CONFIRM_REQUIRED'],
  ['cli.turn.v1', 'L2_CONFIRM_REQUIRED'],
  ['cli.workflow.v1', 'L2_CONFIRM_REQUIRED'],
  ['cli.subtask.v1', 'L2_CONFIRM_REQUIRED'],
  ['cli.interrupt.v1', 'L2_CONFIRM_REQUIRED'],
  ['cli.native_approval.v1', 'L2_CONFIRM_REQUIRED'],
  ['workspace.open_ide.v1', 'L2_CONFIRM_REQUIRED'],
  ['notification.state.v1', 'L0_READ'],
  ['desktop.pet.v1', 'L2_CONFIRM_REQUIRED'],
  ['desktop.pet.reply.v1', 'L0_READ'],
  ['task.receipt', 'L0_READ'],
  ['cli.resume', 'L2_CONFIRM_REQUIRED'],
  ['cli.cancel', 'L2_CONFIRM_REQUIRED'],
  ['clipboard.sync', 'L2_CONFIRM_REQUIRED'],
])

export function negotiateDeviceProtocolV2Capabilities(advertised: readonly Capability[]): readonly Capability[] {
  const seen = new Set<string>()
  const accepted: Capability[] = []
  for (const capability of advertised) {
    const { id, riskTier } = capability
    if (seen.has(id)) throw new TypeError('Duplicate device capability')
    seen.add(id)
    const floor = riskFloors.get(id)
    if (floor) accepted.push(Object.freeze({ id, riskTier: riskOrder[Math.max(riskOrder.indexOf(floor), riskOrder.indexOf(riskTier))]! }))
  }
  return Object.freeze(accepted)
}

/** Full-jitter reconnect delay with a 250 ms floor to avoid immediate reconnect loops. */
export function deviceProtocolV2ReconnectDelay(attempt: number, random = Math.random): number {
  if (!Number.isSafeInteger(attempt) || attempt < 0) throw new RangeError('Invalid reconnect attempt')
  const sample = random()
  if (!(sample >= 0 && sample < 1)) throw new RangeError('Invalid random sample')
  const ceiling = Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5))
  return 250 + Math.floor(sample * (ceiling - 250))
}

export function isDeviceProtocolV2Endpoint(url: string): boolean {
  try {
    const endpoint = new URL(url)
    return !endpoint.username && !endpoint.password && !endpoint.hash && !endpoint.search &&
      endpoint.pathname === DEVICE_PROTOCOL_V2_PATH &&
      (endpoint.protocol === 'wss:' ||
        (endpoint.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)))
  } catch {
    return false
  }
}
