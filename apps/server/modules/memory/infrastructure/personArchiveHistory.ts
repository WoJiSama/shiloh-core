import fs from 'node:fs'
import path from 'node:path'
import type { PersonMemorySource } from '../../../../../packages/core/contracts/personMemory.js'
import { safeTruncateUnicode } from '../../../../../packages/plugin-sdk/modules/models/domain/unicodeText.js'
import { tokenizeForBM25 } from '../domain/memoryTextTokens.js'

/** Individual message provenance. Display names are never identity evidence. */
interface ArchiveSource {
  user_id: string
  message_id: string
  timestamp: number
  name: string
  text: string
  /** Only the sender's own text segments; excludes forward/quote/media bodies. */
  personal_text?: string
  bot_id?: string
  persona_id?: string
  recalled?: boolean
}

export interface ArchiveRecord {archive_kind?:string;sender?:{user_id?:unknown;card?:string;nickname?:string};user_id?:unknown;timestamp?:number;message_id?:unknown;group_id?:unknown;[key:string]:unknown}
export interface ArchivePort {formatRecord(record:ArchiveRecord,options:{compact:boolean}):string;readAllGroupMessages(groupId:string):Promise<ArchiveRecord[]>}

function object(value:unknown):Record<string,unknown> {return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}}

/** Never use rendered forward context as the sender's own historical statement. */
export function archivePersonalText(record:ArchiveRecord):string {
  if (record.recalled || ['forward','quote','send','bot','assistant','system','tool'].includes(String(record.source || ''))) return ''
  if (Array.isArray(record.message) && record.message.length) {
    if (record.message.some(value=>['forward','forward_context','node'].includes(String(object(value).type)))) return ''
    return safeTruncateUnicode(record.message.filter(value=>object(value).type==='text').map(value=>{
      const segment=object(value)
      return String(segment.text ?? object(segment.data).text ?? '')
    }).join('').trim(),400)
  }
  const raw=String(record.raw_message || '')
  if (/\[CQ:(?:forward|node|json|xml)(?:,|\])/.test(raw)) return ''
  return safeTruncateUnicode(raw.replace(/\[CQ:[^\]]*\]/g,'').trim(),400)
}

function archiveMemorySource(record:ArchiveRecord,format:(record:ArchiveRecord)=>string):ArchiveSource|null {
  if (!record || record.archive_kind==='notice') return null
  const userId=String(record.sender?.user_id || record.user_id || '')
  const messageId=String(record.message_id ?? '')
  const timestamp=Number(record.timestamp)
  if (!/^\d+$/.test(userId) || !messageId || !Number.isFinite(timestamp) || timestamp<=0) return null
  const botId=String(record.source_bot_id || record.self_id || '')
  const personaId=String(record.source_persona_id || '')
  const personalText=archivePersonalText(record)
  return {
    user_id:userId,message_id:messageId,timestamp,
    name:safeTruncateUnicode(String(record.sender?.card || record.sender?.nickname || userId),24),
    text:safeTruncateUnicode(format(record),400),
    ...(personalText?{personal_text:personalText}:{}),
    ...(botId?{bot_id:botId}:{}),...(personaId?{persona_id:personaId}:{}),
    ...(record.recalled?{recalled:true}:{})
  }
}

export type MemorySourceFilter = ((source: PersonMemorySource, text: string) => boolean | Promise<boolean>) & { refresh?(): void | Promise<void> }
interface PersonHistoryOptions {
  viewerUserId: string
  botId: string
  personaId: string
  allowedGroupIds: string[]
  legacyGroupIds?: string[]
  filterSource?: MemorySourceFilter
  timeoutMs?: number
  keywords?: string[]
  startTime?: number
  endTime?: number
  offset?: number
  limit?: number
}
function abortable<T>(work:Promise<T>,signal:AbortSignal):Promise<T> {
  if(signal.aborted)return Promise.reject(signal.reason)
  return new Promise((resolve,reject)=>{
    const onAbort=()=>{signal.removeEventListener('abort',onAbort);reject(signal.reason)}
    signal.addEventListener('abort',onAbort,{once:true})
    work.then(value=>{signal.removeEventListener('abort',onAbort);resolve(value)},error=>{signal.removeEventListener('abort',onAbort);reject(error)})
  })
}
function filterSourceValue(groupId:string,row:ArchiveSource,text=row.text):PersonMemorySource {
  return {scene:{kind:'group',id:groupId},authorId:row.user_id,messageId:row.message_id,at:row.timestamp,excerpt:text}
}
async function readSourceRows(groupId: string, signal: AbortSignal, archive: ArchivePort): Promise<Map<string, ArchiveSource>> {
  signal.throwIfAborted()
  const rows = new Map<string, ArchiveSource>()
  const records = await abortable(archive.readAllGroupMessages(groupId), signal)
  for (const record of records) {
    signal.throwIfAborted()
    if (record.group_id !== undefined && String(record.group_id) !== groupId) continue
    const id = String(record.message_id ?? '')
    if (!id) continue
    rows.delete(id)
    if (record.recalled) continue
    const row = archiveMemorySource(record, value => archive.formatRecord(value, { compact: true }))
    if (row) rows.set(id, row)
  }
  return rows
}
function authorizedPersonGroups(subjectId:string,options:PersonHistoryOptions) {
  if(!options||!/^\d+$/.test(subjectId)||String(options.viewerUserId)!==subjectId||!options.botId||!options.personaId)return null
  return [...new Set((options.allowedGroupIds||[]).map(String))].filter(id=>/^[a-zA-Z0-9_-]+$/.test(id))
}

function personalSourceAllowed(row:ArchiveSource,subjectId:string,groupId:string,options:PersonHistoryOptions) {
  return row.user_id===subjectId&&!row.recalled&&Boolean(row.personal_text)
    &&(!row.bot_id||row.bot_id===options.botId)&&(!row.persona_id||row.persona_id===options.personaId)
    &&(Boolean(row.bot_id&&row.persona_id)||Boolean(options.legacyGroupIds?.includes(groupId)))
}

/** Local, paged evidence lookup also works when embedding/RAG is disabled. */
export async function readPersonArchiveHistory(subjectId:string,query:string,options:PersonHistoryOptions,ports: { archiveManager?: ArchivePort; signal?: AbortSignal } = {}) {
  const startedAt=Date.now()
  const empty=(reason:string)=>({items:[],totalMatches:0,hasMore:false,elapsedMs:Date.now()-startedAt,reason})
  const groups=authorizedPersonGroups(String(subjectId),options)
  if(!groups)return empty('unauthorized person view')
  if(!ports.archiveManager)return empty('archive unavailable')
  const deadline=new AbortController()
  const timer=setTimeout(()=>deadline.abort(new Error('timeout')),Math.max(200,Math.min(10000,Number(options.timeoutMs)||2500)))
  const signal=AbortSignal.any([deadline.signal,...(ports.signal?[ports.signal]:[])])
  const limit=Math.min(50,Math.max(1,Math.floor(options.limit||20))),offset=Math.max(0,Math.floor(options.offset||0))
  const terms=(options.keywords??tokenizeForBM25(query)).map(value=>value.trim().toLowerCase()).filter(Boolean).slice(0,12)
  try {
    const candidates:{source:PersonMemorySource;content:string;sender:string;score:number}[]=[]
    for(const groupId of groups) {
      const rows=await readSourceRows(groupId,signal,ports.archiveManager)
      for(const row of rows.values()) {
        signal.throwIfAborted()
        if(!personalSourceAllowed(row,subjectId,groupId,options))continue
        if(options.startTime!==undefined&&row.timestamp<options.startTime||options.endTime!==undefined&&row.timestamp>options.endTime)continue
        const content=row.personal_text!,source=filterSourceValue(groupId,row,content)
        if(options.filterSource&&!await abortable(Promise.resolve(options.filterSource(source,content)),signal))continue
        const score=terms.reduce((sum,term)=>sum+Number(content.toLowerCase().includes(term)),0)
        if(terms.length&&!score)continue
        candidates.push({source,content,sender:row.name,score})
      }
    }
    candidates.sort((a,b)=>b.score-a.score||b.source.at-a.source.at||a.source.scene.id.localeCompare(b.source.scene.id)||a.source.messageId.localeCompare(b.source.messageId))
    if(options.filterSource?.refresh)await abortable(Promise.resolve(options.filterSource.refresh()),signal)
    const items=[]
    for(const item of candidates.slice(offset,offset+limit)) {
      if(options.filterSource&&!await abortable(Promise.resolve(options.filterSource(item.source,item.content)),signal))continue
      items.push(item)
    }
    const hasMore=offset+limit<candidates.length
    return {items,totalMatches:candidates.length,hasMore,...(hasMore?{nextOffset:offset+limit}:{}),elapsedMs:Date.now()-startedAt}
  } catch(error) {return empty(signal.aborted?'timeout':error instanceof Error?error.message:'archive unavailable')}
  finally {clearTimeout(timer)}
}

/** Existing tombstones continue to protect archive sources. Invalid data fails closed. */
export function historicalArchiveSourceForgotten(baseDir: string, groupId: string, messageId: string): boolean {
    const file=path.join(baseDir,'semantic_memory','redactions',`${encodeURIComponent(groupId)}.json`)
    try {
      if(!fs.existsSync(file))return false
      const value:unknown=JSON.parse(fs.readFileSync(file,'utf8'))
      if(!value||typeof value!=='object'||!('ids'in value)||!Array.isArray(value.ids)||!('messages'in value)||!Array.isArray(value.messages))throw new Error('invalid redactions')
      return value.messages.includes(messageId)
    } catch {return true}
}
