import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'

const pendingWrites = new Map<string, Promise<void>>()

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

export function createAtomicJsonFile<T>(path: string, decode: (value: unknown) => T, empty: () => T) {
  const filePath = resolve(path)
  const key = sep === '\\' ? filePath.toLowerCase() : filePath

  return {
    async load(): Promise<T> {
      let contents: string
      try {
        contents = await readFile(filePath, 'utf8')
      } catch (error) {
        if (isMissingFile(error)) return empty()
        throw error
      }
      return decode(JSON.parse(contents))
    },

    loadSync(): T {
      let contents: string
      try {
        contents = readFileSync(filePath, 'utf8')
      } catch (error) {
        if (isMissingFile(error)) return empty()
        throw error
      }
      return decode(JSON.parse(contents))
    },

    // Hold the same per-path queue across the read, modification and replacement.
    async serialize<Result>(update: () => Promise<Result>): Promise<Result> {
      const result = (pendingWrites.get(key) ?? Promise.resolve()).then(update)
      const tail = result.then(() => undefined, () => undefined)
      pendingWrites.set(key, tail)
      try {
        return await result
      } finally {
        if (pendingWrites.get(key) === tail) pendingWrites.delete(key)
      }
    },

    async replace(snapshot: T, ensureCurrent?: () => void): Promise<void> {
      await mkdir(dirname(filePath), { recursive: true })
      const temporary = `${filePath}.${randomUUID()}.tmp`
      const file = await open(temporary, 'wx', 0o600)
      try {
        try {
          await file.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
          await file.sync()
        } finally {
          await file.close()
        }
        ensureCurrent?.()
        await rename(temporary, filePath)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
    },
  }
}
