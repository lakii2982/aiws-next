import type { ActualRun, Attempt, CoverageFinding, OfficeTask, OfficeWorkVersion, PlanVersion, StepSpec } from '../office/engine.ts'

/** Only the user-visible projection crosses the desktop transport. */
export type TaskSnapshot = { sessionId: string } & (
  | { state: 'unbound' }
  | { state: 'awaiting-project'; message?: string; projects: { id: string; name: string }[]; materials: FlowMaterial[] }
  | { state: 'unsupported'; message?: string }
  | { state: 'bound'; task: FlowTask }
)

export interface FlowTask extends Pick<OfficeTask, 'id' | 'projectId' | 'revision'> {
  projectName?: string
  title: string
  phase: string
  waiting?: string
  planRevision?: number
  planReason?: string
  planHistory: (Pick<PlanVersion, 'revision' | 'stepIds'> & { reason?: string })[]
  materials: FlowMaterial[]
  steps: FlowStep[]
  workResults?: FlowWorkResult[]
  deliveries: { id: string; grade: 'draft' | 'formal'; state: string; at?: string; files: FlowFile[]; review?: string; pending?: string[]; reason?: string; conversationId?: string }[]
}

export interface FlowWorkResult {
  key: string
  title: string
  priority?: boolean
  stepId?: string
  focus?: string
  pending?: string[]
  current?: FlowWorkVersion
  history?: FlowWorkVersion[]
}

export type FlowEvidence = Pick<OfficeWorkVersion, 'covered' | 'evidence' | 'pending'>

export interface FlowWorkVersion extends FlowEvidence {
  id: string
  file: FlowFile
  at?: string
  reason?: string
  stepId?: string
}

export interface FlowCheckpoint extends FlowEvidence {
  id: string
  at?: string
  summary?: string
  file?: FlowFile
}

export interface FlowMaterial {
  id: string
  name: string
  source: string
  reference?: string
  state: string
  version?: string
  reason?: string
  superseded?: boolean
}

export interface FlowFile {
  id: string
  name: string
  version?: string
  sha256?: string
  path?: string
}

export interface FlowStep extends Pick<StepSpec, 'id' | 'title' | 'dependencies'> {
  role: string
  state: string
  requestedAgentId?: string
  plannedAgent: string
  requested?: FlowRunConfiguration
  checkpointDependencies?: string[]
  inputs: { name: string; version?: string; state?: string }[]
  attempts: FlowAttempt[]
  retryOf?: string
  supersededBy?: string
  historical?: boolean
  reason?: string
  instruction?: string
}

type AttemptRecord = Partial<Pick<Attempt,
  'claimedAt' | 'submittedAt' | 'acceptedAt' | 'observedAt' | 'endedAt' |
  'sourceReadIssues' | 'troubleshooting' | 'reason' | 'summary'
>>

export interface FlowAttempt extends AttemptRecord, Partial<Pick<ActualRun, 'runId' | 'startedAt'>> {
  selectionReason?: string
  routeReason?: string
  id: string
  state: string
  agent?: string
  protocol?: string
  requested?: FlowRunConfiguration
  actualConfig?: FlowRunConfiguration
  cancelable?: boolean
  files: FlowFile[]
  checkpoints?: FlowCheckpoint[]
  review?: {
    verdict: string
    version?: string
    issues: { item: string; evidence?: string; action?: string }[]
    coverage?: (Pick<CoverageFinding, 'findings' | 'gaps'> & { scope: string })[]
  }
}

export interface FlowRunConfiguration extends Partial<Pick<ActualRun, 'agentId' | 'modelProvider' | 'model' | 'reasoningEffort'>> {
  adapter?: 'dsh' | 'bridge'
  evidence?: string
  verifiedAt?: string
  verificationStage?: 'before_prompt'
}

export interface OfficeAgent {
  id: string
  name: string
  capabilities: string[]
  workTags?: string[]
  executionConfigurations?: { provider: string; model: string; reasoningEffort: string }[]
  checkpoints?: 1
  fileCapabilities?: { capability: string; evidenceId: string }[]
  enabled: boolean
  available: boolean
  protocol?: string
  preferredProtocol?: string
  check?: { state: 'connected' | 'unavailable' | 'unverified'; at: string; protocol?: string; version?: string; message?: string }
}

export function normalizeWorkTags(tags: string[]): string[] {
  return [...new Set(tags.map(tag => tag.trim()).filter(Boolean))]
}
