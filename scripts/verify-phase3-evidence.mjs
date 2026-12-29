import { readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { discoverBackendTests } from './lib/backend-test-suites.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const rootFile = path => resolve(root, path)
const ledgerPath = 'docs/delivery/PHASE3-LEDGER.md'
const migrationPath = 'docs/delivery/MIGRATION-MATRIX.md'
const browserPath = process.env.SHILOH_BROWSER_EVIDENCE_DIR || 'docs/delivery/screenshots/phase3'
const ids = (prefix, count) => Array.from({ length: count }, (_, index) => prefix + (index + 1))
const anchors = {
  'packages/core/contracts/persistence.ts': ['SqlDatabase', 'SqlExecutor', 'TransactionRunner'],
  'packages/core/storage-sql/sql/infrastructure/database.ts': ['DATABASE_URL', 'SQL_DSN', 'SerializedSqliteTransactionRunner', 'checkMysql'],
  'packages/core/storage-sql/sql/infrastructure/schema.ts': ['checksum', 'inspect', 'migrate', 'resource_acl', 'collaborator_grants'],
  'packages/core/control-plane/cache/infrastructure/hybridCache.ts': ['HybridCache', 'redis'],
  'packages/core/storage-sql/accounts/infrastructure/accounts.ts': ['reserveTx', 'dispatchTx', 'settleTx', 'flushUsage', 'rebuildHourly'],
  'packages/core/storage-sql/accounts/infrastructure/accountPool.ts': ['recordFailure', 'claimProbe', 'flushAlerts'],
  'packages/core/storage-sql/accounts/infrastructure/accountControlPlane.ts': ['commitOutput', 'probeDue'],
  'packages/core/control-plane/jobs/hostCliAdapterRegistry.ts': ['HostCliAdapterRegistry'],
  'packages/core/control-plane/jobs/cliLiveWindow.ts': ['cliLiveWindow', 'maxSecretLength', 'sensitiveCliText'],
  'packages/core/storage-sql/execution/infrastructure/deviceEnrollment.ts': ['pairedDeviceStore', 'platform_devices', 'revoked_ms'],
  'apps/server/bootstrap/platformEnrollment.ts': ['tickets.delete', 'devices.removePaired', 'auth.assertCurrent'],
  'apps/server/bootstrap/platformPersonas.ts': ['createPersonaLibrary', 'protectedRoles', 'owner_personas'],
  'apps/server/bootstrap/platformModels.ts': ['allowOwnerEmbedding', 'SHILOH_POOL_KEY_BINDINGS', 'embeddings'],
  'packages/core/control-plane/jobs/hostCliAcp.ts': ['createDshAcpPool', 'native_session_busy', 'native_authority_expired'],
  'packages/core/control-plane/jobs/hostCliDsh.ts': ['session/prompt', 'session/request_permission', 'agent_message_chunk'],
  'packages/core/contracts/workflows.ts': ['workflow_revisions', 'grantGeneration', 'WorkflowBlackboard'],
  'packages/core/control-plane/workflows/infrastructure/workflowEngine.ts': ['decideTx', 'WorkflowEngine', 'loopCounts', 'leaseId'],
  'packages/core/control-plane/workflows/infrastructure/workflowGraph.ts': ['validateGraph', 'importWorkflowGraph', 'validateTaskBook'],
  'packages/console/src/domains/tasks/workflow/WorkflowCanvas.vue': ['data-port', 'data-handle', 'data-node-id', 'z-index: 20'],
  'scripts/shiloh-workflow.mjs': ['trigger_workflow', 'get_workflow_run', 'x-console-token', 'SHILOH_APPROVED_WORKSPACE'],
  'scripts/migrate-legacy-to-standard.mjs': ['dry-run', 'target-instance', 'unresolvedCount', 'renameSync'],
  'tests/phase3WorkflowBrowser.mjs': ['puppeteer', 'openStandardHost', 'page.mouse', 'workflow-interactions.json'],
  'deploy/rehearsal-phase3/compose.yaml': ['postgres:16', 'mysql:8.4', 'redis:7'],
  'deploy/rehearsal-phase3/rehearsal.sh': ['--rehearsal','--offline','--pull never','127.0.0.1:38787'],
  'deploy/rehearsal-phase3/run.sh': ['contract mysql','contract pg','contract redis','migrate-pg dry-run','migrate-pg verify'],
  '.github/workflows/verify.yml': ['postgres:16', 'mysql:8.4', 'redis:7', 'shiloh_phase3_contract_restore', 'phase3-migration-replay.mjs --service'],
  'packages/console/src/domains/models/PlatformAccountPool.vue': ['add-key', 'add-channel', 'probe', 'hourly'],
  'packages/core/storage-sql/sql/infrastructure/identity.ts': ['platform_users'],
  'scripts/phase3-migration-replay.mjs': ['legacyVolumeFixture','23504','--rehearsal','--re-seal', 'runPlatformRecovery', 'verifiedPostings'],
  'tests/helpers/p3StandardSmoke.mjs': ['bootstrap.invitationId','verificationCode','/ws/devices/v2','x-console-token'],
  'scripts/standard-runtime-dependency-check.mjs': ['testIsolatedCore','isolatedCore','smoke.mjs','plugins/channel-qq/'],
  'tests/phase3OfflineRedis.mjs': ['offline RESP fixture', 'runRedisContract'],
  'tests/phase3SqlitePressure.mjs': ['SerializedSqliteTransactionRunner', 'createLocalWorktreeIdleCheck', 'heartbeat', 'busy_timeout'],
  'tests/phase3AgentPackage.mjs': ['SHILOH_AGENT_RELEASE_DIR', 'import.meta.resolve', 'openStandardHost', 'release-manifest.json'],
  'scripts/qq-gateway.mjs': ['createQqGateway','/outbound','/onebot'],
  'plugins/channel-qq/adapter/gatewayAdapter.ts': ['outbound'],
}
const requiredLocal = [
  '.github/workflows/verify.yml', 'docs/delivery/PHASE3-OPERATIONS.md', 'docs/SECURITY_BASELINE.md',
  'deploy/rehearsal-phase3/README.zh-CN.md', 'deploy/rehearsal-phase3/loopback-only.mjs',
  ...['platformHub', 'platformServices', 'standaloneStandardHost', 'platformDevices', 'platformModels', 'platformCli', 'platformChannels']
    .map(name => 'apps/server/bootstrap/' + name + '.ts'),
  ...['phase3-services', 'standard-runtime-dependency-check', 'recover-platform'].map(name => 'scripts/' + name + '.mjs'),
  'tests/p3WorkflowCommand.test.js', 'tests/p3Migration.test.js',
  'tests/p3Rehearsal.test.js', 'tests/typescript/p3WorkflowDevices.test.ts', 'tests/typescript/p3CliRegistry.test.ts',
  'tests/p3NativeHeadless.test.js', 'tests/p3Hub.test.js', 'tests/p3Recovery.test.js',
  'tests/helpers/p3ServiceSql.mjs', 'tests/helpers/p3ServiceRedis.mjs', 'tests/helpers/p3MigrationFixture.mjs',
  'tests/typescript/p3OwnerData.test.ts', 'tests/typescript/p3Triggers.test.ts',
  'tests/typescript/p3Preferences.test.ts', 'tests/typescript/p3Conversation.test.ts',
]
const expectedScreenshots = [
  'workflow-edit-light.zh-CN.png', 'workflow-self-loop.zh-CN.png',
  'workflow-live-light.zh-CN.png', 'workflow-edit-dark.en-US.png',
]
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const failures = []

async function text(path) {
  try { return await readFile(rootFile(path), 'utf8') }
  catch { failures.push('Missing ' + path); return '' }
}

function rows(document, expected) {
  for (const id of expected) {
    const matches = document.split(/\r?\n/u).filter(line => line.startsWith('| **' + id + '** '))
    if (matches.length !== 1) failures.push('Expected one table row for ' + id)
  }
}

async function existing(path) {
  try {
    if (!(await stat(rootFile(path))).isFile()) failures.push('Expected a file at ' + path)
  } catch { failures.push('Missing ' + path) }
}

// Consume original output rather than a hand-entered pass count. Only numeric
// totals and SHA-256 digests leave this verifier, never arbitrary log content.
async function logEvidence(path, kind, matrix) {
  try {
    const bytes = await readFile(rootFile(path))
    const log = bytes.toString(bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8')
      .replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (kind === 'pressure') {
      const sample = JSON.parse(log.match(/^\{"platform":.*$/mu)?.[0])
      const { serialized: run, fileHeld } = sample
      if (run.journal !== 'wal' || run.synchronous !== 2 || run.busyTimeoutMs !== 250 ||
          run.width !== 16 || run.batches !== 64 || run.writes !== run.width * run.batches ||
          run.maxWaiting !== run.width || run.after.waiting !== 0 || run.after.completed < run.writes ||
          ![run.elapsedMs, run.after.lagP99Ms, run.endToEndMs.median, run.endToEndMs.p99, run.endToEndMs.max]
            .every(value => Number.isFinite(value) && value > 0) ||
          run.endToEndMs.median > run.endToEndMs.p99 || run.endToEndMs.p99 > run.endToEndMs.max ||
          sample.platform === 'win32' && (fileHeld?.eligible !== false || !fileHeld.handleRemainedOpen)) throw new Error()
      return { sha256, writes:run.writes, maxWaiting:run.maxWaiting, lagP99Ms:run.after.lagP99Ms,
        endToEndP99Ms:run.endToEndMs.p99, windowsFileHeld:sample.platform === 'win32' }
    }
    if (kind === 'replay') {
      const report = JSON.parse(log.slice(log.search(/^\{\s*"fixtureMs"/mu)))
      if (report.operations?.length !== 6 || report.recovery?.length !== 2) throw new Error()
      for (const keyMode of ['re-seal','preserve-key']) {
        const operations = report.operations.filter(op => op.keyMode === keyMode)
        const recovery = report.recovery.find(item => item.keyMode === keyMode)
        if (operations.map(op => op.operation).join() !== 'dry-run,apply,verify' ||
          operations.some(op => !op.ok || op.targetDialect !== 'sqlite' || op.unresolvedCount !== 0 ||
            op.personas !== 4 || op.sealedSlots !== 12 || op.frozenCommitments !== 10 ||
            op.archived.devices !== 3 || op.excluded.qq_message_processing !== 10394 ||
            op.rows.entries !== 2648 || op.rows.sessions !== 28 || op.rows.messages !== 23504 ||
            op.rows.openLoops !== 153 || op.rows.commitments !== 28 || op.rows.innerStates !== 1 || op.rows.journals !== 4) ||
          !recovery?.ok || recovery.dialect !== 'sqlite' || !((recovery.tables === 47 && recovery.schemaVersion === 30) || (recovery.tables === 65 && recovery.schemaVersion === 34)) ||
          !(recovery.rows >= 23504) || !(recovery.restored.postings > 0) ||
          operations.slice(1).some(op => op.verifiedPostings !== recovery.restored.postings) ||
          ['entries','sessions','messages','commitments'].some(key => recovery.restored[key] !== operations[2].rows[key])) throw new Error()
      }
      return { sha256, operations: report.operations.length, restoredRows: report.recovery.map(row => row.rows) }
    }
    const counts = [...log.matchAll(/^# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)$/gmu)]
      .map(match => {
        const [tests, passed, failed, cancelled, skipped, todo] = match.slice(1).map(Number)
        if (!passed || failed || cancelled || todo || passed + skipped !== tests) throw new Error()
        return { tests, passed, skipped }
      })
    if (!counts.length || /^not ok |^Backend tests: /mu.test(log)) throw new Error()
    // Compare each selection to the source inventory. A truncated run or a
    // successful subset must not count as a full regression.
    const inventory = await discoverBackendTests(root)
    const groups = [...log.matchAll(/^Selected (\d+) backend test files \((\d+) JS \+ (\d+) TypeScript\) from (\w+)$/gmu)]
      .map(([, total, js, ts, suite]) => {
        if (Number(js) + Number(ts) !== Number(total)) throw new Error()
        return { files: Number(total), suite }
      })
    const selectedFiles = groups.reduce((n, group) => n + group.files, 0)
    if (kind === 'suite') {
      const expected = inventory.filter(test => /^tests\/(?:typescript\/)?p3[A-Z]\w*\.test\.(js|ts)$/u.test(test.source)).length
      if (groups.length !== 1 || !expected || selectedFiles !== expected) throw new Error()
      const isolated = JSON.parse(log.match(/^\{"entry":"standaloneStandardHost".*$/mu)?.[0])
      const isolatedFiles = inventory.filter(test => /^tests\/typescript\/p3(?:5)?[A-Z]\w*\.test\.ts$/u.test(test.source) &&
        !/\/p3Channel(?:Gateway|Registry)\.test\.ts$/u.test(test.source)).length
      if (isolated.isolatedCore?.files !== isolatedFiles || !Number.isSafeInteger(isolated.isolatedCore.passed) ||
          isolated.isolatedCore.passed < isolatedFiles) throw new Error()
      const sqlite = JSON.parse(log.match(/^\{"mode":"sqlite".*$/mu)?.[0])
      const installed = JSON.parse(log.match(/^\{"standardOperations".*$/mu)?.[0]).standardOperations
      if (!Array.isArray(installed) || !installed.length || installed.some(id => !/^[a-z][\w.-]+$/u.test(id)) ||
          new Set(installed).size !== installed.length) throw new Error()
      const prior = new Set([...matrix.matchAll(/^\|([a-z][\w.-]+)\|(?:GET|POST|PUT|DELETE|PATCH) \/(?:api|img)\//gmu)].map(row=>row[1]))
      if (!prior.size) throw new Error()
      const sameName = installed.filter(id=>prior.has(id)).length
      if (counts.length !== 2 || counts.some(row=>row.skipped) || !log.includes('offline RESP fixture') ||
          !isolated.isolated || isolated.channelQq !== 0 ||
          !isolated.modules || sqlite.result !== 'passed' || sqlite.checks.length < 8 ||
          !sqlite.checks.includes('sqlite_online_backup_restore_integrity')) throw new Error()
      return { sha256, counts, selectedFiles, modules: isolated.modules, isolatedCore: isolated.isolatedCore, sqliteChecks: sqlite.checks.length,
        operationNames: { installed: installed.length, priorMatrix: prior.size, sameName,
          additional: installed.length - sameName, absentByName: prior.size - sameName } }
    }
    const windows = /Windows phase: (\d+) declared environment-dependent files/u.exec(log)
    const unavailableFiles = Number(windows?.[1] ?? 0)
    if (!log.includes('backend-test.mjs --phase') || counts.length !== groups.length ||
        selectedFiles + unavailableFiles !== inventory.length) throw new Error()
    if (windows) {
      const portable = inventory.filter(entry => !entry.requirements.length).length
      if (groups[0]?.suite !== 'portable' || groups[0].files !== portable ||
          groups.length > 2 || groups[1] && groups[1].suite !== 'all') throw new Error()
    } else if (groups.length !== 1 || groups[0].suite !== 'all') throw new Error()
    return { sha256, counts, selectedFiles, unavailableFiles, inventoryFiles: inventory.length }
  } catch {
    failures.push('Missing, invalid or failed ' + kind + ' evidence')
    return null
  }
}

async function verifyBrowser() {
  let metrics
  try { metrics = JSON.parse(await readFile(rootFile(browserPath + '/workflow-interactions.json'), 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return 'not_run'
    failures.push('Invalid browser metrics file')
    return 'invalid'
  }
  if (!metrics || typeof metrics !== 'object' || !Array.isArray(metrics.screenshots)) {
    failures.push('Invalid browser metrics payload')
    return 'invalid'
  }
  const checks = [
    [metrics.dialogs >= 1, 'confirmation dialog'],
    [metrics.approvalDeepLink === true, 'approval URL opens the exact run'],
    [Array.isArray(metrics.accountLocales) && ['en-US', 'zh-CN'].every(locale => metrics.accountLocales.includes(locale)), 'localized model account pages'],
    [metrics.pointerEvents?.pointerdown >= 10, 'trusted pointer down'],
    [metrics.pointerEvents?.pointermove >= 40, 'trusted pointer move'],
    [metrics.pointerEvents?.pointerup >= 10, 'trusted pointer up'],
    [metrics.pointerEvents?.wheel >= 1, 'trusted wheel'],
    [metrics.dragFrames?.sampled >= 10 && metrics.dragFrames?.medianMs > 0 && metrics.dragFrames.medianMs <= 17 &&
      Number.isFinite(metrics.dragFrames?.medianFps) && Number.isFinite(metrics.dragFrames?.maxMs) &&
      metrics.dragFrames.maxMs >= metrics.dragFrames.medianMs, 'animation frame timing'],
    [Number.isFinite(metrics.zoomEndpointErrorPx) && metrics.zoomEndpointErrorPx >= 0 &&
      metrics.zoomEndpointErrorPx < 0.1, 'scaled SVG endpoint within 0.10px'],
    [Number.isFinite(metrics.wheelAnchorErrorPx) && metrics.wheelAnchorErrorPx >= 0 &&
      metrics.wheelAnchorErrorPx < 0.1, 'wheel anchor within 0.10px'],
    [Array.isArray(metrics.importExport) && ['json', 'yaml'].every(format => metrics.importExport.includes(format)), 'JSON and YAML round trips'],
    [Array.isArray(metrics.tools) && ['agy', 'codex', 'deepseekHarness'].every(tool => metrics.tools.includes(tool)), 'three CLI tool choices'],
    [Array.isArray(metrics.templates) && metrics.templates.length === 4 &&
      ['requirements-review', 'nightly-ci', 'dual-review', 'idle-checkup'].every(id => metrics.templates.includes(id)), 'four built-in templates'],
    [Array.isArray(metrics.toggles) && ['cli-subagents', 'cli-continue', 'cli-experience'].every(id => metrics.toggles.includes(id)), 'node permission switches'],
    [metrics.handleLayer === 20 && Array.isArray(metrics.handleSides) &&
      ['top', 'bottom', 'left', 'right'].every(side => metrics.handleSides.includes(side)), 'top-layer endpoint sliding on four sides'],
    [metrics.magnet?.acceptedPx === 35 && metrics.magnet?.rejectedPx === 38, '36px magnetic radius'],
    [metrics.sameNodeAfterDrag === true, 'DOM identity after a drag'],
    [Number.isFinite(metrics.ifAreaRatio) && Math.abs(metrics.ifAreaRatio - 0.27) < 0.02, 'IF area ratio'],
    [Array.isArray(metrics.darkPills) && metrics.darkPills.length >= 2 &&
      metrics.darkPills.every(p => p.opacity === 1 && /^rgb\(\d+, \d+, \d+\)$/u.test(p.background)), 'opaque branch labels'],
    [metrics.grantRevocationSurvivesUndo === true, 'revoked authorization remains revoked after undo'],
    [metrics.independentTemplateCopy === true, 'new workflow from a saved template is independent and unsigned'],
    [Array.isArray(metrics.browserPlaybackPersisted) && metrics.browserPlaybackPersisted.length === 0, 'no browser playback storage'],
    [metrics.hostFilesInspected?.beforeClose >= 2 && metrics.hostFilesInspected?.afterClose >= 2, 'no live marker in host files before or after shutdown'],
  ]
  for (const [ok, label] of checks) if (!ok) failures.push('Missing browser measurement for ' + label)
  for (const name of expectedScreenshots) {
    if (!metrics.screenshots.includes(name)) failures.push('Screenshot was not listed by browser run: ' + name)
    try {
      const image = await readFile(rootFile(browserPath + '/' + name))
      if (image.length < 128 || !image.subarray(0, 8).equals(pngSignature) ||
          image.readUInt32BE(16) < 1000 || image.readUInt32BE(20) < 400) {
        failures.push('Invalid PNG screenshot: ' + name)
      }
    } catch { failures.push('Missing screenshot: ' + name) }
  }
  return 'artifacts_checked'
}

async function main() {
  const { values } = parseArgs({ options: {
    'require-browser': { type: 'boolean' },
    'require-track-b': { type: 'boolean' },
    'backend-log': { type: 'string' },
    'suite-log': { type: 'string' },
    'replay-log': { type: 'string' },
    'pressure-log': { type: 'string' },
    'require-complete-backend': { type: 'boolean' },
  } })
  const [ledger, matrix] = await Promise.all([text(ledgerPath), text(migrationPath)])
  rows(ledger, ids('P3-E', 32))
  rows(ledger, ids('P3-D', 4))
  rows(matrix, ids('R', 13))
  const referenced = new Set(requiredLocal)
  for (const match of ledger.matchAll(/`((?:apps|packages|scripts|tests|protocol|\.github)\/[\w./-]+\.(?:ts|mjs|js|vue|yml|json))`/gu)) {
    referenced.add(match[1])
  }
  await Promise.all([...referenced].filter(path => !Object.hasOwn(anchors, path)).map(existing))
  await Promise.all(Object.entries(anchors).map(async ([path, tokens]) => {
    const source = await text(path)
    if (!source) return
    for (const token of tokens) if (!source.includes(token)) failures.push('Missing source anchor ' + path + ' #' + token)
  }))
  const browser = await verifyBrowser()
  const logs = {}
  for (const kind of ['backend','suite','replay','pressure']) {
    if (values[kind + '-log']) logs[kind] = await logEvidence(values[kind + '-log'],kind,matrix)
  }
  if (values['require-complete-backend'] && (!logs.backend || logs.backend.unavailableFiles ||
      logs.backend.counts.some(row => row.skipped))) failures.push('Full backend inventory is incomplete')
  if (values['require-browser'] && browser !== 'artifacts_checked') failures.push('Browser replay artifacts are required')
  const trackB = 'requires_independent_isolated_rehearsal'
  if (values['require-track-b']) failures.push('This local verifier cannot establish Track B acceptance. Attach independently signed R1–R13 evidence.')
  const sorted = [...new Set(failures)].sort()
  console.log(JSON.stringify({ checks: 'local_evidence_inventory', productAreas: 4, requirements: 32, rehearsalGates: 13,
    browser, logs, trackB, releaseAccepted: false, errors: sorted }, null, 2))
  if (sorted.length) process.exitCode = 1
}

try { await main() }
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
