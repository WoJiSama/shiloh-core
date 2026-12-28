import type { KernelToolDefinition, KernelToolExecutionResult } from '../../../plugin-sdk/contracts/agentKernel.js'
import { companionToolLabel } from '../../../plugin-sdk/modules/devices/domain/companionPresentation.js'

function display(value: unknown): string {
  if (Array.isArray(value)) return value.map(item => JSON.stringify(item)).join(' ')
  if (typeof value !== 'string') return String(value)
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => JSON.stringify(char).slice(1, -1)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, () => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')))
}

const readRefusal = 'SENSITIVE_PATH_APPROVAL_REQUIRED: '
const pathTools = new Set(['pc_read_file', 'pc_list_dir', 'pc_search_files', 'pc_stat_path', 'pc_inspect_tool_help', 'pc_open_target'])

export function isAbsoluteDevicePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && /^(?:\/|[a-z]:[\\/]|\\\\)/iu.test(path) && !/\p{Cc}/u.test(path)
}

/** A node can request confirmation for a resolved path. It can never supply consent. */
export function refusedReadPath(tool: KernelToolDefinition, result: KernelToolExecutionResult): string | undefined {
  if (!tool.deviceToolName || !pathTools.has(tool.deviceToolName) || result.status !== 'failed' ||
      !result.content.startsWith(readRefusal)) return
  const path = result.content.slice(readRefusal.length)
  return isAbsoluteDevicePath(path) ? path : undefined
}

/** Project only fields needed for consent. Never include file contents or arbitrary extra model fields. */
export function describeRemoteApproval(tool: KernelToolDefinition, args: Record<string, unknown>, taskId?: string, resolvedPath?: string): string | undefined {
  const request = tool.name === 'jarvis_request_task_lease'
  if (!request && !tool.deviceToolName?.startsWith('pc_')) return
  const deviceId = request ? args.deviceId : tool.deviceId
  const device = tool.deviceName ? `${display(tool.deviceName)} (${display(deviceId)})` : display(deviceId)
  const parts = [`设备 ${device}`, companionToolLabel(tool.deviceToolName ?? tool.name)]
  if (taskId) parts.push(`任务 ${display(taskId)}`)
  if (request) {
    parts.push(`工作目录 ${display(args.workingDir)}`, `允许 ${display(args.allowedToolKinds)}`,
      `约束 ${args.constraints && display(args.constraints) || '无附加约束'}`,
      args.expiresAt !== undefined ? `到期时间（Unix 毫秒）${display(args.expiresAt)}`
        : args.durationMs === undefined ? '批准后 2 小时内有效' : `批准后 ${display(args.durationMs)} 毫秒内有效`,
      '可随时收回。越界、敏感路径和高危操作需另行确认。')
  } else {
    for (const [field, label] of Object.entries({
      path: '路径', target: '目标', query: '查找', appName: '应用', executable: '程序', commandId: '程序或别名',
      args: '参数', extraArgs: '附加参数', argument: '参数', command: '命令', cwd: '工作目录', timeoutMs: '超时（毫秒）',
      pid: 'PID', expectedName: '预期进程名',
    })) {
      if (args[field] !== undefined) parts.push(`${label} ${display(args[field])}`)
    }
    if (resolvedPath) parts.push('实际路径 ' + display(resolvedPath))
    if (typeof args.content === 'string') parts.push(`写入 ${args.content.length} 字符`)
  }
  return parts.join(' · ')
}

export function storedRemoteApprovalSummary(payloadJson: string): string | undefined {
  try {
    const payload = JSON.parse(payloadJson)
    return typeof payload?.remoteSummary === 'string' ? payload.remoteSummary : undefined
  } catch { return undefined }
}
