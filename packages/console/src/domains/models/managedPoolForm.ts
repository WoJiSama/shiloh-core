export type ManagedChangeFailure = 'conflict' | 'invalidRequest' | 'permissionDenied' | 'unavailable' | 'uncertain'

export function managedChangeFailure(error: unknown): ManagedChangeFailure {
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  switch (status) {
    case 409: return 'conflict'
    case 400:
    case 413:
    case 422: return 'invalidRequest'
    case 401:
    case 403: return 'permissionDenied'
    case 404: return 'unavailable'
    default: return 'uncertain'
  }
}

export function validRoutingFields(priority: number, weight: number) {
  return Number.isSafeInteger(priority) && priority >= 0 && Number.isSafeInteger(weight) && weight >= 1 && weight <= 100
}
