import fs from "fs"
import path from "path"
import type {Browser} from "puppeteer"
import {adminRecord,adminError} from "../../../../../packages/core/contracts/groupAdmin.js"
import type {AdminEvent,GroupAdminLogger} from "../../../../../packages/core/contracts/groupAdmin.js"
import {resolveGroupAdminSettings} from "../domain/groupAdminPolicy.js"
import {normalizeGroupModerationConfig} from "../domain/groupModerationRules.js"
import type {GroupModerationManager} from "./GroupModerationManager.js"

import { buildCompoundRuleUpdate, buildCompoundRulesText, buildFeatureHelp, buildGroupAdminOverrideUpdates, buildGroupAdminPageData,
  buildGroupAdminPageHtml, buildGroupAdminPageText, buildWhitelistText, buildWhitelistUpdate, parseGroupAdminCommand,
  type FeatureChange, type FeatureDef, type GroupAdminPageData } from "./groupAdminPresentation.js"
export * from "./groupAdminPresentation.js"

type Data = Record<string, unknown>

// ---------- 插件 ----------

export interface GroupAdminPagePorts {
  readSettings():Data
  applyUpdates(updates:Data):unknown
  logger?:GroupAdminLogger
  cwd:string
  getSharedBrowser():Promise<Browser>
  scheduleSharedBrowserClose():void
  image(imagePath:string):unknown
}

export function createGroupAdminPageMessage(Plugin:new(options:Record<string,unknown>)=>object,ports:GroupAdminPagePorts,manager:GroupModerationManager) {
  async function renderPage(data:GroupAdminPageData) {
    const outputDir = path.join(ports.cwd, "resources", "shiloh-plugin", "group_admin_pages")
    await fs.promises.mkdir(outputDir, { recursive: true })
    const outputPath = path.join(outputDir, `group-admin-page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
    const browser = await ports.getSharedBrowser()
    const page = await browser.newPage()
    try {
      await page.setViewport({ width: 760, height: 900, deviceScaleFactor: 2 })
      await page.setContent(buildGroupAdminPageHtml(data), { waitUntil: "domcontentloaded", timeout: 30000 })
      const height = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height))
      await page.screenshot({ path: outputPath, clip: { x: 0, y: 0, width: 760, height: Math.max(1, height) }, type: "png" })
      return outputPath
    } finally {
      await page.close().catch(() => {})
      ports.scheduleSharedBrowserClose()
    }
  }

  async function deletePage(path_ = "") {
    if (!path_) return
    try { await fs.promises.unlink(path_) } catch {}
  }

  async function sendPage(e:AdminEvent & {reply(message:unknown):Promise<unknown>}) {
    const data = buildGroupAdminPageData(ports.readSettings(), e.group_id)
    let imagePath = ""
    try {
      imagePath = await renderPage(data)
      await e.reply(ports.image(imagePath))
    } catch (error) {
      ports.logger?.warn?.(`[GroupAdminPage] 面板渲染失败，改发文本: ${adminError(error)}`)
      await e.reply(buildGroupAdminPageText(data))
    } finally {
      await deletePage(imagePath)
    }
    return true
  }

  function canManage(e:AdminEvent) {
    const config = manager.getConfig(e.group_id)
    return Boolean(e?.isMaster || manager.isNativeGroupAdmin(e) || manager.isConfiguredAdmin(config, e.group_id, e.user_id))
  }

  function notAllowedMessage() {
    return "只有群主、群管理或群管配置的管理员可以用命令修改，发送 .群管 查看当前面板。"
  }

  return class GroupAdminPageMessage extends Plugin {
    constructor() {
      super({
        name: "群管理-群管面板",
        dsc: "群内群管面板：.群管 查看面板，.群管 <功能> [开|关|参数 值...] 查看用法与配置",
        event: "message.group",
        priority: 4800,
        rule: [
          { reg: "^[#＃.。]\\s*群管\\s+\\S", fnc: "handleGroupAdminCommand" },
          { reg: "^[#＃.。]\\s*群管(?:\\s*(?:页面|面板|帮助|help))?\\s*$", fnc: "handleGroupAdminView" }
        ]
      })
    }

    async handleGroupAdminView(e:AdminEvent & {reply(message:unknown):Promise<unknown>}) {
      return await sendPage(e)
    }

    describeChange(feature:FeatureDef, change:FeatureChange) {
      const param = feature.params.find(item => item.path === change.path)
        || feature.textParams.find(item => item.path === change.path)
      const label = param?.label || (feature.togglePath === change.path ? "开关" : change.path)
      const value = typeof change.value === "boolean" ? (change.value ? "开" : "关") : String(change.value)
      return `${label}=${value}`
    }

    async handleGroupAdminCommand(e:AdminEvent & {reply(message:unknown):Promise<unknown>}) {
      const command = parseGroupAdminCommand(e.msg)
      if (!command) return false
      if (!command.ok) {
        await e.reply(command.message)
        return true
      }
      if (command.type === "view") return await sendPage(e)

      // 功能语法：.群管 <功能> —— 帮助对所有人可见，修改需要权限
      if (command.type === "feature") {
        if (command.action === "help") {
          await e.reply(buildFeatureHelp(command.feature, ports.readSettings(), e.group_id))
          return true
        }
        if (!canManage(e)) {
          await e.reply(notAllowedMessage())
          return true
        }
        const changes = command.action === "toggle"
          ? [{ path: command.feature.togglePath!, value: command.enable }]
          : command.changes
        ports.applyUpdates(buildGroupAdminOverrideUpdates(ports.readSettings(), e.group_id,
          changes.map(change => ({ module: command.feature.module, path: change.path, value: change.value }))))
        const summary = changes.map(change => this.describeChange(command.feature, change)).join("、")
        ports.logger?.info?.(`[GroupAdminPage] ${e.group_id} user=${e.user_id} ${command.feature.label}: ${summary}`)
        await e.reply(`已设置「${command.feature.label}」：${summary}，发送 .群管 查看最新面板。`)
        return true
      }

      // 白名单语法：.群管 白名单 [添加|删除 <QQ>] —— 列表所有人可见,修改需要权限
      if (command.type === "whitelist") {
        if (command.action === "list") {
          const moderation = normalizeGroupModerationConfig(adminRecord(ports.readSettings().groupModeration))
          const names:Record<string,string> = {}
          try {
            const group = await manager.getGroup(e, e.group_id!)
            const memberMap = await group?.getMemberMap?.()
            for (const id of moderation.whitelist) {
              const member = memberMap?.get(id) || memberMap?.get(Number(id)) || memberMap?.get(String(id))
              const name = String(member?.card || member?.nickname || "").trim()
              if (name) names[id] = name
            }
          } catch (error) {
            ports.logger?.warn?.(`[GroupAdminPage] 白名单昵称查询失败 group=${e.group_id}: ${adminError(error)}`)
          }
          await e.reply(buildWhitelistText(moderation.whitelist, names))
          return true
        }
        if (!canManage(e)) {
          await e.reply(notAllowedMessage())
          return true
        }
        const update = buildWhitelistUpdate(ports.readSettings(), command.action, command.userId)
        if (!update) {
          await e.reply("QQ 号需要是 5-12 位数字")
          return true
        }
        ports.applyUpdates(update)
        const count = (update["groupModeration.whitelist"] as string[]).length
        ports.logger?.info?.(`[GroupAdminPage] ${e.group_id} user=${e.user_id} 白名单${command.action === "add" ? "添加" : "删除"} ${command.userId}`)
        await e.reply(`已${command.action === "add" ? "添加" : "删除"} ${command.userId}，当前白名单 ${count} 人。发送 .群管 白名单 查看列表。`)
        return true
      }

      // 复合规则语法：.群管 复合规则 [序号] [开|关|参数 值]
      if (command.type === "compound") {
        const settings = ports.readSettings()
        const rules = normalizeGroupModerationConfig(resolveGroupAdminSettings(settings, String(e.group_id || "")).groupModeration).compoundRules
        if (command.action === "list") {
          await e.reply(buildCompoundRulesText(rules))
          return true
        }
        if (!canManage(e)) {
          await e.reply(notAllowedMessage())
          return true
        }
        if (command.index >= rules.length) {
          await e.reply(`没有第 ${command.index + 1} 条复合规则（当前共 ${rules.length} 条）。发送 .群管 复合规则 查看列表`)
          return true
        }
        const field = command.action === "toggle" ? "enabled" : command.field
        const value = command.action === "toggle" ? command.enable : command.value
        const update = buildCompoundRuleUpdate(settings, e.group_id, rules, command.index, field, value)
        if (!update) {
          await e.reply("规则写入失败，请稍后重试")
          return true
        }
        ports.applyUpdates(update)
        const ruleName = rules[command.index]?.name || `规则${command.index + 1}`
        const shown = command.action === "toggle"
          ? `已${command.enable ? "开启" : "关闭"}`
          : `已设置 ${command.label}=${typeof command.value === "boolean" ? (command.value ? "开" : "关") : String(command.value)}`
        ports.logger?.info?.(`[GroupAdminPage] ${e.group_id} user=${e.user_id} 复合规则${command.index + 1} ${shown}`)
        await e.reply(`${shown}（复合规则 ${command.index + 1}. ${ruleName}），发送 .群管 查看最新面板。`)
        return true
      }

      // 兼容旧语法
      if (!canManage(e)) {
        await e.reply(notAllowedMessage())
        return true
      }
      if (command.type === "toggle") {
        const { feature, enable } = command
        ports.applyUpdates(buildGroupAdminOverrideUpdates(ports.readSettings(), e.group_id, [
          { module: feature.module, path: feature.path, value: enable }
        ]))
        ports.logger?.info?.(`[GroupAdminPage] ${e.group_id} user=${e.user_id} ${enable ? "开启" : "关闭"} ${feature.label}`)
        await e.reply(`已${enable ? "开启" : "关闭"}「${feature.label}」，发送 .群管 查看最新面板。`)
        return true
      }
      const { rule, value } = command
      ports.applyUpdates(buildGroupAdminOverrideUpdates(ports.readSettings(), e.group_id, [
        { module: rule.module, path: rule.path, value }
      ]))
      ports.logger?.info?.(`[GroupAdminPage] ${e.group_id} user=${e.user_id} 设置 ${rule.label}=${String(value)}`)
      const shown = rule.kind === "boolean"
        ? value ? "开" : "关"
        : rule.kind === "text"
          ? `「${[...String(value)].slice(0, 40).join("")}${[...String(value)].length > 40 ? "…" : ""}」`
          : String(value)
      await e.reply(`已设置「${rule.label}」为 ${shown}，发送 .群管 查看最新面板。`)
      return true
    }
  }
}
