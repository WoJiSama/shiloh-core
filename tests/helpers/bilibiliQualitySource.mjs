import { readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const release = path.resolve(process.env.SHILOH_AGENT_RELEASE_DIR || repo)
const sourceTest = process.env.SHILOH_AGENT_SOURCE_TEST === '1'
const sourceByOutput = new Map()
if (sourceTest) {
  // Installed release tests do not need the source layout or TypeScript.
  const [{ backendRoots, backendOutput }, { default: ts }] = await Promise.all([
    import('../../scripts/lib/workspace-layout.mjs'),
    import('typescript'),
  ])
  function indexDirectory(directory) {
    for (const entry of readdirSync(path.join(repo, directory), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const relative = directory + '/' + entry.name
      if (entry.isDirectory()) indexDirectory(relative)
      else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        const output = backendOutput(relative)
        if (sourceByOutput.has(output)) throw new Error('Duplicate backend source for ' + output)
        sourceByOutput.set(output, pathToFileURL(path.join(repo, relative)).href)
      }
    }
  }
  for (const root of backendRoots) indexDirectory(root)
  const sourceUrls = new Set(sourceByOutput.values())
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && sourceUrls.has(context.parentURL) && specifier.endsWith('.js')) {
        const source = new URL(specifier.replace(/\.js$/u, '.ts'), context.parentURL).href
        if (sourceUrls.has(source)) return next(source, context)
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (sourceUrls.has(url)) return { format: 'module', shortCircuit: true,
        source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText }
      return next(url, context)
    },
  })
}

export function agentHostModuleUrl(relative, { releaseRoot = release } = {}) {
  if (!sourceTest) return pathToFileURL(path.join(releaseRoot, 'dist/backend', relative))
  const source = sourceByOutput.get(relative)
  if (!source) throw new Error('No workspace backend source for ' + relative)
  return new URL(source)
}

export function importBilibiliHost(relative, options) {
  return import(agentHostModuleUrl(relative, options).href)
}
