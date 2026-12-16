import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const conditionalBackendCapabilities = new Set(['darwin', 'linux-root', 'linux-systemd', 'release'])

async function executable(file) {
  try {
    if (!(await fs.stat(file)).isFile()) return false
    await fs.access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function browserIssue() {
  const settings = ['PUPPETEER_EXECUTABLE_PATH', 'SHILOH_AGENT_TEST_CHROMIUM']
  const configured = settings.filter(setting => process.env[setting])
  if (configured.length) {
    for (const setting of configured) {
      if (!await executable(process.env[setting])) return `${setting} must point to an executable Chromium binary`
      process.env[setting] = path.resolve(process.env[setting])
    }
    const executablePath = process.env[configured[0]]
    for (const setting of settings) process.env[setting] ||= executablePath
    return
  }

  try {
    const { default: puppeteer } = await import('puppeteer')
    if (await executable(puppeteer.executablePath())) return
  } catch {
    // Give the same setup instruction for an empty or unavailable browser cache.
  }
  return 'install Chromium with npx puppeteer browsers install chrome or set PUPPETEER_EXECUTABLE_PATH'
}

async function releaseIssue() {
  const release = process.env.SHILOH_AGENT_RELEASE_DIR
  if (release && await fs.stat(path.join(release, 'release-manifest.json')).then(stat => stat.isFile(), () => false)) return
  return 'set SHILOH_AGENT_RELEASE_DIR to an installed Agent release (see the Agent release step in verify.yml)'
}

async function symlinkIssue() {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'shiloh-test-symlink-'))
  try {
    await fs.writeFile(path.join(directory, 'target'), '')
    await fs.symlink('target', path.join(directory, 'link'), 'file')
  } catch (error) {
    return `requires permission to create file symbolic links (${error.code ?? error.message})`
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

const checks = {
  browser: browserIssue,
  darwin: async () => {
    if (process.platform !== 'darwin' || !process.allowedNodeEnvironmentFlags.has('--permission') || !await executable('/usr/bin/sandbox-exec')) {
      return 'requires macOS with /usr/bin/sandbox-exec and Node.js permission support'
    }
  },
  linux: () => process.platform === 'linux' ? undefined : 'requires Linux',
  'linux-root': () => {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || typeof process.execve !== 'function') {
      return 'requires Linux root with Node.js process.execve support'
    }
  },
  'linux-systemd': async () => {
    if (process.platform !== 'linux') return 'requires a Linux systemd host with cgroups v2'
    if (process.env.SHILOH_DICE_LINUX_CONFORMANCE !== '1') return 'set SHILOH_DICE_LINUX_CONFORMANCE=1 on a Linux systemd host with cgroups v2'
    const [run, control, controllers, slice] = await Promise.all([
      executable('/usr/bin/systemd-run'),
      executable('/usr/bin/systemctl'),
      fs.readFile('/sys/fs/cgroup/cgroup.controllers', 'utf8').catch(() => ''),
      fs.stat('/sys/fs/cgroup/system.slice').then(stat => stat.isDirectory(), () => false),
    ])
    if (!run || !control || !slice || !controllers.split(/\s+/u).includes('memory')) {
      return 'requires /usr/bin/systemd-run, /usr/bin/systemctl, and cgroups v2 system.slice with the memory controller'
    }
  },
  posix: () => typeof process.getuid === 'function' && typeof process.getgid === 'function' ? undefined : 'requires a POSIX host with Unix identities',
  redis: () => {
    const result = spawnSync('redis-server', ['--version'], { stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL', windowsHide: true })
    if (result.status !== 0) return 'install Redis and make redis-server --version work on PATH'
  },
  release: releaseIssue,
  symlink: symlinkIssue,
  zip: () => {
    const result = spawnSync('zip', ['-v'], { encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL', windowsHide: true })
    if (result.status !== 0 || !/Info-ZIP/iu.test(result.stdout)) return 'install Info-ZIP and make zip -v work on PATH'
  },
}

export async function missingBackendCapabilities(tests) {
  const requirements = new Set(tests.flatMap(test => test.requirements))
  const checked = await Promise.all([...requirements].sort().map(async capability => {
    const reason = await checks[capability]()
    const files = tests.filter(test => test.requirements.includes(capability)).map(test => test.source)
    return { capability, reason, files }
  }))
  return checked.filter(item => item.reason)
}
