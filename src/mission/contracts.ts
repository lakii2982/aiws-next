/** AIWS NEXT mission store — frozen contracts (spec: aiws_core/engine/docs/next/001-005, v7 single-plugin). */
export type ActorKind = 'planner' | 'adapter' | 'worker' | 'system' | 'human'

export type Phase =
  | 'planned' | 'claimable' | 'claimed' | 'running' | 'blocked'
  | 'review' | 'completed' | 'failed' | 'superseded'

export type NodeKind = 'goal' | 'plan' | 'task' | 'review'

export interface AttemptRecord {
  n: number
  executor: string
  dshAssignmentId?: string
  runIds: string[]
  startedAt: string
  endedAt?: string
  outcome?: 'completed' | 'failed' | 'timed_out' | 'superseded'
  reportRef?: string
}

export interface NodeCard {
  nodeId: string
  title: string
  goal: string
  scopePaths: string[]
  acceptance: string[]
  poolHint?: string
  deadline?: string
}

export interface NodeRecord extends NodeCard {
  missionId: string
  parentId?: string
  edges: string[]
  kind: NodeKind
  phase: Phase
  executorExpected?: string
  assignmentRef?: { instance: string; ticketId: string; assignmentSeq: number }
  pool?: string
  priority: number
  attempts: AttemptRecord[]
  graphRevision: number
  integrity?: 'corrupt'
}

export interface MissionBudget { attempts: number; wallClockH: number; tokensEst?: number }

export interface ContractRecord {
  version: number
  blueprint: string[]
  assumptions: string[]
  igniteAt?: string
  ignitionMode: 'auto' | 'explicit'
  approved: boolean
}

export interface MissionRecord {
  missionId: string
  shortCode: string
  title: string
  goal: string
  status: 'open' | 'closed'
  phase: Phase
  graphRevision: number
  revision: number
  budget: MissionBudget
  grantId: string
  contract?: ContractRecord
  cardRef?: { platformMessageId?: string; detached?: boolean }
  orchestratorBinding?: { session: string; leaseEpoch: number; consumerCursor: number }
  preferences?: { preferredExecutors: string[]; avoidExecutors: string[] }
  createdAt: string
  updatedAt: string
}

export interface Grant {
  grantId: string
  operator: string
  authorizingTrigger: string
  rootTicket?: string
  repos: string[]
  paths: string[]
  actions: { read: boolean; writeLocal: boolean; createPr: boolean; publish: boolean }
  budgets: MissionBudget
  machineRetry: boolean
  stopRights: string[]
  policyVersion: string
}

/** One dispatch intent = one primary Thread + Trigger; ticketGen increments only when a NEW ticket is warranted. */
export interface IntentEnvelope {
  intentId: string
  digest: string
  missionId: string
  nodeId: string
  ticketGen: number
  node: NodeCard
  auth: { grantRef: string; rootTicket?: string }
}

export type IntentState = 'submitted' | 'accepted' | 'filtered' | 'rejected' | 'needs_human' | 'unknown'

export interface IntentRecord {
  intentId: string
  missionId: string
  nodeId: string
  state: IntentState
  ticketId?: string
  reason?: string
  history: { at: string; state: IntentState; reason?: string }[]
}

export interface PlanningLease {
  missionId: string
  epoch: number
  session: string
  cursor: number
  expiresAt: number
}

export type MissionEventType =
  | 'planned' | 'replanned' | 'intent_submitted' | 'intent_dispatched' | 'intent_rejected'
  | 'claim' | 'started' | 'heartbeat' | 'artifact_saved' | 'checkpoint' | 'report_received'
  | 'acceptance_requested' | 'acceptance_passed' | 'acceptance_rejected'
  | 'completed' | 'failed' | 'timed_out' | 'executor_switched' | 'scope_violation_blocked'
  | 'quota_snapshot' | 'attention_set' | 'attention_cleared' | 'superseded' | 'note'
  | 'precheck_failed' | 'contract_proposed' | 'contract_amended' | 'ignited'
  | 'mission_paused' | 'mission_resumed' | 'budget_halted' | 'mission_closed'

export interface MissionEvent {
  type: MissionEventType
  nodeId?: string
  humanSummary?: string
  payload?: Record<string, unknown>
}

/** One logical write = one envelope (transaction line). */
export interface EventEnvelope {
  txn: number
  ts: string
  actor: string
  actorKind: ActorKind
  events: MissionEvent[]
  causal?: { factId?: string; prevTxn?: number }
  revisionAfter: number
}

export interface GraphPatch {
  nodes?: Array<Partial<NodeRecord> & { nodeId: string }>
  remove?: string[]
  requestId: string
}

export interface FactInput {
  factId: string
  actor: ActorKind
  actorName: string
  type: MissionEventType
  nodeId?: string
  humanSummary?: string
  payload?: Record<string, unknown>
}

export interface EventPage { items: EventEnvelope[]; nextCursor?: number }

export interface PoolWindow {
  kind: '5h' | 'weekly' | 'monthly'
  resetsAt?: string
  limit?: number
  used: number
  unit: 'ratio' | 'tokens' | 'requests'
  source: 'probe' | 'report' | 'estimate'
  confidence: number
  sampledAt: string
}

export interface PoolRecord {
  poolId: string
  provider: string
  authRef?: string
  windows: PoolWindow[]
  concurrencyCap: number
}

export interface ExecutorBinding { executorId: string; poolId: string; identityFingerprint?: string; boundAt: string }

export interface Reservation {
  reservationId: string
  requestId: string
  missionId: string
  nodeId?: string
  poolId: string
  slots: number
  estCost: number
  state: 'reserved' | 'bound' | 'launched' | 'settled' | 'expired' | 'released'
  runRef?: string
  windowRef?: string
  createdAt: string
}

export interface ExecutorProfile {
  executorId: string
  labels: string[]
  successByType: Record<string, number>
  attemptsByType: Record<string, number>
  avgCycles?: number
  inflight: number
  lastSeen?: string
}

export type StoreErrorCode =
  | 'CONFLICT' | 'STALE' | 'INVALID' | 'NOT_FOUND' | 'LEASE_REQUIRED'
  | 'REVOKED' | 'OVERBOOKED' | 'CORRUPT'

/** A typed mission-store failure; `code` is the contract's error code (CONFLICT, STALE, INVALID, …). */
export class StoreError extends Error {
  constructor(public readonly code: StoreErrorCode, message: string) { super(message) }
}

/** Frozen mission-store API. Implementation: src/mission/store.ts (SQLite via node:sqlite). */
export interface MissionStoreApi {
  close(): void

  // missions & graph
  createMission(input: { title: string; goal: string; budget: MissionBudget; grant: Grant; precheckOk?: boolean }): MissionRecord
  getMission(missionId: string): MissionRecord | undefined
  listMissions(): MissionRecord[]
  setMissionStatus(missionId: string, status: 'open' | 'closed'): void
  getNode(nodeId: string): NodeRecord | undefined
  listNodes(missionId: string): NodeRecord[]
  /** CAS on graphRevision; validates acyclic edges, node versions, lease epoch. */
  reviseGraph(missionId: string, patch: GraphPatch, expect: { graphRevision: number; leaseEpoch: number; nodeVersions?: Record<string, number> }): { graphRevision: number; affected: string[] }

  // events & facts
  readEvents(missionId: string, sinceTxn: number, limit?: number): EventPage
  /** Appends a fact; idempotent on factId; returns stream watermark for the aggregate stream. */
  appendFact(fact: FactInput): { txn: number; receivedSeq: number; watermark: number; duplicate?: boolean }
  watermark(stream: string): number

  // intents
  recordIntent(intent: IntentEnvelope): IntentRecord
  setIntentState(intentId: string, state: IntentState, reason?: string, ticketId?: string): IntentRecord
  queryIntent(intentId: string): IntentRecord | undefined

  // planning lease
  takePlanningLease(missionId: string, session: string): PlanningLease
  renewLease(missionId: string, epoch: number, session: string, cursor: number): PlanningLease
  releaseLease(missionId: string, epoch: number, session: string): void

  // revocation
  revoke(missionId: string): number
  revocationEpoch(missionId: string): number

  // pools & executors
  upsertPool(pool: PoolRecord): void
  getPool(poolId: string): PoolRecord | undefined
  listPools(): PoolRecord[]
  bindExecutor(binding: ExecutorBinding): void
  executorBinding(executorId: string): ExecutorBinding | undefined
  reserve(input: { requestId: string; missionId: string; nodeId?: string; poolId: string; slots: number; estCost: number; ttlMs: number }): Reservation
  bindRun(reservationId: string, runRef: string): Reservation
  settleRun(reservationId: string, actual: number): Reservation
  releaseReservation(reservationId: string, reason: string): Reservation
  recordExecutorOutcome(executorId: string, taskType: string, outcome: 'completed' | 'failed' | 'timed_out'): ExecutorProfile
  getExecutorProfile(executorId: string): ExecutorProfile | undefined

  // projections
  foldAt(missionId: string, at: string): { mission: MissionRecord; nodes: NodeRecord[] }

  // contract & card
  setContract(missionId: string, contract: ContractRecord): void
  setCardRef(missionId: string, ref: { platformMessageId?: string; detached?: boolean }): void
  setPreferences(missionId: string, prefs: { preferredExecutors: string[]; avoidExecutors: string[] }): void

  // precheck / readiness
  recordPrecheck(missionId: string, ok: boolean, problems: string[]): void
}
