import {
  Sparkles,
  IdCard,
  AlarmClock,
  MessageCircle,
  Bot,
  Users,
  Gamepad2,
  Drama,
  BrainCircuit,
  Workflow,
  ShieldCheck,
  UserRoundCog,
  Terminal,
  Activity,
  Database,
  ImagePlus,
  Waves,
  Coins,
  ScrollText,
  LayoutDashboard,
  MonitorSmartphone,
  Settings2
} from 'lucide-vue-next'
export const navigation = [
  {
    label: '日常运营',
    items: [
      { path: '/', label: '机器人', icon: Bot, hint: '账号与运行状态' },
      { path: '/groups', label: '群聊', icon: Users, hint: '服务群与收发统计' },
      { path: '/group-admin', label: '群管理', icon: UserRoundCog, hint: '入群验证、广告与群通知' }
    ]
  },
  {
    label: '机器人能力',
    items: [
      {
        path: '/conversation',
        label: '对话设置',
        icon: MessageCircle,
        hint: '触发、权限与回复方式'
      },
      { path: '/persona', label: '人设与绑定', icon: Drama, hint: '人设库与身份分配' },
      { path: '/ai', label: 'AI 模型', icon: BrainCircuit, hint: '渠道与模型配置' },
      { path: '/commands', label: '命令 / 骰子', icon: Terminal, hint: '命令与规则管理' },
      { path: '/semantic', label: '语义记忆', icon: Database, hint: '长期记忆与召回' },
      { path: '/simulation', label: '自主仿真', icon: Waves, hint: 'AI 自主收发与唤醒管理' },
      { path: '/person-profiles', label: '人物记忆', icon: IdCard, hint: '跨群档案与全局好感' },
      { path: '/trusteeship', label: '托付数据', icon: ScrollText, hint: '定时承诺与委托记忆' },
      { path: '/life', label: '作息与生活', icon: AlarmClock, hint: '生物钟与追番动态' },
      { path: '/games', label: '游戏', icon: Gamepad2, hint: '海龟汤题库审核与游戏参数' }
    ]
  },
  {
    label: '消息与运行',
    items: [
      { path: '/pipeline', label: '消息与搬运', icon: Workflow, hint: '可靠管道与平台授权' },
      { path: '/risk', label: '风控策略', icon: ShieldCheck, hint: '审查、限流与通知' },
      { path: '/observe', label: '运行观测', icon: Activity, hint: '请求轨迹与失败原因' },
      { path: '/tokens', label: '令牌与花费', icon: Coins, hint: '模型用量与金额' },
      { path: '/style', label: '风格学习', icon: Sparkles, hint: '学到的表达策略与修剪' }
    ]
  },
  {
    label: '创作工具',
    items: [{ path: '/draw', label: '生图工作台', icon: ImagePlus, hint: '文生图与图生图' }]
  }
]
export const pages = navigation.flatMap((group) =>
  group.items.map((item) => ({ ...item, group: group.label }))
)

export const workspaceNavigation = [
  {
    path: '/',
    label: '总览',
    group: 'core',
    icon: LayoutDashboard,
    hint: '全局态势、人设分发、设备与审批'
  },
  {
    path: '/shiloh',
    label: '对话工作台',
    group: 'core',
    icon: MessageCircle,
    hint: '全视口流式对话、按会话切人设与 L2 审批'
  },
  {
    path: '/personas',
    label: '人设与绑定',
    group: 'core',
    icon: Drama,
    hint: '人设档案库、分发绑定矩阵与口吻样例'
  },
  {
    path: '/devices',
    label: '设备与任务',
    group: 'core',
    icon: MonitorSmartphone,
    hint: '设备节点在线态势、OTA 升级与跨设备任务'
  },
  {
    path: '/memory',
    label: '记忆与知识',
    group: 'core',
    icon: Database,
    hint: '长期语义记忆、晚间日记、轻挂念与项目知识库'
  },
  {
    path: '/channels',
    label: '渠道与群聊',
    group: 'ops',
    icon: Users,
    hint: 'QQ 登录、群管理、单群策略与群扩展'
  },
  {
    path: '/models',
    label: '模型与工具',
    group: 'ops',
    icon: BrainCircuit,
    hint: 'AI 模型渠道、MCP 工具生态与创作工具'
  },
  {
    path: '/runtime',
    label: '运行观测',
    group: 'ops',
    icon: Activity,
    hint: '请求轨迹、任务调用与 Token 用量'
  },
  {
    path: '/system',
    label: '系统设置',
    group: 'ops',
    icon: Settings2,
    hint: '全局策略、安静时段、推送、服务边界与遗留模块'
  }
] as const

export const workspaceNavigationGroups = (
  [
    { group: 'core', label: '核心中枢' },
    { group: 'ops', label: '渠道与运维' }
  ] as const
).map((section) => ({
  ...section,
  items: workspaceNavigation.filter((item) => item.group === section.group)
}))

export const workspaceSecondaryNavigation = [
  { path: '/robots', label: '机器人列表', group: '/system', hint: '本人、会话、自我与行动' },
  { path: '/connections', label: '连接', group: '/channels', hint: 'QQ 登录与会话接入' },
  { path: '/features', label: '功能', group: '/channels', hint: '跑团骰娘与群游戏' },
  { path: '/resources', label: '资源库', group: '/models', hint: '人设、模型与创作资源' },
  { path: '/project-knowledge', label: '项目知识库', group: '/memory', hint: '代码仓库与会话授权' }
]

export const workspaceFeatures = {
  commands: {
    label: '骰子',
    group: '/channels',
    operation: 'config.read',
    hint: '跑团骰娘的掷骰开关与上限',
    keywords: '命令 骰子 骰娘 掷骰 跑团 TRPG'
  },
  games: {
    label: '游戏',
    group: '/channels',
    operation: 'turtle-soup.read',
    hint: '海龟汤题库、赛马娘与三角洲设置',
    keywords: '游戏 海龟汤 赛马娘 三角洲 题库'
  },
  persona: {
    label: '人设模板',
    group: '/personas',
    operation: 'persona.read',
    hint: '管理可复用模板及其引用，保存后重启生效',
    keywords: '人设 人格 角色 模板 绑定'
  },
  ai: {
    label: '模型资源',
    group: '/models',
    operation: 'providers.read',
    hint: '模型渠道、API Key、环境变量与请求权重',
    keywords: 'AI 模型 渠道 提供商 API key 凭据'
  },
  draw: {
    label: '创作工作台',
    group: '/models',
    operation: 'images.providers',
    hint: '图片生成、编辑与历史',
    keywords: '生图 图片 绘图 图像 生成 编辑'
  },
  simulation: {
    label: '会话参与（已退役）',
    group: '/system',
    legacy: true,
    operation: 'simulation.read',
    hint: '各会话的参与方式、预算与自我记录',
    keywords: '仿真 自主 会话 预算 回合'
  },
  'person-profiles': {
    label: '人物记忆（已退役）',
    group: '/system',
    legacy: true,
    operation: 'profiles.read',
    hint: '按机器人与来源会话查看人物记录',
    keywords: '人物 用户 画像 好感 记忆'
  },
  trusteeship: {
    label: '托付与承诺（已退役）',
    group: '/system',
    legacy: true,
    operation: 'trusteeship.read',
    hint: '真实承诺、托付记忆与执行结果',
    keywords: '托付 承诺 提醒 委托 定时任务'
  },
  observe: {
    label: '运行观测',
    group: '/runtime',
    operation: 'observe.read',
    hint: '实时运行记录、回合追踪与失败原因',
    keywords: '观测 日志 轨迹 请求 调试 运行明细 回合 延迟 KV 缓存'
  },
  invocations: {
    label: '调用统计',
    group: '/runtime',
    operation: 'invocations.read',
    hint: '工具与后台工作调用次数及静默失效检测',
    keywords: '调用 次数 工具 后台 工作 静默失效 统计 频次'
  },
  tokens: {
    label: '模型用量',
    group: '/runtime',
    operation: 'tokens.summary',
    hint: '实例账本中的用量和费用',
    keywords: '令牌 token 用量 花费 费用 成本'
  },
  pipeline: {
    label: '消息与搬运',
    group: '/channels',
    operation: 'pipeline.read',
    hint: '消息任务与投递状态',
    keywords: '消息 搬运 投递 管道 任务'
  },
  life: {
    label: '作息与生活（已退役）',
    group: '/system',
    legacy: true,
    operation: 'life.read',
    hint: '当前可用的作息记录与管理',
    keywords: '作息 生物钟 生活 追番'
  },
  style: {
    label: '表达学习（已退役）',
    group: '/system',
    legacy: true,
    operation: 'style.read',
    hint: '已有表达策略及其来源',
    keywords: '风格 表达 学习 语言'
  },
  semantic: {
    label: '记忆检索（已退役）',
    group: '/system',
    legacy: true,
    operation: 'semantic.read',
    hint: '当前宿主可用的检索管理',
    keywords: '语义 记忆 检索 召回 搜索 向量'
  },
  'feature-switches': {
    label: '工具与功能开关',
    group: '/system',
    operation: 'config.read',
    hint: '全局或按群设置自动搬运、指令和模型工具',
    keywords: '工具 功能 开关 启用 禁用 视频 搬运 MCP'
  },
  conversation: {
    label: '对话配置',
    group: '/channels',
    operation: 'config.read',
    hint: '私聊、主动接话判断与运行记录',
    keywords: '对话 回复 触发 权限 上下文'
  },
  risk: {
    label: '安全配置',
    group: '/system',
    operation: 'config.read',
    hint: '敏感词检查与消息输出边界',
    keywords: '风控 安全 审查 限流 通知'
  },
  groups: {
    label: '接入会话',
    group: '/channels',
    operation: 'groups.read',
    hint: '当前接入的完整会话地址',
    keywords: '群聊 群组 会话 连接 平台'
  },
  'group-admin': {
    label: '群管理',
    group: '/channels',
    operation: 'group-admin.read',
    hint: '默认审核、超长消息折叠与单群覆盖',
    keywords: '群管理 入群验证 广告 刷屏 欢迎 退群'
  }
} as const
export type WorkspaceFeature = keyof typeof workspaceFeatures

export function workspaceFeatureEntries(group: string) {
  const entries = Object.entries(workspaceFeatures) as [
    WorkspaceFeature,
    (typeof workspaceFeatures)[WorkspaceFeature]
  ][]
  return entries.filter(([, item]) => item.group === group)
}

export function workspaceFeaturePath(feature: WorkspaceFeature) {
  return feature === 'groups' ? '/connections' : '/' + feature
}
