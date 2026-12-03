import { isExplicitAdminCollectionMentionRequest } from "../../../dist/backend/modules/conversation/domain/mentionRoleRouting.js"
import { selectToolIntentCandidates } from "./toolIntentManifests.js"
import { buildToolSkillCatalog, normalizeToolSkillParams } from "../../../dist/backend/modules/tools/domain/toolSkills.js"
import { fetchWithTimeout } from "../../../dist/backend/adapters/modelFetch.js"
import { resolvePersonaName } from "../../../dist/backend/modules/conversation/domain/personaSource.js"
import { hasSemanticPlannerCandidate, shouldRunSemanticToolPlanner } from "../../../dist/backend/modules/tools/domain/semanticToolPolicy.js"
import { resolveMemberAvatarReferences } from "./avatarReference.js"
import {createSemanticToolIntent} from "../../../dist/backend/modules/tools/infrastructure/semanticToolIntent.js"
const semantic = createSemanticToolIntent({logger:{warn: message=>globalThis.logger?.warn?.(message),info:message=>globalThis.logger?.info?.(message)},isExplicitAdminCollectionMentionRequest,selectToolIntentCandidates,normalizeToolSkillParams,resolveMemberAvatarReferences,buildToolSkillCatalog,resolvePersonaName,hasSemanticPlannerCandidate,shouldRunSemanticToolPlanner,fetchWithTimeout})
export const shouldUseSemanticToolIntent=semantic.shouldUseSemanticToolIntent
export const normalizeToolDecision=semantic.normalizeToolDecision
export const buildAnnotatedClassifierText=semantic.buildAnnotatedClassifierText
export const extractJsonObject=semantic.extractJsonObject
export const classifySemanticToolIntent=semantic.classifySemanticToolIntent
export const buildToolCallFromDecision=semantic.buildToolCallFromDecision
export const buildMissingToolCommitmentCall=semantic.buildMissingToolCommitmentCall
