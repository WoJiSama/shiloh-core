import type { ExecutionRecord } from './execution.js'

export const ARTIFACT_MAX_PAGE_CHARACTERS = 2048
export type ArtifactSource = 'device' | 'tool' | 'manual' | 'read_only'
export type ArtifactBackupPolicy = 'exclude' | 'include'
export type ArtifactPurpose = 'read' | 'send_to_model'

export interface ArtifactBinding {
  readonly tenantId: string
  readonly ownerUserId: string
  readonly principalId: string
  readonly agentId: string
  readonly taskId: string
  readonly executionId: string
  readonly scopeKey: string
  readonly artifactId: string
}

export interface ArtifactMetadata extends ArtifactBinding {
  readonly source: ArtifactSource
  /** Digest of the stored, screened UTF-8 text. */
  readonly contentSha256: string
  readonly backupPolicy: ArtifactBackupPolicy
  readonly createdAt: number
  readonly expiresAt: number
  readonly revokedAt: number | null
}

export interface ArtifactPutInput extends ArtifactBinding {
  readonly source: ArtifactSource
  readonly text: string
  readonly expiresAt: number
  readonly backupPolicy?: ArtifactBackupPolicy
}

export interface ArtifactReadInput extends ArtifactBinding {
  readonly purpose: ArtifactPurpose
  /** Offset in Unicode code points within the screened text. */
  readonly offset?: number
  readonly limit?: number
}

export interface ArtifactPage {
  readonly artifact: ArtifactMetadata
  readonly trust: 'untrusted'
  readonly text: string
  readonly nextOffset: number | null
}

export interface ArtifactAuthorization {
  readonly artifact: ArtifactMetadata
  readonly execution: ExecutionRecord
  readonly dimension: 'write' | ArtifactPurpose | 'revoke' | 'backup'
}

export interface ArtifactService {
  put(input: ArtifactPutInput): ArtifactMetadata
  read(input: ArtifactReadInput): ArtifactPage | null
  revoke(input: ArtifactBinding): boolean
}
