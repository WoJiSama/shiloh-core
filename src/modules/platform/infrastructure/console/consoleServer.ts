// shiloh 控制台: Vue 前端静态服务 + 配置与运营 API + 账密登录。
// 零外部新增依赖:
//   - 自带迷你 Redis 客户端(RESP,只读 SCAN/GET/HGETALL，支持嵌套 RESP 数组与查询超时)
//   - docker CLI / nsenter 取容器状态、内存与出口 IP
//   - 读哨兵(bot-sentinel)的状态与告警文件
//   - 生图直接复用插件内纯逻辑模块(utils/imageGenerationFallback.js 等,均零 import),
//     渠道与密钥仍以 config/message.yaml 为唯一来源,与 bot 走同一套 fallback 顺序
//   - AI 配置复用独立模型渠道定义及归一化模块,
//     写入用 YAML 定点更新(不改排整份文件),保存前自动备份,各配置按初始化/热读/调度周期读取，保存不执行重启
//   - 登录:账密(scrypt 哈希,Cookie 会话)+ 原令牌并存(令牌供 curl/脚本自动化)
// yaml 包复用插件自身 node_modules,不新增安装项。
// 部署:systemd 独立服务(见 console/shiloh-console.service),与 Yunzai 进程解耦。
import { createImageService } from '../../../image/application/imageService.js'
import type { CharacterActivityOperation } from '../../../../contracts/characterActivities.js'
import type { PlatformAccountRef } from '../../../../contracts/agentBinding.js'
import { decodeAgentConversationKey } from '../../../runtime/domain/agentBindings.js'
import { decodeSimulationAddressKey } from '../../../simulation/infrastructure/simulationAddress.js'
import { createImageResource } from '../../../image/infrastructure/imageResource.js'
import { normalizeCustomSize, normalizeQuality } from '../../../image/domain/imageInput.js'
import { createConfigRepository, ConfigConflictError } from '../../../config/infrastructure/configRepository.js'
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { execFile } from "node:child_process"

import YAML from "yaml"
import { readImageDimensions } from "../../../image/domain/imageDimensions.js"
import { isGrokImageModel, applyImageAspectRatioToConfigs, resolveImageAspectRatioIntent } from "../../../image/domain/imageAspectRatio.js"
import {
  describeImageGenerationConfig,
  resolveImageEditConfigs,
  resolveImageGenerationConfigs,
  selectImageConfigsByProvider
} from "../../../image/domain/providerConfig.js"
import { serializeMultipartFormData } from "../../../image/infrastructure/multipartFormData.js"
import {
  AI_PROVIDER_DEFINITIONS,
  getConfiguredProviders,
  getProviderDefinition,
  normalizeAiProviderUpdates,
  normalizeProviderForPanel,
  withAiProviderPanelDefaults
} from "../../../config/domain/aiProviderConfig.js"
import { createProviderProbe } from "../../../models/application/aiProviderProbe.js"
import { resolveChatCompletionUrl } from "../../../models/domain/chatCompletionUrl.js"
import { createPersonaLibrary } from "../../../conversation/infrastructure/personaLibrary.js"
import reasoningSchema from "../../../config/domain/schemas/shared/reasoning.js"
import conversationSchema from "../../../config/domain/schemas/shared/conversation.js"
import personaSchema from "../../../config/domain/schemas/shared/persona.js"
import messagePipelineSchema from "../../../config/domain/schemas/shared/messagePipeline.js"
import riskControlSchema from "../../../config/domain/schemas/shared/riskControl.js"
import diceSchema from "../../../config/domain/schemas/shared/dice.js"
import trackingSchema from "../../../config/domain/schemas/shared/tracking.js"
import memorySchema from "../../../config/domain/schemas/shared/memory.js"
import { turtleSoupSchema, umaRaceSchema, deltaForceSchema } from "../../../config/domain/schemas/shared/games.js"
import { TurtleSoupStore, readTurtleSoupConfig } from "../../../games/infrastructure/turtleSoup/TurtleSoupStore.js"
import { TurtleSoupGenerator } from "../../../games/infrastructure/turtleSoup/TurtleSoupGenerator.js"
import { canServePuzzle, puzzleFamilyId, puzzlePlayStats } from "../../../games/domain/turtleSoup/turtleSoupRules.js"
import { hasCurrentPassingAudits, puzzleContentHash } from "../../../games/domain/turtleSoup/turtleSoupQuality.js"
import type { TurtleSoupPuzzleStatus, TurtleSoupPuzzle } from "../../../../contracts/turtleSoup.js"
import { buildGroupAdminDefaultsView, prepareGroupAdminDefaultUpdates, buildGroupAdminView, prepareGroupAdminUpdates } from "../../../../adapters/config/groupAdminConfig.js"
import { configuredGroupAdminIds, groupAdminRowId, groupAdminStatus } from "../../../groupAdmin/domain/groupAdminPolicy.js"

import { resolveTurnTraceArchiveDir } from "../../../conversation/infrastructure/turnTrace.js"
import { readCachedGroupNames, mergeGroupNames } from "../groupNames.js"

import { buildSchemaConfigView, prepareSchemaUpdates } from "../../../../adapters/config/schemaConfig.js"
import { buildTurtleSoupConfigView, prepareTurtleSoupConfigUpdates } from "../../../../adapters/config/turtleSoupConfig.js"
import { identifiableProviders, maskProvider, restoreProviderCredentials, providerRevision } from "../../../../adapters/config/providerCredentials.js"
import { serveFrontend } from "./frontendStatic.js"
import { MiniRedis } from "./redisClient.js"
import { readPipelineJobs, pipelineJobFilters } from "../../../messaging/application/pipelineJobs.js"

// Optional isolated fixture/deployment root; imports still resolve from the plugin code directory.
type Data = Record<string, unknown>
const record = (value:unknown):Data => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : {}
const records = (value:unknown):Data[] => Array.isArray(value) ? value.map(record) : []
const recordOf=record
const recordsOf=records
function decodeProvider(value:unknown):import("../../../../adapters/config/providerCredentials.js").Provider {
  const entry=record(value)
  return {...entry,name:String(entry.name||''),apiUrl:String(entry.apiUrl||''),model:String(entry.model||''),apiKey:String(entry.apiKey||''),...(typeof entry._consoleId==='string'?{_consoleId:entry._consoleId}:{})}
}
interface User {username:string;salt:string;hash:string;createdAt:string;updatedAt?:string}
interface IdentityDirectory {bots:{id:string;name:string}[];groups:{id:string;name:string}[]}
export interface ConsoleExtraPorts {
  style?: {
    overview(groups: unknown[]): Promise<unknown>
    blockWord(groupId: string, word: string): Promise<boolean> | boolean
    removeGlobalRule(kind: string, key: string): boolean
  }
  tokens?: { summary(): unknown; series(hours?: number): unknown; recent(limit?: number): unknown }
  simulation?: {
    overview(): Promise<unknown>
    describeGroup(groupId: string): Promise<unknown>
    setGroup(groupId: string, action: string): Promise<unknown>
    setInitialPrompt(groupId: string, text: string): Promise<unknown>
    setGroupBudget?(groupId: string, cap: number): Promise<string>
    setGroupTurnsCap?(groupId: string, cap: number): Promise<string>
    setReplyMode?(groupId: string, mode: 'atOnly' | 'auto' | 'active'): Promise<string>
    controlCharacter?(groupId: string, action: 'pause' | 'resume' | 'cancel-goal' | 'pause-goal' | 'resume-goal' | 'delete-memory', id?: string): Promise<string>
    controlActivity?(groupId: string, operation: CharacterActivityOperation, id?: string, payload?: Record<string, unknown>): Promise<string>
    listPersonProfiles?(): Promise<unknown>
    lifeOverview?(): Promise<unknown>
    getHealthAlerts?(): Promise<unknown>
    setLifeRhythm?(from: number, to: number): Promise<string>
    deletePersonProfile?(userId: string): Promise<boolean>
    deletePersonProfileField?(userId: string, field: string, value?: string): Promise<unknown>
    setDefaultBudget?(cny: number): Promise<string>
  }
  /** 托付数据（承诺账本+委托记忆）控制台页：透明化与被遗忘权，只读+删除，数据不出机 */
  trusteeship?: {
    overview(): Promise<{
      commitments: { id: string; groupId: string; agentId?: string; account?: PlatformAccountRef; creatorId: string; creatorName: string; intent: string; schedule: string; deliver: string; nextRunAt: number; expiryAt: number; status: string; lastResult: string; retryCount: number }[]
      failures: { id?: string; intent?: string; group_id?: string; reason?: string; at?: number }[]
      delegated: { groupId: string; scopeKey?: string; agentId?: string; account?: PlatformAccountRef; entries: { id: string; owner: string; ownerName: string; content: string; dueAt: number; status: string; createdAt: number }[] }[]
      config: { maxActivePerGroup: number; maxPerCreator: number; defaultExpiryDays: number; maxPerGroupDelegated: number; maxPerOwnerDelegated: number }
    }>
    cancelCommitment(id: string): Promise<boolean>
    deleteDelegated(groupId: string, id: string, scopeKey?: string): Promise<boolean>
    clearFailLog(): Promise<boolean>
  }
}
export function createConsoleServer({pluginRoot,buildTurnTraceReport,tokens,simulation,style,trusteeship}:{pluginRoot:string;buildTurnTraceReport:(records:Data[])=>unknown;tokens?:ConsoleExtraPorts["tokens"];simulation?:ConsoleExtraPorts["simulation"];style?:ConsoleExtraPorts["style"];trusteeship?:ConsoleExtraPorts["trusteeship"]}) {
const {classifyConfigKind,probeProvider,probeProviders}=createProviderProbe((url,init)=>fetch(url,init))
const PLUGIN_ROOT = path.resolve(process.env.CONSOLE_PLUGIN_ROOT || pluginRoot)
const FRONTEND_DIST = path.join(PLUGIN_ROOT, "console", "frontend", "dist")
const PORT = Number(process.env.CONSOLE_PORT || 8787)
const HOST = process.env.CONSOLE_HOST || "0.0.0.0"
const MESSAGE_YAML = path.join(PLUGIN_ROOT, "config", "message.yaml")
type SoupJob = { id:string; kind:string; running:boolean; total:number; added:number; failed:number; skipped:number; startedAt:number; finishedAt?:number; log:string[] }
let soupGenerationJob:SoupJob = { id: "", kind: "generate", running: false, total: 0, added: 0, failed: 0, skipped: 0, startedAt: 0, log: [] }
const soupStore = () => {
  const settings = readTurtleSoupConfig(PLUGIN_ROOT)
  return { settings, store: new TurtleSoupStore({ cwd: PLUGIN_ROOT, baseDir: settings.baseDir }) }
}
const soupError = (message:string, status=400) => Object.assign(new Error(message), { status })
const soupReason = (body:Data) => String(body.reason || "").trim().slice(0, 1000)
const soupTransition = (puzzle:TurtleSoupPuzzle, status:TurtleSoupPuzzleStatus, reason:string, actor:string):TurtleSoupPuzzle => ({
  ...puzzle, status,
  statusHistory: [...(puzzle.statusHistory || []), {from: puzzle.status, to: status, reason, actor, at: Date.now(), contentHash: puzzleContentHash(puzzle)}]
})
const configRepository = createConfigRepository({ file: MESSAGE_YAML })

// ---------- 令牌(并存:供 curl/脚本自动化与 img 直链) ----------
function loadOrCreateToken() {
  const file = path.join(PLUGIN_ROOT, "config", "console.json")
  try {
    const parsed = record(JSON.parse(fs.readFileSync(file, "utf8")))
    if (typeof parsed.token === "string" && parsed.token.length >= 8) return parsed.token
  } catch {}
  const token = crypto.randomBytes(12).toString("hex")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ token, createdAt: new Date().toISOString() }, null, 2))
  return token
}
const TOKEN = loadOrCreateToken()

// ---------- 账密登录 ----------
const USERS_FILE = path.join(PLUGIN_ROOT, "config", "console-users.json")
const SESSION_COOKIE = "shiloh_console_sid"
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000
const LOGIN_MAX_FAILS = 5
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_LOCK_MS = 10 * 60 * 1000
const sessions = new Map<string,{username:string;expiresAt:number}>() // sid -> { username, expiresAt }
const loginAttempts = new Map<string,{count:number;firstAt:number;lockedUntil:number}>() // username -> { count, firstAt, lockedUntil }

function loadUserStore():{users:User[]} {
  try {
    const parsed = record(JSON.parse(fs.readFileSync(USERS_FILE, "utf8")))
    return {users:records(parsed.users).filter(item=>typeof item.username==='string'&&typeof item.salt==='string'&&typeof item.hash==='string').map(item=>({username:String(item.username),salt:String(item.salt),hash:String(item.hash),createdAt:String(item.createdAt||'')}))}
  } catch {}
  return { users: [] }
}

function saveUserStore(store:{users:User[]}) {
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true })
  fs.writeFileSync(USERS_FILE, JSON.stringify(store, null, 2))
}

function scryptHash(password:string, salt:string) {
  return new Promise<string>((resolve, reject) => {
    crypto.scrypt(String(password), String(salt), 64, (error, derived) =>
      error ? reject(error) : resolve(derived.toString("hex")))
  })
}

async function passwordMatches(user:User, password:string) {
  const expected = Buffer.from(String(user.hash || ""), "hex")
  if (!expected.length) return false
  const actual = Buffer.from(await scryptHash(String(password), user.salt), "hex")
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected)
}

function parseCookies(header = "") {
  const out:Record<string,string> = {}
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=")
    if (idx > 0) {
      try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()) }
      catch { /* Ignore a malformed cookie without rejecting the entire request. */ }
    }
  }
  return out
}

function sessionUser(req:http.IncomingMessage) {
  const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE]
  const session = sid && sessions.get(sid)
  if (session && session.expiresAt > Date.now()) {
    session.expiresAt = Date.now() + SESSION_TTL_MS // 滑动续期
    return { username: session.username, via: "session" }
  }
  return null
}

function loginRateState(username:string) {
  const now = Date.now()
  const state = loginAttempts.get(username) || { count: 0, firstAt: now, lockedUntil: 0 }
  if (now - state.firstAt > LOGIN_WINDOW_MS) { state.count = 0; state.firstAt = now }
  return state
}

async function authenticateLogin(username:string, password:string) {
  const state = loginRateState(username)
  if (state.lockedUntil > Date.now()) {
    const waitMin = Math.ceil((state.lockedUntil - Date.now()) / 60000)
    throw Object.assign(new Error(`尝试次数过多，请 ${waitMin} 分钟后再试`), { status: 429 })
  }
  const store = loadUserStore()
  const user = store.users.find(item => item.username === username)
  const ok = user ? await passwordMatches(user, password) : false
  if (!ok || !user) {
    state.count++
    if (state.count >= LOGIN_MAX_FAILS) {
      state.lockedUntil = Date.now() + LOGIN_LOCK_MS
      state.count = 0
      state.firstAt = Date.now()
    }
    loginAttempts.set(username, state)
    throw Object.assign(new Error(user ? "密码错误" : "用户名或密码错误"), { status: 401 })
  }
  loginAttempts.delete(username)
  return user
}

function issueSession(res:http.ServerResponse, username:string) {
  const sid = crypto.randomBytes(24).toString("hex")
  sessions.set(sid, { username, expiresAt: Date.now() + SESSION_TTL_MS })
  res.setHeader("set-cookie",
    `${SESSION_COOKIE}=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`)
  return sid
}

// ---------- 工具 ----------
const run = (cmd:string, args:string[], timeoutMs = 12000) => new Promise<{error:Error|null;stdout:string}>(resolve => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve({ error, stdout: String(stdout || "") }))
})
// 二进制版 stdout(如容器里的二维码 png)
const runRaw = (cmd:string, args:string[], timeoutMs = 15000) => new Promise<{error:Error|null;stdout:Buffer}>(resolve => {
  execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" }, (error, stdout) =>
    resolve({ error, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0) }))
})

function dayKey(offsetDays = 0) {
  const d = new Date(Date.now() - offsetDays * 86400000)
  const pad = (n:number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
}

// ---------- 数据采集 ----------
const exitIpCache = new Map<string,{ip:string;at:number}>() // sidecarName -> { ip, at }
async function sidecarExitIp(sidecar:string) {
  const cached = exitIpCache.get(sidecar)
  if (cached && Date.now() - cached.at < 60000) return cached.ip
  const pid = await run("docker", ["inspect", "-f", "{{.State.Pid}}", sidecar])
  if (pid.error || !Number(pid.stdout.trim())) return null
  const curl = await run("nsenter", ["-t", pid.stdout.trim(), "-n", "curl", "-s", "-m", "6", "http://ifconfig.me"], 15000)
  const ip = curl.error ? null : curl.stdout.trim()
  if (ip) exitIpCache.set(sidecar, { ip, at: Date.now() })
  return ip
}

// napcat 登录态判定:按时间顺序找最后一条命中的日志特征(特征格式取自真实生产日志)
const LOGIN_LOG_TAIL = 400
const LOGIN_MARKERS = [
  { re: /请扫描下面的二维码|二维码已保存到|二维码解码URL/, state: "待扫码" },
  { re: /KickedOffLine|登录已失效|账号已离线|下线通知/, state: "掉线" },
  { re: /\[Login\]\s*Login Error/i, state: "掉线" },
  { re: /快速登录|扫码登录成功|登录成功|反向WebSocket.*已(启动|连接)|WebSocket Client.*连接(成功|建立)|发送 ->|接收 <-|收到 <-/, state: "已登录" }
]
function parseLoginState(logText = "") {
  const lines = String(logText || "").split("\n")
  let matched = null
  for (const line of lines) {
    for (const marker of LOGIN_MARKERS) {
      if (marker.re.test(line)) { matched = marker.state; break }
    }
  }
  return matched || "未知"
}

async function loginStateOf(container:string, running:boolean) {
  if (!running) return "掉线"
  const logs = await run("docker", ["logs", "--tail", String(LOGIN_LOG_TAIL), container], 15000)
  if (logs.error) return "未知"
  return parseLoginState(logs.stdout)
}

// ---------- 设备指纹持久化(NapCat 的 QQ 数据目录 = 设备身份载体) ----------
// 容器重建若丢失 /opt/napcat-<qq>/qq 挂载,QQ 会生成全新设备身份——指纹频繁漂移是
// 高危风控信号。这里对目录结构做哈希并跨周期追踪,变化即标记。
const FINGERPRINT_FILE = path.join(PLUGIN_ROOT, "config", "device-fingerprints.json")

function fingerprintOfDir(dir = "") {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .map(entry => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
      .sort()
    if (!entries.length) return ""
    const hash = crypto.createHash("sha1")
    hash.update(entries.join("\n"))
    return hash.digest("hex").slice(0, 16)
  } catch {
    return ""
  }
}

function loadFingerprintStore() {
  try { return record(JSON.parse(fs.readFileSync(FINGERPRINT_FILE, "utf8"))) } catch { return {} }
}

function trackDeviceFingerprint(account = "") {
  if (!account) return null
  const dir = path.join(NAPCAT_BASE, `napcat-${account}`, "qq")
  const hash = fingerprintOfDir(dir)
  if (!hash) return null
  const store = loadFingerprintStore()
  const prev = store[account] ? record(store[account]) : null
  const nowIso = new Date().toISOString()
  if (prev && prev.hash === hash) {
    store[account] = { ...prev, lastSeen: nowIso }
  } else if (prev) {
    store[account] = { hash, firstSeen: prev.firstSeen, lastSeen: nowIso, changes: (Number(prev.changes) || 0) + 1 }
    console.error(`[指纹] 账号 ${account} 设备指纹变化: ${prev.hash} -> ${hash}`)
  } else {
    store[account] = { hash, firstSeen: nowIso, lastSeen: nowIso, changes: 0 }
  }
  try {
    fs.mkdirSync(path.dirname(FINGERPRINT_FILE), { recursive: true })
    fs.writeFileSync(FINGERPRINT_FILE, JSON.stringify(store, null, 2))
  } catch {}
  const tracked = record(store[account])
  return { stable: tracked.changes === 0, changes: tracked.changes, firstSeen: tracked.firstSeen }
}

async function collectAccounts() {
  const list = await run("docker", ["ps", "-a", "--filter", "name=napcat", "--format", "{{.Names}}"])
  if (list.error) return []
  const names = list.stdout.split("\n").map(s => s.trim()).filter(Boolean)
  if (!names.length) return []
  // 逐容器并行采集;内存走 cgroup 直读(见 containerMemoryFromCgroup),不再调用 docker stats
  const accounts = await Promise.all(names.map(async name => {
    const info = await run("docker", ["inspect", "-f",
      "{{.Id}}|{{.State.Status}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{range $k, $v := .NetworkSettings.Ports}}{{$k}}->{{(index $v 0).HostPort}} {{end}}|{{range .Config.Env}}{{.}} {{end}}", name])
    if (info.error) return null
    const [containerId, status, running, networkMode, portMaps, env] = info.stdout.trim().split("|")
    const account = (env || "").split(" ").find(item => item.startsWith("ACCOUNT="))?.slice(8) || ""
    const sidecarRef = networkMode?.startsWith("container:") ? networkMode.slice("container:".length) : ""
    // 端口映射挂在 sidecar(网络的 owner)身上,napcat 只共享命名空间
    let webuiPort = [...(portMaps || "").matchAll(/6099\/tcp->(\d+)/g)][0]?.[1]
    let sidecarName = sidecarRef
    if (sidecarRef) {
      const sidecarInfo = await run("docker", ["inspect", "-f",
        "{{.Name}}|{{range $k, $v := .NetworkSettings.Ports}}{{$k}}->{{(index $v 0).HostPort}} {{end}}", sidecarRef])
      if (!sidecarInfo.error) {
        const [sname, sports] = sidecarInfo.stdout.trim().split("|")
        sidecarName = (sname || "").replace(/^\//, "") || sidecarRef
        if (!webuiPort) webuiPort = [...(sports || "").matchAll(/6099\/tcp->(\d+)/g)][0]?.[1]
      }
    }
    const exitIp = sidecarRef ? await sidecarExitIp(sidecarRef) : "host-network(未隔离)"
    const runningBool = running === "true"
    const loginState = await loginStateOf(name, runningBool)
    return {
      container: name,
      containerId,
      account,
      status: status || "unknown",
      running: runningBool,
      sidecar: sidecarName || null,
      exitIp,
      loginState,
      qrAvailable: runningBool && loginState === "待扫码",
      webuiPort,
      webui: null
    }
  }))
  const [ip, directory] = await Promise.all([publicIp(), collectIdentityDirectory()])
  const botNames = new Map(directory.bots.map(bot => [bot.id, bot.name]))
  return accounts.filter(item=>item!==null).map(item=>{
    const {containerId,webuiPort,...account}=item
    return {...account,nickname:botNames.get(item.account)||'',memory:containerMemoryFromCgroup(containerId,item.running),webui:webuiPort?`http://${ip}:${webuiPort}`:null,fingerprint:item.account?trackDeviceFingerprint(item.account):null}
  })
}

// docker stats --no-stream 要秒级采样;内存直接读 cgroup v2 文件,瞬时完成
function containerMemoryFromCgroup(containerId = "", running = false) {
  if (!running || !containerId) return ""
  const scope = `/sys/fs/cgroup/system.slice/docker-${containerId}.scope`
  try {
    const current = Number(fs.readFileSync(`${scope}/memory.current`, "utf8").trim())
    if (!Number.isFinite(current)) return ""
    const format = (bytes:number) => bytes >= 1024 ** 3
      ? `${(bytes / 1024 ** 3).toFixed(2)}GiB`
      : `${(bytes / 1024 ** 2).toFixed(0)}MiB`
    const maxRaw = fs.readFileSync(`${scope}/memory.max`, "utf8").trim()
    if (maxRaw !== "max" && Number(maxRaw) > 0) return `${format(current)} / ${format(Number(maxRaw))}`
    return format(current)
  } catch {
    return ""
  }
}

// 后台保温:每 45 秒预热出口IP缓存,用户请求不再等 nsenter curl(最多6秒)
function prefetchExitIps() {
  setTimeout(async () => {
    try {
      const list = await run("docker", ["ps", "--filter", "name=napcat", "--format", "{{.Names}}"])
      for (const name of list.stdout.split("\n").map(s => s.trim()).filter(Boolean)) {
        const info = await run("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}}", name])
        const ref = (String(info.stdout || "").trim().match(/^container:(.+)$/) || [])[1]
        if (ref) await sidecarExitIp(ref)
      }
    } catch {}
    prefetchExitIps()
  }, 45000)
}
prefetchExitIps()

let publicIpCache:string|null = null
async function publicIp() {
  if (publicIpCache) return publicIpCache
  const res = await run("curl", ["-s", "-m", "6", "http://ifconfig.me"])
  publicIpCache = res.error ? "127.0.0.1" : res.stdout.trim()
  return publicIpCache
}

function collectSentinel() {
  const statusFile = "/var/lib/bot-sentinel/status.txt"
  const logFile = "/var/log/bot-sentinel.log"
  let status = ""
  try { status = fs.readFileSync(statusFile, "utf8").trim() } catch { status = "(哨兵状态不可读)" }
  let alerts:string[] = []
  try {
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean)
    alerts = lines.slice(-8)
  } catch {}
  return { status, alerts }
}

async function collectStats(redis:MiniRedis) {
  if (!redis) return null
  let total = { recv: 0, send: 0, fail: 0 }
  const perDay = []
  for (let offset = 6; offset >= 0; offset--) {
    const key = `shiloh:stats:d:${dayKey(offset)}`
    const hash = await redis.hgetall(key).catch(() => ({}))
    let recv = 0, send = 0, fail = 0
    for (const [field, count] of Object.entries(hash)) {
      const value = Number(count) || 0
      if (field.startsWith("recv:") && !field.includes(":g:")) recv += value
      else if (field.startsWith("send:") && !field.includes(":ch:") && !field.includes(":g:")) send += value
      else if (field.startsWith("fail:") && field.split(":").length === 2) fail += value
    }
    perDay.push({ day: dayKey(offset), recv, send, fail })
    total.recv += recv
    total.send += send
    total.fail += fail
  }
  const today = await redis.hgetall(`shiloh:stats:d:${dayKey(0)}`).catch(() => ({}))
  const todayGroups:Record<string,{recv:number;send:number}> = {}
  for (const [field, count] of Object.entries(today)) {
    const groupMatch = field.match(/:g:(\d+)$/)
    if (groupMatch?.[1]) {
      const group = todayGroups[groupMatch[1]] ||= { recv: 0, send: 0 }
      if (field.startsWith("recv:")) group.recv += Number(count) || 0
      if (field.startsWith("send:")) group.send += Number(count) || 0
    }
  }
  return { week: perDay, total, todayGroups }
}

async function buildOverview() {
  const [accounts, stats, sentinel] = await Promise.all([
    collectAccounts(),
    (async () => {
      try {
        const redis = await new MiniRedis().connect()
        const stats = await collectStats(redis)
        redis.socket?.end()
        return stats
      } catch { return null }
    })(),
    Promise.resolve(collectSentinel())
  ])
  return { at: new Date().toISOString(), accounts, stats, sentinel }
}

// ---------- 实体 API:机器人详情 / 群聊 / 原生运行观测 ----------
async function collectBotStats(qq = "") {
  try {
    const redis = await new MiniRedis().connect()
    const hash = await redis.hgetall(`shiloh:stats:d:${dayKey(0)}`).catch(() => ({}))
    redis.socket?.end()
    const today = { recv: 0, send: 0, fail: 0 }
    const failCodes:Record<string,number> = {}
    for (const [field, count] of Object.entries(hash || {})) {
      const parts = String(field).split(":")
      if (parts[1] !== String(qq)) continue
      const value = Number(count) || 0
      if (parts[0] === "recv" && parts.length === 2) today.recv += value
      else if (parts[0] === "send" && parts.length === 2) today.send += value
      else if (parts[0] === "fail" && parts.length === 2) today.fail += value
      else if (parts[0] === "fail" && parts.length > 2) failCodes[parts.slice(2).join(":")] = value
    }
    return { today, failCodes }
  } catch {
    return { today: { recv: 0, send: 0, fail: 0 }, failCodes: {} }
  }
}

async function collectGroups() {
  const settings = loadPluginSettings()
  const allowed = (Array.isArray(settings.allowedGroups) ? settings.allowedGroups : []).map(String)
  const groups = new Map<string,{id:string;whitelisted:boolean;today:{recv:number;send:number};bots:Set<string>}>()
  const ensure = (id:string) => {
    let entry = groups.get(id)
    if (!entry) {
      entry = { id, whitelisted: allowed.includes(id), today: { recv: 0, send: 0 }, bots: new Set<string>() }
      groups.set(id, entry)
    }
    return entry
  }
  for (const id of allowed) ensure(id)
  for (const id of configuredGroupAdminIds(settings)) ensure(id)
  // 直接读今日 hash,拿到"每号×每群"的活跃拆分
  try {
    const redis = await new MiniRedis().connect()
    const hash = await redis.hgetall(`shiloh:stats:d:${dayKey(0)}`).catch(() => ({}))
    redis.socket?.end()
    for (const [field, count] of Object.entries(hash || {})) {
      const match = field.match(/^(recv|send):([^:]+):g:(\d+)$/)
      if (!match?.[2] || !match[3] || (match[1] !== "recv" && match[1] !== "send")) continue
      const [, kind, botId, groupId] = match
      const entry = ensure(groupId)
      entry.today[kind as "recv"|"send"] += Number(count) || 0
      entry.bots.add(botId)
    }
  } catch {}
  const directory = await collectIdentityDirectory()
  const names = new Map(directory.groups.map(group => [group.id, group.name]))
  return {
    groups: [...groups.values()]
      .map(entry => ({ ...entry, name: names.get(entry.id) || "", bots: [...entry.bots], groupAdmin: groupAdminStatus(settings, entry.id) }))
      .sort((a, b) => (b.today.recv + b.today.send) - (a.today.recv + a.today.send))
  }
}

function readRecentTraceRecords(days = 2) {
  const dir = resolveTurnTraceArchiveDir(path.join(PLUGIN_ROOT, "data", "turn_trace"))
  if (!fs.existsSync(dir)) return []
  const wanted = new Set()
  for (let i = 0; i < days; i++) {
    const d = new Date(Date.now() - i * 86400000)
    const pad = (v:number) => String(v).padStart(2, "0")
    wanted.add(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`)
  }
  const records:Data[] = []
  for (const file of fs.readdirSync(dir).sort().reverse()) {
    if (!wanted.has(file.replace(/\.ndjson$/, ""))) continue
    try {
      for (const line of fs.readFileSync(path.join(dir, file), "utf8").split("\n")) {
        if (line.trim()) { try { records.push(record(JSON.parse(line))) } catch {} }
      }
    } catch {}
  }
  return records
}

function collectObserveSummary() {
  const records = readRecentTraceRecords(2)
  const buckets = new Map<string,{turns:number;failures:number}>()
  for (const record of records) {
    if (!record?.turnId) continue
    const hour = String(record.at || "").slice(0, 13)
    const entry = buckets.get(hour) || { turns: 0, failures: 0 }
    entry.turns += 1
    if (recordsOf(record.failures).length) entry.failures += 1
    buckets.set(hour, entry)
  }
  const recent = records
    .filter(record => record?.turnId)
    .slice(-20)
    .reverse()
    .map(record => ({
      at: String(record.at || "").slice(11, 19),
      group: String(record.groupId || ""),
      trigger: recordOf(record.trigger).mode || "-",
      tools: recordsOf(record.tools).map(tool => `${tool.name}${tool.ok === false ? "✗" : ""}`).join(",") || "-",
      outbound: record.outbound || 0,
      totalMs: record.totalMs || 0,
      failures: recordsOf(record.failures).slice(0, 3).map(f => f?.stage).filter(Boolean)
    }))
  return {
    report: buildTurnTraceReport(records),
    hours: [...buckets.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-24).map(([hour, v]) => ({ hour, ...v })),
    recent
  }
}

// ---------- 账号托管操作(P3) ----------
const CONTAINER_ACTIONS = new Set(["start", "stop", "restart"])
const CONTAINER_NAME_RE = /^[\w][\w.-]*$/
let activeAccountOps = 0

async function listNapcatContainers() {
  const list = await run("docker", ["ps", "-a", "--filter", "name=napcat", "--format", "{{.Names}}"])
  if (list.error) return []
  return list.stdout.split("\n").map(s => s.trim()).filter(Boolean)
}

async function handleAccountAction(payload:Data = {}) {
  const action = String(payload.action || "").trim()
  if (!CONTAINER_ACTIONS.has(action)) throw new Error(`不支持的操作: ${action || "(空)"}(可用 start/stop/restart)`)
  const requested = (Array.isArray(payload.containers) ? payload.containers : [payload.containers])
    .map(name => String(name || "").trim())
    .filter(Boolean)
  if (!requested.length) throw new Error("没有指定容器")
  if (requested.length > 10) throw new Error("单次最多操作 10 个容器")
  for (const name of requested) {
    if (!CONTAINER_NAME_RE.test(name) || !name.includes("napcat")) {
      throw new Error(`容器名不合法: ${name}(只允许操作 napcat 账号容器)`)
    }
  }
  const known = new Set(await listNapcatContainers())
  const unknown = requested.filter(name => !known.has(name))
  if (unknown.length) throw new Error(`未发现的容器: ${unknown.join(", ")}`)

  if (activeAccountOps > 0) throw new Error("已有账号操作在进行中，请稍候")
  activeAccountOps++
  try {
    const results = []
    for (const name of requested) {
      const note = []
      // 网络依赖:napcat 共享 mihomo sidecar 的网络命名空间,
      // 启动前必须先拉起 sidecar,否则 docker start 报 cannot join network of a non running container
      let sidecarId = ""
      if (action === "start" || action === "restart") {
        const netInfo = await run("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}}", name])
        sidecarId = (String(netInfo.stdout || "").trim().match(/^container:(.+)$/) || [])[1] || ""
        if (sidecarId) {
          const sidecarState = await run("docker", ["inspect", "-f", "{{.State.Running}}", sidecarId])
          if (String(sidecarState.stdout || "").trim() !== "true") {
            const boot = await run("docker", ["start", sidecarId], 60000)
            if (boot.error) {
              results.push({ container: name, ok: false, error: `出口 sidecar 启动失败: ${String(boot.error.message || boot.error).slice(0, 160)}` })
              continue
            }
            note.push("已先启动出口 sidecar")
          }
        }
      }
      const outcome = await run("docker", [action, name], 60000)
      // 停止时把 sidecar 一并停掉,回到"停机备号 0 内存"形态
      if (!outcome.error && action === "stop" && sidecarId === "") {
        const netInfo = await run("docker", ["inspect", "-f", "{{.HostConfig.NetworkMode}}", name])
        const stopId = (String(netInfo.stdout || "").trim().match(/^container:(.+)$/) || [])[1] || ""
        if (stopId) {
          await run("docker", ["stop", stopId], 60000)
          note.push("出口 sidecar 已一并停止")
        }
      }
      results.push({
        container: name,
        ok: !outcome.error,
        error: outcome.error ? String(outcome.error.message || outcome.error).slice(0, 200) : "",
        note: note.join(";")
      })
    }
    return { ok: results.every(item => item.ok), action, results }
  } finally {
    activeAccountOps--
  }
}


// ---------- 添加账号(封装 /opt/napcat-exit/add-account.sh 开通停机备号) ----------
// 依据现有编排自动分配:子网取 172.28.N 最小未用序号,端口取 mihomo-* 已占 6099 映射之外的最小值
async function nextSubnetAndPort() {
  const usedSubnets = new Set()
  const nets = await run("docker", ["network", "ls", "--format", "{{.Name}}"])
  for (const name of nets.stdout.split("\n").map(s => s.trim()).filter(n => n.startsWith("napcat-net-"))) {
    const detail = await run("docker", ["network", "inspect", name, "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"])
    const match = detail.stdout.match(/172\.28\.(\d+)\./)
    if (match) usedSubnets.add(Number(match[1]))
  }
  let subnet = 1
  while (usedSubnets.has(subnet) && subnet <= 250) subnet++

  const usedPorts = new Set()
  const sidecars = await run("docker", ["ps", "-a", "--filter", "name=mihomo", "--format", "{{.Names}}"])
  for (const name of sidecars.stdout.split("\n").map(s => s.trim()).filter(Boolean)) {
    const detail = await run("docker", ["inspect", "-f",
      "{{range $k, $v := .NetworkSettings.Ports}}{{$k}}->{{(index $v 0).HostPort}} {{end}}", name])
    for (const m of detail.stdout.matchAll(/6099\/tcp->(\d+)/g)) usedPorts.add(Number(m[1]))
  }
  let port = 6100
  while (usedPorts.has(port) && port < 65500) port++
  return { subnet, port }
}


// 开号后预配 onebot11 反向 ws:抄主号的 token 与参数,url 按本账号子网生成,
// 免去登录后手工编辑 onebot11_<qq>.json 的步骤
const NAPCAT_BASE = process.env.CONSOLE_NAPCAT_BASE || "/opt"

function findMainOnebotTemplate() {
  let bases = []
  try {
    bases = fs.readdirSync(NAPCAT_BASE).filter(n => n.startsWith("napcat")).map(n => path.join(NAPCAT_BASE, n, "config"))
  } catch { return null }
  for (const dir of bases) {
    try {
      for (const name of fs.readdirSync(dir).sort()) {
        if (!/^onebot11_.*\.json$/.test(name)) continue
        const parsed = record(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")))
        const client = records(record(parsed.network).websocketClients)[0]
        if (client?.token) return client
      }
    } catch {}
  }
  return null
}

function writeOnebotConfig(qq:string, subnet:number) {
  const dir = path.join(NAPCAT_BASE, `napcat-${qq}`, "config")
  fs.mkdirSync(dir, { recursive: true })
  const url = `ws://172.28.${subnet}.1:2536/OneBotv11`
  const template = findMainOnebotTemplate()
  const client = template
    ? { ...template, enable: true, name: `napcat-${qq}`, url }
    : { enable: true, name: `napcat-${qq}`, url, reportSelfMessage: false, messagePostFormat: "array", token: "", debug: false, heartInterval: 30000, reconnectInterval: 30000, verifyCertificate: true }
  const config = { network: { httpServers: [], httpSseServers: [], httpClients: [], websocketServers: [], websocketClients: [client] }, musicSignUrl: "" }
  fs.writeFileSync(path.join(dir, `onebot11_${qq}.json`), JSON.stringify(config, null, 2))
  return url
}

async function handleAddAccount(payload:Data = {}) {
  const qq = String(payload.qq || "").trim()
  if (!/^([1-9]\d{4,11})$/.test(qq)) throw new Error("QQ 号格式不正确(5-12位数字)")
  let port = Number(payload.port)
  let subnet = Number(payload.subnet)
  if (port && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new Error("WebUI 端口需在 1024-65535")
  if (subnet && !(Number.isInteger(subnet) && subnet >= 1 && subnet <= 250)) throw new Error("子网序号需在 1-250")
  const known = new Set(await listNapcatContainers())
  if (known.has(`napcat-${qq}`)) throw new Error(`账号 ${qq} 的容器已存在`)
  if (!port || !subnet) {
    const auto = await nextSubnetAndPort()
    port = port || auto.port
    subnet = subnet || auto.subnet
  }
  const script = process.env.CONSOLE_ADD_ACCOUNT_SH || "/opt/napcat-exit/add-account.sh"
  if (!fs.existsSync(script)) throw new Error(`开通脚本不存在: ${script}`)
  const outcome = await run("bash", [script, qq, String(port), String(subnet)], 90000)
  if (outcome.error) {
    throw new Error(`开通失败: ${String(outcome.error.message || outcome.error).slice(0, 300)}`)
  }
  let wsUrl = ""
  try { wsUrl = writeOnebotConfig(qq, subnet) } catch {}
  return {
    ok: true,
    qq,
    port,
    subnet,
    wsUrl,
    output: String(outcome.stdout || "").trim(),
    hint: `已创建停机备号(0内存,反向ws已预配${wsUrl ? ":" + wsUrl : ""})。下一步:点「启动」,卡片出二维码扫码登录即可入列。`
  }
}

// 容器内的扫码二维码(napcat 每次签发会写 /app/napcat/cache/qrcode.png,约2分钟一换)
async function readContainerQrcode(container:string) {
  if (!CONTAINER_NAME_RE.test(container) || !container.includes("napcat")) return null
  const outcome = await runRaw("docker", ["exec", container, "cat", "/app/napcat/cache/qrcode.png"])
  if (outcome.error || outcome.stdout.length < 16) return null
  if (!(outcome.stdout[0] === 0x89 && outcome.stdout[1] === 0x50 && outcome.stdout[2] === 0x4e)) return null
  return outcome.stdout
}

// ---------- 生图工作台(文生图/图生图) ----------
// 渠道解析与 fallback 语义完全复用 utils/imageGenerationFallback.js,请求构造对齐
// BananaTool(grok-imagine 走 quality 载荷、edits 走 multipart、b64_json 不支持时退回默认格式)。
const DRAW_DIR = process.env.CONSOLE_DRAW_DIR || "/var/lib/shiloh-console/draw"
const DRAW_HISTORY_KEEP = 100
const DRAW_HISTORY_LIST = 24
const MAX_CONCURRENT_IMAGE_JOBS = 2
const MAX_IMAGE_BODY_BYTES = 60 * 1024 * 1024
const IMAGE_FILE_RE = /^[\w][\w.-]*\.(?:png|jpe?g|webp|gif)$/i
const EXT_BY_MIME:Record<string,string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }
const MIME_BY_EXT:Record<string,string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" }
let activeImageJobs = 0
const imageJobSignals = new Set<AbortController & {owner:string}>() // 每个进行中生图任务的外部取消信号

function loadPluginSettings() {
  return configRepository.read().settings
}

function describeImageProvider(value:unknown, index = 0) {
  const config=record(value)
  let host = ""
  try { host = new URL(String(config.apiUrl||"")).host } catch {}
  return {
    label: describeImageGenerationConfig(config, index),
    model: config.model || "",
    host,
    size: config.size || "(渠道默认)",
    priority: config.priority ?? null
  }
}

function imageProviderOverview() {
  const settings = loadPluginSettings()
  return {
    generation: resolveImageGenerationConfigs(settings).map(describeImageProvider),
    edit: resolveImageEditConfigs(settings).map(describeImageProvider)
  }
}

const materializeImageResult = createImageResource()
const imageService = createImageService({
  fetch: (url, init) => fetch(url, init),
  loadReference: async (value, signal) => {
    if (/^data:image\//.test(value)) return value
    const { buffer, mime } = await materializeImageResult(value, signal)
    return `data:${mime};base64,${buffer.toString("base64")}`
  },
  encodeMultipart: async (fields, files) => {
    const form = new FormData()
    for (const [key, value] of Object.entries(fields)) form.append(key, value)
    for (const file of files) form.append("image", new Blob([Uint8Array.from(file.data)], { type: file.mimeType }), file.filename)
    const encoded=await serializeMultipartFormData(form)
    return {...encoded,body:Uint8Array.from(encoded.body)}
  },
  resolveImage: async (image, signal) => (await materializeImageResult(image, signal)).buffer,
  metadata: async bytes => {
    const dimensions = readImageDimensions(Buffer.from(bytes))
    if (!dimensions) throw new Error("上游返回的图片无效")
    return dimensions
  }
})

function saveDrawResult(buffer:Uint8Array, mime:string, provider:string, seq = 0, stamp = new Date().toISOString().replace(/[:.]/g, "-")) {
  fs.mkdirSync(DRAW_DIR, { recursive: true })
  const ext = EXT_BY_MIME[mime] || "png"
  const safeProvider = String(provider || "unknown").replace(/[^\w.-]+/g, "_").slice(0, 40) || "unknown"
  const file = `${stamp}_${safeProvider}${seq > 0 ? `_${seq + 1}` : ""}.${ext}`
  fs.writeFileSync(path.join(DRAW_DIR, file), buffer)
  try {
    const entries = fs.readdirSync(DRAW_DIR)
    const images = entries.filter(name => IMAGE_FILE_RE.test(name)).sort()
    for (const stale of images.slice(0, Math.max(0, images.length - DRAW_HISTORY_KEEP))) {
      fs.unlinkSync(path.join(DRAW_DIR, stale))
      fs.rmSync(path.join(DRAW_DIR, `${stale}.json`), { force: true })
    }
    // 清理没有对应图片的孤儿元数据
    for (const name of entries.filter(n => n.endsWith(".json"))) {
      const base = name.replace(/\.json$/, "")
      if (!images.includes(base)) fs.rmSync(path.join(DRAW_DIR, name), { force: true })
    }
  } catch {}
  return file
}

// 每张成图旁写一份元数据 sidecar(<file>.json),历史详情/一键重生成依赖它
function saveDrawMeta(file:string, meta:unknown) {
  try {
    fs.writeFileSync(path.join(DRAW_DIR, `${file}.json`), JSON.stringify(meta))
  } catch {}
}

function readDrawMeta(file:string) {
  try {
    return record(JSON.parse(fs.readFileSync(path.join(DRAW_DIR, `${file}.json`), "utf8")))
  } catch { return null }
}

// 旧版成图没有 batch 字段,按"完全相同的生成参数 + 落盘时间相邻"兜底归为一批
const LEGACY_BATCH_WINDOW_MS = 30_000

function listDrawHistory() {
  try {
    const entries = fs.readdirSync(DRAW_DIR)
      .filter(name => IMAGE_FILE_RE.test(name))
      .sort()
      .reverse()
      .map(name => {
        const stat = fs.statSync(path.join(DRAW_DIR, name))
        return { file: name, bytes: stat.size, atMs: stat.mtimeMs, meta: readDrawMeta(name) }
      })
    const batches:any[] = []
    const byBatchId = new Map<string, any>()
    for (const entry of entries) {
      const meta = entry.meta || {}
      const image = { file: entry.file, bytes: entry.bytes, at: entry.atMs }
      const batchId = String(meta.batch || "")
      if (batchId) {
        const existing = byBatchId.get(batchId)
        if (existing) existing.images.push(image)
        else {
          const batch = { id: batchId, meta, images: [image] }
          byBatchId.set(batchId, batch)
          batches.push(batch)
        }
        continue
      }
      // 旧数据兜底:与最近一批参数完全一致且时间相邻就并入,否则另起一批(新格式批没有 legacySignature,不会被并入)
      const signature = [meta.mode, meta.prompt, meta.provider, meta.aspectRatio, meta.size, meta.quality, meta.n].join("|")
      const latest = batches[batches.length - 1]
      if (
        latest && latest.legacySignature === signature &&
        latest.newestAtMs - entry.atMs <= LEGACY_BATCH_WINDOW_MS
      ) {
        latest.images.push(image)
        continue
      }
      batches.push({
        id: `legacy:${entry.file}`,
        meta,
        images: [image],
        legacySignature: signature,
        newestAtMs: entry.atMs
      })
    }
    return batches.slice(0, DRAW_HISTORY_LIST).map(batch => ({
      id: batch.id,
      at: String(batch.meta.at || "") || new Date(Math.max(...batch.images.map((image:any) => image.at))).toISOString(),
      mode: batch.meta.mode || "",
      prompt: String(batch.meta.prompt || ""),
      provider: String(batch.meta.provider || ""),
      aspectRatio: batch.meta.aspectRatio || "",
      size: batch.meta.size || "",
      quality: batch.meta.quality || "",
      n: Number(batch.meta.n) || batch.images.length,
      format: batch.meta.format || "",
      count: batch.images.length,
      // 批内按文件名升序 = 生成顺序(第 1 张在前)
      images: [...batch.images].sort((a:any, b:any) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    }))
  } catch { return [] }
}

async function handleImageDraw(payload:Data = {}, mode:"generate"|"edit", owner = "token") {
  const prompt = String(payload.prompt || "").trim()
  if (!prompt) throw new Error("提示词不能为空")
  // 下拉/历史里带的是展示名,形如 krill-image-2(gpt-image-2);匹配渠道用其主体名
  const provider = String(payload.provider || "").trim().replace(/\s*\([^)]*\)\s*$/, "")
  const aspectRatio = String(payload.aspectRatio || "").trim()
  const customSize = normalizeCustomSize(payload.size)
  const quality = normalizeQuality(payload.quality)
  const count = Math.min(4, Math.max(1, Math.floor(Number(payload.n)) || 1))
  const images = (Array.isArray(payload.images) ? payload.images : [payload.images])
    .map(item => String(item || "").trim())
    .filter(Boolean)
  if (mode === "edit" && !images.length) throw new Error("图生图需要至少上传一张参考图片")
  if (images.length > 4) throw new Error("参考图片最多 4 张")

  const settings = loadPluginSettings()
  let configs = mode === "edit" ? resolveImageEditConfigs(settings) : resolveImageGenerationConfigs(settings)
  if (provider) configs = selectImageConfigsByProvider(configs, provider, mode === "edit" ? "图片编辑" : "文生图")
  if (customSize) {
    // 显式尺寸优先于比例,原样透传(渠道不支持时会在尝试明细里暴露错误)
    configs = configs.map(config => isGrokImageModel(config.model)
      ? applyImageAspectRatioToConfigs([config], resolveImageAspectRatioIntent("", customSize), { operation: mode })[0] ?? config
      : ({ ...config, size: customSize }))
  } else {
    const intent = resolveImageAspectRatioIntent(prompt, aspectRatio)
    configs = applyImageAspectRatioToConfigs(configs, intent, { operation: mode })
  }
  if (!configs.length) throw new Error("没有可用的图片渠道(检查 config/message.yaml 的 imageGenerationAiConfig / imageEditAiConfig)")

  if (activeImageJobs >= MAX_CONCURRENT_IMAGE_JOBS) throw new Error("已有生图任务在进行中，请稍候再试")
  activeImageJobs++
  const cancelSignal = Object.assign(new AbortController(),{owner})
  imageJobSignals.add(cancelSignal)
  const startedAt = Date.now()
  try {
    const { images: rawImages, format, provider: usedProvider, attempts } =
      await imageService.run(configs, { operation: mode, prompt, images, count, quality, signal: cancelSignal.signal })
    // 同一次生成的 n 张共用批次 id 与文件名时间戳前缀(尾缀防并发撞名),历史页按批分组展示
    const batchId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 6)}`
    const batchAt = new Date().toISOString()
    const results = []
    for (let index = 0; index < rawImages.length; index++) {
      if (cancelSignal.signal.aborted) throw new Error("已取消")
      const { buffer, mime } = await materializeImageResult(rawImages[index]!, cancelSignal.signal)
      if (cancelSignal.signal.aborted) throw new Error("已取消")
      const file = saveDrawResult(buffer, mime, usedProvider, rawImages.length > 1 ? index : 0, batchId)
      saveDrawMeta(file, {
        at: batchAt,
        batch: batchId,
        mode,
        prompt,
        provider: usedProvider,
        aspectRatio: aspectRatio || "auto",
        size: customSize,
        quality,
        n: count,
        format
      })
      results.push({
        file,
        bytes: buffer.length,
        dataUri: `data:${mime};base64,${buffer.toString("base64")}`
      })
    }
    return {
      ok: true,
      mode,
      provider: usedProvider,
      format,
      tookMs: Date.now() - startedAt,
      attempts,
      aspectRatio: customSize ? `自定义 ${customSize}` : (aspectRatio || "auto"),
      count: results.length,
      images: results,
      // 兼容字段:单图场景下旧调用方仍可直接读
      dataUri: results[0]?.dataUri,
      file: results[0]?.file,
      bytes: results[0]?.bytes
    }
  } catch (error) {
    if (error instanceof Error) Object.assign(error,{tookMs:Date.now() - startedAt})
    throw error
  } finally {
    activeImageJobs--
    imageJobSignals.delete(cancelSignal)
  }
}

function readJsonBody(req:http.IncomingMessage, limitBytes = MAX_IMAGE_BODY_BYTES) {
  return new Promise<Data>((resolve, reject) => {
    const chunks:Buffer[] = []
    let size = 0
    let rejected = false
    const fail = (error:unknown) => { if (!rejected) { rejected = true; reject(error) } }
    req.on("data", chunk => {
      if (rejected) return
      size += chunk.length
      if (size > limitBytes) {
        fail(new Error("请求体过大(参考图片请压缩后再上传)"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (rejected) return
      try { resolve(record(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"))) }
      catch { fail(Object.assign(new Error("请求体不是有效 JSON"), { status: 400 })) }
    })
    req.on("error", fail)
  })
}

// ---------- AI 模型配置(从锅巴抽出,同一套 definitions 与归一化) ----------
const MESSAGE_BACKUP_PREFIX = "message.yaml.bak-console-"
const MESSAGE_BACKUP_KEEP = 10

function configuredConsoleProviders(settings:Data, configKey:string, def:import("../../../config/domain/aiProviderConfig.js").ProviderDefinition) {
  const cfg = record(settings[configKey])
  const normalized = getConfiguredProviders(cfg, def)
  const raw = [cfg.providers, ...(def.legacyProviderFields || []).map(field => cfg[field])].map(records)
    .find(list => Array.isArray(list) && list.some(item => normalizeProviderForPanel(item, def))) || []
  return identifiableProviders(configKey, normalized.map(decodeProvider), raw.filter(item => normalizeProviderForPanel(item, def)).map(decodeProvider))
}

// Repository provides cross-process locking and compare-and-swap over the exact read snapshot.
function applyConsoleFlatUpdates(updates:Data = {}, expectedRevision?:string) {
  try { return configRepository.updateFlat(updates, expectedRevision ? { expectedRevision } : {}) }
  catch (error) {
    if (error instanceof ConfigConflictError) throw Object.assign(new Error("配置已被其他进程修改，请重新加载并核对草稿后保存"), { status: 409 })
    throw error
  }
}

function backupMessageYaml() {
  if (!fs.existsSync(MESSAGE_YAML)) return null
  const dir = path.dirname(MESSAGE_YAML)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backup = path.join(dir, `${MESSAGE_BACKUP_PREFIX}${stamp}`)
  fs.copyFileSync(MESSAGE_YAML, backup)
  try {
    const backups = fs.readdirSync(dir).filter(name => name.startsWith(MESSAGE_BACKUP_PREFIX)).sort()
    for (const stale of backups.slice(0, Math.max(0, backups.length - MESSAGE_BACKUP_KEEP))) {
      fs.unlinkSync(path.join(dir, stale))
    }
  } catch {}
  return path.basename(backup)
}

function aiConfigOverview() {
  // 锅巴时代的老配置多为扁平字段(chatApiUrl 等),展示前先做同款迁移合成,
  // 否则这些配置位会显示为空——迁移只影响视图,不写盘
  const settings = withAiProviderPanelDefaults(loadPluginSettings())
  return {
    definitions: AI_PROVIDER_DEFINITIONS.map(def => ({
      configKey: def.configKey,
      title: def.title,
      usageHint: def.usageHint,
      urlPlaceholder: def.urlPlaceholder,
      modelPlaceholder: def.modelPlaceholder,
      kind: classifyConfigKind(def.configKey),
      extraFields: (def.extraFields || []).map(extra => ({
        field: extra.panelField,
        label: extra.label,
        placeholder: extra.placeholder
      }))
    })),
    sections: Object.fromEntries(AI_PROVIDER_DEFINITIONS.map(def => [
      def.configKey,
      configuredConsoleProviders(settings, def.configKey, def).map(maskProvider)
    ])),
    revisions: Object.fromEntries(AI_PROVIDER_DEFINITIONS.map(def => [
      def.configKey, providerRevision(def.configKey, configuredConsoleProviders(settings, def.configKey, def))
    ]))
  }
}

function saveAiProviders(configKeyValue:unknown, providers:unknown = [], revision:unknown = undefined) {
  const configKey=String(configKeyValue||"")
  const def = getProviderDefinition(configKey)
  if (!def) throw Object.assign(new Error(`未知的配置位: ${configKey}`), { status: 400 })
  if (!Array.isArray(providers) || !providers.length) {
    throw Object.assign(new Error("渠道列表不能为空(要清空请手工编辑 message.yaml,避免误操作抹掉配置)"), { status: 400 })
  }
  const snapshot = configRepository.read()
  const settings = withAiProviderPanelDefaults(snapshot.settings)
  const current = configuredConsoleProviders(settings, configKey, def)
  if (revision !== undefined && revision !== providerRevision(configKey, current)) {
    throw Object.assign(new Error("渠道配置已被其他页面修改，请重新加载后保存"), { status: 409 })
  }
  const restoredCredentials = restoreProviderCredentials(records(providers).map(decodeProvider), current)
  const rawSection = record(snapshot.settings[configKey])
  const rawProviders = [rawSection.providers, ...(def.legacyProviderFields || []).map(field => rawSection[field])].map(records)
    .find(list => Array.isArray(list) && list.some(item => normalizeProviderForPanel(item, def))) || []
  const validRaw = rawProviders.filter(item => normalizeProviderForPanel(item, def))
  const currentById = new Map(current.map((item, index) => [item._consoleId, validRaw[index] || {}]))
  // Restore unexposed provider extensions by stable identity; omitted channels remain deleted.
  const restored = restoredCredentials.map(item => ({ ...currentById.get(item._consoleId), ...item }))
  const valid = restored.filter(item => normalizeProviderForPanel(item, def))
  if (!valid.length) throw Object.assign(new Error("渠道列表没有有效配置，未写入"), { status: 400 })
  const updates = normalizeAiProviderUpdates({ [`${configKey}.providers`]: restored })
  // The shared normalizer drops UI metadata. Store only the stable, non-secret ID afterward.
  updates[`${configKey}.providers`] = records(updates[`${configKey}.providers`]).map((item, index) => ({ ...item, _consoleId: valid[index]?._consoleId }))
  const backup = backupMessageYaml()
  applyConsoleFlatUpdates(updates, snapshot.revision)
  const after = configuredConsoleProviders(withAiProviderPanelDefaults(loadPluginSettings()), configKey, def)
  return { ok: true, backup, providers: after.map(maskProvider), revision: providerRevision(configKey, after),
    applyMode: "hot", applyHint: "渠道配置已持久化；后续模型请求读取更新" }
}

async function probeAiSection(value:unknown) {
  const configKey=String(value||"")
  const def = getProviderDefinition(configKey)
  if (!def) throw Object.assign(new Error(`未知的配置位: ${configKey}`), { status: 400 })
  const settings = withAiProviderPanelDefaults(loadPluginSettings())
  const providers = getConfiguredProviders(settings[configKey] || {}, def)
  if (!providers.length) throw Object.assign(new Error("这个配置位还没有已保存的渠道,先保存再测试"), { status: 400 })
  const results = await probeProviders(providers, classifyConfigKind(configKey))
  return { results }
}

async function probeAiProvider(value:unknown, provider:unknown = {}) {
  const configKey=String(value||"")
  const def = getProviderDefinition(configKey)
  if (!def) throw Object.assign(new Error(`未知的配置位: ${configKey}`), { status: 400 })
  const settings = withAiProviderPanelDefaults(loadPluginSettings())
  const current = configuredConsoleProviders(settings, configKey, def)
  const [restored] = restoreProviderCredentials([decodeProvider(provider)], current, { allowNew: false })
  const result = await probeProvider(restored || {}, classifyConfigKind(configKey))
  return { results: [result] }
}

// ---------- 应用页代理(命令/骰子管理、运行观测、语义记忆) ----------
// 这三个页面挂在 Yunzai 的 express(2536)上,内部用绝对路径互相调用,
// 因此在原路径 /shiloh/* 透传代理;控制台会话统一鉴权,入口页自动注入
// 页面自身令牌(config/commands-web.json),令牌不暴露给浏览器。
const YUNZAI_HOST = process.env.CONSOLE_YUNZAI_HOST || "127.0.0.1"
const YUNZAI_PORT = Number(process.env.CONSOLE_YUNZAI_PORT || 2536)

function readAppPageTokens() {
  try {
    const parsed = record(JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "config", "commands-web.json"), "utf8")))
    return { token: String(parsed.token || ""), observeToken: String(parsed.observeToken || "") }
  } catch { return { token: "", observeToken: "" } }
}

let identityCache:IdentityDirectory = { bots: [], groups: [] }
let identityCacheAt = 0
let identityInFlight:Promise<IdentityDirectory>|null = null
async function collectIdentityDirectory():Promise<IdentityDirectory> {
  if (Date.now() - identityCacheAt < 30000) return identityCache
  if (identityInFlight) return identityInFlight
  identityInFlight = (async () => {
    const groups = mergeGroupNames(readCachedGroupNames(PLUGIN_ROOT), identityCache.groups)
    const bots = new Map(identityCache.bots.map(bot => [bot.id, bot.name]))
    try {
      const token = readAppPageTokens().token
      if (token) {
        const response = await fetch(`http://${YUNZAI_HOST}:${YUNZAI_PORT}/shiloh/commands/api/identities`, {
          headers: { "x-commands-token": token }, signal: AbortSignal.timeout(2500)
        })
        if (response.ok) {
          const payload = record(await response.json())
          for (const group of records(payload.groups)) {
            if (/^\d+$/.test(String(group?.id)) && typeof group?.name === "string" && group.name.trim()) groups.set(String(group.id), group.name.trim())
          }
          for (const bot of records(payload.bots)) {
            if (/^\d+$/.test(String(bot?.id)) && typeof bot?.name === "string" && bot.name.trim()) bots.set(String(bot.id), bot.name.trim())
          }
        }
      }
    } catch {}
    identityCache = { bots: [...bots].map(([id, name]) => ({ id, name })), groups: [...groups].map(([id, name]) => ({ id, name })) }
    identityCacheAt = Date.now()
    return identityCache
  })().finally(() => { identityInFlight = null })
  return identityInFlight
}

// ---------- QQ空间说说(Yunzai 侧 /shiloh/qzone API 的转发) ----------
// 发布要用各 bot 的登录态 Cookie,只有 Yunzai 进程里的 Bot 拿得到,
// 控制台后端带主令牌转发;浏览器只见本机 /api/qzone/*,令牌不出境。
async function proxyQzoneApi(pathname:string, { method = "GET", body }: {method?:string;body?:unknown} = {}) {
  const tokens = readAppPageTokens()
  if (!tokens.token) throw new Error("命令页令牌未配置(config/commands-web.json)")
  const response = await fetch(`http://${YUNZAI_HOST}:${YUNZAI_PORT}/shiloh/qzone${pathname}`, {
    method,
    headers: {
      "x-commands-token": tokens.token,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? {body:JSON.stringify(body)} : {}),
    signal: AbortSignal.timeout(60000)
  })
  const payload = record(await response.json().catch(() => ({})))
  if (!response.ok) throw new Error(String(payload.error || `Yunzai 返回 HTTP ${response.status}`))
  return payload
}

// 嵌入态注入:深色化(对齐控制台配色) + 隐藏跨页导航(返回锅巴/互跳链接/页内大标题)
// 目标页是浅色独立页(#f3f5f9/#fff/#e5e9f0/#4c6ef5),这里按选择器覆盖到控制台色板
const EMBED_INJECT_CSS = `<style id="shiloh-console-embed">
body{background:#111418!important;color:#dfe6ee!important}
header,#domains,.meta,table,.card,.import-panel,.save-bar,.lock,#lock,section,pre{background:#1a2027!important;border-color:#2a3440!important}
th{background:#161c23!important;color:#8fa3b8!important;border-color:#242d38!important}
td{border-color:#242d38!important}
input,select,textarea{background:#111418!important;color:#dfe6ee!important;border-color:#2a3440!important}
button{background:#1f3a52!important;border-color:#3a5a78!important;color:#cfe6ff!important}
button.ghost{background:transparent!important;color:#8ec5ff!important}
button.danger{background:transparent!important;color:#ff9d9d!important;border-color:#5a2a2a!important}
a{color:#7ec3f5!important}
header h1{display:none!important}
a[href^="/guoba"],a[href^="/shiloh/"]{display:none!important}
#domains .item:hover,.card-head:hover,.card.open .card-head{background:#202832!important}
#domains .item.active{background:#1f3a52!important;color:#cfe6ff!important}
.chip{background:#16324a!important;color:#8ec5ff!important}
.cmd-group,.import-panel pre{background:#161c23!important}
.hint,.sub,.empty,#domains .count,.card-head .desc,.grid-row .label,.meta label,.card .label,.muted{color:#8fa3b8!important}
#drop-overlay{background:rgba(90,169,230,.12)!important;border-color:#5aa9e6!important;color:#8ec5ff!important}
.import-panel pre{color:#c6d2df!important}
</style>`

function proxyToYunzai(req:http.IncomingMessage, res:http.ServerResponse, targetPath:string, { injectEmbed = false, pageToken = "" } = {}) {
  const upstreamHeaders:http.OutgoingHttpHeaders = { ...req.headers, host: `${YUNZAI_HOST}:${YUNZAI_PORT}` }
  // Authenticate at the console boundary. Never forward its session or automation credential.
  delete upstreamHeaders.cookie
  delete upstreamHeaders["x-console-token"]
  delete upstreamHeaders.referer
  if (pageToken) upstreamHeaders["x-commands-token"] = pageToken
  // 嵌入态要改写 HTML,要求上游回明文(浏览器默认带 gzip 头会让上游压缩导致无法注入)
  if (injectEmbed) upstreamHeaders["accept-encoding"] = "identity"
  const upstream = http.request({
    host: YUNZAI_HOST,
    port: YUNZAI_PORT,
    method: req.method,
    path: targetPath,
    headers: upstreamHeaders
  }, upstreamRes => {
    const headers = { ...upstreamRes.headers }
    const contentType = String(headers["content-type"] || "")
    const isHtml = injectEmbed && contentType.includes("text/html") && !headers["content-encoding"]
    if (!isHtml) {
      res.writeHead(upstreamRes.statusCode || 502, headers)
      return upstreamRes.pipe(res)
    }
    // HTML 且要求嵌入态:整段缓冲后注入样式再下发
    const chunks:Buffer[] = []
    upstreamRes.on("data", chunk => chunks.push(chunk))
    upstreamRes.on("end", () => {
      let html = Buffer.concat(chunks).toString("utf8")
      if (html.includes("</head>")) html = html.replace("</head>", `${EMBED_INJECT_CSS}</head>`)
      else html = EMBED_INJECT_CSS + html
      delete headers["transfer-encoding"]
      headers["content-length"] = String(Buffer.byteLength(html))
      res.writeHead(upstreamRes.statusCode || 502, headers)
      res.end(html)
    })
  })
  upstream.on("error", error => {
    if (!res.headersSent) return sendJson(res, 502, { error: `Yunzai(${YUNZAI_PORT}) 不可达: ${record(error).message || error}` })
    res.end()
  })
  req.pipe(upstream)
}

function appPageEntryList() {
  return [
    { key: "commands", label: "命令 / 骰子管理", src: "/shiloh/commands/" },
    { key: "observe", label: "运行观测", src: "/shiloh/observe/" },
    { key: "semantic", label: "语义记忆", src: "/shiloh/semantic-memory/" }
  ]
}

function handleAppPageProxy(req:http.IncomingMessage, res:http.ServerResponse, url:URL, session:{username:string;via:string}|null) {
  const tokens = readAppPageTokens()
  const validPageTokens = new Set([tokens.token, tokens.observeToken].filter(Boolean))
  const providedPageToken = String(url.searchParams.get("token") || req.headers["x-commands-token"] || "")
  const consoleAuthorized = Boolean(session) || req.headers["x-console-token"] === TOKEN || providedPageToken === TOKEN
  // 放宽为三选一:控制台会话 / 控制台令牌 / 页面自身令牌(iframe 与页内 API 都要能过)
  if (!consoleAuthorized && !validPageTokens.has(providedPageToken)) {
    return sendJson(res, 401, { error: "unauthorized" })
  }
  const forwarded = new URL(url)
  let pageToken = ""
  if (consoleAuthorized) {
    // Native pages call these APIs directly; authenticate all their requests, not only HTML entries.
    forwarded.searchParams.delete("token")
    pageToken = /^\/shiloh\/commands(?:\/|$)/.test(url.pathname) ? tokens.token : (tokens.observeToken || tokens.token)
  }
  return proxyToYunzai(req, res, forwarded.pathname + forwarded.search, { injectEmbed: url.searchParams.get("embed") === "1", pageToken })
}


// ---------- 通用配置表单引擎 ----------
// 独立 schema 声明字段、组件与帮助文案；写入只提交变更字段。
const CONFIG_SCHEMAS:Record<string,import("../../../../adapters/config/schemaConfig.js").SchemaEntry> = {
  conversation: { title: "对话与权限", schema: conversationSchema },
  reasoning: { title: "思考程度", schema: reasoningSchema },
  persona: { title: "默认人设与画像", schema: personaSchema },
  pipeline: { title: "消息管道与搬运", schema: messagePipelineSchema },
  riskControl: { title: "风控管理", schema: riskControlSchema },
  dice: { title: "骰子基础设置", schema: diceSchema },
  tracking: { title: "对话追踪", schema: trackingSchema },
  memory: { title: "记忆策略", schema: memorySchema },
  turtleSoup: { title: "海龟汤参数", schema: turtleSoupSchema },
  umaRace: { title: "赛马娘参数", schema: umaRaceSchema },
  deltaForce: { title: "三角洲参数", schema: deltaForceSchema }
}

function schemaConfigView(key:string) {
  if (key === "groupAdmin") return buildGroupAdminDefaultsView(loadPluginSettings())
  const entry = CONFIG_SCHEMAS[key]
  if (!entry) throw new Error(`未注册的配置页: ${key}`)
  if (key === "turtleSoup") {
    const snapshot = configRepository.read()
    return buildTurtleSoupConfigView(entry, {...record(snapshot.document.toJS()), ...snapshot.settings})
  }
  return buildSchemaConfigView(key, entry, loadPluginSettings())
}

function saveSchemaConfig(key:string, payload:Data = {}) {
  const entry = CONFIG_SCHEMAS[key]
  if (!entry && key !== "groupAdmin") throw new Error(`未注册的配置页: ${key}`)
  const snapshot = configRepository.read()
  const rootSettings = key === "turtleSoup" ? record(snapshot.document.toJS()) : {}
  const effectiveSettings = key === "turtleSoup" ? {...rootSettings, ...snapshot.settings} : snapshot.settings
  const prepared = key === "groupAdmin" ? prepareGroupAdminDefaultUpdates(snapshot.settings, payload)
    : key === "turtleSoup" ? prepareTurtleSoupConfigUpdates(entry!, effectiveSettings, payload)
    : prepareSchemaUpdates(key, entry!, snapshot.settings, payload)
  const backup = prepared.changed ? backupMessageYaml() : null
  // The runtime merges root/pluginSettings shallowly. The first canonical write
  // must carry inherited miniGames siblings before it shadows the root object.
  const preserveRootMiniGames = key === "turtleSoup" && !Object.prototype.hasOwnProperty.call(snapshot.settings, "miniGames")
    && Object.keys(record(rootSettings.miniGames)).length > 0 && Object.keys(prepared.updates).some(field => field.startsWith("miniGames."))
  let updates = prepared.updates
  if (preserveRootMiniGames) {
    const inherited = structuredClone(record(rootSettings.miniGames))
    const remaining:Data = {}
    for (const [field, value] of Object.entries(prepared.updates)) {
      if (!field.startsWith("miniGames.")) { remaining[field] = value; continue }
      const keys = field.slice("miniGames.".length).split(".")
      let parent = inherited
      for (const key of keys.slice(0, -1)) {
        const child = record(parent[key])
        parent[key] = child
        parent = child
      }
      parent[keys.at(-1)!] = value
    }
    // YAML.setIn cannot traverse a plain JS object just assigned by an earlier
    // updateFlat entry, so emit the complete inherited node in a single write.
    updates = {...remaining, miniGames: inherited}
  }
  if (prepared.changed) applyConsoleFlatUpdates(updates, snapshot.revision)
  const revision = schemaConfigView(key).revision
  const modes = [...new Set(prepared.apply.map(field => field.applyMode))]
  return { ok: true, changed: prepared.changed, backup, revision, apply: prepared.apply,
    applyMode: modes.length > 1 ? "mixed" : (modes[0] || "none"),
    applyHint: prepared.changed ? "配置已持久化；具体生效时机请查看字段说明。本次保存不重启机器人服务。" : "配置未发生变化" }
}

function saveGroupAdminConfig(groupId:string, payload:Data) {
  const snapshot = configRepository.read()
  const prepared = prepareGroupAdminUpdates(groupId, snapshot.settings, payload)
  const backup = prepared.changed ? backupMessageYaml() : null
  if (prepared.changed) {
    try {
      configRepository.update(document => {
        // Patch only this group's node, preserving sibling groups and their YAML comments.
        const patch = (keys:(string|number)[], before:unknown, after:unknown) => {
          if (before !== null && after !== null && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
            const old = record(before), next = record(after)
            for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
              if (!Object.prototype.hasOwnProperty.call(next, key)) document.deleteIn([...keys, key])
              else patch([...keys, key], old[key], next[key])
            }
          } else if (JSON.stringify(before) !== JSON.stringify(after)) document.setIn(keys, after)
        }
        for (const [name, value] of Object.entries(prepared.updates)) {
          const keys = ['pluginSettings', ...name.split('.')]
          const sequence = document.getIn(keys, true)
          if (YAML.isSeq(sequence) && Array.isArray(value)) {
            const beforeRows = sequence.toJSON() as unknown[]
            const indices = beforeRows.flatMap((row, index) => groupAdminRowId(row) === groupId ? [index] : [])
            const nextRows = value.filter(row => groupAdminRowId(row) === groupId)
            const retained = Math.min(indices.length, nextRows.length)
            for (let i = 0; i < retained; i++) {
              const index = indices[i]!
              patch([...keys, index], beforeRows[index], nextRows[i])
            }
            // Old Guoba tables can repeat a group (including group_id/group aliases).
            // Delete every removed row backwards, leaving sibling nodes and comments intact.
            for (let i = indices.length - 1; i >= retained; i--) document.deleteIn([...keys, indices[i]!])
            for (const row of nextRows.slice(retained)) sequence.add(document.createNode(row))
          } else document.setIn(keys, value)
        }
      }, { expectedRevision: snapshot.revision })
    } catch (error) {
      if (error instanceof ConfigConflictError) throw Object.assign(new Error("配置已被其他进程修改，请重新加载并核对本群草稿后保存"), { status: 409 })
      throw error
    }
  }
  return { ...buildGroupAdminView(groupId, loadPluginSettings()), changed: prepared.changed, backup,
    applyHint: prepared.changed ? "本群配置已保存；后续群事件读取新配置。已有验证题目和到期时间保持，关闭验证后不再执行超时处理。" : "配置未发生变化" }
}

async function pipelineJobsView(query:Data) {
  pipelineJobFilters(query)
  const redis = new MiniRedis()
  try {
    await redis.connect()
    return await readPipelineJobs(redis, query, loadPluginSettings())
  } catch (cause) {
    if (record(cause).status) throw cause
    throw Object.assign(new Error(`持久任务记录暂不可读：${record(cause).message || cause}`), { status: 503 })
  } finally { redis.close() }
}

// ---------- 人设库(多套人设 + 群/账号/私聊绑定) ----------
const PERSONA_LIBRARY_FILE = path.join(PLUGIN_ROOT, "config", "persona-library.yaml")

function personaLibraryOf() {
  return createPersonaLibrary({
    libraryPath: PERSONA_LIBRARY_FILE,
    getBasePersona: () => {
      try { return record(loadPluginSettings().persona) } catch { return {} }
    }
  })
}

function backupPersonaLibrary() {
  if (!fs.existsSync(PERSONA_LIBRARY_FILE)) return null
  const dir = path.dirname(PERSONA_LIBRARY_FILE)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backup = path.join(dir, `persona-library.yaml.bak-console-${stamp}`)
  fs.copyFileSync(PERSONA_LIBRARY_FILE, backup)
  try {
    const backups = fs.readdirSync(dir).filter(n => n.startsWith("persona-library.yaml.bak-console-")).sort()
    for (const stale of backups.slice(0, Math.max(0, backups.length - MESSAGE_BACKUP_KEEP))) {
      fs.unlinkSync(path.join(dir, stale))
    }
  } catch {}
  return path.basename(backup)
}

// 轻量账号列表:只查 napcat 容器的 ACCOUNT env,不走 stats/出口IP
async function listBotAccounts() {
  const list = await run("docker", ["ps", "-a", "--filter", "name=napcat", "--format", "{{.Names}}"])
  if (list.error) return []
  const accounts = []
  for (const name of list.stdout.split("\n").map(s => s.trim()).filter(Boolean)) {
    const info = await run("docker", ["inspect", "-f", "{{.State.Running}}|{{range .Config.Env}}{{.}} {{end}}", name])
    if (info.error) continue
    const [running, env] = info.stdout.trim().split("|")
    const qq = (env || "").split(" ").find(item => item.startsWith("ACCOUNT="))?.slice(8) || ""
    accounts.push({ container: name, qq, running: running === "true" })
  }
  const directory = await collectIdentityDirectory()
  const names = new Map(directory.bots.map(bot => [bot.id, bot.name]))
  return accounts.map(account => ({ ...account, nickname: names.get(account.qq) || "" }))
}

function personaLibraryRevision() {
  const source = fs.existsSync(PERSONA_LIBRARY_FILE) ? fs.readFileSync(PERSONA_LIBRARY_FILE, "utf8") : ""
  return crypto.createHash("sha256").update(source).digest("hex")
}

function personaLibraryView() {
  const lib = personaLibraryOf()
  const state = lib.exportState()
  let basePersona:Data = {}
  try { basePersona = record(loadPluginSettings().persona) } catch {}
  return {
    ...state,
    revision: personaLibraryRevision(),
    basePersona: { name: basePersona.name || "", identity: basePersona.identity || "", tone: basePersona.tone || "" },
    personaFields: ["name", "identity", "tone", "speechStyle", "preferences", "boundaries", "notes", "moods", "reactions", "samples", "blacklist"]
  }
}

function savePersonaLibrary(payload:Data = {}) {
  if (payload.revision !== undefined && payload.revision !== personaLibraryRevision()) {
    throw Object.assign(new Error("人设库已被其他页面修改，请重新加载后保存"), { status: 409 })
  }
  const lib = personaLibraryOf()
  const backup = backupPersonaLibrary()
  const state = lib.replaceAll({
    personas: Array.isArray(payload.personas)?payload.personas:[],
    groupBindings: record(payload.groupBindings),
    accountBindings: record(payload.accountBindings),
    privateBinding: payload.privateBinding
  })
  return { ok: true, backup, revision: personaLibraryRevision(), personas: state.personas.length, groups: Object.keys(state.groupBindings).length, accounts: Object.keys(state.accountBindings || {}).length, applyMode: "hot", applyHint: "人设库已持久化，后续对话读取更新" }
}

// ---------- HTTP ----------
function sendJson(res:http.ServerResponse, status:number, payload:unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(JSON.stringify(payload))
}

async function handleRequest(req:http.IncomingMessage, res:http.ServerResponse) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`)
  const provided = String(url.searchParams.get("token") || req.headers["x-console-token"] || "")
  const session = sessionUser(req)
  const authed = Boolean(session) || provided === TOKEN

  if (serveFrontend(req, res, url.pathname, FRONTEND_DIST)) return
  if (url.pathname.startsWith("/img/qrcode/")) {
    if (!authed) return sendJson(res, 401, { error: "unauthorized" })
    const container = path.basename(url.pathname.slice("/img/qrcode/".length))
    const png = await readContainerQrcode(container)
    if (!png) return sendJson(res, 404, { error: "qrcode not available" })
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
    return res.end(png)
  }
  if (url.pathname.startsWith("/img/")) {
    if (!authed) return sendJson(res, 401, { error: "unauthorized" })
    const name = path.basename(url.pathname.slice("/img/".length))
    if (!IMAGE_FILE_RE.test(name)) return sendJson(res, 404, { error: "not found" })
    try {
      const buffer = fs.readFileSync(path.join(DRAW_DIR, name))
      const ext = (name.split(".").pop()||"").toLowerCase()
      res.writeHead(200, {
        "content-type": MIME_BY_EXT[ext] || "application/octet-stream",
        "cache-control": "private, max-age=86400"
      })
      return res.end(buffer)
    } catch {
      return sendJson(res, 404, { error: "not found" })
    }
  }

  // ---------- 认证相关 ----------
  if (url.pathname === "/api/auth/state") {
    return sendJson(res, 200, {
      hasUser: loadUserStore().users.length > 0,
      username: session?.username || null,
      via: session ? "session" : (provided === TOKEN ? "token" : null),
      tokenWorks: provided === TOKEN
    })
  }
  if (url.pathname === "/api/auth/setup" && req.method === "POST") {
    try {
      const store = loadUserStore()
      if (store.users.length) return sendJson(res, 409, { error: "管理员已存在,请直接登录" })
      const body = await readJsonBody(req, 64 * 1024)
      const username = String(body.username || "").trim()
      const password = String(body.password || "")
      if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) return sendJson(res, 400, { error: "用户名需为 2-32 位字母/数字/_.-" })
      if (password.length < 8) return sendJson(res, 400, { error: "密码至少 8 位" })
      const salt = crypto.randomBytes(16).toString("hex")
      store.users.push({
        username,
        salt,
        hash: await scryptHash(password, salt),
        createdAt: new Date().toISOString()
      })
      saveUserStore(store)
      issueSession(res, username)
      return sendJson(res, 200, { ok: true, username })
    } catch (error) {
      return sendJson(res, 500, { error: String(record(error).message || error) })
    }
  }
  if (url.pathname === "/api/auth/login" && req.method === "POST") {
    try {
      const body = await readJsonBody(req, 64 * 1024)
      const username = String(body.username || "").trim()
      const user = await authenticateLogin(username, String(body.password || ""))
      issueSession(res, user.username)
      return sendJson(res, 200, { ok: true, username: user.username })
    } catch (error) {
      return sendJson(res, Number(record(error).status) || 500, { error: String(record(error).message || error) })
    }
  }
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    const sid = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    if (sid) sessions.delete(sid)
    res.setHeader("set-cookie", `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`)
    return sendJson(res, 200, { ok: true })
  }
  if (url.pathname === "/api/auth/password" && req.method === "POST") {
    if (!session) return sendJson(res, 401, { error: "请先用账密登录(令牌模式不支持改密)" })
    try {
      const body = await readJsonBody(req, 64 * 1024)
      const newPassword = String(body.newPassword || "")
      if (newPassword.length < 8) return sendJson(res, 400, { error: "新密码至少 8 位" })
      const store = loadUserStore()
      const user = store.users.find(item => item.username === session.username)
      if (!user) return sendJson(res, 404, { error: "用户不存在" })
      if (!(await passwordMatches(user, String(body.oldPassword || "")))) {
        return sendJson(res, 401, { error: "当前密码错误" })
      }
      user.salt = crypto.randomBytes(16).toString("hex")
      user.hash = await scryptHash(newPassword, user.salt)
      user.updatedAt = new Date().toISOString()
      saveUserStore(store)
      return sendJson(res, 200, { ok: true })
    } catch (error) {
      return sendJson(res, 500, { error: String(record(error).message || error) })
    }
  }

  // 应用页代理有自己的三选一鉴权(会话/控制台令牌/页面令牌),先于统一登录门
  if (url.pathname.startsWith("/shiloh/")) {
    return handleAppPageProxy(req, res, url, session)
  }

  // ---------- 以下全部需要登录(会话或令牌) ----------
  if (!authed) return sendJson(res, 401, { error: "unauthorized" })

  try {
    if (url.pathname === "/api/overview") {
      return sendJson(res, 200, await buildOverview())
    }
    // 总览模块化:三个细粒度接口,前端各模块独立加载互不影响
    if (url.pathname === "/api/overview/accounts") {
      return sendJson(res, 200, { accounts: await collectAccounts() })
    }
    if (url.pathname === "/api/overview/stats") {
      const stats = await (async () => {
        try {
          const redis = await new MiniRedis().connect()
          const stats = await collectStats(redis)
          redis.socket?.end()
          return stats
        } catch { return null }
      })()
      return sendJson(res, 200, { stats })
    }
    if (url.pathname === "/api/sentinel") {
      return sendJson(res, 200, collectSentinel())
    }
    if (url.pathname === "/api/apps") {
      return sendJson(res, 200, { apps: appPageEntryList() })
    }
    // ---------- 海龟汤题库管理 ----------
    function makeSoupGenerator(store:TurtleSoupStore, settings:ReturnType<typeof readTurtleSoupConfig>, job?:SoupJob) {
      const chat = record(loadPluginSettings().chatAiConfig)
      const apiKeys = (Array.isArray(chat.chatApiKey) ? chat.chatApiKey : [chat.chatApiKey])
        .filter((key):key is string => typeof key === "string" && !!key.trim() && !key.includes("sk-xxx"))
        .map(key => key.trim())
      const apiUrl = resolveChatCompletionUrl(chat.chatApiUrl)
      const defaultModel = settings.generationModel || String(chat.chatApiModel || "")
      if (!apiUrl || !apiKeys.length) throw soupError("chatAiConfig 未配置,无法调用海龟汤模型")
      const callModel = async (messages:unknown[], options:{temperature?:number|undefined;model?:string|undefined;signal?:AbortSignal|undefined} = {}) => {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 60_000)
        try {
          const apiKey = apiKeys[Math.floor(Math.random() * apiKeys.length)]
          const response = await fetch(apiUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model: options.model || defaultModel || undefined, messages, temperature: options.temperature ?? 0.7, top_p: 0.9 }),
            signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json() as Data
          const text = record(records(data.choices)[0]?.message).content
          if (typeof text !== "string" || !text) throw new Error("模型空回复")
          return text
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") throw new Error("模型响应超时或调用已取消(60秒)")
          throw error
        } finally { clearTimeout(timeout) }
      }
      const log = (message:string) => { if (job) { job.log.push(message); if (job.log.length > 200) job.log.splice(0, job.log.length - 200) } }
      return new TurtleSoupGenerator({store, config: () => settings, callModel, logger: {info: log, warn: log}})
    }
    const soupActor = session?.username || "console-token"
    const soupAuditRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/puzzles\/([^/]+)\/audit$/)
    if (soupAuditRoute && req.method === "POST") {
      const {store, settings} = soupStore()
      const puzzle = store.readPuzzles().puzzles.find(item => item.id === soupAuditRoute[1])
      if (!puzzle) return sendJson(res, 404, { error: "题目不存在" })
      const expectedHash = puzzleContentHash(puzzle)
      let audits
      try { audits = await makeSoupGenerator(store, settings).auditPuzzle(puzzle) }
      catch (error) { throw soupError(`审核未完成: ${error instanceof Error ? error.message : String(error)}`, record(error).status === 400 ? 400 : 502) }
      const updated = await store.updatePuzzle(puzzle.id, current => {
        if (puzzleContentHash(current) !== expectedHash) throw soupError("内容已被修改，本次审核未写入，请重新审核当前版本", 409)
        const reviewed = {...current, contentHash: expectedHash, audits: [...(current.audits || []), ...audits]}
        return !hasCurrentPassingAudits(reviewed) && reviewed.status === "active"
          ? soupTransition(reviewed, "pending", "重新审核未通过，暂缓投放", soupActor) : reviewed
      })
      return sendJson(res, 200, { ok: true, id: updated.id, audits, status: updated.status, eligible: hasCurrentPassingAudits(updated) })
    }
    if (url.pathname === "/api/games/turtle-soup/candidates" && req.method === "GET") {
      const {store} = soupStore()
      return sendJson(res, 200, {candidates: store.readCandidates().candidates.slice().sort((a, b) => b.updatedAt - a.updatedAt)})
    }
    if (url.pathname === "/api/games/turtle-soup/rejected" && req.method === "GET") {
      const {store} = soupStore()
      let rejected:unknown[] = []
      try {
        rejected = fs.readFileSync(path.join(store.dataDir, "rejected.jsonl"), "utf8").split("\n").filter(line => line.trim()).map(line => {
          try { return JSON.parse(line) } catch { return null }
        }).filter(Boolean).slice(-30)
      } catch {}
      return sendJson(res, 200, { rejected })
    }
    if (url.pathname === "/api/games/turtle-soup/overview" && req.method === "GET") {
      const {store, settings} = soupStore()
      const { puzzles } = store.readPuzzles()
      const plays = store.readPlays().plays
      const playCount = new Map<string, number>()
      for (const play of plays) playCount.set(play.puzzleId, (playCount.get(play.puzzleId) || 0) + 1)
      const sessions = Object.values(store.readSessions().sessions).map(item => ({
        groupId: item.groupId, phase: item.phase, puzzleId: item.puzzleId,
        players: item.players.length, startedAt: item.startedAt, lastActivityAt: item.lastActivityAt
      }))
      const completed = plays.filter(play => play.endedAt)
      const ratings = completed.flatMap(play => play.ratings)
      const pending = puzzles.filter(puzzle => puzzle.status === "pending").length
      const exposure = puzzlePlayStats(plays, puzzles)
      const availableFamilies = new Set(puzzles.filter(canServePuzzle).map(puzzleFamilyId))
      const fresh = [...availableFamilies].filter(id => !exposure.has(id)).length
      const available = availableFamilies.size
      // 按难度统计鲜汤(未玩过的 active)
      const soupConfig = readTurtleSoupConfig(PLUGIN_ROOT)
      const difficultyFresh:Record<string, number> = {easy: 0, normal: 0, hard: 0}
      for (const puzzle of puzzles) {
        if (puzzle.status === 'active' && !playCount.get(puzzle.id)) {
          if (puzzle.difficulty in difficultyFresh) difficultyFresh[puzzle.difficulty]!++
        }
      }
      const difficultyTargets:Record<string, number> = {easy: soupConfig.freshEasy, normal: soupConfig.freshNormal, hard: soupConfig.freshHard}
      // 自动补货:有难度缺货且没有生成任务在跑 → 自动触发
      const shortages = Object.entries(difficultyTargets).filter(([difficulty, target]) => (difficultyFresh[difficulty] || 0) < target)
      if (shortages.length && !soupGenerationJob.running) {
        const [shortDifficulty, needed] = shortages[0]!
        const shortageCount = Math.min(needed - (difficultyFresh[shortDifficulty] || 0), 5)
        console.log(`[shiloh-console] 海龟汤自动补货: ${shortDifficulty} 缺 ${shortageCount} 道`)
        void fetch(`http://127.0.0.1:${PORT}/api/games/turtle-soup/generate`, {
          method: "POST",
          headers: {"Content-Type": "application/json", "x-console-token": loadOrCreateToken()},
          body: JSON.stringify({count: shortageCount, difficulty: shortDifficulty})
        }).catch(() => {})
      }
      return sendJson(res, 200, {
        difficultyFresh,
        difficultyTargets,
        puzzles: puzzles.map(puzzle => ({
          ...puzzle, playable: canServePuzzle(puzzle), contentHash: puzzleContentHash(puzzle), eligible: hasCurrentPassingAudits(puzzle),
          ratingAverage: puzzle.ratingCount > 0 ? Number((puzzle.ratingSum / puzzle.ratingCount).toFixed(1)) : null,
          plays: playCount.get(puzzle.id) || 0, audits: puzzle.audits || [], manualScore: puzzle.manualScore ?? null,
          feedback: completed.filter(play => play.puzzleId === puzzle.id).flatMap(play => play.ratings.map(rating => ({score:rating.score, comment:rating.comment || "", category:rating.category || "other", at:rating.at}))).filter(rating => rating.comment).slice(-20)
        })),
        sessions, generating: soupGenerationJob, freshPoolTarget: settings.freshPoolTarget,
        inventory: {fresh, available, pending, retired: puzzles.filter(puzzle => puzzle.status === "retired").length, needsAudit: puzzles.filter(puzzle => puzzle.status === "active" && !hasCurrentPassingAudits(puzzle)).length},
        diagnostics: {completed: completed.length, solved: completed.filter(play => play.solved).length, ratings: ratings.length,
          averageHints: completed.length ? Number((completed.reduce((sum, play) => sum + (play.usedHints || 0), 0) / completed.length).toFixed(1)) : 0,
          feedbackCategories: Object.fromEntries(["logic", "clues", "hints", "host", "difficulty", "taste", "technical", "other"].map(category => [category, ratings.filter(rating => (rating.category || "other") === category).length])),
          averageQuestions: completed.length ? Number((completed.reduce((sum, play) => sum + play.qaCount, 0) / completed.length).toFixed(1)) : 0,
          endedBy: Object.fromEntries(["solved", "manual", "idle_timeout", "all_surrendered", "switched"].map(reason => [reason, completed.filter(play => play.endReason === reason).length]))}
      })
    }
    const soupStatusRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/puzzles\/([^/]+)\/status$/)
    if (soupStatusRoute && req.method === "PUT") {
      const body = await readJsonBody(req, 64 * 1024)
      const status = String(body.status || "")
      if (!["active", "pending", "retired"].includes(status)) throw soupError("status 需为 active/pending/retired")
      const reason = soupReason(body)
      if (!reason) throw soupError("请填写本次审核或状态调整的原因")
      const {store} = soupStore()
      const puzzle = await store.transaction(state => {
        const index = state.puzzles.findIndex(item => item.id === soupStatusRoute[1])
        if (index < 0) throw soupError("题目不存在", 404)
        const current = state.puzzles[index]!
        if (body.contentHash && body.contentHash !== puzzleContentHash(current)) throw soupError("内容已更新，请刷新后再审核", 409)
        if (status === "active") {
          if (!hasCurrentPassingAudits(current)) throw soupError("当前内容尚未通过全部审核，请先重新审核或修复", 409)
          if (body.contentHash !== puzzleContentHash(current)) throw soupError("请刷新题目后确认当前内容的审核", 409)
          const siblings = state.puzzles.filter(item => item.id !== current.id && puzzleFamilyId(item) === puzzleFamilyId(current) && item.status === "active")
          if (siblings.some(item => (item.version || 1) > (current.version || 1))) throw soupError("同一道题已有更新版本投放，请先处理新版后再恢复旧版", 409)
          for (const previous of siblings) {
            const previousIndex = state.puzzles.findIndex(item => item.id === previous.id)
            state.puzzles[previousIndex] = soupTransition(previous, "retired", `由第 ${current.version || 1} 版替代：${reason}`, soupActor)
          }
        }
        const updated = soupTransition(current, status as TurtleSoupPuzzleStatus, reason, soupActor)
        state.puzzles[index] = updated
        return updated
      })
      return sendJson(res, 200, { ok: true, id: puzzle.id, status: puzzle.status })
    }
    const soupRepairRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/puzzles\/([^/]+)\/repair$/)
    const soupRecoverRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/candidates\/([^/]+)\/recover$/)
    if (req.method === "POST" && (url.pathname === "/api/games/turtle-soup/generate" || soupRepairRoute || soupRecoverRoute)) {
      if (soupGenerationJob.running) return sendJson(res, 409, { error: "已有生成或修复任务进行中", generating: soupGenerationJob })
      // 抢占发生在读取请求体前；异步任务只更新自己的 job 对象。
      const job:SoupJob = {id: crypto.randomUUID(), kind: soupRepairRoute ? "repair" : soupRecoverRoute ? "recover" : "generate", running: true, total: 1, added: 0, failed: 0, skipped: 0, startedAt: Date.now(), log: []}
      soupGenerationJob = job
      try {
        const body = await readJsonBody(req, 16 * 1024)
        const {store, settings} = soupStore()
        const reason = soupReason(body)
        if (soupRepairRoute && !reason) throw soupError("请说明这道汤需要修复的问题")
        if (soupRepairRoute && !store.readPuzzles().puzzles.some(item => item.id === soupRepairRoute[1])) throw soupError("题目不存在", 404)
        if (soupRecoverRoute && !store.readCandidates().candidates.some(item => item.id === soupRecoverRoute[1])) throw soupError("候选记录不存在", 404)
        const generator = makeSoupGenerator(store, settings, job)
        const count = job.kind === "generate" ? Math.max(1, Math.min(10, Math.floor(Number(body.count) || 3))) : 1
        const difficulty = ["easy", "normal", "hard"].includes(String(body.difficulty || "")) ? String(body.difficulty) as "easy"|"normal"|"hard" : undefined
        job.total = count
        job.log.push(`${job.kind === "generate" ? "生成" : "修复"}任务开始，共 ${count} 道；通过全部审核后进入待审池`)
        void (async () => {
          try {
            for (let index = 0; index < count; index++) {
              try {
                const result = soupRepairRoute ? await generator.repairPuzzle(soupRepairRoute[1]!, reason)
                  : soupRecoverRoute ? await generator.recoverCandidate(soupRecoverRoute[1]!) : await generator.generateOne(difficulty)
                job.added++
                job.log.push(`(${index + 1}/${count}) 已进入待审池: ${result.title}`)
              } catch (error) {
                job.failed++
                job.log.push(`(${index + 1}/${count}) 未入库: ${error instanceof Error ? error.message : String(error)}`)
                if (record(error).kind !== "content") {
                  job.skipped = count - index - 1
                  if (job.skipped) job.log.push(`调用暂不可用，余下 ${job.skipped} 道未执行；已保留本次候选，可稍后重试`)
                  break
                }
              }
            }
          } finally {
            job.running = false
            job.finishedAt = Date.now()
            job.log.push("任务结束；失败记录可在候选回收区查看和重试")
          }
        })()
        return sendJson(res, 202, { ok: true, generating: job })
      } catch (error) {
        job.running = false
        job.finishedAt = Date.now()
        job.log.push(error instanceof Error ? error.message : String(error))
        throw error
      }
    }
    const soupScoreRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/puzzles\/([^/]+)\/score$/)
    if (soupScoreRoute && req.method === "PUT") {
      const body = await readJsonBody(req, 16 * 1024)
      const score = Number(body.score)
      if (!Number.isInteger(score) || score < 1 || score > 5) throw soupError("score 需为 1-5 的整数")
      const reason = soupReason(body)
      if (score <= 3 && !reason) throw soupError("低分标记需说明问题，才能用于后续修复和出题反馈")
      const {store} = soupStore()
      const puzzle = await store.updatePuzzle(soupScoreRoute[1]!, current => ({...current, manualScore: score, manualScoreAt: Date.now(), manualScoreReason: reason}))
      return sendJson(res, 200, { ok: true, id: puzzle.id, manualScore: score })
    }
    if (soupScoreRoute && req.method === "DELETE") {
      const {store} = soupStore()
      const puzzle = await store.updatePuzzle(soupScoreRoute[1]!, current => {
        const {manualScore: _score, manualScoreAt: _at, manualScoreReason: _reason, ...rest} = current
        return rest
      })
      return sendJson(res, 200, { ok: true, id: puzzle.id })
    }
    const soupDeleteRoute = url.pathname.match(/^\/api\/games\/turtle-soup\/puzzles\/([^/]+)$/)
    if (soupDeleteRoute && req.method === "DELETE") {
      const {store} = soupStore()
      await store.transaction(state => {
        const puzzle = state.puzzles.find(item => item.id === soupDeleteRoute[1])
        if (!puzzle) throw soupError("题目不存在", 404)
        const played = state.plays.filter(play => play.puzzleId === puzzle.id).length
        if (played > 0) throw soupError(`该汤已有 ${played} 局游玩记录，请改用出池以保留统计`)
        if (Object.values(state.sessions).some(item => item.puzzleId === puzzle.id || item.choosing?.candidates.includes(puzzle.id))) throw soupError("该汤正在游戏或选汤中，请稍后再删除", 409)
        if (state.puzzles.some(item => item.parentPuzzleId === puzzle.id)) throw soupError("该汤已有修复版本，请保留原版用于对照")
        state.puzzles = state.puzzles.filter(item => item.id !== puzzle.id)
      })
      return sendJson(res, 200, { ok: true, id: soupDeleteRoute[1] })
    }
    if (url.pathname === "/api/config/groupAdmin") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("groupAdmin"))
      if (req.method === "PUT") return sendJson(res, 200, saveSchemaConfig("groupAdmin", await readJsonBody(req, 2 * 1024 * 1024)))
      return sendJson(res, 405, { error: "method not allowed" })
    }
    const groupAdminRoute = url.pathname.match(/^\/api\/groups\/([^/]+)\/admin$/)
    if (groupAdminRoute) {
      const groupId = groupAdminRoute[1]!
      if (req.method === "GET") return sendJson(res, 200, buildGroupAdminView(groupId, loadPluginSettings()))
      if (req.method === "PUT") return sendJson(res, 200, saveGroupAdminConfig(groupId, await readJsonBody(req, 2 * 1024 * 1024)))
      return sendJson(res, 405, { error: "method not allowed" })
    }
    const policyRoute = url.pathname.match(/^\/api\/config\/(dice|tracking|memory)$/)
    if (policyRoute) {
      const key = policyRoute[1]!
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView(key))
      if (req.method === "PUT") return sendJson(res, 200, saveSchemaConfig(key, await readJsonBody(req, 2 * 1024 * 1024)))
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/config/conversation") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("conversation"))
      if (req.method === "PUT") return sendJson(res, 200, saveSchemaConfig("conversation", await readJsonBody(req, 2 * 1024 * 1024)))
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/config/reasoning") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("reasoning"))
      if (req.method === "PUT") return sendJson(res, 200, saveSchemaConfig("reasoning", await readJsonBody(req, 2 * 1024 * 1024)))
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/config/persona") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("persona"))
      if (req.method === "PUT") {
        const body = await readJsonBody(req, 2 * 1024 * 1024)
        return sendJson(res, 200, saveSchemaConfig("persona", body))
      }
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/config/pipeline") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("pipeline"))
      if (req.method === "PUT") {
        const body = await readJsonBody(req, 2 * 1024 * 1024)
        return sendJson(res, 200, saveSchemaConfig("pipeline", body))
      }
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/config/riskControl") {
      if (req.method === "GET") return sendJson(res, 200, schemaConfigView("riskControl"))
      if (req.method === "PUT") {
        const body = await readJsonBody(req, 2 * 1024 * 1024)
        return sendJson(res, 200, saveSchemaConfig("riskControl", body))
      }
      return sendJson(res, 405, { error: "method not allowed" })
    }
    for (const gameKind of ["turtleSoup", "umaRace", "deltaForce"] as const) {
      if (url.pathname === `/api/config/${gameKind}`) {
        if (req.method === "GET") return sendJson(res, 200, schemaConfigView(gameKind))
        if (req.method === "PUT") {
          const body = await readJsonBody(req, 2 * 1024 * 1024)
          return sendJson(res, 200, saveSchemaConfig(gameKind, body))
        }
        return sendJson(res, 405, { error: "method not allowed" })
      }
    }
    if (url.pathname === "/api/pipeline/jobs" && req.method === "GET") {
      return sendJson(res, 200, await pipelineJobsView(Object.fromEntries(url.searchParams)))
    }
    if (url.pathname === "/api/persona/library") {
      if (req.method === "GET") return sendJson(res, 200, personaLibraryView())
      if (req.method === "PUT") {
        const body = await readJsonBody(req, 4 * 1024 * 1024)
        return sendJson(res, 200, savePersonaLibrary(body))
      }
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/persona/accounts") {
      return sendJson(res, 200, { accounts: await listBotAccounts() })
    }
    if (url.pathname === "/api/accounts/action" && req.method === "POST") {
      const body = await readJsonBody(req, 64 * 1024)
      return sendJson(res, 200, await handleAccountAction(body))
    }
    if (url.pathname === "/api/accounts/add" && req.method === "POST") {
      const body = await readJsonBody(req, 64 * 1024)
      return sendJson(res, 200, await handleAddAccount(body))
    }
    if (url.pathname === "/api/image/providers") {
      return sendJson(res, 200, imageProviderOverview())
    }
    if (url.pathname === "/api/image/history") {
      return sendJson(res, 200, listDrawHistory())
    }
    if (url.pathname === "/api/image/cancel" && req.method === "POST") {
      let cancelled = 0
      for (const signal of imageJobSignals) { if (signal.owner === (session?.username || "token")) { signal.abort(); cancelled++ } }
      return sendJson(res, 200, { ok: true, cancelled })
    }
    if (url.pathname === "/api/image/generate" || url.pathname === "/api/image/edit") {
      if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" })
      const mode = url.pathname.endsWith("/edit") ? "edit" : "generate"
      const body = await readJsonBody(req)
      const result = await handleImageDraw(body, mode, session?.username || "token")
      return sendJson(res, 200, result)
    }
    if (url.pathname === "/api/bot/stats" && req.method === "GET") {
      const qq = String(url.searchParams.get("qq") || "").trim()
      if (!/^\d{4,12}$/.test(qq)) return sendJson(res, 400, { error: "无效的 QQ 号" })
      return sendJson(res, 200, await collectBotStats(qq))
    }
    if (url.pathname === "/api/style/overview" && req.method === "GET") {
      if (!style) return sendJson(res, 503, { error: "风格学习视图未启用" })
      const groups = await collectGroups()
      const groupIds = (groups?.groups || []).map((group: { id?: unknown }) => String(group.id || "")).filter(Boolean)
      // 附带群号→群名映射（与令牌/仿真页同一 identity 目录），风格页 tab 显示「群名（群号）」
      const groupNames: Record<string, string> = {}
      try {
        for (const group of (await collectIdentityDirectory()).groups) groupNames[group.id] = group.name
      } catch {}
      return sendJson(res, 200, { ...record(await style.overview(groupIds)), groupNames })
    }
    if (url.pathname === "/api/style/block-word" && req.method === "POST") {
      if (!style) return sendJson(res, 503, { error: "风格学习视图未启用" })
      const body = await readJsonBody(req, 8 * 1024)
      const word = String(body?.word || "").trim()
      if (!word || word.length > 20) return sendJson(res, 400, { error: "word 参数非法" })
      await style.blockWord(String(body?.group || ""), word)
      return sendJson(res, 200, { ok: true })
    }
    if (url.pathname === "/api/style/remove-rule" && req.method === "POST") {
      if (!style) return sendJson(res, 503, { error: "风格学习视图未启用" })
      const body = await readJsonBody(req, 8 * 1024)
      const kind = body?.kind === "avoid" ? "avoid" : "absorb"
      const key = String(body?.key || "")
      if (!key) return sendJson(res, 400, { error: "key 参数缺失" })
      return sendJson(res, 200, { ok: style.removeGlobalRule(kind, key) })
    }
    if (url.pathname === "/api/tokens/summary" && req.method === "GET") {
      if (!tokens) return sendJson(res, 503, { error: "令牌账本未启用" })
      // 附带群号→群名映射：令牌页的"按群/范围"直接显示群名（identity 目录 30s 缓存）
      const groupNames: Record<string, string> = {}
      try {
        for (const group of (await collectIdentityDirectory()).groups) groupNames[group.id] = group.name
      } catch {}
      return sendJson(res, 200, { ...record(tokens.summary()), groupNames })
    }
    if (url.pathname === "/api/tokens/series" && req.method === "GET") {
      if (!tokens) return sendJson(res, 503, { error: "令牌账本未启用" })
      const hours = Math.min(24 * 30, Math.max(1, Number(url.searchParams.get("hours")) || 24))
      return sendJson(res, 200, { hours, buckets: tokens.series(hours) })
    }
    if (url.pathname === "/api/tokens/recent" && req.method === "GET") {
      if (!tokens) return sendJson(res, 503, { error: "令牌账本未启用" })
      return sendJson(res, 200, { rows: tokens.recent(Math.min(500, Number(url.searchParams.get("limit")) || 50)) })
    }
    if (url.pathname === "/api/simulation/overview" && req.method === "GET") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      // 附带群号→群名映射：群表直接显示群名（identity 目录 30s 缓存）
      const groupNames: Record<string, string> = {}
      try {
        for (const group of (await collectIdentityDirectory()).groups) groupNames[group.id] = group.name
      } catch {}
      return sendJson(res, 200, { ...record(await simulation.overview()), groupNames })
    }
    if (url.pathname === "/api/simulation/group" && req.method === "GET") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      const groupId = String(url.searchParams.get("group") || "")
      if (!/^\d{1,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) return sendJson(res, 400, { error: "group 参数必须是群号或会话地址" })
      return sendJson(res, 200, await simulation.describeGroup(groupId))
    }
    if (url.pathname === "/api/simulation/group" && req.method === "POST") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      const body = await readJsonBody(req, 8 * 1024)
      const groupId = String(body?.group || "")
      const action = String(body?.action || "")
      if (!/^\d{1,12}$/.test(groupId) && !decodeSimulationAddressKey(groupId)) return sendJson(res, 400, { error: "group 必须是群号或会话地址" })
      if (!["enable", "disable", "reset", "initial-prompt", "budget", "turns", "reply-mode", "character", "activity"].includes(action)) return sendJson(res, 400, { error: "action 必须是 enable|disable|reset|initial-prompt|budget|turns|reply-mode|character|activity" })
      if (action === "activity") {
        if (typeof simulation.controlActivity !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持角色活动管理" })
        if (Object.keys(record(body)).some(key => !["group", "action", "operation", "id", "payload"].includes(key))) return sendJson(res, 400, { error: "角色活动操作含未知字段" })
        const operation = body?.operation
        const operations = ["work-archive", "work-restore", "work-delete", "subscription-pause", "subscription-resume", "subscription-remove", "shared-approve", "shared-delete", "reflection-reset"] as const
        if (typeof operation !== "string" || !operations.includes(operation as typeof operations[number])) return sendJson(res, 400, { error: "operation 不是有效角色活动操作" })
        const id = body?.id
        if (operation === "reflection-reset" ? id !== undefined : typeof id !== "string" || !id.trim() || id !== id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id)) return sendJson(res, 400, { error: operation === "reflection-reset" ? "reflection-reset 不接受 id" : "id 必须是非空、至多 200 字符的记录标识" })
        const payload = body?.payload
        if (operation === "work-restore") {
          if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length !== 1 || !Number.isSafeInteger(record(payload).revision) || Number(record(payload).revision) < 1) return sendJson(res, 400, { error: "work-restore 只接受 payload.revision 正整数" })
        } else if (payload !== undefined) return sendJson(res, 400, { error: "此操作不接受 payload" })
        const message = await simulation.controlActivity(groupId, operation as typeof operations[number], typeof id === "string" ? id : undefined, payload === undefined ? undefined : record(payload))
        return sendJson(res, 200, { ok: true, message })
      }
      if (action === "character") {
        if (typeof simulation.controlCharacter !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持角色管理" })
        const operation = body?.operation
        if (typeof operation !== "string" || !["pause", "resume", "cancel-goal", "pause-goal", "resume-goal", "delete-memory"].includes(operation)) {
          return sendJson(res, 400, { error: "operation 必须是 pause|resume|cancel-goal|pause-goal|resume-goal|delete-memory" })
        }
        const needsId = operation !== "pause" && operation !== "resume"
        const id = body?.id
        if (needsId ? (typeof id !== "string" || !id.trim() || id.length > 200 || id !== id.trim()) : id !== undefined) {
          return sendJson(res, 400, { error: needsId ? "id 必须是非空、至多 200 字符的记录标识" : "pause/resume 不接受 id" })
        }
        const message = await simulation.controlCharacter(groupId, operation as "pause" | "resume" | "cancel-goal" | "pause-goal" | "resume-goal" | "delete-memory", needsId ? String(id) : undefined)
        return sendJson(res, 200, { ok: true, message })
      }
      if (action === "initial-prompt") {
        const text = typeof body?.text === "string" ? body.text.slice(0, 2000) : ""
        return sendJson(res, 200, { ok: true, message: await simulation.setInitialPrompt(groupId, text) })
      }
      if (action === "reply-mode") {
        if (typeof simulation.setReplyMode !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持回复模式编辑" })
        const mode = String(body?.mode || "")
        if (!["atOnly", "auto", "active"].includes(mode)) return sendJson(res, 400, { error: "mode 必须是 atOnly|auto|active" })
        return sendJson(res, 200, { ok: true, message: await simulation.setReplyMode!(groupId, mode as "atOnly" | "auto" | "active") })
      }
      if (action === "budget" || action === "turns") {
        if (action === "budget" && typeof simulation.setGroupBudget !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持预算编辑" })
        if (action === "turns" && typeof simulation.setGroupTurnsCap !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持回合上限编辑" })
        const cap = Number(body?.cap)
        if (!Number.isFinite(cap) || cap < -1 || cap > 10000) return sendJson(res, 400, { error: "cap 必须是 -1~10000（-1=不限，0=清除按群覆盖）" })
        const message = action === "budget" ? await simulation.setGroupBudget!(groupId, cap) : await simulation.setGroupTurnsCap!(groupId, cap)
        return sendJson(res, 200, { ok: true, message })
      }
      return sendJson(res, 200, { ok: true, detail: await simulation.setGroup(groupId, action) })
    }
    if (url.pathname === "/api/person-profiles" && req.method === "GET") {
      if (!simulation || typeof simulation.listPersonProfiles !== "function") return sendJson(res, 503, { error: "仿真运行时未接入或版本过旧" })
      return sendJson(res, 200, { profiles: await simulation.listPersonProfiles() })
    }
    if (url.pathname === "/api/person-profiles/delete" && req.method === "POST") {
      if (!simulation || typeof simulation.deletePersonProfile !== "function") return sendJson(res, 503, { error: "仿真运行时未接入或版本过旧" })
      const body = await readJsonBody(req, 8 * 1024)
      const userId = String(body?.userId || "")
      if (!/^\d{4,12}$/.test(userId)) return sendJson(res, 400, { error: "userId 必须是 QQ 号" })
      return sendJson(res, 200, { ok: true, message: await simulation.deletePersonProfile(userId) ? `已删除 ${userId} 的全部跨群记忆（档案+全局好感）` : "删除失败" })
    }
    if (url.pathname === "/api/person-profiles/delete-field" && req.method === "POST") {
      if (!simulation || typeof simulation.deletePersonProfileField !== "function") return sendJson(res, 503, { error: "仿真运行时未接入或版本过旧" })
      const body = await readJsonBody(req, 8 * 1024)
      const userId = String(body?.userId || "")
      const field = String(body?.field || "")
      if (!/^\d{4,12}$/.test(userId)) return sendJson(res, 400, { error: "userId 必须是 QQ 号" })
      if (!["name", "interests", "taboos", "traits", "facts"].includes(field)) return sendJson(res, 400, { error: "field 必须是 name|interests|taboos|traits|facts" })
      const result = await simulation.deletePersonProfileField(userId, field, body?.value === undefined ? undefined : String(body.value))
      return sendJson(res, 200, { ok: true, profile: result })
    }
    if (url.pathname === "/api/trusteeship/overview" && req.method === "GET") {
      if (!trusteeship) return sendJson(res, 503, { error: "托付数据运行时未接入控制台" })
      return sendJson(res, 200, await trusteeship.overview())
    }
    if (url.pathname === "/api/trusteeship/commitment-cancel" && req.method === "POST") {
      if (!trusteeship) return sendJson(res, 503, { error: "托付数据运行时未接入控制台" })
      const body = await readJsonBody(req, 8 * 1024)
      const id = String(body?.id || "")
      if (!/^cmt_\d{10,15}_(?:\d{4,12}_[0-9a-f]{6}|[0-9a-f]{32})$/.test(id)) return sendJson(res, 400, { error: "id 必须是完整的承诺 id（cmt_开头）" })
      const ok = await trusteeship.cancelCommitment(id)
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true, message: `已取消承诺 ${id}` } : { error: "承诺不存在或已不在活跃清单" })
    }
    if (url.pathname === "/api/trusteeship/delegated-delete" && req.method === "POST") {
      if (!trusteeship) return sendJson(res, 503, { error: "托付数据运行时未接入控制台" })
      const body = await readJsonBody(req, 8 * 1024)
      const groupId = String(body?.groupId || "")
      const id = String(body?.id || "")
      const scopeKey = body?.scopeKey
      if (scopeKey === undefined) {
        if (!/^\d{5,12}$/.test(groupId)) return sendJson(res, 400, { error: "groupId 必须是群号" })
      } else {
        const scope = typeof scopeKey === "string" ? decodeAgentConversationKey(scopeKey) : null
        if (scope?.target.kind !== "group" || scope.target.id !== groupId) return sendJson(res, 400, { error: "托付记忆分区无效" })
      }
      if (!/^dlg_\d{10,15}_(?:\d{4,12}_[0-9a-f]{6}|[0-9a-f]{32})$/.test(id)) return sendJson(res, 400, { error: "id 必须是完整的托付记忆 id（dlg_开头）" })
      const ok = await trusteeship.deleteDelegated(groupId, id, typeof scopeKey === "string" ? scopeKey : undefined)
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true, message: "已删除该条托付记忆" } : { error: "托付记忆不存在" })
    }
    if (url.pathname === "/api/trusteeship/faillog-clear" && req.method === "POST") {
      if (!trusteeship) return sendJson(res, 503, { error: "托付数据运行时未接入控制台" })
      await trusteeship.clearFailLog()
      return sendJson(res, 200, { ok: true, message: "已清空失败记录（哨兵告警将自动消除）" })
    }
    if (url.pathname === "/api/health/alerts" && req.method === "GET") {
      if (!simulation || typeof simulation.getHealthAlerts !== "function") return sendJson(res, 200, { alerts: [], checkedAt: 0 })
      return sendJson(res, 200, await simulation.getHealthAlerts!())
    }
    if (url.pathname === "/api/life/overview" && req.method === "GET") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      return sendJson(res, 200, await simulation.lifeOverview!())
    }
    if (url.pathname === "/api/life/rhythm" && req.method === "POST") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      const body = await readJsonBody(req, 4 * 1024)
      const from = Math.floor(Number(body?.sleepFrom)), to = Math.floor(Number(body?.sleepTo))
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > 23 || to < 1 || to > 24 || to <= from) {
        return sendJson(res, 400, { error: "sleepFrom 0-23 / sleepTo 1-24 且 to > from" })
      }
      return sendJson(res, 200, { ok: true, message: await simulation.setLifeRhythm!(from, to) })
    }
    if (url.pathname === "/api/simulation/budget-default" && req.method === "POST") {
      if (!simulation) return sendJson(res, 503, { error: "仿真运行时未接入控制台" })
      if (typeof simulation.setDefaultBudget !== "function") return sendJson(res, 503, { error: "仿真运行时版本过旧，不支持预算编辑" })
      const body = await readJsonBody(req, 8 * 1024)
      const cny = Number(body?.cny)
      if (!Number.isFinite(cny) || cny < 0 || cny > 10000) return sendJson(res, 400, { error: "cny 必须是 0~10000 的金额（0=恢复配置文件默认）" })
      return sendJson(res, 200, { ok: true, message: await simulation.setDefaultBudget(cny) })
    }
    if (url.pathname === "/api/groups" && req.method === "GET") {
      return sendJson(res, 200, await collectGroups())
    }
    if (url.pathname === "/api/identities" && req.method === "GET") {
      return sendJson(res, 200, await collectIdentityDirectory())
    }
    if (url.pathname === "/api/observe/summary" && req.method === "GET") {
      return sendJson(res, 200, collectObserveSummary())
    }
    if (url.pathname === "/api/qzone/bots" && req.method === "GET") {
      return sendJson(res, 200, await proxyQzoneApi("/api/bots"))
    }
    if (url.pathname === "/api/qzone/publish" && req.method === "POST") {
      const body = await readJsonBody(req, 256 * 1024)
      return sendJson(res, 200, await proxyQzoneApi("/api/publish", { method: "POST", body }))
    }
    if (url.pathname === "/api/ai/config") {
      if (req.method === "GET") return sendJson(res, 200, aiConfigOverview())
      if (req.method === "PUT") {
        const body = await readJsonBody(req, 2 * 1024 * 1024)
        return sendJson(res, 200, saveAiProviders(body.configKey, body.providers, body.revision))
      }
      return sendJson(res, 405, { error: "method not allowed" })
    }
    if (url.pathname === "/api/ai/probe" && req.method === "POST") {
      const body = await readJsonBody(req, 64 * 1024)
      return sendJson(res, 200, await probeAiSection(body.configKey))
    }
    if (url.pathname === "/api/ai/probe-provider" && req.method === "POST") {
      const body = await readJsonBody(req, 64 * 1024)
      return sendJson(res, 200, await probeAiProvider(body.configKey, body.provider))
    }
  } catch (error) {
    return sendJson(res, Number(record(error).status) || 500, {
      error: String(record(error).message || error || "未知错误"),
      attempts: record(error).attempts,
      tookMs: record(error).tookMs
    })
  }

  sendJson(res, 404, { error: "not found" })
}

const server = http.createServer((req, res) => {
  void handleRequest(req, res).catch(() => {
    if (res.writableEnded || res.destroyed) return
    if (res.headersSent) { res.destroy(); return }
    sendJson(res, 500, { error: "请求处理失败" })
  })
})

function listen() { server.listen(PORT, HOST, () => {
  console.log(`[shiloh-console] listening on http://${HOST}:${(server.address() as import("node:net").AddressInfo).port} (token: ${TOKEN.slice(0, 4)}****, users: ${loadUserStore().users.length})`)
  console.log(`[shiloh-console] draw dir: ${DRAW_DIR}`)
})
}
return {server,listen}
}
