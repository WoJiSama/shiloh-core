import "./toolManifestRegistry.js"
import {classifyEmojiToolExposure} from "../../../dist/backend/modules/conversation/domain/emojiToolPolicy.js"
import {createToolIntentManifests} from "../../../dist/backend/modules/tools/domain/toolIntentManifests.js"
const intents=createToolIntentManifests(classifyEmojiToolExposure)
export const selectToolIntentCandidates=intents.selectToolIntentCandidates
export const buildToolIntentDisclosure=intents.buildToolIntentDisclosure
export const hasToolIntentManifest=intents.hasToolIntentManifest
export const resolveDeterministicToolIntent=intents.resolveDeterministicToolIntent
export const resolveToolRequestMergeMs=intents.resolveToolRequestMergeMs
export const extractEmbeddedToolCalls=intents.extractEmbeddedToolCalls
