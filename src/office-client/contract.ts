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
  deliveries: { id: string; grade: 'draft' | 'formal'; state: string; at?: string; files: FlowFile[]; review?: string; pending?: string[]; reason?: string; conversationId?: string }[]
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
  plannedAgent: string
  dependencies: string[]
  inputs: { name: string; version?: string; state?: string }[]
  attempts: FlowAttempt[]
  retryOf?: string
  supersededBy?: string
  historical?: boolean
  reason?: string
  instruction?: string
}

export interface FlowAttempt {
  id: string
  state: string
  runId?: string
  agent?: string
  protocol?: string
  startedAt?: string
  endedAt?: string
  cancelable?: boolean
  reason?: string
  summary?: string
  files: FlowFile[]
  review?: { verdict: string; version?: string; issues: { item: string; evidence?: string; action?: string }[] }
}

export interface OfficeAgent {
  id: string
  name: string
  capabilities: string[]
  enabled: boolean
  available: boolean
  protocol?: string
  preferredProtocol?: string
  check?: { state: 'connected' | 'unavailable' | 'unverified'; at: string; protocol?: string; version?: string; message?: string }
}
