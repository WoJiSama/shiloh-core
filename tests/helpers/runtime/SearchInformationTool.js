import {createSearchInformationTool} from '../../../dist/backend/modules/toolSupport/infrastructure/SearchInformationTool.js'
import {TotalTokens} from '../../../dist/backend/modules/toolSupport/infrastructure/CalculateToken.js'
import {generateContextualProgressReply} from './contextualProgressReply.js'
export const SearchInformationTool=createSearchInformationTool({totalTokens:TotalTokens,progressReplyFactory:generateContextualProgressReply,debug:message=>globalThis.logger?.debug?.(message)})
