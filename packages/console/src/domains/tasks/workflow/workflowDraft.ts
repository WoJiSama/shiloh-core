import { shallowRef } from 'vue'
import type { WorkflowDefinition, WorkflowGraph, WorkflowRun } from '../../../../../core/contracts/workflows.js'

export interface DraftResult {
  graph: WorkflowGraph
  definition?: WorkflowDefinition
  run?: WorkflowRun
}

export const workflowDraft = shallowRef<DraftResult>()
