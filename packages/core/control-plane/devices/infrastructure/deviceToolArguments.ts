import type { DeviceToolDescriptor } from '../../../../plugin-sdk/contracts/deviceGateway.js'

export function parseDeviceToolArguments(argumentsJson: string, tool: DeviceToolDescriptor): Record<string, unknown> {
  let value: unknown
  try { value = JSON.parse(argumentsJson) } catch { throw new TypeError('Invalid tool arguments JSON') }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Tool arguments must be an object')
  }
  if (Object.keys(value).some(key => !Object.hasOwn(tool.parameters.properties as object, key))) {
    throw new TypeError('Unexpected tool argument')
  }
  return value as Record<string, unknown>
}

export function requiredArgument(input: Record<string, unknown>, field: string): string {
  const value = input[field]
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`A valid ${field} is required`)
  return value
}
