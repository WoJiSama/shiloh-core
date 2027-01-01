import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import fs2 from 'node:fs'
import path2 from 'node:path'
import YAML2 from 'yaml'
import {getCommandRegistry,writeRegistryConfig,writeCommandsMarkdown} from '../commandRegistry.js'
import {pluginBridge} from '../admin/pluginBridge.js'
import {buildDiceReplyPayload} from '../../../dice/domain/diceReplyCatalog.js'
import {DiceRulePackManager} from '../../../dice/infrastructure/DiceRulePackManager.js'
import type {DeckManager} from '../../../dice/infrastructure/DeckManager.js'
import type {DiceManager} from '../../../dice/infrastructure/DiceManager.js'
import type {EmojiPackManager} from '../../../emoji/infrastructure/EmojiPackManager.js'
import type {ensureGuobaJumpLink,watchGuobaJumpLink} from '../admin/guobaJumpLink.js'
interface Request extends AsyncIterable<Uint8Array> {path:string;method:string;query?:Record<string,unknown>;headers?:Record<string,unknown>;body?:Record<string,unknown>}
interface Response {status(code:number):Response;json(value:unknown):unknown;set(name:string,value:string):Response;type(value:string):Response;send(value:unknown):unknown}
interface App {use(path:string,handler:(req:Request,res:Response,next:()=>void)=>unknown):unknown}
interface Logger {warn?(message:string):void;info?(message:string):void;mark?(message:string):void}
interface Ports {app():App|null;deckManager:DeckManager;diceManager:DiceManager;emojiPackManager:EmojiPackManager;readUserSettings():Record<string,unknown>;applyFlatUpdates(value:Record<string,unknown>):unknown;checkGuobaLoginToken(token:string,root:string):Promise<boolean>;collectBotGroupNames():unknown;collectBotIdentities():unknown;ensureGuobaJumpLink:typeof ensureGuobaJumpLink;watchGuobaJumpLink:typeof watchGuobaJumpLink;watch(file:string,callback:(event:string)=>void):unknown;registerObserveWebApp(app:App,root:string,tokens:{token:string;observeToken:string},logger:Logger|undefined):unknown;registerSemanticMemoryWebApp(app:App,root:string,tokens:{token:string;observeToken:string},logger:Logger|undefined):unknown;registerQzoneWebApp(app:App,tokens:{token:string;observeToken:string},logger:Logger|undefined):unknown}
const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}
const errorText=(error:unknown)=>error instanceof Error?error.message:String(error)
export async function saveSealSourceVersion(manager:DiceRulePackManager, packId:string, source:string) {
  const before = manager.readIndex()
  const previous = manager.getVersionRecord(packId, 0, before)
  if (!previous || previous.kind !== 'seal-ext') throw new Error('仅已登记的海豹扩展支持在线编辑')
  const groups = Object.entries(before.groups).filter(([, group]) => group.active[packId] === previous.version).map(([id]) => id)
  const staged = await manager.stageImport(source, 'web-edit')
  if (!staged.ok || !('pending' in staged) || !staged.pending || !staged.pack) throw new Error(staged.report)
  if (staged.pack.id !== packId || staged.pending.kind !== 'seal-ext') throw new Error('在线编辑不能改变规则包 ID 或类型')
  await manager.confirmImport(packId, 'web-edit', {stageId:staged.pending.stageId})
  const latest = manager.getVersionRecord(packId)
  if (!latest || latest.version <= previous.version || !manager.loadPack(packId, latest.version)) throw new Error('新版本完整性校验失败')
  await manager.mutateIndex(index => {
    for (const id of groups) {
      const group = index.groups[id]
      if (group?.active[packId] === previous.version) group.active[packId] = latest.version
    }
  })
  return {version:latest.version, commands:staged.pack.commands.map(command => command.id)}
}
export function createCommandsWebApp(ports:Ports){
const {deckManager,diceManager,emojiPackManager,readUserSettings,applyFlatUpdates,checkGuobaLoginToken,collectBotGroupNames,collectBotIdentities,ensureGuobaJumpLink,watchGuobaJumpLink,registerObserveWebApp,registerSemanticMemoryWebApp,registerQzoneWebApp}=ports
// 命令管理页：挂在 Yunzai 自带 express（cfg.server.port，默认 2536）上。
// 2536 端口可能无 Yunzai 层鉴权，因此本页强制自带令牌校验。

const MOUNT_PATH = "/shiloh/commands"
const TOKEN_FILE = "commands-web.json"
let registered = false

function readOrCreateToken(pluginRoot:string) {
  return readOrCreateTokens(pluginRoot).token
}

/** 命令页主令牌 + 观测页只读令牌（观测令牌不能用于管理接口） */
function readOrCreateTokens(pluginRoot:string) {
  const tokenPath = path.join(pluginRoot, "config", TOKEN_FILE)
  let parsed:Record<string,unknown> = {}
  try {
    parsed = record(JSON.parse(fs.readFileSync(tokenPath, "utf8")))
  } catch {}
  let changed = false
  if (!parsed?.token || String(parsed.token).length < 8) {
    parsed.token = crypto.randomBytes(12).toString("hex")
    changed = true
  }
  if (!parsed?.observeToken || String(parsed.observeToken).length < 8) {
    parsed.observeToken = crypto.randomBytes(12).toString("hex")
    changed = true
  }
  if (changed) {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true })
    fs.writeFileSync(tokenPath, JSON.stringify({ ...parsed, createdAt: parsed.createdAt || new Date().toISOString() }, null, 2), "utf8")
  }
  return { token: String(parsed.token), observeToken: String(parsed.observeToken) }
}

async function readRawBody(req:Request, maxBytes = 4 * 1024 * 1024) {
  // 上传走自定义 Content-Type 原始流：Yunzai 全局挂了 express.json/raw/text（各 100KB 限制），
  // 自定义类型它们都不认，流原样到达这里；若已被 text() 读走则退回 req.body
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) throw new Error("内容超过 4MB 上限")
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString("utf8")
  if (raw.trim()) return raw
  const body:unknown=req.body
  if (typeof body === "string" && body.trim()) {
    if (Buffer.byteLength(body) > maxBytes) throw new Error("内容超过 4MB 上限")
    return body
  }
  return raw
}

function sanitizeDeckFileName(fileName = "") {
  const safe = String(fileName || "").replace(/[\\/:*?"<>|]/g, "").trim()
  if (!/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .-]{0,80}\.(json|ya?ml)$/i.test(safe)) return ""
  return safe
}

function sanitizeUploadFileName(fileName = "") {
  const safe = String(fileName || "").replace(/[\\/:*?"<>|]/g, "").trim()
  if (!/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .-]{0,80}\.(json|ya?ml|js|cjs|mjs)$/i.test(safe)) return ""
  return safe
}

function detectUploadKind(fileName = "", source = "") {
  const ext = (String(fileName).split(".").pop() || "").toLowerCase()
  if (["js", "cjs", "mjs"].includes(ext)) return "rule"
  if (ext === "json") return "deck"
  let parsed:unknown = null
  try { parsed = YAML2.parse(source) } catch { return "deck" }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "deck"
  const keys = Object.keys(parsed)
  if (keys.some(k => ["rolls", "branches", "rules", "commands", "identity", "character"].includes(k))) return "rule"
  return "deck"
}

async function importDeckSource({ fileName, source, decksDir }:{fileName:string;source:string;decksDir:string}) {

  let data:unknown = null
  try {
    data = /\.json$/i.test(fileName) ? JSON.parse(source.replace(/^\uFEFF/, "")) : YAML2.parse(source)
  } catch (error) {
    throw new Error(`文件解析失败：${errorText(error)}`)
  }
  const deck = deckManager.normalizeDeck(data, fileName)
  if (!deck) throw new Error("没有识别到任何牌组：顶层键的值必须是字符串数组")
  const target = path2.join(decksDir, fileName)
  const replaced = fs2.existsSync(target)
  fs2.mkdirSync(decksDir, { recursive: true })
  fs2.writeFileSync(target, source, "utf8")
  const count = deckManager.reload()
  const visible = Object.keys(deck.command).filter(k => deck.command[k]).length
  return { replaced, deckName: deck.name, visibleCount: visible, totalDecks: count }
}

function checkToken(req:Request, token:string) {
  const provided = String(req?.query?.token || req?.headers?.["x-commands-token"] || "")
  if (!provided || provided !== token) return false
  return true
}

async function checkAnyCredential(req:Request, token:string, pluginRoot:string) {
  if (checkToken(req, token)) return true
  const guobaToken = String(req?.query?.guoba_token || req?.headers?.["x-guoba-token"] || "")
  return await checkGuobaLoginToken(guobaToken, pluginRoot)
}

function buildPageHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64' fill='none'%3E%3Cdefs%3E%3CradialGradient id='b' cx='32%25' cy='24%25' r='88%25'%3E%3Cstop offset='0%25' stop-color='%231E3368'/%3E%3Cstop offset='55%25' stop-color='%230B1328'/%3E%3Cstop offset='100%25' stop-color='%23050914'/%3E%3C/radialGradient%3E%3ClinearGradient id='s' x1='20' y1='12' x2='46' y2='52' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0%25' stop-color='%23FFFFFF'/%3E%3Cstop offset='48%25' stop-color='%23FDF4DC'/%3E%3Cstop offset='100%25' stop-color='%23F2BD62'/%3E%3C/linearGradient%3E%3ClinearGradient id='o' x1='32' y1='22' x2='32' y2='42' gradientUnits='userSpaceOnUse'%3E%3Cstop offset='0%25' stop-color='%2387A4DB' stop-opacity='0.42'/%3E%3Cstop offset='58%25' stop-color='%23DCE8FF' stop-opacity='0.92'/%3E%3Cstop offset='100%25' stop-color='%23F8D282'/%3E%3C/linearGradient%3E%3CclipPath id='k'%3E%3Crect width='64' height='32'/%3E%3C/clipPath%3E%3CclipPath id='f'%3E%3Crect y='32' width='64' height='32'/%3E%3C/clipPath%3E%3C/defs%3E%3Crect width='64' height='64' rx='14' fill='url(%23b)'/%3E%3Cg transform='rotate(-26 32 32)'%3E%3Cellipse cx='32' cy='32' rx='24.5' ry='9.5' stroke='url(%23o)' stroke-width='2.6' clip-path='url(%23k)'/%3E%3C/g%3E%3Cpath d='M32 10C32 25.5 36.5 32 50 32C36.5 32 32 38.5 32 54C32 38.5 27.5 32 14 32C27.5 32 32 25.5 32 10Z' fill='url(%23s)'/%3E%3Cg transform='rotate(-26 32 32)'%3E%3Cellipse cx='32' cy='32' rx='24.5' ry='9.5' stroke='url(%23o)' stroke-width='2.6' clip-path='url(%23f)'/%3E%3Ccircle cx='53.6' cy='36.6' r='3.4' fill='%23FAD48B'/%3E%3Ccircle cx='9.8' cy='35.8' r='2.3' fill='%23D2E4FF'/%3E%3C/g%3E%3C/svg%3E">
<title>命令管理 · shiloh-plugin</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; }
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #f3f5f9; color: #1f2430; display: flex; flex-direction: column; }
  header { background: #fff; border-bottom: 1px solid #e5e9f0; padding: 14px 22px; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  header h1 { font-size: 18px; }
  header .spacer { flex: 1; }
  input, select, button, textarea { font: inherit; border: 1px solid #d4dae3; border-radius: 8px; padding: 6px 10px; background: #fff; }
  button { cursor: pointer; background: #4c6ef5; border-color: #4c6ef5; color: #fff; }
  button.ghost { background: #fff; color: #4c6ef5; }
  button.danger { background: #fff; color: #e03131; border-color: #f1c1c1; }
  button:disabled { opacity: .5; cursor: not-allowed; }
  #token { width: 220px; }
  main { display: flex; flex: 1; min-height: 0; }
  #domains { width: 230px; background: #fff; border-right: 1px solid #e5e9f0; padding: 14px 10px; overflow-y: auto; flex-shrink: 0; }
  #domains .item { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 4px; }
  #domains .item:hover { background: #f1f4fb; }
  #domains .item.active { background: #e3e9fd; }
  #domains .count { margin-left: auto; font-size: 12px; color: #8a93a5; }
  #domains .add { margin-top: 10px; width: 100%; }
  #editor { flex: 1; padding: 18px 22px; overflow: auto; }
  .meta { background: #fff; border: 1px solid #e5e9f0; border-radius: 12px; padding: 12px 14px; display: grid; grid-template-columns: 90px 1fr 1fr 2fr; gap: 10px; align-items: center; margin-bottom: 14px; }
  .meta label { font-size: 13px; color: #6b7280; }
  table { width: 100%; background: #fff; border: 1px solid #e5e9f0; border-radius: 12px; border-collapse: separate; border-spacing: 0; overflow: hidden; }
  th { text-align: left; font-size: 12px; color: #8a93a5; background: #fafbfd; padding: 9px 10px; border-bottom: 1px solid #e5e9f0; }
  td { padding: 6px 8px; border-bottom: 1px solid #f0f3f8; vertical-align: middle; }
  td input, td select { width: 100%; }
  td.usage { width: 34%; } td.desc { width: 34%; } td.perm { width: 90px; } td.src { width: 18%; }
  td.op { width: 60px; text-align: center; }
  .empty { padding: 40px; text-align: center; color: #8a93a5; }
  #status { position: fixed; bottom: 16px; right: 20px; background: #1f2430; color: #fff; border-radius: 10px; padding: 10px 16px; font-size: 13px; display: none; max-width: 70%; }
  #status.err { background: #a61e4d; }
  .lock { max-width: 460px; margin: 12vh auto; background: #fff; border: 1px solid #e5e9f0; border-radius: 14px; padding: 30px; text-align: center; }
  .lock p { color: #6b7280; font-size: 14px; margin: 12px 0 18px; }
  .section-title { font-size: 15px; font-weight: 600; margin: 24px 0 10px; }
  .card { background: #fff; border: 1px solid #e5e9f0; border-radius: 12px; margin-bottom: 12px; overflow: hidden; }
  .card-head { display: flex; align-items: center; gap: 10px; padding: 12px 14px; cursor: pointer; }
  .card-head:hover { background: #fafbfd; }
  .card-head .title { font-weight: 600; font-size: 14px; white-space: nowrap; }
  .card-head .desc { font-size: 12px; color: #8a93a5; flex: 1; }
  .card-head .toggle { font-size: 12px; color: #4c6ef5; white-space: nowrap; }
  .card.open .card-head { background: #fafbfd; border-bottom: 1px solid #e5e9f0; }
  .card-body { display: none; padding: 14px; }
  .card.open .card-body { display: block; }
  .chips { padding: 0 14px 10px; }
  .card.open .chips { display: none; }
  .chip { display: inline-block; background: #eef2ff; color: #4c6ef5; border-radius: 6px; padding: 2px 8px; font-size: 12px; margin: 0 6px 0 0; }
  .sub-title { font-size: 14px; font-weight: 600; margin: 14px 0 8px; }
  .sub-title:first-child { margin-top: 0; }
  .hint { font-size: 12px; color: #8a93a5; margin: 4px 0 8px; }
  .grid-row { display: grid; grid-template-columns: 150px 1fr; gap: 8px; align-items: start; margin-bottom: 6px; }
  .grid-row .label { font-size: 13px; color: #6b7280; padding-top: 8px; }
  .grid-row textarea { width: 100%; min-height: 42px; font-size: 13px; resize: vertical; line-height: 1.4; }
  .cmd-group { margin: 10px 0 14px; padding: 10px 12px; background: #f7f9fc; border-radius: 10px; }
  .cmd-group .cmd { font-weight: 600; font-size: 13px; margin-bottom: 6px; }
  #drop-overlay { position: fixed; inset: 0; z-index: 9999; display: none; align-items: center; justify-content: center; background: rgba(76,110,245,.12); border: 3px dashed #4c6ef5; border-radius: 14px; font-size: 18px; color: #3b5bdb; pointer-events: none; }
  .import-panel { margin-top: 12px; background: #fff; border: 1px solid #e5e9f0; border-radius: 12px; padding: 12px 14px; }
  .import-panel pre { white-space: pre-wrap; word-break: break-all; font-size: 12px; background: #fafbfd; border: 1px solid #eef1f6; border-radius: 8px; padding: 10px; max-height: 260px; overflow: auto; margin: 8px 0; }
  .save-bar { position: sticky; bottom: 12px; background: #fff; border: 1px solid #e5e9f0; border-radius: 12px; padding: 10px 14px; display: flex; align-items: center; gap: 12px; margin-top: 16px; box-shadow: 0 4px 14px rgba(0,0,0,.08); }
  .save-bar .hint { margin: 0; flex: 1; }
</style>
</head>
<body>
<header>
  <h1>📖 命令管理</h1>
  <a href="/guoba/" target="_blank" style="color:#4c6ef5;text-decoration:none;font-size:14px">返回锅巴 →</a>
  <a href="/shiloh/observe/" target="_blank" style="color:#4c6ef5;text-decoration:none;font-size:14px">📈 运行观测 →</a>
  <span id="summary" style="color:#8a93a5;font-size:13px"></span>
  <div class="spacer"></div>
  <input id="token" type="password" placeholder="访问令牌">
  <button class="ghost" id="reload">重新加载</button>
  <button class="ghost" id="export">导出文档</button>
  <button id="save" disabled>保存全部</button>
</header>
<div class="lock" id="lock" style="display:none">
  <h2>需要访问令牌</h2>
  <p>令牌保存在服务器插件目录 config/commands-web.json</p>
  <input id="token2" type="password" placeholder="输入令牌" style="width:70%">
  <br><br>
  <button id="unlock">进入管理</button>
</div>
<main id="app">
  <nav id="domains"></nav>
  <section id="editor"></section>
</main>
<div id="status"></div>
<div id="drop-overlay">📎 松开导入：牌堆(.json/.yaml) · 规则包(.yaml/.js/.cjs)</div>
<script>
const state = { token: window.__SHILOH_AUTO_TOKEN__ || localStorage.getItem("shiloh-commands-token") || "", domains: [], activeKey: null, dirty: false, diceTemplates: {}, dicePacks: [], diceCheckLevels: {}, diceInsanity: {}, diceJrrp: [], diceBuiltin: [], diceLevelMeta: [], diceDecks: [], emojiItems: [], emojiStats: null, emojiSelection: {}, emojiAdmission: null, persona: null, forbidden: null }

const $ = id => document.getElementById(id)
function toast(msg, isErr = false) {
  const el = $("status")
  el.textContent = msg
  el.className = isErr ? "err" : ""
  el.style.display = "block"
  clearTimeout(el._t)
  el._t = setTimeout(() => el.style.display = "none", 3500)
}
function guobaHeaders() {
  return state.guobaToken ? { "x-guoba-token": state.guobaToken } : {}
}
function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]))
}
async function api(path, body) {
  const res = await fetch(path + (path.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(state.token), body
    ? { method: "POST", headers: { "Content-Type": "application/json", ...guobaHeaders() }, body: JSON.stringify(body) }
    : { headers: guobaHeaders() })
  if (res.status === 401) { showLock(); throw new Error("令牌无效") }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
  return data
}
async function apiRaw(pathname, text) {
  const res = await fetch(pathname + (pathname.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(state.token), {
    method: "POST",
    headers: { "Content-Type": "text/x-shiloh-upload", ...guobaHeaders() },
    body: text
  })
  if (res.status === 401) { showLock(); throw new Error("令牌无效") }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
  return data
}

async function uploadDiceFile(file, kind) {
  if (file.size > 4 * 1024 * 1024) { toast("文件超过 4MB 上限", true); return }
  toast("正在导入 " + file.name + " …")
  try {
    const text = await file.text()
    const r = await apiRaw("api/upload?fileName=" + encodeURIComponent(file.name) + "&kind=" + encodeURIComponent(kind || "auto"), text)
    if (r.kind === "deck") {
      toast("牌堆「" + r.deckName + "」已" + (r.replaced ? "更新" : "导入") + "：" + r.visibleCount + " 个牌组，热生效（.draw 抽取）")
      await refreshDiceData()
    } else {
      showRuleImportResult(r)
    }
  } catch (e) { toast("导入失败：" + e.message, true) }
}

async function refreshDiceData() {
  try {
    const data = await api("api/dice-data")
    state.diceTemplates = data.templates || {}
    state.diceJrrp = data.jrrpComments || []
    state.dicePacks = data.packs || []
    state.diceCheckLevels = data.checkLevels || {}
    state.diceInsanity = data.insanityTables || {}
    state.diceBuiltin = data.builtin || []
    state.diceLevelMeta = data.checkLevelMeta || []
    state.diceDecks = data.decks || []
  } catch (e) { toast("骰子数据刷新失败：" + e.message, true); return }
  if (state.activeKey !== "dice") {
    state.activeKey = "dice"
    state.domains = state.domains.length ? state.domains : [{ key: "dice" }]
  }
  renderDomains(); renderEditor()
}

function showRuleImportResult(r) {
  const host = document.getElementById("rule-import-result")
  if (!host) { toast(r.ok ? "已暂存规则包 " + (r.packName || r.packId) + "，请到骰子模块完成确认" : "规则包校验未通过：" + (r.report || "").slice(0, 80), !r.ok); return }
  host.style.display = "block"
  host.innerHTML = ""
  const title = document.createElement("div")
  title.style.cssText = "font-weight:600;margin-bottom:4px"
  title.textContent = (r.ok ? "✅ " : "❌ ") + "规则包预检" + (r.packName ? "：" + r.packName : "")
  host.appendChild(title)
  const pre = document.createElement("pre")
  pre.textContent = r.report || "(无报告)"
  host.appendChild(pre)
  if (r.staged) {
    const confirmBtn = document.createElement("button")
    confirmBtn.textContent = "确认导入 " + r.packId
    confirmBtn.onclick = async () => {
      try {
        const c = await api("api/rule-confirm", { id: r.packId, stageId: r.stageId })
        toast("已导入：" + (c.message || (c.name ? c.name + "（" + c.id + "）" : "完成")) + "；群里发 .骰规则启用 " + r.packId + " 后生效")
        host.style.display = "none"
        await refreshDiceData()
      } catch (e) { toast(e.message, true) }
    }
    host.appendChild(confirmBtn)
  }
}

function showLock() { $("lock").style.display = "block"; $("app").style.display = "none"; $("save").disabled = true }
function showApp() { $("lock").style.display = "none"; $("app").style.display = "flex"; $("save").disabled = false }

function renderDomains() {
  const nav = $("domains")
  nav.innerHTML = ""
  for (const d of state.domains) {
    const item = document.createElement("div")
    item.className = "item" + (d.key === state.activeKey ? " active" : "")
    item.innerHTML = '<span></span><span class="name"></span><span class="count"></span>'
    item.children[0].textContent = d.icon || ""
    item.children[1].textContent = d.name
    item.children[2].textContent = d.commands.length + " 条"
    item.onclick = () => { state.activeKey = d.key; renderDomains(); renderEditor() }
    nav.appendChild(item)
  }
  const add = document.createElement("button")
  add.className = "ghost add"
  add.textContent = "+ 新增模块"
  add.onclick = () => {
    const key = "domain_" + (state.domains.length + 1)
    state.domains.push({ key, name: "新模块", icon: "", desc: "", commands: [] })
    state.activeKey = key
    state.dirty = true
    renderDomains(); renderEditor()
  }
  nav.appendChild(add)
  const total = state.domains.reduce((n, d) => n + d.commands.length, 0)
  $("summary").textContent = total + " 条命令 / " + state.domains.length + " 个模块" + (state.dirty ? " · 有未保存修改" : "")
}

function renderEditor() {
  const d = state.domains.find(x => x.key === state.activeKey)
  const box = $("editor")
  if (!d) { box.innerHTML = '<div class="empty">左侧选择或新增一个模块</div>'; return }
  box.innerHTML = ""
  const meta = document.createElement("div")
  meta.className = "meta"
  meta.innerHTML = [
    "<label>图标</label>", "<input data-f='icon'>", "<label>名称 / key</label>", "<div style='display:flex;gap:8px'><input data-f='name'><input data-f='key' style='max-width:110px'></div>",
    "<label>说明</label>", '<input data-f="desc" style="grid-column:span 3">', "<label></label>", "<div style='grid-column:span 3;text-align:right'><button class='danger' id='delDomain'>删除整个模块</button></div>"
  ].join("")
  for (const input of meta.querySelectorAll("input")) {
    input.value = d[input.dataset.f] ?? ""
    input.oninput = () => {
      if (input.dataset.f === "key") return
      d[input.dataset.f] = input.value
      state.dirty = true; renderDomains()
    }
  }
  meta.querySelector("#delDomain").onclick = () => {
    if (!confirm("确定删除模块「" + d.name + "」及其 " + d.commands.length + " 条命令？")) return
    state.domains = state.domains.filter(x => x.key !== d.key)
    state.activeKey = state.domains[0]?.key || null
    state.dirty = true
    renderDomains(); renderEditor()
  }
  box.appendChild(meta)

  const table = document.createElement("table")
  table.innerHTML = "<thead><tr><th>用法</th><th>说明</th><th>权限</th><th>实现位置</th><th></th></tr></thead><tbody></tbody>"
  const tbody = table.querySelector("tbody")
  d.commands.forEach((c, i) => {
    const tr = document.createElement("tr")
    tr.innerHTML = '<td class="usage"><input data-f="usage"></td><td class="desc"><input data-f="desc"></td>' +
      '<td class="perm"><select data-f="perm"><option value="all">所有人</option><option value="admin">群管理</option><option value="master">仅主人</option></select></td>' +
      '<td class="src"><input data-f="src"></td><td class="op"><button class="danger">删</button></td>'
    for (const field of ["usage", "desc", "perm", "src"]) {
      const el = tr.querySelector('[data-f="' + field + '"]')
      el.value = c[field] ?? ""
      el.oninput = el.onchange = () => { c[field] = el.value; state.dirty = true; renderDomains() }
    }
    tr.querySelector("button").onclick = () => { d.commands.splice(i, 1); state.dirty = true; renderDomains(); renderEditor() }
    tbody.appendChild(tr)
  })
  const addCmd = document.createElement("button")
  addCmd.className = "ghost"
  addCmd.style.marginTop = "10px"
  addCmd.textContent = "+ 新增命令"
  addCmd.onclick = () => { d.commands.push({ usage: "#新命令", desc: "", perm: "all", src: "" }); state.dirty = true; renderDomains(); renderEditor() }

  if (d.key === "emoji") {
    // 入库标准：什么样的图有资格进表情包库（追加到视觉审查提示词）
    const admitTitle = document.createElement("div")
    admitTitle.className = "section-title"
    admitTitle.textContent = "📥 入库标准（群里发图自动收藏前，视觉模型按此判定）"
    box.appendChild(admitTitle)
    const admitHint = document.createElement("div")
    admitHint.style.cssText = "font-size:12px;color:#888;margin:4px 0 8px"
    admitHint.textContent = "内置标准（从严）：梗图/二次元表情、夸张情绪动作、自带梗字、拟人化反应可入库；宠物日常照、插画立绘、风景、真人照片、各类截图默认拒绝。下面两栏按行填写补充规则，保存后立即对新收藏生效。"
    box.appendChild(admitHint)
    const admitGrid = document.createElement("div")
    admitGrid.style.cssText = "display:grid;grid-template-columns:1fr 1fr;gap:10px"
    const makeAdmitArea = (labelText, key, placeholder) => {
      const wrap = document.createElement("div")
      const label = document.createElement("div")
      label.style.cssText = "font-size:12px;color:#666;margin-bottom:3px"
      label.textContent = labelText
      const area = document.createElement("textarea")
      area.rows = 4
      area.style.cssText = "width:100%;box-sizing:border-box"
      area.placeholder = placeholder
      area.value = (state.emojiAdmission && state.emojiAdmission[key] || []).join("\\n")
      area.oninput = () => {
        state.emojiAdmission ||= {}
        state.emojiAdmission[key] = area.value.split("\\n").map(s => s.trim()).filter(Boolean)
      }
      wrap.appendChild(label)
      wrap.appendChild(area)
      return wrap
    }
    admitGrid.appendChild(makeAdmitArea("补充放行（一行一条，命中可入库）", "allow", "例：猫狗搞怪表情只要够夸张就放行\\n例：允许经典影视梗图"))
    admitGrid.appendChild(makeAdmitArea("补充拒绝（一行一条，命中直接拒）", "reject", "例：不要任何带明星脸的\\n例：不要政治相关图"))
    box.appendChild(admitGrid)
    const admitBar = document.createElement("div")
    admitBar.style.cssText = "display:flex;gap:8px;margin:8px 0 18px"
    const admitSave = document.createElement("button")
    admitSave.textContent = "💾 保存入库标准"
    admitSave.onclick = async () => {
      try {
        const r = await api("api/emoji-admission", state.emojiAdmission || { allow: [], reject: [] })
        toast("入库标准已保存并热生效：放行 " + r.allow.length + " 条、拒绝 " + r.reject.length + " 条")
      } catch (e) { toast(e.message, true) }
    }
    admitBar.appendChild(admitSave)
    box.appendChild(admitBar)

    // 表情包图库：展示/删除/保留（保留=不点删除就行）
    const galleryTitle = document.createElement("div")
    galleryTitle.className = "section-title"
    galleryTitle.textContent = "😎 表情包图库（群里自动收藏的都在这；删除会同时删掉文件，保留就不管它）"
    box.appendChild(galleryTitle)
    const selectedCount = Object.values(state.emojiSelection).filter(Boolean).length
    const galleryBar = document.createElement("div")
    galleryBar.style.cssText = "display:flex;gap:8px;align-items:center;margin:6px 0;flex-wrap:wrap"
    const refreshBtn = document.createElement("button")
    refreshBtn.className = "ghost"
    refreshBtn.textContent = "↻ 刷新"
    refreshBtn.onclick = () => { state.emojiSelection = {}; loadEmojiGallery().then(renderEditor) }
    const selectAllBtn = document.createElement("button")
    selectAllBtn.className = "ghost"
    selectAllBtn.textContent = state.emojiItems.length && selectedCount === state.emojiItems.length ? "取消全选" : "全选"
    selectAllBtn.onclick = () => {
      const allOn = selectedCount === state.emojiItems.length && state.emojiItems.length > 0
      state.emojiSelection = {}
      if (!allOn) for (const it of state.emojiItems) state.emojiSelection[it.hash] = true
      renderDomains(); renderEditor()
    }
    const clearSelBtn = document.createElement("button")
    clearSelBtn.className = "ghost"
    clearSelBtn.textContent = "清空选择"
    clearSelBtn.disabled = selectedCount === 0
    clearSelBtn.onclick = () => { state.emojiSelection = {}; renderDomains(); renderEditor() }
    const batchDelBtn = document.createElement("button")
    batchDelBtn.className = "danger"
    batchDelBtn.textContent = "删除所选 (" + selectedCount + ")"
    batchDelBtn.disabled = selectedCount === 0
    batchDelBtn.onclick = async () => {
      const hashes = Object.keys(state.emojiSelection).filter(h => state.emojiSelection[h])
      if (!hashes.length) return
      if (!confirm("删除选中的 " + hashes.length + " 张表情包？文件也会一起删掉，不可恢复。")) return
      batchDelBtn.disabled = true
      batchDelBtn.textContent = "删除中…"
      try {
        const r = await api("api/emoji-delete-batch", { hashes })
        state.emojiSelection = {}
        toast("已删除 " + r.removed + " 张" + (r.missing ? "（" + r.missing + " 张未找到）" : ""))
        await loadEmojiGallery()
      } catch (e) { toast(e.message, true) }
      renderDomains(); renderEditor()
    }
    const statEl = document.createElement("span")
    statEl.style.cssText = "font-size:12px;color:#888"
    if (state.emojiStats) statEl.textContent = "共 " + state.emojiStats.total + " 张 · 停用 " + state.emojiStats.banned + " 张 · 已选 " + selectedCount + " 张"
    galleryBar.appendChild(refreshBtn)
    galleryBar.appendChild(selectAllBtn)
    galleryBar.appendChild(clearSelBtn)
    galleryBar.appendChild(batchDelBtn)
    galleryBar.appendChild(statEl)
    box.appendChild(galleryBar)
    const grid = document.createElement("div")
    grid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:8px 0 16px"
    if (!state.emojiItems.length) {
      const empty = document.createElement("div")
      empty.className = "empty"
      empty.textContent = "还没有表情包（群里发图会自动收藏，或等Hespera自己攒）"
      grid.appendChild(empty)
    }
    for (const item of state.emojiItems) {
      const cell = document.createElement("div")
      const isSelected = !!state.emojiSelection[item.hash]
      cell.style.cssText = "border:2px solid " + (isSelected ? "#e74c3c" : "#e0e0e0") + ";border-radius:8px;padding:6px;text-align:center;cursor:pointer;position:relative;user-select:none" + (isSelected ? ";background:#fff5f5" : "")
      // 整卡点击即选中，不搞小勾选框
      cell.onclick = () => {
        if (state.emojiSelection[item.hash]) delete state.emojiSelection[item.hash]
        else state.emojiSelection[item.hash] = true
        renderDomains(); renderEditor()
      }
      const badge = document.createElement("div")
      badge.textContent = "✓ 已选"
      badge.style.cssText = "position:absolute;top:8px;right:8px;background:#e74c3c;color:#fff;font-size:11px;padding:1px 7px;border-radius:10px" + (isSelected ? "" : ";display:none")
      const img = document.createElement("img")
      img.src = "api/emoji-file/" + item.hash + "?token=" + encodeURIComponent(state.token)
      img.style.cssText = "max-width:100%;height:110px;object-fit:contain;border-radius:4px"
      img.loading = "lazy"
      img.alt = (item.tags || []).join(",")
      const tags = document.createElement("div")
      tags.style.cssText = "font-size:11px;color:#666;margin:4px 0;min-height:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
      tags.title = (item.tags || []).join(" / ") + (item.isBanned ? "（已停用）" : "")
      tags.textContent = (item.tags || []).join(" / ") + (item.isBanned ? " ⛔" : "")
      const meta = document.createElement("div")
      meta.style.cssText = "font-size:10px;color:#aaa"
      meta.textContent = "用过" + item.usedCount + "次" + (item.registeredAt ? " · " + item.registeredAt.slice(5, 10) : "")
      const del = document.createElement("button")
      del.className = "danger"
      del.style.cssText = "margin-top:4px;font-size:11px;padding:2px 10px"
      del.textContent = "删除"
      del.onclick = async ev => {
        ev.stopPropagation()
        if (!confirm("删除这张表情包？文件也会一起删掉，不可恢复。")) return
        try {
          await api("api/emoji-delete", { hash: item.hash })
          state.emojiItems = state.emojiItems.filter(x => x.hash !== item.hash)
          if (state.emojiStats) state.emojiStats.total = Math.max(0, state.emojiStats.total - 1)
          toast("已删除")
          renderDomains(); renderEditor()
        } catch (e) { toast(e.message, true) }
      }
      cell.appendChild(img)
      cell.appendChild(tags)
      cell.appendChild(meta)
      cell.appendChild(badge)
      cell.appendChild(del)
      grid.appendChild(cell)
    }
    box.appendChild(grid)
  }

  // 人设库面板:多套人设编辑 + 按群绑定,独立保存按钮(不动命令表)
  if (d.key === "persona") {
    const lib = state.persona
    const title = document.createElement("div")
    title.className = "section-title"
    title.textContent = "🎭 人设库（多套人设 + 按群绑定，保存后立即热生效）"
    box.appendChild(title)
    if (!lib) {
      const empty = document.createElement("div")
      empty.className = "empty"
      empty.innerHTML = '人设库数据还没加载出来,<button class="ghost" id="persona-reload">重新加载</button>'
      empty.querySelector("#persona-reload").onclick = async () => { await loadPersonaLibrary(); renderEditor() }
      box.appendChild(empty)
    } else {
      const baseCard = document.createElement("div")
      baseCard.className = "card open"
      baseCard.innerHTML = '<div class="card-head"><span class="title">📌 默认人设:' + escapeHtml(lib.basePersona?.name || "未命名") + '</span><span class="desc">来自 message.yaml / 锅巴「人设与画像」页;未绑定群的会话和库内人设的缺省字段都用它</span></div>' +
        '<div class="card-body"><div class="hint">身份:' + escapeHtml(lib.basePersona?.identity || "(未填)") + '</div><div class="hint">语气:' + escapeHtml(lib.basePersona?.tone || "(未填)") + '</div></div>'
      box.appendChild(baseCard)

      const listTitle = document.createElement("div")
      listTitle.className = "sub-title"
      listTitle.textContent = "库内人设(" + (lib.personas || []).length + " 套)"
      box.appendChild(listTitle)
      const personaHost = document.createElement("div")
      box.appendChild(personaHost)
      const renderPersonaCards = () => {
        personaHost.innerHTML = ""
        lib.personas.forEach((p, i) => {
          const card = document.createElement("div")
          card.className = "card open"
          const head = document.createElement("div")
          head.className = "card-head"
          const nameInput = document.createElement("input")
          nameInput.style.cssText = "max-width:160px;font-weight:600"
          nameInput.value = p.name || ""
          nameInput.oninput = () => { p.name = nameInput.value }
          const idTag = document.createElement("span")
          idTag.className = "desc"
          idTag.textContent = "id:" + (p.id || "")
          const delBtn = document.createElement("button")
          delBtn.className = "danger"
          delBtn.textContent = "删除"
          delBtn.onclick = () => {
            if (!confirm("删除人设「" + (p.name || p.id) + "」?绑定它的群会自动回到默认人设。")) return
            lib.personas.splice(i, 1)
            renderPersonaCards()
          }
          head.appendChild(nameInput); head.appendChild(idTag); head.appendChild(delBtn)
          card.appendChild(head)
          const body = document.createElement("div")
          body.className = "card-body"
          const makeRow = (labelText, field, isArea) => {
            const row = document.createElement("div")
            row.className = "grid-row"
            const label = document.createElement("div")
            label.className = "label"
            label.textContent = labelText
            const el = document.createElement(isArea ? "textarea" : "input")
            if (!isArea) el.type = "text"
            el.value = p[field] || ""
            el.oninput = () => { p[field] = el.value }
            row.appendChild(label); row.appendChild(el)
            return row
          }
          body.appendChild(makeRow("身份定位", "identity", true))
          body.appendChild(makeRow("语气", "tone", true))
          for (const [field, fieldLabel] of PERSONA_LIST_FIELDS) body.appendChild(makeRow(fieldLabel, field + "Text", true))
          body.appendChild(makeRow("调皮心情时刻(名称|提示|概率)", "moodsText", true))
          body.appendChild(makeRow("备注", "notes", true))
          card.appendChild(body)
          personaHost.appendChild(card)
        })
      }
      renderPersonaCards()

      const addPersona = document.createElement("button")
      addPersona.className = "ghost"
      addPersona.textContent = "+ 以默认人设为模板新增"
      addPersona.onclick = () => {
        lib.personas.push({
          id: "", name: "新人设",
          identity: lib.basePersona?.identity || "", tone: lib.basePersona?.tone || "",
          speechStyleText: "", preferencesText: "", boundariesText: "", notes: ""
        })
        renderPersonaCards()
        personaHost.lastElementChild?.scrollIntoView({ behavior: "smooth", block: "center" })
      }
      box.appendChild(addPersona)

      const bindTitle = document.createElement("div")
      bindTitle.className = "section-title"
      bindTitle.textContent = "🔗 按群绑定(群号 → 人设;不在表里的群用默认人设)"
      box.appendChild(bindTitle)
      const bindHost = document.createElement("div")
      box.appendChild(bindHost)
      const personaOptions = () => [{ id: "default", name: "(默认人设)" }, ...(lib.personas || []).map(p => ({ id: p.id, name: p.name }))]
      const renderBindRows = () => {
        bindHost.innerHTML = ""
        lib.bindingRows.forEach((row, i) => {
          const line = document.createElement("div")
          line.style.cssText = "display:flex;gap:8px;margin-bottom:6px;align-items:center"
          const groupInput = document.createElement("input")
          groupInput.placeholder = "群号"
          groupInput.style.cssText = "max-width:180px"
          groupInput.value = row.groupId || ""
          groupInput.oninput = () => { row.groupId = groupInput.value.trim() }
          const select = document.createElement("select")
          for (const opt of personaOptions()) {
            const o = document.createElement("option")
            o.value = opt.id; o.textContent = opt.name
            select.appendChild(o)
          }
          select.value = personaOptions().some(o => o.id === row.personaId) ? row.personaId : "default"
          row.personaId = select.value
          select.onchange = () => { row.personaId = select.value }
          const del = document.createElement("button")
          del.className = "danger"
          del.textContent = "删"
          del.onclick = () => { lib.bindingRows.splice(i, 1); renderBindRows() }
          line.appendChild(groupInput); line.appendChild(select); line.appendChild(del)
          bindHost.appendChild(line)
        })
      }
      renderBindRows()
      const addBind = document.createElement("button")
      addBind.className = "ghost"
      addBind.textContent = "+ 添加群绑定"
      addBind.onclick = () => { lib.bindingRows.push({ groupId: "", personaId: "default" }); renderBindRows() }
      box.appendChild(addBind)

      const privateRow = document.createElement("div")
      privateRow.style.cssText = "display:flex;gap:8px;margin:10px 0 0;align-items:center"
      const privateLabel = document.createElement("span")
      privateLabel.style.cssText = "font-size:13px;color:#6b7280"
      privateLabel.textContent = "私聊人设:"
      const privateSelect = document.createElement("select")
      for (const opt of personaOptions()) {
        const o = document.createElement("option")
        o.value = opt.id; o.textContent = opt.name
        privateSelect.appendChild(o)
      }
      privateSelect.value = personaOptions().some(o => o.id === lib.privateBinding) ? lib.privateBinding : "default"
      lib.privateBinding = privateSelect.value === "default" ? "" : privateSelect.value
      privateSelect.onchange = () => { lib.privateBinding = privateSelect.value === "default" ? "" : privateSelect.value }
      privateRow.appendChild(privateLabel); privateRow.appendChild(privateSelect)
      box.appendChild(privateRow)

      const saveBar = document.createElement("div")
      saveBar.className = "save-bar"
      const saveHint = document.createElement("span")
      saveHint.className = "hint"
      saveHint.textContent = "保存写入 config/persona-library.yaml,立即热生效;QQ 里也可用 #人设列表/#切换人设"
      const saveBtn = document.createElement("button")
      saveBtn.textContent = "💾 保存人设库"
      saveBtn.onclick = async () => {
        saveBtn.disabled = true
        try {
          const r = await api("api/persona-data", buildPersonaPayload())
          toast("人设库已保存并热生效:" + r.personas + " 套人设、" + r.bindings + " 个群绑定")
          await loadPersonaLibrary()
          renderEditor()
        } catch (e) { toast(e.message, true) }
        saveBtn.disabled = false
      }
      saveBar.appendChild(saveHint); saveBar.appendChild(saveBtn)
      box.appendChild(saveBar)
    }
  }

  // 违禁词面板:词表 + 开关 + 提示语,独立保存
  if (d.key === "forbidden") {
    const fw = state.forbidden
    const title = document.createElement("div")
    title.className = "section-title"
    title.textContent = "🚫 违禁词黑名单（命中即中断该群当前对话，保存后立即热生效）"
    box.appendChild(title)
    if (!fw) {
      const empty = document.createElement("div")
      empty.className = "empty"
      empty.innerHTML = '违禁词数据还没加载出来,<button class="ghost" id="fw-reload">重新加载</button>'
      empty.querySelector("#fw-reload").onclick = async () => { await loadForbiddenWords(); renderEditor() }
      box.appendChild(empty)
    } else {
      const card = document.createElement("div")
      card.className = "card open"
      const body = document.createElement("div")
      body.className = "card-body"
      const row1 = document.createElement("div")
      row1.style.cssText = "display:flex;gap:16px;margin-bottom:8px;align-items:center;flex-wrap:wrap"
      const mkCheck = (labelText, field) => {
        const label = document.createElement("label")
        label.style.cssText = "display:flex;gap:6px;align-items:center;font-size:13px;color:#6b7280;cursor:pointer"
        const cb = document.createElement("input")
        cb.type = "checkbox"
        cb.checked = fw[field] !== false
        cb.onchange = () => { fw[field] = cb.checked }
        label.appendChild(cb); label.appendChild(document.createTextNode(labelText))
        return label
      }
      row1.appendChild(mkCheck("启用违禁词", "enabled"))
      row1.appendChild(mkCheck("bot 出站同样拦截", "blockOutput"))
      const replyLabel = document.createElement("label")
      replyLabel.style.cssText = "display:flex;gap:6px;align-items:center;font-size:13px;color:#6b7280"
      replyLabel.textContent = "命中提示语:"
      const replyInput = document.createElement("input")
      replyInput.placeholder = "留空=完全静默,可用 {personaName}"
      replyInput.style.cssText = "flex:1;min-width:200px"
      replyInput.value = fw.replyText || ""
      replyInput.oninput = () => { fw.replyText = replyInput.value }
      replyLabel.appendChild(replyInput)
      row1.appendChild(replyLabel)
      body.appendChild(row1)
      const wordsLabel = document.createElement("div")
      wordsLabel.className = "label"
      wordsLabel.style.cssText = "font-size:13px;color:#6b7280;margin-bottom:4px"
      wordsLabel.textContent = "违禁词(一行一条;支持 /正则/i 写法)"
      const wordsArea = document.createElement("textarea")
      wordsArea.rows = 8
      wordsArea.style.cssText = "width:100%"
      wordsArea.value = fw.wordsText || ""
      wordsArea.oninput = () => { fw.wordsText = wordsArea.value }
      body.appendChild(wordsLabel); body.appendChild(wordsArea)
      card.appendChild(body)
      box.appendChild(card)

      const saveBar = document.createElement("div")
      saveBar.className = "save-bar"
      const saveHint = document.createElement("span")
      saveHint.className = "hint"
      saveHint.textContent = "保存写入 message.yaml 热更新生效;QQ 里也可用 #加违禁词/#删违禁词"
      const saveBtn = document.createElement("button")
      saveBtn.textContent = "💾 保存违禁词"
      saveBtn.onclick = async () => {
        saveBtn.disabled = true
        try {
          const words = String(fw.wordsText || "").split("\\n").map(s => s.trim()).filter(Boolean)
          const r = await api("api/forbidden-data", { enabled: fw.enabled !== false, words, replyText: fw.replyText || "", blockOutput: fw.blockOutput !== false })
          toast("违禁词已保存并热生效:" + r.words + " 条")
          await loadForbiddenWords()
          renderEditor()
        } catch (e) { toast(e.message, true) }
        saveBtn.disabled = false
      }
      saveBar.appendChild(saveHint); saveBar.appendChild(saveBtn)
      box.appendChild(saveBar)
    }
  }

  if (d.key === "dice") {
    // 内置规则：可折叠卡片，点开编辑回复内容/档位/疯狂表
    const blSection = document.createElement("div")
    blSection.className = "section-title"
    blSection.textContent = "✅ 内置规则（引擎原生，点开卡片编辑，保存后热生效）"
    box.appendChild(blSection)

    const cardHost = document.createElement("div")
    box.appendChild(cardHost)
    const mappedTplKeys = new Set()

    const makeTplRows = (items, host) => {
      for (const item of items) {
        const key = typeof item === "string" ? item : item.key
        const labelText = typeof item === "string" ? item : (item.label || item.key)
        const hint = typeof item === "string" ? "" : (item.hint || "")
        mappedTplKeys.add(key)
        if (!(key in state.diceTemplates)) state.diceTemplates[key] = ""
        const row = document.createElement("div")
        row.className = "grid-row"
        const label = document.createElement("div")
        label.className = "label"
        label.textContent = labelText
        const input = document.createElement("textarea")
        input.rows = 2
        input.value = state.diceTemplates[key]
        const fallback = (key.indexOf("check_") === 0 && state.diceTemplates.check) ? state.diceTemplates.check : ""
        input.placeholder = hint || (fallback ? ("留空则发送： " + fallback) : "")
        input.oninput = () => { state.diceTemplates[key] = input.value }
        row.appendChild(label); row.appendChild(input)
        host.appendChild(row)
      }
    }

    const makeCard = (title, desc, commands, open) => {
      const card = document.createElement("div")
      card.className = "card" + (open ? " open" : "")
      const head = document.createElement("div")
      head.className = "card-head"
      const t = document.createElement("div")
      t.className = "title"; t.textContent = title
      const dEl = document.createElement("div")
      dEl.className = "desc"; dEl.textContent = desc || ""
      const toggle = document.createElement("div")
      toggle.className = "toggle"; toggle.textContent = open ? "收起 ▲" : "编辑 ▼"
      head.appendChild(t); head.appendChild(dEl); head.appendChild(toggle)
      head.onclick = () => {
        card.classList.toggle("open")
        toggle.textContent = card.classList.contains("open") ? "收起 ▲" : "编辑 ▼"
      }
      const chips = document.createElement("div")
      chips.className = "chips"
      for (const c of (commands || [])) {
        const chip = document.createElement("span")
        chip.className = "chip"; chip.textContent = c
        chips.appendChild(chip)
      }
      const body = document.createElement("div")
      body.className = "card-body"
      card.appendChild(head); card.appendChild(chips); card.appendChild(body)
      cardHost.appendChild(card)
      return body
    }

    // 所有卡片默认收起：进页面不自动展开任何一组，想改哪组点哪组
    for (const b of state.diceBuiltin) {
      const body = makeCard(b.name, b.desc, b.commands, false)
      const groups = Array.isArray(b.groups) ? b.groups : []
      if (groups.length) {
        const st = document.createElement("div")
        st.className = "sub-title"; st.textContent = "💬 回复内容（按命令编辑，保存后热生效）"
        body.appendChild(st)
        for (const g of groups) {
          const box = document.createElement("div")
          box.className = "cmd-group"
          const cmd = document.createElement("div")
          cmd.className = "cmd"
          cmd.textContent = g.title || g.command || ""
          box.appendChild(cmd)
          if (g.hint) {
            const hint = document.createElement("div")
            hint.className = "hint"
            hint.textContent = g.hint
            box.appendChild(hint)
          }
          if ((g.templates || []).length) makeTplRows(g.templates, box)
          body.appendChild(box)
        }
      } else if ((b.templateKeys || []).length) {
        const st = document.createElement("div")
        st.className = "sub-title"; st.textContent = "💬 回复内容（保存后热生效）"
        body.appendChild(st)
        makeTplRows(b.templateKeys, body)
      }
      if (b.hasLevels) {
        const st = document.createElement("div")
        st.className = "sub-title"; st.textContent = "🎯 判定档位短名（插入 {level} 的字，不是整句）"
        body.appendChild(st)
        const hint = document.createElement("div")
        hint.className = "hint"
        hint.textContent = "这里只改插入到 {level} 的两个字。要改失败/大失败整句发送，去上面「.ra 检定」里「失败」「大失败」两行。"
        body.appendChild(hint)
        const meta = (state.diceLevelMeta && state.diceLevelMeta.length)
          ? state.diceLevelMeta
          : [
              { key: "critical", label: "大成功" },
              { key: "extreme", label: "极难成功" },
              { key: "hard", label: "困难成功" },
              { key: "success", label: "成功" },
              { key: "fail", label: "失败" },
              { key: "fumble", label: "大失败" }
            ]
        for (const item of meta) {
          if (!(item.key in state.diceCheckLevels)) state.diceCheckLevels[item.key] = item.label
          const row = document.createElement("div")
          row.className = "grid-row"
          const label = document.createElement("div")
          label.className = "label"; label.textContent = item.label
          const input = document.createElement("input")
          input.value = state.diceCheckLevels[item.key]
          input.oninput = () => { state.diceCheckLevels[item.key] = input.value }
          row.appendChild(label); row.appendChild(input)
          body.appendChild(row)
        }
      }
      if (b.hasInsanity) {
        const st = document.createElement("div")
        st.className = "sub-title"; st.textContent = "🧠 疯狂表（每行一条）"
        body.appendChild(st)
        for (const tableKey of ["temp", "indefinite"] as const) {
          const label = document.createElement("div")
          label.className = "hint"
          label.textContent = tableKey === "temp" ? "临时疯狂表（.ti）" : "总结疯狂表（.li）"
          body.appendChild(label)
          const ta = document.createElement("textarea")
          ta.style.cssText = "width:100%;height:150px;font-size:13px;margin-bottom:10px"
          ta.value = (state.diceInsanity[tableKey] || []).join("\\n")
          ta.dataset.insanity = tableKey
          ta.oninput = () => { state.diceInsanity[tableKey] = ta.value.split("\\n").filter(Boolean) }
          body.appendChild(ta)
        }
      }
      if (!groups.length && !(b.templateKeys || []).length && !b.hasLevels && !b.hasInsanity) {
        const hint = document.createElement("div")
        hint.className = "hint"
        hint.textContent = "此规则无需配置模板；牌堆在下方「牌堆管理」区在线上传/编辑，也可把文件直接拖进本页面。"
        body.appendChild(hint)
      }
    }

    // 未归组的模板 → 通用卡片
    const leftoverKeys = Object.keys(state.diceTemplates).filter(k => !mappedTplKeys.has(k))
    if (leftoverKeys.length) {
      const body = makeCard("通用模板", "未归类到具体规则的回复模板", [], false)
      const st = document.createElement("div")
      st.className = "sub-title"; st.textContent = "💬 回复内容（保存后热生效）"
      body.appendChild(st)
      makeTplRows(leftoverKeys, body)
    }

    // ── .jrrp 分数段文案（固定 6 段，只改每段的话） ──
    {
      const jrrpRanges = ["1-10 分", "11-30 分", "31-50 分", "51-70 分", "71-90 分", "91-100 分"]
      if (state.diceJrrp.length !== 6) state.diceJrrp = jrrpRanges.map(() => "")
      const body = makeCard("🍀 .jrrp 分数段文案", "今日人品按分数段自动带的评语；整句格式在「D&D 5e / 通用掷骰」卡片的 .jrrp 行改", [], false)
      const st = document.createElement("div")
      st.className = "sub-title"; st.textContent = "💬 各分数段评语（留空用默认，保存后热生效）"
      body.appendChild(st)
      jrrpRanges.forEach((rangeLabel, index) => {
        const row = document.createElement("div")
        row.className = "grid-row"
        const label = document.createElement("div")
        label.className = "label"
        label.textContent = rangeLabel
        const input = document.createElement("input")
        input.type = "text"
        input.value = state.diceJrrp[index] || ""
        input.placeholder = "默认：" + ["有点背哦…今天别硬冲了，乖乖窝着，坏运气赖一会儿就自己走了", "水逆就水逆吧，躺着等它过去，急也没用，想做的事留到明天也一样", "平平淡淡的一天嘛，这种日子最适合窝着刷刷手机，不亏的", "顺顺的哦，不算惊艳但也不添堵，慢慢来，该有的都会有", "欧气在攒着发光呢~今天遇到的事可以稍微期待一下，会顺的", "神明都站你这边啦！想做什么就去做吧，今天的你说了算"][index]
        input.oninput = () => { state.diceJrrp[index] = input.value }
        row.appendChild(label); row.appendChild(input)
        body.appendChild(row)
      })
    }

    // ── 牌堆管理（.draw 抽取；拖文件到页面任意处也能导入） ──
    const deckTitle = document.createElement("div")
    deckTitle.className = "section-title"
    deckTitle.textContent = "🃏 牌堆管理（config/decks/；群里 .draw <牌组> 抽取，.draw keys 列出全部）"
    box.appendChild(deckTitle)
    const deckTable = document.createElement("table")
    deckTable.innerHTML = "<thead><tr><th>牌堆</th><th style='width:130px'>文件</th><th style='width:70px'>牌组数</th><th style='width:70px'>条目数</th><th style='width:110px'>作者/版本</th><th style='width:150px'></th></tr></thead><tbody></tbody>"
    const deckBody = deckTable.querySelector("tbody")
    if (!state.diceDecks.length) {
      const tr = document.createElement("tr")
      tr.innerHTML = "<td colspan='6' class='empty'>还没有牌堆：把 json/yaml 拖进本页面，或点下方按钮上传</td>"
      deckBody.appendChild(tr)
    }
    for (const deck of state.diceDecks) {
      const tr = document.createElement("tr")
      const meta = [deck.author, deck.version].filter(Boolean).join(" / ") || "-"
      tr.innerHTML = "<td style='font-weight:600'>" + deck.name + "</td><td class='num'>" + deck.fileName + "</td><td>" + deck.visibleCount + "</td><td>" + deck.entryCount + "</td><td style='font-size:12px'>" + meta + "</td><td><button class='ghost' data-edit-deck='" + deck.fileName + "'>编辑源码</button> <button class='danger' data-del-deck='" + deck.fileName + "'>删除</button></td>"
      deckBody.appendChild(tr)
    }
    box.appendChild(deckTable)

    const deckUploadBtn = document.createElement("button")
    deckUploadBtn.className = "ghost"
    deckUploadBtn.style.marginTop = "10px"
    deckUploadBtn.textContent = "📤 上传牌堆文件"
    deckUploadBtn.onclick = () => pickAndUpload("deck")
    box.appendChild(deckUploadBtn)

    const ruleUploadBtn = document.createElement("button")
    ruleUploadBtn.className = "ghost"
    ruleUploadBtn.style.margin = "10px 0 0 8px"
    ruleUploadBtn.textContent = "📥 导入规则包文件"
    ruleUploadBtn.onclick = () => pickAndUpload("rule")
    box.appendChild(ruleUploadBtn)

    // 牌堆源码编辑器
    const deckEditorDiv = document.createElement("div")
    deckEditorDiv.id = "deck-source-editor"
    deckEditorDiv.style.cssText = "display:none;margin-top:14px"
    box.appendChild(deckEditorDiv)

    deckTable.addEventListener("click", async e => {
      const editBtn = e.target.closest("[data-edit-deck]")
      const delBtn = e.target.closest("[data-del-deck]")
      if (editBtn) {
        const fileName = editBtn.dataset.editDeck
        try {
          const data = await api("api/deck-source/" + encodeURIComponent(fileName))
          deckEditorDiv.style.display = "block"
          deckEditorDiv.innerHTML = ""
          const title = document.createElement("h4")
          title.textContent = "📝 " + fileName + "（保存即热生效，格式错误会被拒绝）"
          deckEditorDiv.appendChild(title)
          const ta = document.createElement("textarea")
          ta.style.cssText = "width:100%;height:400px;font-family:monospace;font-size:12px;border:1px solid #d4dae3;border-radius:8px;padding:8px"
          ta.value = data.source
          deckEditorDiv.appendChild(ta)
          const saveBtn = document.createElement("button")
          saveBtn.style.marginTop = "8px"
          saveBtn.textContent = "保存牌堆"
          saveBtn.onclick = async () => {
            try {
              const r = await apiRaw("api/deck-source/" + encodeURIComponent(fileName), ta.value)
              toast("牌堆「" + r.deckName + "」已保存并热重载（" + r.visibleCount + " 个牌组）")
              await refreshDiceData()
            } catch (e2) { toast(e2.message, true) }
          }
          deckEditorDiv.appendChild(saveBtn)
          deckEditorDiv.scrollIntoView({ behavior: "smooth", block: "start" })
        } catch (e2) { toast(e2.message, true) }
      }
      if (delBtn) {
        const fileName = delBtn.dataset.delDeck
        if (!confirm("确定删除牌堆文件 " + fileName + "？此操作不可恢复。")) return
        try {
          await api("api/deck-delete", { fileName })
          toast("已删除 " + fileName)
          await refreshDiceData()
        } catch (e2) { toast(e2.message, true) }
      }
    })

    // 吸底保存条
    const saveBar = document.createElement("div")
    saveBar.className = "save-bar"
    const saveHint = document.createElement("div")
    saveHint.className = "hint"
    saveHint.textContent = "修改回复模板 / 档位名 / 疯狂表后点保存，立即热生效（写入 message.yaml）"
    const saveBtn = document.createElement("button")
    saveBtn.textContent = "💾 保存骰子设置"
    saveBtn.onclick = async () => {
      try {
        const r = await api("api/dice-templates", { templates: state.diceTemplates, checkLevels: state.diceCheckLevels, insanityTables: state.diceInsanity, jrrpComments: state.diceJrrp })
        toast("骰子设置已保存并热生效：模板 " + r.saved + " 条、档位 " + r.savedLevels + " 项、疯狂表 " + r.savedInsanity + " 条")
      } catch (e) { toast(e.message, true) }
    }
    saveBar.appendChild(saveHint); saveBar.appendChild(saveBtn)
    box.appendChild(saveBar)

    if (state.dicePacks.length) {
      const packTitle = document.createElement("div")
      packTitle.className = "section-title"
      packTitle.textContent = "📦 已导入的规则包/海豹扩展（群里发 .骰规则列表 查看；.骰规则启用/禁用 <包名> 切换）"
      box.appendChild(packTitle)
      const packTable = document.createElement("table")
      packTable.innerHTML = "<thead><tr><th>包名</th><th>ID</th><th>版本</th><th>启用群数</th><th>命令</th><th></th></tr></thead><tbody></tbody>"
      const packBody = packTable.querySelector("tbody")
      for (const pack of state.dicePacks) {
        const tr = document.createElement("tr")
        tr.innerHTML = "<td>" + pack.name + "</td><td>" + pack.id + "</td><td>" + (pack.versions || []).join("/") + "</td><td>" + (pack.enabledGroups || 0) + "</td><td style='font-size:12px'>" + (pack.commands || []).join(" ") + "</td><td><button class='ghost' data-edit-pack='" + pack.id + "'>编辑源码</button></td>"
        packBody.appendChild(tr)
      }
      box.appendChild(packTable)

      // 导入规则包（文件选择器）+ 导入结果面板
      const importPanel = document.createElement("div")
      importPanel.id = "rule-import-result"
      importPanel.className = "import-panel"
      importPanel.style.display = "none"
      box.appendChild(importPanel)

      // 海豹扩展源码编辑器
      const editorDiv = document.createElement("div")
      editorDiv.id = "seal-source-editor"
      editorDiv.style.cssText = "display:none;margin-top:14px"
      box.appendChild(editorDiv)

      packTable.addEventListener("click", async e => {
        const btn = e.target.closest("[data-edit-pack]")
        if (!btn) return
        const packId = btn.dataset.editPack
        try {
          const data = await api("api/seal-source/" + packId)
          editorDiv.style.display = "block"
          editorDiv.innerHTML = ""
          const title = document.createElement("h4")
          title.textContent = "📝 " + packId + " 源码（修改后保存即热生效，语法错误会被拒绝）"
          editorDiv.appendChild(title)
          const ta = document.createElement("textarea")
          ta.style.cssText = "width:100%;height:400px;font-family:monospace;font-size:12px;border:1px solid #d4dae3;border-radius:8px;padding:8px"
          ta.value = data.source
          editorDiv.appendChild(ta)
          const saveBtn = document.createElement("button")
          saveBtn.style.marginTop = "8px"
          saveBtn.textContent = "保存源码"
          saveBtn.onclick = async () => {
            try {
              const r = await api("api/seal-source/" + packId, { source: ta.value })
              toast("源码已保存并热生效（" + r.commands.join(",") + "）")
            } catch (e2) { toast(e2.message, true) }
          }
          editorDiv.appendChild(saveBtn)
        } catch (e2) {
          toast(e2.message, true)
        }
      })
    }
    const helpTitle = document.createElement("div")
    helpTitle.className = "section-title"
    helpTitle.textContent = "命令帮助（这里的说明只进 .帮助 菜单和文档；群里实际发送的回复在上面各卡片里改，保存即热生效）"
    box.appendChild(helpTitle)
  }

  box.appendChild(table)
  box.appendChild(addCmd)
}

async function loadDiceExtras() {
  try {
    const data = await api("api/dice-data")
    state.diceTemplates = data.templates || {}
    state.diceJrrp = data.jrrpComments || []
    state.dicePacks = data.packs || []
    state.diceCheckLevels = data.checkLevels || {}
    state.diceInsanity = data.insanityTables || {}
    state.diceBuiltin = data.builtin || []
    state.diceLevelMeta = data.checkLevelMeta || []
    state.diceDecks = data.decks || []
  } catch (e) { toast("骰子模板读取失败：" + e.message, true) }
}

async function loadEmojiGallery() {
  try {
    const data = await api("api/emoji-data")
    state.emojiItems = data.items || []
    state.emojiStats = data.stats || null
    try {
      state.emojiAdmission = await api("api/emoji-admission")
    } catch (e2) { state.emojiAdmission = { allow: [], reject: [] } }
  } catch (e) { toast("表情包读取失败：" + e.message, true); return false }
  return true
}

// —— 人设库:多套人设 + 按群绑定 ——
const PERSONA_LIST_FIELDS = [
  ["speechStyle", "说话风格（一行一条）"],
  ["preferences", "偏好（一行一条）"],
  ["boundaries", "边界（一行一条）"]
]

async function loadPersonaLibrary() {
  try {
    const data = await api("api/persona-data")
    for (const p of (data.personas || [])) {
      for (const [field] of PERSONA_LIST_FIELDS) p[field + "Text"] = (p[field] || []).join("\\n")
      p.moodsText = (p.moods || []).map(m => [m.name, m.hint, m.probability].join("|")).join("\\n")
    }
    data.bindingRows = Object.entries(data.groupBindings || {}).map(([groupId, personaId]) => ({ groupId, personaId }))
    state.persona = data
  } catch (e) { state.persona = null; return false }
  return true
}

function buildPersonaPayload() {
  const lib = state.persona
  const personas = (lib.personas || []).map(p => {
    const entry = { id: p.id, name: p.name, identity: p.identity, tone: p.tone, notes: p.notes }
    for (const [field] of PERSONA_LIST_FIELDS) {
      entry[field] = String(p[field + "Text"] || "").split("\\n").map(s => s.trim()).filter(Boolean)
    }
    entry.moods = String(p.moodsText || "").split("\\n").map(line => line.split("|").map(s => s.trim())).filter(parts => parts.length >= 2 && parts[0] && parts[1]).map(parts => ({ name: parts[0], hint: parts[1], probability: Number(parts[2]) > 0 ? Number(parts[2]) : 0.1 }))
    return entry
  })
  const groupBindings = {}
  for (const row of (lib.bindingRows || [])) {
    const groupId = String(row.groupId || "").trim()
    if (groupId && row.personaId && row.personaId !== "default") groupBindings[groupId] = row.personaId
  }
  return { personas, groupBindings, privateBinding: lib.privateBinding || "" }
}

async function loadForbiddenWords() {
  try {
    const data = await api("api/forbidden-data")
    data.wordsText = (data.words || []).join("\\n")
    state.forbidden = data
  } catch (e) { state.forbidden = null; return false }
  return true
}

async function load() {
  $("lock").style.display = "none"
  $("app").style.display = "block"
  try {
    await loadDiceExtras()
    loadEmojiGallery().catch(() => {})
    loadPersonaLibrary().catch(() => {})
    loadForbiddenWords().catch(() => {})
    const data = await api("api/data")
    state.domains = data.domains
    state.dirty = false
    if (!state.domains.find(x => x.key === state.activeKey)) state.activeKey = state.domains[0]?.key || null
    showApp(); renderDomains(); renderEditor()
    toast("已加载 " + data.commandCount + " 条命令")
  } catch (e) { toast(e.message, true) }
}
$("unlock").onclick = async () => {
  state.token = $("token2").value.trim()
  $("token").value = state.token
  $("unlock").disabled = true
  $("unlock").textContent = "正在加载..."
  try {
    await load()
    localStorage.setItem("shiloh-commands-token", state.token)
  } catch {}
  $("unlock").disabled = false
  $("unlock").textContent = "进入管理"
}
$("token").onchange = () => { state.token = $("token").value.trim(); localStorage.setItem("shiloh-commands-token", state.token); load() }
$("reload").onclick = () => { if (state.dirty && !confirm("有未保存修改，重新加载将丢弃，确定？")) return; load() }
$("save").onclick = async () => {
  try {
    const data = await api("api/save", { domains: state.domains })
    state.dirty = false
    renderDomains()
    toast("已保存并热更新：" + data.commandCount + " 条命令，文档已同步")
  } catch (e) { toast(e.message, true) }
}
$("export").onclick = async () => {
  if (state.dirty && !confirm("有未保存修改，导出的将是已保存版本，继续？")) return
  try { const data = await api("api/export", {}); toast("文档已导出：" + data.docPath) } catch (e) { toast(e.message, true) }
}
function pickAndUpload(kind) {
  const input = document.createElement("input")
  input.type = "file"
  input.accept = kind === "deck" ? ".json,.yaml,.yml" : ".yaml,.yml,.js,.cjs,.mjs"
  input.multiple = true
  input.onchange = async () => { for (const file of input.files) await uploadDiceFile(file, kind) }
  input.click()
}

let dragDepth = 0
document.addEventListener("dragenter", e => {
  e.preventDefault()
  dragDepth += 1
  $("drop-overlay").style.display = "flex"
})
document.addEventListener("dragleave", () => {
  dragDepth -= 1
  if (dragDepth <= 0) { dragDepth = 0; $("drop-overlay").style.display = "none" }
})
document.addEventListener("dragover", e => e.preventDefault())
document.addEventListener("drop", async e => {
  e.preventDefault()
  dragDepth = 0
  $("drop-overlay").style.display = "none"
  for (const file of (e.dataTransfer?.files || [])) await uploadDiceFile(file, "auto")
})

const urlToken = new URLSearchParams(location.search).get("token")
if (urlToken) {
  state.token = urlToken
  localStorage.setItem("shiloh-commands-token", urlToken)
  $("token").value = urlToken
  history.replaceState(null, "", location.pathname)
}
const urlGuobaToken = new URLSearchParams(location.search).get("guoba_token")
if (urlGuobaToken) {
  state.guobaToken = urlGuobaToken
  localStorage.setItem("shiloh-guoba-token", urlGuobaToken)
  history.replaceState(null, "", location.pathname)
}
if (!state.guobaToken) state.guobaToken = localStorage.getItem("shiloh-guoba-token") || ""
if (window.__SHILOH_AUTO_TOKEN__) {
  state.token = window.__SHILOH_AUTO_TOKEN__
  localStorage.setItem("shiloh-commands-token", state.token)
}
if (state.token) load(); else if (state.guobaToken) tryGuobaEntry(); else showLock()

async function tryGuobaEntry() {
  try {
    const res = await fetch("/shiloh/commands/api/data", { headers: guobaHeaders() })
    if (res.ok) { load(); return }
    localStorage.removeItem("shiloh-guoba-token")
    state.guobaToken = ""
  } catch {}
  showLock()
}
</script>
</body>
</html>`
}

/** 构建页面 HTML(带嵌入式令牌——打开即可进入,无需手动输入) */
function buildPageHtmlWithToken(token = "") {
  const html = buildPageHtml()
  if (!token) return html
  return html.replace(
    "</head>",
    `<script>window.__SHILOH_AUTO_TOKEN__=${JSON.stringify(String(token))};</script>\n</head>`
  )
}

/** 在 Yunzai 的 express 上挂载命令管理页（幂等） */
async function registerCommandsWebApp(pluginRoot = process.cwd(), { logger }: {logger?:Logger} = {}) {
  if (registered) return { mounted: true, already: true }
  const expressApp = ports.app()
  if (!expressApp?.use) {
    logger?.warn?.("[命令管理页] 当前环境没有可用的 Bot.express，跳过挂载")
    return { mounted: false }
  }
  const token = readOrCreateToken(pluginRoot)

  try {

    await registerObserveWebApp(expressApp, pluginRoot, readOrCreateTokens(pluginRoot), logger)
  } catch (observeError) {
    logger?.warn?.(`[运行观测页] 挂载失败: ${errorText(observeError)}`)
  }

  try {

    await registerSemanticMemoryWebApp(expressApp, pluginRoot, readOrCreateTokens(pluginRoot), logger)
  } catch (semanticError) {
    logger?.warn?.(`[语义记忆页] 挂载失败: ${errorText(semanticError)}`)
  }

  try {

    await registerQzoneWebApp(expressApp, readOrCreateTokens(pluginRoot), logger)
  } catch (qzoneError) {
    logger?.warn?.(`[说说发布] 挂载失败: ${errorText(qzoneError)}`)
  }

  expressApp.use(MOUNT_PATH, async (req, res, next) => {
    if (req.path === "/" || req.path === "" || req.path === "/index.html") {
      res.set("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0")
      res.set("ETag", "v3-" + Date.now())
      res.type("html").send(buildPageHtmlWithToken(token))
      return
    }
    if (req.path.startsWith("/api/")) {
      if (!(await checkAnyCredential(req, token, pluginRoot))) {
        res.status(401).json({ error: "访问令牌无效" })
        return
      }
      if (req.path === "/api/group-names" && req.method === "GET") {
        res.json({ groups: collectBotGroupNames() })
        return
      }
      if (req.path === "/api/identities" && req.method === "GET") {
        res.json({ bots: collectBotIdentities(), groups: collectBotGroupNames() })
        return
      }
      if (req.path === "/api/data") {
        const registry = getCommandRegistry(pluginRoot, { force: true })
        res.json({
          domains: registry.domains,
          commandCount: registry.commandCount,
          configPath: registry.configPath,
          loadError: registry.loadError || ""
        })
        return
      }
      if (req.path === "/api/save" && req.method === "POST") {
        try {
          const target = writeRegistryConfig({ domains: req.body?.domains }, pluginRoot)
          const registry = getCommandRegistry(pluginRoot, { force: true })
          if (registry.loadError) throw new Error(registry.loadError)
          const docPath = writeCommandsMarkdown(registry, pluginRoot)
          logger?.info?.(`[命令管理页] 已保存命令表 ${registry.commandCount} 条 → ${target}`)
          res.json({ ok: true, commandCount: registry.commandCount, docPath: path.relative(pluginRoot, docPath) })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      // 人设库:多套人设 + 按群绑定,读写 persona-library.yaml(主插件实例持有热读缓存)
      if (req.path === "/api/persona-data" && req.method === "POST") {
        try {
          const lib = pluginBridge.instance?.personaLibrary
          if (!lib) throw new Error("聊天插件尚未就绪,稍后重试")
          const state = lib.replaceAll({
            personas: Array.isArray(req.body?.personas)?req.body.personas:[],
            groupBindings: record(req.body?.groupBindings),
            privateBinding: req.body?.privateBinding
          })
          logger?.info?.(`[命令管理页] 已保存人设库:${state.personas.length} 套人设、${Object.keys(state.groupBindings).length} 个群绑定`)
          res.json({ ok: true, personas: state.personas.length, bindings: Object.keys(state.groupBindings).length })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/persona-data") {
        try {
          const lib = pluginBridge.instance?.personaLibrary
          if (!lib) throw new Error("聊天插件尚未就绪,稍后重试")
          const base = record(pluginBridge.instance?.config?.persona)
          res.json({
            ...lib.exportState(),
            basePersona: { name: base.name || "", identity: base.identity || "", tone: base.tone || "" }
          })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      // 违禁词黑名单:读实时合并配置,写 message.yaml 走热更新
      if (req.path === "/api/forbidden-data" && req.method === "POST") {
        try {
          const body = req.body || {}
          const words = Array.isArray(body.words)
            ? body.words.map(w => String(w || "").trim()).filter(Boolean)
            : []
          applyFlatUpdates({
            "forbiddenWords.enabled": body.enabled !== false,
            "forbiddenWords.words": words,
            "forbiddenWords.replyText": String(body.replyText || ""),
            "forbiddenWords.blockOutput": body.blockOutput !== false
          })
          logger?.info?.(`[命令管理页] 已保存违禁词 ${words.length} 条(热更新生效)`)
          res.json({ ok: true, words: words.length })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/forbidden-data") {
        try {
          const cfg = record(pluginBridge.instance?.config?.forbiddenWords || readUserSettings()?.forbiddenWords)
          res.json({
            enabled: cfg.enabled !== false,
            words: Array.isArray(cfg.words) ? cfg.words.map(w => String(w)) : [],
            replyText: String(cfg.replyText || ""),
            blockOutput: cfg.blockOutput !== false
          })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/emoji-data") {
        try {

          const [items, stats] = await Promise.all([emojiPackManager.listForAdmin(), emojiPackManager.stats()])
          res.json({ items, stats })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path.startsWith("/api/emoji-file/")) {
        try {
          const hash = req.path.slice("/api/emoji-file/".length).replace(/[^a-f0-9]/gi, "")
          if (!/^[a-f0-9]{6,64}$/i.test(hash)) {
            res.status(400).json({ error: "invalid hash" })
            return
          }

          const items = await emojiPackManager.loadItems()
          const item = items.find(i => String(i.hash).toLowerCase() === hash.toLowerCase())
          if (!item) {
            res.status(404).json({ error: "not found" })
            return
          }
          const abs = emojiPackManager.getAbsoluteFilePath(item)
          if (!fs2.existsSync(abs)) {
            res.status(404).json({ error: "file missing" })
            return
          }
          const ext = path2.extname(abs).slice(1).toLowerCase()
          const mimeTypes:Record<string,string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
          const mime = mimeTypes[ext] || "application/octet-stream"
          res.set("Cache-Control", "private, max-age=3600")
          res.type(mime).send(fs2.readFileSync(abs))
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/emoji-delete" && req.method === "POST") {
        try {
          const hash = String(req.body?.hash || "")
          if (!/^[a-f0-9]{6,64}$/.test(hash)) {
            res.status(400).json({ error: "hash 不合法" })
            return
          }

          const result = await emojiPackManager.removeItem(hash)
          if (!result.ok) {
            res.status(404).json({ error: "表情不存在或已删除" })
            return
          }
          logger?.info?.(`[命令管理页] 已删除表情 ${hash.slice(0, 8)}`)
          res.json({ ok: true })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/emoji-admission" && req.method === "GET") {
        try {

          emojiPackManager.refreshConfig?.()
          res.json({
            allow: emojiPackManager.config?.admissionExtraAllow || [],
            reject: emojiPackManager.config?.admissionExtraReject || []
          })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/emoji-admission" && req.method === "POST") {
        try {
          const clean = (key:string) => {
            const value:unknown = req.body?.[key]
            const entries:unknown[] = Array.isArray(value) ? value : []
            return entries.map(v => String(v ?? "").trim().slice(0, 80)).filter(Boolean).slice(0, 20)
          }
          const payload = { allow: clean("allow"), reject: clean("reject") }
          const settingsPath = path2.join(pluginRoot, "config", "message.yaml")
          const source = fs2.existsSync(settingsPath)
            ? settingsPath
            : path2.join(pluginRoot, "config_default", "message.yaml")
          const doc = record(YAML2.parse(fs2.readFileSync(source, "utf8")))
          const settings = record(doc.pluginSettings)
          const emoji = record(settings.emojiSystem)
          emoji.admissionExtraAllow = payload.allow
          emoji.admissionExtraReject = payload.reject
          settings.emojiSystem = emoji
          doc.pluginSettings = settings
          if (!fs2.existsSync(settingsPath)) fs2.copyFileSync(source, settingsPath)
          fs2.writeFileSync(settingsPath, YAML2.stringify(doc), "utf8")
          logger?.info?.(`[命令管理页] 已保存表情入库标准：放行 ${payload.allow.length} 条、拒绝 ${payload.reject.length} 条（热生效）`)
          res.json({ ok: true, ...payload })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/emoji-delete-batch" && req.method === "POST") {
        try {
          const hashes = (Array.isArray(req.body?.hashes) ? req.body.hashes : []).map(String)
            .filter(h => /^[a-f0-9]{6,64}$/.test(h))
            .slice(0, 500)
          if (!hashes.length) {
            res.status(400).json({ error: "没有合法的表情 hash" })
            return
          }

          const result = await emojiPackManager.removeItems(hashes)
          logger?.info?.(`[命令管理页] 批量删除表情 ${result.removed} 张（未找到 ${result.missing} 张）`)
          res.json({ ok: true, ...result })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/dice-data") {
        try {
          const pluginRootDir = pluginRoot
          const settingsPath = path2.join(pluginRootDir, "config", "message.yaml")
          const defaultsPath = path2.join(pluginRootDir, "config_default", "message.yaml")
          const cfgPath = fs2.existsSync(settingsPath) ? settingsPath : defaultsPath
          const settings = record(record(YAML2.parse(fs2.readFileSync(cfgPath, "utf8"))).pluginSettings)
          const reply = buildDiceReplyPayload(record(settings.diceSystem))
          const templates = reply.templates
          const checkLevels = reply.checkLevels
          const jrrpComments = reply.jrrpComments
          const insanityTables = reply.insanityTables
          const builtin = reply.builtin
          const checkLevelMeta = reply.checkLevelMeta
          let packs:{id:string;name:string;versions:number[];enabledGroups:number;commands:string[]}[] = []
          try {


            const manager = new DiceRulePackManager({ diceManager, ...(logger?{logger}:{}) })
            packs = manager.listPackages().map(item => ({
              id: item.id,
              name: item.name,
              versions: item.versions,
              enabledGroups: item.enabledGroups,
              commands: (manager.loadPack(item.id)?.pack.commands || []).map(cmd => `.${cmd.id}`)
            }))
          } catch (packError) {
            logger?.warn?.(`[命令管理页] 规则包列表读取失败: ${errorText(packError)}`)
          }
          let decks:{name:string;fileName:string;author:string;version:string;visibleCount:number;entryCount:number;keys:string[]}[] = []
          let deckError = ""
          try {

            deckManager.reload()
            deckError = deckManager.lastError || ""
            decks = deckManager.decks.map(d => ({
              name: d.name,
              fileName: d.fileName,
              author: d.author || "",
              version: d.version || "",
              visibleCount: Object.keys(d.command).filter(k => d.command[k]).length,
              entryCount: Object.values(d.items).reduce((n, arr) => n + arr.length, 0),
              keys: Object.keys(d.command).filter(k => d.command[k]).slice(0, 40)
            }))
          } catch (deckListError) {
            deckError = errorText(deckListError)
          }
          res.json({ templates, checkLevels, jrrpComments, insanityTables, packs, builtin, checkLevelMeta, decks, deckError })

        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/dice-templates" && req.method === "POST") {
        try {
          const templates = req.body?.templates
          if (!templates || typeof templates !== "object" || Array.isArray(templates)) {
            res.status(400).json({ error: "templates 必须是对象" })
            return
          }
          const cleaned:Record<string,string> = {}
          for (const [key, value] of Object.entries(templates)) {
            if (!/^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(key)) continue
            cleaned[key] = String(value ?? "").slice(0, 2000)
          }
          if (!Object.keys(cleaned).length) {
            res.status(400).json({ error: "没有合法模板" })
            return
          }
          // 档位名（可选，仅允许六个已知档位键）
          let levels:Record<string,string>|null = null
          if (req.body?.checkLevels != null) {
            const rawLevels = record(req.body.checkLevels)
            if (typeof rawLevels !== "object" || Array.isArray(rawLevels)) {
              res.status(400).json({ error: "checkLevels 必须是对象" })
              return
            }
            levels = {}
            for (const key of ["critical", "extreme", "hard", "success", "fail", "fumble"]) {
              if (rawLevels[key] != null) levels[key] = String(rawLevels[key]).slice(0, 30)
            }
            if (!Object.keys(levels).length) {
              res.status(400).json({ error: "checkLevels 没有合法档位" })
              return
            }
          }
          // 疯狂表（可选，temp/indefinite 两张，每行限长、限条数）
          let insanity:{temp:string[];indefinite:string[]}|null = null
          if (req.body?.insanityTables != null) {
            const rawTables = record(req.body.insanityTables)
            if (typeof rawTables !== "object" || Array.isArray(rawTables)) {
              res.status(400).json({ error: "insanityTables 必须是对象" })
              return
            }
            insanity = {temp:[],indefinite:[]}
            for (const tableKey of ["temp", "indefinite"] as const) {
              const rows = Array.isArray(rawTables[tableKey]) ? rawTables[tableKey] : []
              insanity[tableKey] = rows.slice(0, 50).map(v => String(v ?? "").slice(0, 200)).filter(Boolean)
            }
          }
          // .jrrp 分数段文案（可选，固定 6 段；留空表示用默认）
          let jrrpComments = null
          if (req.body?.jrrpComments != null) {
            const rawJrrp = req.body.jrrpComments
            if (!Array.isArray(rawJrrp) || rawJrrp.length !== 6) {
              res.status(400).json({ error: "jrrpComments 必须是 6 段" })
              return
            }
            jrrpComments = rawJrrp.map(v => String(v ?? "").trim().slice(0, 100))
          }
          const settingsPath = path2.join(pluginRoot, "config", "message.yaml")
          const source = fs2.existsSync(settingsPath)
            ? settingsPath
            : path2.join(pluginRoot, "config_default", "message.yaml")
          const doc = record(YAML2.parse(fs2.readFileSync(source, "utf8")))
          const settings = record(doc.pluginSettings)
          const dice = record(settings.diceSystem)
          dice.templates = { ...record(dice.templates), ...cleaned }
          if (levels) dice.checkLevels = levels
          if (insanity) dice.insanityTables = insanity
          if (jrrpComments) dice.jrrpComments = jrrpComments
          settings.diceSystem = dice
          doc.pluginSettings = settings
          if (!fs2.existsSync(settingsPath)) fs2.copyFileSync(source, settingsPath)
          fs2.writeFileSync(settingsPath, YAML2.stringify(doc), "utf8")
          logger?.info?.(`[命令管理页] 已保存骰子设置：模板 ${Object.keys(cleaned).length} 条${levels ? "、档位 " + Object.keys(levels).length + " 项" : ""}${insanity ? "、疯狂表 " + (insanity.temp.length + insanity.indefinite.length) + " 条" : ""}（配置热更新自动生效）`)
          res.json({ ok: true, saved: Object.keys(cleaned).length, savedLevels: levels ? Object.keys(levels).length : 0, savedInsanity: insanity ? insanity.temp.length + insanity.indefinite.length : 0 })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path.startsWith("/api/seal-source/") && req.method === "GET") {
        try {
          const packId = req.path.slice("/api/seal-source/".length).replace(/[^\w-]/g, "")
          if (!packId) { res.status(400).json({ error: "缺少包名" }); return }
          const manager = new DiceRulePackManager({diceManager, ...(logger ? {logger} : {})})
          const latest = manager.getVersionRecord(packId)
          if (!latest) { res.status(404).json({ error: `没有找到规则包 ${packId}` }); return }
          if (latest.kind !== "seal-ext") { res.status(400).json({ error: "仅海豹扩展支持在线编辑源码" }); return }
          if (!manager.loadPack(packId, latest.version)) throw new Error("规则包完整性校验失败")
          const source = fs2.readFileSync(manager.resolveRulePath(latest.sourceFile), "utf8")
          res.json({ source, sourceFile: latest.sourceFile, packId, version: latest.version })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path.startsWith("/api/seal-source/") && req.method === "POST") {
        try {
          const packId = req.path.slice("/api/seal-source/".length).replace(/[^\w-]/g, "")
          const source = String(req.body?.source || "")
          if (!packId || !source.trim()) { res.status(400).json({ error: "缺少包名或源码" }); return }
          const manager = new DiceRulePackManager({diceManager, ...(logger ? {logger} : {})})
          const result = await saveSealSourceVersion(manager, packId, source)
          logger?.info?.(`[命令管理页] 已保存海豹扩展 ${packId} 版本 ${result.version}`)
          res.json({ ok: true, ...result })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      // ── 牌堆管理 ────────────────────────────────────────────
      if (req.path.startsWith("/api/deck-source/") && req.method === "GET") {
        try {
          const fileName = sanitizeDeckFileName(decodeURIComponent(req.path.slice("/api/deck-source/".length)))
          if (!fileName) { res.status(400).json({ error: "非法文件名" }); return }
          const decksDir = path2.join(pluginRoot, "config", "decks")
          const target = path2.join(decksDir, fileName)
          if (!fs2.existsSync(target)) { res.status(404).json({ error: `没有找到牌堆文件 ${fileName}` }); return }
          res.json({ source: fs2.readFileSync(target, "utf8"), fileName })
        } catch (error) {
          res.status(500).json({ error: errorText(error) })
        }
        return
      }
      if (req.path.startsWith("/api/deck-source/") && req.method === "POST") {
        try {
          const fileName = sanitizeDeckFileName(decodeURIComponent(req.path.slice("/api/deck-source/".length)))
          if (!fileName) { res.status(400).json({ error: "非法文件名" }); return }
          const source = await readRawBody(req)
          if (!source.trim()) { res.status(400).json({ error: "内容为空" }); return }
          const result = await importDeckSource({ fileName, source, decksDir: path2.join(pluginRoot, "config", "decks") })
          logger?.info?.(`[命令管理页] 已保存牌堆 ${result.deckName}（${fileName}，${result.visibleCount} 个牌组），已热重载`)
          res.json({ ok: true, kind: "deck", ...result })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/deck-delete" && req.method === "POST") {
        try {
          const fileName = sanitizeDeckFileName(String(req.body?.fileName || ""))
          if (!fileName) { res.status(400).json({ error: "非法文件名" }); return }
          const target = path2.join(pluginRoot, "config", "decks", fileName)
          if (!fs2.existsSync(target)) { res.status(404).json({ error: `没有找到牌堆文件 ${fileName}` }); return }
          fs2.unlinkSync(target)

          const count = deckManager.reload()
          logger?.info?.(`[命令管理页] 已删除牌堆文件 ${fileName}，剩余 ${count} 个牌堆`)
          res.json({ ok: true, totalDecks: count })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      // ── 拖拽/按钮上传：自动识别牌堆 vs 规则包 ────────────────
      if (req.path === "/api/upload" && req.method === "POST") {
        try {
          const fileName = sanitizeUploadFileName(String(req.query?.fileName || ""))
          if (!fileName) { res.status(400).json({ error: "文件名只支持 json/yaml/yml/js/cjs/mjs，且不能包含路径" }); return }
          const source = await readRawBody(req)
          if (!source.trim()) { res.status(400).json({ error: "文件内容为空" }); return }
          let kind = String(req.query?.kind || "auto")
          if (kind !== "deck" && kind !== "rule") kind = detectUploadKind(fileName, source)
          if (kind === "deck") {
            const result = await importDeckSource({ fileName, source, decksDir: path2.join(pluginRoot, "config", "decks") })
            logger?.info?.(`[命令管理页] 拖拽导入牌堆 ${result.deckName}（${fileName}，${result.visibleCount} 个牌组）`)
            res.json({ ok: true, kind: "deck", ...result })
            return
          }


          const manager = new DiceRulePackManager({ diceManager, ...(logger?{logger}:{}) })
          const staged = await manager.stageImport(source, "web-import", { nameHint: fileName.replace(/\.[^.]+$/, "") })
          res.json({
            ok: Boolean(staged.ok),
            kind: "rule",
            packId: ("pending" in staged?staged.pending?.id:undefined) || "",
            stageId: ("pending" in staged?staged.pending?.stageId:undefined) || "",
            packName: staged.pack?.name || "",
            report: staged.report || ("errors" in staged?staged.errors?.join("\\n"):"") || "",
            staged: Boolean("pending" in staged&&staged.pending)
          })
        } catch (error) {
          res.status(400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/rule-confirm" && req.method === "POST") {
        try {
          const id = String(req.body?.id || "").trim()
          if (!id) { res.status(400).json({ error: "缺少规则包 ID" }); return }


          const manager = new DiceRulePackManager({ diceManager, ...(logger?{logger}:{}) })
          const result = await manager.confirmImport(id, "web-import", { stageId: req.body?.stageId })
          const message = typeof result === "string" ? result : `${result.name}（${result.id}）v${result.version}`
          logger?.info?.(`[命令管理页] 网页确认导入规则包 ${id}`)
          res.json({ ok: true, message })
        } catch (error) {
          res.status(Number(record(error).status) || 400).json({ error: errorText(error) })
        }
        return
      }
      if (req.path === "/api/export" && req.method === "POST") {
        const registry = getCommandRegistry(pluginRoot, { force: true })
        const docPath = writeCommandsMarkdown(registry, pluginRoot)
        res.json({ ok: true, docPath: path.relative(pluginRoot, docPath) })
        return
      }
      res.status(404).json({ error: "unknown api" })
      return
    }
    next()
  })

  registered = true
  logger?.mark?.(`[命令管理页] 已挂载 http://<机器人地址>:<端口>${MOUNT_PATH} （令牌见 config/${TOKEN_FILE}）`)
  try {
    ensureGuobaJumpLink({ pluginRoot, token })
    watchGuobaJumpLink({
      pluginRoot,
      token,
      watchImpl: (file, cb) => ports.watch(file, (event) => {
        if (event === "change" || event === "add") cb()
      })
    })
  } catch (error) {
    logger?.warn?.(`[命令管理页] 锅巴跳转按钮守护失败：${errorText(error)}`)
  }
  return { mounted: true, path: MOUNT_PATH }
}

return {registerCommandsWebApp}
}
