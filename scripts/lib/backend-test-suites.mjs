import fs from 'node:fs/promises'
import path from 'node:path'
import { filesUnder } from './build-support.mjs'

export const suites = ['all', 'portable', 'integration', 'platform']
const environmentFile = 'tests/suites/environment.json'
const typedDirectory = 'tests/typescript'
const platformCapabilities = new Set(['darwin', 'linux', 'linux-root', 'linux-systemd', 'posix', 'symlink'])
const capabilities = new Set([...platformCapabilities, 'browser', 'redis', 'release', 'zip'])

const relativeName = (directory, file) => path.relative(directory, file).split(path.sep).join('/')
const emittedName = source => source.replace(/\.ts$/u, '.js')

function readEnvironment(text, sources) {
  const environment = JSON.parse(text)
  if (!environment || typeof environment !== 'object' || Array.isArray(environment) || !Object.keys(environment).length) {
    throw new Error(`${environmentFile} must map test source paths to capability arrays`)
  }

  // JSON.parse keeps only the last value of a repeated key. Check the original
  // string tokens so neither a repeated spelling nor an escaped key is lost.
  const keys = new Set()
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
    if (!/^\s*:/u.test(text.slice(token.index + token[0].length))) continue
    const key = JSON.parse(token[0])
    if (keys.has(key)) throw new Error(`${environmentFile} repeats test source ${key}`)
    keys.add(key)
  }

  for (const [source, requirements] of Object.entries(environment)) {
    if (!sources.has(source)) throw new Error(`${environmentFile} refers to unknown test source ${source}`)
    if (!Array.isArray(requirements) || !requirements.length) {
      throw new Error(`${environmentFile}: ${source} needs a nonempty capability array`)
    }
    for (const requirement of requirements) {
      if (!capabilities.has(requirement)) throw new Error(`${environmentFile}: unknown capability ${requirement} for ${source}`)
    }
    if (new Set(requirements).size !== requirements.length) {
      throw new Error(`${environmentFile}: duplicate capabilities for ${source}`)
    }
  }
  return environment
}

export async function discoverBackendTests(directory) {
  const [testFiles, environmentText] = await Promise.all([
    filesUnder(path.join(directory, 'tests')),
    fs.readFile(path.join(directory, environmentFile), 'utf8'),
  ])
  const sources = testFiles.map(file => relativeName(directory, file))
  const javascript = sources.filter(source => source.endsWith('.test.js'))
  const typedSources = sources.filter(source => source.endsWith('.test.ts'))
  const typescript = typedSources.filter(source => source.startsWith(`${typedDirectory}/`))
  const misplaced = typedSources.filter(source => !source.startsWith(`${typedDirectory}/`) && !source.startsWith('tests/types/'))
  if (misplaced.length) {
    throw new Error(`TypeScript tests must be under ${typedDirectory}/. Move these files: ${misplaced.join(', ')}`)
  }
  if (!javascript.length || !typescript.length) throw new Error('Both JS and TypeScript test sources must be discovered')

  const environment = readEnvironment(environmentText, new Set([...javascript, ...typescript]))
  return [...javascript, ...typescript].sort().map(source => {
    const requirements = environment[source] ?? []
    const suite = requirements.some(requirement => platformCapabilities.has(requirement)) ? 'platform'
      : requirements.length ? 'integration' : 'portable'
    return { source, suite, requirements }
  })
}

export function selectBackendTests(tests, { suite = 'all', files = [], requires } = {}) {
  if (!suites.includes(suite)) throw new Error(`Unknown backend test suite ${suite}. Choose ${suites.join(', ')}`)
  if (requires !== undefined && !capabilities.has(requires)) throw new Error(`Unknown backend test capability ${requires}. Choose ${[...capabilities].join(', ')}`)

  const bySource = new Map(tests.map(test => [test.source, test]))
  const requested = new Set()
  for (const file of files) {
    const source = file.replaceAll('\\', '/').replace(/^\.\//u, '')
    const test = bySource.get(source)
    if (!test) throw new Error(`Unknown backend test source ${file}. Use a path from npm run test:list`)
    if (requested.has(source)) throw new Error(`Backend test source selected more than once: ${source}`)
    if (suite !== 'all' && test.suite !== suite) throw new Error(`${source} belongs to the ${test.suite} suite. Requested suite: ${suite}`)
    if (requires && !test.requirements.includes(requires)) throw new Error(`${source} does not use the ${requires} capability`)
    requested.add(source)
  }

  const selected = tests.filter(test => (suite === 'all' || suite === test.suite) &&
    (!requested.size || requested.has(test.source)) && (!requires || test.requirements.includes(requires)))
  if (!selected.length) throw new Error(`No backend test files selected for ${suite}${requires ? ` requiring ${requires}` : ''}`)
  return selected
}

export async function verifyCompiledBackendTests(output, tests) {
  const sources = tests.map(test => test.source).filter(source => source.endsWith('.test.ts'))
  const compiled = await filesUnder(path.join(output, typedDirectory)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const actual = new Set(compiled.map(file => relativeName(output, file)).filter(file => file.endsWith('.test.js')))
  const expected = new Set(sources.map(emittedName))

  const missing = sources.filter(source => !actual.has(emittedName(source)))
  if (missing.length) throw new Error(`TypeScript tests were not compiled: ${missing.join(', ')}`)
  const unexpected = [...actual].filter(file => !expected.has(file))
  if (unexpected.length) throw new Error(`Compiled test output contains unexpected tests: ${unexpected.join(', ')}`)
}

export function backendTestPath(directory, output, { source }) {
  return source.endsWith('.test.ts') ? path.join(output, emittedName(source)) : path.join(directory, source)
}
