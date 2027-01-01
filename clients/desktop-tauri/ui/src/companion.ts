import { computed, ref } from 'vue'
import { useUiPreferences } from '../../../../packages/console/src/shared-ui/index'
import { invoke } from './bridge'
import { builtInSkins, parseSkin, type Palette } from './local'

export interface PetSignal {
  revision: number
  state: 'idle' | 'working' | 'alert' | 'success'
  reason: 'quiet' | 'approval' | 'loop' | 'priority'
  runId?: string
  stepId?: string
  title?: string
}
export interface PetStatus { enabled: boolean; signal?: PetSignal }
export interface PetReply { ok: boolean; message: string; runId?: string; errorCode?: string; truncated?: boolean }
export interface CaptureDisplay { id: number; name: string; width: number; height: number }
export interface CaptureResult { id: string; png: string }
export interface WorkflowOption { id: string; title: string }
export interface ProgressSummary { active: number; pending: number; online: number }
export interface PetCommand {
  action: 'approve' | 'reject' | 'add_round' | 'status' | 'chat' | 'device' | 'workflow' | 'draft'
  requestId?: string
  revision?: number
  target?: string
  message?: string
  dropId?: string
  screenshotId?: string
}

export function petAction(command: PetCommand) { return invoke<PetReply>('pet_action', { command }) }

export function usePetRequest() {
  const pending = ref(false)
  const elapsed = ref(0)
  let activeId: string | undefined
  let retry: { id: string; command: string; expires: number } | undefined

  async function run(command: PetCommand): Promise<PetReply> {
    if (activeId) throw 'pet-busy'
    const serialized = JSON.stringify(command)
    if (retry?.command !== serialized || retry.expires < Date.now()) {
      retry = { id: crypto.randomUUID(), command: serialized, expires: Date.now() + 4 * 60_000 }
    }
    const id = activeId = retry.id
    const start = Date.now()
    elapsed.value = 0
    pending.value = true
    const timer = setInterval(() => { elapsed.value = Math.floor((Date.now() - start) / 1000) }, 1000)
    try {
      const reply = await petAction({ ...command, requestId: id })
      if (!['busy', 'timeout', 'turn_unknown'].includes(reply.errorCode ?? '') && retry?.id === id) retry = undefined
      return reply
    } catch (error) {
      if (!['pet-cancelled', 'pet-timeout', 'pet-offline', 'pet-busy', 'pet-upload-failed'].includes(String(error)) && retry?.id === id) retry = undefined
      throw error
    } finally {
      clearInterval(timer)
      activeId = undefined
      pending.value = false
    }
  }

  function stop() {
    if (activeId) void invoke('pet_cancel_action', { requestId: activeId }).catch(() => {})
  }

  function reset() { stop(); retry = undefined }
  return { run, stop, reset, pending, elapsed }
}

export function petErrorText(error: unknown, labels: CompanionLabels): string {
  switch (error instanceof Error ? error.message : error) {
    case 'no_model': return labels.noModel
    case 'budget_exhausted': return labels.budgetExhausted
    case 'rate_limited': return labels.rateLimited
    case 'busy': case 'pet-busy': return labels.requestBusy
    case 'timeout': return labels.modelTimeout
    case 'turn_unknown': return labels.turnUnknown
    case 'pet-timeout': return labels.requestTimeout
    case 'unauthorized': return labels.requestUnauthorized
    case 'invalid_request': case 'pet-invalid': case 'pet-stale': case 'drop-expired': case 'capture-expired': return labels.requestInvalid
    case 'pet-cancelled': return labels.waitCancelled
    case 'pet-upload-failed': return labels.attachmentUploadFailed
    case 'pet-offline': return labels.offline
    default: return labels.failed
  }
}

export function petReplyText(reply: PetReply, labels: CompanionLabels): string {
  if (!reply.ok) return petErrorText(reply.errorCode, labels)
  return reply.truncated ? `${reply.message}\n\n${labels.replyTruncated}` : reply.message
}

export function clampPetSize(value: unknown, fallback = 72): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(144, Math.max(48, Math.round(value)))
}

export function clampPetOpacity(value: unknown, fallback = 1): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0.35, Math.round(value * 100) / 100))
}

export function parseWorkflowList(raw: string): WorkflowOption[] {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '[]') return []
  const seen = new Set<string>()
  const items: WorkflowOption[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    const sep = clean.lastIndexOf(' · ')
    if (sep <= 0) continue
    const title = clean.slice(0, sep).trim()
    const id = clean.slice(sep + 3).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    items.push({ id, title: title || id })
  }
  return items
}

export function parseProgressSummary(raw: string): ProgressSummary | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const candidate = parsed as Record<string, unknown>
    for (const key of ['active', 'pending', 'online'] as const) {
      const value = candidate[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
    }
    return {
      active: candidate.active as number,
      pending: candidate.pending as number,
      online: candidate.online as number,
    }
  } catch {
    return undefined
  }
}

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

export function readSelectedSkinAccent(): Palette {
  try {
    const selected = localStorage.getItem('shiloh.desktop.skin')
    if (selected === 'pet') return builtInSkins[1]!.accent
    if (selected === 'custom') {
      return parseSkin(localStorage.getItem('shiloh.desktop.custom') ?? '').accent
    }
  } catch { /* Ignore disabled or malformed storage. */ }
  return builtInSkins[0]!.accent
}

const en = {
  companion: 'Hespera companion', commander: 'Quick controls', settings: 'Desktop settings', close: 'Close',
  idle: 'Idle', working: 'Working', alert: 'Needs attention', success: 'Completed', hide: 'Hide companion',
  open: 'Open quick controls', dock: 'Dock at edge', undock: 'Undock', orb: 'Switch to orb', pet: 'Switch to companion',
  resetPosition: 'Reset position', appearance: 'Appearance',
  passthrough: 'Click-through', passthroughOn: 'Click-through enabled', passthroughOff: 'Disable click-through',
  passthroughHint: 'Use the tray icon to turn click-through off.',
  petSize: 'Size', petOpacity: 'Opacity',
  dragHint: 'Drag to move · Double-click for quick controls',
  skin: 'Import visual skin', resetSkin: 'Restore default skin', skinFailed: 'Choose a PNG, GIF, or up to 32 PNG frames. Total size limit is 2 MB.',
  checkUpdate: 'Check for updates', checkingUpdate: 'Checking for updates…',
  updateAvailable: 'Update ready', upToDate: 'You are on the latest version.',
  installUpdate: 'Update & restart', later: 'Later',
  downloadingUpdate: 'Downloading update…', installingUpdate: 'Installing update…', restartingUpdate: 'Restarting…',
  updateFailed: 'Could not check or install the update. Try again later.',
  approval: 'Approval requested', loop: 'Workflow paused', priority: 'Priority update',
  viewPendingApproval: 'View pending approval', viewPendingAlert: 'View pending alert',
  approve: 'Approve', reject: 'Reject', details: 'Details', addRound: 'Add a round',
  chat: 'Chat', progress: 'Progress', devices: 'Devices', workflow: 'Workflows',
  online: 'Connected', disconnected: 'Offline', thinking: 'Thinking…',
  activeTasks: 'Active tasks', pendingApprovals: 'Pending approvals', onlineDevices: 'Online devices',
  offline: 'Quick controls are unavailable. Connect this desktop and allow companion controls in Hespera.',
  offlineGuide: 'Open Hespera Console → Devices and allow companion controls for this desktop.',
  chatHistory: 'Conversation', clearChat: 'Clear chat', you: 'You', assistant: 'Hespera',
  screenshotAttached: 'Screenshot attached', chatShortcutHint: 'Press Ctrl+Enter to send',
  status: 'Refresh progress', workflowList: 'Show saved workflows', workflowId: 'Saved workflow ID',
  selectWorkflow: 'Saved workflow', manualWorkflow: 'Workflow ID', refreshWorkflows: 'Refresh list',
  noWorkflows: 'No saved workflows yet', loadingWorkflows: 'Loading workflows…',
  startWorkflow: 'Start workflow', device: 'Device', runDevice: 'Run on device', message: 'Message to current role',
  noDevicesTitle: 'No paired devices found',
  noDevicesHint: 'Pair another device in Hespera Console, or make sure devices are online on the same LAN, then refresh.',
  refreshDevices: 'Refresh devices',
  send: 'Send', failed: 'Could not complete this action. Refresh and try again.',
  stopWaiting: 'Stop waiting', elapsedUnit: 's', waitCancelled: 'Stopped waiting. The Hub may still finish this request. Send it again to retrieve its result.',
  noModel: 'No eligible model is available. Configure a chat model in Hespera Console.',
  budgetExhausted: 'The daily model budget is exhausted. Try again after it resets.',
  rateLimited: 'The model provider is limiting requests. Try again shortly.',
  requestBusy: 'The Hub is handling another request for this device. Try again shortly.',
  requestTimeout: 'The request timed out. Try again to check for a result.',
  turnUnknown: 'The model may have processed this request. Check the conversation before sending another message.',
  modelTimeout: 'The model request timed out. Check the conversation before sending another message.',
  requestUnauthorized: 'Hespera could not authorize the request. Check companion access and model credentials in Console.',
  requestInvalid: 'The request or attachment is invalid or has expired. Review it and try again.',
  attachmentUploadFailed: 'The attachment could not be uploaded. Check the connection and try again.',
  replyTruncated: 'This reply was shortened to fit the desktop display.',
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
  companion: 'Hespera 桌宠', commander: '快捷控制', settings: '桌面设置', close: '关闭',
  idle: '空闲', working: '工作中', alert: '需要关注', success: '已完成', hide: '隐藏桌宠',
  open: '打开快捷控制', dock: '停靠边缘', undock: '取消停靠', orb: '切换为悬浮球', pet: '切换为桌宠',
  resetPosition: '重置位置', appearance: '外观',
  passthrough: '穿透点击', passthroughOn: '已开启穿透点击', passthroughOff: '关闭穿透点击',
  passthroughHint: '开启后鼠标将穿透桌宠，可通过系统托盘图标关闭。',
  petSize: '大小', petOpacity: '不透明度',
  dragHint: '按住拖动 · 双击打开快捷控制',
  skin: '导入桌宠皮肤', resetSkin: '恢复默认皮肤', skinFailed: '请选择 PNG、GIF 或最多 32 帧 PNG，总大小上限为 2 MB。',
  checkUpdate: '检查更新', checkingUpdate: '正在检查更新…',
  updateAvailable: '发现新版本', upToDate: '已是最新版本。',
  installUpdate: '立即更新并重启', later: '稍后',
  downloadingUpdate: '正在下载更新…', installingUpdate: '正在安装更新…', restartingUpdate: '正在重启…',
  updateFailed: '无法检查或安装更新，请稍后重试。',
  approval: '等待审批', loop: '工作流已暂停', priority: '重要更新',
  viewPendingApproval: '查看待审批', viewPendingAlert: '查看待处理提醒',
  approve: '批准', reject: '拒绝', details: '详情', addRound: '增加一轮',
  chat: '对话', progress: '进度', devices: '设备', workflow: '工作流',
  online: '已连接', disconnected: '未连接', thinking: '正在思考…',
  activeTasks: '进行中任务', pendingApprovals: '待审批', onlineDevices: '在线设备',
  offline: '快捷控制暂不可用。请连接此桌面，并在 Hespera 中允许桌宠控制。',
  offlineGuide: '请在 Hespera 控制台 → 设备 中开启此桌面的桌宠控制权限。',
  chatHistory: '对话记录', clearChat: '清空对话', you: '你', assistant: 'Hespera',
  screenshotAttached: '已附带截图', chatShortcutHint: '按 Ctrl+Enter 发送',
  status: '刷新进度', workflowList: '查看已保存的工作流', workflowId: '已保存的工作流编号',
  selectWorkflow: '已保存的工作流', manualWorkflow: '工作流编号', refreshWorkflows: '刷新列表',
  noWorkflows: '暂无已保存的工作流', loadingWorkflows: '正在加载工作流…',
  startWorkflow: '启动工作流', device: '设备', runDevice: '在设备上运行', message: '发送给当前角色的消息',
  noDevicesTitle: '暂未发现已配对设备',
  noDevicesHint: '请先在 Hespera 控制台完成设备配对，或确认其他设备已上线并处于同一局域网后刷新重试。',
  refreshDevices: '刷新设备',
  send: '发送', failed: '操作失败，请刷新后重试。',
  stopWaiting: '停止等待', elapsedUnit: '秒', waitCancelled: '已停止等待。Hub 仍可能完成此请求，重新发送可获取结果。',
  noModel: '没有可用的模型。请在 Hespera 控制台配置对话模型。',
  budgetExhausted: '每日模型调用额度已用完，请在额度重置后重试。',
  rateLimited: '模型服务限制了请求频率，请稍后重试。',
  requestBusy: 'Hub 正在处理此设备的另一个请求，请稍后重试。',
  requestTimeout: '请求超时，请重试以查看结果。',
  turnUnknown: '模型可能已经处理了本次请求。请先查看对话记录，再发送新消息。',
  modelTimeout: '模型请求超时。请先查看对话记录，再发送新消息。',
  requestUnauthorized: 'Hespera 未能授权此请求，请在控制台检查桌宠权限和模型凭据。',
  requestInvalid: '请求或附件无效或已过期，请检查后重试。',
  attachmentUploadFailed: '无法上传附件，请检查连接后重试。',
  replyTruncated: '回复内容过长，桌面端仅显示其中一部分。',
  chooseScreen: '显示器', currentScreen: '当前显示器', takeScreen: '选区截图', captureExplain: '拖动选择截图区域，按 Esc 取消。',
  confirmCapture: '截取所选区域', cancel: '取消', preview: '截图预览', clearPreview: '丢弃预览',
  confirmScreenshot: '将此截图发送给当前角色', confirmShare: '将所选文件发送到此目的地',
  drop: '分享文件', direct: '传给设备', relay: '经服务器中转', role: '当前角色', taskBook: '工作流任务书',
  confirmSend: '确认并发送', selectDestination: '选择目的地', dropFailed: '请拖入一个不超过 6 MB 的普通文件。',
  draftHint: '请使用不超过 8 KB 的 UTF-8 Markdown 文件。', sendSuccess: '文件已发送', routeHint: '优先直连，必要时经服务器中转。',
  shortcut: '快捷控制热键', shortcutSave: '保存热键', shortcutSaved: '热键已保存',
  shortcutHint: '请输入组合键，例如 Ctrl+Shift+Space。', captureFailed: '无法截取所选区域。',
}

type CompanionLabels = Record<keyof typeof en, string>

export function useCompanionText() {
  const { locale, setLocale, theme, setTheme } = useUiPreferences()
  const labels = computed(() => locale.value === 'zh-CN' ? zh : en)
  return { labels, locale, setLocale, theme, setTheme }
}
