import assert from 'node:assert/strict'
import processes from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'

// No vendor executables or credentials are required. Only the child-process
// boundary is replaced. The registry still checks identity, policy, deadlines,
// stdin, and the output of a real pipe before returning a receipt.
const responder = String.raw`
  const input = []
  process.stdin.on('data', chunk => input.push(chunk))
  process.stdin.on('end', () => {
    const task = Buffer.concat(input).toString('utf8')
    const good = JSON.stringify({ type: 'result', status: 'success', result: task, session_id: 'thread-1' })
    if (task === 'broken') return process.stdout.end('{"type":"result"')
    if (task === 'duplicate') return process.stdout.end(good + '\n' + good + '\n')
    if (task === 'unsupported') return process.stdout.end('{"type":"event"}')
    if (task === 'missing') return process.stdout.end('{"type":"result","status":"success"}')
    if (task === 'drift') return process.stdout.end('{"type":"result","status":"success","result":"private","session_id":"invalid id"}')
    if (task === 'failure') return process.stdout.end(JSON.stringify({type:'result', status:'error', result:'private'}))
    if (task === 'bad-exit') process.exitCode = 3
    const bytes = Buffer.from(good)
    const split = Math.max(1, bytes.indexOf(Buffer.from('文')) + 1)
    process.stdout.write(bytes.subarray(0, split))
    setTimeout(() => process.stdout.end(bytes.subarray(split)), 5)
  })
`

test('native headless protocol with a local stdio fixture (not vendor admission)', { timeout: 30000 }, async t => {
  const root = realpathSync.native(mkdtempSync(path.join(process.env.SHILOH_TEST_PRIVATE_ROOT || process.cwd(), '.build-p3-native-')))
  const version = 'local-fixture-1'
  const hash = createHash('sha256').update(version).digest('hex')
  const executable = adapter => path.join(root, adapter + (process.platform === 'win32' ? '.exe' : ''))
  for (const adapter of ['agy', 'dsh']) writeFileSync(executable(adapter), version)
  const spawn = processes.spawn
  const execFile = processes.execFile
  const children = new Map()
  const launches = []
  let help = '--profile headless acp --headless --prompt --output-format json'
  let idle = true
  const observed = []
  const finals = []
  t.after(() => {
    t.mock.restoreAll()
    processes.execFile = execFile
    syncBuiltinESMExports()
    for (const child of children.values()) child.kill()
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  // A proxy around execFile would keep its custom promisifier bound to the original.
  processes.execFile = (file, args, opts, done) => {
    assert.ok([executable('dsh'), executable('agy')].includes(file))
    assert.equal(opts.shell, false)
    done(null, { stdout: args[0] === '--version' ? version : help })
  }
  t.mock.method(processes, 'spawn', (file, args, opts) => {
    if (path.basename(file) === 'taskkill.exe') {
      const child = children.get(Number(args[1]))
      assert.ok(child)
      child.kill()
      return child
    }
    const adapter = path.parse(file).name
    assert.equal(file, executable(adapter))
    assert.equal(opts.shell, false)
    assert.equal(opts.cwd, root)
    assert.equal(opts.env.DATABASE_URL, undefined)
    assert.deepEqual(args, adapter === 'dsh' ? ['--profile', 'headless'] : ['--headless', '--output-format', 'json', '--prompt', '-'])
    launches.push(adapter)
    const child = spawn(process.execPath, ['-e', responder], opts)
    children.set(child.pid, child)
    child.once('close', () => children.delete(child.pid))
    return child
  })
  syncBuiltinESMExports()
  const { createHostCliAdapterRegistry } = await import('../dist/backend/modules/jobs/hostCliAdapterRegistry.js')
  const registry = createHostCliAdapterRegistry()
  t.after(() => registry.close())
  function request(adapter, prompt) {
    return {
      adapter, prompt, mode: 'read_only', workspaceRoot: root, expiresAt: Date.now() + 10000,
      profile: { executable: executable(adapter), version, sha256: hash, authorize: () => true,
        restrictedMode: 'read_only', nativeSubagents: false, dshProfile: 'headless', agyIdle: () => idle },
      modelEgress: true, signal: new AbortController().signal,
      allowLiveText: () => true, onLive: text => observed.push(text), onFinal: text => finals.push(text),
    }
  }
  await t.test('dsh accepts exactly one verified result and preserves UTF-8 task bytes', async () => {
    const prompt = '  文档\nsecond line\r\n'
    const result = await registry.run(request('dsh', prompt))
    assert.equal(result.status, 'succeeded', result.reason)
    assert.equal(result.sessionId, 'thread-1')
    assert.deepEqual(finals.splice(0), [prompt])
    assert.deepEqual(observed, []) // CR is withheld from the terminal stream.
  })
  await t.test('bad framing, duplicate results, nonzero exits and errors never report success', async () => {
    for (const prompt of ['broken', 'duplicate', 'unsupported', 'missing', 'drift', 'bad-exit', 'failure']) {
      const result = await registry.run(request('dsh', prompt))
      assert.equal(result.status, prompt === 'failure' ? 'failed' : 'unknown')
      assert.equal(result.notStarted, undefined)
    }
    assert.equal((await registry.run(request('dsh', 'api_key: synthetic'))).status, 'succeeded')
    assert.deepEqual(finals, [])
    assert.deepEqual(observed, [])
  })
  await t.test('agy serializes callers and will not replace an active desktop process', async () => {
    idle = false
    assert.equal((await registry.run(request('agy', 'desktop'))).notStarted, true)
    idle = true
    const pending = registry.run(request('agy', 'review'))
    assert.equal((await registry.run(request('agy', 'second'))).reason, 'agy_slot_unavailable')
    assert.equal((await pending).status, 'succeeded')
    assert.deepEqual(launches.filter(name => name === 'agy'), ['agy'])
    assert.deepEqual(observed, ['review'])
  })
  await t.test('an incomplete help contract blocks both adapters before any task launch', async () => {
    const before = launches.length
    help = '--help'
    for (const adapter of ['agy', 'dsh']) {
      const result = await registry.run(request(adapter, 'no'))
      assert.equal(result.notStarted, true)
      assert.equal(result.reason, 'native_' + adapter + '_contract_unverified')
    }
    assert.equal(launches.length, before)
  })
})
