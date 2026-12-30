import { execFile } from 'node:child_process'
import { constants, realpath as nativeRealpath } from 'node:fs'
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { publicCloneHost, withWorkspaceCloneProxy } from './platformWorkspaceEgress.js'

const exec = promisify(execFile)
const realpathNative = promisify(nativeRealpath.native)
const windows = process.platform === 'win32'
const nullFile = windows ? 'NUL' : '/dev/null'
const reparseCache = new Map<string, string>()
let gitExecutable: Promise<string> | undefined
export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
export const samePath = (a: string, b: string) => windows ? path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase() : path.normalize(a) === path.normalize(b)
export function contains(root: string, child: string) {
  const relative = path.relative(root, child)
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export async function safePath(location: string, type: 'directory' | 'file') {
  if (!path.isAbsolute(location) || /[\u0000-\u001f\u007f]/u.test(location) || location !== path.resolve(location)) throw new Error('workspace_path_invalid')
  if (windows && (!/^[a-z]:\\/iu.test(location) || location.slice(3).split('\\').some(segment =>
    /[:<>"|?*]|[. ]$/u.test(segment) || /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu.test(segment)))) throw new Error('workspace_path_invalid')
  const observed = await lstat(location, { bigint: true })
  if ((type === 'file' ? !observed.isFile() || observed.nlink !== 1n : !observed.isDirectory()) ||
    !samePath(location, await realpath(location))) throw new Error('workspace_path_untrusted')
  for (let cursor = location; ; cursor = path.dirname(cursor)) {
    const before = await lstat(cursor, { bigint: true })
    if (before.isSymbolicLink() || (cursor !== location && !before.isDirectory())) throw new Error('workspace_path_untrusted')
    if (windows) {
      if (!samePath(cursor, await realpathNative(cursor))) throw new Error('workspace_path_untrusted')
      const signature = `${before.dev}:${before.ino}:${before.ctimeNs}:${before.mode}`
      if (reparseCache.get(cursor) !== signature) {
        const system = process.env.SystemRoot ?? 'C:\\Windows'
        const output = await exec(path.join(system, 'System32', 'fsutil.exe'), ['reparsepoint', 'query', cursor], {
          encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 16384,
        }).catch((error: NodeJS.ErrnoException & { stdout?: string; stderr?: string }) => error)
        if (!('code' in output) || Number(output.code) !== 1 || !/\b4390\b/u.test((output.stdout ?? '') + (output.stderr ?? ''))) {
          throw new Error('workspace_reparse_unverified')
        }
        if (reparseCache.size > 1024) reparseCache.clear()
        reparseCache.set(cursor, signature)
      }
    } else {
      const uid = BigInt(process.getuid!())
      if ((before.uid !== uid && before.uid !== 0n) ||
          ((before.mode & 0o022n) !== 0n && !(before.uid === 0n && (before.mode & 0o1000n) !== 0n))) {
        throw new Error('workspace_path_permissions')
      }
    }
    const after = await lstat(cursor, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode) throw new Error('workspace_path_changed')
    if (path.dirname(cursor) === cursor) break
  }
  const after = await lstat(location, { bigint: true })
  if (after.dev !== observed.dev || after.ino !== observed.ino) throw new Error('workspace_path_changed')
  return { path: location, identity: `${observed.dev}:${observed.ino}` }
}

const windowsIdleScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class ShilohIdle {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
    IntPtr security, uint disposition, uint flags, IntPtr template);
  public static bool Check(string path, int depth, ref int remaining) {
    if (--remaining < 0 || depth > 64) return false;
    var attributes = File.GetAttributes(path);
    if ((attributes & FileAttributes.ReparsePoint) != 0) return false;
    using (var handle = CreateFileW(path, 0x80000000, 0, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (handle.IsInvalid || File.GetAttributes(path) != attributes) return false;
    }
    if ((attributes & FileAttributes.Directory) != 0)
      foreach (var child in Directory.EnumerateFileSystemEntries(path))
        if (!Check(child, depth + 1, ref remaining)) return false;
    return true;
  }
  public static bool Check(string path) {
    int remaining = 20000;
    return Check(path, 0, ref remaining);
  }
}
'@
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
$root = [Console]::ReadLine()
if (![ShilohIdle]::Check($root)) { exit 3 }
[Console]::WriteLine('idle')
`

export async function verifyWindowsWorkspaceIdle(root: string) {
  if (!windows) return true
  await safePath(root, 'directory')
  const file = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const code = Buffer.from(windowsIdleScript, 'utf16le').toString('base64')
  return new Promise<boolean>(resolve => {
    const child = execFile(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', code], {
      encoding: 'utf8', windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024,
    }, (error, stdout) => resolve(!error && stdout.trim() === 'idle'))
    child.stdin?.on('error', () => resolve(false))
    child.stdin?.end(root + '\n')
  })
}

export function normalizeWorkspaceRemote(remote: string) {
  if (typeof remote !== 'string' || Buffer.byteLength(remote) > 1024 || /[\s\u0000-\u001f\u007f\\%?#]/u.test(remote)) throw new Error('workspace_remote_invalid')
  const scp = /^git@([a-z0-9.-]+):([a-z0-9_./-]+)$/iu.exec(remote)
  const candidate = scp ? `ssh://git@${scp[1]}/${scp[2]}` : remote
  const match = /^(https|ssh):\/\/(git@)?([a-z0-9.-]+)(?::([0-9]{1,5}))?\/([a-z0-9_./-]+)$/iu.exec(candidate)
  if (!match || (match[1]!.toLowerCase() === 'https' && match[2]) || (match[4] && (+match[4] < 1 || +match[4] > 65535))) throw new Error('workspace_remote_invalid')
  const repo = match[5]!.replace(/\/$/u, '').replace(/\.git$/iu, '')
  if (repo.split('/').length < 2 || repo.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('workspace_remote_invalid')
  const host = match[3]!.toLowerCase()
  if (host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) {
    throw new Error('workspace_remote_invalid')
  }
  const protocol = match[1]!.toLowerCase()
  const port = match[4] ? +match[4] : protocol === 'https' ? 443 : 22
  return `${protocol}://${protocol === 'ssh' ? 'git@' : ''}${host}${port === (protocol === 'https' ? 443 : 22) ? '' : ':' + port}/${repo}`
}

async function resolveGitExecutable() {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const candidate = path.join(directory, windows ? 'git.exe' : 'git')
    if (!(await stat(candidate).catch(() => undefined))?.isFile()) continue
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return realpath(candidate)
  }
  throw new Error('workspace_git_unavailable')
}

export async function workspaceGit(root: string, args: string[], signal?: AbortSignal, allowedProtocol = '', isolatedHome?: string) {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile, GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: allowedProtocol, GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C',
  })
  if (isolatedHome) Object.assign(env, { HOME: isolatedHome, USERPROFILE: isolatedHome })
  // Resolve from the server PATH before a checkout can influence executable lookup.
  const file = await (gitExecutable ??= resolveGitExecutable())
  const { stdout } = await exec(file, [
    '-c', 'core.hooksPath=' + nullFile, '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=' + nullFile,
    '-c', 'core.excludesFile=' + nullFile, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'credential.helper=',
    '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false', '-c', 'core.protectNTFS=true',
    '-c', 'core.protectHFS=true', '-c', 'core.symlinks=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false',
    '-c', 'protocol.ext.allow=never', '-c', 'http.followRedirects=false',
    ...args,
  ], { cwd: root, env, signal, encoding: 'utf8', shell: false, windowsHide: true, timeout: allowedProtocol ? 90_000 : 15_000, maxBuffer: 8 * 1024 * 1024 })
  return stdout
}

export function canCloneWorkspaceRemote(remote: string, trusted: boolean) {
  return remote.startsWith('https://') && (trusted || !!publicCloneHost(remote))
}

export async function cloneWorkspaceRemote(cache: string, location: string, remote: string, trusted: boolean) {
  const args = ['clone', '--bare', '--no-tags', '--template=', '--', remote, location]
  if (trusted) return workspaceGit(cache, args, undefined, 'https')
  const host = publicCloneHost(remote)
  if (!host) throw new Error('workspace_clone_remote_unapproved')
  const isolatedHome = path.join(location, 'unused')
  const isolated = '--git-dir=' + isolatedHome
  // A CONNECT tunnel pins every request, including Git HTTP alternates, to the approved peer.
  return withWorkspaceCloneProxy(host, proxy => workspaceGit(cache, [isolated, '-c', 'http.proxy=' + proxy,
    '-c', 'http.sslVerify=true', ...args], undefined, 'https', isolatedHome))
}

export const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
export async function verifyBasis(root: string, basis: string) {
  if (!shaPattern.test(basis) || (await workspaceGit(root, ['rev-parse', '--verify', basis + '^{commit}'])).trim() !== basis) {
    throw new Error('workspace_basis_unavailable')
  }
}

export async function verifyRepository(root: string, remote: string, bare = false) {
  const pinned = await safePath(root, 'directory')
  const common = bare ? root : path.join(root, '.git')
  const gitIdentity = await safePath(common, 'directory')
  await safePath(path.join(common, 'config'), 'file')
  await Promise.all(['HEAD', 'objects', 'refs'].map(name =>
    safePath(path.join(common, name), name === 'HEAD' ? 'file' : 'directory')))
  for (const name of ['info', 'logs', 'worktrees', 'objects/info', 'objects/pack', 'refs/heads', 'refs/remotes']) {
    await safePath(path.join(common, name), 'directory').catch(error => { if (!missing(error)) throw error })
  }
  // Only inspect the fixed local config file before any Git command that discovers a repository.
  const entries = (await workspaceGit(root, ['config', '--file', path.join(common, 'config'), '--no-includes', '--name-only', '--list', '-z'])).split('\0')
  if (entries.some(key => /^(?:include[.]|includeif[.]|filter[.]|alias[.]|url[.]|merge[.]|diff[.]|credential[.]|core\.(?:worktree|sshcommand|gitproxy|alternaterefscommand|attributesfile|hookspath|fsmonitor)$|extensions\.(?!objectformat$)|remote\..*\.(?:uploadpack|receivepack|proxy|promisor|partialclonefilter)$)/iu.test(key))) {
    throw new Error('workspace_git_config_denied')
  }
  for (const name of ['commondir', 'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (await lstat(path.join(common, name)).catch(error => { if (!missing(error)) throw error })) throw new Error('workspace_git_alias_denied')
  }
  const actualCommon = (await workspaceGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
  if (!samePath(actualCommon, common) ||
      (await workspaceGit(root, ['rev-parse', '--is-bare-repository'])).trim() !== String(bare) ||
      (!bare && !samePath((await workspaceGit(root, ['rev-parse', '--show-toplevel'])).trim(), root))) {
    throw new Error('workspace_git_identity_mismatch')
  }
  const urls = (await workspaceGit(root, ['config', '--file', path.join(common, 'config'), '--no-includes', '--get-all', 'remote.origin.url'])).trimEnd().split('\n')
  if (urls.length !== 1 || normalizeWorkspaceRemote(urls[0]!.trimEnd()) !== remote) throw new Error('workspace_remote_mismatch')
  return { root: pinned.path, common, identity: gitIdentity.identity }
}

export async function verifySnapshotBasis(source: string, basis: string) {
  const refs = (await workspaceGit(source, ['for-each-ref', '--contains=' + basis, '--format=%(refname)%00%(symref)',
    'refs/heads', 'refs/remotes/origin'])).trim().split(/\r?\n/u)
  if (!refs.some(ref => /^(?:refs\/heads\/|refs\/remotes\/origin\/)(?!shiloh\/)[^\0]+\0$/iu.test(ref))) {
    throw new Error('workspace_basis_unavailable')
  }
}

export async function snapshotWorkspaceRepository(source: string, location: string, remote: string, basis: string, baseline?: string) {
  await verifySnapshotBasis(source, basis)
  const ref = 'refs/heads/' + (baseline ?? 'shiloh-source')
  const objectFormat = basis.length === 64 ? 'sha256' : 'sha1'
  await mkdir(location, { mode: 0o700 })
  await safePath(location, 'directory')
  await workspaceGit(location, ['init', '--bare', '--template=', '--object-format=' + objectFormat])
  await workspaceGit(location, ['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--',
    pathToFileURL(source).href, basis + ':' + ref], undefined, 'file')
  await workspaceGit(location, ['symbolic-ref', 'HEAD', ref])
  await workspaceGit(location, ['config', '--local', 'remote.origin.url', remote])
}

export function worktreeList(root: string) {
  return workspaceGit(root, ['worktree', 'list', '--porcelain', '-z']).then(stdout => stdout.split('\0\0').map(block => block.split('\0')))
}

export async function checkGitIdle(gitDirectory: string, common: string) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-apply', 'rebase-merge', 'sequencer', 'index.lock', 'HEAD.lock']
  for (const marker of markers) {
    if (await lstat(path.join(gitDirectory, marker)).catch(error => { if (!missing(error)) throw error })) throw new Error('workspace_git_busy')
  }
  for (const directory of new Set([gitDirectory, common, path.join(common, 'refs')])) {
    await safePath(directory, 'directory')
    if ((await readdir(directory)).some(name => name.endsWith('.lock'))) throw new Error('workspace_git_busy')
  }
}

export async function verifyWorktreePath(root: string, repo: Awaited<ReturnType<typeof verifyRepository>>, branch: string) {
  await safePath(root, 'directory')
  const marker = path.join(root, '.git')
  const pointer = await smallGitFile(marker)
  if (!pointer.startsWith('gitdir: ')) throw new Error('workspace_worktree_marker_invalid')
  const registeredPath = path.resolve(root, pointer.slice(8))
  if (!samePath(path.dirname(registeredPath), path.join(repo.common, 'worktrees'))) throw new Error('workspace_worktree_binding_mismatch')
  await safePath(registeredPath, 'directory')
  const [backlink, commonLink, head] = await Promise.all([
    smallGitFile(path.join(registeredPath, 'gitdir')),
    smallGitFile(path.join(registeredPath, 'commondir')),
    smallGitFile(path.join(registeredPath, 'HEAD')),
  ])
  if (!samePath(path.resolve(registeredPath, backlink), marker) ||
      !samePath(path.resolve(registeredPath, commonLink), repo.common) || head !== 'ref: refs/heads/' + branch) {
    throw new Error('workspace_worktree_binding_mismatch')
  }
  const ref = path.join(repo.common, 'refs', 'heads', branch)
  const loose = await smallGitFile(ref).catch(error => { if (missing(error)) return; throw error })
  if (loose !== undefined && !shaPattern.test(loose)) throw new Error('workspace_branch_alias_denied')
  const listing = await worktreeList(repo.root)
  const row = listing.find(entry => entry[0]?.startsWith('worktree ') && samePath(entry[0].slice(9), root))
  if (!row?.includes('branch refs/heads/' + branch) || row.some(line => /^(?:bare|locked|prunable)(?: |$)/u.test(line))) {
    throw new Error('workspace_worktree_registration_mismatch')
  }
  const [common, top, symbolic, gitDirectory] = await Promise.all([
    workspaceGit(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    workspaceGit(root, ['rev-parse', '--show-toplevel']),
    workspaceGit(root, ['symbolic-ref', 'HEAD']),
    workspaceGit(root, ['rev-parse', '--absolute-git-dir']),
  ])
  const gitPath = path.normalize(gitDirectory.trim())
  if (!samePath(common.trim(), repo.common) || !samePath(top.trim(), root) || symbolic.trim() !== 'refs/heads/' + branch ||
      !samePath(gitPath, registeredPath)) throw new Error('workspace_worktree_binding_mismatch')
  await checkGitIdle(gitPath, repo.common)
  return { gitDirectory: gitPath, head: (await workspaceGit(root, ['rev-parse', '--verify', 'HEAD'])).trim() }
}

async function smallGitFile(file: string) {
  const pinned = await safePath(file, 'file')
  if ((await lstat(file)).size > 4096) throw new Error('workspace_git_marker_invalid')
  const content = (await readFile(file, 'utf8')).replace(/\r?\n$/u, '')
  if (!content || /[\u0000-\u001f\u007f\ufffd]/u.test(content) ||
      (await safePath(file, 'file')).identity !== pinned.identity) throw new Error('workspace_git_marker_invalid')
  return content
}

export function workspaceStatus(root: string, ignored = false) {
  return workspaceGit(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=none', ...(ignored ? ['--ignored=matching'] : [])])
}
