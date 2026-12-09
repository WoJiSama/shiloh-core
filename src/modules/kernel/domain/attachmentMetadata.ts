import type { KernelMessageAttachment } from '../../../contracts/agentKernel.js'

const ephemeralQqImageHosts = new Set(['multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'gxh.vip.qq.com'])

export function isEphemeralQqImageUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return parsed !== null && ephemeralQqImageHosts.has(parsed.hostname.replace(/\.$/u, ''))
}

export function attachmentMetadata({ kind, mime, name }: KernelMessageAttachment): KernelMessageAttachment {
  return { kind, ...(mime ? { mime } : {}), ...(name ? { name } : {}) }
}
