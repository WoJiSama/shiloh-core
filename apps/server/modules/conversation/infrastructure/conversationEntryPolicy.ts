import type {ConversationEvent,ConversationState} from '../application/smartConversation.js'
import {evaluatePrivateChatGate,type PrivateConfig} from '../domain/privateChat.js'
import {summarizeForLog,messageQuotesUser} from '../../../../../plugins/channel-qq/modules/conversation/domain/messageContext.js'
import {messageMentionsUser} from '../../../../../plugins/channel-qq/modules/conversation/domain/mentionTargets.js'
import {normalizeIntentText,isImageGenerationRequest,isImageCompositionEditRequest,isImageAnalysisRequest,isRealtimeInfoRequest,isExplicitSearchRequest,isExplicitToolIntent} from '../../../../../packages/plugin-sdk/modules/conversation/domain/messageIntent.js'
import type {ForbiddenConfig} from '../domain/forbiddenWordGuard.js'
import {renderPersonaTemplate,type PersonaText} from '../../../../../packages/plugin-sdk/modules/conversation/domain/personaSource.js'
export interface EntryEvent extends Omit<ConversationEvent,'group_id'|'_triggerContext'|'reply'> {group_id?:string|number;reply?:unknown;isMaster?:boolean;_triggerContext?:{mode?:string;gateDecision?:string;gateReason?:string;phase?:string}}
type ScopedEntryEvent=Omit<EntryEvent,'reply'|'_triggerContext'> & {group_id:string|number}
function scopeEvent(e:EntryEvent & {group_id:string|number}):ScopedEntryEvent {
 const {reply,_triggerContext,...scope}=e
 const {self_id,bot,_agentBinding}=e
 return {...scope,...(self_id===undefined?{}:{self_id}),...(bot?{bot}:{}),...(_agentBinding?{_agentBinding}:{})}
}
function hasEntryGroup(e:EntryEvent):e is EntryEvent & {group_id:string|number}{return typeof e.group_id==='string'||typeof e.group_id==='number'}
export interface EntryHost {
 config:{privateChat?:PrivateConfig;forbiddenWords?:ForbiddenConfig & {replyText?:string};triggerPrefixes:string[];torrentDownload?:{autoDetect?:boolean};userBlacklist?:{enabled?:boolean;users?:unknown[]}};
 isCommand(e:EntryEvent):boolean;isUserBlacklisted(e:EntryEvent):boolean;handleForbiddenWordHit(e:EntryEvent):boolean;handleTool(e:EntryEvent):Promise<unknown>;
 cancelPendingConversation(groupId:string|number,e:ScopedEntryEvent):void;sendObservedReply(e:EntryEvent,text:string,quote:boolean,kind:string):Promise<unknown>;
 getPersonaFor(e:EntryEvent):PersonaText;getSmartState(groupId:string|number,e:ScopedEntryEvent):ConversationState
}
export interface EntryPorts {
 logger:{info(message:string):void;warn(message:string):void;mark(message:string):void};bot():{uin?:string|number};
 anchorEventConversation(e:EntryEvent):unknown;findForbiddenWord(text:string,config?:ForbiddenConfig):string|null;chatScopeKey(e:EntryEvent):string;markConversationInterrupted(key:string):unknown;
 resolveNaturalDeltaForceToolCall(text:string):unknown;shouldUseExcelWorkbookTool(text:string):boolean;extractValidBtihMagnetUri(text:string):unknown
}
export function createConversationEntryPolicy(ports:EntryPorts) {
const {logger,anchorEventConversation,findForbiddenWord,chatScopeKey,markConversationInterrupted,resolveNaturalDeltaForceToolCall,shouldUseExcelWorkbookTool,extractValidBtihMagnetUri}=ports

async function handlePrivateChat(host:EntryHost,e:EntryEvent) {
    if (host.isCommand(e)) return false // #指令仍走指令规则(人设列表等本就支持私聊)
    const gate = evaluatePrivateChatGate({ config: host.config, e, isMaster: e?.isMaster === true })
    if (!gate.allowed) {
      if (gate.reason === "disabled" || gate.reason === "master_only" || gate.reason === "not_allowed") {
        logger.info(`[私聊] user=${e.user_id} 忽略(${gate.reason})`)
      }
      return false
    }
    if (host.isUserBlacklisted(e)) return false
    if (host.handleForbiddenWordHit(e)) return false
    anchorEventConversation(e)
    e._triggerContext = { mode: "private_chat" }
    logger.info(`[私聊] user=${e.user_id} 进入私聊回合 msg="${summarizeForLog(e.msg || "")}"`)
    return await host.handleTool(e)
  }

function handleForbiddenWordHit(host:EntryHost,e:EntryEvent) {
    const cfg = host.config?.forbiddenWords
    if (cfg?.enabled === false) return false
    const text = String(e?.msg || e?.raw_message || "")
    const word = findForbiddenWord(text, cfg)
    if (!word) return false
    const scopeKey = chatScopeKey(e)
    markConversationInterrupted(scopeKey)
    if (hasEntryGroup(e)) host.cancelPendingConversation(e.group_id, scopeEvent(e))
    logger.mark(`[违禁词] scope=${scopeKey} user=${e?.user_id} word=${word} 已中断当前对话 msg="${summarizeForLog(text)}"`)
    const replyText = String(cfg?.replyText || "").trim()
    if (replyText) {
      host.sendObservedReply(e, renderPersonaTemplate(replyText, host.getPersonaFor(e)), false, "forbidden_notice")
        .catch(error => logger.warn(`[违禁词] 提示语发送失败: ${error instanceof Error ? error.message : String(error)}`))
    }
    return true
  }

function checkTriggers(host:EntryHost,e:EntryEvent) {
    try {
      const hasMessage = e.msg && typeof e.msg === "string" &&
        host.config.triggerPrefixes.some(p => p && String(e.msg).toLowerCase().includes(p.toLowerCase()))

      const botId = e?.bot?.uin || ports.bot().uin
      const hasAt = messageMentionsUser(e, botId)
      const hasReplyToBot = messageQuotesUser({...(e.source?{source:e.source}:{}),...(e.message?{message:e.message}:{})}, botId)

      return Boolean(hasMessage || hasAt || hasReplyToBot)
    } catch {
      return false
    }
  }

function isLikelyToolRequestText(host:EntryHost,text = "") {
    const content = normalizeIntentText(text)
    if (!content) return false
    return Boolean(
      isImageGenerationRequest(content) ||
      isImageCompositionEditRequest(content) ||
      isImageAnalysisRequest(content) ||
      isRealtimeInfoRequest(content) ||
      isExplicitSearchRequest(content) ||
      isExplicitToolIntent(content) ||
      resolveNaturalDeltaForceToolCall(content) ||
      shouldUseExcelWorkbookTool(content)
    )
  }

function isAutomaticTorrentDownloadEvent(host:EntryHost,e:EntryEvent) {
    if (!e?.group_id || String(e?.user_id || "") === String(e?.self_id || e?.bot?.uin || ports.bot().uin || "")) return false
    if (host.config?.torrentDownload?.autoDetect === false) return false
    return Boolean(extractValidBtihMagnetUri(e?.msg || ""))
  }

function isCommand(host:EntryHost,e:EntryEvent) {
    return e.msg?.startsWith("#") === true
  }

function isUserBlacklisted(host:EntryHost,e:EntryEvent) {
    const blacklist = host.config?.userBlacklist
    if (!blacklist?.enabled) return false
    const userId = e?.user_id
    if (userId === undefined || userId === null) return false
    const users = Array.isArray(blacklist.users) ? blacklist.users : []
    return users.some(id => String(id).trim() === String(userId))
  }

return {handlePrivateChat,handleForbiddenWordHit,checkTriggers,isLikelyToolRequestText,isAutomaticTorrentDownloadEvent,isCommand,isUserBlacklisted}
}
