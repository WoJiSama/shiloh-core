export interface ProjectRepository {
  repositoryId: string
  remote: string
  baseline?: string
  basis: string
  location?: string
}

export interface LogicalWorkspace {
  projectId: string
  repositoryIds: string[]
  assetRepositoryId?: string
}

export interface WorkspaceSlot {
  slotId: string
  projectId: string
  runId: string
  childId?: string
  status: string
  initialized?: boolean
  archivedInPlace?: boolean
  root?: string
  repositories: { repositoryId: string; root?: string; branch: string; basis: string }[]
}

export type RecoveryIssue = 'active' | 'directoryMissing' | 'directoryUnverified' | 'checkoutMissing' |
  'checkoutUnverified' | 'gitBusy' | 'windowsBusy' | 'contextUnverified'

export interface SlotRecovery {
  slotId: string
  runId: string
  root?: string
  status: string
  revision: number
  issues: RecoveryIssue[]
  repositories: { repositoryId: string; issue?: RecoveryIssue; head?: string; changes?: string[]; changeCount?: number; unpushed?: boolean }[]
  files: string[]
  fileCount: number
  dirty: boolean | null
  canReconcile: boolean
  canArchive: boolean
}

export interface ProjectInventory {
  repositories: ProjectRepository[]
  workspaces: LogicalWorkspace[]
  slots: WorkspaceSlot[]
}

export const projectPath = '/api/projects'
export const projectTag = 'projects'
