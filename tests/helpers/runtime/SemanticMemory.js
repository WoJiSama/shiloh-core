import {createSemanticMemoryCommands} from '../../../dist/backend/modules/memory/infrastructure/semanticMemoryCommands.js'
import {getSemanticMemoryRuntime} from '../../../dist/backend/modules/memory/infrastructure/semanticRuntime.js'
import {buildVisibleFailureDetail} from '../../../dist/backend/modules/models/domain/visibleFailure.js'
const commands=createSemanticMemoryCommands({PluginBase:plugin,getSemanticMemoryRuntime,buildVisibleFailureDetail,logger:globalThis.logger})
export const SemanticMemoryPlugin=commands.SemanticMemoryPlugin
export const resolveForgetTarget=commands.resolveForgetTarget
