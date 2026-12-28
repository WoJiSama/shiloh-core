import { sanitizeFinalReplyText } from '../../conversation/domain/replySanitizer.js'
import { readDeviceFrameIdentifier } from './deviceProtocol.js'

type TextCheck = (text: string) => boolean

export function companionDisplayText(text: string, allowsText?: TextCheck, maxLength = Infinity): string {
  if (allowsText?.(text) === false) return ''
  const clean = sanitizeFinalReplyText(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, ''))
  if (allowsText?.(clean) === false) return ''
  const clipped = clean.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, '')
  return clipped === clean || allowsText?.(clipped) !== false ? clipped : ''
}

export function allowsCompanionIdentifier(id: string, allowsText?: TextCheck): boolean {
  try { readDeviceFrameIdentifier(id, 'companion identifier') } catch { return false }
  return allowsText?.(id) !== false && sanitizeFinalReplyText(id) === id
}

const toolLabels = new Map([
  ['pc_stat_path', '核对文件属性'], ['pc_discover_software', '查找软件'], ['pc_inspect_tool_help', '查看软件帮助'],
  ['pc_job_start', '启动后台作业'], ['pc_job_status', '查看作业进度'], ['pc_job_stop', '停止后台作业'],
  ['jarvis_request_task_lease', '申请本次任务授权'], ['jarvis_revoke_task_lease', '收回本次任务授权'],
  ['jarvis_device_env_snapshots', '查看设备环境记录'],
  ['pc_system_info', '查看内存与进程'], ['pc_capture_screen', '截屏分析'], ['pc_active_window', '查看前台窗口'],
  ['pc_clipboard_read', '读取剪贴板'], ['pc_clipboard_write', '更新剪贴板'], ['pc_launch_app', '打开应用'],
  ['pc_list_dir', '查看文件夹'], ['pc_read_file', '读取文件'], ['pc_write_file', '保存文件'],
  ['pc_process_list', '查看内存与进程排行'], ['pc_disk_usage', '查询磁盘空间'], ['pc_network_ports', '检查端口占用'],
  ['pc_search_files', '搜索本机文件'], ['pc_open_target', '打开网页或本机文件'], ['pc_media_control', '控制音量与播放'],
  ['pc_kill_process', '结束指定进程'], ['pc_run_command', '运行程序'], ['pc_run_shell', '执行受控命令'], ['pc_lock_screen', '锁定电脑屏幕'],
  ['jarvis_device_dispatch_task', '分派跨设备任务'], ['shiloh_discover_tools', '查找可用工具'],
])

export function companionToolLabel(toolName: string): string {
  const name = toolName.startsWith('device__')
    ? toolName.slice(toolName.lastIndexOf('__') + 2).replace(/_(2e|3a|5f)/gu, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    : toolName
  return toolLabels.get(name) ?? '处理工具请求'
}
