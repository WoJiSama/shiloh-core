export const zhCN = {
  "plugins.dynamicSettings": "插件设置",
  "plugins.readOnly": "此插件没有可用的设置操作。",
  "plugins.description": "查看已注册的插件与渠道，并运行可用的插件能力。",
  "plugins.inventory": "插件清单",
  "plugins.actions": "可运行能力",
  "plugins.invoke": "提交运行",
  "plugins.output": "执行结果",
  "plugins.channels": "渠道设置",
  "plugins.manage": "管理插件",
  "plugins.channel": "渠道",
  "plugins.pack": "工作流",
  "plugins.service": "服务",
  "plugins.noSchema": "此插件没有可用的输入表单。",
  "plugins.queued": "已提交运行请求"
} as const

export const enUS = {
  "plugins.dynamicSettings": "Plugin settings",
  "plugins.readOnly": "This plugin has no settings actions available.",
  "plugins.description": "View registered plugins and channels and run available plugin actions.",
  "plugins.inventory": "Installed plugins",
  "plugins.actions": "Available actions",
  "plugins.invoke": "Request run",
  "plugins.output": "Run result",
  "plugins.channels": "Channel settings",
  "plugins.manage": "Manage plugins",
  "plugins.channel": "Channel",
  "plugins.pack": "Workflow",
  "plugins.service": "Service",
  "plugins.noSchema": "This plugin has no available input form.",
  "plugins.queued": "Run requested"
} as const satisfies Record<keyof typeof zhCN, string>
