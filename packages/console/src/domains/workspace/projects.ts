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
  root: string
  repositories: { repositoryId: string; root: string; branch: string; basis: string }[]
}

export interface ProjectInventory {
  repositories: ProjectRepository[]
  workspaces: LogicalWorkspace[]
  slots: WorkspaceSlot[]
}

export const projectPath = '/api/projects'
export const projectTag = 'projects'
