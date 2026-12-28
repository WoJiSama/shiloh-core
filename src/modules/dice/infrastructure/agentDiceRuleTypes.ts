import type {AgentDicePrivateOrigin} from './agentDicePrivateDelivery.js'

export type AgentDiceRulePermission='player'|'gm'|'admin'|'master'
export type AgentDiceRuleCapability=AgentDiceRulePermission|'delegate'|'hidden'|'card'
export interface AgentDiceRuleContext {
  readonly source:{readonly messageId:string;readonly authorId:string;readonly at:number}
  readonly actor:{readonly id:string;readonly name:string}
  readonly members:readonly {readonly id:string;readonly name:string}[]
  readonly groupId:string
  readonly botUserId?:string
  readonly mentions?:readonly {readonly id:string;readonly name?:string}[]
  readonly replyAuthorId?:string
  readonly logActive?:boolean
  /** Present only when the durable host binds this evaluation to a real source. */
  readonly privateOrigin?:AgentDicePrivateOrigin
  /** Host ceiling. Stored GM grants apply only inside their producing package. */
  allows(permission:AgentDiceRuleCapability,subjectId?:string):boolean
}
export type AgentDiceRuleEffect={readonly kind:'public';readonly text:string;readonly eventIndex?:number}|
  {readonly kind:'private';readonly recipientId:string;readonly text:string;readonly deliveryId?:string;readonly packId?:string;readonly origin?:AgentDicePrivateOrigin;readonly requiredPermission?:'player'|'gm'}|
  {readonly kind:'card';readonly subjectId:string;readonly name:string}|
  {readonly kind:'log';readonly operation:'start'|'stop';readonly ownershipId:string;readonly title?:string}
export interface AgentDiceRuleEvent {readonly kind:'rule_event'|'card_change'|'dice_result';readonly [key:string]:unknown}
export type AgentDiceRuleCards=Record<string,{key:string;name:string;attrs:Record<string,number>;skills:Record<string,number>}>
