import type { TableSpec } from '../../../contracts/persistence.js'

const usageFields = { account_id: 'id', model_id: 'id', hour_ms: 'int', used_units: 'int' } as const
export const accountLogTables: readonly TableSpec[] = [
  { name: 'account_scope_lock', fields: { lock_id: 'id' }, key: ['lock_id'] },
  { name: 'usage_projected_events', fields: { event_id: 'id', ...usageFields }, key: ['event_id'] },
  { name: 'usage_log_hourly_rollup', fields: { ...usageFields, call_count: 'int' }, key: ['account_id', 'model_id', 'hour_ms'] },
]

export const accountTables: readonly TableSpec[] = [
  { name: 'account_pool_channels', fields: {
    channel_id: 'id', track_id: 'id', provider_id: 'id', route_config: 'text',
    priority_no: 'int', route_weight: 'int', enabled_flag: 'int',
  }, key: ['channel_id'] },
  { name: 'account_pool_keys', fields: {
    channel_id: 'id', credential_id: 'id', credential_ref: 'id', state_code: 'id', failure_code: 'id',
    changed_ms: 'int', cooldown_ms: 'int', probe_until_ms: 'int', revision_no: 'int', probe_latency_ms: 'int',
  }, key: ['channel_id', 'credential_id'] },
  { name: 'account_pool_alerts', fields: {
    alert_id: 'id', channel_id: 'id', credential_id: 'id', failure_code: 'id', created_ms: 'int', delivered_flag: 'int',
  }, key: ['alert_id'], indexes: [['delivered_flag', 'created_ms']] },
  { name: 'account_budgets', fields: {
    budget_id: 'id', limit_units: 'int', held_units: 'int', used_units: 'int',
  }, key: ['budget_id'] },
  { name: 'account_reservations', fields: {
    reservation_id: 'id', budget_id: 'id', account_id: 'id', model_id: 'id', reserved_units: 'int',
    settled_units: 'int', settled_account_id: 'id', settled_model_id: 'id',
    created_ms: 'int', finalized_ms: 'int', state_code: 'id',
  }, key: ['reservation_id'], indexes: [['state_code']] },
  { name: 'usage_hourly_rollup', fields: { ...usageFields, call_count: 'int' }, key: ['account_id', 'model_id', 'hour_ms'] },
  { name: 'usage_projection_outbox', fields: {
    event_id: 'id', ...usageFields, delivered_flag: 'int',
  }, key: ['event_id'], indexes: [['delivered_flag', 'event_id']] },
  ...accountLogTables,
]
