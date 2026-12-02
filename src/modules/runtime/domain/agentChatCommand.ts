export const agentChatCommandCatalog = [
  { id: 'help', aliases: ['命令', '命令列表', '命令帮助', '帮助'], usage: '.命令 [模块]', module: '管理', description: '查看当前会话的指令及用法' },
  { id: 'dice', aliases: ['骰娘', 'dice', 'help', 'bot', 'reply', 'bye', 'dismiss'], usage: '.骰娘 [开|关|状态]、.dice、.help、.reply on/off', module: '骰子', description: '骰娘菜单与本群骰娘开关' },
  { id: 'diceRules', aliases: ['骰规则', '骰规则列表', '骰规则启用', '骰规则禁用'], usage: '.骰规则 [列表|启用|禁用] [规则名]', module: '骰子', description: '管理本群启用的规则包' },
  { id: 'diceStat', aliases: ['stat'], usage: '.stat [团名|序号]', module: '骰子', description: '查看团录中记录的骰点统计' },
  { id: 'sendOwner', aliases: ['send'], usage: '.send <留言>', module: '骰子', description: '给已配置并绑定的负责人留言' },
  { id: 'simulation', aliases: ['仿真'], usage: '.仿真 [开|关|状态|记忆|重置|模式]', module: '仿真', description: '查询和管理本群参与方式' },
  { id: 'affinity', aliases: ['好感度'], usage: '.好感度', module: '仿真', description: '查看自己的互动关系' },
  { id: 'myMemory', aliases: ['我的记忆', '搜索记忆', '删除记忆', '记忆状态', '记忆统计'], usage: '#我的记忆、#搜索记忆 关键词、#删除记忆 编号', module: '记忆', description: '查看、搜索和删除自己的记忆' },
  { id: 'groupMemory', aliases: ['群记忆', '群知识', '群工作流', '删除群知识', '删除群工作流', '清空群记忆', '清除群记忆'], usage: '#群记忆、#群知识、#群工作流、#清空群记忆', module: '记忆', description: '查看或管理当前群的资料与工作流' },
  { id: 'semantic', aliases: ['语义记忆'], usage: '.语义记忆 [状态|查询|列表|忘记|想起|重建|评估]', module: '记忆', description: '操作本群语义索引' },
  { id: 'history', aliases: ['查看群聊记录', '查看私聊记录', '搜索聊天记录', '查聊天记录', '查群聊记录', '搜索群聊记录', '清除记录', '清除群聊记录', '清除私聊记录', '群聊天记录', '聊天记录管理员'], usage: '#查看群聊记录、#搜索聊天记录 关键词、.群聊天记录 关键词', module: '历史', description: '查询和管理授权范围内的聊天记录' },
  { id: 'blacklist', aliases: ['拉黑', '取消拉黑', '拉黑列表'], usage: '#拉黑 QQ、#取消拉黑 QQ、#拉黑列表', module: '管理', description: '管理本实例的 QQ 用户黑名单' },
  { id: 'qqInfo', aliases: ['查询qq'], usage: '#查询qq <QQ>', module: '管理', description: '查看当前群内可核验的成员资料' },
  { id: 'observe', aliases: ['消息管道状态', '观测日志', '观测日志状态', '希洛调试'], usage: '.消息管道状态、#观测日志、#希洛调试', module: '管理', description: '查看当前 Core 会话状态' },
  { id: 'knowledge', aliases: ['知识库添加', '知识库删除', '知识库列表', '知识库搜索', '知识库统计', '知识库清空', 'find'], usage: '#知识库添加/删除/列表/搜索/统计/清空、.find 关键词', module: '知识库', description: '检索和维护静态知识条目' },
  { id: 'deltaForce', aliases: ['三角洲'], usage: '.三角洲 [密码|物品价值|价格历史|改枪码|特勤处利润|利润排行]', module: '游戏', description: '查询三角洲行动资料' },
  { id: 'persona', aliases: ['当前人设', '人设列表', '人设详情', '人设绑定列表', '切换人设', '人设重置', '保存人设', '删除人设', '人设重载'], usage: '#当前人设、#人设列表、#人设详情', module: '管理', description: '查看人设与会话绑定' },
  { id: 'rules', aliases: ['违禁词列表', '加违禁词', '删违禁词', '群白名单', '加群', '移除群'], usage: '#违禁词列表、#群白名单', module: '管理', description: '查看当前文字规则与 QQ 绑定' },
  { id: 'mcp', aliases: ['mcp', 'tool'], usage: '#mcp [列表|状态|重载]', module: '管理', description: '查看当前注册的 MCP 工具与状态' },
  { id: 'operations', aliases: ['观测日志', '希洛调试'], usage: '#观测日志 [失败|查询编号]、#希洛调试', module: '管理', description: '核对近期操作回执与运行状态' },
  { id: 'style', aliases: ['希洛反馈', '表达学习', '全局表达学习'], usage: '.希洛反馈 <内容>、.表达学习 [状态|报告|总结|清空]、.全局表达学习 [状态|总结|候选]', module: '记忆', description: '提交表达反馈，查看本群或角色的表达资料' },
  { id: 'emoji', aliases: ['表情包导入', '表情包列表', '表情包删除', '表情包打标', '表情包预览', '表情包封禁', '表情包解封', '表情包重载', '表情包统计', '表情包巡检', '表情包清空'], usage: '#表情包导入/列表/预览/删除/封禁/统计', module: '表情包', description: '维护当前角色的表情包库' },
] as const

export type AgentChatCommandName = (typeof agentChatCommandCatalog)[number]['id']
export interface AgentChatCommand {
  readonly id: AgentChatCommandName
  readonly name: string
  readonly argument: string
}

const aliases = new Map<string, AgentChatCommandName>(
  agentChatCommandCatalog.flatMap(command => command.aliases.map(name => [name, command.id] as const)),
)

export function parseAgentChatCommand(value: string): AgentChatCommand | undefined {
  if (value.length > 4000 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value)) return undefined
  const match = /^[.。#＃][ \t]*([^\s]+?)(?:[ \t]+([\s\S]*))?$/u.exec(value.trim())
  if (!match) return undefined
  let name = match[1]!.toLowerCase(), argument = (match[2] ?? '').trim()
  const compact = /^(bot|reply|dice|骰娘)(on|off|开|关|开启|关闭|状态|status|bye|dismiss)$/iu.exec(name)
  if (compact && !argument) { name = compact[1]!; argument = compact[2]! }
  if (name === 'dice' && /^rule(?:\s|$)/iu.test(argument)) { name = '骰规则'; argument = argument.slice(4).trim() }
  if (name === 'dicerule') name = '骰规则'
  const id = aliases.get(name)
  if (id === 'dice' && /^跑团ai(?:\s|$)/iu.test(argument)) return undefined
  if (id === 'history' && String(match[1]).startsWith('查看') && argument && !/^\d+$/u.test(argument)) return undefined
  return id ? { id, name, argument } : undefined
}

const additionalCommands = [
  { module: '群管', usage: '.群管 [面板|功能]、.广告入库/出库/样本', description: '查看和管理本群规则及审核样本' },
  { module: '骰子', usage: '.r、.ra、.st、.pc、.draw、.log', description: '掷骰、人物卡、抽牌与团录' },
  { module: '记忆', usage: '#清空我的记忆、#禁用我的记忆、#启用我的记忆', description: '管理自己的隐私与学习授权' },
  { module: '游戏', usage: '.游戏 海龟汤、.赛马娘', description: '打开已启用的群游戏' },
  { module: '媒体', usage: '.高清搬运、.音乐提取、.磁力搜索', description: '调用已启用的媒体与资源服务' },
]

export function formatAgentChatCommands(module?: string, markdown = false) {
  const definitions = [...agentChatCommandCatalog, ...additionalCommands]
  const groups = [...new Set(definitions.map(item => item.module))]
  const selected = !module || /^(?:导出|全部|all)$/iu.test(module) ? groups
    : groups.filter(name => name === module || name.includes(module))
  if (!selected.length) return '可用模块：' + groups.join('、')
  return (markdown ? '# 希洛 QQ 命令\n\n' : '') + selected.map(name =>
    (markdown ? '## ' : '【') + name + (markdown ? '\n' : '】') + '\n' +
    definitions.filter(item => item.module === name).map(item => (markdown ? '- ' : '') + item.usage + '　' + item.description).join('\n'),
  ).join('\n\n')
}
