import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import YAML from 'yaml'

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
test('Compose parses as a single unprivileged Hub, with persistent state, no host socket and only loopback publishing',()=>{
  const compose=YAML.parse(read('docker-compose.yml'))
  assert.deepEqual(Object.keys(compose.services),['hub'])
  const hub=compose.services.hub
  assert.equal(hub.user,'1000:1000')
  assert.equal(hub.read_only,true)
  assert.deepEqual(hub.cap_drop,['ALL'])
  assert.deepEqual(hub.ports,['127.0.0.1:${SHILOH_PORT:-8787}:8787'])
  assert.deepEqual(hub.volumes,['hub-data:/var/lib/shiloh'])
  assert.equal(hub.environment.SHILOH_SETUP_TICKET_FILE,'/var/lib/shiloh/setup-ticket.json')
  assert.equal(hub.network_mode,undefined)
  assert.equal(hub.privileged,undefined)
  assert.match(hub.healthcheck.test.join(' '),/127\.0\.0\.1:8787\/api\/auth\/state/)
})
test('Dockerfile has source and digest-verified release paths and an unprivileged final stage',()=>{
  const docker=read('Dockerfile').replaceAll('\r','')
  assert.match(docker,/AS source-build[\s\S]*npm run backend:build && npm run console:build/)
  assert.match(docker,/AS verified-build[\s\S]*sha256sum -c -[\s\S]*release\.mjs verify \/app/)
  assert.match(docker,/AS hub[\s\S]*USER node\nEXPOSE 8787\nENTRYPOINT/)
  for(const name of ['**/node_modules','**/.git','**/*.sqlite','**/setup-ticket.json','**/.env'])
    assert.ok(read('.dockerignore').split(/\r?\n/).includes(name))
  const result=spawnSync(process.execPath,['--check','scripts/container-hub.mjs'])
  assert.equal(result.status,0)
})
test('container and agent entries select the same standard launcher before the compatibility runtime',()=>{
  for (const entry of ['scripts/container-hub.mjs','scripts/start-agent.mjs']) {
    const source=read(entry)
    assert.match(source,/if \(await useStandardStartup\([\s\S]*?await startStandard\([\s\S]*?else\s*\{[\s\S]*?standaloneAgent\.js/u)
  }
  assert.match(read('scripts/start-standard.mjs'),/openStandardHost\(config,\s*\{hostMode:'standard'/u)
})
test('native workflow protects signing and checks generated wire and locked Rust dependencies across all targets',()=>{
  const workflow=YAML.parse(read('.github/workflows/desktop-release.yml'))
  const jobs=workflow.jobs
  assert.deepEqual(jobs.builds.strategy.matrix.include.map(row=>row.platform).sort(),
    ['linux-x86_64','macos-aarch64','macos-x86_64','windows-x86_64'])
  const cmds=jobs.builds.steps.map(row=>row.run).join('\n')
  const resolver = jobs['resolve-cargo-lock']
  assert.equal(jobs.builds.needs,'resolve-cargo-lock')
  assert.ok(resolver.steps.some(step=>step.run?.includes('cargo generate-lockfile')))
  for (const job of [jobs.builds,jobs['signed-release'],jobs['build-mac']]) {
    assert.ok(job.steps.some(step=>step.uses?.startsWith('actions/download-artifact@') && step.with.name==='desktop-cargo-lock'))
  }
  for(const text of ['cargo test --locked','cargo build --release --locked','generate-device-protocol.mjs --check','tauri build'])
    assert.ok(cmds.includes(text))
  assert.ok(jobs['signed-release'].if.includes('github.ref_protected'))
  assert.ok(workflow.on.pull_request.paths.includes('packages/console/src/shared-ui/**'))
  assert.ok(workflow.on.pull_request.paths.includes('protocol/v2/**'))
})
