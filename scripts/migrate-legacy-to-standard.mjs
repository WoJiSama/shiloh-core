import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { block, frozenFile, MigrationBlocked, modelKey, snapshotPath } from './lib/legacy-offline.mjs'
import { inventory, normalizeModelEnvironment, targetHost, transcode } from './lib/legacy-config.mjs'
import { digest, legacyBackend } from './lib/legacy-backend.mjs'
import { readLegacyMemory } from './lib/legacy-memory.mjs'
import { assertPlatformOffline, claimOfflineTarget, finishOfflineTarget, matchesOfflineTarget, offlineDatabaseLock } from './lib/platform-recovery.mjs'

const modes = ['dry-run', 'apply', 'verify']
const keyModes = ['preserve-key', 're-seal']
const options = Object.fromEntries([
  ...modes.map(name => [name, { type: 'boolean' }]),
  ...keyModes.map(name => [name, { type: 'boolean' }]),
  ['offline', { type: 'boolean' }],
  ['rehearsal', { type: 'boolean' }],
  ...['source-dir', 'source-instance', 'target-dir', 'target-instance', 'tenant-id', 'owner-user-id', 'agent-id']
    .map(name => [name, { type: 'string' }]),
])
const instancePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const relativeConfig = ['config', 'agent-config.sqlite']
const relativeData = ['data', 'production']
const localDatabaseName = 'shiloh-platform.sqlite'
const scope = identity => ({ tenantId: identity.tenantId, ownerUserId: identity.ownerUserId, actorUserId: identity.ownerUserId })
const inside = (root, candidate) => {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && relative !== '..')
}
function immutablePaths(root, target) {
  const resolvedRoot = realpathSync(root)
  const parent = realpathSync(path.dirname(target))
  const resolvedTarget = path.join(parent, path.basename(target))
  if (root !== resolvedRoot || target !== resolvedTarget || inside(root, target) || inside(target, root)) block('snapshot_target_overlap')
}
function readConfig(file, config) {
  if (['-wal', '-shm', '-journal'].some(sidecar => existsSync(file + sidecar))) block('snapshot_has_sqlite_sidecars')
  const header = frozenFile(file).bytes
  // Reject WAL before opening. The immutable reader reports DELETE journal
  // mode even when an untrusted snapshot has the WAL bits set in its header.
  if (header[18] !== 1 || header[19] !== 1) block('invalid_snapshot_config_journal')
  const db = config.openStandaloneConfigDatabase(pathToFileURL(file).href + '?mode=ro&immutable=1', true)
  try {
    db.exec('PRAGMA query_only = ON; BEGIN')
    const { sources } = config.readStandaloneConfigDatabase(db)
    return { host: JSON.parse(sources.host), bindings: JSON.parse(sources.bindings),
      ...(sources.personas === undefined ? {} : { personas: JSON.parse(sources.personas) }) }
  } finally { db.close() }
}

function sourceDataDir(file, root, host, sourceInstance) {
  if (host.dataDir !== undefined && (typeof host.dataDir !== 'string' || !host.dataDir)) block('invalid_snapshot_data_directory')
  // The explicit snapshot layout wins over paths referring to the machine that produced it.
  const standard = path.join(root, ...relativeData)
  if (existsSync(standard)) return snapshotPath(root, ...relativeData)
  const configured = path.resolve(path.dirname(file), host.dataDir ?? '../data/' + sourceInstance)
  if (!inside(root, configured)) block('snapshot_data_outside_root')
  return snapshotPath(root, ...path.relative(root, configured).split(path.sep))
}
function count(data, key) { return data[key]?.length ?? 0 }
function storedRoute(route) {
  return { slot: route.slot, index: route.index, channelId: route.channel.channelId, credentialRef: route.credentialRef }
}

async function importDatabase(db, backend, input) {
  const { snapshot, archive, routes, identity, importId } = input
  const dataScope = scope(identity)
  await db.transaction(async tx => {
    // Repository calls share the same transaction so a failed import never leaves a live partial partition.
    const atomic = { ...tx, transaction: work => work(tx), close: async () => {} }
    const documents = new backend.authority.ScopedDocuments(atomic, dataScope)
    const prior = await documents.read('legacy_v8_import', 'status')
    if (prior) {
      if (prior.value.importId !== importId) block('target_partition_has_another_import')
      await verifyDatabase(atomic, backend, input)
      return
    }
    const managed = backend.migrations.platformMigrations.flatMap(migration => migration.tables.map(table => table.name))
    for (const table of managed) {
      if (await tx.one('SELECT 1 FROM ' + table + ' LIMIT 1')) block('target_database_contains_data')
    }
    const accounts = new backend.pool.AccountPoolRepository(atomic)
    const before = await accounts.snapshot(dataScope)
    if (before.channels.length || before.keys.length) block('target_partition_has_existing_accounts')
    const storage = backend.memory.createSqlMemoryStorage(atomic, dataScope)
    const current = await storage.health()
    if (current.workingMessages || current.longTermActiveEntries || current.pendingCommitments || current.unknownCommitments) block('target_partition_has_existing_memory')
    await new backend.authority.PlatformAuthority(atomic, identity).bootstrap()
    await storage.importSnapshot(snapshot)
    const now = Date.now()
    for (const route of routes) {
      await accounts.saveChannel(dataScope, route.channel)
      await accounts.saveKey(dataScope, route.channel.channelId, 'legacy-v8', route.credentialRef, now)
    }
    await documents.save('model_routes', 'legacy-v8', routes.map(storedRoute), 0)
    for (const [kind, records] of Object.entries(archive)) {
      for (const [index, value] of records.entries()) {
        await documents.save('legacy_v8_' + kind, String(index), { ...value, migrationArchived: true }, 0)
      }
    }
    await documents.save('legacy_v8_import', 'status', { importId }, 0)
    await verifyDatabase(atomic, backend, input)
  }, { mode: 'write', deadlineMs: 300_000 })
}

const snapshotTables = {
  sessions: 'sessions', messages: 'messages', entries: 'entries', redactions: 'rules',
  commitments: 'commitments', openLoops: 'loops', journals: 'journal', vibes: 'vibes', innerStates: 'inner',
}

async function verifyInventory(db, backend, input) {
  const { identity, snapshot } = input
  const keys = [identity.tenantId, identity.ownerUserId]
  const partition = ' WHERE tenant_id=? AND owner_user_id=?'
  const total = async table => Number((await db.one('SELECT COUNT(*) AS row_count FROM p3_memory_' + table + partition, keys)).row_count)
  for (const [field, table] of Object.entries(snapshotTables)) {
    if (await total(table) !== snapshot[field].length) block('target_memory_count_mismatch')
  }
  // Check bounded batches against a fresh tokenization of the source, not the
  // JSON in the destination. An intact entry can still have a broken index.
  let termCount = 0
  for (let start = 0; start < snapshot.entries.length; start += 64) {
    const entries = snapshot.entries.slice(start, start + 64)
    const args = [...keys, ...entries.map(entry => entry.id)]
    const where = partition + ' AND record_id IN (' + entries.map(() => '?').join(',') + ')'
    const lengths = new Map((await db.query('SELECT record_id,payload_json FROM p3_memory_entries' + where, args))
      .map(row => [row.record_id, JSON.parse(row.payload_json).length]))
    const expected = new Map()
    for (const entry of entries) {
      const words = entry.status === 'active' ? backend.domain.tokenizeForSearch(entry.content + ' ' + entry.tags.join(' ')) : []
      if (words.length !== lengths.get(entry.id)) block('target_search_length_mismatch')
      for (const word of words) {
        const key = digest(word) + ':' + entry.id
        expected.set(key, (expected.get(key) ?? 0) + 1)
      }
    }
    termCount += expected.size
    for (const row of await db.query('SELECT term_id,record_id,frequency_no FROM p3_memory_postings' + where, args)) {
      const key = row.term_id + ':' + row.record_id
      if (expected.get(key) !== Number(row.frequency_no)) block('target_search_index_mismatch')
      expected.delete(key)
    }
    if (expected.size) block('target_search_index_mismatch')
  }
  if (await total('postings') !== termCount) block('target_search_index_mismatch')
  input.verifiedPostings = termCount
}

async function verifyDatabase(db, backend, input) {
  const { identity, importId, snapshot, archive, routes } = input
  const dataScope = scope(identity)
  const documents = new backend.authority.ScopedDocuments(db, dataScope)
  if ((await documents.read('legacy_v8_import', 'status'))?.value.importId !== importId) block('target_import_fingerprint_mismatch')
  const storage = backend.memory.createSqlMemoryStorage(db, dataScope)
  if (!await storage.verifySnapshot(snapshot)) block('target_memory_verification_failed')
  await verifyInventory(db, backend, input)
  const health = await storage.health()
  if (health.workingMessages !== snapshot.messages.length || health.longTermActiveEntries !== snapshot.entries.filter(entry => entry.status === 'active').length) {
    block('target_memory_count_mismatch')
  }
  const accounts = await new backend.pool.AccountPoolRepository(db).snapshot(dataScope)
  if (accounts.channels.length !== routes.length || accounts.keys.length !== routes.length ||
    !isDeepStrictEqual((await documents.read('model_routes', 'legacy-v8'))?.value, routes.map(storedRoute))) block('target_route_verification_failed')
  const channels = new Map(accounts.channels.map(channel => [channel.channelId, channel]))
  const keys = new Map(accounts.keys.map(key => [key.channelId, key]))
  for (const route of routes) {
    if (!isDeepStrictEqual(channels.get(route.channel.channelId), route.channel) ||
      keys.get(route.channel.channelId)?.credentialRef !== route.credentialRef) block('target_route_verification_failed')
  }
  for (const [kind, records] of Object.entries(archive)) {
    for (const [index, value] of records.entries()) {
      if (!isDeepStrictEqual((await documents.read('legacy_v8_' + kind, String(index)))?.value, { ...value, migrationArchived: true })) {
        block('target_archive_verification_failed')
      }
    }
  }
}

function verifyConfig(backend, target, source, routes, host, documents, keyMode) {
  const actual = readConfig(target.file, backend.config)
  const actualRoutes = inventory(actual)
  if (actualRoutes.length !== routes.length || !isDeepStrictEqual(actual.bindings, documents.bindings) ||
    !isDeepStrictEqual(actual.personas, documents.personas)) block('target_config_verification_failed')
  for (const [index, original] of routes.entries()) {
    const received = actualRoutes[index]
    if (!received || !isDeepStrictEqual(storedRoute(received), storedRoute(original)) ||
      !isDeepStrictEqual(received.channel, original.channel) || received.endpoint !== original.endpoint) block('target_route_verification_failed')
    if (!original.sealed) continue
    const sourceBinding = { directory: source.directory, instance: source.instance, slot: original.slot, baseUrl: original.endpoint }
    const targetBinding = { directory: target.directory, instance: target.instance, slot: received.slot, baseUrl: received.endpoint }
    if (backend.credentials.openModelKey(sourceBinding, original.value.apiKeySealed, true) !==
      backend.credentials.openModelKey(targetBinding, received.value.apiKeySealed, true)) block('target_credential_verification_failed')
    if (keyMode === 'preserve-key' && received.value.apiKeySealed !== original.value.apiKeySealed) block('target_ciphertext_mismatch')
    received.value.apiKeySealed = original.value.apiKeySealed
  }
  if (!isDeepStrictEqual(actual.host, host)) block('target_config_verification_failed')
  const sourceKey = routes.some(route => route.sealed) ? modelKey(source.directory) : undefined
  let targetKey
  try {
    targetKey = sourceKey ? modelKey(target.directory) : undefined
    if (sourceKey && targetKey && sourceKey.equals(targetKey) !== (keyMode === 'preserve-key')) block('target_key_mode_mismatch')
  } finally { sourceKey?.fill(0); targetKey?.fill(0) }
  const validationEnv = host.console?.tokenEnv
    ? { [host.console.tokenEnv]: 'offline-migration-placeholder-token' }
    : {}
  const parsed = backend.hostConfig.readStandardConfig(target.file, validationEnv)
  if (parsed.instance !== target.instance || parsed.dataDir !== target.directory || !isDeepStrictEqual(
    { tenantId: parsed.identity.tenantId, ownerUserId: parsed.identity.ownerUserId, agentId: parsed.identity.agentId }, host.identity)) {
    block('target_config_verification_failed')
  }
}

export async function runLegacyMigration(argv, { env = process.env, backendDirectory } = {}) {
  let values
  try { ({ values } = parseArgs({ args: argv, options })) } catch { block('invalid_arguments') }
  const mode = modes.filter(name => values[name])
  const selectedKeyModes = keyModes.filter(name => values[name])
  if (mode.length !== 1 || selectedKeyModes.length > 1 || !values['source-dir'] || !values['target-dir'] ||
    values['target-instance'] !== undefined && !instancePattern.test(values['target-instance']) || values['source-instance'] !== undefined &&
    !instancePattern.test(values['source-instance'])) block('invalid_arguments')
  const operation = mode[0]
  const sourceDir = path.resolve(values['source-dir'])
  const targetDir = path.resolve(values['target-dir'])
  immutablePaths(sourceDir, targetDir)
  const backend = await legacyBackend(backendDirectory)
  const file = snapshotPath(sourceDir, ...relativeConfig)
  const documentHash = digest(frozenFile(file).bytes)
  const documents = readConfig(file, backend.config)
  const sourceInstance = documents.host.instance
  const targetInstance = values['target-instance'] ?? sourceInstance
  const keyMode = selectedKeyModes[0] ?? (targetInstance === sourceInstance ? 'preserve-key' : 're-seal')
  if (documents.host.version !== 1 || !instancePattern.test(sourceInstance ?? '') ||
    values['source-instance'] !== undefined && values['source-instance'] !== sourceInstance) block('invalid_source_instance')
  if (keyMode === 'preserve-key' && sourceInstance !== targetInstance) block('preserve_key_requires_same_instance')
  const directory = sourceDataDir(file, sourceDir, documents.host, sourceInstance)
  const originalConfig = { directory, instance: sourceInstance }
  inventory(documents)
  const oldIdentity = documents.host.identity ?? {}
  const explicitOwner = values['owner-user-id'] ?? oldIdentity.ownerUserId
  const identity = { tenantId: values['tenant-id'] ?? oldIdentity.tenantId, ownerUserId: explicitOwner,
    agentId: values['agent-id'] ?? oldIdentity.agentId ?? documents.bindings.agents?.[0]?.id ?? sourceInstance }
  if (oldIdentity.ownerUserId && oldIdentity.ownerUserId !== explicitOwner) block('owner_identity_mismatch')
  // Keep role selection but never authorize the old transport or its bindings
  // in the new installation. The original remains in the read-only snapshot.
  documents.bindings = { version: 1, agents: (documents.bindings.agents ?? []).map(agent => ({
    id: agent.id, personaId: agent.personaId ?? null,
  })), connections: [], bindings: [] }
  const host = targetHost(structuredClone(documents.host), identity, targetInstance)
  if (values.rehearsal) {
    if (!values.offline) block('rehearsal_requires_offline_confirmation')
    host.console = { enabled: true, host: '127.0.0.1', port: 38787, allowSetup: true }
  }
  const routes = inventory({ ...documents, host })
  const generatedEnvironment = normalizeModelEnvironment(routes)
  const memoryFile = snapshotPath(directory, 'jarvis-unified.sqlite')
  const memoryHash = digest(frozenFile(memoryFile).bytes)
  const importId = digest(JSON.stringify([documentHash, memoryHash, identity, targetInstance, keyMode,
    ...(values.rehearsal ? ['rehearsal'] : [])]))
  const { snapshot, archive, excluded, frozenCommitments, scopeCount } = readLegacyMemory(memoryFile, importId, identity.ownerUserId, backend.domain)
  const scopedInputs = { identity, importId, snapshot, archive, routes }
  if (digest(frozenFile(file).bytes) !== documentHash || digest(frozenFile(memoryFile).bytes) !== memoryHash) block('snapshot_changed')
  const url = backend.database.databaseUrl(env)
  if (url && (!/^(?:postgres(?:ql)?|mysql):\/\//u.test(url) || operation !== 'dry-run' && !values.offline)) {
    block('remote_target_requires_offline_confirmation')
  }
  if (keyMode === 'preserve-key' || operation === 'dry-run') transcode(routes, originalConfig, originalConfig, backend.credentials, 'preserve-key')
  const sealed = routes.filter(route => route.sealed).length
  const report = { ok: true, operation, keyMode, targetDialect: url ? (url.startsWith('mysql:') ? 'mysql' : 'postgres') : 'sqlite',
    unresolvedCount: 0, scopeCount, frozenCommitments, modelChannels: routes.length, sealedSlots: sealed,
    generatedEnvironmentCount: generatedEnvironment.length, generatedEnvironment,
    personas: Array.isArray(documents.personas?.personas) ? documents.personas.personas.length : 0,
    rows: Object.fromEntries(Object.keys(snapshotTables)
      .map(key => [key, count(snapshot, key)])),
    archived: Object.fromEntries(Object.keys(archive).map(key => [key, count(archive, key)])), excluded }
  if (operation === 'dry-run') return report
  const backendDb = async (directory, mode, action) => {
    const databasePath = path.join(directory, localDatabaseName)
    if (!url && mode === 'verify' && (!existsSync(databasePath) || !lstatSync(databasePath).isFile() || lstatSync(databasePath).isSymbolicLink())) {
      block('missing_target_database')
    }
    const db = await backend.database.openDatabase(databasePath, url, backend.database.poolSettings(env))
    try {
      await backend.migrations.migratePlatform(db, mode)
      await action(db)
      report.verifiedPostings = scopedInputs.verifiedPostings
    } finally { await db.close() }
  }
  if (operation === 'verify' || url && operation === 'apply' && existsSync(targetDir)) {
    const target = { file: snapshotPath(targetDir, ...relativeConfig), directory: snapshotPath(targetDir, ...relativeData), instance: targetInstance }
    verifyConfig(backend, target, originalConfig, routes, host, documents, keyMode)
    if (url) {
      const lockDb = await backend.database.openDatabase('', url, backend.database.poolSettings(env))
      try {
        await offlineDatabaseLock(lockDb, async tx => {
          await assertPlatformOffline(tx)
          const interrupted = await matchesOfflineTarget(tx, importId)
          if (operation === 'apply' && !interrupted) block('target_directory_exists')
          await backendDb(target.directory, 'verify', db => verifyDatabase(db, backend, scopedInputs))
          if (operation === 'apply') await finishOfflineTarget(tx)
        })
      } finally { await lockDb.close() }
    } else await backendDb(target.directory, 'verify', db => verifyDatabase(db, backend, scopedInputs))
    return report
  }
  if (existsSync(targetDir)) block('target_directory_exists')
  const stage = mkdtempSync(path.join(path.dirname(targetDir), '.legacy-migrate-'))
  let published = false
  const lock = targetDir + '.legacy-migration-lock'
  try { writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }) }
  catch (error) { rmSync(stage, { recursive: true, force: true }); throw error }
  try {
    const stageFile = path.join(stage, ...relativeConfig)
    const stageData = path.join(stage, ...relativeData)
    mkdirSync(path.dirname(stageFile), { recursive: true, mode: 0o700 })
    mkdirSync(stageData, { recursive: true, mode: 0o700 })
    if (sealed) {
      const key = keyMode === 'preserve-key' ? modelKey(directory) : randomBytes(32)
      try { writeFileSync(path.join(stageData, '.shiloh-model-key'), key, { flag: 'wx', mode: 0o600, flush: true }) }
      finally { key.fill(0) }
    }
    const target = { file: stageFile, directory: stageData, instance: targetInstance }
    const targetDocuments = { ...documents, host: structuredClone(host) }
    transcode(inventory(targetDocuments), originalConfig, target, backend.credentials, keyMode)
    const config = backend.config.nextStandaloneConfigDatabaseContent({ format: 'json', host: JSON.stringify(targetDocuments.host),
      bindings: JSON.stringify(documents.bindings), personas: documents.personas === undefined ? undefined : JSON.stringify(documents.personas) })
    backend.config.initializeStandaloneConfigDatabase(stageFile, config)
    verifyConfig(backend, target, originalConfig, routes, host, documents, keyMode)
    const publish = async () => {
      for (let attempt = 0; ; attempt++) {
        if (existsSync(targetDir)) block('target_directory_exists')
        try {
          renameSync(stage, targetDir)
          published = true
          return
        } catch (error) {
          if (process.platform !== 'win32' || !['EBUSY','EPERM','EACCES'].includes(error.code) || attempt >= 4) {
            block('target_publication_failed')
          }
          await delay(50 * 2 ** attempt)
        }
      }
    }
    if (url) {
      const lockDb = await backend.database.openDatabase('', url, backend.database.poolSettings(env))
      try {
        await offlineDatabaseLock(lockDb, async tx => {
          const managed = new Set(backend.migrations.platformMigrations.flatMap(migration => migration.tables.map(table => table.name)))
          await claimOfflineTarget(tx, importId, managed)
          await backendDb(stageData, 'apply', db => importDatabase(db, backend, scopedInputs))
          await publish()
          await finishOfflineTarget(tx)
        })
      } finally { await lockDb.close() }
    } else {
      await backendDb(stageData, 'apply', db => importDatabase(db, backend, scopedInputs))
      await publish()
    }
    return report
  } finally {
    if (!published) rmSync(stage, { recursive: true, force: true })
    rmSync(lock, { force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await runLegacyMigration(process.argv.slice(2)))) }
  catch (error) {
    const known = error instanceof MigrationBlocked
    console.error(JSON.stringify({ ok: false, code: known ? error.message : 'migration_failed',
      unresolvedCount: known ? error.unresolvedCount : 1 }))
    process.exitCode = 1
  }
}
