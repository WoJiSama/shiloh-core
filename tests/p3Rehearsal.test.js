import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parse } from 'yaml'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const read = name => readFile(new URL('../deploy/rehearsal-phase3/' + name, import.meta.url), 'utf8')

test('remote synthetic import requires explicit private empty databases and a loopback endpoint', async () => {
  const script = fileURLToPath(new URL('../scripts/phase3-migration-replay.mjs',import.meta.url))
  const workflow = parse(await readFile(new URL('../.github/workflows/verify.yml',import.meta.url),'utf8'))
  const steps = workflow.jobs['phase3-services'].steps.filter(s=>s.run?.includes('phase3-migration-replay.mjs --service'))
  assert.equal(steps.length,2)
  for (const step of steps) {
    assert.equal(new URL(step.env.DATABASE_URL).pathname,'/shiloh_phase3_contract_import')
    assert.match(step.run,/shiloh_phase3_contract_restore/u)
  }
  for (const url of ['mysql://127.0.0.1/shiloh_phase3_migration','postgres://admin:sensitive@example.invalid/shiloh_phase3_contract_import',
    'postgres://127.0.0.1/shiloh_phase3_contract_import?host=example.invalid']) {
    const result = spawnSync(process.execPath,[script,'--service'],{encoding:'utf8',env:{...process.env,DATABASE_URL:url,SQL_DSN:''}})
    assert.equal(result.status,1)
    assert.match(result.stderr,/dedicated loopback import/u)
    assert(!result.stderr.includes('sensitive'))
  }
})

test('rehearsal compose keeps the official entrypoint arguments and dedicated loopback ports', async () => {
  const compose = parse(await read('compose.yaml'))
  const expected = {
    postgres: ['postgres:16', '35432:5432', 'postgres'],
    mysql: ['mysql:8.4', '33306:3306', '--innodb-buffer-pool-size=384M'],
    redis: ['redis:7', '36379:6379', 'redis-server'],
  }
  assert.equal(compose.name, 'shiloh-phase3-rehearsal')
  assert.deepEqual(Object.keys(compose.services).sort(), Object.keys(expected).sort())
  for (const [name, [image, port, first]] of Object.entries(expected)) {
    const service = compose.services[name]
    assert.equal(service.image, image)
    assert.deepEqual(service.ports, ['127.0.0.1:' + port])
    assert.deepEqual(service.networks, ['isolated'])
    assert.equal(service.privileged, undefined)
    assert.equal(service.network_mode, undefined)
    for (const volume of service.volumes ?? []) assert(volume.startsWith('./state/' + name + ':/var/lib/'))
    assert.deepEqual(service.entrypoint.slice(0, 2), ['/bin/sh', '-ec'])
    assert.deepEqual(service.entrypoint.slice(3), ['rehearsal'])
    assert.equal(service.command[0], first)
    assert.doesNotMatch(service.entrypoint[2], /\bshift\b/)
    assert.match(service.entrypoint[2], /exec docker-entrypoint\.sh "\$\$@"\s*$/)
    assert.match(service.entrypoint[2], /chmod 0755 \/run\/rehearsal/)
    for (const secret of service.secrets) assert(compose.secrets[secret]?.file.startsWith('./'))
  }
  assert.match(await read('postgres-init.sql'), /CREATE DATABASE shiloh_phase3_migration OWNER rehearsal/)
})

test('offline rehearsal separates snapshot import from service contracts and strips inherited staff permissions', async () => {
  const shell = await read('rehearsal.sh')
  const runner = await read('run.sh')
  for (const body of [shell, runner]) {
    assert(!body.includes('\r'))
    assert.match(body, /^set -euo pipefail$/m)
    assert.doesNotMatch(body, /\b(?:prune|down|ssh|scp|push)\b/)
  }
  for (const name of ['DATABASE_URL', 'LOG_DATABASE_URL', 'SHILOH_HOST_CLI_CONFIG', 'SHILOH_WORKFLOW_DEVICES_CONFIG',
    'SHILOH_WORKFLOW_GITHUB', 'SHILOH_CHANNEL_NODES', 'NODE_OPTIONS', 'REDIS_URL', 'PGHOSTADDR']) {
    assert(shell.split('\n').some(line => line.startsWith('unset ') && line.split(' ').includes(name)))
  }
  assert.match(shell, /--no-build --pull never --wait/)
  assert.match(shell, /--offline --rehearsal --re-seal/)
  assert.match(shell, /--import "\$root\/loopback-only\.mjs"/)
  assert.match(shell, /35432\/shiloh_phase3_migration/)
  assert.match(shell, /35432\/shiloh_p3/)
  assert.match(runner, /step contract pg[\s\S]*step stop\s+step start mysql[\s\S]*step stop\s+step start pg/)
  assert.match(runner, /step migrate-pg dry-run[\s\S]*unresolvedCount !== 0[\s\S]*== --apply[\s\S]*step migrate-pg apply[\s\S]*step migrate-pg verify/)
})
