import { computed } from 'vue'
import { useUiPreferences } from '../../../../packages/console/src/shared-ui/index'
import { invoke } from './bridge'

export interface PetSignal {
  revision: number
  state: 'idle' | 'working' | 'alert' | 'success'
  reason: 'quiet' | 'approval' | 'loop' | 'priority'
  runId?: string
  stepId?: string
  title?: string
}
export interface PetStatus { enabled: boolean; signal?: PetSignal }
export interface PetReply { ok: boolean; message: string; runId?: string }
export interface CaptureDisplay { id: number; name: string; width: number; height: number }
export interface CaptureResult { id: string; png: string }
export interface PetCommand {
  action: 'approve' | 'reject' | 'add_round' | 'status' | 'chat' | 'device' | 'workflow' | 'draft'
  revision?: number
  target?: string
  message?: string
  dropId?: string
  screenshotId?: string
}

export function petAction(command: PetCommand) { return invoke<PetReply>('pet_action', { command }) }

export function bubbleReason(signal?: PetSignal) {
  if (signal?.state !== 'alert') return undefined
  const { reason } = signal
  return reason === 'approval' || reason === 'loop' || reason === 'priority' ? reason : undefined
}

export function relativeRegion(start: { x: number; y: number }, end: { x: number; y: number }, width: number, height: number) {
  if (![start.x, start.y, end.x, end.y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined
  const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value))
  const x1 = clamp(start.x, width), x2 = clamp(end.x, width)
  const y1 = clamp(start.y, height), y2 = clamp(end.y, height)
  if (Math.abs(x1 - x2) < 4 || Math.abs(y1 - y2) < 4) return undefined
  return {
    x: Math.min(x1, x2) / width, y: Math.min(y1, y2) / height,
    width: Math.abs(x1 - x2) / width, height: Math.abs(y1 - y2) / height,
  }
}

const en = {
  companion: 'Shiloh companion', commander: 'Quick controls', settings: 'Desktop settings', close: 'Close',
  idle: 'Idle', working: 'Working', alert: 'Needs attention', success: 'Completed', hide: 'Hide companion',
  open: 'Open quick controls', dock: 'Dock at edge', undock: 'Undock', orb: 'Switch to orb', pet: 'Switch to companion',
  skin: 'Import visual skin', resetSkin: 'Restore default skin', skinFailed: 'Choose a PNG, GIF, or up to 32 PNG frames. Total size limit is 2 MB.',
  approval: 'Approval requested', loop: 'Workflow paused', priority: 'Priority update',
  approve: 'Approve', reject: 'Reject', details: 'Details', addRound: 'Add a round',
  chat: 'Chat', progress: 'Progress', devices: 'Devices', workflow: 'Workflows',
  offline: 'Quick controls are unavailable. Connect this desktop and allow companion controls in Shiloh.',
  status: 'Refresh progress', workflowList: 'Show saved workflows', workflowId: 'Saved workflow ID',
  startWorkflow: 'Start workflow', device: 'Device', runDevice: 'Run on device', message: 'Message to current role',
  send: 'Send', failed: 'Could not complete this action. Refresh and try again.',
  chooseScreen: 'Display', currentScreen: 'Current display', takeScreen: 'Select screenshot region', captureExplain: 'Drag to select a region. Press Esc to cancel.',
  confirmCapture: 'Capture region', cancel: 'Cancel', preview: 'Screenshot preview', clearPreview: 'Discard preview',
  confirmScreenshot: 'Send this screenshot to the current role', confirmShare: 'Send the selected file to this destination',
  drop: 'Share file', direct: 'Device transfer', relay: 'Via server', role: 'Current role', taskBook: 'Workflow task book',
  confirmSend: 'Confirm and send', selectDestination: 'Choose a destination', dropFailed: 'Drop one regular file up to 6 MB.',
  draftHint: 'Use a UTF-8 Markdown file up to 8 KB.', sendSuccess: 'File sent', routeHint: 'Direct when available. May use the server.',
  shortcut: 'Quick controls shortcut', shortcutSave: 'Save shortcut', shortcutSaved: 'Shortcut saved',
  shortcutHint: 'Use a key combination such as Ctrl+Shift+Space.', captureFailed: 'Could not capture the selected region.',
}
const zh: Record<keyof typeof en, string> = {
  companion: 'Shiloh 桌宠', commander: '快捷控制', settings: '桌面设置', close: '关闭',
  idle: '空闲', working: '工作中', alert: '需要关注', success: '已完成', hide: '隐藏桌宠',
  open: '打开快捷控制', dock: '停靠边缘', undock: '取消停靠', orb: '切换为悬浮球', pet: '切换为桌宠',
  skin: '导入桌宠皮肤', resetSkin: '恢复默认皮肤', skinFailed: '请选择 PNG、GIF 或最多 32 帧 PNG，总大小上限为 2 MB。',
  approval: '等待审批', loop: '工作流已暂停', priority: '重要更新',
  approve: '批准', reject: '拒绝', details: '详情', addRound: '增加一轮',
  chat: '对话', progress: '进度', devices: '设备', workflow: '工作流',
  offline: '快捷控制暂不可用。请连接此桌面，并在 Shiloh 中允许桌宠控制。',
  status: '刷新进度', workflowList: '查看已保存的工作流', workflowId: '已保存的工作流编号',
  startWorkflow: '启动工作流', device: '设备', runDevice: '在设备上运行', message: '发送给当前角色的消息',
  send: '发送', failed: '操作失败，请刷新后重试。',
  chooseScreen: '显示器', currentScreen: '当前显示器', takeScreen: '选区截图', captureExplain: '拖动选择截图区域，按 Esc 取消。',
  confirmCapture: '截取所选区域', cancel: '取消', preview: '截图预览', clearPreview: '丢弃预览',
  confirmScreenshot: '将此截图发送给当前角色', confirmShare: '将所选文件发送到此目的地',
  drop: '分享文件', direct: '传给设备', relay: '经服务器中转', role: '当前角色', taskBook: '工作流任务书',
  confirmSend: '确认并发送', selectDestination: '选择目的地', dropFailed: '请拖入一个不超过 6 MB 的普通文件。',
  draftHint: '请使用不超过 8 KB 的 UTF-8 Markdown 文件。', sendSuccess: '文件已发送', routeHint: '优先直连，必要时经服务器中转。',
  shortcut: '快捷控制热键', shortcutSave: '保存热键', shortcutSaved: '热键已保存',
  shortcutHint: '请输入组合键，例如 Ctrl+Shift+Space。', captureFailed: '无法截取所选区域。',
}

export function useCompanionText() {
  const { locale, setLocale } = useUiPreferences()
  const labels = computed(() => locale.value === 'zh-CN' ? zh : en)
  return { labels, locale, setLocale }
}
