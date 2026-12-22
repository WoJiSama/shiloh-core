import assert from 'node:assert/strict'

// The host reads its DNS preference and storage address after model and tool credentials.
export const hostLookups = (...keys) => [...keys, 'SHILOH_AGENT_BILIBILI_DNS', 'SHILOH_AGENT_REDIS_URL']
export const hostReads = hostLookups('MAIN_KEY')

export function watchedEnvironment(values, allowed = hostReads) {
  const reads = []
  const env = new Proxy(values, {
    get(target, key) {
      reads.push(key)
      assert.ok(allowed.includes(key), `unexpected environment lookup: ${String(key)}`)
      return Reflect.get(target, key)
    },
  })
  return { reads, env }
}
