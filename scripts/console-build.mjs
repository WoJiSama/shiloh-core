import fs from 'node:fs/promises'
import path from 'node:path'
import { root, run, filesUnder, digestFiles } from './lib/build-support.mjs'

const frontend = path.join(root, 'packages/console')
const output = path.join(root, 'console/frontend/dist')

async function sources() {
  return digestFiles(frontend, [
    ...await filesUnder(path.join(frontend, 'src')),
    ...await filesUnder(path.join(frontend, 'public')),
    ...['index.html', 'package.json', 'package-lock.json', 'vite.config.ts', 'tsconfig.json']
      .map(name => path.join(frontend, name)),
  ])
}

const outputParent = path.dirname(output)
await fs.mkdir(outputParent, { recursive: true })
const temporary = await fs.mkdtemp(path.join(outputParent, '.dist-'))
const staged = path.join(temporary, 'dist')
const previous = path.join(temporary, 'previous')
let preservePrevious = false
try {
  const before = await sources()
  run('npm', ['--prefix', frontend, 'run', 'build', '--', '--outDir', staged])
  await fs.writeFile(path.join(staged, 'build-manifest.json'), JSON.stringify({
    schema: 1, sources: before, files: await digestFiles(staged, await filesUnder(staged)),
  }, null, 2) + '\n')

  const lockPath = path.join(outputParent, '.dist-publish.lock')
  const lock = await fs.open(lockPath, 'wx')
  try {
    if (JSON.stringify(before) !== JSON.stringify(await sources())) {
      throw new Error('Console sources changed during build; rebuild required')
    }
    const hadOutput = await fs.rename(output, previous).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    try {
      await fs.rename(staged, output)
    } catch (error) {
      if (hadOutput) {
        try {
          await fs.rename(previous, output)
        } catch (rollbackError) {
          preservePrevious = true
          throw new AggregateError([error, rollbackError], `Console publish failed; previous build is at ${previous}`)
        }
      }
      throw error
    }
  } finally {
    await lock.close()
    await fs.unlink(lockPath)
  }
} finally {
  if (!preservePrevious) await fs.rm(temporary, { recursive: true, force: true })
}
