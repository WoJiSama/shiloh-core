import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { KernelStreamEvent, KernelToolContext, KernelToolExecutionResult } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { PcDesktopToolName, PcDesktopWindowInfo } from '../../packages/core/contracts/pcDesktopNode.js'
import { companionToolLabel } from '../../packages/plugin-sdk/modules/devices/domain/companionPresentation.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  clampPcPortLimit, clampPcProcessLimit, clampPcSearchLimit, isProtectedProcessName,
  validateHttpTargetUrl, validateKillTarget, validateMediaAction, validateShellCommand,
} from '../../packages/core/contracts/modules/devices/domain/pcDesktopPolicy.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createPcDesktopAdapters, createPcDesktopNode, type PcDesktopNodeOptions } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const device = { deviceId: 'owner-pc.v2', name: 'Owner PC', platform: 'windows_pc', ownerUserId: 'pc-owner' } as const
const owner: KernelToolContext = {
  turnId: 'pc-tools-v2', scope: { agentId: 'shiloh', scopeKind: 'owner', scopeId: device.ownerUserId, trustDomain: 'owner' },
  platform: 'console', trustDomain: 'owner', senderId: device.ownerUserId, senderName: 'Owner', taskFirst: true,
  isCurrent: () => true, ensureCurrent: async () => {},
}
const junctionType = process.platform === 'win32' ? 'junction' : 'dir'
const processId = 2_000_000_000
const emptyShellOutput = { stdout: '', stderr: '', exitCode: 0, truncated: false }
const processInfo = { pid: processId, name: 'Editor', memoryMb: 218, cpuSeconds: 42, windowTitle: 'Notes' }
const diskInfo = { name: 'C:', label: 'Windows', totalGb: 100, freeGb: 40, usedGb: 60, usedPercent: 60 }
const portInfo = { protocol: 'tcp', localAddress: '127.0.0.1', localPort: 8080, pid: processId, processName: 'Editor' } as const
type ToolResultFrame = Extract<DeviceGatewayFrame, { type: 'tool_result' }>
type LoopbackOptions = Omit<PcDesktopNodeOptions, 'deviceId' | 'name' | 'platform' | 'token' | 'connectTransport'>

async function startLoopback(t: TestContext, options: LoopbackOptions = {}) {
  const gateway = createDeviceNodeGateway()
  const connector = createLoopbackDeviceConnector(gateway, device.deviceId)
  const { token } = gateway.issuePairingTicket(device)
  const invocations: string[] = []
  let deliver!: (frame: DeviceGatewayFrame) => void
  let onResult: ((frame: ToolResultFrame) => void) | undefined
  const node = createPcDesktopNode({
    ...device, ...options, token,
    async connectTransport(handlers) {
      deliver = handlers.onFrame
      const transport = await connector({
        ...handlers,
        onFrame(frame) {
          if (frame.type === 'invoke_tool') invocations.push(frame.toolName)
          handlers.onFrame(frame)
        },
      })
      return {
        ...transport,
        send(frame) {
          if (frame.type === 'tool_result') onResult?.(frame)
          return transport.send(frame)
        },
      }
    },
  })
  t.after(() => node.disconnect())
  assert.equal(await node.connect(), true)
  const project = () => gateway.projectKernelTools({ ownerUserId: device.ownerUserId })
  return {
    node, gateway, project, invocations,
    async invoke(toolName: PcDesktopToolName, args: Record<string, unknown>) {
      const tool = project().find(candidate => candidate.name === buildDeviceKernelToolName(device.deviceId, toolName))
      assert.ok(tool, 'Expected projected tool ' + toolName)
      return tool.execute(args, { ...owner, approvalId: 'adapter-test' })
    },
    async deliverUnadvertised(toolName: PcDesktopToolName, args: Record<string, unknown>) {
      const result = new Promise<ToolResultFrame>(resolve => { onResult = resolve })
      deliver({ type: 'invoke_tool', requestId: 'unadvertised', toolName, argumentsJson: JSON.stringify(args), timeoutMs: 1000 })
      try { return await result } finally { onResult = undefined }
    },
  }
}

async function scratchDirectory(t: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-pc-tools-v2-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function succeeded(result: KernelToolExecutionResult): unknown {
  assert.equal(result.status, 'succeeded', result.content)
  return JSON.parse(result.content)
}

function failed(result: KernelToolExecutionResult, message?: RegExp): void {
  assert.equal(result.status, 'failed', result.content)
  if (message) assert.match(result.content, message)
}

const actions = ['volume_up', 'volume_down', 'mute_toggle', 'play_pause', 'next_track', 'prev_track'] as const

test('desktop PC policy validates limits, target URLs, media actions and shell command text', () => {
  assert.deepEqual([clampPcProcessLimit(), clampPcPortLimit(), clampPcSearchLimit()], [15, 40, 20])
  for (const [clamp, maximum] of [[clampPcProcessLimit, 50], [clampPcPortLimit, 100], [clampPcSearchLimit, 50]] as const) {
    assert.equal(clamp(-5), 1)
    assert.equal(clamp(6.5), 6)
    assert.equal(clamp(300), maximum)
    assert.equal(clamp(NaN), clamp())
  }
  assert.equal(validateHttpTargetUrl('HTTPS://Example.org/notes?q=a&team=1'), 'https://example.org/notes?q=a&team=1')
  assert.equal(validateHttpTargetUrl('http://[::1]:8080/'), 'http://[::1]:8080/')
  const longestUrl = 'https://example.org/'.padEnd(2048, 'a')
  assert.equal(validateHttpTargetUrl(longestUrl), longestUrl)
  for (const url of [
    'https://', 'http:example.org', 'http:///example.org', ' https://example.org/', 'https://example.org\\',
    'https://example.org/\t', 'https://example.org/\u0085', 'javascript:alert(1)', 'file:///tmp/test', 'cmd:open',
    'ms-msdt:open', 'ftp://example.org/', longestUrl + 'a',
  ]) {
    assert.throws(() => validateHttpTargetUrl(url), /HTTP/u)
  }
  for (const action of actions) assert.equal(validateMediaAction(action), action)
  for (const action of [null, 1, 'VOLUME_UP', 'play', { action: 'volume_up' }]) {
    assert.throws(() => validateMediaAction(action), /Invalid media action/u)
  }
  assert.equal(validateShellCommand('a'.repeat(4000)).length, 4000)
  assert.equal(validateShellCommand(' first\nsecond '), ' first\nsecond ')
  for (const command of [false, '', ' \n ', 'a'.repeat(4001), 'echo\0hello']) {
    assert.throws(() => validateShellCommand(command), /Invalid shell command/u)
  }
})

test('process protection covers Windows and macOS names, aliases and protected PIDs', () => {
  for (const name of [
    'system', 'idle', 'system idle process', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost',
    'dwm', 'explorer', 'registry', 'memory compression', 'fontdrvhost', 'ntoskrnl', 'launchd', 'kernel_task', 'windowserver',
  ]) {
    assert.ok(isProtectedProcessName(name.toUpperCase() + '.EXE'), name)
    assert.throws(() => validateKillTarget({ pid: processId, processName: name }), /protected process/u)
  }
  assert.ok(isProtectedProcessName('C:\\Windows\\System32\\Lsass.exe'))
  assert.ok(isProtectedProcessName('/sbin/launchd'))
  assert.equal(isProtectedProcessName('ExplorerHelper'), false)
  assert.doesNotThrow(() => validateKillTarget({ pid: processId, processName: 'Editor' }))
  assert.throws(() => validateKillTarget({ pid: 15, selfPid: 15 }), /protected process/u)
  assert.throws(() => validateKillTarget({ pid: 16, parentPid: 16 }), /protected process/u)
  for (const pid of [0, -1, 4.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateKillTarget({ pid }), /Invalid process PID/u)
  }
})

test('all nine new desktop tools use Chinese streaming labels for raw and projected names', () => {
  const labels = [
    ['pc_process_list', '查看内存与进程排行'], ['pc_disk_usage', '查询磁盘空间'], ['pc_network_ports', '检查端口占用'],
    ['pc_search_files', '搜索本机文件'], ['pc_open_target', '打开网页或本机文件'], ['pc_media_control', '控制音量与播放'],
    ['pc_kill_process', '结束指定进程'], ['pc_run_shell', '执行受控命令'], ['pc_lock_screen', '锁定电脑屏幕'],
  ] as const
  for (const [name, label] of labels) {
    assert.equal(companionToolLabel(name), label)
    assert.equal(companionToolLabel(buildDeviceKernelToolName(device.deviceId, name)), label)
  }
})

test('process, disk, and port inspection validate arguments and return structured results', async t => {
  const processOptions: unknown[] = []
  const portOptions: unknown[] = []
  let diskQueries = 0
  const { invoke } = await startLoopback(t, {
    readSystemInfo: () => ({ memoryTotalBytes: 16 * 1024 ** 3, memoryFreeBytes: 8 * 1024 ** 3 }),
    listProcesses: options => { processOptions.push(options); return [processInfo] },
    listDisks: () => { diskQueries++; return [diskInfo] },
    listNetworkPorts: options => { portOptions.push(options); return [portInfo] },
  })
  const expected = { processes: [processInfo], memoryTotalBytes: 16 * 1024 ** 3, memoryFreeBytes: 8 * 1024 ** 3 }
  assert.deepEqual(succeeded(await invoke('pc_process_list', {})), expected)
  assert.deepEqual(succeeded(await invoke('pc_process_list', { sortBy: 'cpu', limit: 50 })), expected)
  for (const args of [{ sortBy: 'pid' }, { sortBy: null }, { limit: '15' }, { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { extra: true }]) {
    failed(await invoke('pc_process_list', args))
  }
  assert.deepEqual(processOptions, [{ sortBy: 'memory', limit: 15 }, { sortBy: 'cpu', limit: 50 }])

  assert.deepEqual(succeeded(await invoke('pc_disk_usage', {})), { disks: [diskInfo] })
  failed(await invoke('pc_disk_usage', { path: 'C:' }), /Unexpected/u)
  assert.equal(diskQueries, 1)

  assert.deepEqual(succeeded(await invoke('pc_network_ports', {})), { ports: [portInfo] })
  assert.deepEqual(succeeded(await invoke('pc_network_ports', { port: 8080, limit: 100 })), { ports: [portInfo] })
  for (const args of [{ port: 0 }, { port: 65536 }, { port: 80.5 }, { port: '80' }, { limit: null }, { limit: 0 }, { limit: 101 }]) {
    failed(await invoke('pc_network_ports', args), /Invalid port/u)
  }
  failed(await invoke('pc_network_ports', { protocol: 'tcp' }), /Unexpected/u)
  assert.deepEqual(portOptions, [{ limit: 40 }, { port: 8080, limit: 100 }])
})

test('file search matches filename and text inside canonical roots and skips excluded paths and binary files', async t => {
  const scratch = await scratchDirectory(t)
  const root = path.join(scratch, 'files')
  const alias = path.join(scratch, 'alias')
  const outside = path.join(scratch, 'files-outside')
  await Promise.all(['nested', '.git', 'node_modules'].map(directory => mkdir(path.join(root, directory), { recursive: true })))
  await mkdir(outside)
  await Promise.all([
    symlink(root, alias, junctionType),
    symlink(outside, path.join(root, 'escape'), junctionType),
    writeFile(path.join(root, 'Report.md'), 'Quarterly NEEDLE'),
    writeFile(path.join(root, 'nested', 'report-notes.txt'), 'contains NeEdLe'),
    writeFile(path.join(root, 'report-filename-only.md'), 'Some other text'),
    writeFile(path.join(root, 'unrelated.txt'), 'needle'),
    writeFile(path.join(root, 'report-utf16.txt'), Buffer.from('\uFEFFwindows NEEDLE', 'utf16le')),
    writeFile(path.join(root, 'report-binary.bin'), Buffer.from('needle\0binary')),
    writeFile(path.join(root, 'report-oversized.txt'), 'needle ' + 'x'.repeat(1024)),
    writeFile(path.join(root, '.git', 'report-hidden.txt'), 'needle'),
    writeFile(path.join(root, 'node_modules', 'report-dep.txt'), 'needle'),
    writeFile(path.join(outside, 'report-private.txt'), 'needle'),
  ])
  const { invoke } = await startLoopback(t, { allowlist: { allowedRoots: [alias, root], maxFileBytes: 1024 } })
  async function search(args: Record<string, unknown>) {
    return succeeded(await invoke('pc_search_files', args)) as {
      matches: { path: string; name: string; sizeBytes: number }[]; truncated: boolean
    }
  }
  const nameOnly = await search({ query: 'REPORT' })
  assert.deepEqual(nameOnly.matches.map(match => match.name).sort(), ['Report.md', 'report-filename-only.md', 'report-notes.txt', 'report-utf16.txt'])
  const textSearch = await search({ query: 'report', contentQuery: 'needle' })
  assert.deepEqual(textSearch.matches.map(match => match.name).sort(), ['Report.md', 'report-notes.txt', 'report-utf16.txt'])
  assert.equal(textSearch.truncated, false)
  assert.deepEqual(textSearch.matches.find(match => match.name === 'Report.md'), {
    path: path.join(root, 'Report.md'), name: 'Report.md', sizeBytes: Buffer.byteLength('Quarterly NEEDLE'),
  })
  assert.equal((await search({ query: 'report', contentQuery: 'needle', limit: 1 })).truncated, true)
  assert.deepEqual((await search({ query: 'report', path: outside })).matches.map(item => item.name), ['report-private.txt'])
  for (const args of [
    {}, { query: '' }, { query: ' ' }, { query: 'a'.repeat(257) }, { query: 'bad\0name' }, { query: 'report', path: false },
    { query: 'report', contentQuery: null }, { query: 'report', contentQuery: 'a'.repeat(1025) }, { query: 'report', limit: 51 },
  ]) failed(await invoke('pc_search_files', args))
})

test('file search reports truncation at its depth and file budgets', async t => {
  const scratch = await scratchDirectory(t)
  const deepRoot = path.join(scratch, 'deep')
  const wideRoot = path.join(scratch, 'wide')
  const deep = path.join(deepRoot, ...Array<string>(9).fill('nested'))
  await Promise.all([mkdir(deep, { recursive: true }), mkdir(wideRoot)])
  await writeFile(path.join(deep, 'target.txt'), 'text')
  await Promise.all(Array.from({ length: 51 }, (_, index) => writeFile(path.join(wideRoot, 'target-' + index + '.txt'), 'text')))

  const deepLoopback = await startLoopback(t, { allowlist: { allowedRoots: [deepRoot] } })
  assert.deepEqual(succeeded(await deepLoopback.invoke('pc_search_files', { query: 'target' })), { matches: [], truncated: true })
  const wideLoopback = await startLoopback(t, { allowlist: { allowedRoots: [wideRoot] } })
  const wide = succeeded(await wideLoopback.invoke('pc_search_files', { query: 'target', limit: 50 })) as { matches: unknown[]; truncated: boolean }
  assert.equal(wide.matches.length, 50)
  assert.equal(wide.truncated, true)
})

test('open target passes only validated web URLs and canonical local targets to the desktop adapter', async t => {
  const scratch = await scratchDirectory(t)
  const root = path.join(scratch, 'files')
  const alias = path.join(scratch, 'alias')
  const outside = path.join(scratch, 'files-outside')
  const doc = path.join(root, 'My notes.txt')
  const executable = path.join(root, 'example.exe')
  const shortcut = path.join(root, 'example.lnk')
  await Promise.all([mkdir(root), mkdir(outside)])
  await Promise.all([
    symlink(root, alias, junctionType), symlink(outside, path.join(root, 'escape'), junctionType),
    writeFile(doc, 'some text'), writeFile(executable, ''), writeFile(shortcut, ''),
  ])
  const opened: unknown[] = []
  const { invoke } = await startLoopback(t, {
    allowlist: { allowedRoots: [alias] },
    openTarget: (kind, target) => { opened.push({ kind, target }) },
  })
  const url = 'https://example.org/notes?topic=a&lang=zh'
  assert.deepEqual(succeeded(await invoke('pc_open_target', { kind: 'url', target: url })), { ok: true })
  assert.deepEqual(succeeded(await invoke('pc_open_target', { kind: 'path', target: path.join(alias, 'My notes.txt') })), { ok: true })
  assert.deepEqual(succeeded(await invoke('pc_open_target', { kind: 'path', target: root })), { ok: true })
  for (const target of ['javascript:alert(1)', 'file:///C:/', 'cmd:/c start', 'ms-msdt:example', 'https://', 'https://example.org/\n']) {
    failed(await invoke('pc_open_target', { kind: 'url', target }), /HTTP/u)
  }
  for (const target of [outside, path.join(root, 'escape')]) {
    succeeded(await invoke('pc_open_target', { kind: 'path', target }))
  }
  for (const target of [executable, shortcut]) {
    failed(await invoke('pc_open_target', { kind: 'path', target }), /Executable and shortcut/u)
  }
  for (const args of [{ kind: 'url' }, { kind: 'https', target: url }, { kind: 'url', target: 4 }, { kind: 'url', target: url, extra: true }]) {
    failed(await invoke('pc_open_target', args))
  }
  assert.deepEqual(opened, [{ kind: 'url', target: url }, { kind: 'path', target: doc }, { kind: 'path', target: root },
    { kind: 'path', target: outside }, { kind: 'path', target: outside }])
})

test('media controls use their explicit actions with validated volume steps', async t => {
  const sent: unknown[] = []
  const { invoke } = await startLoopback(t, { controlMedia: (action, steps) => { sent.push({ action, steps }) } })
  for (const action of actions) {
    const args = action === 'volume_up' ? { action } : { action, steps: 20 }
    const steps = action === 'volume_up' ? 2 : action === 'volume_down' ? 20 : 1
    assert.deepEqual(succeeded(await invoke('pc_media_control', args)), { ok: true, action, steps })
  }
  for (const args of [
    {}, { action: 'volume_set' }, { action: true }, { action: 'volume_up', steps: '3' }, { action: 'volume_up', steps: 0 },
    { action: 'volume_down', steps: 21 }, { action: 'play_pause', steps: 1.5 }, { action: 'mute_toggle', extra: true },
  ]) failed(await invoke('pc_media_control', args))
  assert.deepEqual(sent, actions.map((action, index) => ({ action, steps: index === 0 ? 2 : index === 1 ? 20 : 1 })))
})

test('kill process verifies the actual name and blocks protected processes regardless of expectedName', async t => {
  const names = new Map([
    [processId, 'Editor'], [processId + 1, 'Lsass.exe'], [processId + 2, 'EXPLORER'], [processId + 3, 'csrss'], [processId + 4, 'svchost'],
  ])
  const lookedUp: number[] = []
  const terminated: unknown[] = []
  const { invoke } = await startLoopback(t, {
    readProcessName: pid => { lookedUp.push(pid); return names.get(pid) },
    killProcess: (pid, name) => { terminated.push({ pid, name }) },
  })
  for (const pid of [process.pid, process.ppid]) {
    failed(await invoke('pc_kill_process', { pid, expectedName: 'Editor' }), /protected process/u)
  }
  for (const args of [
    {}, { pid: 0 }, { pid: -1 }, { pid: 2.5 }, { pid: '123' }, { pid: processId, expectedName: null },
    { pid: processId, expectedName: 'a'.repeat(257) }, { pid: processId, expectedName: 'Editor\n' }, { pid: processId, force: true },
  ]) failed(await invoke('pc_kill_process', args))
  assert.deepEqual(lookedUp, [])
  for (const pid of [...names.keys()].slice(1)) {
    failed(await invoke('pc_kill_process', { pid }), /protected process/u)
    failed(await invoke('pc_kill_process', { pid, expectedName: 'Editor' }), /protected process/u)
  }
  failed(await invoke('pc_kill_process', { pid: processId + 5 }), /Could not verify/u)
  failed(await invoke('pc_kill_process', { pid: processId, expectedName: 'OtherApp' }), /does not match/u)
  assert.deepEqual(terminated, [])
  assert.deepEqual(succeeded(await invoke('pc_kill_process', { pid: processId, expectedName: 'editor.EXE' })), {
    ok: true, pid: processId, name: 'Editor',
  })
  assert.deepEqual(terminated, [{ pid: processId, name: 'Editor' }])
})

test('desktop shell is available with legacy switches off and requires owner approval', { timeout: 5000 }, async t => {
  let runs = 0
  const runShell = () => { runs++; return emptyShellOutput }
  const nodes = [
    await startLoopback(t, { runShell }),
    await startLoopback(t, { allowlist: { allowShellCommands: false }, runShell }),
  ]
  const name = buildDeviceKernelToolName(device.deviceId, 'pc_run_shell')
  for (const { node, project } of nodes) {
    assert.equal(node.getStatus().capabilities.some(tool => tool.name === 'pc_run_shell'), true)
    const shell = project().find(tool => tool.name === name)
    assert.equal(shell?.riskTier, 'L2_CONFIRM_REQUIRED')
    failed(await shell.execute({ command: 'echo ready' }, owner), /approval/u)
  }
  assert.equal(runs, 0)
})

test('enabled shell checks cwd and command limits, clamps timeouts, and caps combined UTF-8 output', async t => {
  const scratch = await scratchDirectory(t)
  const root = path.join(scratch, 'allowed')
  const outside = path.join(scratch, 'allowed-outside')
  const file = path.join(root, 'notes.txt')
  const escapingPath = path.join(root, 'escape')
  await Promise.all([mkdir(root), mkdir(outside)])
  await Promise.all([writeFile(file, 'text'), symlink(outside, escapingPath, junctionType)])
  const executions: unknown[] = []
  const { invoke, node } = await startLoopback(t, {
    allowlist: { allowedRoots: [root], allowShellCommands: true },
    runShell: (command, cwd, timeoutMs) => {
      executions.push({ command, cwd, timeoutMs })
      return { stdout: 'o'.repeat(40_001), stderr: '界'.repeat(20_000), exitCode: 0, truncated: false }
    },
  })
  assert.equal(node.getStatus().capabilities.find(tool => tool.name === 'pc_run_shell')?.declaredRiskTier, 'L2_CONFIRM_REQUIRED')
  const command = 'Write-Output "desktop"'
  const result = succeeded(await invoke('pc_run_shell', { command, cwd: root })) as typeof emptyShellOutput
  assert.equal(result.exitCode, 0)
  assert.equal(result.truncated, true)
  assert.ok(result.stderr.length > 0)
  assert.doesNotMatch(result.stderr, /\uFFFD/u)
  assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), 65_534)
  succeeded(await invoke('pc_run_shell', { command, timeoutMs: -500 }))
  succeeded(await invoke('pc_run_shell', { command, timeoutMs: 999_999 }))
  for (const cwd of [outside, escapingPath]) {
    succeeded(await invoke('pc_run_shell', { command, cwd }))
  }
  failed(await invoke('pc_run_shell', { command, cwd: file }), /working directory/u)
  for (const args of [
    {}, { command: 1 }, { command: '' }, { command: 'a'.repeat(4001) }, { command: command + '\0' },
    { command, cwd: false }, { command, timeoutMs: '1000' }, { command, timeoutMs: 1.5 }, { command, extra: true },
  ]) failed(await invoke('pc_run_shell', args))
  assert.deepEqual(executions, [
    { command, cwd: root, timeoutMs: 20_000 },
    { command, cwd: undefined, timeoutMs: 1_000 },
    { command, cwd: undefined, timeoutMs: 60_000 },
    { command, cwd: outside, timeoutMs: 20_000 },
    { command, cwd: outside, timeoutMs: 20_000 },
  ])
})

test('active window prefers a recent external window only while the companion is foreground', async t => {
  let now = 100_000
  let requests = 0
  const companion = { appName: 'sHiLoHCoMpAnIoN', title: '希洛', pid: 300, capturedAt: now }
  const editor = { appName: 'Editor', title: 'Notes', pid: 301, capturedAt: now - 250 }
  let foreground = companion
  let previous: PcDesktopWindowInfo | undefined = editor
  const { invoke } = await startLoopback(t, {
    now: () => now,
    readActiveWindow: () => foreground,
    getLastExternalWindow: () => { requests++; return previous },
  })
  assert.deepEqual(succeeded(await invoke('pc_active_window', {})), editor)
  now += 31_000
  assert.deepEqual(succeeded(await invoke('pc_active_window', {})), companion)
  previous = undefined
  assert.deepEqual(succeeded(await invoke('pc_active_window', {})), companion)
  previous = { ...companion, capturedAt: now }
  assert.deepEqual(succeeded(await invoke('pc_active_window', {})), companion)
  foreground = editor
  assert.deepEqual(succeeded(await invoke('pc_active_window', {})), editor)
  assert.equal(requests, 4)
})

test('AgentKernel auto-runs PC L0 and L1 tools and dispatches each L2 tool once after Owner approval', async t => {
  const root = await scratchDirectory(t)
  await writeFile(path.join(root, 'notes.txt'), 'text')
  const sideEffects: string[] = []
  const { project, gateway, invocations, invoke } = await startLoopback(t, {
    allowlist: { allowedRoots: [root], allowShellCommands: true },
    listProcesses: () => [processInfo],
    listDisks: () => [diskInfo],
    listNetworkPorts: () => [portInfo],
    openTarget: () => { sideEffects.push('open') },
    controlMedia: () => { sideEffects.push('media') },
    readProcessName: () => processInfo.name,
    killProcess: () => { sideEffects.push('kill') },
    runShell: () => { sideEffects.push('shell'); return emptyShellOutput },
    lockScreen: () => { sideEffects.push('lock') },
  })
  const l0 = ['pc_process_list', 'pc_disk_usage', 'pc_network_ports', 'pc_search_files'] as const
  const l1 = ['pc_open_target', 'pc_media_control'] as const
  const l2 = ['pc_kill_process', 'pc_run_shell', 'pc_lock_screen'] as const

  for (const [riskTier, tools] of [['L0_READ', l0], ['L1_SAFE_WRITE', l1], ['L2_CONFIRM_REQUIRED', l2]] as const) {
    for (const name of tools) {
      const projected = project().find(tool => tool.name === buildDeviceKernelToolName(device.deviceId, name))
      assert.equal(projected?.riskTier, riskTier)
      assert.equal(projected.readOnly, riskTier === 'L0_READ')
      assert.equal(projected.reversible, riskTier !== 'L2_CONFIRM_REQUIRED')
      assert.equal(projected.parameters.additionalProperties, false)
    }
  }
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'someone-else' }), [])
  failed(await invoke('pc_lock_screen', { force: true }), /Unexpected/u)
  invocations.length = 0

  const storage = createSqliteUnifiedStorage({ now: 1000 })
  t.after(() => storage.close())
  const call = (tool: PcDesktopToolName, args: Record<string, unknown> = {}) => ({
    name: buildDeviceKernelToolName(device.deviceId, tool), argumentsDelta: JSON.stringify(args),
  })
  let calls: ReturnType<typeof call>[] = []
  let modelTools: readonly string[] = []
  const kernel = createAgentKernel({
    storage, defaultModel: 'test', baseSystemPrompt: 'Use desktop tools.', maxToolRounds: 2, now: () => 1000,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner' ? project() : [],
    modelProvider: {
      async *streamCompletion(request) {
        if (request.messages.some(message => message.role === 'tool')) {
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        modelTools = request.tools?.map(tool => tool.function.name) ?? []
        for (const [index, tool] of calls.entries()) {
          yield { type: 'tool_call_delta', index, id: 'tool-' + index, ...tool }
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    },
  })
  let nextTurn = 0
  async function runTurn(scope = owner.scope) {
    const events: KernelStreamEvent[] = []
    const turn = await kernel.runTurn({
      turnId: 'pc-tools-v2-' + ++nextTurn, platform: owner.platform, scope, senderId: scope.scopeId,
      senderName: 'User', directlyAddressed: true, text: 'Run the selected desktop tool.', occurredAt: 1000,
    }, event => events.push(event))
    return { turn, events }
  }

  calls = [
    call('pc_process_list'), call('pc_disk_usage'), call('pc_network_ports'), call('pc_search_files', { query: 'notes' }),
    call('pc_open_target', { kind: 'url', target: 'https://example.org/' }), call('pc_media_control', { action: 'play_pause' }),
  ]
  const direct = await runTurn()
  assert.equal(direct.turn.status, 'completed', direct.turn.errorMessage)
  assert.equal(direct.turn.toolCallsExecuted, 6)
  assert.deepEqual(direct.turn.pendingApprovals, [])
  assert.deepEqual(direct.events.filter(event => event.type === 'tool_call_result').map(event => event.status), Array(6).fill('succeeded'))
  assert.deepEqual(invocations.slice().sort(), [...l0, ...l1].sort())
  assert.deepEqual(sideEffects, ['open', 'media'])
  assert.ok(modelTools.includes(call('pc_run_shell').name))

  for (const [name, args] of [
    ['pc_kill_process', { pid: processId, expectedName: 'Editor' }],
    ['pc_run_shell', { command: 'echo ok', cwd: root }],
    ['pc_lock_screen', {}],
  ] as const) {
    calls = [call(name, args)]
    const before = invocations.length
    const { turn, events } = await runTurn()
    assert.equal(turn.status, 'awaiting_approval', turn.errorMessage)
    assert.equal(turn.toolCallsExecuted, 0)
    assert.equal(invocations.length, before)
    const approval = events.find(event => event.type === 'approval_required')
    assert.ok(approval)
    assert.equal(approval.riskTier, 'L2_CONFIRM_REQUIRED')
    assert.equal(approval.toolName, calls[0]?.name)
    const approve = () => kernel.approvePendingAction(approval.commitmentId, { approvedBy: device.ownerUserId })
    const receipts = await Promise.all([approve(), approve()])
    assert.deepEqual(receipts.map(receipt => receipt.status).sort(), ['executed', 'not_awaiting_approval'])
    assert.deepEqual(invocations.slice(before), [name])
  }
  assert.deepEqual(sideEffects, ['open', 'media', 'kill', 'shell', 'lock'])

  calls = [call('pc_run_shell', { command: 'echo ok' })]
  const beforePublic = invocations.length
  const publicTurn = await runTurn({ ...owner.scope, trustDomain: 'public', scopeKind: 'group', scopeId: 'public-room' })
  assert.deepEqual(modelTools, [])
  assert.deepEqual(publicTurn.turn.pendingApprovals, [])
  assert.equal(publicTurn.turn.toolCallsExecuted, 0)
  assert.equal(invocations.length, beforePublic)
})

const nativePlatform = process.platform === 'win32' ? 'windows_pc' : process.platform === 'darwin' ? 'macos_pc' : undefined

test('native desktop adapters inspect memory, sorted processes, disks and an owned TCP listener', {
  skip: nativePlatform === undefined, timeout: 20_000,
}, async t => {
  assert.ok(nativePlatform)
  const desktop = createPcDesktopAdapters(nativePlatform)
  const system = desktop.readSystemInfo()
  assert.ok(system.memoryTotalBytes >= system.memoryFreeBytes)
  assert.ok(system.memoryTotalBytes > 0)
  const server = createServer()
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const bound = server.address()
  assert.ok(bound && typeof bound !== 'string')
  const [memory, cpu, disks, ports] = await Promise.all([
    desktop.listProcesses(), desktop.listProcesses({ sortBy: 'cpu', limit: 5 }),
    desktop.listDisks(), desktop.listNetworkPorts({ port: bound.port, limit: 5 }),
  ])
  assert.ok(memory.length > 0 && memory.length <= 15)
  assert.ok(cpu.length > 0 && cpu.length <= 5)
  assert.ok(memory.every((row, index) => Number.isFinite(row.memoryMb) && (index === 0 || row.memoryMb <= memory[index - 1]!.memoryMb)))
  assert.ok(cpu.every((row, index) => Number.isFinite(row.cpuSeconds) && (index === 0 || row.cpuSeconds <= cpu[index - 1]!.cpuSeconds)))
  assert.ok(disks.some(disk => disk.name && disk.totalGb > 0 && disk.usedPercent >= 0 && disk.usedPercent <= 100))
  assert.ok(ports.every(port => port.localPort === bound.port))
  assert.ok(ports.some(port => port.protocol === 'tcp' && port.pid === process.pid && port.processName && port.localAddress === '127.0.0.1'))
})

test('native process termination checks the name of a process created by the test', {
  skip: nativePlatform === undefined, timeout: 20_000,
}, async t => {
  assert.ok(nativePlatform)
  const desktop = createPcDesktopAdapters(nativePlatform)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' })
  t.after(() => { child.kill() })
  await once(child, 'spawn')
  const pid = child.pid
  assert.ok(pid)
  const name = await desktop.readProcessName(pid, 5_000)
  assert.ok(name)
  await assert.rejects(desktop.killProcess(pid, 'Mismatched fixture', 5_000))
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  const exited = once(child, 'exit')
  await desktop.killProcess(pid, name, 5_000)
  await exited
})

test('native shell shares its output budget across both streams and reports exit and timeout', {
  skip: nativePlatform === undefined, timeout: 20_000,
}, async () => {
  assert.ok(nativePlatform)
  const desktop = createPcDesktopAdapters(nativePlatform, Date.now, { allowShellCommands: true })
  const print = nativePlatform === 'windows_pc'
    ? '[Console]::Write([string]::new([char]97, 40000)); [Console]::Error.Write([string]::new([char]98, 40000))'
    : 'printf "%40000s" ""; printf "%40000s" "" >&2'
  const output = await desktop.runShell(print, undefined, 10_000)
  assert.equal(output.exitCode, 0)
  assert.equal(output.truncated, true)
  assert.ok(output.stdout.length > 0 && output.stderr.length > 0)
  assert.equal(Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr), 64 * 1024)
  assert.equal((await desktop.runShell('exit 7', undefined, 10_000)).exitCode, 7)
  const wait = nativePlatform === 'windows_pc' ? 'Start-Sleep -Seconds 3' : 'sleep 3'
  await assert.rejects(desktop.runShell(wait, undefined, 1_000), /timed out/u)
})

test('Windows installer keeps parsing and persisting the legacy shell flag', async t => {
  const state = path.join(await scratchDirectory(t), 'PC state')
  const installer = fileURLToPath(new URL('../../../scripts/install-windows-pc-node.mjs', import.meta.url))
  function install(...flags: string[]) {
    const result = spawnSync(process.execPath, [
      installer, '--url', 'wss://example.invalid/device', '--device-id', 'win-test-pc', '--state-dir', state, ...flags,
    ], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal(install('--render-only').allowShellCommands, false)
  assert.equal(install('--render-only', '--allow-shell-commands').allowShellCommands, true)
  const installed = install('--allow-shell-commands')
  assert.equal(JSON.parse(await readFile(installed.configPath, 'utf8')).allowShellCommands, true)
  assert.match(await readFile(installed.supervisorPath, 'utf8'), /if \(config\.allowShellCommands === true\) args\.push\('--allow-shell-commands'\)/u)
})
