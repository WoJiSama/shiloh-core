import { randomUUID } from 'node:crypto'
import type { DataScope, SqlDatabase, SqlExecutor } from '../../../contracts/persistence.js'
import { checkId, checkUnits, lockScope, put, scopeFilter, scopeKey } from './scoped.js'

type BaseChannel = { channelId: string; provider: string; priority: number; weight: number; enabled: boolean }
export type AccountChannel = BaseChannel & ({ track: 'api'; endpointRef: string; aliases: Readonly<Record<string, string>> } |
  { track: 'cli'; deviceId: string; profileId: string })
export type KeyState = 'active' | 'cooling' | 'disabled' | 'manual'
export type KeyFailure = 'unauthorized' | 'arrears' | 'banned' | 'rate_limited' | 'unavailable'
export type AccountKey = {
  channelId: string; keyId: string; credentialRef: string; state: KeyState; reason: string;
  changedMs: number; cooldownUntil: number; revision: number; latencyMs: number
}
export type PoolAlert = { alertId: string; channelId: string; keyId: string; failure: KeyFailure; createdMs: number }
type ChannelRow = { channel_id: string; provider_id: string; track_id: AccountChannel['track']; route_config: string;
  priority_no: number; route_weight: number; enabled_flag: number }
type KeyRow = { channel_id: string; credential_id: string; credential_ref: string; state_code: KeyState;
  failure_code: string; changed_ms: number; cooldown_ms: number; revision_no: number; probe_until_ms: number;
  probe_latency_ms: number }

function channel(row: ChannelRow): AccountChannel {
  return { channelId: row.channel_id, provider: row.provider_id, priority: Number(row.priority_no),
    weight: Number(row.route_weight), enabled: Number(row.enabled_flag) === 1, track: row.track_id,
    ...JSON.parse(row.route_config) }
}

function key(row: KeyRow): AccountKey {
  return { channelId: row.channel_id, keyId: row.credential_id, credentialRef: row.credential_ref,
    state: row.state_code, reason: row.failure_code, changedMs: Number(row.changed_ms),
    cooldownUntil: Number(row.cooldown_ms), revision: Number(row.revision_no), latencyMs: Number(row.probe_latency_ms) }
}

export class AccountPoolRepository {
  constructor(readonly db: SqlDatabase) {}

  async saveChannel(scope: DataScope, input: AccountChannel, createOnly=false) {
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      await this.saveChannelIn(tx, scope, input, createOnly)
    })
  }

  // The *In operations run in the caller's transaction after lockScope(tx, scope).
  // This also serializes multi-table snapshots under PostgreSQL READ COMMITTED.
  async saveChannelIn(tx: SqlExecutor, scope: DataScope, input: AccountChannel, createOnly=false) {
    checkId(input.channelId)
    checkId(input.provider)
    checkUnits(input.priority)
    checkUnits(input.weight, 1)
    if (input.weight > 100) throw new RangeError('Channel weight exceeds 100')
    let config: object
    if (input.track === 'api') {
      checkId(input.endpointRef)
      const aliases = Object.entries(input.aliases)
      if (aliases.length > 128) throw new RangeError('Too many model aliases')
      for (const [alias, model] of aliases) {
        checkId(alias)
        checkId(model)
      }
      config = { endpointRef: input.endpointRef, aliases: Object.fromEntries(aliases) }
    } else if (input.track === 'cli') {
      checkId(input.deviceId)
      checkId(input.profileId)
      config = { deviceId: input.deviceId, profileId: input.profileId }
    } else throw new RangeError('Invalid account track')
    const existing = await this.readChannel(tx, scope, input.channelId)
    if (existing && createOnly) throw new Error('Account channel already exists')
    if (existing && existing.track_id !== input.track) throw new Error('Account channel track is immutable')
    await put(tx, 'account_pool_channels', scope, { channel_id: input.channelId }, {
      track_id: input.track, provider_id: input.provider, route_config: JSON.stringify(config),
      priority_no: input.priority, route_weight: input.weight, enabled_flag: input.enabled ? 1 : 0,
    })
  }

  private readChannel(tx: SqlExecutor, scope: DataScope, channelId: string) {
    return tx.one<ChannelRow>('SELECT * FROM account_pool_channels WHERE ' + scopeFilter + ' AND channel_id=?' + tx.forUpdate,
      [...scopeKey(scope), channelId])
  }

  private readKey(tx: SqlExecutor, scope: DataScope, channelId: string, keyId: string) {
    return tx.one<KeyRow>('SELECT * FROM account_pool_keys WHERE ' + scopeFilter +
      ' AND channel_id=? AND credential_id=?' + tx.forUpdate, [...scopeKey(scope), channelId, keyId])
  }

  async saveKey(scope: DataScope, channelId: string, keyId: string, credentialRef: string, nowMs: number) {
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      await this.saveKeyIn(tx, scope, channelId, keyId, credentialRef, nowMs)
    })
  }

  async saveKeyIn(tx: SqlExecutor, scope: DataScope, channelId: string, keyId: string, credentialRef: string, nowMs: number) {
    for (const id of [channelId, keyId, credentialRef]) checkId(id)
    checkUnits(nowMs)
    if ((await this.readChannel(tx, scope, channelId))?.track_id !== 'api') throw new Error('API channel required')
    const existing = await this.readKey(tx, scope, channelId, keyId)
    if (existing?.credential_ref === credentialRef) return
    await put(tx, 'account_pool_keys', scope, { channel_id: channelId, credential_id: keyId }, {
      credential_ref: credentialRef, state_code: existing?.state_code === 'manual' ? 'manual' : 'active',
      failure_code: '', changed_ms: nowMs, cooldown_ms: 0, probe_latency_ms: 0, probe_until_ms: 0,
      revision_no: Number(existing?.revision_no ?? 0) + 1,
    })
  }

  async invalidateProbeIn(tx: SqlExecutor, scope: DataScope, channelId: string, keyId: string) {
    await tx.execute('UPDATE account_pool_keys SET probe_until_ms=0,revision_no=revision_no+1,actor_user_id=? WHERE ' +
      scopeFilter + ' AND channel_id=? AND credential_id=?', [scope.actorUserId, ...scopeKey(scope), channelId, keyId])
  }

  async deleteChannelIn(tx: SqlExecutor, scope: DataScope, channelId: string, track: AccountChannel['track']) {
    checkId(channelId)
    const existing = await this.readChannel(tx, scope, channelId)
    if (!existing || existing.track_id !== track) throw new Error('Account channel mismatch')
    const values = [...scopeKey(scope), channelId]
    // Usage, reservations and alerts have independent lifetimes.
    await tx.execute('DELETE FROM account_pool_keys WHERE ' + scopeFilter + ' AND channel_id=?', values)
    await tx.execute('DELETE FROM account_pool_channels WHERE ' + scopeFilter + ' AND channel_id=?', values)
  }

  async setKeyEnabled(scope: DataScope, channelId: string, keyId: string, enabled: boolean, nowMs: number) {
    checkUnits(nowMs)
    await this.db.transaction(async tx => {
      await lockScope(tx, scope)
      const row = await this.readKey(tx, scope, channelId, keyId)
      if (!row) throw new Error('Account key missing')
      await this.updateKey(tx, scope, row, enabled ? 'active' : 'manual', '', nowMs, 0)
    })
  }

  private async updateKey(tx: SqlExecutor, scope: DataScope, row: KeyRow, state: KeyState,
    reason: string, nowMs: number, cooldownUntil: number, latency = Number(row.probe_latency_ms)) {
    await put(tx, 'account_pool_keys', scope, { channel_id: row.channel_id, credential_id: row.credential_id }, {
      credential_ref: row.credential_ref, state_code: state, failure_code: reason, changed_ms: nowMs,
      cooldown_ms: cooldownUntil, probe_latency_ms: latency, revision_no: Number(row.revision_no) + 1, probe_until_ms: 0,
    })
  }

  async snapshot(scope: DataScope) {
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      return this.snapshotIn(tx, scope)
    })
  }

  async snapshotIn(tx: SqlExecutor, scope: DataScope) {
    const channels = await tx.query<ChannelRow>('SELECT * FROM account_pool_channels WHERE ' + scopeFilter + ' ORDER BY channel_id' +
      tx.forUpdate, scopeKey(scope))
    const keys = await tx.query<KeyRow>('SELECT * FROM account_pool_keys WHERE ' + scopeFilter + ' ORDER BY channel_id,credential_id' +
      tx.forUpdate, scopeKey(scope))
    return { channels: channels.map(channel), keys: keys.map(key) }
  }

  private async applyFailure(tx: SqlExecutor, scope: DataScope, row: KeyRow, failure: KeyFailure, nowMs: number,
    cooldownMs: number, latency?: number) {
    const cooling = failure === 'rate_limited' || failure === 'unavailable'
    const until = nowMs + cooldownMs
    checkUnits(until)
    if (!cooling && row.state_code !== 'disabled') {
      await put(tx, 'account_pool_alerts', scope, { alert_id: randomUUID() }, {
        channel_id: row.channel_id, credential_id: row.credential_id, failure_code: failure,
        created_ms: nowMs, delivered_flag: 0,
      })
    }
    // A transient probe failure cannot turn a fatal quarantine into a timed cooldown.
    const disabled = !cooling || row.state_code === 'disabled'
    await this.updateKey(tx, scope, row, disabled ? 'disabled' : 'cooling',
      cooling && disabled ? row.failure_code : failure, nowMs, Math.max(until, Number(row.cooldown_ms)), latency)
  }

  async recordFailure(scope: DataScope, candidate: AccountKey, failure: KeyFailure, nowMs: number, cooldownMs: number) {
    checkUnits(nowMs)
    checkUnits(cooldownMs, 1)
    await this.db.transaction(async tx => {
      await lockScope(tx, scope)
      const row = await this.readKey(tx, scope, candidate.channelId, candidate.keyId)
      if (!row || row.state_code === 'manual' || row.state_code === 'disabled' ||
          Number(row.revision_no) !== candidate.revision) return
      await this.applyFailure(tx, scope, row, failure, nowMs, cooldownMs)
    })
  }

  async claimProbe(scope: DataScope, channelId: string, keyId: string, nowMs: number, timeoutMs: number, force = false) {
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      return this.claimProbeIn(tx, scope, channelId, keyId, nowMs, timeoutMs, force)
    })
  }

  async claimProbeIn(tx: SqlExecutor, scope: DataScope, channelId: string, keyId: string, nowMs: number, timeoutMs: number,
    force = false, inspectDisabled = false) {
    checkUnits(nowMs)
    checkUnits(timeoutMs, 1)
    checkUnits(nowMs + timeoutMs)
    const row = await this.readKey(tx, scope, channelId, keyId)
    const parent = await this.readChannel(tx, scope, channelId)
    if (!row || !parent || (!inspectDisabled && Number(parent.enabled_flag) !== 1) || row.state_code === 'manual' ||
        Number(row.probe_until_ms) > nowMs ||
        (!force && (row.state_code !== 'disabled' || Number(row.cooldown_ms) > nowMs))) return
    await tx.execute('UPDATE account_pool_keys SET probe_until_ms=?,revision_no=revision_no+1,actor_user_id=? WHERE ' +
      scopeFilter + ' AND channel_id=? AND credential_id=?', [nowMs + timeoutMs, scope.actorUserId, ...scopeKey(scope), channelId, keyId])
    return { channel: channel(parent), key: { ...key(row), revision: Number(row.revision_no) + 1 } }
  }

  async finishProbe(scope: DataScope, candidate: AccountKey, nowMs: number, latencyMs: number,
    failure: KeyFailure | undefined, cooldownMs: number) {
    return this.db.transaction(async tx => {
      await lockScope(tx, scope)
      await this.finishProbeIn(tx, scope, candidate, nowMs, latencyMs, failure, cooldownMs)
    })
  }

  async finishProbeIn(tx: SqlExecutor, scope: DataScope, candidate: AccountKey, nowMs: number, latencyMs: number,
    failure: KeyFailure | undefined, cooldownMs: number, inspectOnly = false) {
    checkUnits(nowMs)
    checkUnits(latencyMs)
    checkUnits(cooldownMs, 1)
    const row = await this.readKey(tx, scope, candidate.channelId, candidate.keyId)
    if (!row || Number(row.revision_no) !== candidate.revision || row.state_code === 'manual') return false
    if (inspectOnly) await this.invalidateProbeIn(tx, scope, candidate.channelId, candidate.keyId)
    else if (failure) await this.applyFailure(tx, scope, row, failure, nowMs, cooldownMs, latencyMs)
    else await this.updateKey(tx, scope, row, 'active', '', nowMs, 0, latencyMs)
    return true
  }

  async flushAlerts(scope: DataScope, deliver: (alert: PoolAlert) => Promise<void>) {
    const rows = await this.db.query<{ alert_id: string; channel_id: string; credential_id: string; failure_code: KeyFailure; created_ms: number }>(
      'SELECT * FROM account_pool_alerts WHERE ' + scopeFilter + ' AND delivered_flag=0 ORDER BY created_ms,alert_id LIMIT 100',
      scopeKey(scope))
    for (const row of rows) {
      await deliver({ alertId: row.alert_id, channelId: row.channel_id, keyId: row.credential_id,
        failure: row.failure_code, createdMs: Number(row.created_ms) })
      await this.db.execute('UPDATE account_pool_alerts SET delivered_flag=1 WHERE ' + scopeFilter + ' AND alert_id=?',
        [...scopeKey(scope), row.alert_id])
    }
    return rows.length
  }
}
