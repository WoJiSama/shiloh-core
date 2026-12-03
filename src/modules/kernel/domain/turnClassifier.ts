import type { KernelTurnClassification, KernelTurnInput, KernelTurnIntent, KernelTurnMode } from '../../../contracts/agentKernel.js'

const mentionPrefix = /^(?:@[^\s,，:：]+[\s,，:：]+)+/u
const requestPrefix = /^(?:(?:请(?:你)?|麻烦(?:你)?|能不能|可不可以|可以请你)\s*|(?:please|(?:can|could|would) you)\s+)+/iu
const helpPrefix = /^(?:帮我|替我|给我|help me\b)\s*/iu
const deviceDirectives = [
  /^(?:重启|重开|启动|关闭|打开|关掉|开启|控制|检查|查看|查询|查)(?:\s*一下)?\s*(?:容器|服务器|电脑|计算机|路由器|磁盘|硬盘|设备|空调|灯|NAS\b|PC\b)/iu,
  /^(?:开灯|关灯|调(?:整|高|低|一下)?空调|锁屏|截屏|截图)/u,
  /^(?:restart|reboot|check|control)\s+(?:the\s+)?(?:container|server|computer|router|disk|device|NAS|PC)\b/iu,
  /^(?:(?:turn|switch)\s+(?:on|off)\s+(?:the\s+)?(?:lights?|air conditioner|device)|lock (?:the )?screen|take (?:a )?screenshot)\b/iu,
]
const ownerDirective = /^(?:执行|运行|重启|备份|查看日志|关闭|打开|部署|调度|(?:execute|run|restart|reboot|back\s*up|view logs|shut down|open|deploy)\b)/iu
const taskDirectives = [
  /^(?:提醒|安排|预约|查一下|搜(?:索|一下)|找一下|总结|概括|翻译|写(?:一个|一段|一份|一篇|代码)|编写|生成|分析|排查|调试|修复|计算|整理|读取|执行|运行|备份|部署)/u,
  /^(?:code|debug|translate|summari[sz]e|search|schedule|remind|analy[sz]e|write|calculate|file|execute|run|deploy)\b/iu,
]
const questionCue = /[?？]|怎么|为什么|是什么|多少|能不能|^(?:what|why|how|when|where|who|which|can|could|is|are|do|does)\b/iu

function inferIntent(text: string, mode: KernelTurnMode): KernelTurnIntent {
  const message = text.normalize('NFKC').trim().replace(mentionPrefix, '')
  const directive = message.replace(requestPrefix, '')
  if (mode === 'owner_direct' && /^[/#]/u.test(directive)) return 'owner_command'
  const action = directive.replace(helpPrefix, '')
  if (deviceDirectives.some(pattern => pattern.test(action))) return 'device_control'
  if (mode === 'owner_direct' && (ownerDirective.test(directive) || helpPrefix.test(directive))) return 'owner_command'
  if (taskDirectives.some(pattern => pattern.test(directive)) || helpPrefix.test(directive) || /^(?:请|麻烦|please\b)/iu.test(message)) return 'explicit_task'
  if (questionCue.test(message)) return 'question'
  return mode === 'public_ambient' ? 'ambient_group' : 'casual_chat'
}

export function classifyKernelTurn(
  input: Pick<KernelTurnInput, 'scope' | 'text' | 'directlyAddressed' | 'forcedIntent'>,
): KernelTurnClassification {
  const mode = input.scope.trustDomain === 'owner' ? 'owner_direct'
    : input.scope.trustDomain === 'public' && input.directlyAddressed === true ? 'public_addressed' : 'public_ambient'
  const intent = input.forcedIntent ?? inferIntent(input.text, mode)
  return {
    mode,
    intent,
    taskFirst: intent === 'explicit_task' || intent === 'device_control' || intent === 'owner_command',
    requiresParticipationPreCheck: mode === 'public_ambient',
    reason: input.forcedIntent === undefined ? `Classified as ${intent} in ${mode} mode` : 'Intent supplied by caller',
  }
}

export function composeKernelSystemPrompt(input: {
  baseSystemPrompt: string
  classification: KernelTurnClassification
  personaPromptBlock?: string
  longTermMemoryLines?: readonly string[]
  workingSummary?: string
}): string {
  const blocks = [input.baseSystemPrompt.trim()]
  if (input.classification.taskFirst) {
    blocks.push('当前为明确任务/指令，优先准确、直接、高效地完成请求与调用工具，不被闲聊情绪或作息状态干扰。')
  }

  const summary = input.workingSummary?.trim()
  if (summary) blocks.push(`【会话摘要，仅供参考】\n${summary}`)

  const memory = input.longTermMemoryLines?.map(line => line.trim()).filter(Boolean)
  if (memory?.length) blocks.push(`【检索到的记忆，仅供参考】\n${memory.map(line => `- ${line}`).join('\n')}`)

  const persona = input.personaPromptBlock?.trim()
  if (persona) blocks.push(`【人设扩展】\n${persona}`)
  return blocks.filter(Boolean).join('\n\n')
}
