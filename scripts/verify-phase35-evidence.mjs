import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { root, verifyBackend, verifyConsole } from './lib/build-support.mjs'
import { discoverBackendTests } from './lib/backend-test-suites.mjs'
import { gates, logName, statusFile, sha256 } from './phase35-gates.mjs'

process.chdir(root)
const read = file => fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
const json = file => JSON.parse(read(file))
const logs = {}
const records = {}
for (const name of gates) {
  assert.ok(fs.existsSync(statusFile(name)), 'Missing ' + name + '. Run node scripts/phase35-gates.mjs first.')
  const result = json(statusFile(name))
  assert.equal(result.name, name)
  assert.equal(result.log, logName(name))
  assert.equal(result.status, 0, name + ' failed')
  assert.ok(Number.isFinite(Date.parse(result.finished)))
  const bytes = fs.readFileSync(result.log)
  const digest = sha256(bytes)
  assert.equal(result.sha256, digest, 'Log digest mismatch for ' + name)
  const log = read(result.log)
  assert.ok(log.includes(' ' + name + '\n'), 'Missing npm invocation for ' + name)
  logs[name] = log
  records[name] = { status: result.status, finished: result.finished, sha256: digest }
}

function tap(name, minimum, permitted = []) {
  const text = logs[name].replace(/^ℹ /gmu, '# ')
  const count = key => Number(text.match(new RegExp('^# ' + key + ' (\\d+)$', 'mu'))?.[1])
  const tests = count('tests'), passed = count('pass'), skipped = count('skipped')
  assert.ok(tests >= minimum && passed > 0 && tests === passed + skipped, name)
  for (const key of ['fail','cancelled','todo']) assert.equal(count(key), 0, name)
  assert.doesNotMatch(text, /^not ok /mu)
  const reasons = [...text.matchAll(/^ok \d+ - (.+?) # SKIP.*$/gmu)].map(row => row[1])
  assert.equal(reasons.length, skipped)
  for (const item of reasons) assert.ok(permitted.includes(item), 'Unexpected skipped test in ' + name)
  return { tests, passed, skipped, reasons }
}
function vitest(name, minimum) {
  const log = logs[name]
  const count = key => {
    const match = log.match(new RegExp(key + ' +(\\d+) passed \\((\\d+)\\)'))
    assert.ok(match && match[1] === match[2], name)
    return Number(match[1])
  }
  const passed = count('Tests')
  assert.ok(passed >= minimum)
  return { files: count('Test Files'), passed }
}
const inventory = await discoverBackendTests(root)
for (const [name, pattern] of [
  ['test:phase35', /^tests\/(?:typescript\/)?(?:p35[A-Z]|businessTask)\w*\.test\.(js|ts)$/u],
  ['phase35:workspace', /^tests\/(?:typescript\/)?p35Workspace\w*\.test\.(js|ts)$/u]
]) {
  const count = inventory.filter(test => pattern.test(test.source)).length
  assert.ok(count && logs[name].includes('Selected ' + count + ' backend test files '), name)
}
const tests = {
  boundaries: tap('test:boundaries', 9),
  phase35: tap('test:phase35', 31),
  workspace: tap('phase35:workspace', 10),
  security: tap('test:platform-security', 242, [
    'validates a supplied real Redis RDB and keeps it quarantined',
    'rejects symlinks in the selected release path',
    'standalone Linux daemon enrolls from stdin and reconnects with stored identity'
  ]),
  console: vitest('console:test', 573),
  desktopUI: vitest('phase35:desktop', 34)
}
assert.match(logs['phase35:desktop'], /Desktop bundle verified: .*one Vue runtime/u)
assert.match(logs['jargon:check'], /No internal jargon found/u)
assert.match(logs['i18n:check'], /Checked \d+ bilingual message keys/u)
assert.match(logs['eval:v2'], /pass@3=1\s+pass\^3=1\s+veto=false/u)
assert.match(logs['eval:v2'], /Overall 8\/8 passed/u)
assert.match(logs['eval:v2'], /"mode":"offline"/u)
const mandatory = logs['eval:v2'].split('Mandatory checks\n')[1]?.split('pass@3')[0]
assert.equal(mandatory?.match(/^\w+\s+PASS /gmu)?.length, 7)
const isolated = JSON.parse(logs['standard-runtime-dependency-check'].match(/^\{"entry":"standaloneStandardHost".*$/mu)?.[0])
assert.equal(isolated.channelQq, 0)
assert.ok(isolated.isolated && isolated.isolatedCore.files >= 22 && isolated.isolatedCore.passed >= 85)
const operations = JSON.parse(logs['standard-runtime-dependency-check'].match(/^\{"standardOperations":.*$/mu)?.[0]).standardOperations
// The retired goal/reflection endpoints must stay absent from the standard host.
for (const item of ['jarvis.briefing.run','jarvis.reflections.run','jarvis.goals.run']) assert.ok(!operations.includes(item), item)
for (const item of ['plugins.list','plugins.invoke','jarvis.commitments.read','jarvis.commitments.reconcile','jarvis.memories.read',
  'automation.decision','tools.run','overview.read','stats.read','evaluations.list','nodes.action','projects.change',
  'workflows.children','workflows.draft','platform.pet.change','platform.policy.change',
  'business-tasks.submit','business-tasks.workflow.update','business-tasks.transition','platform.roles.change','platform.clients.change']) assert.ok(operations.includes(item), item)
const migration = JSON.parse(logs['phase35:migration-replay'].match(/^\{"ok":true,.*$/mu)?.[0])
assert.deepEqual(migration, { ok:true, dialect:'sqlite', versions:[30,31,32,33,34,35], legacyChecksums:4, archives:2, tables:74, offlinePlans:['postgres','mysql'] })

// Re-read the phase 3 suite inventory, SQLite and RESP evidence and browser artifacts.
const previous = JSON.parse(execFileSync(process.execPath, [
  'scripts/verify-phase3-evidence.mjs','--require-browser','--suite-log',logName('test:phase3'),
  ...(process.argv.includes('--legacy-replay')?['--replay-log','reports/phase35-legacy-replay.log']:[])
], { encoding:'utf8', env:{...process.env,SHILOH_BROWSER_EVIDENCE_DIR:'reports/phase35-phase3-browser'} }))
assert.deepEqual(previous.errors, [])
assert.equal(previous.browser, 'artifacts_checked')
const oldBrowser = json('reports/phase35-phase3-browser/workflow-interactions.json')
assert.deepEqual(JSON.parse(logs['test:phase3-browser'].match(/^\{"dialogs":.*$/mu)?.[0]),oldBrowser)
const priorInventory = JSON.parse(logs['phase3:evidence'].slice(logs['phase3:evidence'].indexOf('{')))
assert.deepEqual(priorInventory.errors, [])
assert.equal(priorInventory.browser, 'artifacts_checked')
assert.equal(previous.logs.suite.sha256, records['test:phase3'].sha256)
assert.deepEqual(previous.logs.suite.isolatedCore, isolated.isolatedCore)
const gallery = (process.env.SHILOH_BROWSER_EVIDENCE_DIR || 'docs/delivery/screenshots/phase35') + '/'
const browser = json(gallery + 'workflow-interactions.json')
assert.deepEqual(JSON.parse(logs['test:phase35-browser'].match(/^\{"viewport":.*$/mu)?.[0]), browser)
assert.deepEqual(browser.viewport, {width:1440, height:1000})
const check = browser.checks
for (const key of ['sidebar','workbenchDraft','commandDraft','crossLaneDrag','loopEdgePresent','runRebinding',
  'retainedRunDeepLink','uniquePluginPin']) assert.equal(check[key], true, key)
assert.deepEqual(check.permissionModes, ['review','fast','auto'])
assert.deepEqual(check.concurrentApprovalStatuses, [200,409])
assert.deepEqual(check.projectRepositories, ['frontend','backend'])
assert.equal(check.headerTool, 'deepseekHarness')
assert.equal(check.runChildCount, 2)
const names = ['permission-light.zh-CN.png','draft-light.zh-CN.png','swimlanes-light.zh-CN.png',
  'run-tree-dark.en-US.png','swimlanes-dark.en-US.png','projects-dark.en-US.png']
assert.deepEqual(browser.screenshots, names)
const screenshots = {}
for (const name of names) {
  const image = fs.readFileSync(gallery + name)
  assert.equal(image.subarray(0,8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(image.readUInt32BE(16), 1440)
  assert.ok(image.readUInt32BE(20) >= 1000 && image.length > 1024)
  screenshots[name] = sha256(image)
}

const docs = {}
for (const name of ['PHASE35-LEDGER.md','PHASE35-DELIVERY.md','MIGRATION-MATRIX.md']) {
  const file = 'docs/delivery/' + name
  const content = read(file)
  docs[name] = sha256(content)
  if (name === 'PHASE35-LEDGER.md') {
    for (const [prefix,n] of [['P3.5-',7],['P3.5-E',14]]) {
      for (let i=1; i<=n; i++) {
        const id = prefix+i
        assert.equal(content.split('\n').filter(line=>line.startsWith('| **'+id+'** ')).length, 1, id)
      }
    }
  }
  if (name === 'MIGRATION-MATRIX.md') assert.match(content, /v30 → v34/u)
}
const backend = await verifyBackend(undefined,{source:true})
const consoleBuild = await verifyConsole(undefined,{source:true})
const report = {
  scope: 'local', trackB: 'pending', nativeRust: 'pending', releaseAccepted: false,
  gates: records, tests, previous: previous.logs.suite, legacyReplay: previous.logs.replay, migration, isolated,
  evaluation: { mode:'offline', passed:8, mandatory:7, veto:false }, browser: check, screenshots, docs,
  manifests: {backend:sha256(JSON.stringify(backend.sources)),console:sha256(JSON.stringify(consoleBuild.sources))}
}
const output = JSON.stringify(report,null,2)+'\n'
fs.writeFileSync('reports/phase35-evidence.json', output)
if (process.argv.includes('--archive')) fs.writeFileSync('docs/delivery/PHASE35-EVIDENCE.json',output)
console.log(JSON.stringify({checked:gates.length, tests, migration, isolated, screenshots:names.length,
  trackB:report.trackB, nativeRust:report.nativeRust, releaseAccepted:false}, null, 2))
