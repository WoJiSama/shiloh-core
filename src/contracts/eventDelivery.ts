export interface EventDeliveryClaim {
  /** Hash includes scope and transport identity. Never persist raw event content. */
  readonly deliveryKey: string
  readonly claimId: string
  readonly now: number
  readonly expiresAt: number | null
}
export type EventDeliveryResult = 'delivered' | 'partial' | 'unknown'
export interface EventDeliveryStore {
  claim(claim: EventDeliveryClaim): boolean
  settle(claim: EventDeliveryClaim, result: EventDeliveryResult): void
}
