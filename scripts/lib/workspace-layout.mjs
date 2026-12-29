import path from 'node:path'

export const backendRoots = ['apps/server', 'packages/core', 'packages/plugin-sdk', 'plugins']

/** The shipped JS tree is an ABI shared by old launchers, the OTA packer and the installed Node client. */
export function backendOutput(source) {
  const file = source.replace(/\.ts$/, '.js')
  if (/^(?:src|apps\/server|packages\/plugin-sdk)\//.test(file)) return file.replace(/^(?:src|apps\/server|packages\/plugin-sdk)\//, '')
  if (file.startsWith('packages/core/contracts/')) return file.replace(/^packages\/core\/(?:contracts\/(?=modules\/))?/, '')
  if (file.startsWith('packages/core/kernel/')) return file.replace(/^packages\/core\/kernel\//, rest =>
    file.slice(rest.length).startsWith('modules/') ? '' : 'modules/kernel/')
  if (/^packages\/core\/(?:butler|control-plane|storage-sqlite|storage-sql)\//.test(file)) {
    return file.replace(/^packages\/core\/[^/]+\//, 'modules/')
  }
  if (/^plugins\/[^/]+\//.test(file)) return file.replace(/^plugins\/[^/]+\/(?=modules\/|adapters\/)/, '')
  throw new Error('Missing backend output mapping for ' + source)
}

export function moduleSpecifier(from, to) {
  const value = path.posix.relative(path.posix.dirname(from), to)
  return value.startsWith('.') ? value : './' + value
}
