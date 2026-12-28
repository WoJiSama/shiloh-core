/** Display-only attachment metadata. Provider URLs and references are never retained. */
export interface SimFileMetadata { name: string }

/** Verified message metadata for text and media tools. */
export interface SimMessage {
  seq: number
  /** OneBot 消息 id（引用回复要用），可能为空 */
  messageId: string | number | null
  /** Stable queue item identity for an interaction without a platform message ID. */
  ingressId?: string
  userId: string
  name: string
  /** 纯文本（不含引用原文），上限由写入侧截断 */
  text: string
  /** 已截断的消息不能证明明确社交许可。 */
  textTruncated?: boolean
  /** epoch ms */
  at: number
  atSelf: boolean
  /** @ 了别的具体成员（不是机器人）——延续触发要跳过这种"明显在跟别人说话" */
  atOther?: boolean
  /** Specific mentions supplied by the verified incoming platform message. */
  mentionUserIds?: string[]
  quoteToSelf: boolean
  /** 引用的是别人的话：被引用人昵称 + 原文截断（判断"这句话对谁说"的关键信号） */
  quoteAuthor?: string
  quoteText?: string
  /** Attached platform reply ID, for reconstructing the visible conversation. */
  replyMessageId?: string
  /** Source ID and privacy watermark for a quote verified in this conversation. */
  quoteSource?: { messageId: string; invalidatedAt: number; image?: { count: number; authorId: string; occurredAt: number }; file?: { files: SimFileMetadata[]; authorId: string; occurredAt: number }; video?: { count: number; authorId: string; occurredAt: number; hasForward?: boolean } }
  /** 引用回复的目标 QQ（e.source 缺失时从 CQ 串解析的兜底，QQ 引用回复自动 @被回复人；名字可能已并入 quoteAuthor） */
  replyToUserId?: string
  /** 合并转发 id */
  forwardId?: string
  /** 媒体摘要标记：图片/表情数量等 */
  imageCount: number
  /** Bounded display metadata only. Video bytes, URLs and native references are never retained. */
  videoCount?: number
  /** Bounded names in the original file-part order; only a fresh source read authorizes bytes. */
  files?: SimFileMetadata[]
  /** 图片 URL（≤2 条） */
  imageUrls?: string[]
  /** 被引用消息里的图片 URL（引用别人带图的旧消息时，图在这里） */
  quoteImageUrls?: string[]
  kind: 'text' | 'poke'
}

/** Four axes stored by agent in SQLite. */
export interface SimMoodState {
  axes: { joy: number; anger: number; sorrow: number; fear: number }
  /** 上次更新时间（epoch ms）——投影起点 */
  updatedAt: number
  /** 最近变动理由（新在前，≤8 条）——审计/状态展示用 */
  reasons?: string[]
}

/** The host still reads tool grants, Qzone limits and budgets from older snapshots. */
export interface SimulationSection {
  enabled?: boolean
  qzone?: { enabled?: boolean; visitCooldownMs?: number; maxLikesPerDay?: number; maxCommentsPerDay?: number; minAffinity?: number }
  turn?: { minSendGapMs?: number; maxTurnsPerDay?: number; groups?: Record<string, number> }
  budget?: { dailyCostCny?: number; groups?: Record<string, number> }
  extraTools?: unknown
  toolPolicy?: unknown
}

export interface SimToolPolicyConfig {
  /** legacy=仅 extraTools 白名单（P0 行为，可一键回退）；open=默认放通内置安全工具再做减法 */
  mode: 'legacy' | 'open'
  /** 显式放行（可解禁 RESTRICTED 默认禁的敏感工具；自定义工具也走这里） */
  allowTools: string[]
  /** 全局减法（对 open 默认面与 allowTools 都生效） */
  denyTools: string[]
  /** 按群减法：键=群号，值=工具名数组 */
  groups: Record<string, string[]>
}
