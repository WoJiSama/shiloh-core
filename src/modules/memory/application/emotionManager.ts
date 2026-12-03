export interface EmotionState { mood: number; energy: number; lastUpdate: number; recentEvents: { event: string; delta: number; time: number }[] }
interface EmotionConfig { enabled?: boolean; decayRate?: number; eventWeights?: Record<string, number> }
export interface EmotionPorts { store: { get(key: string): Promise<string | null>; set(key: string, value: string, options: { EX: number }): Promise<unknown> }; logger: { error(message: string): void; debug(message: string): void } }
function parseState(text: string): EmotionState {
 const value: unknown = JSON.parse(text)
 if (!value || typeof value !== 'object') throw new Error('Invalid emotion state')
 const state = value as Record<string, unknown>
 const {mood,energy,lastUpdate,recentEvents}=state
 if (typeof mood!=='number'||!Number.isFinite(mood)||typeof energy!=='number'||!Number.isFinite(energy)||typeof lastUpdate!=='number'||!Number.isFinite(lastUpdate)||!Array.isArray(recentEvents)) throw new Error('Invalid emotion state')
 const events:EmotionState['recentEvents']=recentEvents.map((item:unknown)=>{
   if (!item || typeof item!=='object') throw new Error('Invalid emotion event')
   const row=item as Record<string,unknown>
   if(typeof row.event!=='string'||typeof row.delta!=='number'||!Number.isFinite(row.delta)||typeof row.time!=='number'||!Number.isFinite(row.time)) throw new Error('Invalid emotion event')
   return {event:row.event,delta:row.delta,time:row.time}
 })
 return {mood,energy,lastUpdate,recentEvents:events}
}
export function createEmotionManagerClass(ports: EmotionPorts) {
/**
 * 情感系统管理器
 * 每个群独立的情绪状态，影响机器人回复风格
 */
class EmotionManager {
 REDIS_PREFIX: string; config: { decayRate: number; eventWeights: Record<string, number> }; defaultState: EmotionState; positiveWords: string[]; negativeWords: string[];
  constructor(config: EmotionConfig = {}) {
    this.REDIS_PREFIX = 'ytbot:emotion:'
    this.config = {
      decayRate: config.decayRate || 0.02,
      eventWeights: {
        praised: 0.1,
        scolded: -0.15,
        mentioned: 0.05,
        conversation: 0.02,
        ...config.eventWeights
      }
    }
    this.defaultState = {
      mood: 0.6,
      energy: 0.7,
      lastUpdate: Date.now(),
      recentEvents: []
    }

    // 正面词汇
    this.positiveWords = [
      '谢谢', '感谢', '厉害', '太棒了', '太牛了', '太强了', '优秀', '可爱',
      '喜欢', '爱你', '好人', '帮大忙', '太好了', 'nb', 'nice',
      '太赞了', '赞一个', '666', '很好', '不错', '聪明', '机智'
    ]

    // 负面词汇
    this.negativeWords = [
      '傻瓜', '傻子', '笨蛋', '蠢货', '废物', '垃圾',
      '闭嘴', '别烦我', '烦死我了', '讨厌', '无聊', '没用', '差劲', '恶心', '弱智', '智障'
    ]
  }

  /**
   * 获取 Redis Key
   */
  // 情绪是 bot 的个人状态:多账号同群时按 selfId 分键;<legacy> 为旧版群号键(兼容读)
  getRedisKey(groupId: unknown, selfId = "") {
    const scope = selfId ? `${String(selfId)}:` : ""
    return `${this.REDIS_PREFIX}${scope}${groupId}`
  }

  /**
   * 获取指定群的情绪状态
   */
  async getEmotion(groupId: unknown, selfId = "") {
    try {
      const key = this.getRedisKey(groupId, selfId)
      let data = await ports.store.get(key)
      // 旧数据迁移:分键前只有群号键,首次读取回源并落到新键
      if (!data && selfId) {
        const legacy = await ports.store.get(this.getRedisKey(groupId, ""))
        if (legacy) {
          await ports.store.set(key, legacy, { EX: 7 * 24 * 60 * 60 })
          data = legacy
        }
      }

      if (data) {
        const state = parseState(data)
        // 应用时间衰减
        return this.applyDecay(state)
      }

      return { ...this.defaultState }
    } catch (error) {
      ports.logger.error(`[情感系统] 获取情绪失败: ${error}`)
      return { ...this.defaultState }
    }
  }

  /**
   * 保存情绪状态
   */
  async saveEmotion(groupId: unknown, state: EmotionState, selfId = "") {
    try {
      const key = this.getRedisKey(groupId, selfId)
      state.lastUpdate = Date.now()
      await ports.store.set(key, JSON.stringify(state), { EX: 7 * 24 * 60 * 60 }) // 7天过期
    } catch (error) {
      ports.logger.error(`[情感系统] 保存情绪失败: ${error}`)
    }
  }

  /**
   * 应用时间衰减（情绪向中性回归）
   */
  applyDecay(state: EmotionState) {
    const now = Date.now()
    const hoursPassed = (now - state.lastUpdate) / (1000 * 60 * 60)

    if (hoursPassed < 0.1) return state // 不到6分钟不衰减

    const decayAmount = this.config.decayRate * hoursPassed

    // mood 向 0.5 回归
    if (state.mood > 0.5) {
      state.mood = Math.max(0.5, state.mood - decayAmount)
    } else if (state.mood < 0.5) {
      state.mood = Math.min(0.5, state.mood + decayAmount)
    }

    // energy 向 0.7 回归
    if (state.energy > 0.7) {
      state.energy = Math.max(0.7, state.energy - decayAmount)
    } else if (state.energy < 0.7) {
      state.energy = Math.min(0.7, state.energy + decayAmount)
    }

    state.lastUpdate = now
    return state
  }

  /**
   * 分析消息内容，判断情绪事件类型
   */
  analyzeMessage(content: string, isAtBot = false) {
    if (!content) return null

    const lowerContent = content.toLowerCase()

    // 先检查带上下文的辱骂，避免同一句里的夸奖掩盖它。
    if (this.negativeWords.some(word => lowerContent.includes(word))
        || /你(?:也太|真|太|好|很)?[傻笨蠢烦菜丑](?:死了|啊|呀|吧|了)?(?=$|[\s\p{P}])/u.test(lowerContent)
        || /(?:^|[\s\p{P}]|你)(?:给我)?滚(?:吧|开|出去|远点)?(?=$|[\s\p{P}])/u.test(lowerContent)) {
      return 'scolded'
    }

    if (this.positiveWords.some(word => lowerContent.includes(word))
        || /(?:真|好|很)[棒牛强](?:啊|呀|哦|了)?(?=$|[\s\p{P}])/u.test(lowerContent)
        || /(?:^|[\s\p{P}])[棒牛强](?:啊|呀|哦)(?=$|[\s\p{P}])/u.test(lowerContent)) {
      return 'praised'
    }

    // 被@
    if (isAtBot) {
      return 'mentioned'
    }

    // 普通对话
    return 'conversation'
  }

  /**
   * 更新指定群的情绪
   */
  async updateEmotion(groupId: unknown, event: string, customDelta: number | null = null, selfId = "") {
    try {
      const state = await this.getEmotion(groupId, selfId)
      const delta = customDelta !== null ? customDelta : (this.config.eventWeights[event] || 0)

      // 更新 mood
      state.mood = Math.max(0, Math.min(1, state.mood + delta))

      // 更新 energy（对话消耗精力，被夸增加精力）
      if (event === 'conversation') {
        state.energy = Math.max(0, Math.min(1, state.energy - 0.01))
      } else if (event === 'praised') {
        state.energy = Math.max(0, Math.min(1, state.energy + 0.03))
      } else if (event === 'scolded') {
        state.energy = Math.max(0, Math.min(1, state.energy - 0.05))
      }

      // 记录最近事件（保留最近10条）
      state.recentEvents.unshift({
        event,
        delta,
        time: Date.now()
      })
      if (state.recentEvents.length > 10) {
        state.recentEvents = state.recentEvents.slice(0, 10)
      }

      await this.saveEmotion(groupId, state, selfId)

      ports.logger.debug(`[情感系统] 群${groupId} 情绪更新: ${event} (${delta > 0 ? '+' : ''}${delta}) → mood=${state.mood.toFixed(2)}, energy=${state.energy.toFixed(2)}`)

      return state
    } catch (error) {
      ports.logger.error(`[情感系统] 更新情绪失败: ${error}`)
      return this.defaultState
    }
  }

  /**
   * 根据消息内容自动更新情绪
   */
  async updateEmotionFromMessage(groupId: unknown, content: string, isAtBot = false, selfId = "") {
    const event = this.analyzeMessage(content, isAtBot)
    if (event) {
      return await this.updateEmotion(groupId, event, null, selfId)
    }
    return await this.getEmotion(groupId, selfId)
  }

  /**
   * 生成情绪描述（注入到 prompt）
   */
  getEmotionPrompt(state: EmotionState) {
    const prompts = []

    // 心情描述
    if (state.mood >= 0.8) {
      prompts.push('你现在心情非常好，回复充满热情和活力')
    } else if (state.mood >= 0.7) {
      prompts.push('你现在心情不错，回复积极友好')
    } else if (state.mood <= 0.35) {
      prompts.push('日常闲聊时语气可以平和一些')
    }

    // 精力描述
    if (state.energy <= 0.4) {
      prompts.push('日常闲聊时表达可以简洁一些')
    }

    if (!prompts.length) return ''
    prompts.push('始终提供有帮助、准确的回答，充分回应用户的实际请求')
    return prompts.join('。') + '。'
  }

  /**
   * 获取情绪状态并生成 prompt
   */
  async getEmotionPromptForGroup(groupId: unknown, selfId = "") {
    const state = await this.getEmotion(groupId, selfId)
    return this.getEmotionPrompt(state)
  }
}
return EmotionManager
}
