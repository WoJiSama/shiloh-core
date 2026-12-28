// 固定文字提醒账本与历史记录结构。
import type {AgentBindingSnapshot,AgentBindingTurn,AgentConversationScope,ConversationAddress} from '../../plugin-sdk/contracts/agentBinding.js'
import type {MessageActionPort} from '../../plugin-sdk/contracts/platformMessage.js'
import type {AgentDeferredActionData} from './deferredActionData.js'
export interface CommitmentScheduleOnce { kind:'once'; time:number }
export interface CommitmentScheduleDaily { kind:'daily'; time:string }
export type CommitmentSchedule = CommitmentScheduleOnce | CommitmentScheduleDaily
export type CommitmentStatus = 'active'|'completed'|'failed'|'expired'|'cancelled'|'unknown'
export interface CommitmentSourceMessage { messageId:string; authorId:string; at:number }
export interface CommitmentData {
  id:string
  group_id:string
  creator_id:string
  creator_name:string
  intent:string                    // 用户原话（含时间语境）
  schedule:CommitmentSchedule
  deliver:'agent'|'static'         // agent 为历史账本保留，当前文字提醒使用 static
  static_message:string|null
  /** Older group commitments keep mentioning the creator. */
  mentionCreator?:boolean
  /** An existing one-time reminder transferred from the QQ reminder ledger. */
  importedReminder?:true
  /** The owning scope stays private. A destination, when present, is a bound group on the same account. */
  privateRequest?: { messageId:string; groupId?:string; destinationBindingIdentity?:string }
  /** A reminder accepted by the agent itself in a single bound group. */
  ownedReservation?: { goalId:string; source:CommitmentSourceMessage; attemptedAt?:number; verifiedMessageId?:string }
  /** Verified triggering message for a newly accepted one-time group reminder. */
  groupSource?: CommitmentSourceMessage
  groupDispatch?: { at:number; sha256:string; mentionId?:string; nextCheckAt?:number; checks?:number; messageId?:string }
  /** Frozen extra_action delegation; executed by the dedicated worker. */
  deferredAction?:AgentDeferredActionData
  expiry_at:number                 // 到期不再执行(默认30天,防遗忘永动机)
  renewal_asked_at?:number         // 到期前问询续约的时间(0/缺省=未问过;只问一次,不追问)
  next_run_at:number
  status:CommitmentStatus
  last_run_at:number
  last_result:string
  retry_count:number
  created_at:number
  /** Original author message time; late registrations keep the original cutoff. */
  sourceAt?:number
  bot_id:string
  /** Captured ownership for new tasks. Records without scope use the legacy QQ route. */
  scope?:AgentConversationScope
  /** Stable identity of the creating binding across unrelated config saves. */
  bindingIdentity?:string
  revision?:number
  run_id?:string
  lease_until?:number
  execution_state?:'claimed'|'executing'
}
export interface CommitmentConfigSection { maxActivePerGroup?:number; maxPerCreator?:number; defaultExpiryDays?:number }
export interface CommitmentRedisLike {
  get(key:string):Promise<string|null>
  set(key:string,value:string,options?:{EX?:number;PX?:number;NX?:boolean}):Promise<unknown>
  del(key:string):Promise<unknown>
  eval(script:string,options:{keys:string[];arguments:string[]}):Promise<unknown>
  scanIterator?(options:{MATCH:string;COUNT:number}):AsyncIterable<string|string[]>|Promise<AsyncIterable<string|string[]>>
}
export interface CommitmentBotLike { uin?:string|number; sendApi?:(action:string,params:Record<string,unknown>)=>Promise<unknown> }
export interface CommitmentEvent extends AgentBindingTurn {
  sourceAt?:number
  _agentToolRequest?:{readonly occurredAt?:number|undefined;readonly messageId?:string}
  group_id?:string|number|undefined
  user_id?:string|number|undefined
  isMaster?:boolean|undefined
  self_id?:string|number|undefined
  bot?:{uin?:string|number}|undefined
  sender?:{nickname?:string|undefined;card?:string|undefined}|undefined
}
export interface CommitmentPorts {
  redis:CommitmentRedisLike
  logger:{info(message:string):void;warn(message:string):void;error(message:string,error?:unknown):void}
  getBot(id?:string):CommitmentBotLike|null
  resolveBinding?(target:ConversationAddress):AgentBindingSnapshot | undefined
  /** Verified private recipient ID. Undefined while the adapter cannot verify it. */
  resolvePrivatePeer?(target:ConversationAddress):string | undefined
  handlesTarget?(target:ConversationAddress | undefined):boolean
  messageActions?:MessageActionPort
  loadConfig():CommitmentConfigSection
  now?():number
}
