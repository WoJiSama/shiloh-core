import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {createGoogleImageEditTool} from '../../../dist/backend/modules/toolSupport/infrastructure/GoogleImageEditTool.js'
import {getBase64Image,normalizeImageUrls} from './fileUtils.js'
import {sendImageReliably} from './reliableImageSender.js'
import mimeTypes from 'mime-types'
import {generateContextualProgressReply} from './contextualProgressReply.js'
import {personaFeedbackManager} from './PersonaFeedbackManager.js'
import {pluginBridge} from '../../../dist/backend/modules/platform/infrastructure/admin/pluginBridge.js'
import {findQqAccount} from '../../../dist/backend/adapters/qqIdentity.js'
export const GoogleImageEditTool=createGoogleImageEditTool({
 loadConfig:()=>YAML.parse(fs.readFileSync(path.join(process.cwd(),'plugins/shiloh-plugin/config/message.yaml'),'utf8')).pluginSettings,
 normalizeImageUrls,imageLoader:getBase64Image,progressReplyFactory:generateContextualProgressReply,
 guardReply:(...args)=>personaFeedbackManager.guardReply(...args),
 callApi:(action,params)=>(globalThis.Bot||globalThis.bot)?.sendApi?.(action,params),
 getRedis:()=>globalThis.redis||null,
 getBridge:()=>pluginBridge.instance,
 getBot:id=>{const root=globalThis.Bot||globalThis.bot;return (id?findQqAccount(root,id):root)||null},
 sendImageReliably,mimeTypes,
 logger:{info:(...args)=>(globalThis.logger||console).info(...args),warn:(...args)=>(globalThis.logger||console).warn(...args)}
})
