// Rebuild an offline evidence record from the bundle, local release and original command outputs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { verifyRelease } from '../../scripts/release.mjs'

const base = 'd2227a538f5185075d7354636c10b716dc8df396'
const milestone = 'f705431c7f91bf9b0a68c2b66f4e3ba3abf545d0'
const inventory = '33eeabfae6007896291d8273d18ce09f724f5f45'
const branch = 'feat/shiloh-platform-phase2'
const matrixPath = 'docs/delivery/MIGRATION-MATRIX.md'
const migration = 'npm.cmd --prefix packages/console run test -- --reporter=json --outputFile=../../.build-p2/console-cases.json'
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const text = file => readFileSync(file,'utf8').replace(/^\uFEFF/u,'').replace(/\r\n/g,'\n')
const json = file => JSON.parse(text(file))
const seq = (prefix,n) => Array.from({length:n},(_,i)=>prefix+(i+1))
const gitAt = cwd => (...args) => execFileSync('git',['--no-optional-locks','-C',cwd,...args],
  {encoding:'utf8',maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']}).trim()

function restore(bundle, folder, head) {
  const restored = mkdtempSync(join(folder,'restore-'))
  const git = gitAt(restored)
  git('init','--bare','--initial-branch=main')
  // An empty bare repository also rejects bundles depending on absent prerequisites.
  git('bundle','verify',bundle)
  const expected = [base+' refs/heads/main', milestone+' refs/heads/feat/shiloh-platform-r0-r9', head+' refs/heads/'+branch]
  assert.deepEqual(git('bundle','list-heads',bundle).split(/\r?\n/u).sort(),expected.sort())
  git('bundle','unbundle',bundle)
  for (const pair of expected) {
    const [commit,ref] = pair.split(' ')
    git('update-ref',ref,commit)
  }
  git('fsck','--full','--strict')
  assert.equal(git('remote'),'')
  for (const [a,b] of [[base,milestone],[milestone,inventory],[inventory,head]]) git('merge-base','--is-ancestor',a,b)
  git('diff','--check',base,head)
  git('diff','--exit-code',milestone,head,'--','packages/console/package*.json','clients/desktop-tauri/ui/package*.json','protocol/v1')
  const commits = git('log','--reverse','--format=%H %s',milestone+'..'+head).split(/\r?\n/u)
  const stages = new Set()
  let runtime, tests
  for (const line of commits) {
    const [id,stage] = line.split(' ')
    stages.add(stage)
    git('diff','--check',id+'^',id)
    const paths = git('diff','--name-only',id+'^',id).split(/\r?\n/u)
    if (paths.some(p=>!p.startsWith('docs/delivery/'))) tests=id
    if (paths.some(p=>!/^docs\/|^tests\/|\.test\.[jt]s$/u.test(p))) {
      assert.ok(paths.includes('docs/SECURITY_BASELINE.md'), 'Missing security entry for '+id)
      runtime=id
    }
  }
  for (const stage of seq('P2-',6)) assert.ok(stages.has(stage),stage)
  assert.ok(runtime && tests)
  return {git, restored, commits, runtime, tests}
}

function inspectIndex(git, head, gates, cases) {
  const file = name => git('show',head+':'+name)
  const tree = new Set(git('ls-tree','-r','--name-only',head).split(/\r?\n/u))
  const previous = [...file('docs/delivery/ACCEPTANCE.md').matchAll(/^\| (D\d+|R0|E\d+) \|/gmu)].map(m=>m[1])
  assert.deepEqual(previous,[...seq('D',22),'R0',...seq('E',32)])
  const ledger = file('docs/delivery/PHASE2-LEDGER.md')
  const rows = [...ledger.matchAll(/^\| (P2-[DE]\d+) \| [^|]+ \| ([^|]+) \| ([^|]+) \|$/gmu)]
  const current = rows.map(row=>row[1])
  assert.deepEqual(current,[...seq('P2-D',8),...seq('P2-E',18)])
  const referenced = new Set()
  for (const [,id,files,names] of rows) {
    const paths = [...files.matchAll(/\x60([^\x60]+)\x60/gu)].map(m=>m[1])
    assert.ok(paths.length && paths.every(p=>tree.has(p)),id+' source paths')
    for (const name of names.split(', ')) {
      assert.ok(Object.hasOwn(gates,name),id+' gate '+name)
      referenced.add(name)
    }
  }
  assert.deepEqual([...referenced].sort(),Object.keys(gates).sort())
  assert.match(file('docs/delivery/PHASE2-EXTERNAL.md'),/PENDING_EXTERNAL_ENV/u)
  for (const p of tree) assert.doesNotMatch(p,/^packages\/console\/src\/.*(?:LegacyAppShell|jarvisPhase\w*Api)\./iu)
  const matrix = file(matrixPath)
  const ops = rev => [...git('show',rev+':packages/core/contracts/agentConsole.ts')
    .matchAll(/\['(GET|POST|PUT|DELETE|PATCH)', '([^']+)', '([^']+)'/gu)]
    .map(([,method,path,id])=>'|'+id+'|'+method+' '+path+'|')
  const old = ops(milestone), all = ops(head)
  assert.equal(new Set(old).size,146)
  assert.equal(new Set(all).size,157)
  for (const operation of old) assert.ok(all.includes(operation),operation)
  const entries = matrix.split(/\r?\n/u).filter(line=>/^\|[^|]+\|(?:GET|POST|PUT|DELETE|PATCH) /u.test(line))
  assert.equal(entries.length,all.length)
  for (const operation of all) {
    const row = entries.find(s=>s.startsWith(operation))
    assert.ok(row && /^[^|]+\|\/[a-z]+\|$/u.test(row.slice(operation.length)),operation)
  }

  const listed = s => s.split(/\r?\n/u).filter(l=>/^\|\d+\|/u.test(l))
  const frozen = listed(git('show',inventory+':'+matrixPath)).map(line=>line
    .replace('jarvisPhase5Api.','preferencesApi.').replace('jarvisPhase6bApi.test.ts','deviceControlApi.test.ts')
    .replace('jarvisPhase9Api.ts','goalsApi.ts'))
  assert.equal(frozen.length,537)
  assert.deepEqual(listed(matrix),frozen)
  assert.ok(cases.success && cases.numFailedTests===0 && cases.numPassedTests===cases.numTotalTests)
  const passed = new Set()
  for (const suite of cases.testResults) {
    const name = suite.name.replaceAll('\\','/').split('/packages/console/src/').at(-1)
    assert.ok(tree.has('packages/console/src/'+name),name)
    for (const test of suite.assertionResults) {
      assert.equal(test.status,'passed')
      passed.add(name+'|'+test.fullName.trim())
    }
  }
  assert.equal(passed.size,cases.numTotalTests)
  for (const [i,line] of frozen.entries()) {
    const [,n,route,name,title] = line.split('|')
    assert.equal(Number(n),i+1)
    assert.ok(tree.has('packages/console/src/domains'+route+'/index.vue'),route)
    assert.ok(passed.delete(name+'|'+title.trim()),line)
  }
  const versions = [...file('packages/core/storage-sqlite/storage/infrastructure/sqliteMigrations.ts')
    .matchAll(/version:\s*(\d+),/gu)].map(m=>Number(m[1])).filter(v=>v>20)
  assert.deepEqual(versions,[21,22,23,24,25,26])
  const recovery = file('tests/r0Recovery.test.js').match(/for \(const version of (\[[\d, ]+\])\)/u)
  assert.ok(recovery && versions.every(v=>JSON.parse(recovery[1]).includes(v)))
  assert.ok(file('scripts/core-recovery.mjs').includes('versions.length <= '+versions.at(-1)))
  return {previous,current,operations:all.length,legacyOperations:old.length,legacyCases:frozen.length,
    additionalCases:passed.size,recoveryVersions:versions}
}

function stats(output, prefix, count) {
  const results = []
  for (const row of output.split('\n')) {
    if (!row.startsWith(prefix+' ')) continue
    const m = row.match(/^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)$/u)
    if (!m) continue
    if (m[1]==='tests') results.push({})
    const suite = results.at(-1)
    assert.ok(suite && !Object.hasOwn(suite,m[1]),row)
    suite[m[1]]=Number(m[2])
  }
  assert.equal(results.length,count)
  for (const group of results) {
    assert.ok(group.pass>0 && group.tests===group.pass+group.skipped)
    assert.equal(group.fail+group.cancelled+group.todo,0)
  }
  return results
}
function vitest(log) {
  const result = {}
  for (const [,key,pass,total] of log.matchAll(/^\s*(Test Files|Tests)\s+(\d+) passed \((\d+)\)/gmu)) {
    assert.ok(Number(pass)>0 && pass===total)
    result[key==='Tests'?'tests':'files']=Number(pass)
  }
  assert.ok(result.files && result.tests)
  return result
}
const minimum = {security:242, r5Ext:27, r7bExt:43, phase2:29, boundaries:8, fixture:16}
function inspectLogs(logs, cases, smoke, head) {
  const phase = logs.phase
  const selection = phase.match(/Windows phase: (\d+) declared environment-dependent files unavailable, (\d+) portable files required/u)
  assert.ok(selection)
  const files = [...phase.matchAll(/^Selected (\d+) backend test files .* from (?:portable|all)$/gmu)].map(m=>Number(m[1]))
  assert.deepEqual(files,[Number(selection[2]),4])
  assert.ok(files[0]>=661)
  const [portable,browser] = stats(phase,'#',2)
  assert.ok(portable.tests>=6282 && browser.tests>=63 && browser.skipped===0)
  const console = vitest(phase)
  assert.equal(console.tests,cases.numPassedTests)
  assert.equal(console.files,cases.testResults.length)
  assert.ok(console.tests>=560)
  for (const name of ['public copy rejects risk enums', 'public copy accepts ordinary words', 'the static copy gate rejects rendered']) {
    assert.ok(phase.split('\n').some(s=>s.startsWith('ok ') && s.includes(name) && !s.includes('# SKIP')),name)
  }
  assert.ok(cases.testResults.some(suite=>suite.assertionResults.some(test=>
    test.fullName.includes('translates plugin tabs, details and risk badges') && test.status==='passed')))
  assert.match(phase,/pass@3=1\s+pass\^3=1\s+veto=false/u)
  const suites = {phase:{portable,browser,console,files,unavailableFiles:Number(selection[1])}}
  for (const [key,n] of Object.entries(minimum)) {
    const direct = key==='boundaries' || key==='fixture'
    const [group] = stats(logs[key],direct?'ℹ':'#',1)
    assert.ok(group.tests>=n,key)
    if (direct) assert.equal(group.skipped,0,key)
    suites[key]=group
  }
  const skips = {}
  for (const name of ['phase','security','r5Ext','r7bExt','phase2']) {
    const skipped = logs[name].split('\n').filter(line=>/^\s*ok \d+ - .*# SKIP/u.test(line))
    assert.equal(skipped.length,name==='phase'?portable.skipped:suites[name].skipped,name)
    for (const line of skipped) {
      assert.match(line,/total[- ](?:process )?memory|symlink|index-link|Redis RDB|standalone Linux daemon/iu)
      if (name==='phase2') assert.match(line,/Redis RDB/u)
    }
    skips[name]=skipped
  }
  for (const evidence of ['recovers a clean directory','two independently signed checks','container setup ticket',
    'offline remote CLI leases','real subject erasure transaction','concurrent idle claimants','Windows PowerShell installer',
    'Git Bash installer','all background destinations','experience rejects forged query scopes']) {
    assert.ok(logs.phase2.split('\n').some(s=>s.startsWith('ok ') && s.includes(evidence) && !s.includes('# SKIP')),evidence)
  }
  assert.match(logs.boundaries,/Backend source boundaries passed/u)
  assert.match(logs.protocol,/generate-device-protocol\.mjs --check/u)
  const languages = logs.i18n.match(/Checked (\d+) bilingual message keys in (\d+) dictionaries/u)
  assert.ok(languages && Number(languages[1])>=502 && Number(languages[2])>=11)
  assert.match(logs.jargon,/No internal jargon found in checked public copy/u)
  const desktop = vitest(logs.desktoptest)
  assert.ok(desktop.tests>=26)
  assert.match(logs.desktopcheck,/vue-tsc --noEmit/u)
  assert.match(logs.desktopbuild,/built in /u)
  assert.match(logs.desktopartifacts,/Desktop bundle verified: \d+ JS chunks, one Vue runtime/u)
  assert.deepEqual(logs.desktopsmoke.trim().split('\n'),['passed 360 450 dark','passed 430 620 light','passed 780 800 dark'])
  assert.match(logs.hub,/Passed authenticated Hub .* at three widths/u)
  const dom = JSON.parse(logs.domfinal.trim().split('\n').at(-1))
  assert.deepEqual([dom.checks,dom.dialogs,dom.errors,dom.empty,dom.errorState,dom.errorStatus,dom.unknownQuota],
    [96,24,[],true,true,503,true])
  assert.deepEqual(dom.livePrivacy,{mode:'production-page-browser-fixture',displayed:true,stopped:true,persisted:[]})
  assert.deepEqual([dom.scannerControls,dom.pluginViews,dom.pluginTabs],[6,12,72])
  assert.deepEqual(Object.keys(dom.pluginScreenshots).sort(),['plugins.en-US.png','plugins.png'])
  let total=0
  for (const width of [1440,768,320]) for (const lang of ['zh-CN','en-US']) for (const theme of ['light','dark']) {
    assert.ok(logs.domfinal.includes('Plugin inventory '+[width,lang,theme,'plugins'].join('-')+' and all six tabs passed'))
    total+=8
    assert.ok(logs.domfinal.includes(['DOM',width,lang,theme,total].join(' ')))
  }
  assert.ok(smoke.checks.length>=317 && smoke.checks.every(check=>check.ok))
  for (const k of ['failures','browserErrors','missingApis','externalRequests']) assert.deepEqual(smoke[k],[],k)
  const logged = JSON.parse(logs.smoke.slice(logs.smoke.indexOf('{\n  "checks"')))
  assert.equal(logged.checks,smoke.checks.length)
  assert.match(logs.release,/^Release verified$/mu)
  assert.ok(logs.pack.trim().replaceAll('\\','/').endsWith('/.release/'+head))
  assert.match(logs.evaluation,/pass@3=1\s+pass\^3=1\s+veto=false/u)
  assert.ok(logs.evaluation.includes(head))
  return {suites,skips,desktop,dom,compatibilityChecks:logged.checks,keys:Number(languages[1]),dictionaries:Number(languages[2])}
}

function inspectScores(report,head) {
  assert.deepEqual([report.provenance.codeCommit,report.k,report['pass@k'],report['pass^k'],report.vetoed],
    [head,3,1,1,false])
  const ids = {}
  for (const [name,size] of [['scenarios',8],['must_pass',7]]) {
    const group=report[name]
    assert.equal(group.length,size)
    ids[name]=group.map(item=>item.id)
    assert.equal(new Set(ids[name]).size,size)
    for (const check of group) {
      assert.ok(check.passed && check.attempts.length===3 && check.attempts.every(a=>a.passed),check.id)
    }
  }
  return {k:report.k,passAt:report['pass@k'],passAll:report['pass^k'],...ids}
}

export async function verifyPhase2(args) {
  const [bundleName,directory,mode] = args
  assert.ok(bundleName && directory && args.length<=3 && (!mode || mode==='--record'),
    'Usage: node docs/delivery/verify-evidence.mjs --phase2 BUNDLE LOG_DIRECTORY [--record]')
  const folder = resolve(directory)
  const bundle = resolve(bundleName)
  const local = gitAt(process.cwd())
  const head = local('rev-parse','HEAD')
  assert.equal(local('status','--porcelain'),'','Verify a clean checkout')
  const recordPath = join(folder,'shiloh-phase2-verification.json')
  const previous = mode==='--record'?undefined:json(recordPath)
  const checksum = hash(bundle)
  if (previous) {
    assert.equal(previous.head,head)
    assert.equal(previous.bundle.sha256,checksum)
  }
  const {git,restored,commits,runtime,tests} = restore(bundle,folder,head)
  const commands = JSON.parse(git('show',head+':docs/delivery/phase2-gates.json'))
  assert.equal(Object.keys(commands).length,21)
  const logs = {}, runs = {}, evidence = {}
  function read(name) {
    const path = join(folder,name)
    evidence[name]=hash(path)
    return text(path)
  }
  const cases = JSON.parse(read('console-cases.json'))
  const coverage = inspectIndex(git,head,commands,cases)
  const committedAt = Number(git('show','-s','--format=%ct',head))*1000
  for (const [name,command] of Object.entries({...commands,migration})) {
    assert.match(name,/^[a-zA-Z0-9]+$/u)
    const run = JSON.parse(read(name+'.result'))
    assert.equal(run.command,command,name)
    assert.equal(run.exit,0,name)
    assert.equal(run.commit,head,name+' must be recorded at the delivery commit')
    assert.ok(Date.parse(run.start)>=committedAt && Date.parse(run.end)>=Date.parse(run.start),
      'Invalid or stale run interval for '+name)
    const output = read(name+'.txt')
    assert.ok(output.trim(),name)
    runs[name]=run
    logs[name]=output.replace(/\x1b\[[0-9;]*m/gu,'')
  }
  const checks = inspectLogs(logs,cases,JSON.parse(read('smoke/report.json')),head)
  for (const [name,sha256] of Object.entries(checks.dom.pluginScreenshots)) {
    const key='dom/'+name
    evidence[key]=hash(join(folder,key))
    assert.equal(evidence[key],sha256,'Plugin screenshot differs from the browser run: '+name)
  }
  const scores = inspectScores(JSON.parse(read('evaluation.json')),head)
  const releaseDir = resolve('.release',head)
  const manifest = await verifyRelease(releaseDir)
  assert.equal(manifest.commit,head)
  assert.ok(!Object.hasOwn(manifest,'workingTree'))
  const release = {files:Object.keys(manifest.files).length,sha256:hash(join(releaseDir,'release-manifest.json'))}
  const record = {schema:1,base,milestone,branch,head,runtime,tests,commits,
    bundle:{size:statSync(bundle).size,sha256:checksum},coverage,runs,checks,scores,release,evidence,
    external:{docker:'PENDING_EXTERNAL_ENV',nativeDesktop:'PENDING_EXTERNAL_ENV',subscriptionCli:'PENDING_EXTERNAL_ENV'}}
  assert.equal(local('rev-parse','HEAD'),head)
  if (mode==='--record') writeFileSync(recordPath,JSON.stringify(record,null,2)+'\n',{flag:'wx'})
  else assert.deepEqual(record,previous,'Evidence or logs differ from the original record')
  console.log(JSON.stringify({head,commits:commits.length,gates:Object.keys(commands).length,
    coverage:coverage.previous.length+coverage.current.length,operations:coverage.operations,
    legacyCases:coverage.legacyCases,additionalCases:coverage.additionalCases,
    release,sha256:checksum,recordSha256:hash(recordPath),restored}))
}
