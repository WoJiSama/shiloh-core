import { constants } from 'node:fs'
import { access, opendir, realpath } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { PcDesktopPlatform } from '../../../contracts/pcDesktopNode.js'
import { classifyPcPathSensitivity } from '../../../contracts/modules/devices/domain/pcDesktopPolicy.js'

export interface PcSoftwareCandidate {
  readonly name: string
  readonly path: string
  readonly source: 'path' | 'where' | 'which' | 'app_paths' | 'uninstall' | 'applications' | 'program_files' | 'start_menu'
  readonly version?: string
}

type ProbeOutput = Promise<{ readonly stdout: string }>
const executableExtensions = new Set(['.exe', '.com', '.cmd', '.bat'])

function windowsInstallDirectories(): { directory: string; source: 'program_files' | 'start_menu'; depth: number }[] {
  const { ProgramFiles, ProgramW6432, LOCALAPPDATA, APPDATA, ProgramData } = process.env
  const roots = [ProgramFiles, ProgramW6432, process.env['ProgramFiles(x86)'],
    ...(LOCALAPPDATA ? [path.win32.join(LOCALAPPDATA, 'Programs'), path.win32.join(LOCALAPPDATA, 'Microsoft', 'WindowsApps')] : [])]
  const menu = [APPDATA, ProgramData].flatMap(root => root ? [path.win32.join(root, 'Microsoft', 'Windows', 'Start Menu', 'Programs')] : [])
  return [
    ...[...new Set(roots)].flatMap(directory => directory ? [{ directory, source: 'program_files' as const, depth: 2 }] : []),
    ...menu.map(directory => ({ directory, source: 'start_menu' as const, depth: 3 })),
  ]
}

export const windowsSoftwareRegistryScript = String.raw`
$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
$rows = [Collections.Generic.List[Object]]::new()
foreach ($hive in @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
  foreach ($kind in @('App Paths', 'Uninstall')) {
    $root = Join-Path $hive ('Microsoft\Windows\CurrentVersion\' + $kind)
    if (-not (Test-Path -LiteralPath $root)) { continue }
    Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | Select-Object -First 2048 | ForEach-Object {
      if ($rows.Count -lt [int]$request.limit) {
        $key = $_
        if ($kind -eq 'App Paths') {
          $name = $key.PSChildName
          $location = $key.GetValue('')
          $source = 'app_paths'
          $version = $null
        } else {
          $name = $key.GetValue('DisplayName')
          $location = $key.GetValue('DisplayIcon')
          if ($location) { $location = $location -replace ',\s*-?\d+$', '' }
          if (-not $location) { $location = $key.GetValue('InstallLocation') }
          $source = 'uninstall'
          $version = $key.GetValue('DisplayVersion')
        }
        if ($name -and $location -and $name.IndexOf($request.query, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $rows.Add(@{ name = $name; path = $location.Trim().Trim('"'); source = $source; version = $version })
        }
      }
    }
  }
}
[Console]::Write((ConvertTo-Json -InputObject @($rows.ToArray()) -Compress))
`

export async function discoverPcSoftware(input: {
  platform: PcDesktopPlatform
  query: string
  limit: number
  signal: AbortSignal
  lookup: (query: string) => ProbeOutput
  registry: () => ProbeOutput
}): Promise<{ candidates: PcSoftwareCandidate[] }> {
  const { platform, query, limit, signal, lookup, registry } = input
  const windows = platform === 'windows_pc'
  const names = windows ? path.win32 : path.posix
  const substring = query.toLowerCase()
  const candidates: PcSoftwareCandidate[] = []
  const seen = new Set<string>()
  function add(name: string, location: string, source: PcSoftwareCandidate['source'], version?: string): void {
    if (candidates.length >= limit || name.length > 256 || location.length > 4096 || /\p{Cc}/u.test(name + location) ||
        !names.isAbsolute(location) || classifyPcPathSensitivity(location) === 'sensitive') return
    const key = windows ? names.normalize(location).toLowerCase() : names.normalize(location)
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ name, path: location, source, ...(version && version.length <= 128 && !/\p{Cc}/u.test(version) ? { version } : {}) })
  }

  const [located, installed] = await Promise.all([
    /^[a-z0-9_.+-]+$/iu.test(query) && !query.startsWith('-') ? lookup(query).catch(() => undefined) : undefined,
    windows ? registry().catch(() => undefined) : undefined,
  ])
  signal.throwIfAborted()
  if (located) {
    for (const location of located.stdout.split(/\r?\n/u).filter(Boolean)) {
      add(names.basename(location), location, windows ? 'where' : 'which')
    }
  }
  if (installed) {
    const entries: unknown = installed.stdout ? JSON.parse(installed.stdout) : []
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry?.name === 'string' && typeof entry?.path === 'string' &&
            (entry.source === 'app_paths' || entry.source === 'uninstall')) {
          add(entry.name, entry.path, entry.source, typeof entry.version === 'string' ? entry.version : undefined)
        }
      }
    }
  }
  const pathDirectories = (process.env.PATH ?? '').split(windows ? ';' : ':')
  const applicationDirectories = windows ? [] : ['/Applications', '/System/Applications', path.posix.join(os.homedir(), 'Applications')]
  const directories: { directory: string; source: PcSoftwareCandidate['source']; depth: number }[] = [
    ...applicationDirectories.map(directory => ({ directory, source: 'applications' as const, depth: 0 })),
    ...(windows ? windowsInstallDirectories() : []),
    ...[...new Set(pathDirectories)].slice(0, 96).map(directory => ({ directory, source: 'path' as const, depth: 0 })),
  ]
  let remainingEntries = 6000
  for (let index = 0; index < directories.length; index++) {
    signal.throwIfAborted()
    if (candidates.length >= limit || remainingEntries <= 0) break
    const { directory, source, depth } = directories[index]!
    if (!names.isAbsolute(directory) || classifyPcPathSensitivity(directory) === 'sensitive') continue
    const canonicalDirectory = await realpath(directory).catch(() => undefined)
    if (!canonicalDirectory || classifyPcPathSensitivity(canonicalDirectory) === 'sensitive') continue
    const entries = await opendir(directory).catch(() => undefined)
    if (!entries) continue
    for await (const entry of entries) {
      signal.throwIfAborted()
      if (remainingEntries-- <= 0 || candidates.length >= limit) break
      const location = names.join(directory, entry.name)
      const matches = entry.name.toLowerCase().includes(substring)
      if (entry.isDirectory() && depth > 0 && directories.length < 256) {
        const next = { directory: location, source, depth: depth - 1 }
        if (matches) directories.splice(index + 1, 0, next)
        else directories.push(next)
      }
      if (!matches) continue
      const extension = names.extname(entry.name).toLowerCase()
      if (source === 'applications' ? extension !== '.app' || !entry.isDirectory()
        : (!entry.isFile() && !(source === 'path' && entry.isSymbolicLink())) ||
          (windows && !executableExtensions.has(extension) && !(source === 'start_menu' && extension === '.lnk'))) continue
      const canonical = await realpath(location).catch(() => undefined)
      if (!canonical || classifyPcPathSensitivity(canonical) === 'sensitive') continue
      if (source === 'path' && !windows && !await access(location, constants.X_OK).then(() => true, () => false)) continue
      add(entry.name, location, source)
    }
  }
  return { candidates }
}
