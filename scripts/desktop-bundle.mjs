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
