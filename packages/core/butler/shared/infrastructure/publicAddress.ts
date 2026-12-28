import { isIP } from 'node:net'
import { routableAddress } from '../../../../plugin-sdk/modules/shared/domain/routableAddress.js'

export function isPublicAddress(address: string): boolean {
  return routableAddress(address, isIP(address))
}
