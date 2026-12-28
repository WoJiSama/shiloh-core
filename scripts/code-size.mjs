import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import tar from 'tar-stream'
import { root } from './lib/build-support.mjs'

// Use tracked snapshots so local builds, line endings and drafts cannot affect the comparison.
const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 128 * 1024 * 1024 })

function coverage(width) {
  const seen = new Set()
  const byFile = new Map()
  return {
    add(path, lines) {
      let covered = 0, end = 0
      for (let i = 0; i + width <= lines.length; i++) {
        const window = lines.slice(i, i + width).join('\n')
        if (seen.has(window)) {
          covered += i + width - Math.max(i, end)
          end = i + width
        } else seen.add(window)
      }
      if (covered) byFile.set(path, covered)
    },
    report() {
      return {
        covered: [...byFile.values()].reduce((total, count) => total + count, 0),
        largest: Object.fromEntries([...byFile].sort((a, b) => b[1] - a[1]).slice(0, 6)),
      }
    },
  }
}

async function measure(ref) {
  const commit = git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').toString().trim()
  const archive = tar.extract()
  const six = coverage(6), ten = coverage(10)
  let files = 0, lines = 0
  archive.on('entry', ({ name, type }, entry, next) => {
    text(entry).then(source => {
      if (type === 'file' && !name.includes('.test.') && /\.(?:[cm]?js|jsx|tsx?|vue)$/.test(name)) count(name, source)
      next()
    }).catch(next)
  })
  function count(name, source) {
    const rows = source.split(/\r\n|[\r\n]/)
    if (rows.at(-1) === '') rows.pop()
    files++
    lines += rows.length
    const code = rows.map(row => row.trim()).filter(row => row && !/^(?:\/\/|\/\*|\*|<!--)/.test(row))
    six.add(name, code)
    ten.add(name, code)
  }
  const finished = once(archive, 'finish')
  const trees = new Set(git('ls-tree', '-d', '--name-only', commit).toString().trim().split('\n'))
  const roots = ['src', 'console', 'utils', 'tools', 'packages', 'apps', 'plugins', 'clients'].filter(name => trees.has(name))
  archive.end(git('archive', '--format=tar', commit, ...roots))
  await finished
  return { commit, files, lines, six: six.report(), ten: ten.report() }
}

const refs = process.argv.slice(2)
for (const ref of refs.length ? refs : ['HEAD']) console.log(JSON.stringify(await measure(ref), null, 2))
