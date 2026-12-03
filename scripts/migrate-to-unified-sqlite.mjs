#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const usage = `Usage
  node scripts/migrate-to-unified-sqlite.mjs --help
  node scripts/migrate-to-unified-sqlite.mjs --preview --input <snapshot.json>
  node scripts/migrate-to-unified-sqlite.mjs --apply --input <snapshot.json> --plan-hash <sha256> --db <path>

Build the backend before previewing or applying a version 1 snapshot.
Preview prints a JSON plan without opening a database. Apply prints a JSON receipt.
`

async function loadImporter() {
  try {
    return await import('../dist/backend/modules/storage/infrastructure/unifiedStorageImporter.js')
  } catch (error) {
    const importerUrl = new URL('../dist/backend/modules/storage/infrastructure/unifiedStorageImporter.js', import.meta.url)
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== importerUrl.href) throw error
    throw new Error('Unified storage importer is missing. Run npm run backend:build first.')
  }
}

async function loadSqliteFactory() {
  const factoryUrl = new URL('../dist/backend/modules/storage/infrastructure/sqliteUnifiedStorage.js', import.meta.url)
  let module
  try {
    module = await import(factoryUrl.href)
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== factoryUrl.href) throw error
  }
  if (typeof module?.createSqliteUnifiedStorage !== 'function') {
    throw new Error('SQLite apply requires createSqliteUnifiedStorage from the integrated Phase 1 backend build.')
  }
  return module.createSqliteUnifiedStorage
}

export async function runUnifiedSqliteMigration(argv, { createSqliteUnifiedStorage, stdout = process.stdout } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: 'boolean', short: 'h' },
      preview: { type: 'boolean' },
      apply: { type: 'boolean' },
      input: { type: 'string' },
      'plan-hash': { type: 'string' },
      db: { type: 'string' },
    },
  })
  if (values.help || argv.length === 0) {
    stdout.write(usage)
    return
  }
  if (Boolean(values.preview) === Boolean(values.apply) || !values.input) {
    throw new Error('Choose --preview or --apply and provide --input <snapshot.json>. See --help.')
  }
  if (values.apply && (!values.db || !/^[a-f0-9]{64}$/.test(values['plan-hash'] ?? ''))) {
    throw new Error('--apply requires --db <path> and --plan-hash <sha256> from preview.')
  }
  if (values.preview && (values.db !== undefined || values['plan-hash'] !== undefined)) {
    throw new Error('Use --db and --plan-hash with --apply.')
  }

  const { previewUnifiedImport, applyUnifiedImport } = await loadImporter()
  const input = await readFile(values.input, 'utf8')
  let snapshot
  try { snapshot = JSON.parse(input.replace(/^\uFEFF/u, '')) } catch { throw new Error('Input must be a valid JSON snapshot.') }
  const preview = previewUnifiedImport(snapshot)
  if (values.preview) {
    stdout.write(JSON.stringify(preview, null, 2) + '\n')
    return
  }

  if (preview.planHash !== values['plan-hash']) throw new Error('Unified import plan hash mismatch')
  if (!preview.canApply) {
    throw new Error('Unified import has invalid redactions. Correct the redactions and preview the snapshot again.')
  }
  const createStorage = createSqliteUnifiedStorage ?? await loadSqliteFactory()
  const storage = await createStorage({ filename: resolve(values.db) })
  let receipt
  try {
    receipt = await applyUnifiedImport(storage, snapshot, { expectedPlanHash: values['plan-hash'] })
  } finally {
    await storage.close()
  }
  stdout.write(JSON.stringify(receipt, null, 2) + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await runUnifiedSqliteMigration(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
