const pluginId = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/u
const pluginTable = /^[a-z][a-z0-9_]{0,62}$/u
const storageKey = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,191}$/u

export function validatePluginId(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || !pluginId.test(value)) throw new Error('invalid plugin id')
  return value
}

export function validatePluginTable(value: unknown): string {
  if (typeof value !== 'string' || !pluginTable.test(value)) throw new Error('invalid plugin table')
  return value
}

export function validatePluginStorageKey(value: unknown): string {
  if (typeof value !== 'string' || !storageKey.test(value)) throw new Error('invalid plugin record key')
  return value
}

export function validatePluginSubject(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 192 || value !== value.trim() || /[\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u.test(value)) {
    throw new Error('invalid plugin storage scope')
  }
  return value
}
