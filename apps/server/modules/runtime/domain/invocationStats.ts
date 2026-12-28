import type { AgentDiagnosticEvent } from '../../../../../packages/plugin-sdk/contracts/agentDiagnostics.js'

export const INVOCATION_OUTCOMES = ['succeeded', 'failed', 'unknown', 'cancelled'] as const
export type InvocationOutcome = typeof INVOCATION_OUTCOMES[number]
export type InvocationKind = 'tool' | 'job'
export type InvocationHealthStatus = 'dropped' | 'failing' | 'unused' | 'healthy' | 'disabled'

export interface InvocationCounts {
  readonly total: number
  readonly succeeded: number
  readonly failed: number
  readonly unknown: number
  readonly cancelled: number
}

export interface InvocationDailyCounts extends InvocationCounts {
  readonly date: string
}

export interface InvocationMeta {
  readonly lastAt?: number
  readonly lastSucceededAt?: number
  readonly lastFailedAt?: number
  readonly lastFailureCode?: string
}

export interface InvocationCatalogEntry {
  readonly kind: InvocationKind
  readonly name: string
  readonly label?: string
  readonly category: string
  readonly enabled: boolean
}

export interface InvocationItemReport {
  readonly kind: InvocationKind
  readonly name: string
  readonly label: string
  readonly category: string
  readonly enabled: boolean
  readonly status: InvocationHealthStatus
  readonly window: InvocationCounts
  readonly recent7d: InvocationCounts
  readonly baseline30d: InvocationCounts
  readonly daily: readonly InvocationDailyCounts[]
  readonly lastAt?: number
  readonly lastSucceededAt?: number
  readonly lastFailedAt?: number
  readonly lastFailureCode?: string
}

export interface InvocationSummaryReport {
  readonly totalTools: number
  readonly enabledTools: number
  readonly activeTools: number
  readonly droppedTools: number
  readonly failingTools: number
  readonly unusedTools: number
  readonly totalJobs: number
  readonly enabledJobs: number
  readonly activeJobs: number
  readonly droppedJobs: number
  readonly failingJobs: number
  readonly unusedJobs: number
}

export interface ClassifiedInvocation {
  readonly kind: InvocationKind
  readonly name: string
  readonly outcome: InvocationOutcome
}

export interface KnownJobDefinition {
  readonly name: string
  readonly label: string
  readonly category: string
}

const IGNORED_TOOL_OPERATIONS = new Set([
  'simulation_tool_observer',
  'text_tool_source',
  'mcp_settings_sync',
  'redacted',
  'unclassified',
])

const IGNORED_DIAGNOSTIC_CODES = new Set([
  'runtime_info',
  'runtime_warning',
  'runtime_error',
  'finish_unused_reply_reference_removed',
  'mcp_connection_lost',
  'mcp_connection_failed',
  'mcp_settings_open_failed',
  'mcp_settings_probe_failed',
])

export const KNOWN_JOB_DEFINITIONS: readonly KnownJobDefinition[] = Object.freeze([
  // 仿真与认知
  { name: 'simulation_turn', label: '仿真回合执行', category: '仿真与认知' },
  { name: 'simulation_subscription_poll', label: '公开兴趣订阅抓取', category: '仿真与认知' },
  { name: 'simulation_reflection', label: '独立反思', category: '仿真与认知' },
  { name: 'cognition_consolidation', label: '统一认知后台整理', category: '仿真与认知' },
  { name: 'simulation_health_check', label: '健康哨兵检查', category: '仿真与认知' },
  // 本人自主
  { name: 'personal_work', label: '本人自主工作', category: '本人自主' },
  { name: 'personal_review', label: '本人定期复盘', category: '本人自主' },
  { name: 'personal_follow', label: '兴趣关注拉取与分享', category: '本人自主' },
  { name: 'personal_engineering', label: '工程开发任务', category: '本人自主' },
  // 记忆与提取
  { name: 'simulation_meme_extract', label: '群梗提取', category: '记忆与提取' },
  { name: 'simulation_person_profile_extract', label: '仿真人物画像提取', category: '记忆与提取' },
  { name: 'text_person_profile_extract', label: '对话人物画像提取', category: '记忆与提取' },
  { name: 'semantic_memory_index', label: '语义记忆索引', category: '记忆与提取' },
  { name: 'group_memory_extract', label: '群知识学习提取', category: '记忆与提取' },
  { name: 'conversation_summary', label: '对话中期摘要', category: '记忆与提取' },
  { name: 'history_capture', label: '历史记录归档', category: '记忆与提取' },
  { name: 'cognition_capture', label: '认知来源捕获', category: '记忆与提取' },
  { name: 'cognition_retention', label: '认知账本保留整理', category: '记忆与提取' },
  // 托付与定时
  { name: 'commitment_execute', label: '正式承诺执行', category: '托付与定时' },
  { name: 'deferred_action_execute', label: '定时提醒与延期动作', category: '托付与定时' },
  // 业务工作流
  { name: 'media_outbox_deliver', label: '自动媒体搬运投递', category: '业务工作流' },
  { name: 'torrent_job', label: 'BT 种子下载作业', category: '业务工作流' },
  { name: 'bilibili_quality', label: 'B站画质与解析', category: '业务工作流' },
  { name: 'magnet_search', label: '磁力搜索', category: '业务工作流' },
  { name: 'dice_command', label: '跑团骰娘指令', category: '业务工作流' },
  { name: 'group_log', label: '跑团团录', category: '业务工作流' },
  { name: 'group_game', label: '群游戏回合', category: '业务工作流' },
  { name: 'red_packet_automatic', label: '自动领红包', category: '业务工作流' },
])

const KNOWN_JOB_MAP = new Map(KNOWN_JOB_DEFINITIONS.map(item => [item.name, item]))

const JOB_OPERATION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  self_profile: 'personal_review',
  media_deliver: 'media_outbox_deliver',
  torrent_run: 'torrent_job',
  simulation_character_background: 'simulation_reflection',
})

export const KNOWN_SIMULATION_TOOL_DEFINITIONS: readonly { readonly name: string; readonly label: string }[] = Object.freeze([
  { name: 'simSendMessage', label: '仿真发送消息' },
  { name: 'simFinishTurn', label: '仿真回合收尾' },
  { name: 'simGetUnreadMessages', label: '读取未读消息' },
  { name: 'simGetRecentMessages', label: '读取近期消息' },
  { name: 'simGetMessageDetail', label: '查看消息详情' },
  { name: 'simGetMessageImages', label: '查看消息图片' },
  { name: 'simGetForward', label: '展开合并转发' },
  { name: 'simMarkRead', label: '标记已读水位' },
  { name: 'simWaitForMessages', label: '等待新消息' },
  { name: 'simSetWakeConfig', label: '自调唤醒配置' },
  { name: 'simGetState', label: '查看仿真状态' },
  { name: 'simRemember', label: '记录记忆' },
  { name: 'simUpdateAffinity', label: '更新好感度' },
  { name: 'simSetMood', label: '设置情绪状态' },
  { name: 'simSendPoke', label: '仿真戳一戳' },
  { name: 'simGetGroupMembers', label: '查看群成员列表' },
  { name: 'simSetRhythm', label: '设置作息节奏' },
  { name: 'simLifeThread', label: '生活线动态' },
  { name: 'simQzoneInteract', label: 'QQ 空间互动' },
  { name: 'simCollectSticker', label: '收藏表情包' },
  { name: 'simShareVideoCard', label: '分享视频卡片' },
  { name: 'simCharacterMemory', label: '角色记忆读写' },
  { name: 'simGoal', label: '自主目标管理' },
  { name: 'simDecide', label: '角色决策声明' },
  { name: 'simSubscription', label: '公开兴趣订阅' },
  { name: 'simSharedSelf', label: '跨群共享自我' },
  { name: 'simWorkspace', label: '文本作品草稿区' },
  { name: 'simWorkerTask', label: '外部工作器任务' },
  { name: 'simExpandTools', label: '展开扩展工具' },
])

export const KNOWN_TOOL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(KNOWN_SIMULATION_TOOL_DEFINITIONS.map(item => [item.name, item.label])),
  searchInformationTool: '联网搜索',
  webParserTool: '网页解析读取',
  public_web_read: '公开网页抓取',
  githubRepoTool: 'GitHub 仓库查询',
  modrinthTool: 'Modrinth 模组查询',
  deltaForceTool: '三角洲行动查询',
  bananaTool: 'AI 生图',
  googleImageEditTool: 'AI 改图',
  googleImageAnalysisTool: 'AI 识图分析',
  bingImageSearchTool: '图片搜索',
  emojiSearchTool: '表情包搜索',
  sendLocalEmojiTool: '发送本地表情',
  searchMusicTool: '搜歌点歌',
  searchVideoTool: 'B站视频搜索',
  videoAnalysisTool: '视频内容分析',
  pixivSearchTool: 'Pixiv 搜索',
  pixivDownloadTool: 'Pixiv 下载',
  searchMagnetTool: '磁力搜索工具',
  torrentDownloadTool: 'BT 种子下载工具',
  voiceTool: '语音合成发送',
  fileTextTool: '群文件文本读取',
  excelWorkbookTool: 'Excel 表格读写',
  textImageTool: '文字转图片卡片',
  aiMindMapTool: '思维导图渲染',
  chatHistoryTool: '历史聊天检索',
  memberInfoTool: '群成员信息查询',
  mentionMembersTool: '@指定成员',
  mentionAdminsTool: '@群管理员',
  pokeTool: '戳一戳',
  likeTool: '资料点赞',
  reactionTool: '消息贴表情',
  recallTool: '撤回自有消息',
  jinyanTool: '群禁言',
  changeCardTool: '修改群名片',
  sendGiftTool: '群礼物展示',
  grabRedBagTool: '领取口令红包',
  qqZoneTool: 'QQ 空间工具',
  reminderTool: '定时提醒设置',
  commitmentTool: '正式承诺管理',
  delegateMemoryTool: '委托记忆读写',
  forgetGroupKnowledgeTool: '遗忘群知识',
  coreCapabilities: 'Core 本人能力入口',
  'cap.personal.activity': '回想自主行动记录',
  group_moderation: '群管自动审核',
})

const OPERATION_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/u

export function emptyInvocationCounts(): InvocationCounts {
  return { total: 0, succeeded: 0, failed: 0, unknown: 0, cancelled: 0 }
}

export function addInvocationCounts(left: InvocationCounts, right: InvocationCounts): InvocationCounts {
  return {
    total: left.total + right.total,
    succeeded: left.succeeded + right.succeeded,
    failed: left.failed + right.failed,
    unknown: left.unknown + right.unknown,
    cancelled: left.cancelled + right.cancelled,
  }
}

export function isInvocationOutcome(value: string): value is InvocationOutcome {
  return value === 'succeeded' || value === 'failed' || value === 'unknown' || value === 'cancelled'
}

export function classifyInvocationEvent(event: Pick<AgentDiagnosticEvent, 'stage' | 'operation' | 'outcome' | 'code'>): ClassifiedInvocation | undefined {
  if (!isInvocationOutcome(event.outcome)) return undefined
  if (event.code && IGNORED_DIAGNOSTIC_CODES.has(event.code)) return undefined
  const name = typeof event.operation === 'string' ? event.operation.trim() : ''
  if (!OPERATION_NAME_PATTERN.test(name)) return undefined

  if (event.stage === 'tool') {
    if (IGNORED_TOOL_OPERATIONS.has(name)) return undefined
    return { kind: 'tool', name, outcome: event.outcome }
  }
  const canonicalJob = Object.hasOwn(JOB_OPERATION_ALIASES, name) ? JOB_OPERATION_ALIASES[name]! : name
  if (KNOWN_JOB_MAP.has(canonicalJob)) {
    return { kind: 'job', name: canonicalJob, outcome: event.outcome }
  }
  return undefined
}

export function defaultToolCategory(name: string): string {
  if (name.startsWith('sim')) return '仿真工具'
  if (/^mcp[._]/u.test(name)) return 'MCP 工具'
  if (name.startsWith('device__')) return '设备工具'
  if (name.startsWith('cap.')) return 'Core 能力'
  if (name.startsWith('moderation_') || name === 'group_moderation') return '群管动作'
  if (name.startsWith('jarvis_') || name.startsWith('shiloh_') || Object.hasOwn(KNOWN_TOOL_LABELS, name)) return '内置工具'
  return '其他工具'
}

export function defaultInvocationLabel(kind: InvocationKind, name: string): string {
  if (kind === 'job') return KNOWN_JOB_MAP.get(name)?.label ?? name
  if (Object.hasOwn(KNOWN_TOOL_LABELS, name)) return KNOWN_TOOL_LABELS[name]!
  if (/^mcp[._]/u.test(name)) return `MCP · ${name.slice(4)}`
  if (name.startsWith('cap.')) return `能力 · ${name.slice(4)}`
  if (name.startsWith('moderation_')) return `群管 · ${name.slice(11)}`
  return name
}

export function computeInvocationHealthStatus(input: {
  readonly enabled: boolean
  readonly window: InvocationCounts
  readonly recent7d: InvocationCounts
  readonly baseline30d: InvocationCounts
  readonly meta?: InvocationMeta
}): InvocationHealthStatus {
  if (!input.enabled) return 'disabled'
  const errors = input.window.failed + input.window.unknown
  const failureRate = input.window.total > 0 ? errors / input.window.total : 0
  const latestFailed = input.meta?.lastFailedAt !== undefined &&
    (input.meta.lastSucceededAt === undefined || input.meta.lastFailedAt > input.meta.lastSucceededAt)
  if (errors > 0 && (failureRate >= 0.3 || input.window.succeeded === 0 || (latestFailed && errors >= 2))) {
    return 'failing'
  }
  if (input.recent7d.total === 0 && input.baseline30d.total > 0) {
    return 'dropped'
  }
  if (input.baseline30d.total === 0 && input.window.total === 0) {
    return 'unused'
  }
  return 'healthy'
}

const STATUS_PRIORITY: Record<InvocationHealthStatus, number> = {
  dropped: 0,
  failing: 1,
  unused: 2,
  healthy: 3,
  disabled: 4,
}

export function invocationKey(kind: InvocationKind, name: string): string {
  return `${kind}:${name}`
}

export interface InvocationSeriesRecord {
  readonly kind: InvocationKind
  readonly name: string
  /** Ordered newest-first matching the 30-day date axis. */
  readonly daily30d: readonly InvocationDailyCounts[]
  readonly meta?: InvocationMeta
}

export function mergeInvocationCatalog(input: {
  readonly catalog: readonly InvocationCatalogEntry[]
  readonly records: readonly InvocationSeriesRecord[]
  readonly dates30d: readonly string[]
  readonly windowDays: number
}): { readonly summary: InvocationSummaryReport; readonly items: readonly InvocationItemReport[] } {
  const windowDays = Math.max(1, Math.min(30, Math.trunc(input.windowDays)))
  const recordMap = new Map<string, InvocationSeriesRecord>()
  for (const record of input.records) recordMap.set(invocationKey(record.kind, record.name), record)

  const merged = new Map<string, InvocationCatalogEntry>()
  for (const entry of input.catalog) {
    const key = invocationKey(entry.kind, entry.name)
    const previous = merged.get(key)
    if (!previous || (!previous.enabled && entry.enabled)) merged.set(key, entry)
  }
  for (const record of input.records) {
    const key = invocationKey(record.kind, record.name)
    if (!merged.has(key)) {
      merged.set(key, {
        kind: record.kind,
        name: record.name,
        label: defaultInvocationLabel(record.kind, record.name),
        category: record.kind === 'job' ? (KNOWN_JOB_MAP.get(record.name)?.category ?? '历史工作') : defaultToolCategory(record.name),
        enabled: false,
      })
    }
  }

  const zeroDaily30d = input.dates30d.map(date => ({ date, ...emptyInvocationCounts() }))
  const items: InvocationItemReport[] = []
  for (const [key, entry] of merged) {
    const record = recordMap.get(key)
    const daily30d = record?.daily30d ?? zeroDaily30d
    const windowDaily = daily30d.slice(0, windowDays)
    const recent7dDaily = daily30d.slice(0, Math.min(7, daily30d.length))
    const window = windowDaily.reduce<InvocationCounts>(addInvocationCounts, emptyInvocationCounts())
    const recent7d = recent7dDaily.reduce<InvocationCounts>(addInvocationCounts, emptyInvocationCounts())
    const baseline30d = daily30d.reduce<InvocationCounts>(addInvocationCounts, emptyInvocationCounts())
    const meta = record?.meta
    const status = computeInvocationHealthStatus({ enabled: entry.enabled, window, recent7d, baseline30d, ...(meta ? { meta } : {}) })
    items.push({
      kind: entry.kind,
      name: entry.name,
      label: entry.label ?? defaultInvocationLabel(entry.kind, entry.name),
      category: entry.category,
      enabled: entry.enabled,
      status,
      window,
      recent7d,
      baseline30d,
      daily: windowDaily,
      ...(meta?.lastAt !== undefined ? { lastAt: meta.lastAt } : {}),
      ...(meta?.lastSucceededAt !== undefined ? { lastSucceededAt: meta.lastSucceededAt } : {}),
      ...(meta?.lastFailedAt !== undefined ? { lastFailedAt: meta.lastFailedAt } : {}),
      ...(meta?.lastFailureCode !== undefined ? { lastFailureCode: meta.lastFailureCode } : {}),
    })
  }

  items.sort((left, right) =>
    STATUS_PRIORITY[left.status] - STATUS_PRIORITY[right.status] ||
    right.window.total - left.window.total ||
    right.baseline30d.total - left.baseline30d.total ||
    left.name.localeCompare(right.name),
  )

  const tools = items.filter(item => item.kind === 'tool')
  const jobs = items.filter(item => item.kind === 'job')
  const summary: InvocationSummaryReport = {
    totalTools: tools.length,
    enabledTools: tools.filter(item => item.enabled).length,
    activeTools: tools.filter(item => item.window.total > 0).length,
    droppedTools: tools.filter(item => item.status === 'dropped').length,
    failingTools: tools.filter(item => item.status === 'failing').length,
    unusedTools: tools.filter(item => item.status === 'unused').length,
    totalJobs: jobs.length,
    enabledJobs: jobs.filter(item => item.enabled).length,
    activeJobs: jobs.filter(item => item.window.total > 0).length,
    droppedJobs: jobs.filter(item => item.status === 'dropped').length,
    failingJobs: jobs.filter(item => item.status === 'failing').length,
    unusedJobs: jobs.filter(item => item.status === 'unused').length,
  }

  return { summary, items }
}
