/** Only the user-visible projection crosses the desktop transport. */
export type TaskSnapshot = { sessionId: string } & (
  | { state: 'unbound' }
  | { state: 'awaiting-project'; message?: string; projects: { id: string; name: string }[]; materials: FlowMaterial[] }
  | { state: 'unsupported'; message?: string }
  | { state: 'bound'; task: FlowTask }
)

export interface FlowTask {
  id: string
  projectId: string
  projectName?: string
  title: string
  revision: number
  phase: string
  waiting?: string
  planRevision?: number
  planReason?: string
  planHistory: { revision: number; reason?: string; stepIds: string[] }[]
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

export interface FlowEvidence {
  covered: string[]
  evidence: string[]
  pending: string[]
}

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

export interface FlowStep {
  id: string
  title: string
  role: string
  state: string
  requestedAgentId?: string
  plannedAgent: string
  requested?: FlowRunConfiguration
  dependencies: string[]
  checkpointDependencies?: string[]
  inputs: { name: string; version?: string; state?: string }[]
  attempts: FlowAttempt[]
  retryOf?: string
  supersededBy?: string
  historical?: boolean
  reason?: string
  instruction?: string
}

export interface FlowAttempt {
  selectionReason?: string
  routeReason?: string
  id: string
  state: string
  runId?: string
  agent?: string
  protocol?: string
  requested?: FlowRunConfiguration
  actualConfig?: FlowRunConfiguration
  claimedAt?: string
  submittedAt?: string
  acceptedAt?: string
  startedAt?: string
  observedAt?: string
  sourceReadIssues?: { sourceId: string; viewId: string; offset: number; at: string; code: string; message: string; mismatches?: number; retryAfterMs?: number }[]
  endedAt?: string
  cancelable?: boolean
  reason?: string
  summary?: string
  troubleshooting?: { error: string; recovery: string; impact: string }[]
  files: FlowFile[]
  checkpoints?: FlowCheckpoint[]
  review?: {
    verdict: string
    version?: string
    issues: { item: string; evidence?: string; action?: string }[]
    coverage?: { scope: string; findings: { versionId: string; locator: string }[]; gaps?: string[] }[]
  }
}

export interface FlowRunConfiguration {
  adapter?: 'dsh' | 'bridge'
  agentId?: string
  modelProvider?: string
  model?: string
  reasoningEffort?: string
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
