
export const WEB_CHAT_MAX_REQUEST_BYTES = 2 * 1024 * 1024
export const WEB_CHAT_MAX_ATTACHMENTS = 8
export const WEB_CHAT_MAX_FILE_BYTES = 1.5 * 1024 * 1024
export const WEB_CHAT_MAX_TEXT_CHARS = 16_384

const imageMime = /^image\/(?:png|jpeg|webp|gif)$/u
const imageFile = /\.(?:png|jpe?g|webp|gif)$/iu
const textMime = /^(?:text\/|application\/(?:json|xml|javascript|yaml|x-yaml)$)/iu
const textFile = /\.(?:txt|md|json|csv|yaml|yml|log|ts|js|py|sh|xml|html|css)$/iu
const base64Characters = /^[A-Za-z0-9+/]+={0,2}$/u
const attachmentStatuses = ['image', 'full_text', 'excerpt', 'metadata_only', 'unreadable'] as const

export interface JarvisChatAttachmentDto {
  readonly kind: KernelMessageAttachment['kind']
  readonly name?: string
  readonly mime?: string
  readonly sizeBytes?: number
  readonly status: typeof attachmentStatuses[number]
}

export function webChatRequestSize(body: unknown): number {
  return new TextEncoder().encode(JSON.stringify(body)).byteLength
}

export function webChatAttachmentKind(name: string, mime: string): KernelMessageAttachment['kind'] {
  const mediaType = mime.trim().toLowerCase()
  if (mediaType.startsWith('image/') || (!mediaType || mediaType === 'application/octet-stream') && imageFile.test(name)) return 'image'
  if (mediaType.startsWith('audio/')) return 'audio'
  if (mediaType.startsWith('video/')) return 'video'
  return 'file'
}

export function inspectWebChatAttachment(attachment: KernelMessageAttachment): {
  readonly metadata: JarvisChatAttachmentDto
  readonly excerpt?: string
} | null {
  const { kind, name, base64, url } = attachment
  if (name !== undefined && (name.length > 255 || /[\u0000-\u001f\u007f]/u.test(name))) return null
  let mime = attachment.mime?.trim().toLowerCase()
  if ((!mime || mime === 'application/octet-stream') && kind === 'image' && name && imageFile.test(name)) {
    const extension = name.split('.').at(-1)?.toLowerCase()
    mime = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`
  }
  if (mime && (mime.length > 100 || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(mime))) return null
  if (url !== undefined) return null

  const metadata = { kind, ...(name ? { name } : {}), ...(mime ? { mime } : {}) }
  if (base64 === undefined) return { metadata: { ...metadata, status: 'metadata_only' } }
  if (base64.length % 4 !== 0 || base64.length > Math.ceil(WEB_CHAT_MAX_FILE_BYTES / 3) * 4 ||
    base64 !== '' && !base64Characters.test(base64)) return null
  const sizeBytes = base64.length / 4 * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
  if (sizeBytes > WEB_CHAT_MAX_FILE_BYTES) return null
  const info = { ...metadata, sizeBytes }
  if (kind === 'image') {
    return { metadata: { ...info, status: sizeBytes && mime && imageMime.test(mime) ? 'image' : 'unreadable' } }
  }
  const textByName = (!mime || mime === 'application/octet-stream') && textFile.test(name ?? '')
  if (kind !== 'file' || !(textMime.test(mime ?? '') || textByName)) {
    return { metadata: { ...info, status: 'metadata_only' } }
  }
  let content: string
  try {
    const bytes = Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { metadata: { ...info, status: 'unreadable' } }
  }
  const excerpt = content.slice(0, WEB_CHAT_MAX_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/u, '')
  return { metadata: { ...info, status: content.length > WEB_CHAT_MAX_TEXT_CHARS ? 'excerpt' : 'full_text' }, excerpt }
}

export function readWebChatAttachmentMetadata(value: unknown): JarvisChatAttachmentDto | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { kind, name, mime, sizeBytes, status } = value as Record<string, unknown>
  if (kind !== 'image' && kind !== 'file' && kind !== 'audio' && kind !== 'video') return undefined
  return {
    kind,
    ...(typeof name === 'string' && name.length <= 255 ? { name } : {}),
    ...(typeof mime === 'string' && mime.length <= 100 ? { mime } : {}),
    ...(typeof sizeBytes === 'number' && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 ? { sizeBytes } : {}),
    status: attachmentStatuses.find(candidate => candidate === status) ?? 'metadata_only',
  }
}

export interface KernelMessageAttachment {
  readonly kind: 'image' | 'audio' | 'video' | 'file'
  readonly mime?: string
  readonly name?: string
  readonly url?: string
  readonly base64?: string
  /** Web ingress's validated model access and safe history projection. */
  readonly webMetadata?: JarvisChatAttachmentDto
}
