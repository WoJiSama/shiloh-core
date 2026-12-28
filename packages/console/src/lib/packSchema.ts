const components = ['text', 'textarea', 'number', 'select', 'toggle'] as const
type PackComponent = (typeof components)[number]

export interface PackField {
  readonly component: PackComponent
  readonly key: string
  readonly label: string
  readonly required?: boolean
  readonly options?: readonly string[]
}

export interface PackSchema {
  readonly title: string
  readonly fields: readonly PackField[]
}

export type PackInput = Record<string, string | boolean | number>

const schemaKeys = ['title', 'fields']
const fieldKeys = ['component', 'key', 'label', 'required', 'options']
const reservedKeys = new Set(['__proto__', 'prototype', 'constructor'])

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.includes(key))
}

export function parsePackSchema(value: unknown): PackSchema | null {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, schemaKeys) ||
    typeof value.title !== 'string' ||
    !value.title.trim() ||
    !Array.isArray(value.fields)
  )
    return null

  const keys = new Set<string>()
  const fields: PackField[] = []
  for (const field of value.fields as unknown[]) {
    if (
      !isRecord(field) ||
      !hasOnlyKeys(field, fieldKeys) ||
      !components.some((component) => component === field.component) ||
      typeof field.key !== 'string' ||
      !field.key.trim() ||
      reservedKeys.has(field.key) ||
      keys.has(field.key) ||
      typeof field.label !== 'string' ||
      !field.label.trim() ||
      (field.required !== undefined && typeof field.required !== 'boolean')
    )
      return null

    const component = field.component as PackComponent
    const options: unknown[] | undefined = Array.isArray(field.options)
      ? [...field.options]
      : undefined
    if (component === 'select') {
      if (
        !options?.length ||
        options.some((option) => typeof option !== 'string' || !option.length) ||
        new Set(options).size !== options.length
      )
        return null
    } else if (field.options !== undefined) {
      return null
    }
    keys.add(field.key)
    fields.push({
      component,
      key: field.key,
      label: field.label,
      required: field.required,
      options: options as string[] | undefined
    })
  }
  return { title: value.title, fields }
}
