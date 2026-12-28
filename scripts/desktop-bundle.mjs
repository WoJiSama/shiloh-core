import { createHash } from 'node:crypto'

// Inspect included Rollup modules before emitting the desktop bundle.
export function checkDesktopBundle(moduleIds) {
  const ids = new Set(moduleIds.map(id => id.replaceAll('\\','/').split('?')[0]))
  const runtimes = new Set()
  for (const id of ids) {
    if (/\/(?:naive-ui|lucide-vue-next|vue-router)(?:\/|$)/.test(id)) throw Error('Web-only dependency in desktop: ' + id)
    if (/\/@vue\/runtime-core\/dist\/runtime-core[^/]*\.js$/.test(id)) runtimes.add(id)
  }
  if (runtimes.size !== 1) throw Error('Expected exactly one Vue runtime: ' + [...runtimes].join(', '))
}

export function desktopManifest(chunks) {
  const sha = data => createHash('sha256').update(data).digest('hex')
  const result = Object.create(null)
  for (const chunk of chunks) {
    const modules = chunk.moduleIds.map(id => id.replaceAll('\\','/').split('?')[0])
      .filter(id => id.includes('/node_modules/'))
      .map(id => sha(id) + id.slice(id.lastIndexOf('/node_modules/')))
    result[chunk.fileName] = { sha256:sha(chunk.code), modules }
  }
  return JSON.stringify(result)
}
