import type { GenericLifeInterest, PersonaExtension, PersonaExtensionContext } from '../../packages/plugin-sdk/contracts/personaExtension.js'
import type { ShilohInnerState } from '../../packages/plugin-sdk/contracts/livingMemory.js'
import type { SimMoodState } from '../../packages/plugin-sdk/contracts/simulation.js'
import { isNeutralMood, MOOD_AXES, MOOD_DECAY_NOTE_AFTER_MS, MOOD_HALF_LIFE_MS, MOOD_RESTING, projectMood } from '../../packages/plugin-sdk/modules/persona/domain/mood.js'
import type { RhythmWindow } from './modules/persona/domain/rhythm.js'
import { isSleeping, isValidRhythmWindow, staleMessageNote } from './modules/persona/domain/rhythm.js'
import { formatGenericLifeInterestsPrompt } from '../../packages/plugin-sdk/modules/persona/domain/genericLifeInterests.js'

function createBuiltinExtension(
  definition: Omit<PersonaExtension, 'allowedDuringTaskFirst' | 'collectPrompt'> & { readonly priority: number },
  collectContent: (context: PersonaExtensionContext) => Promise<string | null>,
): PersonaExtension {
  return {
    ...definition,
    allowedDuringTaskFirst: false,
    async collectPrompt(context) {
      const content = await collectContent(context)
      return content ? { extensionId: definition.id, kind: definition.kind, priority: definition.priority, content } : null
    },
  }
}

function isCasualTurn(context: PersonaExtensionContext): boolean {
  return context.intent === 'casual_chat' || context.intent === 'ambient_group'
}

function isPublicGroup(context: PersonaExtensionContext): boolean {
  return context.trustDomain === 'public' && context.scope.trustDomain === 'public' && context.scope.scopeKind === 'group'
}

const MOOD_TONES = {
  joy: '心情轻快',
  anger: '有些烦躁',
  sorrow: '有些伤感',
  fear: '有些担心',
}

const SUBTLE_MOOD_TONES: Readonly<Record<string, string>> = {
  curious: '带着一点好奇',
  cozy: '感觉惬意放松',
}

export function createMoodPersonaExtension(options: {
  getMood: (ctx: PersonaExtensionContext) => Promise<SimMoodState | null> | SimMoodState | null
  halfLifeMs?: number
}): PersonaExtension {
  const halfLifeMs = options.halfLifeMs ?? MOOD_HALF_LIFE_MS
  return createBuiltinExtension({ id: 'mood', kind: 'mood', priority: 10, description: 'Decaying emotional undertone' }, async context => {
    const mood = await options.getMood(context)
    if (!mood) return null
    const axes = projectMood(mood, context.now, halfLifeMs)
    const elapsedMs = Math.max(0, context.now - mood.updatedAt)
    const recentReason = mood.reasons?.[0]?.trim().toLowerCase()
    const subtleTone = recentReason && elapsedMs < halfLifeMs ? SUBTLE_MOOD_TONES[recentReason] : undefined
    const fading = elapsedMs > MOOD_DECAY_NOTE_AFTER_MS

    if (isNeutralMood(axes)) {
      if (!subtleTone) return null
      const undertone = `此刻${subtleTone}。让这点心情轻轻体现在用词和节奏里，耐心回应对方。`
      return fading ? `${undertone}这些感受正在淡去，留一点余韵就好。` : undertone
    }

    const tones = MOOD_AXES
      .filter(axis => !isNeutralMood({ ...MOOD_RESTING, [axis]: axes[axis] }))
      .map(axis => {
        if (axis === 'joy') {
          if (axes.joy < MOOD_RESTING.joy) return '兴致稍低'
          if (subtleTone) return subtleTone
        }
        return MOOD_TONES[axis]
      })
    const undertone = `此刻${tones.join('，')}。让这点心情轻轻体现在用词和节奏里，耐心回应对方。`
    return fading ? `${undertone}这些感受正在淡去，留一点余韵就好。` : undertone
  })
}

export function createRhythmPersonaExtension(options: {
  getRhythm: (ctx: PersonaExtensionContext) => Promise<RhythmWindow | null> | RhythmWindow | null
  timezoneOffsetHours?: number | (() => number)
  staleThresholdMs?: number
}): PersonaExtension {
  const resolveTimezoneOffsetHours = (): number => {
    const raw = typeof options.timezoneOffsetHours === 'function'
      ? options.timezoneOffsetHours()
      : options.timezoneOffsetHours
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 8
  }
  return createBuiltinExtension({ id: 'rhythm', kind: 'rhythm', priority: 20, description: 'Local conversation rhythm' }, async context => {
    const lines: string[] = []
    if (isCasualTurn(context)) {
      const rhythm = await options.getRhythm(context)
      const offsetMs = resolveTimezoneOffsetHours() * 60 * 60_000
      const hour = new Date(context.now + offsetMs).getUTCHours()
      if (rhythm && isValidRhythmWindow(rhythm) && isSleeping(hour, rhythm)) {
        lines.push('现在是作息上的深夜时段。闲聊时语气可以轻松、安静一点，照常认真回应对方的问题和请求。')
      }
    }
    if (isPublicGroup(context) && context.latestIncomingAt !== undefined) {
      const note = staleMessageNote(context.latestIncomingAt, context.now, options.staleThresholdMs)
      if (note) lines.push(note)
    }
    return lines.length ? lines.join('\n') : null
  })
}

export function createLivingStatePersonaExtension(options: {
  getState: (ctx: PersonaExtensionContext) => Promise<ShilohInnerState | null>
  timezoneOffsetHours: () => number
  allowsText: (text: string) => boolean
}): PersonaExtension {
  return createBuiltinExtension({ id: 'livingState', kind: 'rhythm', priority: 15, description: 'Current activity and energy' }, async ctx => {
    if (ctx.taskFirst) return null
    const hour = new Date(ctx.now + options.timezoneOffsetHours() * 3_600_000).getUTCHours()
    const phase = hour < 6 ? '夜深了' : hour < 10 ? '清晨慢慢醒来' : hour < 12 ? '上午' :
      hour < 14 ? '午间小歇' : hour < 18 ? '下午' : hour < 21 ? '傍晚放松下来' : '夜里渐渐安静'
    const state = await options.getState(ctx)
    const details = [phase, state ? '精力 ' + state.energy + '/100' : '']
    if (state && ctx.trustDomain === 'owner' && ctx.scope.trustDomain === 'owner' && state.agentId === ctx.scope.agentId) {
      const recent = [state.currentActivity, ...state.recentSlices.slice(-2).map(slice => slice.text)]
      details.push(...new Set(recent.filter(text => text && options.allowsText(text)).map(text => text.slice(0, 100))))
    }
    const content = '【此刻状态】' + details.filter(Boolean).join('，') + '。自然融入，不必每句报备。'
    return options.allowsText(content) ? content : null
  })
}

export function createLifeInterestsPersonaExtension(options: {
  getInterests: (ctx: PersonaExtensionContext) => Promise<readonly GenericLifeInterest[]> | readonly GenericLifeInterest[]
  getCommonTopicHints?: (ctx: PersonaExtensionContext) => Promise<readonly string[]> | readonly string[]
}): PersonaExtension {
  return createBuiltinExtension({
    id: 'life_interests', kind: 'life_interests', priority: 30, description: 'Verified notes on current interests',
  }, async context => {
    const interests = await options.getInterests(context)
    if (!interests.some(interest => interest.status === 'active')) return null
    const commonTopicHints = await options.getCommonTopicHints?.(context) ?? []
    return formatGenericLifeInterestsPrompt(interests, { commonTopicHints })
  })
}

export function createGroupCulturePersonaExtension(options: {
  getGroupMemes: (ctx: PersonaExtensionContext) => Promise<readonly string[]> | readonly string[]
  maxItems?: number
}): PersonaExtension {
  const maxItems = Math.max(0, Math.floor(options.maxItems ?? 4))
  return createBuiltinExtension({
    id: 'group_culture', kind: 'group_culture', priority: 40, description: 'Expressions from the current public group',
    allowedTrustDomains: ['public'],
  }, async context => {
    if (!isPublicGroup(context) || !isCasualTurn(context) || !maxItems) return null
    const memes = await options.getGroupMemes(context)
    const items = new Set<string>()
    for (const meme of memes) {
      const text = meme.trim().replace(/\s+/gu, ' ').slice(0, 80).trimEnd()
      if (!text) continue
      items.add(text)
      if (items.size === maxItems) break
    }
    return items.size ? `【本群用语】只在符合本群语境时自然使用。\n${[...items].map(item => `- ${item}`).join('\n')}` : null
  })
}

export function createQzonePersonaExtension(options: {
  getSocialSummary: (ctx: PersonaExtensionContext) => Promise<string | null> | string | null
}): PersonaExtension {
  return createBuiltinExtension({
    id: 'qzone', kind: 'social_aura', priority: 50, description: 'Recent QQ Qzone context', allowedPlatforms: ['qq'],
  }, async context => {
    if (context.platform !== 'qq' || !isCasualTurn(context)) return null
    const summary = (await options.getSocialSummary(context))?.trim()
    return summary ? `【QQ 空间近况】只在相关的 QQ 闲聊中自然提及，以这份摘要为准。\n${summary}` : null
  })
}
