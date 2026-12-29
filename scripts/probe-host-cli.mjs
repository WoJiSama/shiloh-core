#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const [adapter, executable] = process.argv.slice(2)
const unavailable = reason => {
  console.log(JSON.stringify({ adapter, admission: 'unavailable', reason }))
  process.exitCode = 1
}

if (!['codex', 'agy', 'dsh'].includes(adapter) || !executable || !path.isAbsolute(executable)) {
  unavailable('expected_adapter_and_absolute_binary_path')
} else {
  try {
    const file = await realpath(executable)
    const paths = [file, path.resolve(executable)].map(value => process.platform === 'win32' ? value.toLowerCase() : value)
    if (paths[0] !== paths[1] || path.basename(file).toLowerCase() !== adapter + (process.platform === 'win32' ? '.exe' : '') ||
        !(await stat(file)).isFile()) throw new Error('native_binary_required')
    const env = {}
    for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'SystemDrive', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const help = (...args) => execFileSync(file, args, {
      env, shell: false, windowsHide: true, timeout: 3000, maxBuffer: 256 * 1024, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const hash = createHash('sha256')
    for await (const part of createReadStream(file)) hash.update(part)
    const version = help('--version')
    if (!version || version.length > 256 || /[\x00-\x1f\x7f]/u.test(version)) throw new Error('native_version_unverified')
    const nativeHelp = adapter === 'codex' ? help('exec', '--help') : help('--help')
    const resume = adapter === 'codex' ? help('exec', 'resume', '--help') : ''
    const expected = adapter === 'codex' ? ['--sandbox', 'read-only', 'workspace-write', '--json']
      : adapter === 'agy' ? ['--headless', '--output-format', 'json', '--prompt'] : ['--profile', 'headless', 'acp']
    if (!expected.every(flag => nativeHelp.includes(flag)) ||
        (adapter === 'codex' && !['--ignore-user-config', '--ignore-rules', '--web-search', '--json', 'SESSION_ID'].every(flag => resume.includes(flag)))) {
      throw new Error('native_help_contract_unverified')
    }
    console.log(JSON.stringify({ adapter, admission: 'local_probe_passed', version, sha256: hash.digest('hex') }))
  } catch (error) {
    unavailable(typeof error.message === 'string' && /^native_[a-z_]+$/u.test(error.message) ? error.message : 'local_probe_failed')
  }
}
