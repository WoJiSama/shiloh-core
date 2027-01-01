export function invitationProtocol(input: string): string | undefined {
  let payload = input.trim().replace(/^\uFEFF/u, '').trim()
  if (!payload || payload.length > 6000) return undefined
  try {
    if (!payload.startsWith('{')) {
      const encoded = payload.replace(/^shiloh:\/\/enroll\?bundle=/u, '')
      if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined
      const bytes = atob(encoded.replace(/-/gu, '+').replace(/_/gu, '/'))
      payload = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, value => value.charCodeAt(0)))
    }
    const bundle: unknown = JSON.parse(payload)
    if (bundle && typeof bundle === 'object' && 'hub' in bundle && typeof bundle.hub === 'string') {
      return new URL(bundle.hub).protocol
    }
  } catch { return undefined }
}
