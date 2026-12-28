import type {EmojiEvent,EmojiPluginConstructor,EmojiHashResolution,EmojiAddResult} from '../../../../../packages/core/contracts/emoji.js'
export interface EmojiAppPorts {manager:EmojiPackManager;takeImages(event:EmojiEvent):Promise<string[]>;makeForwardMsg(event:EmojiEvent,messages:unknown[],title:string):Promise<unknown>;image(file:string):unknown}
import type {EmojiPackManager} from "./EmojiPackManager.js"


import fs from "fs"
import path from "path"
import { buildVisibleFailureDetail } from "../../models/domain/visibleFailure.js"

function formatOperationFailure(error:unknown, fallback:string) {
  return error ? buildVisibleFailureDetail(error, { fallback }) : fallback
}

async function fetchImageBuffer(url:string, timeoutMs = 15000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

export function createEmojiPackPlugin(plugin:EmojiPluginConstructor,ports:EmojiAppPorts){
 const emojiPackManager=ports.manager,TakeImages=ports.takeImages
async function sendForward(e:EmojiEvent, msgs:unknown[], title = "表情包") {
  try {
    const forwardMsg = await ports.makeForwardMsg(e, msgs, title)
    await e.reply(forwardMsg)
  } catch {
    await e.reply(msgs.join("\n"))
  }
}

class EmojiPackPlugin extends plugin {
  constructor() {
    super({
      name: "表情包管理",
      dsc: "本地表情包库的导入/删除/打标管理",
      event: "message",
      priority: 500,
      rule: [
        { reg: "^#表情包导入$", fnc: "importEmoji", permission: "master" },
        { reg: "^#表情包列表(\\s+\\d+)?$", fnc: "listEmoji", permission: "master" },
        // hash 前缀可选：传了走前缀匹配；不传则从当前/引用消息提取图片用全 hash 精确匹配
        { reg: "^#表情包删除(\\s+\\S+)?$", fnc: "deleteEmoji", permission: "master" },
        { reg: "^#表情包打标(\\s+\\S+)?$", fnc: "retagEmoji", permission: "master" },
        { reg: "^#表情包预览(\\s+\\S+)?$", fnc: "previewEmoji", permission: "master" },
        { reg: "^#表情包封禁(\\s+\\S+)?$", fnc: "banEmoji", permission: "master" },
        { reg: "^#表情包解封(\\s+\\S+)?$", fnc: "unbanEmoji", permission: "master" },
        { reg: "^#表情包重载$", fnc: "reloadEmoji", permission: "master" },
        { reg: "^#表情包统计$", fnc: "emojiStats", permission: "master" },
        { reg: "^#表情包巡检$", fnc: "runMaintenance", permission: "master" },
        { reg: "^#表情包清空(\\s+确认)?$", fnc: "clearAll", permission: "master" }
      ]
    })
  }

  /**
   * 从消息文本提取 hash 前缀（去掉指令头部和首尾空白）。无参数返回空串。
   */
  extractHashPrefix(e:EmojiEvent, cmdRegex:RegExp) {
    return String(e.msg || "").replace(cmdRegex, "").trim()
  }

  /**
   * 从当前消息或引用消息提取图片，下载后计算 SHA-256，返回 [{ hash, item }] 列表。
   * item 来自 emojiPackManager.loadItems()，不在库中的图片 item=null。
   */
  async resolveQuotedHashes(e:EmojiEvent):Promise<EmojiHashResolution> {
    const urls = await TakeImages(e)
    if (!urls?.length) return { ok: false, error: "请引用一条含表情包图片的消息再发送该命令（也可以在当前消息附带图片）" }

    const items = await emojiPackManager.loadItems(true)
    const results:Extract<EmojiHashResolution,{ok:true}>["results"] = []
    for (const url of urls) {
      try {
        const buffer = await fetchImageBuffer(url)
        const hash = emojiPackManager.sha256OfBuffer(buffer)
        const item = items.find(i => i.hash === hash) || null
        results.push({ hash, item })
      } catch (err) {
        results.push({ hash: null, item: null, error: buildVisibleFailureDetail(err, { fallback: "图片下载或读取失败" }) })
      }
    }
    return { ok: true, results }
  }

  async importEmoji(e:EmojiEvent) {
    emojiPackManager.refreshConfig()
    if (!emojiPackManager.config?.enabled) {
      return e.reply("表情包系统未启用，请先在 config/message.yaml 将 emojiSystem.enabled 设为 true")
    }

    const urls = await TakeImages(e)
    if (!urls?.length) return e.reply("请在消息中附带图片，或引用一张含图片的消息后再发送 #表情包导入")

    e.reply(`正在导入 ${urls.length} 张图片...`)

    const results = []
    const hashShort = (h:unknown) => (h ? String(h).slice(0, 8) : "????????")
    const rejectReasonText = (r:Extract<EmojiAddResult,{added:false}>) => (({
      too_tiny: "文件过小 (<1KB)",
      too_large: "文件过大 (>5MB)",
      too_small: `图片尺寸过小 (${r.width}×${r.height}<96px)`,
      too_large_dim: `图片尺寸过大 (${r.width}×${r.height}>1500px)`,
      extreme_aspect: `极端纵横比 (${r.ratio})`,
      metadata_failed: `图片解析失败: ${formatOperationFailure(r.error, "无法读取图片内容")}`,
      content_filtered: `内容审查拒绝: ${formatOperationFailure(r.filterReason, "未通过内容审查")}`,
      content_filter_error: `内容审查异常: ${formatOperationFailure(r.error, "内容审查服务没有返回结果")}`,
      tag_failed: `VLM 打标失败: ${formatOperationFailure(r.error, "打标服务没有返回结果")}`,
      tag_blacklist: `tag 命中黑名单 [${(r.hitTags || []).join(",")}]`,
      unsupported_format: "不支持的图片格式"
    } as Record<string,string>)[r.reason] || `未知原因: ${r.reason}`)

    for (const url of urls) {
      try {
        const buffer = await fetchImageBuffer(url)
        const result = await emojiPackManager.addFromBuffer(buffer, { source: "manual" })
        if (result.added) {
          const tagInfo = (result.item.tags || []).join(",") || "无标签"
          const useCaseInfo = (result.item.useCases || []).join(",") || "无场景"
          results.push(`✅ ${result.item.hash.slice(0, 8)} [${tagInfo}] 场景: ${useCaseInfo}`)
        } else if (result.reason === "duplicate") {
          results.push(`⚠️ ${hashShort(result.item?.hash)} 已存在`)
        } else if (result.reason === "full") {
          results.push(`❌ 库已满 (${emojiPackManager.config.maxItems} 张)`)
          break
        } else {
          results.push(`❌ ${rejectReasonText(result)}`)
        }
      } catch (err) {
        results.push(`❌ 下载/处理失败: ${buildVisibleFailureDetail(err)}`)
      }
    }

    await sendForward(e, ["表情包导入结果:", ...results], "表情包导入")
    return true
  }

  async listEmoji(e:EmojiEvent) {
    const items = await emojiPackManager.loadItems(true)
    if (!items.length) return e.reply("本地表情包库为空")

    const pageMatch = e.msg.match(/(\d+)/)
    const page = pageMatch ? Math.max(1, parseInt(pageMatch[1]!)) : 1
    const pageSize = 10
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize))
    const start = (page - 1) * pageSize
    const pageItems = items.slice(start, start + pageSize)
    if (!pageItems.length) return e.reply(`第 ${page} 页没有数据，共 ${totalPages} 页`)

    const msgs:unknown[] = [`表情包列表 (第 ${page}/${totalPages} 页，共 ${items.length} 张)`]
    pageItems.forEach((item, i) => {
      const tags = (item.tags || []).join(",") || "无标签"
      const useCases = (item.useCases || []).join(",") || "无场景"
      const desc = item.description ? `\n${item.description}` : ""
      const flags = []
      if (item.isBanned) flags.push("封禁")
      if (item.noFileFlag) flags.push("缺文件")
      const flagStr = flags.length ? ` [${flags.join("|")}]` : ""
      const textLine = `${start + i + 1}. ${item.hash.slice(0, 8)}${flagStr}\n用 ${item.usedCount || 0} 次 | 情绪 [${tags}] | 场景 [${useCases}]${desc}`

      const abs = emojiPackManager.getAbsoluteFilePath(item)
      if (!item.noFileFlag && fs.existsSync(abs)) {
        msgs.push([ports.image(`file://${abs}`), `\n${textLine}`])
      } else {
        msgs.push(`${textLine}\n⚠️ 文件丢失`)
      }
    })
    if (totalPages > 1) msgs.push(`提示: 发送 #表情包列表 <页码> 查看其他页`)
    await sendForward(e, msgs, "表情包列表")
    return true
  }

  async deleteEmoji(e:EmojiEvent) {
    const prefix = this.extractHashPrefix(e, /^#表情包删除\s*/)

    // 模式 A：传了 hash 前缀 → 走前缀匹配
    if (prefix) {
      if (prefix.length < 4) return e.reply("hash 前缀至少 4 位，避免误删")
      const result = await emojiPackManager.removeByHashPrefix(prefix)
      if (!result.removed) return e.reply(`未找到 hash 以 ${prefix} 开头的表情包`)
      return e.reply(`已删除 ${result.removed} 张表情包`)
    }

    // 模式 B：没传 hash → 从引用图片或当前消息附带图片提取
    const resolved = await this.resolveQuotedHashes(e)
    if (!resolved.ok) return e.reply(resolved.error)

    const lines = []
    let removedTotal = 0
    for (const { hash, item, error } of resolved.results) {
      if (error || hash===null) { lines.push(`❌ 下载失败: ${error}`); continue }
      if (!item) { lines.push(`⚠️ ${hash.slice(0, 8)} 不在库中`); continue }
      const result = await emojiPackManager.removeByHashPrefix(hash)
      if (result.removed) {
        removedTotal += result.removed
        lines.push(`✅ 已删除 ${hash.slice(0, 8)}`)
      } else {
        lines.push(`❌ 删除失败 ${hash.slice(0, 8)}`)
      }
    }
    return e.reply([`已删除 ${removedTotal} 张`, ...lines].join("\n"))
  }

  async retagEmoji(e:EmojiEvent) {
    const prefix = this.extractHashPrefix(e, /^#表情包打标\s*/)

    if (prefix) {
      if (prefix.length < 4) return e.reply("请提供至少 4 位的 hash 前缀")
      e.reply("正在重新打标...")
      const result = await emojiPackManager.retagByHashPrefix(prefix)
      if (!result.updated) return e.reply(`打标失败: ${formatOperationFailure(result.error, "未找到匹配的表情包")}`)
      const tags = (result.item.tags || []).join(",") || "无标签"
      const useCases = (result.item.useCases || []).join(",") || "无场景"
      return e.reply(`已更新 ${result.item.hash.slice(0, 8)}\n标签: ${tags}\n场景: ${useCases}\n描述: ${result.item.description || "(无)"}`)
    }

    const resolved = await this.resolveQuotedHashes(e)
    if (!resolved.ok) return e.reply(resolved.error)

    e.reply(`正在为 ${resolved.results.length} 张图片重新打标...`)
    const lines = []
    for (const { hash, item, error } of resolved.results) {
      if (error || hash===null) { lines.push(`❌ 下载失败: ${error}`); continue }
      if (!item) { lines.push(`⚠️ ${hash.slice(0, 8)} 不在库中`); continue }
      const result = await emojiPackManager.retagByHashPrefix(hash)
      if (result.updated) {
        const tagInfo = (result.item?.tags || []).join(",") || "无标签"
        const useCaseInfo = (result.item?.useCases || []).join(",") || "无场景"
        lines.push(`✅ ${hash.slice(0, 8)}\n标签: ${tagInfo}\n场景: ${useCaseInfo}\n描述: ${result.item?.description || "(无)"}`)
      } else {
        lines.push(`❌ 打标失败 ${hash.slice(0, 8)}: ${formatOperationFailure(result.error, "没有返回可用标签")}`)
      }
    }
    await sendForward(e, ["打标结果", ...lines], "表情包打标")
    return true
  }

  async banEmoji(e:EmojiEvent) {
    const prefix = this.extractHashPrefix(e, /^#表情包封禁\s*/)

    if (prefix) {
      if (prefix.length < 4) return e.reply("请提供至少 4 位的 hash 前缀")
      const result = await emojiPackManager.setBannedByHashPrefix(prefix, true)
      if (!result.updated) return e.reply(`未找到 hash 以 ${prefix} 开头的表情包`)
      return e.reply(`已封禁 ${result.updated} 张表情包（不参与选图，不删除文件）`)
    }

    const resolved = await this.resolveQuotedHashes(e)
    if (!resolved.ok) return e.reply(resolved.error)

    const lines = []
    let total = 0
    for (const { hash, item, error } of resolved.results) {
      if (error || hash===null) { lines.push(`❌ 下载失败: ${error}`); continue }
      if (!item) { lines.push(`⚠️ ${hash.slice(0, 8)} 不在库中`); continue }
      const result = await emojiPackManager.setBannedByHashPrefix(hash, true)
      if (result.updated) {
        total += result.updated
        lines.push(`✅ 已封禁 ${hash.slice(0, 8)}`)
      } else {
        lines.push(`❌ 封禁失败 ${hash.slice(0, 8)}`)
      }
    }
    return e.reply([`已封禁 ${total} 张`, ...lines].join("\n"))
  }

  async unbanEmoji(e:EmojiEvent) {
    const prefix = this.extractHashPrefix(e, /^#表情包解封\s*/)

    if (prefix) {
      if (prefix.length < 4) return e.reply("请提供至少 4 位的 hash 前缀")
      const result = await emojiPackManager.setBannedByHashPrefix(prefix, false)
      if (!result.updated) return e.reply(`未找到 hash 以 ${prefix} 开头的表情包`)
      return e.reply(`已解封 ${result.updated} 张表情包`)
    }

    const resolved = await this.resolveQuotedHashes(e)
    if (!resolved.ok) return e.reply(resolved.error)

    const lines = []
    let total = 0
    for (const { hash, item, error } of resolved.results) {
      if (error || hash===null) { lines.push(`❌ 下载失败: ${error}`); continue }
      if (!item) { lines.push(`⚠️ ${hash.slice(0, 8)} 不在库中`); continue }
      const result = await emojiPackManager.setBannedByHashPrefix(hash, false)
      if (result.updated) {
        total += result.updated
        lines.push(`✅ 已解封 ${hash.slice(0, 8)}`)
      } else {
        lines.push(`❌ 解封失败 ${hash.slice(0, 8)}`)
      }
    }
    return e.reply([`已解封 ${total} 张`, ...lines].join("\n"))
  }

  async previewEmoji(e:EmojiEvent) {
    const prefix = this.extractHashPrefix(e, /^#表情包预览\s*/)

    if (prefix) {
      if (prefix.length < 4) return e.reply("请提供至少 4 位的 hash 前缀")
      const items = await emojiPackManager.loadItems()
      const item = items.find(i => i.hash.startsWith(prefix.toLowerCase()))
      if (!item) return e.reply(`未找到 hash 以 ${prefix} 开头的表情包`)
      const abs = emojiPackManager.getAbsoluteFilePath(item)
      if (!fs.existsSync(abs)) return e.reply("对应的表情包文件已丢失")
      const tags = (item.tags || []).join(",") || "无标签"
      const useCases = (item.useCases || []).join(",") || "无场景"
      await e.reply([
        ports.image(`file://${abs}`),
        `\nhash: ${item.hash}\n标签: ${tags}\n场景: ${useCases}\n描述: ${item.description || "(无)"}\n使用次数: ${item.usedCount || 0}`
      ])
      return true
    }

    const resolved = await this.resolveQuotedHashes(e)
    if (!resolved.ok) return e.reply(resolved.error)

    const lines = []
    for (const { hash, item, error } of resolved.results) {
      if (error || hash===null) { lines.push(`❌ 下载失败: ${error}`); continue }
      if (!item) { lines.push(`⚠️ ${hash.slice(0, 8)} 不在库中（可能已删除）`); continue }
      const tags = (item.tags || []).join(",") || "无标签"
      const useCases = (item.useCases || []).join(",") || "无场景"
      lines.push(`hash: ${item.hash}\n标签: ${tags}\n场景: ${useCases}\n描述: ${item.description || "(无)"}\n使用次数: ${item.usedCount || 0}\n封禁: ${item.isBanned ? "是" : "否"}`)
    }
    return e.reply(lines.join("\n----\n"))
  }

  async reloadEmoji(e:EmojiEvent) {
    emojiPackManager.refreshConfig()
    const items = await emojiPackManager.loadItems(true)
    // 重载后立刻让工具 schema 吃到新词表（不等防抖），模型无需重启即可看到新标签
    emojiPackManager.notifyCatalogChanged()
    return e.reply(`已重载，当前 ${items.length} 张表情包`)
  }

  async emojiStats(e:EmojiEvent) {
    emojiPackManager.refreshConfig()
    const stats = await emojiPackManager.stats()
    const cfg = emojiPackManager.config
    const msgs = [
      "表情包统计",
      `启用状态: ${stats.enabled ? "已启用" : "未启用"}`,
      `自动收集: ${stats.autoCollect ? "已开启" : "已关闭"}`,
      `内容审查: ${stats.contentFiltration ? "已开启" : "已关闭"}`,
      `满额替换: ${stats.doReplace ? "已开启" : "已关闭"}`,
      `周期维护: ${stats.enableMaintenance ? `已开启 (${cfg.checkIntervalMinutes || 10}分钟)` : "已关闭"}`,
      `总数: ${stats.total} / ${stats.maxItems}`,
      `已打标: ${stats.tagged}`,
      `已标使用场景: ${stats.useCaseTagged}`,
      `已生成 embedding: ${stats.embedded}`,
      `封禁: ${stats.banned}`,
      `冷门淘汰: ${stats.stalePruneEnabled ? `已开启 (${cfg.staleDays || 30}天未用, 每次${cfg.stalePruneCount || 1}张)` : "已关闭"}`,
      `存储目录: ${emojiPackManager.storeDir}`,
      `数据库文件: ${emojiPackManager.dbPath}`,
      `VLM 自动打标: ${cfg.visionTagOnAdd !== false ? "开" : "关"}`,
      `使用 embedding 召回: ${cfg.useEmbedding !== false ? "开" : "关"}`
    ]
    await sendForward(e, msgs, "表情包统计")
    return true
  }

  async runMaintenance(e:EmojiEvent) {
    emojiPackManager.refreshConfig()
    e.reply("正在执行文件一致性巡检...")
    try {
      const report = await emojiPackManager.runMaintenance()
      if (report?.skipped) {
        return e.reply("表情包系统未启用，巡检跳过")
      }
      const lines = [
        `巡检完成（当前 ${report.total} 张表情包）`,
        `· 清理无标签无向量残废: ${report.cleanedUntagged} 个`,
        `· 补登孤立文件: ${report.orphanRegistered} 个`,
        `· 新标记缺失文件: ${report.markedMissing} 个`,
        `· 自愈已恢复文件: ${report.unmarkedRestored} 个`,
        `· 冷门过期淘汰: ${report.prunedStale || 0} 个${report.prunedHashes?.length ? ` (${report.prunedHashes.join(", ")})` : ""}`
      ]
      e.reply(lines.join("\n"))
    } catch (err) {
      e.reply(`巡检失败: ${buildVisibleFailureDetail(err)}`)
    }
    return true
  }

  async clearAll(e:EmojiEvent) {
    const confirmed = /\s+确认$/.test(String(e.msg || ""))
    if (!confirmed) {
      return e.reply(
        "⚠️ 此操作会删除所有表情包记录和图片文件，无法恢复！\n" +
        "确认请发送：#表情包清空 确认"
      )
    }
    let deletedFiles = 0
    try {
      deletedFiles = await emojiPackManager.clearAllData()
      return e.reply(`✅ 表情包库已清空（删除 ${deletedFiles} 张图片文件），下次收图按强化过滤入库`)
    } catch (err) {
      return e.reply(`清空失败: ${buildVisibleFailureDetail(err)}`)
    }
  }
}

return EmojiPackPlugin
}
