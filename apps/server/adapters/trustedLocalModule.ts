import { lstatSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Compatibility boundary for owner-installed local code in the legacy registry.
 * No capability to load modules is exported to plugins, packs, or the device protocol.
 */
export async function loadTrustedLocalModule(root: string, candidate: string): Promise<Record<string, unknown>> {
  const directory = resolve(root)
  const file = resolve(candidate)
  const name = relative(directory, file)
  const outside = (p: string) => !p || p === '..' || p.startsWith('..' + sep) || isAbsolute(p)
  if (outside(name) || !['.js', '.cjs', '.mjs'].includes(extname(name)) || lstatSync(directory).isSymbolicLink()) {
    throw new Error('Invalid trusted local module')
  }
  let current = directory
  for (const part of name.split(sep)) {
    current = resolve(current, part)
    if (lstatSync(current).isSymbolicLink()) throw new Error('Linked local module')
  }
  const stat = lstatSync(file)
  const real = realpathSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || outside(relative(realpathSync(directory), real))) throw new Error('Unsafe module file')
  const approved = pathToFileURL(real)
  approved.searchParams.set('mtime', String(stat.mtimeMs))
  return import(approved.href)
}
