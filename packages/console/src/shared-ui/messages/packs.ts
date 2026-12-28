export const zhCN = {
  "pack.inspection.title": "中台巡检",
  "pack.inspection.view": "统计指标",
  "pack.inspection.pending": "待核实执行",
  "pack.inspection.online": "在线设备",
  "pack.batchInspection.title": "批量中台巡检",
  "pack.batchInspection.scope": "巡检范围",
  "pack.batchInspection.hub": "中枢"
} as const

export const enUS = {
  "pack.inspection.title": "Hub inspection",
  "pack.inspection.view": "Metric",
  "pack.inspection.pending": "Executions awaiting verification",
  "pack.inspection.online": "Online devices",
  "pack.batchInspection.title": "Batch hub inspection",
  "pack.batchInspection.scope": "Inspection scope",
  "pack.batchInspection.hub": "Hub"
} as const satisfies Record<keyof typeof zhCN, string>
