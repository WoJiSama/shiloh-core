import { createHash } from 'node:crypto'
import { AgentConsoleError } from '../../../packages/core/contracts/agentConsole.js'
import { readStandardWebChatAttachment, WEB_CHAT_MAX_ATTACHMENTS, WEB_CHAT_MAX_FILE_BYTES,
  type JarvisChatAttachmentDto } from '../../../packages/plugin-sdk/contracts/jarvisWebAttachments.js'

export type MessageFile={metadata:JarvisChatAttachmentDto;digest:string;text?:string;data?:string}
const invalid=():never=>{throw new AgentConsoleError('invalid_request')}
export function messageFile(name:unknown,content:unknown,allows:(text:string)=>boolean,purpose:'chat'|'draft'='chat'):MessageFile {
  if(typeof name!=='string'||!name||name.length>180||/[\\/:<>"|?*\u0000-\u001f]/u.test(name)||!allows(name)||
    typeof content!=='string'||!content||content.length>8388608||content.length%4) return invalid()
  const bytes=Buffer.from(content,'base64')
  try {
    if(bytes.toString('base64')!==content) return invalid()
    const digest=createHash('sha256').update(bytes).digest('hex')
    const meta={name,sizeBytes:bytes.length}
    const png=bytes.length>=33 && bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a' &&
      bytes.toString('ascii',12,16)==='IHDR' && bytes.readUInt32BE(16)>0 && bytes.readUInt32BE(20)>0 &&
      bytes.readUInt32BE(16)*bytes.readUInt32BE(20)<=32_000_000 && bytes.toString('ascii',bytes.length-8,bytes.length-4)==='IEND'
    const jpeg=bytes.length>16 && bytes.readUInt16BE(0)===0xffd8 && bytes.readUInt16BE(bytes.length-2)===0xffd9
    const mime=png && /\.png$/iu.test(name)?'image/png':jpeg && /\.jpe?g$/iu.test(name)?'image/jpeg':undefined
    if(mime && purpose==='chat') return {digest,metadata:{...meta,mime,status:'image',kind:'image'},data:'data:'+mime+';base64,'+content}
    if(purpose==='draft' ? !/\.md$/iu.test(name)||bytes.length>8192 :
      !/\.(?:txt|md|csv|json|log|yaml|yml|ts|js|py|rs)$/iu.test(name)||bytes.length>16384) return invalid()
    const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    if(!text.trim()||!allows(text)) return invalid()
    return {digest,metadata:{...meta,kind:'file',status:'full_text',mime:'text/plain'},text}
  } finally { bytes.fill(0) }
}
export function chatFiles(raw: unknown, allows: (text: string) => boolean): MessageFile[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > WEB_CHAT_MAX_ATTACHMENTS) return invalid()
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['kind', 'mime', 'name', 'base64'].includes(key)) ||
      typeof item.name !== 'string' || !allows(item.name) || typeof item.base64 !== 'string' ||
      item.base64.length > Math.ceil(WEB_CHAT_MAX_FILE_BYTES / 3) * 4) return invalid()
    const bytes = Buffer.from(item.base64, 'base64')
    try {
      if (bytes.toString('base64') !== item.base64) return invalid()
      const file = readStandardWebChatAttachment(item.name, bytes)
      if (!file || file.metadata.kind !== item.kind || (file.text !== undefined && !allows(file.text)) ||
        (file.metadata.kind === 'image' && item.mime !== undefined && item.mime !== file.metadata.mime)) return invalid()
      return { ...file, digest: createHash('sha256').update(bytes).digest('hex'),
        ...(file.metadata.kind === 'image' ? { data: 'data:' + file.metadata.mime + ';base64,' + item.base64 } : {}) }
    } finally { bytes.fill(0) }
  })
}
