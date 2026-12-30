import { normalizeLivingMemoryText } from '../../../../plugin-sdk/modules/storage/domain/vibeSamples.js'
import type { GenericLifeInterest } from '../../../../plugin-sdk/contracts/personaExtension.js'
import type { WorkingMessageRecord } from '../../../../plugin-sdk/contracts/unifiedStorage.js'
import { normalizeGenericLifeInterests } from '../../../../plugin-sdk/modules/persona/domain/genericLifeInterests.js'

const MAX_RESULTS = 5
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u

function boundedText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return text.length <= limit && !CONTROL_CHARS.test(text) ? text : ''
}

export { normalizeLivingMemoryText }

function containsQuote(source: string, quote: string): boolean {
  const normalizedSource = source.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
  const normalizedQuote = quote.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')
  return normalizedSource.includes(normalizedQuote)
}

function modelItems(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.slice(0, MAX_RESULTS).filter(item => item && typeof item === 'object' && !Array.isArray(item))
    : []
}

function expressionText(value: unknown): string {
  const text = boundedText(value, 48)
  return normalizeLivingMemoryText(text).length >= 4 && !/https?:\/\//iu.test(text) ? text : ''
}

export function repeatedGroupExpressions(
  proposals: unknown,
  newMessages: readonly WorkingMessageRecord[],
  recentMessages: readonly WorkingMessageRecord[],
): { text: string; source: WorkingMessageRecord }[] {
  const candidates = new Map<string, string>()
  const add = (value: unknown) => {
    const text = expressionText(value)
    if (text) candidates.set(normalizeLivingMemoryText(text), text)
  }
  if (Array.isArray(proposals)) {
    for (const value of proposals.slice(0, MAX_RESULTS)) add(value)
  }
  for (const message of newMessages) add(message.text)

  const results: { text: string; source: WorkingMessageRecord }[] = []
  for (const [key, text] of candidates) {
    const matches = recentMessages.filter(message => normalizeLivingMemoryText(message.text) === key || containsQuote(message.text, text))
    if (matches.length < 3 || new Set(matches.map(message => message.senderId)).size < 2) continue
    const source = matches.filter(match => newMessages.some(message => message.id === match.id)).at(-1)
    if (!source) continue
    results.push({ text, source })
    if (results.length === MAX_RESULTS) break
  }
  return results
}

function sourceUrl(value: unknown): URL | null {
  const text = boundedText(value, 180)
  if (!/^https?:\/\//iu.test(text) || !URL.canParse(text)) return null
  const url = new URL(text)
  return url.username || url.password || url.port ? null : url
}

function urlLifeInterest(url: URL): { kind: 'github' | 'steam'; title: string; sourceId: string } | null {
  const path = url.pathname.split('/').filter(Boolean)
  if (url.hostname === 'github.com' && path.length >= 2 && path.every(part => /^[a-z0-9_.-]+$/iu.test(part))
      && (path.length === 2 || ['releases', 'issues', 'pull', 'blob', 'tree'].includes(path[2]!))) {
    const [owner, repo] = path
    if (!['topics', 'users', 'orgs', 'marketplace', 'settings'].includes(owner!)) {
      return { kind: 'github', title: `${owner}/${repo}`, sourceId: `${owner}/${repo}` }
    }
  }
  if (url.hostname === 'store.steampowered.com' && path[0] === 'app' && /^\d+$/u.test(path[1] ?? '')) {
    return { kind: 'steam', title: path[2]?.replaceAll('_', ' ') || `Steam ${path[1]}`, sourceId: path[1]! }
  }
  return null
}

export function statedLifeInterests(
  proposals: unknown,
  messages: readonly WorkingMessageRecord[],
): { interest: GenericLifeInterest; source: WorkingMessageRecord }[] {
  const byMessageId = new Map(messages.map(message => [message.id, message]))
  const items = modelItems(proposals)
  for (const message of messages) {
    for (const match of message.text.matchAll(/https?:\/\/[^\s<>"'、，。；！？）】]+/giu)) {
      const url = sourceUrl(match[0].replace(/[,.!?;)]+$/u, ''))
      const interest = url && urlLifeInterest(url)
      if (interest) items.push({ ...interest, sourceMessageId: message.id, sourceUrl: match[0].replace(/[,.!?;)]+$/u, ''), urlDerived: true })
    }
  }

  const results = new Map<string, { interest: GenericLifeInterest; source: WorkingMessageRecord }>()
  for (const item of items) {
    const source = typeof item.sourceMessageId === 'string' ? byMessageId.get(item.sourceMessageId) : undefined
    const title = boundedText(item.title, 60)
    if (!source || !title) continue
    const rawUrl = boundedText(item.sourceUrl, 180)
    const url = rawUrl && source.text.includes(rawUrl) ? sourceUrl(rawUrl) : null
    const verifiedUrl = url && urlLifeInterest(url)
    const urlMatchesTitle = verifiedUrl && verifiedUrl.kind === item.kind && verifiedUrl.title === title
    if (!containsQuote(source.text, title) && !urlMatchesTitle) continue
    const canonicalId = verifiedUrl && verifiedUrl.kind === item.kind ? verifiedUrl.sourceId : title
    const id = `${String(item.kind)}:${canonicalId.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ')}`
    const canonicalUrl = verifiedUrl?.kind === item.kind
      ? verifiedUrl?.kind === 'github' ? 'https://github.com/' + canonicalId : 'https://store.steampowered.com/app/' + canonicalId + '/'
      : undefined
    const progressLabel = boundedText(item.progressLabel, 80)
    const interest = normalizeGenericLifeInterests([{
      id, kind: item.kind, title, sourceId: canonicalId, sourceUrl: canonicalUrl,
      addedAt: source.createdAt, lastSyncAt: source.createdAt, notes: [],
      progressLabel: progressLabel && containsQuote(source.text, progressLabel) ? progressLabel : undefined,
    }], 1)[0]
    if (!interest) continue
    const previous = results.get(id)
    if (previous?.interest.sourceUrl && !interest.sourceUrl) continue
    if (previous && item.urlDerived && previous.interest.sourceUrl) continue
    results.set(id, { interest, source })
  }
  return [...results.values()].slice(0, MAX_RESULTS)
}

export function statedVibePreferences(
  proposals: unknown,
  messages: readonly WorkingMessageRecord[],
): { badExample: string; preferredExample: string; source: WorkingMessageRecord }[] {
  const byMessageId = new Map(messages.map(message => [message.id, message]))
  const results = []
  const handled = new Set<string>()
  for (const item of modelItems(proposals)) {
    const source = typeof item.sourceMessageId === 'string' ? byMessageId.get(item.sourceMessageId) : undefined
    const evidenceQuote = boundedText(item.evidenceQuote, 160)
    const preferredExample = boundedText(item.preferredExample, 160)
    if (!source || !preferredExample || evidenceQuote.length < 4 || !containsQuote(source.text, evidenceQuote)) continue
    const badExample = boundedText(item.badExample, 160)
    results.push({ badExample, preferredExample, source })
    handled.add(source.id)
  }
  for (const source of messages) {
    if (handled.has(source.id)) continue
    const text = boundedText(source.text, 120).split(/[。！？!?；;]/u).find(clause =>
      /(?:以后|今后|往后|从今|平时|每次|一直|长期|习惯|更喜欢|更偏好|默认)/u.test(clause)
      && !/(?:这一次|这次|这一回|这回|仅本次|仅这次|就这次)/u.test(clause))
    if (!text) continue
    const explicit = [
      [/别(?:这么|那么|太)?客气|别像客服|别用客服腔/u, '不用客套，像平常聊天一样说。'],
      [/直接说人话|说人话就好/u, '说得直白一点，先讲要点。'],
      [/(?:少用|别用|不用|不要用)排比/u, '用简短的自然句说清楚就好。'],
    ] as const
    const preference = explicit.find(([pattern]) => pattern.test(text))
    if (preference) {
      results.push({ badExample: '', preferredExample: preference[1], source })
      continue
    }
    const styleRequest = /(?:少用|别用|不要用|不用|回复.{0,5}(?:短一点|简短些|简洁些|直接点|口语点)|说话.{0,5}(?:自然点|直接点|口语点)|以后.{0,8}(?:叫我|称呼我))/u
    if (styleRequest.test(text) && /(?:客套|官腔|套话|书面语|敬语|语气|回复|说话|称呼我|叫我)/u.test(text)) {
      results.push({ badExample: '', preferredExample: text, source })
    }
  }
  return results.slice(0, MAX_RESULTS)
}
