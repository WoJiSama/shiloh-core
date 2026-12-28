import type { DatabaseSync } from 'node:sqlite'
import type { EventDeliveryStore } from '../../../../plugin-sdk/contracts/eventDelivery.js'
import { runSqliteTransaction } from './sqliteDatabase.js'

export const EVENT_DELIVERY_SCHEMA_SQL = `
  CREATE TABLE event_deliveries (
    delivery_key TEXT PRIMARY KEY CHECK (length(delivery_key) = 64),
    claim_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    expires_at INTEGER,
    result TEXT NOT NULL CHECK (result IN ('pending','delivered','partial','unknown'))
  ) STRICT;
  CREATE INDEX event_deliveries_expiry ON event_deliveries(expires_at) WHERE expires_at IS NOT NULL;
`

export function createSqliteEventDeliveryStore(db: DatabaseSync): EventDeliveryStore {
  return {
    claim({ deliveryKey, claimId, now, expiresAt }) {
      return runSqliteTransaction(db, () => {
        // Only an explicitly time-windowed, settled notification may expire.
        db.prepare(`DELETE FROM event_deliveries WHERE delivery_key IN (
          SELECT delivery_key FROM event_deliveries WHERE expires_at <= ? AND result = 'delivered' LIMIT 64
        )`).run(now)
        const claimed = db.prepare(`INSERT INTO event_deliveries VALUES (?,?,?,?,'pending')
          ON CONFLICT(delivery_key) DO UPDATE SET claim_id=excluded.claim_id,
            received_at=excluded.received_at, expires_at=excluded.expires_at, result='pending'
          WHERE expires_at <= excluded.received_at AND result='delivered'`)
          .run(deliveryKey, claimId, now, expiresAt)
        return claimed.changes === 1
      })
    },
    settle({ deliveryKey, claimId }, result) {
      if (db.prepare(`UPDATE event_deliveries SET result=?
        WHERE delivery_key=? AND claim_id=? AND result='pending'`).run(result, deliveryKey, claimId).changes !== 1) {
        throw new Error('Event delivery claim lost')
      }
    },
  }
}
