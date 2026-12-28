import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { KernelStreamEvent, KernelTurnInput, KernelTurnTrace } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createPcDesktopNode } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { parseGatewayFrame } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createJarvisBuiltinTools } from '../../apps/server/modules/kernel/infrastructure/jarvisBuiltinTools.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const ownerUserId = 'fixture-owner'
const agentId = 'fixture-agent'
const scope = { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: 'web:fixture' } as const
const call = (name: string, args: Record<string, unknown>, device = 'pc-a') => ({
  name: name.startsWith('pc_') ? buildDeviceKernelToolName(device, name) : name, args,
})
type Invocation = Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>

async function setup(t: TestContext) {
  let at = 1_800_000_000_000
  const now = () => at
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-remote-ops-')))
  const storage = createSqliteUnifiedStorage({ filename: path.join(root, 'hub.sqlite'), now: at })
  const store = storage.remoteOps!
  const gateway = createDeviceNodeGateway({ now, remoteOps: store })
  const actions: string[] = []
  const frames: Invocation[] = []
  async function connect(deviceId: string) {
    const device = { deviceId, name: 'Fixture ' + deviceId, ownerUserId,
      platform: process.platform === 'win32' ? 'windows_pc' as const : 'macos_pc' as const }
    const { token } = gateway.issuePairingTicket(device)
    const connector = createLoopbackDeviceConnector(gateway, deviceId)
    const node = createPcDesktopNode({
      ...device, token, now, stateDir: path.join(root, deviceId),
      connectTransport: handlers => connector({
        ...handlers,
        onFrame(frame) {
          if (frame.type === 'invoke_tool') frames.push(frame)
          handlers.onFrame(frame)
        },
      }),
      launchApp(app) { actions.push(deviceId + '/' + app) },
      runShell(command) {
        actions.push(deviceId + '/' + command)
        return { exitCode: 0, stdout: 'fixture', stderr: '', truncated: false }
      },
      lockScreen() { actions.push('unexpected lock') },
    })
    assert.ok(await node.connect())
    return node
  }
  const a = await connect('pc-a')
  const b = await connect('pc-b')
  t.after(async () => {
    a.disconnect()
    b.disconnect()
    await storage.close()
    await rm(root, { recursive: true, force: true })
  })
  const traces: KernelTurnTrace[] = []
  const offered: string[][] = []
  const rounds: ReturnType<typeof call>[][] = []
  const builtins = createJarvisBuiltinTools({ storage, agentId, ownerUserId, deviceGateway: gateway, now })
  const kernel = createAgentKernel({
    storage, defaultModel: 'fixture', baseSystemPrompt: 'Test', now,
    onTurnTrace(trace) { traces.push(trace) },
    // Deliberately return both PCs so Kernel filtering is also tested independently of the runtime.
    toolResolver: () => [...builtins, ...gateway.projectKernelTools({ ownerUserId })],
    modelProvider: {
      async *streamCompletion(request) {
        offered.push(request.tools?.map(tool => tool.function.name) ?? [])
        const batch = rounds.shift() ?? []
        for (const [index, item] of batch.entries()) {
          yield { type: 'tool_call_delta', index, id: 'call-' + index, name: item.name, argumentsDelta: JSON.stringify(item.args) }
        }
        if (!batch.length) yield { type: 'text_delta', delta: 'Fixture reply' }
        yield { type: 'done', finishReason: batch.length ? 'tool_calls' : 'stop' }
      },
    },
  })
  let id = 0
  async function run(batch: ReturnType<typeof call>[], overrides: Partial<KernelTurnInput> = {}) {
    rounds.push(batch)
    const events: KernelStreamEvent[] = []
    const result = await kernel.runTurn({
      turnId: 'turn-' + ++id, platform: 'web', scope, senderId: ownerUserId, senderName: 'Owner',
      directlyAddressed: true, occurredAt: now(), text: '执行这一步', ...overrides,
    }, event => events.push(event))
    assert.equal(result.errorMessage, undefined)
    return { ...result, outputs: events.filter(event => event.type === 'tool_call_result') }
  }
  const approve = (commitmentId: string, resumeTurn = false) =>
    kernel.approvePendingAction(commitmentId, { approvedBy: 'authenticated-console', resumeTurn })
  const request = call('jarvis_request_task_lease', {
    deviceId: 'pc-a', workingDir: root, allowedToolKinds: ['pc_write_file', 'pc_run_shell', 'pc_launch_app', 'pc_job_start'],
    constraints: ['先别提交'],
  })
  return { root, gateway, a, b, store, run, approve, request, frames, traces, actions, offered, rounds, now,
    advance(ms: number) { at += ms } }
}

test('owner approval gates app, file and shell without any legacy configuration', async t => {
  const { run, root, actions, frames, approve } = await setup(t)
  const file = path.join(root, 'note.txt')
  const pending = await run([call('pc_launch_app', { appName: 'ToDesk' }),
    call('pc_write_file', { path: file, content: 'fixture body' }), call('pc_run_shell', { command: 'echo ok', cwd: root })])
  assert.equal(pending.pendingApprovals.length, 3)
  assert.equal(frames.length, 0)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  for (const [index, entry] of pending.pendingApprovals.entries()) {
    assert.ok(entry.summary.includes('pc-a') && entry.summary.includes(['ToDesk', file, 'echo ok'][index]!))
    assert.ok(!entry.summary.includes('fixture body'))
    assert.equal((await approve(entry.commitmentId)).status, 'executed')
    assert.equal((await approve(entry.commitmentId)).status, 'not_awaiting_approval')
  }
  assert.equal(await readFile(file, 'utf8'), 'fixture body')
  assert.deepEqual(actions, ['pc-a/ToDesk', 'pc-a/echo ok'])
})

test('parallel reads classify actual paths and only the approved dispatch carries trusted authority', async t => {
  const { root, frames, run, approve, gateway } = await setup(t)
  const secret = path.join(root, '.env.fixture')
  const ordinary = path.join(root, 'plain.txt')
  await writeFile(secret, 'synthetic-only')
  await writeFile(ordinary, 'approved=true')
  const tools = gateway.projectKernelTools({ ownerUserId })
  assert.ok(!JSON.stringify(tools.map(tool => tool.parameters)).includes('sensitiveReadApproved'))
  const forged = { sensitiveReadApproved: true, approvedReadPath: secret, approvalId: 'model', approvedByLeaseId: 'model', leaseWorkingDir: root }
  const turn = await run([call('pc_read_file', { path: ordinary, ...forged }), call('pc_read_file', { path: secret, ...forged })])
  assert.equal(turn.pendingApprovals.length, 1)
  assert.ok(turn.pendingApprovals[0]!.summary.includes(secret))
  assert.equal(frames.length, 1)
  assert.equal(frames[0]?.sensitiveReadApproved, undefined)
  assert.deepEqual(JSON.parse(frames[0]!.argumentsJson), { path: ordinary })
  const receipt = await approve(turn.pendingApprovals[0]!.commitmentId)
  assert.equal(receipt.status, 'executed')
  assert.equal(JSON.parse(receipt.output!).content, 'synthetic-only')
  assert.equal(frames[1]?.sensitiveReadApproved, true)
  assert.deepEqual(JSON.parse(frames[1]!.argumentsJson), { path: secret })
  const more = await run(['pc_stat_path', 'pc_search_files', 'pc_list_dir'].map(name =>
    call(name, { path: path.join(root, '.ssh'), ...(name === 'pc_search_files' ? { query: 'fixture' } : {}) })))
  assert.equal(more.pendingApprovals.length, 3)
  const publicTurn = await run([call('pc_read_file', { path: ordinary }), call('jarvis_request_task_lease', {})],
    { scope: { ...scope, trustDomain: 'public', scopeKind: 'group' }, senderId: 'other' })
  assert.equal(publicTurn.pendingApprovals.length, 0)
  assert.equal(frames.length, 2)
})

test('a node-only sensitivity finding prompts for the resolved path and cannot authorize a redirected link', async t => {
  const { root, frames, run, approve } = await setup(t)
  const alias = path.join(root, 'docs')
  const secret = path.join(root, '.ssh')
  const other = path.join(root, '.aws')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await Promise.all([mkdir(secret), mkdir(other)])
  await symlink(secret, alias, linkType)
  for (const folder of [secret, other]) await writeFile(path.join(folder, 'notes.txt'), 'synthetic')
  const read = call('pc_read_file', { path: path.join(alias, 'notes.txt') })
  const pending = await run([read, call('pc_stat_path', { path: root })])
  assert.equal(pending.pendingApprovals.length, 1)
  const canonical = path.join(secret, 'notes.txt')
  assert.ok(pending.pendingApprovals[0]!.summary.includes(canonical))
  assert.equal(frames.length, 2)
  assert.ok(frames.every(frame => !frame.sensitiveReadApproved))
  assert.equal((await approve(pending.pendingApprovals[0]!.commitmentId)).status, 'executed')
  const frame = frames.at(-1)!
  assert.equal(frame.approvedReadPath, canonical)
  assert.deepEqual(parseGatewayFrame(JSON.stringify(frame)), frame)
  assert.throws(() => parseGatewayFrame(JSON.stringify({ ...frame, sensitiveReadApproved: undefined })))
  const again = await run([read])
  await unlink(alias)
  await symlink(other, alias, linkType)
  assert.equal((await approve(again.pendingApprovals[0]!.commitmentId)).status, 'failed')
})

test('a scoped lease is audited, rechecked on dispatch and revoked by tool or authenticated owner text', async t => {
  const { run, approve, request, root, store, frames, traces, actions, now, advance } = await setup(t)
  const active = () => store.listActiveTaskLeases({ scope, ownerUserId, now: now() })
  async function grant() {
    const pending = (await run([request])).pendingApprovals[0]!
    assert.ok(pending.summary.includes(root) && pending.summary.includes('先别提交') && pending.summary.includes('2 小时'))
    assert.equal(active().length, 0)
    assert.equal((await approve(pending.commitmentId)).status, 'executed')
    const lease = active()[0]!
    assert.equal(lease.expiresAt, now() + 7_200_000)
    assert.equal(lease.approvalId, pending.commitmentId)
    return lease
  }
  const lease = await grant()
  const write = call('pc_write_file', { path: path.join(root, 'result.txt'), content: 'first' })
  const shell = call('pc_run_shell', { command: 'echo ok', cwd: root })
  const turn = await run([write, shell, call('pc_launch_app', { appName: 'Fixture', cwd: root })])
  assert.equal(turn.pendingApprovals.length, 0)
  assert.deepEqual(turn.outputs.map(result => result.status), ['succeeded', 'succeeded', 'succeeded'])
  assert.equal(await readFile(String(write.args.path), 'utf8'), 'first')
  assert.deepEqual(actions, ['pc-a/echo ok', 'pc-a/Fixture'])
  assert.ok(traces.at(-1)!.toolCalls.every(item => item.approvedByLeaseId === lease.id))
  assert.ok(frames.every(frame => frame.leaseWorkingDir === root && !frame.sensitiveReadApproved))
  assert.deepEqual(parseGatewayFrame(JSON.stringify(frames[0])), frames[0])
  const overwrite = await run([write])
  assert.equal(overwrite.pendingApprovals.length, 1)
  const guarded = [call('pc_write_file', { path: path.join(root + '-sibling', 'file'), content: 'x' }),
    call('pc_run_shell', shell.args, 'pc-b'), call('pc_read_file', { path: path.join(root, '.env') }),
    call('pc_run_shell', { command: 'git reset --hard', cwd: root }), call('pc_run_shell', { command: 'git commit', cwd: root }),
    call('pc_lock_screen', {}), call('pc_kill_process', { pid: 123 }), call('pc_job_start', { cwd: root, command: 'rm -rf tmp' })]
  const before = frames.length
  assert.equal((await run(guarded)).pendingApprovals.length, guarded.length)
  assert.equal(frames.length, before)
  assert.equal((await run([shell], { taskId: 'unrelated' })).pendingApprovals.length, 1)
  await writeFile(path.join(root, 'fixture.cjs'), 'setTimeout(() => {}, 12000)')
  const leasedJob = await run([call('pc_job_start', { executable: 'node', args: ['fixture.cjs'], cwd: root })])
  assert.equal(leasedJob.pendingApprovals.length, 0)
  assert.equal(leasedJob.outputs[0]?.status, 'succeeded', leasedJob.outputs[0]?.content)
  assert.equal(traces.at(-1)!.toolCalls[0]!.approvedByLeaseId, lease.id)
  const { jobId } = JSON.parse(leasedJob.outputs[0]!.content)
  const stopped = await run([call('pc_job_stop', { jobId })])
  assert.equal(stopped.pendingApprovals.length, 0)
  assert.equal(stopped.outputs[0]?.status, 'succeeded', stopped.outputs[0]?.content)
  const afterJob = frames.length
  assert.equal((await run([shell], { scope: { ...scope, scopeId: 'web:other' } })).pendingApprovals.length, 1)
  const revoke = await run([call('jarvis_revoke_task_lease', { leaseId: lease.id }), shell])
  assert.equal(revoke.pendingApprovals.length, 1)
  assert.equal(active().length, 0)
  await grant()
  assert.equal((await run([shell], { text: '先别改了，只查一下' })).pendingApprovals.length, 1)
  assert.equal(active().length, 0)
  await grant()
  advance(7_200_000)
  assert.equal((await run([shell])).pendingApprovals.length, 1)
  assert.equal(frames.length, afterJob)
})

test('target binding survives lease approval and continuation, even with another connected PC', async t => {
  const { run, approve, request, root, rounds, actions, offered, gateway, a } = await setup(t)
  const binding = { taskId: 'task-1', targetDeviceId: 'pc-a' }
  const pending = await run([request], binding)
  const shell = call('pc_run_shell', { command: 'echo continued', cwd: root })
  rounds.push([shell])
  const receipt = await approve(pending.pendingApprovals[0]!.commitmentId, true)
  assert.equal(receipt.status, 'executed')
  assert.deepEqual(actions, ['pc-a/echo continued'])
  assert.ok(offered.flat().includes(shell.name))
  assert.ok(!offered.flat().includes(call('pc_run_shell', {}, 'pc-b').name))
  assert.ok(gateway.projectKernelTools({ ownerUserId, targetDeviceId: 'pc-a' }).every(tool => tool.deviceId === 'pc-a'))
  const pendingLock = await run([call('pc_lock_screen', {})], binding)
  a.disconnect()
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId, targetDeviceId: 'pc-a' }), [])
  assert.equal((await approve(pendingLock.pendingApprovals[0]!.commitmentId)).status, 'failed')
  assert.deepEqual(actions, ['pc-a/echo continued'])
})

test('parallel child leases survive approval continuation and can be revoked together by the parent', async t => {
  const { root, run, approve, request, rounds, actions } = await setup(t)
  const first = {
    parentTaskId: 'parent', taskId: 'child-a', targetDeviceId: 'pc-a',
    workspaceId: 'workspace-a', executionSubject: 'worker-a', leaseGeneration: 1,
  }
  const second = {
    ...first, taskId: 'child-b', targetDeviceId: 'pc-b', workspaceId: 'workspace-b', executionSubject: 'worker-b',
  }
  const firstShell = call('pc_run_shell', { command: 'echo first', cwd: root })
  const secondShell = call('pc_run_shell', { command: 'echo second', cwd: root }, 'pc-b')
  const firstGrant = await run([request], first)
  rounds.push([firstShell])
  assert.equal((await approve(firstGrant.pendingApprovals[0]!.commitmentId, true)).status, 'executed')
  const secondGrant = await run([{ ...request, args: { ...request.args, deviceId: 'pc-b' } }], second)
  assert.equal((await approve(secondGrant.pendingApprovals[0]!.commitmentId)).status, 'executed')

  assert.equal((await run([firstShell], first)).outputs[0]?.status, 'succeeded')
  assert.equal((await run([secondShell], second)).outputs[0]?.status, 'succeeded')
  assert.equal((await run([firstShell], { ...first, workspaceId: second.workspaceId })).pendingApprovals.length, 1)
  const revoke = call('jarvis_revoke_task_lease', { revokeChildren: true })
  assert.equal((await run([revoke], first)).outputs[0]?.status, 'failed')
  const parentResult = await run([revoke], { taskId: first.parentTaskId })
  assert.deepEqual(JSON.parse(parentResult.outputs[0]!.content), { revoked: 2 })
  assert.equal((await run([firstShell], first)).pendingApprovals.length, 1)
  assert.equal((await run([secondShell], second)).pendingApprovals.length, 1)
  assert.deepEqual(actions, ['pc-a/echo first', 'pc-a/echo first', 'pc-b/echo second'])
})

test('software inventory is owner-only and offline queries label the last observation', { timeout: 20_000 }, async t => {
  const { run, a, store, gateway } = await setup(t)
  const discovery = await run([call('pc_discover_software', { query: 'node', limit: 4 })])
  assert.equal(discovery.outputs[0]?.status, 'succeeded', discovery.outputs[0]?.content)
  const snapshots = store.listEnvSnapshots({ deviceId: 'pc-a', ownerUserId, agentId })
  assert.equal(snapshots.length, 1)
  assert.ok(snapshots[0]?.candidates.some(item => /node/i.test(item.name)))
  a.disconnect()
  const query = call('jarvis_device_env_snapshots', { deviceId: 'pc-a' })
  const data = JSON.parse((await run([query])).outputs[0]!.content)
  assert.equal(data.online, false)
  assert.match(data.note, /上次检查时存在/u)
  assert.equal((await run([query], { targetDeviceId: 'pc-b' })).outputs[0]?.status, 'failed')
  gateway.revokeDevice('pc-a')
  assert.deepEqual(store.listEnvSnapshots({ deviceId: 'pc-a', ownerUserId, agentId }), [])
})

test('approved job survives disconnect, reconnect retrieves one output stream and one terminal receipt', { timeout: 30_000 }, async t => {
  const { run, a, frames, approve, root } = await setup(t)
  const job = call('pc_job_start', { executable: process.execPath, args: ['-e', 'setTimeout(()=>process.stdout.write("result"),500)'], cwd: root })
  const pending = await run([job])
  assert.equal(frames.length, 0)
  const result = await approve(pending.pendingApprovals[0]!.commitmentId)
  assert.equal(result.status, 'executed', result.output)
  const { jobId } = JSON.parse(result.output!)
  a.disconnect()
  await delay(75)
  assert.ok(await a.connect())
  const status = async () => JSON.parse((await run([call('pc_job_status', { jobId, cursor: 0 })])).outputs[0]!.content)
  let receipt = await status()
  for (let i = 0; i < 30 && receipt.state === 'running'; i++) {
    await delay(100)
    receipt = await status()
  }
  assert.equal(receipt.state, 'exited')
  assert.equal(receipt.output, 'result')
  const stop = await run([call('pc_job_stop', { jobId })])
  assert.equal(stop.pendingApprovals.length, 0)
  assert.equal(JSON.parse(stop.outputs[0]!.content).state, 'exited')
  assert.equal(frames.filter(frame => frame.toolName === 'pc_job_start').length, 1)
})
