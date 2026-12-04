import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import s from "@deepseek-ai/schemastery";
import { z } from "zod";
import { ContextFormed, MessageId } from "@deepseek-ai/dsh-llm";
import { Context } from "@deepseek-ai/cordis";
import { Session, SessionId, UserMessage } from "@deepseek-ai/dsh-session";
import { Agent } from "@deepseek-ai/dsh-agent";
import { FileAttachmentRef, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
//#region src/office-client/contract.d.ts
/** Only the user-visible projection crosses the desktop transport. */
type TaskSnapshot = {
  sessionId: string;
} & ({
  state: 'unbound';
} | {
  state: 'awaiting-project';
  message?: string;
  projects: {
    id: string;
    name: string;
  }[];
  materials: FlowMaterial[];
} | {
  state: 'unsupported';
  message?: string;
} | {
  state: 'bound';
  task: FlowTask;
});
interface FlowTask {
  id: string;
  projectId: string;
  projectName?: string;
  title: string;
  revision: number;
  phase: string;
  waiting?: string;
  planRevision?: number;
  planReason?: string;
  planHistory: {
    revision: number;
    reason?: string;
    stepIds: string[];
  }[];
  materials: FlowMaterial[];
  steps: FlowStep[];
  workResults?: FlowWorkResult[];
  deliveries: {
    id: string;
    grade: 'draft' | 'formal';
    state: string;
    at?: string;
    files: FlowFile[];
    review?: string;
    pending?: string[];
    reason?: string;
    conversationId?: string;
  }[];
}
interface FlowWorkResult {
  key: string;
  title: string;
  priority?: boolean;
  stepId?: string;
  focus?: string;
  pending?: string[];
  current?: FlowWorkVersion;
  history?: FlowWorkVersion[];
}
interface FlowEvidence {
  covered: string[];
  evidence: string[];
  pending: string[];
}
interface FlowWorkVersion extends FlowEvidence {
  id: string;
  file: FlowFile;
  at?: string;
  reason?: string;
  stepId?: string;
}
interface FlowCheckpoint extends FlowEvidence {
  id: string;
  at?: string;
  summary?: string;
  file?: FlowFile;
}
interface FlowMaterial {
  id: string;
  name: string;
  source: string;
  reference?: string;
  state: string;
  version?: string;
  reason?: string;
  superseded?: boolean;
}
interface FlowFile {
  id: string;
  name: string;
  version?: string;
  sha256?: string;
  path?: string;
}
interface FlowStep {
  id: string;
  title: string;
  role: string;
  state: string;
  requestedAgentId?: string;
  plannedAgent: string;
  requested?: FlowRunConfiguration;
  dependencies: string[];
  checkpointDependencies?: string[];
  inputs: {
    name: string;
    version?: string;
    state?: string;
  }[];
  attempts: FlowAttempt[];
  retryOf?: string;
  supersededBy?: string;
  historical?: boolean;
  reason?: string;
  instruction?: string;
}
interface FlowAttempt {
  selectionReason?: string;
  routeReason?: string;
  id: string;
  state: string;
  runId?: string;
  agent?: string;
  protocol?: string;
  requested?: FlowRunConfiguration;
  actualConfig?: FlowRunConfiguration;
  claimedAt?: string;
  submittedAt?: string;
  acceptedAt?: string;
  startedAt?: string;
  observedAt?: string;
  sourceReadIssues?: {
    sourceId: string;
    viewId: string;
    offset: number;
    at: string;
    code: string;
    message: string;
    mismatches?: number;
    retryAfterMs?: number;
  }[];
  endedAt?: string;
  cancelable?: boolean;
  reason?: string;
  summary?: string;
  troubleshooting?: {
    error: string;
    recovery: string;
    impact: string;
  }[];
  files: FlowFile[];
  checkpoints?: FlowCheckpoint[];
  review?: {
    verdict: string;
    version?: string;
    issues: {
      item: string;
      evidence?: string;
      action?: string;
    }[];
    coverage?: {
      scope: string;
      findings: {
        versionId: string;
        locator: string;
      }[];
      gaps?: string[];
    }[];
  };
}
interface FlowRunConfiguration {
  adapter?: 'dsh' | 'bridge';
  agentId?: string;
  modelProvider?: string;
  model?: string;
  reasoningEffort?: string;
  evidence?: string;
  verifiedAt?: string;
  verificationStage?: 'before_prompt';
}
interface OfficeAgent {
  id: string;
  name: string;
  capabilities: string[];
  workTags?: string[];
  executionConfigurations?: {
    provider: string;
    model: string;
    reasoningEffort: string;
  }[];
  checkpoints?: 1;
  fileCapabilities?: {
    capability: string;
    evidenceId: string;
  }[];
  enabled: boolean;
  available: boolean;
  protocol?: string;
  preferredProtocol?: string;
  check?: {
    state: 'connected' | 'unavailable' | 'unverified';
    at: string;
    protocol?: string;
    version?: string;
    message?: string;
  };
}
//#endregion
//#region src/office/base-view.d.ts
declare const baseViewSource: z.ZodObject<{
  id: z.ZodString;
  baseToken: z.ZodString;
  tableId: z.ZodString;
  viewId: z.ZodString;
  fieldIds: z.ZodArray<z.ZodString>;
  requiredSelect: z.ZodOptional<z.ZodObject<{
    fieldId: z.ZodString;
    option: z.ZodString;
  }, z.core.$strict>>;
  pageSize: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
type BaseViewSource = z.infer<typeof baseViewSource>;
declare const sourceIssue: z.ZodObject<{
  sourceId: z.ZodString;
  viewId: z.ZodString;
  offset: z.ZodNumber;
  at: z.ZodString;
  code: z.ZodString;
  message: z.ZodString;
  mismatches: z.ZodOptional<z.ZodNumber>;
  retryAfterMs: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
type SourceReadIssue = z.infer<typeof sourceIssue>;
//#endregion
//#region src/office/file-capabilities.d.ts
declare const fileCapabilities: readonly ["xlsx-read-write", "docx-read", "pdf-text", "pdf-ocr"];
type FileCapability = typeof fileCapabilities[number];
interface FileCapabilityEvidence {
  capability: FileCapability;
  evidenceId: string;
  checkedAt?: string;
  runtime?: string;
  tool?: string;
}
//#endregion
//#region src/office/report.d.ts
declare const troubleshooting: z.ZodObject<{
  error: z.ZodString;
  recovery: z.ZodString;
  impact: z.ZodString;
}, z.core.$strict>;
type Troubleshooting = z.infer<typeof troubleshooting>;
//#endregion
//#region src/office/engine.d.ts
interface OfficeMaterial {
  id: string;
  name: string;
  source: 'attachment' | 'path' | 'project';
  reference: string;
  status: 'mentioned' | 'available' | 'unavailable';
  version?: string;
  location?: string;
  reason?: string;
  remedy?: string;
}
interface OutputRef {
  stepId: string;
  key: string;
}
interface InputRef extends OutputRef {
  versionId?: string;
}
interface CheckpointInputRef extends InputRef {
  covered?: string[];
}
interface OutputSpec {
  key: string;
  kind: 'file' | 'text';
  filename?: string;
}
type ReviewVerdict = 'pass' | 'revise' | 'missing';
interface CoverageRequirement {
  id: string;
  subject: OutputRef;
  scope: string;
  evidence: OutputRef[];
}
interface StepSpec {
  id: string;
  title: string;
  instructions: string;
  executor: {
    kind: 'dsh' | 'bridge';
    agentId?: string;
    provider?: string;
    model?: string;
    reasoningEffort?: string;
  };
  alternateExecutors?: StepSpec['executor'][];
  /** `requestedAgentId` is verified by the host. `workTags` describe the step's work. */
  routing?: {
    requestedAgentId?: string;
    workTags?: string[];
  };
  /** Execution budget passed to Bridge, in seconds. */
  bridgeTimeoutSeconds?: number;
  dependencies: string[];
  orderOnlyDependencies?: string[];
  materials: string[];
  fileCapabilities?: FileCapability[];
  baseViews?: BaseViewSource[];
  inputScope?: 'fixed' | 'live';
  outputs: OutputSpec[];
  inputs?: InputRef[];
  checkpointInputs?: CheckpointInputRef[];
  workFor?: OutputRef;
  review?: InputRef[];
  trustedReviewRequirements?: string;
  /** Derived from the current delivery plan and frozen with each review run. */
  reviewCoverageRequirements?: CoverageRequirement[];
  /** Host-only capability marker. It is never accepted from work_plan. */
  native?: {
    kind: 'fast-text-write' | 'fast-text-review';
  };
  when?: {
    stepId: string;
    verdict: ReviewVerdict;
  };
}
interface DeliveryPlan {
  mode: 'draft' | 'formal';
  outputs: OutputRef[];
  coverage?: CoverageRequirement[];
}
interface PlanVersion {
  revision: number;
  reason: string;
  stepIds: string[];
  delivery?: DeliveryPlan;
  reassignment?: {
    stepId: string;
    attemptId?: string;
    executor: StepSpec['executor'];
    requestedAgentId?: string;
    releaseRequestedAgent?: true;
  };
}
interface RunIdentity {
  taskId: string;
  stepId: string;
  attemptId: string;
}
interface ActualRun {
  provider: 'dsh' | 'bridge';
  runId: string;
  agentId: string;
  connection?: string;
  modelProvider?: string;
  model?: string;
  reasoningEffort?: string;
  configEvidence?: string;
  configVerifiedAt?: string;
  configVerificationStage?: 'before_prompt';
  fileCapabilities?: FileCapabilityEvidence[];
  acceptedAt?: string;
  startedAt?: string;
  canCancel?: boolean;
}
interface RunOutput {
  key: string;
  location?: string;
  text?: string;
}
interface WorkCheckpointInput {
  eventId: string;
  baseWorkVersionId: string | null;
  requestHelp?: string;
  output: RunOutput;
  covered: string[];
  evidence: string[];
  pending?: string[];
  summary?: string;
}
interface ReviewIssue extends OutputRef {
  item: string;
  evidence: string;
  action: string;
}
interface CoverageFinding {
  id: string;
  findings: {
    versionId: string;
    locator: string;
  }[];
  gaps?: string[];
}
interface ReviewOutput {
  verdict: ReviewVerdict;
  issues?: ReviewIssue[];
  evidence?: string[];
  pending?: string[];
  coverage?: CoverageFinding[];
}
type RunObservation = ({
  state: 'unknown';
  reason?: string;
} | {
  state: 'not-started';
  reason?: string;
  retryOnResume?: true;
} | {
  state: 'accepted';
  actual: ActualRun;
  acceptedAt?: string;
  reason?: string;
} | {
  state: 'running';
  actual: ActualRun;
} | {
  state: 'failed' | 'cancelled';
  actual: ActualRun;
  endedAt?: string;
  reason?: string;
  outputs?: RunOutput[];
  troubleshooting?: Troubleshooting[];
} | {
  state: 'succeeded';
  actual: ActualRun;
  endedAt?: string;
  summary?: string;
  troubleshooting?: Troubleshooting[];
  outputs?: RunOutput[];
  review?: ReviewOutput;
}) & {
  sourceReadIssues?: SourceReadIssue[];
};
type RunAcceptance = (observation: Extract<RunObservation, {
  state: 'accepted';
}>) => Promise<void>;
interface OfficeArtifact extends RunIdentity {
  versionId: string;
  key: string;
  kind: OutputSpec['kind'];
  location: string;
  sha256: string;
}
interface OfficeWorkVersion {
  id: string;
  eventId: string;
  eventFingerprint: string;
  conflictingFingerprints?: string[];
  deliverable: OutputRef;
  baseWorkVersionId: string | null;
  artifact: OfficeArtifact;
  covered: string[];
  evidence: string[];
  pending: string[];
  summary?: string;
  disposition: 'published' | 'candidate';
  reason?: string;
  requestHelp?: string;
  checkpointAvailable?: boolean;
  inputsDigest: string;
  intentDigest: string;
  ruleVersion: 1;
  createdAt: string;
}
interface OfficeWorkFocus {
  focusStepIds?: string[];
  focusText?: string;
}
interface OfficePriority extends OfficeWorkFocus {
  deliverable: OutputRef | null;
  revision: number;
  eventId?: string;
}
interface ReviewRecord extends ReviewOutput {
  actual: ActualRun;
  inspected: OfficeArtifact[];
  inputsDigest?: string;
}
interface Dispatch {
  identity: RunIdentity;
  step: StepSpec;
  materials: OfficeMaterial[];
  artifacts: OfficeArtifact[];
  reviewArtifacts: OfficeArtifact[];
  outputLocation: string;
  selectionReason?: string;
  routeReason?: string;
  requiresCheckpoints?: boolean;
  resumeCheckpoints?: Pick<OfficeWorkVersion, 'artifact' | 'covered' | 'pending'>[];
  checkpointVersionIds?: string[];
  workVersionBases?: {
    deliverable: OutputRef;
    versionId: string | null;
    intentDigest: string;
  }[];
  workFocus?: OfficeWorkFocus;
}
type AttemptState = 'claimed' | 'submitting' | 'unknown' | 'not-started' | 'accepted' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'conflicting';
interface RunEvidence {
  state: RunObservation['state'];
  fingerprint: string;
  actual?: ActualRun;
  endedAt?: string;
  reason?: string;
}
interface Attempt {
  dispatch: Dispatch;
  state: AttemptState;
  claimedAt: string;
  submittedAt?: string;
  observedAt?: string;
  sourceReadIssues?: SourceReadIssue[];
  acceptedAt?: string;
  actual?: ActualRun;
  reason?: string;
  endedAt?: string;
  summary?: string;
  troubleshooting?: Troubleshooting[];
  artifacts: OfficeArtifact[];
  review?: ReviewRecord;
  evidence: RunEvidence[];
  rejectedResult?: boolean;
  cancelRequested?: boolean;
  retryReason?: string;
}
interface OfficeStep {
  id: string;
  spec: StepSpec;
  attempts: Attempt[];
  replacedBy?: string;
  blocker?: string;
  retryReason?: string;
}
interface DeliveryReceipt {
  id: string;
  taskId: string;
  sessionId: string;
  mode: DeliveryPlan['mode'];
  artifacts: OfficeArtifact[];
  reviews: ReviewRecord[];
  status: 'pending' | 'presented';
  presentationCommittedAt?: string;
  presentationId?: string;
  createdAt: string;
  supersededAt?: string;
  reason?: string;
}
interface OfficeTask {
  id: string;
  projectId: string;
  sessionId: string;
  requestId: string;
  intent: string;
  revision: number;
  phase: 'awaiting-authorization' | 'active' | 'paused' | 'stopped';
  phaseRevision?: number;
  plan?: PlanVersion;
  planHistory: PlanVersion[];
  materials: OfficeMaterial[];
  materialHistory: OfficeMaterial[];
  steps: OfficeStep[];
  receipts: DeliveryReceipt[];
  workVersions?: OfficeWorkVersion[];
  priority?: OfficePriority;
  priorityHistory?: OfficePriority[];
}
interface OfficeArtifacts {
  outputLocation(identity: RunIdentity): string;
  register(dispatch: Dispatch, output: RunOutput): Promise<{
    location: string;
    sha256: string;
  }>;
  check(artifact: OfficeArtifact): Promise<boolean>;
}
//#endregion
//#region src/office/files.d.ts
type FilePreview = {
  byteLength: number;
  sha256: string;
  bytes?: Buffer;
};
interface WorkerInput {
  name: string;
  version: string;
  sha256?: string;
  path: string;
  stepId?: string;
  key?: string;
  review?: boolean;
}
interface WorkPackage {
  cwd: string;
  inputs: WorkerInput[];
  prompt: string;
  fileCapabilities?: FileCapabilityEvidence[];
  /** The actual producer for a narrowly scoped independent review. */
  sourceRun?: Pick<ActualRun, 'provider' | 'runId'>;
}
declare class OfficeFiles implements OfficeArtifacts {
  readonly root: string;
  constructor(root: string);
  attempt(identity: RunIdentity): string;
  outputLocation(identity: RunIdentity): string;
  prepare(dispatch: Dispatch, fixed?: boolean): Promise<WorkPackage>;
  register(dispatch: Dispatch, output: RunOutput): Promise<{
    location: string;
    sha256: string;
  }>;
  check(artifact: OfficeArtifact): Promise<boolean>;
  openWorkVersion(artifact: OfficeArtifact): Promise<string>;
  workerInputPreview(work: WorkPackage, path: string, byteLimit?: number): Promise<FilePreview>;
  artifactPreview(artifact: OfficeArtifact, byteLimit?: number, start?: number): Promise<FilePreview>;
  workerReport(dispatch: Dispatch, result: unknown): Promise<void>;
  bridgeCheckpointReport(dispatch: Dispatch, filename: string): Promise<unknown>;
  resultReport(dispatch: Dispatch, bridge?: boolean): Promise<any>;
}
//#endregion
//#region src/office/bridge.d.ts
type CheckpointConsumer = (actual: ActualRun, input: WorkCheckpointInput) => Promise<{
  eventId: string;
  versionId: string;
  disposition: 'candidate' | 'published';
  reason?: string;
}>;
interface SettingState {
  enabled: string[];
  checks: Record<string, NonNullable<OfficeAgent['check']>>;
  workTags?: Record<string, string[]>;
}
type SettingAccess = {
  read(): Promise<SettingState>;
  update(change: (state: SettingState) => void): Promise<void>;
};
declare class OfficeBridge {
  readonly files: OfficeFiles;
  private readonly settings;
  private readonly server;
  private agents;
  private refreshedAt;
  private readonly probes;
  constructor(files: OfficeFiles, settings: SettingAccess, server?: string);
  private discovery;
  list(): Promise<OfficeAgent[]>;
  set(id: string, enabled: boolean): Promise<boolean>;
  setAgentTags(id: string, tags: string[]): Promise<true>;
  probe(id: string): Promise<true>;
  private probeOnce;
  available(id?: string): Promise<{
    available: boolean;
    reason: string;
  } | {
    available: boolean;
    reason?: undefined;
  }>;
  private stateEnv;
  eligibility(executor: StepSpec['executor'], requiresCheckpoints?: boolean, requiredFiles?: readonly FileCapability[]): Promise<{
    available: boolean;
    reason: string;
  } | {
    available: boolean;
    reason?: undefined;
  }>;
  private runs;
  start(dispatch: Dispatch, work: WorkPackage, onCheckpoint?: CheckpointConsumer, accepted?: RunAcceptance): Promise<RunObservation>;
  inspect(dispatch: Dispatch, prior?: ActualRun, onCheckpoint?: CheckpointConsumer): Promise<RunObservation>;
  private readCheckpoints;
  private outputReport;
  cancel(dispatch: Dispatch, actual: ActualRun): Promise<RunObservation>;
}
//#endregion
//#region src/office/core.d.ts
type RecordValue = Record<string, unknown>;
interface CoreTransport {
  call(operation: string, params: RecordValue): Promise<unknown>;
  close?(): void;
}
interface CoreProject {
  id: string;
  name: string;
  path?: string;
}
interface CoreTask {
  jid: string;
  projectId: string;
  revision: number;
  title: string;
  workRoot: string;
}
interface CoreProjectSource {
  name: string;
  path: string;
}
interface CoreOpenInput {
  sessionId: string;
  requestId?: string;
  intent: string;
  project?: string;
  jid?: string;
  newTask?: boolean;
}
interface BoundRecovery {
  sessionId: string;
  jid?: string;
  projectId?: string;
}
type CoreOpenResult = {
  status: 'opened';
  task: CoreTask;
  bound: true;
  replayed: boolean;
} | {
  status: 'candidates';
  projects: CoreProject[];
  reason: string;
  hasMore: boolean;
};
interface CoreOfficeOptions {
  workspace: string;
  launcher?: string;
  transport?: CoreTransport;
  leaseRoot?: string;
  leaseToken?: (jid: string) => string | undefined | Promise<string | undefined>;
}
interface OfficeRecord {
  id: string;
  projectId: string;
  revision: number;
  intent: string;
}
type FlowRecord<T> = Pick<CoreTask, 'jid' | 'title' | 'projectId'> & {
  state?: T;
  legacy: boolean;
};
declare class CoreOffice<T extends OfficeRecord = OfficeTask> {
  private readonly options;
  readonly workspace: string;
  private readonly transport;
  constructor(options: CoreOfficeOptions);
  close(): void;
  projects(): Promise<CoreProject[]>;
  resolveProject(selection: string): Promise<CoreProject | undefined>;
  private project;
  task(jid: string, project?: string): Promise<CoreTask>;
  private sessionJob;
  session(sessionId: string): Promise<CoreTask | undefined>;
  /** Core authenticates the current binding before reconciling this one task. */
  reconcileBoundJob(input: BoundRecovery): Promise<CoreTask>;
  /** Only the display path may read Core's local commit mirror. Commands still go through Core. */
  flowSession(sessionId: string, fresh?: boolean): Promise<FlowRecord<T> | undefined>;
  private localFlowSession;
  bindSession(sessionId: string, jid: string, project?: string): Promise<CoreTask>;
  open(input: CoreOpenInput): Promise<CoreOpenResult>;
  private decode;
  get(jid: string): Promise<{
    revision: number;
    graph: RecordValue | null;
    state?: T;
  }>;
  load(jid: string): Promise<T | undefined>;
  compareAndSwap(jid: string, expectedRevision: number | null, next: T): Promise<boolean>;
  private leaseFile;
  private localLease;
  private leaseToken;
  private acquireLease;
  projectSources(projectId: string, query: string, limit?: number): Promise<CoreProjectSource[]>;
  private projectDirectory;
  readProjectFile(projectId: string, source: string, commit?: string): Promise<CoreProjectFile>;
  receiveSource(jid: string, projectId: string, name: string, bytes: Uint8Array, sourceRef: string, replacement?: {
    expectedHash: string;
  }): Promise<{
    path: string;
    hash: string;
    revision: number;
  }>;
}
interface CoreProjectFile {
  projectId: string;
  path: string;
  hash: string;
  commit?: string;
  bytes: Buffer;
}
//#endregion
//#region src/office/ledger.d.ts
type AttachmentPart = {
  type: 'file';
  attachment: FileAttachmentRef;
} | {
  type: 'image';
  attachment: ImageAttachmentRef;
};
interface OfficeAnswer {
  id: string;
  question: string;
  values: string[];
}
interface HumanMessage {
  id: string;
  text: string;
  attachments: AttachmentPart[];
  answers?: OfficeAnswer[];
}
interface PendingIntake {
  message: HumanMessage;
  requestId: string;
  planOnly: boolean;
  projects: {
    id: string;
    name: string;
  }[];
  materials: OfficeMaterial[];
  projectOffset?: number;
  selectedProject?: string;
}
interface SessionState {
  messages: HumanMessage[];
  pending?: PendingIntake;
  requests: Record<string, {
    jid: string;
    projectId: string;
  }>;
}
declare class OfficeLedger {
  readonly root: string;
  constructor(root: string);
  private read;
  private update;
  session(id: string): Promise<SessionState>;
  editSession(id: string, change: (state: SessionState) => void): Promise<void>;
  settings(): Promise<SettingState>;
  editSettings(change: (state: SettingState) => void): Promise<void>;
}
//#endregion
//#region src/office/materials.d.ts
interface OfficeAttachmentRef {
  sessionId: string;
  messageId: string;
  attachmentId: string;
}
interface MaterialInput {
  id: string;
  name: string;
  source: OfficeMaterial['source'];
  reference: string;
  attachment?: OfficeAttachmentRef;
  commit?: string;
  expectedHash?: string;
}
interface ReceivedMaterial extends OfficeMaterial {
  origin?: OfficeAttachmentRef | {
    projectId: string;
    path: string;
    commit?: string;
  };
}
interface MaterialOptions {
  root: string;
  core: Pick<CoreOffice, 'readProjectFile' | 'receiveSource'>;
  attachments?: (reference: OfficeAttachmentRef) => Promise<Uint8Array | undefined>;
  allowedRoots?: readonly string[];
}
declare class OfficeMaterials {
  private readonly options;
  private readonly root;
  constructor(options: MaterialOptions);
  receive(input: MaterialInput, projectId?: string): Promise<ReceivedMaterial>;
  verify(material: OfficeMaterial): Promise<boolean>;
  fileInProject(jid: string, projectId: string, material: OfficeMaterial, replacement?: {
    expectedHash: string;
  }): ReturnType<CoreOffice['receiveSource']>;
  private directory;
  private pin;
  private readPin;
}
//#endregion
//#region src/office/native.d.ts
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'aiws-office': {
      kind: 'aiws-office';
    } & ContextFormed;
  }
}
interface Presets {
  mount(ctx: Context, name: string): Promise<unknown>;
  presetForSession?(session: Session): string | null;
}
declare function presets(ctx: Context): Presets | undefined;
interface Allocation {
  parent: SessionId;
  dispatch: Dispatch;
  work: WorkPackage;
}
declare class NativeOffice {
  private readonly ctx;
  private readonly files;
  private readonly allocations;
  private readonly running;
  constructor(ctx: Context, files: OfficeFiles);
  configurations(): Promise<{
    provider: string;
    model: string;
    reasoningEfforts: string[];
  }[]>;
  eligibility(executor: StepSpec['executor']): Promise<{
    available: boolean;
    reason: string;
  } | {
    available: boolean;
    reason?: undefined;
  }>;
  configurationEvidence(agent: Agent, dispatch: Dispatch): ActualRun | undefined;
  worker(agent: Agent): Allocation | undefined;
  start(dispatch: Dispatch, work: WorkPackage, owner: Agent): Promise<RunObservation>;
  inspect(dispatch: Dispatch): Promise<RunObservation>;
  cancel(dispatch: Dispatch): Promise<RunObservation>;
}
//#endregion
//#region src/office/host.d.ts
interface OfficeConfig {
  workspaceRoot?: string;
  launcher?: string;
  bridgeServer?: string;
  materialRoots?: string[];
}
interface ToolSpec<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  execute(raw: unknown, signal: AbortSignal): Promise<unknown>;
}
declare class OfficeHost {
  readonly ctx: Context;
  readonly core: CoreOffice;
  readonly files: OfficeFiles;
  readonly ledger: OfficeLedger;
  readonly materials: OfficeMaterials;
  readonly bridge: OfficeBridge;
  readonly native: NativeOffice;
  private readonly baseViews;
  private readonly current;
  private readonly sessionWork;
  private readonly ticks;
  private readonly pumping;
  private readonly deliveryChecks;
  private readonly blockedRescans;
  private readonly receiptWaits;
  private readonly controlling;
  private readonly probes;
  private closed;
  private constructor();
  private engine;
  static create(ctx: Context, config: OfficeConfig): Promise<OfficeHost>;
  dispose(): void;
  private static readAttachment;
  record(agent: Agent, message: UserMessage): Promise<void>;
  restore(agent: Agent): Promise<void>;
  private human;
  prepareQuestion(agent: Agent, raw: unknown): Promise<(value: unknown) => Promise<void>>;
  private handleInputMessage;
  private applyControl;
  observeControl(agent: Agent, message: UserMessage): void;
  private mutate;
  private scoped;
  private rawMaterials;
  private materialId;
  private inSession;
  private open;
  private receiveMaterials;
  private addMaterials;
  private describe;
  private track;
  finishControllerWait(agent: Agent): void;
  onWorkerIdle(agent: Agent): void;
  awaitScheduledReceipt(agent: Agent, jid: string, signal: AbortSignal): Promise<void>;
  onControllerIdle(agent: Agent): void;
  private schedule;
  private pump;
  private checkDelivery;
  private notify;
  private hasMessage;
  private availability;
  private inspectNative;
  private probeFiles;
  private start;
  private receiptMessage;
  private findReceipt;
  private presentReceipt;
  snapshot(sessionId: string, fresh?: boolean): Promise<TaskSnapshot>;
  openFile(sessionId: string, id: string, signal: AbortSignal): Promise<boolean>;
  private fastTextExecutor;
  private recordCheckpoint;
  workerTools(agent: Agent): ToolSpec[];
  controllerTools(agent: Agent): ToolSpec[];
}
//#endregion
//#region src/office/plugin.d.ts
declare const name = "aiws-next";
declare const inject: string[];
declare const Config: s<Schemastery.ObjectS<NoInfer<{
  workspaceRoot: s<string, string, "plain">;
  launcher: s<string, string, "plain">;
  bridgeServer: s<string, string, "plain">;
  materialRoots: s<string[], string[], "plain">;
}>>, Schemastery.ObjectT<NoInfer<{
  workspaceRoot: s<string, string, "plain">;
  launcher: s<string, string, "plain">;
  bridgeServer: s<string, string, "plain">;
  materialRoots: s<string[], string[], "plain">;
}>>, "plain">;
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'aiws-office/not-controller': Record<string, never>;
    'aiws-office/setup': Record<string, never>;
  }
  interface TypertRemoteMap {
    'aiwsOffice/snapshot': (sessionId: SessionId, fresh?: boolean) => Promise<TaskSnapshot>;
    'aiwsOffice/listAgents': () => Promise<OfficeAgent[]>;
    'aiwsOffice/setAgent': (id: string, enabled: boolean) => Promise<boolean>;
    'aiwsOffice/setAgentTags': (id: string, tags: string[]) => Promise<boolean>;
    'aiwsOffice/probeAgent': (id: string) => Promise<boolean>;
    'aiwsOffice/openFile': (sessionId: SessionId, id: string) => Promise<boolean>;
  }
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    aiwsOffice: OfficeRemote;
  }
}
declare class OfficeRemote extends TypertRemoteService {
  private readonly host;
  static inject: string[];
  constructor(ctx: Context, host: () => Promise<OfficeHost>);
  snapshot(sessionId: SessionId, fresh: boolean | undefined, signal: AbortSignal): Promise<TaskSnapshot>;
  listAgents(): Promise<OfficeAgent[]>;
  setAgent(id: string, enabled: boolean): Promise<boolean>;
  setAgentTags(id: string, tags: string[]): Promise<true>;
  probeAgent(id: string): Promise<true>;
  openFile(sessionId: SessionId, id: string, signal: AbortSignal): Promise<boolean>;
  private owner;
  private agentId;
  private assertController;
}
declare function apply(ctx: Context, config?: OfficeConfig): void;
//#endregion
export { Config, apply, inject, name, presets };