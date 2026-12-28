import type { LookupAddress } from 'node:dns'
import https from 'node:https'

const resolverAddress = '223.5.5.5'
const maxResponseBytes = 32 * 1024
const unavailable = () => new Error('公共 DNS 查询失败')

/** Resolve an already approved media hostname using a fixed TLS endpoint. */
export async function lookupAliDnsIpv4(host: string, signal?: AbortSignal): Promise<readonly LookupAddress[]> {
  if (host.length > 253 || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) throw unavailable()
  const url = new URL(`https://${resolverAddress}/resolve`)
  url.searchParams.set('name', host)
  url.searchParams.set('type', '1')
  const timeout = AbortSignal.timeout(5_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  requestSignal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'GET', agent: false, family: 4, rejectUnauthorized: true, signal: requestSignal, maxHeaderSize: 16_384,
      headers: { Accept: 'application/dns-json', 'Accept-Encoding': 'identity' },
    }, response => {
      response.on('error', () => {})
      void (async () => {
        try {
          if (response.statusCode !== 200 || response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') throw unavailable()
          const chunks: Uint8Array[] = []
          let size = 0
          for await (const chunk of response) {
            if (!(chunk instanceof Uint8Array) || (size += chunk.byteLength) > maxResponseBytes) throw unavailable()
            chunks.push(chunk)
          }
          requestSignal.throwIfAborted()
          const reply = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as {
            Status?: number
            TC?: boolean
            Answer?: { type?: number; data?: unknown }[]
          } | null
          if (reply?.Status !== 0 || reply.TC === true || !Array.isArray(reply.Answer) || reply.Answer.length > 64) throw unavailable()
          // The caller validates all returned addresses before making a media request.
          resolve(reply.Answer.flatMap(answer => answer?.type === 1 ? [{ address: typeof answer.data === 'string' ? answer.data : '', family: 4 }] : []))
        } catch { reject(unavailable()) }
        finally { response.destroy(); request.destroy() }
      })()
    })
    request.once('error', () => reject(unavailable()))
    request.end()
  })
}
