import type { GenericLifeInterest, LifeInterestKind } from '../../../contracts/personaExtension.js'

const KIND_LABELS: Record<LifeInterestKind, string> = {
  anime: '番剧',
  game: '游戏',
  rss: 'RSS订阅',
  github: 'GitHub项目',
  steam: 'Steam',
  book: '阅读',
  music: '音乐',
  custom: '兴趣',
}
const MAX_NOTES = 12
const MAX_NOTE_CHARS = 160

function readText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function readId(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : readText(value)
}

function readNumber(value: unknown): number {
  const number = typeof value === 'string' || typeof value === 'number' ? Number(value) : 0
  return Number.isFinite(number) ? number : 0
}

function isLifeInterestKind(value: unknown): value is LifeInterestKind {
  return typeof value === 'string' && Object.hasOwn(KIND_LABELS, value)
}

function httpSourceUrl(value: string): string | undefined {
  const url = value.trim()
  return /^https?:\/\/[^/\s\\][^\s\\]*$/iu.test(url) && URL.canParse(url) ? url : undefined
}

function normalizeNotes(values: readonly unknown[]): string[] {
  const notes = new Set<string>()
  for (const value of values) {
    const note = readText(value).slice(0, MAX_NOTE_CHARS).trimEnd()
    if (!note) continue
    notes.add(note)
    if (notes.size === MAX_NOTES) break
  }
  return [...notes]
}

export function normalizeGenericLifeInterests(raw: unknown, maxItems = 8): GenericLifeInterest[] {
  const limit = Math.max(0, Math.floor(maxItems))
  if (!Array.isArray(raw) || !limit) return []
  const interests: GenericLifeInterest[] = []
  const seenIds = new Set<string>()

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const row = item as Record<string, unknown>
    const id = readId(row.id)
    const kind = row.kind
    const title = readText(row.title).slice(0, 60).trimEnd()
    const sourceId = readId(row.sourceId)
    if (!id || !title || !sourceId || !isLifeInterestKind(kind) || seenIds.has(id)) continue

    const rawUrl = readText(row.sourceUrl)
    const lastEpisode = readNumber(row.lastEpisode)
    const legacyAnime = kind === 'anime' && !rawUrl && lastEpisode > 0 && /^\d+$/u.test(sourceId)
    const sourceUrl = legacyAnime ? `https://www.bilibili.com/bangumi/play/ss${sourceId}` : httpSourceUrl(rawUrl)
    const progressLabel = readText(row.progressLabel) || (legacyAnime ? `看到第 ${lastEpisode} 集` : '')
    const status = row.status === 'paused' || row.status === 'dropped' ? row.status : 'active'

    interests.push({
      id,
      kind,
      title,
      sourceId,
      status,
      addedAt: readNumber(row.addedAt),
      lastSyncAt: readNumber(row.lastSyncAt),
      notes: Array.isArray(row.notes) ? normalizeNotes(row.notes) : [],
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(progressLabel ? { progressLabel } : {}),
    })
    seenIds.add(id)
    if (interests.length === limit) break
  }

  return interests
}

export function mergeLifeInterestUpdate(
  interest: GenericLifeInterest,
  update: { newNotes: readonly string[]; progressLabel?: string; now: number },
): GenericLifeInterest {
  const { progressLabel, ...rest } = interest
  const nextProgress = (update.progressLabel ?? progressLabel)?.trim()
  return {
    ...rest,
    lastSyncAt: update.now,
    notes: normalizeNotes([...update.newNotes, ...interest.notes]),
    ...(nextProgress ? { progressLabel: nextProgress } : {}),
  }
}

export function formatGenericLifeInterestsPrompt(
  interests: readonly GenericLifeInterest[],
  options: { maxActive?: number; commonTopicHints?: readonly string[] } = {},
): string {
  const active = interests.filter(interest => interest.status === 'active').slice(0, Math.max(0, options.maxActive ?? 3))
  if (!active.length) return ''

  const lines = [
    '【近期兴趣】只在话题相关或有人问起时自然提及。以记录的进度和笔记为依据，绝不编造未见的更新或细节。遇到明确请求时，专注于用户当前的任务。',
  ]
  for (const interest of active) {
    const label = KIND_LABELS[interest.kind]
    const detail = interest.progressLabel ? `${label}，${interest.progressLabel}` : label
    const sourceUrl = httpSourceUrl(interest.sourceUrl ?? '')
    lines.push(`- 《${interest.title}》（${detail}）${sourceUrl ? ` ${sourceUrl}` : ''}`)
    for (const note of interest.notes.slice(0, 4)) lines.push(`  · ${note}`)
  }
  const commonTopics = options.commonTopicHints?.map(text => text.trim()).filter(Boolean).slice(0, 3)
  if (commonTopics?.length) lines.push(`可以留意的共同话题有${commonTopics.join('、')}。`)
  return lines.join('\n')
}
