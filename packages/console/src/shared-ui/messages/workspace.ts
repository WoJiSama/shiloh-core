export const zhCN = {
  "workspace.description": "用独立角色和会话处理不同工作，并为每个会话选择一台设备。",
  "workspace.roles": "角色与会话",
  "workspace.emptyChat": "还没有消息。发送一条消息以开始对话。",
  "workspace.review": "查看待审批操作"
} as const

export const enUS = {
  "workspace.description": "Keep work in separate roles and conversations, with a device selected for each conversation.",
  "workspace.roles": "Roles and conversations",
  "workspace.emptyChat": "No messages yet. Send a message to start the conversation.",
  "workspace.review": "Review approval requests"
} as const satisfies Record<keyof typeof zhCN, string>
