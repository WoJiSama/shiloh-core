import type { DeltaReport } from '../../../../../packages/core/contracts/deltaForceReport.js'
import {
  createOfflineScreenshotRenderer, offlineScreenshotCsp, type OfflineScreenshotRendererOptions,
} from '../../image/infrastructure/offlineScreenshotRenderer.js'
import { buildDeltaForceReportView } from './DeltaForceReportRenderer.js'

export interface AgentDeltaForceReportRendererOptions extends OfflineScreenshotRendererOptions {}

const WIDTH = 1100
const CSP = offlineScreenshotCsp()

/** The legacy report builder supplies escaped cells and locally generated price charts. */
export function buildAgentDeltaForceReportHtml(report: DeltaReport): string {
  if (!report || typeof report !== 'object' || !Array.isArray(report.rows) || report.rows.length > 20 ||
      !Array.isArray(report.columns) || report.columns.length > 12 || JSON.stringify(report).length > 192 * 1024) throw new Error('三角洲报表超出上限')
  // SVG is only accepted from the package-owned price chart builder, never remote markup.
  for (const row of report.rows) if (row.chartSvg && (report.kind !== 'price-history' || row.chartSvg.length > 128 * 1024 ||
      /<(?!\/?(?:svg|text|defs|linearGradient|stop|rect|line|path|circle)\b)|\bon[a-z]+\s*=|(?:href|src)\s*=|url\(\s*[^#]/iu.test(row.chartSvg))) throw new Error('三角洲图表格式无效')
  const view = buildDeltaForceReportView(report)
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><title>三角洲行动</title><style>
*{box-sizing:border-box}html,body{margin:0;width:${WIDTH}px;background:#151b24;color:#e6edf5;font-family:"Noto Sans CJK SC","Microsoft YaHei",sans-serif}body{padding:26px}h1{margin:0 0 10px;font-size:30px}.meta{color:#b3c3d7;font-size:16px;margin-bottom:20px;white-space:pre-wrap;overflow-wrap:anywhere}table{width:100%;border-collapse:collapse;table-layout:auto;background:#1b2634}th,td{padding:13px 10px;border:1px solid #3a485c;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap;font-size:17px;line-height:1.5}th{background:#28394d;color:#bde6d1}.number,.rank{font-variant-numeric:tabular-nums}.strong,.name{font-weight:700}.tag{color:#a4dbb4}.muted{color:#97aac2}.price-chart{display:block;width:100%;height:330px}.history-head{display:flex;justify-content:space-between;gap:12px;margin-bottom:12px}.history-name{font-size:24px;font-weight:700}.history-stats{text-align:right}.history-meta,.history-samples{color:#a3b4c8}.history-price{font-size:26px;font-weight:700}.history-change{color:#a5ddbb}.solution-code{font-family:monospace;overflow-wrap:anywhere}.empty{padding:32px;text-align:center}
</style></head><body><h1>${view.title}</h1><div class="meta">${view.subtitle} · ${view.generatedAt}（北京时间）\n第三方资料，未经核实</div><table><thead><tr>${view.columnsHtml}</tr></thead><tbody>${view.rowsHtml}</tbody></table></body></html>`
  if (html.length > 256 * 1024) throw new Error('三角洲报表超出上限')
  return html
}

/** Each card owns a fresh browser, including late launch/page results after cancellation. */
export function createAgentDeltaForceReportRenderer(options: AgentDeltaForceReportRendererOptions = {}) {
  return createOfflineScreenshotRenderer(options, {
    width: WIDTH,
    buildHtml: buildAgentDeltaForceReportHtml,
    errors: {
      timeoutLimit: '三角洲渲染时限须为 1–5000 毫秒',
      canvasLimit: '三角洲报表内容超过画布上限',
      cancelled: () => new Error('三角洲报表渲染已取消'),
      timedOut: () => new Error('三角洲报表渲染超时'),
      expired: () => new Error('三角洲报表渲染授权已失效'),
    },
  })
}
