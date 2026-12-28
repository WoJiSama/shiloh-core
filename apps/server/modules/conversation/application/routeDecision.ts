import {resolveForcedReactionEmoji,suppressEmojiByCooldown,pickForcedReplyLayout} from '../domain/emojiToolPolicy.js'
import type {ToolDefinition,ToolCall,SemanticDecision,SemanticMember,ToolSemanticContext,ExecutionAvatar,ToolIntentContext} from '../../../../../packages/plugin-sdk/contracts/toolExecution.js'
interface Reaction {replies:string[];tags:string[];useCases:string[]}
interface RoutePorts {
 resolveDeterministicToolIntent(text:string,tools:string[],context:ToolIntentContext):SemanticDecision|null;
}
interface RoutedCall {tools:ToolDefinition[];toolName:string;toolCall:ToolCall;intent?:string|undefined}
interface RouteDecision {toolNames?:string[];toolChoiceName?:string;forcedToolCallParams?:Record<string,unknown>;toolCall?:ToolCall;tools?:ToolDefinition[];toolDecision?:SemanticDecision|undefined;noTools?:boolean;lock?:boolean;appendAvatarLink?:string|number;log?:string;logParams?:unknown;abort?:string;warn?:string;intent?:string|undefined;silent?:boolean}
export interface RouteContext {
 intentText:string;groupId:string|number;userId:string|number;botName:string;botId?:string|number;emojiCooldownMs:number;rawMsg:string;args:string;modelIntent?:string;
 memberMap?:Map<number,SemanticMember>|undefined;config?:{forcedAvatarMode?:boolean};excelToolIntent?:boolean;excelToolParams?:Record<string,unknown>|null;images:string[];videos:string[];
 hasExcelContext?:boolean;hasPixivSearchSession?:boolean;groupWorkflowPrompt?:string;
 session:{tools?:ToolDefinition[];avatarEditBase?:{images:string[];promptHint?:string};avatarInspection?:{images:string[];prompt:string};imageVerificationNeedsSearch?:boolean;imageVerificationMode?:string;recentImageContinuation?:{image:string};avatarDrawReference?:ExecutionAvatar|undefined;atQq?:(string|number)[];groupContextAssets?:{replyTargetUserId?:string|number};memberMap?:Map<number,SemanticMember>;editAssets?:{promptHint?:string};groupUserMessages:{content?:unknown}[]};
 applyTools(names:string[]):ToolDefinition[];promptContext():ToolSemanticContext;imageGenerationReferenceImages():string[];log(message:string):void;
 helpers:{resolveSingularOwnerMention(text:string,members:Map<number,SemanticMember>|undefined):{targetUserId:string|number;message:string}|null;resolveForcedReplyTextRate(groupId:string|number):Promise<number>;buildImageEditPrompt(context:ToolSemanticContext):string;resolveContextualDrawGeneration(context:ToolSemanticContext & {avatarDrawReference?:ExecutionAvatar|undefined}):{prompt:string;reason:string}|null;buildImageGenerationPrompt(context:ToolSemanticContext & {avatarDrawReference?:ExecutionAvatar|undefined}):string;buildToolCallFromDecision(decision:SemanticDecision,context:ToolSemanticContext & {avatarDrawReference?:ExecutionAvatar|undefined}):RoutedCall|null;classifySemanticToolIntent(context:ToolSemanticContext & {avatarDrawReference?:ExecutionAvatar|undefined;groupWorkflowPrompt?:string|undefined}):Promise<SemanticDecision|null>;semanticSessionTools():ToolDefinition[];buildForcedToolCall(name:string,params:Record<string,unknown>):ToolCall}
}
// 工具路由决策表:原 apps/test.js 主链路里 16 个顺序 if 块的忠实转写。
// 第一刀原则:只搬家、不调序——每条规则的判定条件、工具选择、锁语义、日志
// 与原代码逐字等价;唯一删除的是原 4905-4918 的"识图强制路由"重复块
// (与 4747 块逐字相同,且因 toolChoice 守卫永不触发,属复制粘贴死代码)。
//
// 规则求值协议(与原 if 块语义一一对应):
// - guard: "both" = !toolScopeLocked && toolChoice==="auto"(标准守卫);
//          "auto" = 仅 toolChoice==="auto"(原 Excel 块的写法);
//          "unlocked" = 仅 !toolScopeLocked(原头像编辑模式/导图块的写法)。
// - evaluate 返回 decision 或 null;decision:
//   { toolChoiceName, forcedToolCallParams | toolCall, tools(直接数组) | toolNames(getToolsByName),
//     lock, lockOnlyWithToolChoice, sessionPatch, appendAvatarLink, log, logParams, abort, intent }
// - 原代码中"先 session.tools = getToolsByName(...),工具存在才设 toolChoice"的次序
//   由 evaluate 内调用 ctx.applyTools(names) 保留:applyTools 返回工具数组并写入 session.tools。
import { isImageAnalysisRequest, isImageCompositionEditRequest, getImageVerificationMode, normalizeIntentText, isRealtimeInfoRequest, isExplicitSearchRequest } from "../../../../../packages/plugin-sdk/modules/conversation/domain/messageIntent.js"
import { looksLikeImageVerificationRequest } from "../../../../../packages/plugin-sdk/modules/image/domain/imageRequestGuard.js"
import { shouldPreferImageGeneration } from "../../../../../packages/plugin-sdk/modules/image/domain/imageTaskPolicy.js"
import {isExplicitNoToolAction} from '../../../../../plugins/channel-qq/modules/conversation/domain/toolActionPolicy.js'




export function createRouteDecision(ports:RoutePorts) {
const {resolveDeterministicToolIntent}=ports
// 从 apps/test.js 原样迁出:识图请求是否需要在视觉之后接搜索
function getImageAnalysisToolNames(text = "") {
  const content = normalizeIntentText(text)
  const shouldAllowSearchAfterVision =
    looksLikeImageVerificationRequest(content) ||
    isRealtimeInfoRequest(content) ||
    isExplicitSearchRequest(content)
  return shouldAllowSearchAfterVision
    ? ["googleImageAnalysisTool", "searchInformationTool"]
    : ["googleImageAnalysisTool"]
}

const ROUTE_RULES: {name:string;guard:"auto"|"both"|"unlocked";evaluate(context:RouteContext):RouteDecision|null|Promise<RouteDecision|null>}[] = [
  {
    name: "singularOwnerMention",
    guard: "auto",
    evaluate(ctx) {
      const mention = ctx.helpers.resolveSingularOwnerMention(ctx.intentText, ctx.memberMap)
      if (!mention) return null
      return {
        toolNames: ["mentionMembersTool"],
        toolChoiceName: "mentionMembersTool",
        forcedToolCallParams: { targets: [mention.targetUserId], message: mention.message },
        lock: true,
        log: `[工具快路] group=${ctx.groupId} 单数群主请求精确艾特 owner=${mention.targetUserId}`
      }
    }
  },
  {
    name: "forcedReactionEmoji",
    guard: "both",
    async evaluate(ctx) {
      const reaction = resolveForcedReactionEmoji(ctx.intentText)
      if (!reaction) return null
      if (suppressEmojiByCooldown(ctx.intentText, ctx.groupId, ctx.emojiCooldownMs)) return null
      const tools = ctx.applyTools(["sendLocalEmojiTool"])
      if (!tools?.length) return { silent: true }
      // 强制路配文：从规则配文池抽样（不加模型调用）；该群裸表情占比高时配文率自适应下降
      const forcedTextRate = await ctx.helpers.resolveForcedReplyTextRate(ctx.groupId)
      const forcedLayout = pickForcedReplyLayout({ replies: reaction.replies, textRate: forcedTextRate })
      return {
        toolChoiceName: "sendLocalEmojiTool",
        forcedToolCallParams: {
          tags: reaction.tags,
          useCases: reaction.useCases,
          leadText: forcedLayout.leadText
        },
        lock: true,
        log: `[表情包快路] group=${ctx.groupId} 强制发送反应表情 tags=${reaction.tags.join(",")} layout=${forcedLayout.layout}${forcedLayout.leadText ? ` lead="${forcedLayout.leadText}"` : ""}`
      }
    }
  },
  {
    name: "excelWorkbook",
    guard: "auto",
    evaluate(ctx) {
      if (!ctx.excelToolIntent) return null
      const tools = ctx.applyTools(["excelWorkbookTool"])
      if (!tools?.length) return { silent: true }
      if (ctx.excelToolParams) {
        return {
          toolChoiceName: "excelWorkbookTool",
          forcedToolCallParams: ctx.excelToolParams,
          lock: true,
          log: `[工具快路] group=${ctx.groupId} 直接执行 excelWorkbookTool params=${JSON.stringify(ctx.excelToolParams)}`
        }
      }
      // Excel 开放式任务:锁工具范围但保持 tool_choice=auto(原块 4693 的锁语义)
      return {
        lock: true,
        log: `[工具选择] group=${ctx.groupId} Excel 开放式任务仅开放 excelWorkbookTool 并保持 tool_choice=auto`
      }
    }
  },
  {
    name: "videoAnalysis",
    guard: "both",
    evaluate(ctx) {
      if (!(ctx.videos?.length >= 1)) return null
      const tools = ctx.applyTools(["videoAnalysisTool"])
      if (!tools?.length) return { silent: true }
      return { toolChoiceName: "videoAnalysisTool" }
    }
  },
  {
    name: "forcedAvatarMode",
    guard: "unlocked",
    evaluate(ctx) {
      if (!ctx.config?.forcedAvatarMode || !ctx.rawMsg?.includes("头像编辑")) return null
      const tools = ctx.applyTools(["googleImageEditTool"])
      if (!tools?.length) return { silent: true }
      return { toolChoiceName: "googleImageEditTool", appendAvatarLink: ctx.userId }
    }
  },
  {
    name: "avatarEditBase",
    guard: "both",
    async evaluate(ctx) {
      if (!ctx.session?.avatarEditBase?.images?.length) return null
      const tools = ctx.applyTools(["googleImageEditTool"])
      if (!tools?.length) return { silent: true }
      return {
        toolChoiceName: "googleImageEditTool",
        forcedToolCallParams: {
          images: ctx.images,
          prompt: [
            ctx.helpers.buildImageEditPrompt(ctx.promptContext()),
            ctx.session.avatarEditBase.promptHint
          ].filter(Boolean).join("\n")
        },
        log: `[工具选择] group=${ctx.groupId} 强制使用 googleImageEditTool 处理群友头像编辑请求`
      }
    }
  },
  {
    name: "avatarInspection",
    guard: "both",
    evaluate(ctx) {
      if (!ctx.session?.avatarInspection?.images?.length) return null
      const tools = ctx.applyTools(["googleImageAnalysisTool"])
      if (!tools?.length) return { silent: true }
      return {
        toolChoiceName: "googleImageAnalysisTool",
        forcedToolCallParams: {
          images: ctx.session.avatarInspection.images,
          prompt: ctx.session.avatarInspection.prompt
        },
        log: `[工具选择] group=${ctx.groupId} 强制使用 googleImageAnalysisTool 处理头像识别请求`
      }
    }
  },
  {
    name: "mindMap",
    guard: "unlocked",
    evaluate(ctx) {
      if (!(ctx.rawMsg?.includes("导图") || ctx.rawMsg?.includes("思维导图"))) return null
      const tools = ctx.applyTools(["aiMindMapTool"])
      if (!tools?.length) return { silent: true }
      return { toolChoiceName: "aiMindMapTool" }
    }
  },
  {
    name: "imageAnalysis",
    guard: "both",
    evaluate(ctx) {
      if (!(ctx.images?.length && (isImageAnalysisRequest(ctx.intentText) || ctx.modelIntent === "image_analysis"))) return null
      const imageAnalysisToolNames = getImageAnalysisToolNames(ctx.intentText)
      ctx.applyTools(imageAnalysisToolNames)
      // 与原块一致:核实模式标记在工具存在性判定之前写入 session
      ctx.session.imageVerificationNeedsSearch = imageAnalysisToolNames.includes("searchInformationTool")
      ctx.session.imageVerificationMode = getImageVerificationMode(ctx.intentText)
      if (!ctx.session.tools?.length) return { silent: true }
      return {
        toolChoiceName: "googleImageAnalysisTool",
        forcedToolCallParams: {
          images: ctx.images,
          prompt: ctx.intentText || ctx.args || ctx.rawMsg || "请识别这张图片里有什么内容，并用中文简洁描述。"
        },
        log: `[工具选择] group=${ctx.groupId} 强制使用 googleImageAnalysisTool 处理识图请求`
      }
    }
  },
  {
    name: "recentImageContinuation",
    guard: "both",
    async evaluate(ctx) {
      if (!(ctx.session?.recentImageContinuation?.image && ctx.modelIntent !== "image_analysis")) return null
      const tools = ctx.applyTools(["googleImageEditTool"])
      if (!tools?.length) return { silent: true }
      return {
        toolChoiceName: "googleImageEditTool",
        forcedToolCallParams: {
          images: ctx.images,
          prompt: ctx.helpers.buildImageEditPrompt(ctx.promptContext())
        },
        log: `[工具选择] group=${ctx.groupId} 最近成图续改强制使用 googleImageEditTool`
      }
    }
  },
  {
    name: "contextualDraw",
    guard: "both",
    evaluate(ctx) {
      const drawCall = ctx.helpers.resolveContextualDrawGeneration({
        ...ctx.promptContext(),
        images: ctx.imageGenerationReferenceImages(),
        avatarDrawReference: ctx.session.avatarDrawReference
      })
      if (!drawCall) return null
      const tools = ctx.applyTools(["bananaTool"])
      if (!tools?.length) return { silent: true }
      return {
        toolChoiceName: "bananaTool",
        forcedToolCallParams: {
          prompt: drawCall.prompt,
          images: ctx.imageGenerationReferenceImages()
        },
        log: `[工具选择] group=${ctx.groupId} 上下文衔接使用 bananaTool reason=${drawCall.reason}`
      }
    }
  },
  {
    name: "explicitImageGeneration",
    guard: "both",
    async evaluate(ctx) {
      const preferImageGeneration = ctx.modelIntent === "image_generate" || (
        !(ctx.modelIntent === "image_edit" || ctx.modelIntent === "image_analysis") &&
        shouldPreferImageGeneration(ctx.intentText, {
          hasImages: ctx.imageGenerationReferenceImages().length > 0,
          hasRecentBotImage: Boolean(ctx.session.recentImageContinuation)
        })
      )
      if (!preferImageGeneration) return null
      // 提及了群成员(@了某人/回复某人)时让路给语义规划器:
      // 由 LLM 判断是否挂成员头像参考并分配画面角色,正则快路不再抢注。
      const mentionedMember =
        (Array.isArray(ctx.session?.atQq) && ctx.session.atQq.length > 0) ||
        Boolean(ctx.session?.groupContextAssets?.replyTargetUserId)
      if (mentionedMember) return null
      const tools = ctx.applyTools(["bananaTool"])
      if (!tools?.length) {
        // 原块 4819-4825:显式生图但没有可用渠道 → 发失败提示并终止本回合(由主链路执行)
        return { abort: "no-banana-channel", warn: `[工具选择] group=${ctx.groupId} 显式生图请求没有可用 bananaTool，拒绝降级为闲聊` }
      }
      return {
        toolChoiceName: "bananaTool",
        forcedToolCallParams: {
          prompt: ctx.helpers.buildImageGenerationPrompt({
            ...ctx.promptContext(),
            images: ctx.imageGenerationReferenceImages(),
            avatarDrawReference: ctx.session.avatarDrawReference
          }),
          images: ctx.imageGenerationReferenceImages()
        },
        log: `[工具选择] group=${ctx.groupId} 显式生图请求直接使用 bananaTool，跳过语义规划`
      }
    }
  },
  // 确定性快路必须先于语义规划器:正则清单命中即免 LLM 分类直接调用,
  // 否则"搜搜初音未来的图"这类消息会被语义分类抢先判成通用搜索。
  {
    name: "deterministicManifest",
    guard: "both",
    evaluate(ctx) {
      const decision = resolveDeterministicToolIntent(
        ctx.intentText,
        (ctx.session.tools || []).map(tool => tool?.function?.name).filter((name):name is string=>typeof name === "string"),
        { hasExcelContext: ctx.hasExcelContext === true, hasPixivSearchSession: ctx.hasPixivSearchSession === true,
          atQq: ctx.session.atQq, currentUserId: ctx.userId, replyTargetUserId: ctx.session.groupContextAssets?.replyTargetUserId,
          memberMap: ctx.memberMap || ctx.session.memberMap, rawText: ctx.rawMsg, botId: ctx.botId }
      )
      const toolCall = decision
        ? ctx.helpers.buildToolCallFromDecision(decision, ctx.promptContext())
        : null
      if (!toolCall) return null
      return {
        tools: toolCall.tools,
        toolChoiceName: toolCall.toolName,
        toolCall: toolCall.toolCall,
        toolDecision: decision || undefined,
        lock: true,
        logParams: decision?.params,
        log: `[工具兜底] group=${ctx.groupId} 使用确定性参数解析 ${toolCall.toolName} params=${JSON.stringify(decision?.params)}`
      }
    }
  },
  {
    name: "semanticPlanner",
    guard: "both",
    async evaluate(ctx) {
      const decision = await ctx.helpers.classifySemanticToolIntent({
        ...ctx.promptContext(),
        images: ctx.images,
        videos: ctx.videos,
        avatarDrawReference: ctx.session.avatarDrawReference,
        memberMap: ctx.session.memberMap,
        atQq: ctx.session.atQq,
        currentUserId: ctx.userId,
        replyTargetUserId: ctx.session?.groupContextAssets?.replyTargetUserId,
        groupWorkflowPrompt: ctx.groupWorkflowPrompt || "",
        sessionTools: ctx.helpers.semanticSessionTools()
      })
      if (decision?.intent === "chat") {
        return {
          tools: [], noTools: true, lock: true, toolDecision: decision,
          log: `[工具选择] group=${ctx.groupId} 语义规划明确选择文字回复，不开启本轮工具`
        }
      }
      const toolCall = decision?.toolName
        ? ctx.helpers.buildToolCallFromDecision(decision, {
          ...ctx.promptContext(),
          images: ctx.imageGenerationReferenceImages(),
          avatarDrawReference: ctx.session.avatarDrawReference
        })
        : null
      if (!toolCall) return null
      return {
        tools: toolCall.tools,
        toolChoiceName: toolCall.toolName,
        toolCall: toolCall.toolCall,
        toolDecision: decision || undefined,
        intent: toolCall.intent,
        log: `[工具选择] group=${ctx.groupId} 语义分类强制使用 ${toolCall.toolName} intent=${toolCall.intent}`
      }
    }
  },
  {
    name: "naturalDeltaForce",
    guard: "both",
    evaluate(ctx) {
      // 路由手术(2026-11 露营地事故):本规则曾用 /三角洲/ 等正则在规划器未出决策时
      // 强制路由,把"每天12点发三角洲密码"的定时半个意图吞掉。语义判定权归规划器/主模型,
      // 本规则退役——三角洲请求由 semanticPlanner 决策;规划器不可用时消息带候选工具与
      // disclosure 落给主模型自主调用,韧性仍在。resolveNaturalDeltaForceToolCall 仍作为
      // conversationEntryPolicy 的入口信号(hint)与 deltaForceTool 的披露说明存在。
      return null
    }
  },
  {
    name: "imageEdit",
    guard: "both",
    async evaluate(ctx) {
      if (!(ctx.images?.length && (isImageCompositionEditRequest(ctx.intentText) || ctx.modelIntent === "image_edit"))) return null
      const tools = ctx.applyTools(["googleImageEditTool"])
      if (!tools?.length) return { silent: true }
      return {
        toolChoiceName: "googleImageEditTool",
        forcedToolCallParams: {
          images: ctx.images,
          prompt: [
            ctx.helpers.buildImageEditPrompt(ctx.promptContext()),
            ctx.session.editAssets?.promptHint
          ].filter(Boolean).join("\n")
        },
        log: `[工具选择] group=${ctx.groupId} 强制使用 googleImageEditTool 处理图片编辑请求`
      }
    }
  }
]

// 顺序求值规则表。守卫语义与原 if 块一致:
// - 命中(设了 toolChoice)后,后续 "auto"/"both" 守卫的规则自然跳过;
// - lock 后,后续 "both"/"unlocked" 守卫的规则跳过(与原 toolScopeLocked 用法一致)。
// 返回 { toolChoice, forcedToolCall, toolScopeLocked, applied: [ruleName], aborted, warn }
async function resolveToolRoute(ctx:RouteContext) {
  let toolChoice: "auto"|"none"|{type:"function";function:{name:string}} = "auto"
  let forcedToolCall:ToolCall|null = null
  let toolDecision:SemanticDecision|null = null
  let toolScopeLocked = false
  const applied = []
  let aborted:string|null = null
  let warn:string|null = null

  if (isExplicitNoToolAction(ctx.intentText)) {
    ctx.session.tools = []
    return {toolChoice: 'none' as const, forcedToolCall: null, toolScopeLocked: true,
      toolDecision: {intent: 'chat', goal: '用户明确要求不执行工具操作，本轮只回答当前问题。'}, applied: ['explicitNoAction'], aborted, warn}
  }

  for (const rule of ROUTE_RULES) {
    if (aborted) break
    if (rule.guard !== "unlocked" && toolChoice !== "auto") continue
    if (rule.guard !== "auto" && toolScopeLocked) continue

    const decision = await rule.evaluate(ctx)
    if (!decision) continue
    if (decision.silent) continue
    applied.push(rule.name)

    if (decision.warn) warn = decision.warn
    if (decision.abort) {
      aborted = decision.abort
      break
    }
    if (decision.tools) ctx.session.tools = decision.tools
    if (decision.toolDecision) toolDecision = decision.toolDecision
    if (decision.noTools) {
      toolChoice = "none"
      forcedToolCall = null
      ctx.session.tools = []
    }
    if (decision.toolChoiceName) {
      toolChoice = { type: "function", function: { name: decision.toolChoiceName } }
      if (decision.forcedToolCallParams) {
        forcedToolCall = ctx.helpers.buildForcedToolCall(decision.toolChoiceName, decision.forcedToolCallParams)
      }
      if (decision.toolCall) forcedToolCall = decision.toolCall
    }
    if (decision.appendAvatarLink != null) {
      const last=ctx.session.groupUserMessages.at(-1)
      if(last) last.content = String(last.content || "") + `[用户头像链接: (https://q1.qlogo.cn/g?b=qq&nk=${decision.appendAvatarLink}&s=640)]`
    }
    if (decision.lock) toolScopeLocked = true
    if (decision.log) ctx.log(decision.log)
  }

  return { toolChoice, forcedToolCall, toolScopeLocked, toolDecision, applied, aborted, warn }
}

return {ROUTE_RULES,resolveToolRoute}
}
