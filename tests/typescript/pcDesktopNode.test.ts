import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { WebSocketServer } from 'ws'
import type { KernelStreamEvent, KernelToolContext, KernelToolExecutionResult } from '../../packages/plugin-sdk/contracts/agentKernel.js'
import type { DeviceGatewayFrame, DeviceNodeGateway } from '../../packages/plugin-sdk/contracts/deviceGateway.js'
import type { PcDesktopFileEntry, PcDesktopToolName } from '../../packages/core/contracts/pcDesktopNode.js'
import { buildDeviceKernelToolName } from '../../packages/plugin-sdk/modules/devices/domain/deviceProtocol.js'
import {
  clampPcDirEntries,
  classifyPcPathSensitivity,
  isDestructiveCommandPattern,
  clampPcFileBytes,
  isPathWithinCanonicalRoots,
  PC_DESKTOP_TOOL_RISK,
  resolveAllowedCommand,
  validateAppLaunchName,
} from '../../packages/core/contracts/modules/devices/domain/pcDesktopPolicy.js'
import { createDeviceNodeGateway } from '../../packages/core/control-plane/devices/infrastructure/deviceNodeGateway.js'
import { createPcDesktopNode, type PcDesktopNodeOptions } from '../../packages/core/control-plane/devices/infrastructure/pcDesktopNode.js'
import { createLoopbackDeviceConnector } from '../../packages/core/control-plane/devices/infrastructure/serverOpsNode.js'
import { attachWsSocketToGateway, createWsDeviceClientTransport } from '../../packages/core/control-plane/devices/infrastructure/wsDeviceTransport.js'
import { createAgentKernel } from '../../packages/core/kernel/infrastructure/agentKernel.js'
import { createSqliteUnifiedStorage } from '../../packages/core/storage-sqlite/storage/infrastructure/sqliteUnifiedStorage.js'

const device = { deviceId: 'pc-01', name: 'Owner desktop', platform: 'windows_pc', ownerUserId: 'owner-01' } as const
const agentId = 'shiloh'
const ownerContext: KernelToolContext = {
  turnId: 'pc-turn',
  scope: { trustDomain: 'owner', agentId, scopeKind: 'owner', scopeId: device.ownerUserId },
  platform: 'console',
  senderId: device.ownerUserId,
  senderName: 'Owner',
  trustDomain: 'owner',
  taskFirst: true,
  isCurrent: () => true,
  ensureCurrent: async () => {},
}

const approvedOwnerContext = { ...ownerContext, approvalId: 'test-approved' }

type LoopbackOptions = Omit<PcDesktopNodeOptions, 'deviceId' | 'name' | 'platform' | 'token' | 'connectTransport'>

async function startLoopback(t: TestContext, options: LoopbackOptions = {}, observe?: (frame: DeviceGatewayFrame) => void) {
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const connector = createLoopbackDeviceConnector(gateway, device.deviceId)
  const node = createPcDesktopNode({
    ...device, ...options, token,
    connectTransport: handlers => connector({
      ...handlers,
      onFrame(frame) {
        observe?.(frame)
        handlers.onFrame(frame)
      },
    }),
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())
  return { gateway, node }
}

function deviceTool(gateway: DeviceNodeGateway, name: PcDesktopToolName) {
  const projected = gateway.projectKernelTools({ ownerUserId: device.ownerUserId })
  const tool = projected.find(tool => tool.name === buildDeviceKernelToolName(device.deviceId, name))
  assert.ok(tool, `Expected projected tool ${name}`)
  return tool
}

async function tempDirectory(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'shiloh-pc-desktop-test-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

async function startDirectNode(t: TestContext, options: LoopbackOptions = {}) {
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const connector = createLoopbackDeviceConnector(gateway, device.deviceId)
  type Invoke = Extract<DeviceGatewayFrame, { type: 'invoke_tool' }>
  type Result = Extract<DeviceGatewayFrame, { type: 'tool_result' }>
  let deliver!: (frame: DeviceGatewayFrame) => void
  const pending = new Map<string, (frame: Result) => void>()
  const node = createPcDesktopNode({
    ...device, ...options, token,
    async connectTransport(handlers) {
      deliver = handlers.onFrame
      const transport = await connector(handlers)
      return {
        ...transport,
        send(frame) {
          if (frame.type === 'tool_result') {
            pending.get(frame.requestId)?.(frame)
            pending.delete(frame.requestId)
          }
          return transport.send(frame)
        },
      }
    },
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())
  let sequence = 0
  return (toolName: PcDesktopToolName, input: Record<string, unknown>, options: Partial<Invoke> = {}) =>
    new Promise<Result>(resolve => {
      const requestId = `direct-${++sequence}`
      pending.set(requestId, resolve)
      deliver({ type: 'invoke_tool', requestId, toolName, argumentsJson: JSON.stringify(input), timeoutMs: 6_000, ...options })
    })
}

function assertFailed(result: KernelToolExecutionResult, message: RegExp): void {
  assert.equal(result.status, 'failed', result.content)
  assert.match(result.content, message)
}

test('desktop risk descriptors are complete and frozen', () => {
  const levels = {
    L0_READ: [
      'pc_system_info', 'pc_list_dir', 'pc_read_file', 'pc_clipboard_read', 'pc_active_window', 'pc_capture_screen',
      'pc_process_list', 'pc_disk_usage', 'pc_network_ports', 'pc_search_files',
      'pc_discover_software', 'pc_inspect_tool_help', 'pc_stat_path', 'pc_job_status',
    ],
    L1_SAFE_WRITE: ['pc_clipboard_write', 'pc_notify_desktop', 'pc_open_target', 'pc_media_control', 'pc_job_stop'],
    L2_CONFIRM_REQUIRED: ['pc_write_file', 'pc_launch_app', 'pc_run_command', 'pc_kill_process', 'pc_run_shell', 'pc_lock_screen', 'pc_job_start'],
  } as const
  assert.ok(Object.isFrozen(PC_DESKTOP_TOOL_RISK))
  assert.equal(Object.keys(PC_DESKTOP_TOOL_RISK).length, 26)
  for (const [riskTier, names] of Object.entries(levels)) {
    for (const name of names) {
      const risk = PC_DESKTOP_TOOL_RISK[name]
      assert.deepEqual(risk, { riskTier, readOnly: riskTier === 'L0_READ', reversible: riskTier !== 'L2_CONFIRM_REQUIRED' })
      assert.ok(Object.isFrozen(risk))
    }
  }
})

test('filesystem limits use defaults, integral values, and hard bounds', () => {
  assert.equal(clampPcFileBytes(), 256 * 1024)
  assert.equal(clampPcFileBytes(NaN), 256 * 1024)
  assert.equal(clampPcFileBytes(0), 1024)
  assert.equal(clampPcFileBytes(4096.9), 4096)
  assert.equal(clampPcFileBytes(3 * 1024 * 1024), 2 * 1024 * 1024)
  assert.equal(clampPcDirEntries(), 200)
  assert.equal(clampPcDirEntries(-5), 1)
  assert.equal(clampPcDirEntries(42.9), 42)
  assert.equal(clampPcDirEntries(501), 500)
})

test('classifies credential paths and destructive command variants across platforms', () => {
  for (const path of [
    'C:\\Users\\Owner\\.ssh\\id_rsa', '/home/owner/.gnupg/log', '/home/owner/.aws/config',
    '/Users/owner/.kube/config', '/home/owner/.npmrc', '/repo/.env.production', '/repo/credentials.json',
    'C:\\Users\\Owner\\ShilohNode\\companion-session.json', '/Users/owner/Library/Keychains/login.keychain-db',
    'C:\\Browser\\Profiles\\Default\\Login Data-journal', 'C:\\Browser\\User Data\\Local State',
    'C:\\Browser\\Default\\Network\\Cookies', '/etc/shadow', 'C:\\Windows\\System32\\config\\SAM',
  ]) assert.equal(classifyPcPathSensitivity(path), 'sensitive', path)
  assert.equal(classifyPcPathSensitivity('/project/src/env/file.ts'), 'normal')
  for (const command of [
    'sudo /bin/rm -fr ./generated', 'powershell -Command "Remove-Item -r ./old"',
    'cmd.exe /c rmdir /S /Q C:\\old', 'git -C project push -f origin main',
    'git.exe push --force-with-lease origin branch', 'git push origin +main',
    'Format-Volume -DriveLetter X', 'reg.exe delete HKCU\\Example /f',
    'echo hello > file', 'git reset --hard', 'cp --force source target',
  ]) assert.equal(isDestructiveCommandPattern(command), true, command)
  for (const command of ['git status', 'git push origin main', 'ffmpeg --version', 'npm run build']) {
    assert.equal(isDestructiveCommandPattern(command), false, command)
  }
})

test('protects both requested and canonical paths and skips sensitive search results', { timeout: 15_000 }, async t => {
  const root = await tempDirectory(t)
  const sensitive = path.join(root, '.ssh')
  const normal = path.join(root, 'normal')
  const alias = path.join(root, 'shortcut')
  const sensitiveAlias = path.join(root, '.aws')
  const custom = path.join(root, 'custom-token.txt')
  await Promise.all([mkdir(sensitive), mkdir(normal), writeFile(custom, 'synthetic token')])
  const secret = path.join(sensitive, 'notes.txt')
  const publicPath = path.join(normal, 'notes.txt')
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir'
  await Promise.all([
    writeFile(secret, 'synthetic sensitive text'), writeFile(publicPath, 'synthetic ordinary text'),
    symlink(sensitive, alias, linkKind), symlink(normal, sensitiveAlias, linkKind),
  ])
  const invoke = await startDirectNode(t, { protectedPaths: [custom] })
  for (const target of [secret, path.join(alias, 'notes.txt'), path.join(sensitiveAlias, 'notes.txt'), custom]) {
    assertFailed(await invoke('pc_read_file', { path: target }), /SENSITIVE_PATH_APPROVAL_REQUIRED/u)
  }
  assertFailed(await invoke('pc_read_file', { path: secret, sensitiveReadApproved: true }), /Unexpected/u)
  assertFailed(await invoke('pc_list_dir', { path: alias }), /SENSITIVE_PATH_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_stat_path', { path: secret, sha256: true }), /SENSITIVE_PATH_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_search_files', { path: alias, query: 'notes' }), /SENSITIVE_PATH_APPROVAL_REQUIRED/u)
  const ordinary = await invoke('pc_search_files', { path: root, query: 'notes' })
  const listing = JSON.parse((await invoke('pc_list_dir', { path: root })).content)
  assert.ok(listing.entries.every(({ name }: { name: string }) => !['.ssh', '.aws', 'custom-token.txt'].includes(name)))
  assert.equal(ordinary.status, 'succeeded', ordinary.content)
  assert.deepEqual(JSON.parse(ordinary.content).matches.map((match: { path: string }) => match.path), [publicPath])
  const approved = await invoke('pc_read_file', { path: secret }, { sensitiveReadApproved: true })
  assert.equal(JSON.parse(approved.content).content, 'synthetic sensitive text')
  const approvedSearch = await invoke('pc_search_files', { path: alias, query: 'notes' }, { sensitiveReadApproved: true })
  assert.deepEqual(JSON.parse(approvedSearch.content).matches.map((match: { path: string }) => match.path), [secret])
})

test('validates canonical lease paths before writing, launching, and executing', { timeout: 15_000 }, async t => {
  const root = await tempDirectory(t)
  const workspace = path.join(root, 'workspace')
  const outside = path.join(root, 'outside')
  const shortcut = path.join(workspace, 'redirect')
  await Promise.all([mkdir(workspace), mkdir(outside)])
  await symlink(outside, shortcut, process.platform === 'win32' ? 'junction' : 'dir')
  const calls: (string | undefined)[] = []
  const invoke = await startDirectNode(t, {
    launchApp(_appName, _timeout, cwd) { calls.push(cwd) },
    runCommand() { calls.push('command'); return { stdout: 'ok', stderr: '' } },
    runShell(_command, cwd) { calls.push(cwd); return { exitCode: 0, stdout: 'ok', stderr: '', truncated: false } },
  })
  const lease = { leaseWorkingDir: workspace }
  assertFailed(await invoke('pc_write_file', { path: path.join(shortcut, 'outside.txt'), content: 'fixture' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_launch_app', { appName: 'Fixture', cwd: shortcut }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_shell', { command: 'git status', cwd: shortcut }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_job_start', { executable: process.execPath, args: ['--version'], cwd: shortcut }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_launch_app', { appName: 'redirect/Fixture.exe' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_command', { executable: 'redirect/fixture.exe' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_command', { executable: 'fixture', args: ['--output=redirect/result.txt'] }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_job_start', { executable: 'fixture', args: ['redirect/result.txt'] }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_shell', { command: 'fixture "redirect/file with spaces.txt"' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_shell', { command: 'fixture $OutputPath' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_run_shell', { command: 'git push --force' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assertFailed(await invoke('pc_launch_app', { appName: 'Fixture' }, { leaseWorkingDir: shortcut }), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  const file = path.join(workspace, 'new.txt')
  assert.equal((await invoke('pc_write_file', { path: file, content: 'fixture' }, lease)).status, 'succeeded')
  assertFailed(await invoke('pc_write_file', { path: file, content: 'replacement' }, lease), /LEASE_SCOPE_APPROVAL_REQUIRED/u)
  assert.equal(await readFile(file, 'utf8'), 'fixture')
  assert.equal((await invoke('pc_launch_app', { appName: 'Fixture' }, lease)).status, 'succeeded')
  assert.equal((await invoke('pc_run_shell', { command: 'git status' }, lease)).status, 'succeeded')
  assert.equal((await invoke('pc_run_command', { executable: 'fixture', args: ['--output=./result.txt'] }, lease)).status, 'succeeded')
  assert.deepEqual(calls, [workspace, workspace, 'command'])
})

test('probes software, limits single-argument help, and verifies generated files', { timeout: 15_000 }, async t => {
  const root = await tempDirectory(t)
  const file = path.join(root, 'output.txt')
  await writeFile(file, 'hello')
  const invoke = await startDirectNode(t)
  const discover = await invoke('pc_discover_software', { query: 'node', limit: 3 })
  assert.equal(discover.status, 'succeeded', discover.content)
  assert.ok(JSON.parse(discover.content).candidates.length <= 3)
  if (process.platform === 'win32') assert.ok(JSON.parse(discover.content).candidates.some((candidate: { name: string }) => /node/i.test(candidate.name)))
  const version = await invoke('pc_inspect_tool_help', { executable: process.execPath, argument: '--version' })
  assert.equal(version.status, 'succeeded', version.content)
  assert.equal(JSON.parse(version.content).stdout.trim(), process.version)
  const help = await invoke('pc_inspect_tool_help', { executable: process.execPath })
  assert.equal(help.status, 'succeeded', help.content)
  const { stdout, stderr, truncated } = JSON.parse(help.content)
  assert.ok(Buffer.byteLength(stdout + stderr) <= 8192)
  assert.equal(truncated, true)
  assertFailed(await invoke('pc_inspect_tool_help', { executable: process.execPath, argument: ['--help', '-e'] }), /fixed help/u)
  const stat = await invoke('pc_stat_path', { path: file, sha256: true })
  assert.equal(stat.status, 'succeeded', stat.content)
  assert.deepEqual(JSON.parse(stat.content), {
    path: file, exists: true, kind: 'file', sizeBytes: 5, mtimeMs: JSON.parse(stat.content).mtimeMs,
    sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  })
  const missing = path.join(root, 'missing.txt')
  assert.deepEqual(JSON.parse((await invoke('pc_stat_path', { path: missing })).content), { path: missing, exists: false })
})

test('desktop job tools start, list, and stop the same managed process', { timeout: 15_000 }, async t => {
  const cwd = await tempDirectory(t)
  const invoke = await startDirectNode(t, { stateDir: cwd })
  const started = await invoke('pc_job_start', {
    executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 12000)'], cwd, timeoutMs: 8_000,
  })
  assert.equal(started.status, 'succeeded', started.content)
  const { jobId } = JSON.parse(started.content)
  assert.equal(typeof jobId, 'string')
  const listing = await invoke('pc_job_status', {})
  assert.equal(listing.status, 'succeeded', listing.content)
  assert.equal(JSON.parse(listing.content).jobs[0].jobId, jobId)
  const stopped = await invoke('pc_job_stop', { jobId })
  assert.equal(stopped.status, 'succeeded', stopped.content)
  const status = await invoke('pc_job_status', { jobId, cursor: 0, limitBytes: 32 })
  assert.equal(status.status, 'succeeded', status.content)
  assert.equal(JSON.parse(status.content).state, 'stopped')
})

test('Windows software discovery includes common installation and Start Menu directories', {
  timeout: 15_000, skip: process.platform !== 'win32',
}, async t => {
  const root = await tempDirectory(t)
  const apps = path.join(root, 'Program Files')
  const menuRoot = path.join(root, 'roaming')
  const application = path.join(apps, 'FixtureSoftware', 'FixtureSoftwarePortable.exe')
  const shortcut = path.join(menuRoot, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'FixtureSoftware.lnk')
  await Promise.all([mkdir(path.dirname(application), { recursive: true }), mkdir(path.dirname(shortcut), { recursive: true })])
  await Promise.all([writeFile(application, 'fixture'), writeFile(shortcut, 'fixture')])
  const oldPrograms = process.env.ProgramW6432
  const oldAppData = process.env.APPDATA
  process.env.ProgramW6432 = apps
  process.env.APPDATA = menuRoot
  t.after(() => {
    if (oldPrograms === undefined) delete process.env.ProgramW6432
    else process.env.ProgramW6432 = oldPrograms
    if (oldAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = oldAppData
  })
  const invoke = await startDirectNode(t)
  const discovered = await invoke('pc_discover_software', { query: 'FixtureSoftware', limit: 5 })
  assert.equal(discovered.status, 'succeeded', discovered.content)
  const paths = JSON.parse(discovered.content).candidates.map((entry: { path: string; source: string }) => [entry.path, entry.source])
  assert.ok(paths.some(([found, source]: string[]) => found === application && source === 'program_files'))
  assert.ok(paths.some(([found, source]: string[]) => found === shortcut && source === 'start_menu'))
})

test('canonical path matching checks directory boundaries, Windows casing, and control characters', () => {
  assert.equal(isPathWithinCanonicalRoots('/tmp/root', ['/tmp/root']), true)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root/doc.txt', ['/tmp/root']), true)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root/doc.txt', ['/tmp/root/']), true)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root2', ['/tmp/root']), false)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root\0/doc.txt', ['/tmp/root']), false)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root/\n', ['/tmp/root']), false)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root\\sibling', ['/tmp/root']), false)
  assert.equal(isPathWithinCanonicalRoots('/tmp/root', []), false)
  assert.equal(isPathWithinCanonicalRoots('C:\\Work\\Notes.txt', ['c:/work'], true), true)
  assert.equal(isPathWithinCanonicalRoots('C:\\Work\\Notes.txt', ['c:/work']), false)
  assert.equal(isPathWithinCanonicalRoots('C:\\Worker\\Notes.txt', ['c:\\work'], true), false)
  assert.equal(isPathWithinCanonicalRoots('C:\\Work\\Notes.txt', ['C:\\']), true)
  assert.equal(isPathWithinCanonicalRoots('\\\\server\\share\\note.txt', ['\\\\SERVER\\SHARE'], true), true)
})

test('application launches validate names independently of legacy lists', () => {
  assert.equal(validateAppLaunchName('Example Notes', ['Example Notes']), 'Example Notes')
  for (const list of [undefined, [], ['example notes'], ['Example Notes Pro']]) {
    assert.equal(validateAppLaunchName('Example Notes', list), 'Example Notes')
  }
  for (const name of ['', ' ', 'Example\0Notes', 'Example\nNotes', 'a'.repeat(257)]) {
    assert.throws(() => validateAppLaunchName(name, [name]), /Invalid application/u)
  }
})

test('legacy command IDs allow new executables and argv with hard limits and control character checks', () => {
  const allowedCommands = [
    { id: 'status', executable: 'git', baseArgs: ['status'] },
    { id: 'inspect', executable: 'inspect', baseArgs: ['--'], allowExtraArgs: true, maxExtraArgs: 2 },
    { id: 'report', executable: 'report', allowExtraArgs: true },
    { id: 'unsafe-base', executable: 'inspect', baseArgs: ['bad\nvalue'] },
  ] as const
  assert.deepEqual(resolveAllowedCommand({ commandId: 'status', allowedCommands }), { executable: 'git', args: ['status'] })
  assert.deepEqual(resolveAllowedCommand({ commandId: 'inspect', allowedCommands, extraArgs: ['one & two', 'three; four'] }), {
    executable: 'inspect', args: ['--', 'one & two', 'three; four'],
  })
  assert.deepEqual(resolveAllowedCommand({ commandId: 'unlisted', allowedCommands }), { executable: 'unlisted', args: [] })
  assert.deepEqual(resolveAllowedCommand({ commandId: 'status', allowedCommands, extraArgs: ['--porcelain'] }).args, ['status', '--porcelain'])
  assert.equal(resolveAllowedCommand({ commandId: 'inspect', allowedCommands, extraArgs: ['1', '2', '3'] }).args.length, 4)
  assert.equal(resolveAllowedCommand({ commandId: 'report', allowedCommands, extraArgs: Array(64).fill('x') }).args.length, 64)
  assert.throws(() => resolveAllowedCommand({ commandId: 'report', allowedCommands, extraArgs: Array(65).fill('x') }), /Too many/u)
  assert.throws(() => resolveAllowedCommand({ commandId: 'report', allowedCommands, extraArgs: ['bad\0value'] }), /Invalid command argument/u)
  assert.throws(() => resolveAllowedCommand({ commandId: 'unsafe-base', allowedCommands }), /Invalid command argument/u)
})

test('file tools follow local canonical paths and enforce byte and directory entry limits', async t => {
  const directory = await tempDirectory(t)
  const allowed = path.join(directory, 'allowed')
  const outside = path.join(directory, 'allowed-evil')
  const alias = path.join(directory, 'configured-root')
  const junctionType = process.platform === 'win32' ? 'junction' : 'dir'
  await Promise.all([mkdir(allowed), mkdir(outside)])
  await symlink(allowed, alias, junctionType)
  const insideFile = path.join(allowed, 'notes.txt')
  const outsideFile = path.join(outside, 'private.txt')
  const largeFile = path.join(allowed, 'large.txt')
  const escape = path.join(allowed, 'escape')
  const initial = 'hello 世界\n'
  await Promise.all([
    writeFile(insideFile, initial),
    writeFile(outsideFile, 'private'),
    mkdir(path.join(allowed, 'nested')),
  ])
  const { gateway } = await startLoopback(t, {
    allowlist: { allowedRoots: [path.join(directory, 'missing'), alias], maxFileBytes: 1024, maxDirEntries: 2 },
  })
  const list = (directory: string) => deviceTool(gateway, 'pc_list_dir').execute({ path: directory }, ownerContext)
  const read = (file: string) => deviceTool(gateway, 'pc_read_file').execute({ path: file }, ownerContext)
  const write = (file: string, content: string) => deviceTool(gateway, 'pc_write_file').execute({ path: file, content }, approvedOwnerContext)

  const listed = await list(alias)
  assert.equal(listed.status, 'succeeded', listed.content)
  const listing = JSON.parse(listed.content) as { path: string; entries: PcDesktopFileEntry[]; truncated: boolean }
  assert.equal(listing.path, allowed)
  assert.equal(listing.truncated, false)
  assert.deepEqual(listing.entries.map(({ name, kind }) => [name, kind]).sort(), [['nested', 'directory'], ['notes.txt', 'file']])
  assert.equal(listing.entries.find(entry => entry.name === 'notes.txt')?.sizeBytes, Buffer.byteLength(initial))
  const readInside = await read(path.join(alias, 'notes.txt'))
  assert.equal(readInside.status, 'succeeded', readInside.content)
  assert.deepEqual(JSON.parse(readInside.content), { path: insideFile, content: initial, sizeBytes: Buffer.byteLength(initial) })
  if (process.platform === 'win32') {
    assert.equal((await read(insideFile.toUpperCase())).status, 'succeeded')
    assertFailed(await read('\\\\127.0.0.1\\unconfigured\\notes.txt'), /SENSITIVE_PATH_APPROVAL_REQUIRED|approval/u)
    assertFailed(await write(insideFile + ':stream', 'blocked'), /Invalid path/u)
  } else {
    const backslashSibling = path.join(directory, 'allowed\\sibling')
    await writeFile(backslashSibling, 'private')
    assert.equal((await read(backslashSibling)).status, 'succeeded')
  }

  const newFile = path.join(allowed, 'created.txt')
  const atLimit = 'é'.repeat(512)
  assert.equal((await write(path.join(alias, 'created.txt'), atLimit)).status, 'succeeded')
  assert.equal(await readFile(newFile, 'utf8'), atLimit)
  assert.equal((await read(newFile)).status, 'succeeded')
  assert.equal((await write(insideFile, '')).status, 'succeeded')
  assert.equal(await readFile(insideFile, 'utf8'), '')
  assert.deepEqual((await readdir(allowed)).sort(), ['created.txt', 'nested', 'notes.txt'])
  const capped = await list(allowed)
  assert.equal(capped.status, 'succeeded')
  assert.equal(JSON.parse(capped.content).entries.length, 2)
  assert.equal(JSON.parse(capped.content).truncated, true)

  await writeFile(largeFile, atLimit + 'é')
  await symlink(outside, escape, junctionType)
  const traversal = `${allowed}${path.sep}..${path.sep}allowed-evil${path.sep}private.txt`
  assertFailed(await read(traversal), /Invalid path/u)
  assertFailed(await write(traversal, 'blocked'), /Invalid path/u)
  assert.equal((await read(outsideFile)).status, 'succeeded')
  assert.equal((await list(escape)).status, 'succeeded')
  assert.equal((await read(path.join(escape, 'private.txt'))).status, 'succeeded')
  assert.equal((await write(path.join(escape, 'new.txt'), 'outside')).status, 'succeeded')
  assertFailed(await write(escape, 'blocked'), /symbolic link/u)
  assertFailed(await read(largeFile), /byte limit/u)
  assertFailed(await write(newFile, atLimit + 'é'), /byte limit/u)
  assert.equal(await readFile(newFile, 'utf8'), atLimit)
  assert.equal(await readFile(outsideFile, 'utf8'), 'private')
})

test('disabled screen capture is omitted from auth capabilities and refuses direct invocations', { timeout: 5000 }, async t => {
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  const connector = createLoopbackDeviceConnector(gateway, device.deviceId)
  let deliver!: (frame: DeviceGatewayFrame) => void
  let receive!: (frame: Extract<DeviceGatewayFrame, { type: 'tool_result' }>) => void
  const result = new Promise<Extract<DeviceGatewayFrame, { type: 'tool_result' }>>(resolve => { receive = resolve })
  let captures = 0
  const node = createPcDesktopNode({
    ...device, token, allowlist: { allowScreenCapture: false },
    captureScreen() {
      captures++
      return { mime: 'image/png', base64: '', capturedAt: 1000 }
    },
    async connectTransport(handlers) {
      deliver = handlers.onFrame
      const transport = await connector(handlers)
      return {
        ...transport,
        send(frame) {
          if (frame.type === 'tool_result') receive(frame)
          return transport.send(frame)
        },
      }
    },
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())
  assert.ok(!node.getStatus().capabilities.some(tool => tool.name === 'pc_capture_screen'))
  assert.ok(!gateway.listConnectedDevices()[0]?.capabilities.some(tool => tool.name === 'pc_capture_screen'))
  deliver({ type: 'invoke_tool', requestId: 'capture-01', toolName: 'pc_capture_screen', argumentsJson: '{}', timeoutMs: 1000 })
  const frame = await result
  assert.equal(frame.requestId, 'capture-01')
  assertFailed(frame, /capture is disabled/u)
  assert.equal(captures, 0)
})

test('enabled screen capture advertises a read capability and returns its adapter result', async t => {
  const image = { mime: 'image/png', width: 1, height: 1, base64: 'cG5n', capturedAt: 1000 } as const
  let captures = 0
  const { gateway } = await startLoopback(t, {
    allowlist: { allowScreenCapture: true },
    captureScreen: () => {
      captures++
      return image
    },
  })
  const capture = deviceTool(gateway, 'pc_capture_screen')
  assert.equal(capture.riskTier, 'L0_READ')
  assertFailed(await capture.execute({ extra: true }, ownerContext), /Unexpected/u)
  const result = await capture.execute({}, ownerContext)
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(JSON.parse(result.content), image)
  assert.equal(captures, 1)
})

test('desktop tools reject unexpected, missing, oversized, and mistyped arguments', async t => {
  const window = { appName: 'Editor', title: 'Notes', pid: 42, capturedAt: 1000 }
  const notifications: string[][] = []
  const { gateway } = await startLoopback(t, {
    readSystemInfo: () => ({ hostname: 'desktop' }),
    readClipboard: () => 'Clipboard text\n',
    readActiveWindow: () => window,
    notifyDesktop: (title, message) => { notifications.push([title, message]) },
    launchApp: () => {},
  })
  const invoke = (name: PcDesktopToolName, args: Record<string, unknown> = {}) => deviceTool(gateway, name).execute(args, approvedOwnerContext)
  const expected = [
    ['pc_system_info', { hostname: 'desktop' }],
    ['pc_clipboard_read', { text: 'Clipboard text\n' }],
    ['pc_active_window', window],
  ] as const
  for (const [name, payload] of expected) {
    const tool = deviceTool(gateway, name)
    assert.equal(tool.parameters.additionalProperties, false)
    assertFailed(await invoke(name, { extra: true }), /Unexpected/u)
    const result = await invoke(name)
    assert.equal(result.status, 'succeeded')
    assert.deepEqual(JSON.parse(result.content), payload)
  }
  assertFailed(await invoke('pc_list_dir'), /Missing/u)
  assertFailed(await invoke('pc_read_file', { path: 42 }), /Invalid path/u)
  assertFailed(await invoke('pc_write_file', { path: 'test', content: null }), /Invalid file content/u)
  assertFailed(await invoke('pc_clipboard_write', { text: ['hello'] }), /Invalid clipboard text/u)
  assertFailed(await invoke('pc_clipboard_write', { text: 'foo\0bar' }), /Invalid clipboard text/u)
  assertFailed(await invoke('pc_clipboard_write', { text: 'é'.repeat(131_073) }), /byte limit/u)
  assertFailed(await invoke('pc_notify_desktop', { title: 'Title', message: 'é'.repeat(1025) }), /byte limit/u)
  assert.equal((await invoke('pc_launch_app', { appName: 'Editor' })).status, 'succeeded')
  assertFailed(await invoke('pc_launch_app', { appName: 17 }), /Invalid application name/u)
  assert.equal((await invoke('pc_notify_desktop', { title: 'Title', message: 'Hello!' })).status, 'succeeded')
  assert.deepEqual(notifications, [['Title', 'Hello!']])
})

test('command invocation supports legacy aliases and unrestricted structured argv', async t => {
  const calls: { executable: string; args: readonly string[]; timeoutMs: number }[] = []
  const { gateway } = await startLoopback(t, {
    allowlist: { allowedCommands: [
      { id: 'status', executable: 'git', baseArgs: ['status'] },
      { id: 'show', executable: 'git', baseArgs: ['show', '--'], allowExtraArgs: true, maxExtraArgs: 1 },
    ] },
    runCommand(executable, args, timeoutMs) {
      calls.push({ executable, args, timeoutMs })
      return { stdout: 'done\n', stderr: '' }
    },
  })
  const execute = (args: Record<string, unknown>) => deviceTool(gateway, 'pc_run_command').execute(args, approvedOwnerContext)
  assertFailed(await execute({ commandId: 'status', command: 'git status' }), /Unexpected/u)
  assertFailed(await execute({ commandId: 'show', extraArgs: 'file.txt' }), /Invalid command arguments/u)
  assertFailed(await execute({ commandId: 'show', extraArgs: [17] }), /Invalid command argument/u)
  assertFailed(await execute({ commandId: 'show', extraArgs: ['bad\narg'] }), /Invalid command argument/u)
  assertFailed(await execute({ commandId: 'show', extraArgs: ['é'.repeat(2049)] }), /byte limit/u)
  assert.deepEqual(calls, [])
  const literal = 'name with spaces & | ; $HOME'
  const result = await execute({ commandId: 'show', extraArgs: [literal] })
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(JSON.parse(result.content), { stdout: 'done\n', stderr: '' })
  assert.equal((await execute({ executable: 'new-tool', args: [literal] })).status, 'succeeded')
  assert.equal((await execute({ commandId: 'new-tool', extraArgs: [literal] })).status, 'succeeded')
  assert.equal((await execute({ commandId: 'status', extraArgs: ['--help'] })).status, 'succeeded')
  assert.deepEqual(calls, [
    { executable: 'git', args: ['show', '--', literal], timeoutMs: 30_000 },
    { executable: 'new-tool', args: [literal], timeoutMs: 30_000 },
    { executable: 'new-tool', args: [literal], timeoutMs: 30_000 },
    { executable: 'git', args: ['status', '--help'], timeoutMs: 30_000 },
  ])
})

test('default command runner preserves shell metacharacters as literal argv', async t => {
  const { gateway } = await startLoopback(t, {
    allowlist: { allowedCommands: [{
      id: 'echo-argv', executable: process.execPath, allowExtraArgs: true,
      baseArgs: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--'],
    }] },
  })
  const extraArgs = ['with spaces', 'a&b|c;d', '$HOME', 'a"b']
  const result = await deviceTool(gateway, 'pc_run_command').execute({ commandId: 'echo-argv', extraArgs }, approvedOwnerContext)
  assert.equal(result.status, 'succeeded', result.content)
  assert.deepEqual(JSON.parse(JSON.parse(result.content).stdout), extraArgs)
})

test('the Windows launch adapter starts an executable without configuration and reports spawn failures', async t => {
  const directory = await tempDirectory(t)
  const missingApp = path.join(directory, 'missing.exe')
  const { gateway } = await startLoopback(t)
  const launch = deviceTool(gateway, 'pc_launch_app')
  const result = await launch.execute({ appName: process.execPath, cwd: directory }, approvedOwnerContext)
  assert.equal(result.status, 'succeeded', result.content)
  assertFailed(await launch.execute({ appName: missingApp }, approvedOwnerContext), /Desktop command failed/u)
})

test('kernel dispatches Owner L0 and L1 directly, approves each L2 once, and quarantines Public', async t => {
  const root = await tempDirectory(t)
  const file = path.join(root, 'notes.txt')
  await writeFile(file, 'before')
  const invocations: string[] = []
  const clipboard: string[] = []
  const launched: string[] = []
  const commands: (readonly string[])[] = []
  const { gateway } = await startLoopback(t, {
    allowlist: {
      allowedRoots: [root], allowedApps: ['Editor'], allowScreenCapture: true,
      allowedCommands: [{ id: 'status', executable: 'git', baseArgs: ['status'] }],
    },
    writeClipboard: text => { clipboard.push(text) },
    launchApp: name => { launched.push(name) },
    runCommand: (command, args) => {
      commands.push([command, ...args])
      return { stdout: 'clean', stderr: '' }
    },
  }, frame => {
    if (frame.type === 'invoke_tool') invocations.push(frame.toolName)
  })
  const projected = gateway.projectKernelTools({ ownerUserId: device.ownerUserId })
  assert.equal(projected.length, Object.keys(PC_DESKTOP_TOOL_RISK).length)
  assert.deepEqual(gateway.projectKernelTools({ ownerUserId: 'someone-else' }), [])

  const storage = createSqliteUnifiedStorage({ now: 1000 })
  t.after(() => storage.close())
  const publicScope = { trustDomain: 'public', agentId, scopeKind: 'group', scopeId: 'public-01' } as const
  const argsFor = (tool: PcDesktopToolName, args: Record<string, unknown>) => ({
    name: buildDeviceKernelToolName(device.deviceId, tool), argumentsDelta: JSON.stringify(args),
  })
  let calls: readonly { name: string; argumentsDelta: string }[] = []
  let offeredTools: readonly string[] = []
  const kernel = createAgentKernel({
    storage,
    modelProvider: {
      async *streamCompletion(request) {
        if (request.messages.some(message => message.role === 'tool')) {
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        offeredTools = request.tools?.map(tool => tool.function.name) ?? []
        for (const [index, call] of calls.entries()) {
          yield { type: 'tool_call_delta', index, id: `tool-${index}`, ...call }
        }
        yield { type: 'done', finishReason: 'tool_calls' }
      },
    },
    defaultModel: 'test-model',
    baseSystemPrompt: 'Test desktop operations.',
    maxToolRounds: 2,
    now: () => 1000,
    toolResolver: ({ scope }) => scope.trustDomain === 'owner' ? projected : [],
  })

  let turnNumber = 0
  async function runTurn(scope = ownerContext.scope) {
    const results: Extract<KernelStreamEvent, { type: 'tool_call_result' }>[] = []
    const turn = await kernel.runTurn({
      turnId: `pc-turn-${++turnNumber}`, platform: ownerContext.platform, scope,
      senderId: scope.trustDomain === 'owner' ? device.ownerUserId : 'visitor',
      senderName: scope.trustDomain === 'owner' ? 'Owner' : 'Visitor',
      text: 'Run the selected desktop operation.', directlyAddressed: true, occurredAt: 1000,
    }, event => {
      if (event.type === 'tool_call_result') results.push(event)
    })
    return { turn, results }
  }

  calls = [argsFor('pc_read_file', { path: file }), argsFor('pc_clipboard_write', { text: 'Owner text' })]
  const direct = await runTurn()
  assert.equal(direct.turn.status, 'completed', direct.turn.errorMessage)
  assert.equal(direct.turn.toolCallsExecuted, 2)
  assert.deepEqual(direct.turn.pendingApprovals, [])
  assert.deepEqual(offeredTools, projected.map(tool => tool.name))
  assert.deepEqual(direct.results.map(result => result.status), ['succeeded', 'succeeded'])
  assert.equal(JSON.parse(direct.results[0]!.content).content, 'before')
  assert.deepEqual(clipboard, ['Owner text'])

  for (const [tool, args] of [
    ['pc_run_command', { commandId: 'status' }],
    ['pc_write_file', { path: file, content: 'after' }],
    ['pc_launch_app', { appName: 'Editor' }],
  ] as const) {
    calls = [argsFor(tool, args)]
    const before = invocations.length
    const { turn } = await runTurn()
    assert.equal(turn.status, 'awaiting_approval')
    assert.equal(turn.toolCallsExecuted, 0)
    assert.equal(invocations.length, before)
    assert.equal(turn.pendingApprovals.length, 1)
    const pending = turn.pendingApprovals[0]
    assert.ok(pending)
    assert.equal(pending.toolName, calls[0]?.name)
    const approve = () => kernel.approvePendingAction(pending.commitmentId, { approvedBy: device.ownerUserId })
    const approvals = await Promise.all([approve(), approve()])
    assert.deepEqual(approvals.map(result => result.status).sort(), ['executed', 'not_awaiting_approval'])
    assert.deepEqual(invocations.slice(before), [tool])
  }
  assert.deepEqual(commands, [['git', 'status']])
  assert.deepEqual(launched, ['Editor'])
  assert.equal(await readFile(file, 'utf8'), 'after')

  calls = projected.map(({ name }) => ({ name, argumentsDelta: '{}' }))
  const beforePublic = invocations.length
  const publicTurn = await runTurn(publicScope)
  assert.deepEqual(offeredTools, [])
  assert.equal(publicTurn.turn.toolCallsExecuted, 0)
  assert.deepEqual(publicTurn.turn.pendingApprovals, [])
  assert.equal(publicTurn.results.length, projected.length)
  for (const result of publicTurn.results) assertFailed(result, /Unknown tool/u)
  assertFailed(await deviceTool(gateway, 'pc_read_file').execute({ path: file }, {
    ...ownerContext, trustDomain: 'public', scope: publicScope,
  }), /owner authority/u)
  assert.equal(invocations.length, beforePublic)
})

test('reverse WebSocket authenticates, invokes tools, replies to heartbeats, and honors revocation', { timeout: 7000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    return new Promise<void>(resolve => server.close(() => resolve()))
  })
  const gateway = createDeviceNodeGateway()
  const { token } = gateway.issuePairingTicket(device)
  server.on('connection', socket => attachWsSocketToGateway({ gateway, socket }))
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const node = createPcDesktopNode({
    ...device, token,
    readSystemInfo: () => ({ hostname: 'desktop' }),
    connectTransport: handlers => createWsDeviceClientTransport({ url: `ws://127.0.0.1:${address.port}`, ...handlers }),
  })
  t.after(() => node.disconnect())
  assert.ok(await node.connect())
  assert.equal(node.getStatus().connected, true)
  const result = await deviceTool(gateway, 'pc_system_info').execute({}, ownerContext)
  assert.equal(result.status, 'succeeded')
  assert.deepEqual(JSON.parse(result.content), { hostname: 'desktop' })
  const [socket] = server.clients
  assert.ok(socket)
  const reply = once(socket, 'message')
  socket.send(JSON.stringify({ type: 'heartbeat_ping', ts: 42 }))
  const [pong] = await reply
  assert.deepEqual(JSON.parse(pong.toString()), { type: 'heartbeat_pong', ts: 42 })
  const closed = once(socket, 'close')
  assert.equal(gateway.revokeDevice(device.deviceId, 'owner_revoked'), true)
  await closed
  assert.equal(node.getStatus().connected, false)
  assert.equal(await node.connect(), false)
  assert.deepEqual(gateway.listConnectedDevices(), [])
})

test('loopback reconnects with the rotated session token and rejects bad credentials', async t => {
  const { gateway, node } = await startLoopback(t)
  node.disconnect()
  assert.deepEqual(gateway.listConnectedDevices(), [])
  assert.ok(await node.connect())
  assert.equal(node.getStatus().connected, true)

  const rejected = createPcDesktopNode({
    ...device, token: 'invalid-token', connectTransport: createLoopbackDeviceConnector(gateway, device.deviceId),
  })
  t.after(() => rejected.disconnect())
  assert.equal(await rejected.connect(), false)
  assert.equal(rejected.getStatus().connected, false)
  assert.equal(gateway.listConnectedDevices().length, 1)
})

test('PC desktop CLI prints help and rejects a token passed on the command line', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/run-pc-desktop-node.mjs', ...args], {
    encoding: 'utf8', timeout: 5000,
  })
  const help = run('--help')
  assert.ifError(help.error)
  assert.equal(help.status, 0, help.stderr)
  for (const flag of [
    'Usage', '--url', '--device-id', '--token-env', '--name', '--platform', '--allowed-roots', '--allowed-apps', '--allow-screen-capture',
    '--allow-shell-commands',
  ]) {
    assert.ok(help.stdout.includes(flag), `Missing help text for ${flag}`)
  }
  const rejected = run('--token', 'test-token')
  assert.ifError(rejected.error)
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /Invalid PC desktop options/u)
})
