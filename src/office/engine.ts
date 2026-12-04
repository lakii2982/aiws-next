import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { BaseViewSource, SourceReadIssue } from './base-view.ts'
import { fileCapabilities, type FileCapability, type FileCapabilityEvidence } from './file-capabilities.ts'
import type { Troubleshooting } from './report.ts'

export interface OfficeMaterial {
  id: string
  name: string
  source: 'attachment' | 'path' | 'project'
  reference: string
  status: 'mentioned' | 'available' | 'unavailable'
  version?: string
  location?: string
  reason?: string
  remedy?: string
}

export interface OutputRef { stepId: string; key: string }
export interface InputRef extends OutputRef { versionId?: string }
export interface CheckpointInputRef extends InputRef { covered?: string[] }
export interface OutputSpec { key: string; kind: 'file' | 'text'; filename?: string }
export type ReviewVerdict = 'pass' | 'revise' | 'missing'
export interface CoverageRequirement { id: string; subject: OutputRef; scope: string; evidence: OutputRef[] }

export interface StepSpec {
  id: string
  title: string
  instructions: string
  executor: { kind: 'dsh' | 'bridge'; agentId?: string; provider?: string; model?: string; reasoningEffort?: string }
  alternateExecutors?: StepSpec['executor'][]
  /** `requestedAgentId` is verified by the host. `workTags` describe the step's work. */
  routing?: { requestedAgentId?: string; workTags?: string[] }
  /** Execution budget passed to Bridge, in seconds. */
  bridgeTimeoutSeconds?: number
  dependencies: string[]
  orderOnlyDependencies?: string[]
  materials: string[]
  fileCapabilities?: FileCapability[]
  baseViews?: BaseViewSource[]
  inputScope?: 'fixed' | 'live'
  outputs: OutputSpec[]
  inputs?: InputRef[]
  checkpointInputs?: CheckpointInputRef[]
  workFor?: OutputRef
  review?: InputRef[]
  trustedReviewRequirements?: string
  /** Derived from the current delivery plan and frozen with each review run. */
  reviewCoverageRequirements?: CoverageRequirement[]
  /** Host-only capability marker. It is never accepted from work_plan. */
  native?: { kind: 'fast-text-write' | 'fast-text-review' }
  when?: { stepId: string; verdict: ReviewVerdict }
}

export interface DeliveryPlan { mode: 'draft' | 'formal'; outputs: OutputRef[]; coverage?: CoverageRequirement[] }
export interface PlanInput { steps: StepSpec[]; reason: string; delivery?: DeliveryPlan; clearDelivery?: boolean }
export interface PlanVersion {
  revision: number
  reason: string
  stepIds: string[]
  delivery?: DeliveryPlan
  reassignment?: {
    stepId: string; attemptId?: string; executor: StepSpec['executor']; requestedAgentId?: string; releaseRequestedAgent?: true
  }
}

export interface RunIdentity { taskId: string; stepId: string; attemptId: string }
export interface ActualRun {
  provider: 'dsh' | 'bridge'
  runId: string
  agentId: string
  connection?: string
  modelProvider?: string
  model?: string
  reasoningEffort?: string
  configEvidence?: string
  configVerifiedAt?: string
  configVerificationStage?: 'before_prompt'
  fileCapabilities?: FileCapabilityEvidence[]
  acceptedAt?: string
  startedAt?: string
  canCancel?: boolean
}

export interface RunOutput { key: string; location?: string; text?: string }
export interface WorkCheckpointInput {
  eventId: string
  baseWorkVersionId: string | null
  requestHelp?: string
  output: RunOutput
  covered: string[]
  evidence: string[]
  pending?: string[]
  summary?: string
}
export interface ReviewIssue extends OutputRef { item: string; evidence: string; action: string }
export interface CoverageFinding {
  id: string
  findings: { versionId: string; locator: string }[]
  gaps?: string[]
}
export interface ReviewOutput {
  verdict: ReviewVerdict
  issues?: ReviewIssue[]
  evidence?: string[]
  pending?: string[]
  coverage?: CoverageFinding[]
}

export type RunObservation = (
  | { state: 'unknown'; reason?: string }
  | { state: 'not-started'; reason?: string; retryOnResume?: true }
  | { state: 'accepted'; actual: ActualRun; acceptedAt?: string; reason?: string }
  | { state: 'running'; actual: ActualRun }
  | { state: 'failed' | 'cancelled'; actual: ActualRun; endedAt?: string; reason?: string; outputs?: RunOutput[]; troubleshooting?: Troubleshooting[] }
  | {
      state: 'succeeded'
      actual: ActualRun
      endedAt?: string
      summary?: string
      troubleshooting?: Troubleshooting[]
      outputs?: RunOutput[]
      review?: ReviewOutput
    }
) & { sourceReadIssues?: SourceReadIssue[] }

export type RunAcceptance = (observation: Extract<RunObservation, { state: 'accepted' }>) => Promise<void>

export interface OfficeArtifact extends RunIdentity {
  versionId: string
  key: string
  kind: OutputSpec['kind']
  location: string
  sha256: string
}

export interface OfficeWorkVersion {
  id: string
  eventId: string
  eventFingerprint: string
  conflictingFingerprints?: string[]
  deliverable: OutputRef
  baseWorkVersionId: string | null
  artifact: OfficeArtifact
  covered: string[]
  evidence: string[]
  pending: string[]
  summary?: string
  disposition: 'published' | 'candidate'
  reason?: string
  requestHelp?: string
  checkpointAvailable?: boolean
  inputsDigest: string
  intentDigest: string
  ruleVersion: 1
  createdAt: string
}

export interface OfficeWorkFocus {
  focusStepIds?: string[]
  focusText?: string
}

export interface OfficePriority extends OfficeWorkFocus {
  deliverable: OutputRef | null
  revision: number
  eventId?: string
}

export interface ReviewRecord extends ReviewOutput {
  actual: ActualRun
  inspected: OfficeArtifact[]
  inputsDigest?: string
}

export interface Dispatch {
  identity: RunIdentity
  step: StepSpec
  materials: OfficeMaterial[]
  artifacts: OfficeArtifact[]
  reviewArtifacts: OfficeArtifact[]
  outputLocation: string
  selectionReason?: string
  routeReason?: string
  requiresCheckpoints?: boolean
  resumeCheckpoints?: Pick<OfficeWorkVersion, 'artifact' | 'covered' | 'pending'>[]
  checkpointVersionIds?: string[]
  workVersionBases?: { deliverable: OutputRef; versionId: string | null; intentDigest: string }[]
  workFocus?: OfficeWorkFocus
}

export type AttemptState =
  | 'claimed'
  | 'submitting'
  | 'unknown'
  | 'not-started'
  | 'accepted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'conflicting'

interface RunEvidence {
  state: RunObservation['state']
  fingerprint: string
  actual?: ActualRun
  endedAt?: string
  reason?: string
}

export interface Attempt {
  dispatch: Dispatch
  state: AttemptState
  claimedAt: string
  submittedAt?: string
  observedAt?: string
  sourceReadIssues?: SourceReadIssue[]
  acceptedAt?: string
  actual?: ActualRun
  reason?: string
  endedAt?: string
  summary?: string
  troubleshooting?: Troubleshooting[]
  artifacts: OfficeArtifact[]
  review?: ReviewRecord
  evidence: RunEvidence[]
  rejectedResult?: boolean
  cancelRequested?: boolean
  retryReason?: string
}

export interface OfficeStep {
  id: string
  spec: StepSpec
  attempts: Attempt[]
  replacedBy?: string
  blocker?: string
  retryReason?: string
}

export interface DeliveryReceipt {
  id: string
  taskId: string
  sessionId: string
  mode: DeliveryPlan['mode']
  artifacts: OfficeArtifact[]
  reviews: ReviewRecord[]
  status: 'pending' | 'presented'
  presentationCommittedAt?: string
  presentationId?: string
  createdAt: string
  supersededAt?: string
  reason?: string
}

export interface NewOfficeTask {
  id: string
  projectId: string
  sessionId: string
  requestId: string
  intent: string
  planOnly: boolean
  materials?: OfficeMaterial[]
}

export interface OfficeTask {
  id: string
  projectId: string
  sessionId: string
  requestId: string
  intent: string
  revision: number
  phase: 'awaiting-authorization' | 'active' | 'paused' | 'stopped'
  phaseRevision?: number
  plan?: PlanVersion
  planHistory: PlanVersion[]
  materials: OfficeMaterial[]
  materialHistory: OfficeMaterial[]
  steps: OfficeStep[]
  receipts: DeliveryReceipt[]
  workVersions?: OfficeWorkVersion[]
  priority?: OfficePriority
  priorityHistory?: OfficePriority[]
}

export interface OfficeStore {
  load(taskId: string): Promise<OfficeTask | undefined>
  compareAndSwap(taskId: string, expectedRevision: number | null, next: OfficeTask): Promise<boolean>
}

export interface OfficeExecutor {
  /** Bridge configurations that may be considered. `available` still checks the individual dispatch. */
  routeCandidates?(dispatch: Dispatch): Promise<Array<{ executor: StepSpec['executor']; workTags: string[] }>>
  available(dispatch: Dispatch): Promise<{ available: boolean; reason?: string }>
  start(dispatch: Dispatch, accepted?: RunAcceptance): Promise<RunObservation>
  inspect(dispatch: Dispatch, actual?: ActualRun): Promise<RunObservation>
  cancel?(dispatch: Dispatch, actual: ActualRun): Promise<RunObservation>
}

export interface OfficeArtifacts {
  outputLocation(identity: RunIdentity): string
  register(dispatch: Dispatch, output: RunOutput): Promise<{ location: string; sha256: string }>
  check(artifact: OfficeArtifact): Promise<boolean>
}

export interface OfficePresenter {
  present(receipt: DeliveryReceipt, commit: () => Promise<void>): Promise<string>
  find?(receipt: DeliveryReceipt): Promise<string | undefined>
}

export class OfficeError extends Error {
  constructor(
    readonly code: 'not-found' | 'conflict' | 'invalid' | 'blocked' | 'stopped',
    message: string,
    readonly revision?: number,
  ) {
    super(message)
    this.name = 'OfficeError'
  }
}

function invalid(message: string): never {
  throw new OfficeError('invalid', message)
}

function blocked(message: string): never {
  throw new OfficeError('blocked', message)
}

function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const record = entry as Record<string, unknown>
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]))
  })
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value) ?? 'undefined').digest('hex')
}

function identical(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b)
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function routeAgentId(executor: StepSpec['executor']): string | undefined {
  return executor.kind === 'dsh' ? 'native' : executor.agentId === 'native' ? undefined : executor.agentId
}

function explicitConfiguration(executor: StepSpec['executor']): boolean {
  return Boolean(executor.provider?.trim() && executor.model?.trim() && !/astra/iu.test(executor.model)
    && executor.reasoningEffort?.trim() && (executor.kind !== 'bridge' || executor.agentId?.trim()))
}

function normalizedWorkTags(tags: readonly string[]): Set<string> {
  return new Set(tags.map(tag => tag.normalize('NFKC').trim().toLowerCase()).filter(Boolean))
}

function nativeOnlyRoute(step: StepSpec): boolean {
  return Boolean(step.native || step.inputScope === 'fixed' || step.baseViews?.length)
}

function allowsDiscoveredBridgeRoute(dispatch: Dispatch): boolean {
  const { step } = dispatch
  const plannedBridge = [step.executor, ...(step.alternateExecutors ?? [])]
    .some(executor => executor.kind === 'bridge' && explicitConfiguration(executor))
  if (!plannedBridge) return false
  const nativeFixedInputs = step.executor.kind === 'dsh' && step.inputScope !== 'live'
    && (dispatch.artifacts.length || dispatch.materials.length)
  return !(nativeOnlyRoute(step) || nativeFixedInputs || dispatch.reviewArtifacts.length || step.review?.length
    || step.trustedReviewRequirements || step.reviewCoverageRequirements?.length)
}

function currentSteps(task: OfficeTask): OfficeStep[] {
  return (task.plan?.stepIds ?? []).map((id) => task.steps.find((step) => step.id === id)!)
}

function latest(step: OfficeStep): Attempt | undefined {
  return step.attempts.at(-1)
}

function sameOutput(a: OutputRef, b: OutputRef): boolean {
  return a.stepId === b.stepId && a.key === b.key
}

function isDeliverable(task: OfficeTask, output: OutputRef): boolean {
  return task.plan?.delivery?.outputs.some((ref) => sameOutput(ref, output)) ?? false
}

function workVersion(task: OfficeTask, output: OutputRef): OfficeWorkVersion | undefined {
  return task.workVersions?.findLast((entry) => entry.disposition === 'published' && sameOutput(entry.deliverable, output)
    && lookup(task, entry.artifact)?.state !== 'conflicting')
}

export function currentWorkVersions(task: OfficeTask): OfficeWorkVersion[] {
  const steps = currentSteps(task)
  return (task.plan?.delivery?.outputs ?? []).flatMap((output) => {
    const step = steps.find((entry) => entry.spec.id === output.stepId)
    const version = step && deliveryBranch(task, steps, step) === 'active' && workVersion(task, output)
    return version ? [version] : []
  })
}

export function coordinatorPlan(task: OfficeTask) {
  if (!task.plan) return undefined
  const steps = currentSteps(task)
  const specifications = steps.map(({ spec }) => spec)
  const logicalIds = new Map(steps.map((step) => [step.id, step.spec.id]))
  const artifactMetadata = ({ key, versionId, sha256 }: OfficeArtifact) => ({ key, versionId, sha256 })
  return {
    revision: task.plan.revision,
    reason: task.plan.reason,
    steps: steps.map(({ spec: { trustedReviewRequirements, reviewCoverageRequirements, native, ...editable } }) => editable),
    delivery: task.plan.delivery,
    unboundDependencies: specifications.flatMap(spec => unboundDependencies(spec, specifications)
      .map(dependency => ({ stepId: spec.id, dependency }))),
    historicalOutputs: task.steps.flatMap((step) => step.attempts.flatMap((attempt) =>
      attempt.state === 'succeeded' && attempt.actual && (!logicalIds.has(step.id) || attempt !== latest(step))
        ? attempt.artifacts.map((artifact) => ({
          stepId: step.spec.id, instanceId: step.id, ...artifactMetadata(artifact),
        }))
        : [])),
    results: steps.flatMap((step) => {
      const attempt = latest(step)
      if (!attempt) return []
      const review = attempt.review
      return [{
        stepId: step.spec.id,
        instanceId: step.id,
        attemptId: attempt.dispatch.identity.attemptId,
        state: attempt.state,
        fileCapabilities: attempt.actual?.fileCapabilities,
        outputs: attempt.artifacts.map(artifactMetadata),
        review: review && {
          verdict: review.verdict,
          issues: review.issues,
          evidence: review.evidence,
          pending: review.pending,
          coverage: review.coverage,
          inspected: review.inspected.map((artifact) => ({
            stepId: logicalIds.get(artifact.stepId) ?? artifact.stepId,
            ...artifactMetadata(artifact),
          })),
        },
      }]
    }),
  }
}

function lookup(task: OfficeTask, identity: RunIdentity): Attempt | undefined {
  if (identity.taskId !== task.id) return undefined
  return task.steps.find((step) => step.id === identity.stepId)?.attempts.find(
    (attempt) => attempt.dispatch.identity.attemptId === identity.attemptId,
  )
}

function terminal(state: AttemptState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'not-started'
}

function relationships(step: StepSpec): string[] {
  return [...step.dependencies, ...(step.when ? [step.when.stepId] : [])]
}

function planRelationships(step: StepSpec): string[] {
  return [...new Set([...relationships(step), ...(step.checkpointInputs ?? []).filter((ref) => !ref.versionId)
    .map((ref) => ref.stepId)])]
}

function requiresDynamicCheckpoints(steps: OfficeStep[], sourceId: string): boolean {
  return steps.some(({ spec }) => spec.checkpointInputs?.some((ref) => !ref.versionId && ref.stepId === sourceId))
}

function dataReferences(step: StepSpec): InputRef[] {
  return [...(step.inputs ?? []), ...(step.review ?? []), ...(step.checkpointInputs ?? [])]
}

export function unboundDependencies(step: StepSpec, specifications: StepSpec[]): string[] {
  const bound = new Set([...dataReferences(step).map(ref => ref.stepId), ...(step.orderOnlyDependencies ?? [])])
  return step.dependencies.filter(id => !bound.has(id) && specifications.some(source => source.id === id && source.outputs.length))
}

function coversRequirement(step: StepSpec, requirement: CoverageRequirement): boolean {
  const inputs = [...(step.inputs ?? []), ...(step.review ?? [])]
  return Boolean(step.review?.some(ref => sameOutput(ref, requirement.subject))
    && requirement.evidence.every(output => inputs.some(ref => sameOutput(ref, output))))
}

export function coverageArtifacts(dispatch: Dispatch, requirement: CoverageRequirement): OfficeArtifact[] {
  const sources = [
    ...(dispatch.step.inputs ?? []).map((ref, index) => ({ ref, artifact: dispatch.artifacts[index] })),
    ...(dispatch.step.review ?? []).map((ref, index) => ({ ref, artifact: dispatch.reviewArtifacts[index] })),
  ]
  return requirement.evidence.flatMap(output => {
    const source = sources.find(({ ref }) => sameOutput(ref, output))
    return source?.artifact ? [source.artifact] : []
  })
}

function validatePlan(task: OfficeTask, plan: PlanInput): void {
  if (!plan.reason.trim()) invalid('计划需要调整原因')
  const byId = new Map(plan.steps.map((step) => [step.id, step]))
  if (byId.size !== plan.steps.length) invalid('计划中的步骤标识重复')
  const assertRef = (ref: OutputRef) => {
    if (!byId.get(ref.stepId)?.outputs.some((output) => output.key === ref.key)) {
      invalid(`找不到步骤 ${ref.stepId} 的产物 ${ref.key}`)
    }
  }
  const visited = new Set<string>()
  const visiting = new Set<string>()
  const current = new Map(currentSteps(task).map(step => [step.spec.id, step.spec]))
  const rawPaths = [...task.materials, ...task.materialHistory]
    .filter(material => material.source === 'path' && isAbsolute(material.reference))
  const visit = (step: StepSpec) => {
    if (visiting.has(step.id)) invalid(`步骤 ${step.id} 的依赖成环`)
    if (visited.has(step.id)) return
    if (!/^[A-Za-z0-9_-]+$/.test(step.id) || !step.title.trim() || !step.instructions.trim()) {
      invalid('步骤需要有效标识、标题及执行要求')
    }
    if (!['dsh', 'bridge'].includes(step.executor.kind)) invalid(`步骤 ${step.id} 的执行入口无效`)
    if (step.fileCapabilities?.some(capability => !fileCapabilities.includes(capability))) invalid(`步骤 ${step.id} 的文件能力无效`)
    if (step.baseViews?.length && (step.executor.kind !== 'dsh' || step.alternateExecutors?.some(candidate => candidate.kind !== 'dsh')
      || step.inputScope === 'live'
      || new Set(step.baseViews.map(source => source.id)).size !== step.baseViews.length)) {
      invalid(`步骤 ${step.id} 的飞书视图需要不重复的来源标识和 DSH 原生执行入口`)
    }
    if (step.inputScope === 'fixed' && (step.executor.kind !== 'dsh' || step.alternateExecutors?.some(candidate => candidate.kind !== 'dsh'))) {
      invalid(`步骤 ${step.id} 的固定输入权限需要 DSH 原生执行入口`)
    }
    if (step.instructions !== current.get(step.id)?.instructions) {
      const instructions = step.instructions.normalize('NFC')
      const raw = rawPaths.find(({ reference }) => {
        const path = reference.normalize('NFC').replace(/\/+$/u, '')
        if (!path) return false
        const suffix = instructions.split(path).slice(1)
        return suffix.some(tail => !tail || /^[\/\s'"`）)\]』」’”，、。；：？！？]/u.test(tail))
      })
      if (raw) invalid(`步骤 ${step.id} 直接引用材料 ${raw.name} 的原始路径。${raw.status === 'available'
        ? `请声明 materials 中的 ${raw.id} 并按输入清单读取固定版本。`
        : '原材料不可用，请补交可固定的文件或由有权步骤从原来源取证。'}`)
    }
    if (step.orderOnlyDependencies?.some(id => !step.dependencies.includes(id) || dataReferences(step).some(ref => ref.stepId === id))) {
      invalid(`步骤 ${step.id} 的纯顺序依赖必须在 dependencies 中，且不能同时声明数据引用`)
    }
    if (step.alternateExecutors?.some(candidate => !['dsh', 'bridge'].includes(candidate.kind) || !explicitConfiguration(candidate))) {
      invalid(`步骤 ${step.id} 的备选执行者需要具体入口、非 Astra 模型和推理强度`)
    }
    if (step.bridgeTimeoutSeconds !== undefined && (!Number.isInteger(step.bridgeTimeoutSeconds)
      || step.bridgeTimeoutSeconds < 1 || step.bridgeTimeoutSeconds > Math.floor(2_147_483_647 / 1000))) {
      invalid(`步骤 ${step.id} 的 Bridge 运行时限必须是有效的正整数秒数`)
    }
    if (new Set(step.outputs.map((output) => output.key)).size !== step.outputs.length) {
      invalid(`步骤 ${step.id} 的输出标识重复`)
    }
    for (const output of step.outputs) {
      if (!/^[A-Za-z0-9_-]+$/.test(output.key) || !['file', 'text'].includes(output.kind)) {
        invalid(`步骤 ${step.id} 的输出约定无效`)
      }
      if (output.filename && (!/^[^/\\\u0000]+$/.test(output.filename)
        || output.filename === '.' || output.filename === '..')) {
        invalid(`步骤 ${step.id} 的输出文件名无效`)
      }
    }
    if (step.when && !byId.get(step.when.stepId)?.review?.length) {
      invalid(`步骤 ${step.id} 的分支条件需要引用复核步骤`)
    }
    for (const ref of [...(step.inputs ?? []), ...(step.review ?? [])]) {
      if (ref.versionId !== undefined) {
        if (!/^[a-f0-9]{64}$/u.test(ref.versionId) || !pinnedOutput(task, ref)) {
          invalid(`找不到步骤 ${ref.stepId} 的产物 ${ref.key} 所指定的成功版本`)
        }
        continue
      }
      assertRef(ref)
      if (!step.dependencies.includes(ref.stepId)) {
        invalid(`步骤 ${step.id} 必须声明产物 ${ref.stepId}/${ref.key} 的依赖`)
      }
    }
    for (const ref of step.checkpointInputs ?? []) {
      if (ref.stepId === step.id || ref.covered?.some((entry) => !entry.trim())) {
        invalid(`步骤 ${step.id} 的检查点依赖无效`)
      }
      if (!ref.versionId) assertRef(ref)
      else if (!pinnedCheckpoint(task, ref)) invalid(`找不到已登记的检查点版本 ${ref.versionId}`)
    }
    if (step.workFor) {
      const workFor = step.workFor
      assertRef(workFor)
      const target = byId.get(workFor.stepId)?.outputs.find((output) => output.key === workFor.key)
      if (step.outputs.length !== 1 || step.outputs[0]?.kind !== target?.kind || !step.checkpointInputs?.length || step.review?.length
        || !plan.delivery?.outputs.some((ref) => sameOutput(ref, workFor))
        || plan.delivery.outputs.some((ref) => ref.stepId === step.id)) {
        invalid(`步骤 ${step.id} 需要为单个交付项制作独立工作版本`)
      }
    }
    visiting.add(step.id)
    for (const dependency of planRelationships(step)) {
      const predecessor = byId.get(dependency)
      if (!predecessor) invalid(`步骤 ${step.id} 的依赖 ${dependency} 不存在`)
      visit(predecessor)
    }
    visiting.delete(step.id)
    visited.add(step.id)
  }
  for (const step of plan.steps) visit(step)
  if (plan.delivery) {
    if (!['draft', 'formal'].includes(plan.delivery.mode) || !plan.delivery.outputs.length) {
      invalid('交付需要明确交付级别及产物范围')
    }
    if (new Set(plan.delivery.outputs.map((ref) => JSON.stringify([ref.stepId, ref.key]))).size
      !== plan.delivery.outputs.length) invalid('交付范围包含重复产物')
    for (const ref of plan.delivery.outputs) {
      if ('versionId' in ref) invalid('交付只可引用当前计划的输出')
      assertRef(ref)
    }
    const coverage = plan.delivery.coverage ?? []
    if (coverage.length && plan.delivery.mode !== 'formal') invalid('业务覆盖要求须绑定正式交付范围')
    if (new Set(coverage.map(requirement => requirement.id)).size !== coverage.length) invalid('正式交付的覆盖要求标识重复')
    for (const requirement of coverage) {
      if (!requirement.id.trim() || !requirement.scope.trim() || !requirement.evidence.length
        || new Set(requirement.evidence.map(ref => JSON.stringify([ref.stepId, ref.key]))).size !== requirement.evidence.length
        || !plan.delivery.outputs.some(ref => sameOutput(ref, requirement.subject))) {
        invalid(`覆盖要求 ${requirement.id} 需要明确交付产物、验收范围和证据输出`)
      }
      for (const ref of requirement.evidence) assertRef(ref)
      if (!plan.steps.some(step => coversRequirement(step, requirement))) {
        invalid(`覆盖要求 ${requirement.id} 缺少同时引用该交付产物及所需证据的独立复核步骤`)
      }
    }
  }
}

function validateMaterials(materials: OfficeMaterial[]): void {
  if (new Set(materials.map((material) => material.id)).size !== materials.length) {
    invalid('同一次材料接收中的材料标识重复')
  }
  for (const material of materials) {
    if (!material.id.trim() || !material.name.trim() || !material.reference.trim()
      || !['attachment', 'path', 'project'].includes(material.source)
      || !['mentioned', 'available', 'unavailable'].includes(material.status)
      || (material.status === 'available' && (!material.version?.trim() || !material.location?.trim()))) {
      invalid(`材料 ${material.name} 的接收记录无效`)
    }
  }
}

function sameExecution(a: StepSpec, b: StepSpec): boolean {
  return identical({ ...a, title: undefined }, { ...b, title: undefined })
}

function completedAttempt(step: OfficeStep): Attempt | undefined {
  const attempt = latest(step)
  return attempt?.state === 'succeeded' && !step.attempts.slice(0, -1).some((old) => !terminal(old.state))
    ? attempt
    : undefined
}

async function reusableStep(
  task: OfficeTask,
  spec: StepSpec,
  predecessors: OfficeStep[],
  check: (artifact: OfficeArtifact) => Promise<boolean>,
): Promise<OfficeStep | undefined> {
  const upstream = new Map(predecessors.map((step) => [step.spec.id, completedAttempt(step)]))
  if ([...upstream.values()].some((attempt) => !attempt)) return
  if (spec.when) {
    const review = upstream.get(spec.when.stepId)?.review
    if (!review || review.verdict !== spec.when.verdict || !independentReview(task, review)) return
  }
  const attemptsById = new Map(task.steps.map((step) => [step.id, step]))
  const plans = task.plan ? [...task.planHistory, task.plan].reverse() : []
  const considered = new Set<string>()
  for (const plan of plans) {
    if (!predecessors.every((step) => plan.stepIds.includes(step.id))) continue
    const step = plan.stepIds.map((id) => attemptsById.get(id)).find((entry) => entry?.spec.id === spec.id)
    if (!step || considered.has(step.id) || !sameExecution(step.spec, spec)) continue
    considered.add(step.id)
    const attempt = completedAttempt(step)
    if (!attempt?.actual) continue
    const { dispatch, artifacts } = attempt
    const allowed = [spec.executor, ...(spec.alternateExecutors ?? [])]
    // New attempts persist the engine's selection, including catalog routes.
    // Legacy attempts have only the routes explicitly listed in their plan.
    if ((!dispatch.selectionReason && !allowed.some(candidate => identical(candidate, dispatch.step.executor)))
      || !sameExecution({ ...dispatch.step, executor: spec.executor }, spec)) continue
    if (spec.materials.length !== dispatch.materials.length || !spec.materials.every((id, index) => {
      const current = task.materials.find((material) => material.id === id)
      const received = dispatch.materials[index]
      return current?.status === 'available' && received?.id === id
        && sameMaterialScope(current, received)
    })) continue
    const matches = (refs: InputRef[], pinned: OfficeArtifact[]) => refs.length === pinned.length
      && refs.every((ref, index) => {
        const selected = ref.versionId ? pinnedOutput(task, ref)
          : upstream.get(ref.stepId)?.artifacts.find((artifact) => artifact.key === ref.key)
        return selected && selected.versionId === pinned[index]?.versionId && selected.sha256 === pinned[index]?.sha256
      })
    if (!matches(spec.inputs ?? [], dispatch.artifacts) || !matches(spec.review ?? [], dispatch.reviewArtifacts)) continue
    const pinned = [...artifacts, ...dispatch.artifacts, ...dispatch.reviewArtifacts]
    if ((await Promise.all(pinned.map(check))).every(Boolean)) return step
  }
}

async function replacePlan(
  task: OfficeTask,
  input: PlanInput,
  check: (artifact: OfficeArtifact) => Promise<boolean>,
  changedMaterials = new Set<string>(),
): Promise<void> {
  validatePlan(task, input)
  const previous = new Map(currentSteps(task).map((step) => [step.spec.id, step]))
  const specifications = new Map(input.steps.map(({ reviewCoverageRequirements: _previous, ...step }) => {
    const requirements = input.delivery?.coverage?.filter(requirement => coversRequirement(step, requirement))
    const spec = requirements?.length ? { ...step, reviewCoverageRequirements: requirements } : step
    return [spec.id, spec]
  }))
  const selected = new Map<string, OfficeStep>()
  const revision = (task.plan?.revision ?? 0) + 1
  async function select(spec: StepSpec): Promise<OfficeStep> {
    const known = selected.get(spec.id)
    if (known) return known
    const predecessors: OfficeStep[] = []
    for (const id of planRelationships(spec)) predecessors.push(await select(specifications.get(id)!))
    const old = previous.get(spec.id)
    let step = old && sameExecution(old.spec, spec) && !spec.materials.some((id) => changedMaterials.has(id))
      && predecessors.every((dependency) => previous.get(dependency.spec.id)?.id === dependency.id)
      ? old
      : await reusableStep(task, spec, predecessors, check)
    if (!step) {
      const id = task.steps.some((entry) => entry.spec.id === spec.id) ? `${spec.id}@${revision}` : spec.id
      step = { id, spec: structuredClone(spec), attempts: [] }
      task.steps.push(step)
    }
    if (old && old.id !== step.id) old.replacedBy = step.id
    step.replacedBy = undefined
    step.spec.title = spec.title
    selected.set(spec.id, step)
    return step
  }
  const stepIds: string[] = []
  for (const spec of specifications.values()) stepIds.push((await select(spec)).id)
  for (const old of previous.values()) {
    if (stepIds.includes(old.id)) continue
    const attempt = latest(old)
    if (attempt?.state === 'claimed') {
      attempt.state = 'not-started'
      attempt.reason = '计划调整时尚未提交执行入口'
    }
  }
  if (task.plan) task.planHistory.push(task.plan)
  task.plan = { revision, reason: input.reason, stepIds, delivery: structuredClone(input.delivery) }
}

function successfulAttempt(task: OfficeTask, step: OfficeStep): Attempt | undefined {
  const attempt = completedAttempt(step)
  if (!attempt || missingPinnedInput(task, step) || !checkpointInputsMatch(task, step.spec, attempt.dispatch)) return undefined
  const steps = currentSteps(task)
  for (const id of relationships(step.spec)) {
    const predecessor = steps.find((entry) => entry.spec.id === id)
    if (!predecessor || !successfulAttempt(task, predecessor)) return undefined
  }
  return attempt
}

function selectedOutput(task: OfficeTask, steps: OfficeStep[], ref: OutputRef): OfficeArtifact | undefined {
  const step = steps.find((entry) => entry.spec.id === ref.stepId)
  return step && successfulAttempt(task, step)?.artifacts.find((artifact) => artifact.key === ref.key)
}

function pinnedOutput(task: OfficeTask, ref: InputRef): OfficeArtifact | undefined {
  for (const step of task.steps) {
    if (step.spec.id !== ref.stepId) continue
    for (const attempt of step.attempts) {
      if (attempt.state !== 'succeeded' || !attempt.actual) continue
      const artifact = attempt.artifacts.find((output) =>
        output.versionId === ref.versionId && output.key === ref.key
        && output.taskId === task.id && output.stepId === step.id
        && output.attemptId === attempt.dispatch.identity.attemptId)
      if (artifact) return artifact
    }
  }
}

function selectedInput(task: OfficeTask, steps: OfficeStep[], ref: InputRef): OfficeArtifact | undefined {
  return ref.versionId ? pinnedOutput(task, ref) : selectedOutput(task, steps, ref)
}

function matchesCheckpoint(entry: OfficeWorkVersion, ref: CheckpointInputRef): boolean {
  return Boolean(entry.checkpointAvailable && entry.artifact.key === ref.key
    && (!ref.versionId || entry.artifact.versionId === ref.versionId)
    && (ref.covered ?? []).every((item) => entry.covered.includes(item)))
}

function pinnedCheckpoint(task: OfficeTask, ref: CheckpointInputRef): OfficeWorkVersion | undefined {
  return task.workVersions?.find((entry) => matchesCheckpoint(entry, ref)
    && entry.artifact.taskId === task.id
    && task.steps.some((step) => step.id === entry.artifact.stepId && step.spec.id === ref.stepId)
    && lookup(task, entry.artifact)?.dispatch.step.outputs.some((output) => output.key === ref.key))
}

function sameCheckpointSourceScope(current: StepSpec, dispatch: Dispatch): boolean {
  const scope = ({ title, executor, alternateExecutors, routing, bridgeTimeoutSeconds, native, inputs, review, checkpointInputs, ...rest }: StepSpec) => ({
    ...rest,
    inputs: inputs?.map(({ versionId, ...ref }) => ref),
    review: review?.map(({ versionId, ...ref }) => ref),
    checkpointInputs: checkpointInputs?.map(({ versionId, ...ref }) => ref),
  })
  const agrees = (ref: InputRef, versionId: string | undefined) => !ref.versionId || ref.versionId === versionId
  return identical(scope(current), scope(dispatch.step))
    && (current.inputs ?? []).every((ref, index) => agrees(ref, dispatch.artifacts[index]?.versionId))
    && (current.review ?? []).every((ref, index) => agrees(ref, dispatch.reviewArtifacts[index]?.versionId))
    && (current.checkpointInputs ?? []).every((ref, index) => agrees(ref, dispatch.checkpointVersionIds?.[index]))
}

function checkpointSourceCurrent(task: OfficeTask, entry: OfficeWorkVersion): boolean {
  const steps = currentSteps(task)
  const seen = new Set<Attempt>()
  const verifySource = (attempt: Attempt | undefined): boolean => {
    if (!attempt || !verifiedConfiguration(attempt) || attempt.state === 'conflicting'
      || attempt.state === 'not-started') return false
    if (seen.has(attempt)) return true
    seen.add(attempt)
    const { dispatch } = attempt
    const current = steps.find((step) => step.spec.id === dispatch.step.id)?.spec
    if (current && !sameCheckpointSourceScope(current, dispatch)) return false
    const { materials, artifacts, reviewArtifacts } = dispatch
    return materials.every((original) => {
      const latestMaterial = task.materials.find((material) => material.id === original.id)
      return latestMaterial?.status === 'available' && sameMaterialScope(latestMaterial, original)
    }) && [...artifacts, ...reviewArtifacts].every((artifact) => verifySource(lookup(task, artifact)))
  }
  return verifySource(lookup(task, entry.artifact))
}

function selectedCheckpoint(task: OfficeTask, ref: CheckpointInputRef): OfficeWorkVersion | undefined {
  if (ref.versionId) {
    const entry = pinnedCheckpoint(task, ref)
    return entry && checkpointSourceCurrent(task, entry) ? entry : undefined
  }
  const source = currentSteps(task).find((step) => step.spec.id === ref.stepId)
  const attempt = source && latest(source)
  if (!source || !attempt || source.retryReason) return
  const entry = task.workVersions?.findLast((entry) => matchesCheckpoint(entry, ref)
    && entry.artifact.stepId === source.id && entry.artifact.attemptId === attempt.dispatch.identity.attemptId)
  return entry && checkpointSourceCurrent(task, entry) ? entry : undefined
}

function checkpointInputs(task: OfficeTask, step: StepSpec): Array<OfficeWorkVersion | undefined> {
  return (step.checkpointInputs ?? []).map((ref) => selectedCheckpoint(task, ref))
}

function checkpointInputsMatch(task: OfficeTask, step: StepSpec, dispatch: Dispatch): boolean {
  return (step.checkpointInputs ?? []).every((ref, index) => {
    const versionId = dispatch.checkpointVersionIds?.[index]
    return versionId && (!ref.versionId || ref.versionId === versionId) && selectedCheckpoint(task, { ...ref, versionId })
  })
}

function needsNewWorkVersion(task: OfficeTask, step: OfficeStep, attempt: Attempt): boolean {
  if (!step.spec.workFor) return false
  const inputs = checkpointInputs(task, step.spec)
  const changedInputs = !identical(inputs.map((input) => input?.artifact.versionId), attempt.dispatch.checkpointVersionIds)
  const changedFocus = Boolean(workFocus(task, step.spec.workFor))
    && attempt.dispatch.workVersionBases?.[0]?.intentDigest !== workIntentDigest(task, step.spec.workFor)
  return inputs.every(Boolean) && (changedInputs || changedFocus)
}

function dispatchInputsMatch(task: OfficeTask, dispatch: Dispatch): boolean {
  const steps = currentSteps(task)
  const current = steps.find((step) => step.id === dispatch.identity.stepId)
  if (!current) return false
  if (!relationships(current.spec).every((id) => {
    const predecessor = steps.find((entry) => entry.spec.id === id)
    return predecessor && successfulAttempt(task, predecessor)
  }) || deliveryBranch(task, steps, current) !== 'active') return false
  const materialInputs = current.spec.materials.map((id) => task.materials.find((material) => material.id === id))
  if (!materialInputs.every((entry, index) => {
    const pinned = dispatch.materials[index]
    return entry?.status === 'available' && pinned?.id === entry.id && sameMaterialScope(entry, pinned)
  }) || materialInputs.length !== dispatch.materials.length) return false
  const matches = (ref: InputRef, artifact: OfficeArtifact | undefined) => {
    const selected = selectedInput(task, steps, ref)
    return selected && selected.versionId === artifact?.versionId && selected.sha256 === artifact.sha256
  }
  if (!(current.spec.inputs ?? []).every((ref, index) => matches(ref, dispatch.artifacts[index]))
    || !(current.spec.review ?? []).every((ref, index) => matches(ref, dispatch.reviewArtifacts[index]))) return false
  return checkpointInputsMatch(task, current.spec, dispatch) && (dispatch.resumeCheckpoints ?? []).every(({ artifact }) =>
    task.workVersions?.some(entry => entry.artifact.versionId === artifact.versionId && entry.checkpointAvailable
      && !entry.conflictingFingerprints?.length && checkpointSourceCurrent(task, entry)))
}

function workIntentDigest(task: OfficeTask, output: OutputRef): string {
  const target = currentSteps(task).find((step) => step.spec.id === output.stepId)
  const spec = target?.spec.outputs.find((entry) => entry.key === output.key)
  return fingerprint([task.intent, task.plan?.delivery?.mode, isDeliverable(task, output), target?.id, spec, workFocus(task, output)])
}

function workFocus(task: OfficeTask, output: OutputRef): OfficeWorkFocus | undefined {
  const { priority } = task
  if (!priority?.deliverable || !sameOutput(priority.deliverable, output)) return
  const { focusText } = priority
  const allowedIds = priority.focusStepIds?.length ? new Set(prioritySteps(task, output).map((step) => step.spec.id)) : undefined
  const focusStepIds = priority.focusStepIds?.filter((id) => allowedIds?.has(id))
  if (focusStepIds?.length || focusText) return { focusStepIds: focusStepIds?.length ? focusStepIds : undefined, focusText }
}

function workInputsDigest(dispatch: Dispatch): string {
  return fingerprint([
    dispatch.materials.map(({ id, source, reference, version }) => ({ id, source, reference, version })),
    [...dispatch.artifacts, ...dispatch.reviewArtifacts].map(({ versionId, sha256 }) => ({ versionId, sha256 })),
  ])
}

function workingBasisReason(task: OfficeTask, attempt: Attempt, output: OutputRef): string | undefined {
  const { dispatch } = attempt
  const producer = currentSteps(task).find((step) => step.id === dispatch.identity.stepId)
  if (task.phase === 'stopped' || !producer || latest(producer) !== attempt || producer.retryReason) {
    return '本次尝试已撤下、替换或停止'
  }
  if (!verifiedConfiguration(attempt)) return '本次尝试缺少匹配的实际模型和推理强度凭证'
  if (!dispatchInputsMatch(task, dispatch)) return '本次尝试固定的输入已与当前计划不一致'
  const steps = currentSteps(task)
  const target = steps.find((step) => step.spec.id === output.stepId)
  const basis = dispatch.workVersionBases?.find((entry) => sameOutput(entry.deliverable, output))
  if (basis && (!target || workIntentDigest(task, output) !== basis.intentDigest
    || deliveryBranch(task, steps, target) !== 'active')) return '交付项的计划、关注范围或适用分支已变化'
  return undefined
}

function verifiedConfiguration(attempt: Attempt): boolean {
  const actual = attempt.actual
  const planned = attempt.dispatch.step.executor
  return Boolean(actual && actual.provider === planned.kind
    && actual.configEvidence?.trim() && actual.modelProvider?.trim() && actual.model?.trim()
    && actual.reasoningEffort?.trim() && !/astra/iu.test(actual.model)
    && (!planned.provider || planned.provider === actual.modelProvider)
    && (!planned.model || planned.model === actual.model)
    && (!planned.reasoningEffort || planned.reasoningEffort === actual.reasoningEffort))
}

function versionConflict(task: OfficeTask, version: OfficeWorkVersion): string | undefined {
  const previous = workVersion(task, version.deliverable)
  if ((previous?.id ?? null) !== version.baseWorkVersionId) return '交付项的当前工作版本已变化'
  if (previous && !previous.covered.every((item) => version.covered.includes(item))) {
    return '新文件未保留当前工作版本已覆盖的范围'
  }
  return undefined
}

function prioritySteps(task: OfficeTask, priority: OutputRef, focusStepIds: string[] = []): OfficeStep[] {
  const steps = currentSteps(task)
  const byId = new Map(steps.map((step) => [step.spec.id, step]))
  const visited = new Set<string>()
  const ordered: OfficeStep[] = []
  function visit(step: OfficeStep) {
    if (visited.has(step.id)) return
    visited.add(step.id)
    const dependencies = [...relationships(step.spec), ...(step.spec.checkpointInputs ?? []).map((ref) => ref.stepId)]
    for (const dependency of dependencies) {
      const source = byId.get(dependency)
      if (source) visit(source)
    }
    ordered.push(step)
  }
  for (const id of focusStepIds) {
    const step = byId.get(id)
    if (step) visit(step)
  }
  const producers = steps.filter((step) => step.spec.workFor && sameOutput(step.spec.workFor, priority))
  const formal = byId.get(priority.stepId)
  for (const step of [...producers, ...(formal ? [formal] : []), ...steps.filter((entry) =>
    entry.spec.review?.some((ref) => sameOutput(ref, priority)))]) visit(step)
  return ordered
}

function missingPinnedInput(task: OfficeTask, step: OfficeStep): InputRef | undefined {
  return [...(step.spec.inputs ?? []), ...(step.spec.review ?? [])].find((ref) => ref.versionId && !pinnedOutput(task, ref))
}

function independentReview(task: OfficeTask, review: ReviewRecord): boolean {
  return review.inspected.length > 0 && review.inspected.every((inspected) => {
    const producer = lookup(task, inspected)?.actual
    return producer && !sameRun(producer, review.actual)
  })
}

function deliveryBranch(task: OfficeTask, steps: OfficeStep[], step: OfficeStep): 'active' | 'inactive' | 'unresolved' {
  const condition = step.spec.when
  if (!condition) return 'active'
  const reviewStep = steps.find((candidate) => candidate.spec.id === condition.stepId)
  const review = reviewStep && successfulAttempt(task, reviewStep)?.review
  if (!review || !independentReview(task, review)) return 'unresolved'
  return review.verdict === condition.verdict ? 'active' : 'inactive'
}

export type StepStatus = 'waiting' | 'ready' | 'blocked' | 'claimed' | 'submitting' | 'accepted' | 'running'
  | 'completed' | 'failed' | 'withdrawn' | 'historical'

function readiness(task: OfficeTask, step: OfficeStep, forDispatch = false): { status: StepStatus; reason?: string } {
  if (!task.plan?.stepIds.includes(step.id)) return { status: step.attempts.length ? 'historical' : 'withdrawn' }
  const attempt = latest(step)
  switch (attempt?.state) {
    case 'claimed':
      if (forDispatch) break
      return { status: 'claimed', reason: '账本已认领，正在核验执行条件' }
    case 'submitting':
      return { status: 'submitting', reason: '正在确认执行入口是否受理' }
    case 'accepted':
      return { status: 'accepted', reason: attempt.reason }
    case 'running':
      return { status: 'running' }
    case 'succeeded':
      if (needsNewWorkVersion(task, step, attempt)) break
      return successfulAttempt(task, step)
        ? { status: 'completed' }
        : { status: 'blocked', reason: '上游运行结果待核查' }
    case 'unknown':
    case 'conflicting':
      return { status: 'blocked', reason: attempt.reason ?? '运行状态待对账' }
    case 'failed':
    case 'not-started':
    case 'cancelled':
      if (step.retryReason) break
      return { status: 'failed', reason: attempt.reason }
  }
  const predecessorAttempt = task.steps.find((entry) => entry.id !== step.id && entry.spec.id === step.spec.id
    && entry.attempts.some((old) => !terminal(old.state)))
  if (step.attempts.slice(0, -1).some((old) => !terminal(old.state))) {
    return { status: 'blocked', reason: '本步骤的旧尝试出现矛盾证据，待核查' }
  }
  if (predecessorAttempt) {
    return { status: 'blocked', reason: `步骤 ${predecessorAttempt.id} 的原运行尚未了结` }
  }
  const steps = currentSteps(task)
  const waitingMaterials = step.spec.materials.filter((id) =>
    !task.materials.some((material) => material.id === id && material.status === 'available'))
  if (waitingMaterials.length) {
    return {
      status: 'waiting',
      reason: waitingMaterials.map((id) => {
        const material = task.materials.find((entry) => entry.id === id)
        return [material?.name ?? id, material?.reason ?? '材料不可用', material?.remedy].filter(Boolean).join('，')
      }).join('；'),
    }
  }
  const missing = missingPinnedInput(task, step)
  if (missing) return { status: 'blocked', reason: `原产物 ${missing.stepId}/${missing.key} 的指定版本当前不可用` }
  for (const dependency of step.spec.dependencies) {
    const predecessor = steps.find((entry) => entry.spec.id === dependency)!
    if (!successfulAttempt(task, predecessor)) return { status: 'waiting', reason: `等待步骤 ${dependency}` }
  }
  const missingCheckpoint = (step.spec.checkpointInputs ?? []).find((ref) => !selectedCheckpoint(task, ref))
  if (missingCheckpoint) {
    if (!missingCheckpoint.versionId) {
      const producer = steps.find((entry) => entry.spec.id === missingCheckpoint.stepId)
      const original = producer && latest(producer)
      if (original?.dispatch.step.executor.kind === 'bridge' && !original.dispatch.requiresCheckpoints
        && original.state !== 'claimed' && original.state !== 'not-started') {
        return { status: 'blocked', reason: `步骤 ${missingCheckpoint.stepId} 的原 Bridge 派工未确认增量能力，追加检查点需要原运行终态后续作` }
      }
    }
    return { status: 'waiting', reason: `等待检查点 ${missingCheckpoint.stepId}/${missingCheckpoint.key}` }
  }
  if (step.spec.when) {
    const branch = steps.find((entry) => entry.spec.id === step.spec.when?.stepId)!
    const review = successfulAttempt(task, branch)
    if (!review) return { status: 'waiting', reason: `等待复核步骤 ${branch.spec.id}` }
    if (review.review?.verdict !== step.spec.when.verdict) {
      return { status: 'waiting', reason: `复核步骤 ${branch.spec.id} 的结论未满足分支条件` }
    }
  }
  return !forDispatch && step.blocker ? { status: 'blocked', reason: step.blocker } : { status: 'ready' }
}

export function stepStatus(task: OfficeTask, step: OfficeStep): StepStatus {
  return readiness(task, step).status
}

export function stepReason(task: OfficeTask, step: OfficeStep): string | undefined {
  return readiness(task, step).reason
}

export class OfficeEngine {
  private readonly advancing = new Set<string>()
  private readonly submitting = new Set<string>()
  private readonly cancelling = new Set<string>()
  private readonly cancellationSent = new Set<string>()
  private readonly presenting = new Map<string, Promise<OfficeTask>>()

  constructor(
    private readonly store: OfficeStore,
    private readonly executor: OfficeExecutor,
    private readonly artifacts: OfficeArtifacts,
    private readonly presenter?: OfficePresenter,
  ) {}

  async get(id: string): Promise<OfficeTask> {
    const task = await this.store.load(id)
    if (!task) throw new OfficeError('not-found', `找不到任务 ${id}`)
    return task
  }

  async create(input: NewOfficeTask): Promise<OfficeTask> {
    if (![input.id, input.projectId, input.sessionId, input.requestId, input.intent].every((value) => value.trim())) {
      invalid('任务需要项目、原会话、请求标识和交办目标')
    }
    const materials = structuredClone(input.materials ?? [])
    validateMaterials(materials)
    const next: OfficeTask = {
      id: input.id,
      projectId: input.projectId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      intent: input.intent,
      revision: 1,
      phase: input.planOnly ? 'awaiting-authorization' : 'active',
      phaseRevision: 1,
      planHistory: [],
      materials,
      materialHistory: [],
      steps: [],
      receipts: [],
    }
    if (await this.store.compareAndSwap(input.id, null, next)) return next
    const existing = await this.get(input.id)
    if (existing.projectId !== input.projectId || existing.sessionId !== input.sessionId
      || existing.requestId !== input.requestId) {
      throw new OfficeError('conflict', '该任务已关联其他交办', existing.revision)
    }
    return existing
  }

  private async edit(
    id: string,
    expected: number | undefined,
    apply: (task: OfficeTask) => boolean | Promise<boolean>,
    maxAttempts = Infinity,
  ): Promise<OfficeTask> {
    for (let count = 0; count < maxAttempts; count += 1) {
      const current = await this.get(id)
      const next = structuredClone(current)
      if (expected !== undefined && expected !== current.revision) {
        throw new OfficeError('conflict', '任务修订已变化，请读取当前任务', current.revision)
      }
      if (!await apply(next)) return current
      next.revision += 1
      if (await this.store.compareAndSwap(id, current.revision, next)) return next
    }
    const current = await this.get(id)
    throw new OfficeError('conflict', '任务持续收到并发写入，请读取当前状态后重试', current.revision)
  }

  setPriority(id: string, revision: number, deliverable: OutputRef | null, eventId?: string, focus?: OfficeWorkFocus): Promise<OfficeTask> {
    if (!Number.isSafeInteger(revision) || revision < 1 || (eventId !== undefined && !eventId.trim())) {
      invalid('优先级变更需要有效的任务修订和指令标识')
    }
    const focusStepIds = focus?.focusStepIds?.length ? [...new Set(focus.focusStepIds)] : undefined
    const focusText = focus?.focusText
    if ((focusText !== undefined && !focusText.trim()) || (!deliverable && (focusStepIds || focusText))) {
      invalid('关注范围需要绑定交付项')
    }
    const selection = { deliverable, focusStepIds, focusText }
    const previousSelection = (value?: OfficePriority) => ({
      deliverable: value?.deliverable ?? null, focusStepIds: value?.focusStepIds, focusText: value?.focusText,
    })
    return this.edit(id, undefined, (task) => {
      const earlier = eventId && [...(task.priorityHistory ?? []), task.priority].find((entry) => entry?.eventId === eventId)
      if (earlier) {
        if (identical(previousSelection(earlier), selection)) return false
        throw new OfficeError('conflict', '优先级指令标识已对应不同的交付项', task.revision)
      }
      this.ensureOpen(task)
      if (revision > task.revision || (task.priority?.revision ?? 0) > revision) {
        throw new OfficeError('conflict', '交付优先项已变化，请读取当前任务', task.revision)
      }
      if (deliverable && !isDeliverable(task, deliverable)) invalid('优先项需要引用计划中的交付输出')
      if (deliverable && focusStepIds) {
        const allowed = new Set(prioritySteps(task, deliverable).map((step) => step.spec.id))
        const outside = focusStepIds.find((id) => !allowed.has(id))
        if (outside) invalid(`关注步骤 ${outside} 不在该交付项的制作、复核或依赖链中`)
      }
      if (!eventId && identical(previousSelection(task.priority), selection)) return false
      if (task.priority) (task.priorityHistory ??= []).push(task.priority)
      task.priority = { ...structuredClone(selection), revision: task.revision + 1, eventId }
      return true
    }, 12)
  }

  savePlan(id: string, revision: number, input: PlanInput): Promise<OfficeTask> {
    return this.edit(id, revision, async (task) => {
      this.ensureOpen(task)
      if (!task.plan && !input.steps.length) invalid('初始计划需要至少一个步骤')
      if (input.clearDelivery && input.delivery) invalid('同一变更不能同时设置与清除交付范围')
      const previousDelivery = task.plan?.delivery
      const delivery = input.clearDelivery ? undefined : input.delivery ?? previousDelivery
      const retained = previousDelivery?.coverage?.filter(requirement => delivery?.outputs.some(ref => sameOutput(ref, requirement.subject)))
      const plan = { ...input, delivery: delivery?.mode === 'formal' && !delivery.coverage && retained?.length
        ? { ...delivery, coverage: retained } : delivery }
      const withoutCoverage = ({ reviewCoverageRequirements: _requirements, ...step }: StepSpec) => step
      const current = currentSteps(task).map(({ spec }) => withoutCoverage(spec))
      if (task.plan && identical(current, plan.steps.map(withoutCoverage)) && identical(task.plan.delivery, plan.delivery)) return false
      await replacePlan(task, plan, (artifact) => this.verify(artifact))
      return true
    })
  }

  reassignStep(id: string, revision: number, change: {
    stepId: string; attemptId?: string; executor: StepSpec['executor']; reason: string
    requestedAgentId?: string; releaseRequestedAgent?: true
  }): Promise<OfficeTask> {
    const { stepId, attemptId, executor, reason, requestedAgentId, releaseRequestedAgent } = change
    if (!reason.trim() || !explicitConfiguration(executor)) invalid('请指定改派原因、执行入口、非 Astra 模型及推理强度')
    if (requestedAgentId !== undefined && releaseRequestedAgent) invalid('点名新的执行器与解除点名需要分别处理')
    return this.edit(id, undefined, async (task) => {
      if (!task.plan || !Number.isSafeInteger(revision) || revision < 1 || revision > task.revision) invalid('计划或修订无效')
      const operation = { stepId, attemptId, executor, requestedAgentId, releaseRequestedAgent }
      const previous = [...task.planHistory, task.plan].find(plan =>
        plan.reassignment?.stepId === stepId && plan.reassignment.attemptId === attemptId)
      if (previous) {
        if (identical(operation, previous.reassignment)) return false
        throw new OfficeError('conflict', '原尝试已有其他改派决定', task.revision)
      }
      this.ensureOpen(task)
      const steps = currentSteps(task)
      const target = steps.find(step => step.id === stepId)
      const attempt = target && latest(target)
      if (!target || attempt?.dispatch.identity.attemptId !== attemptId
        || (attempt && !['claimed', 'failed', 'not-started', 'cancelled'].includes(attempt.state))
        || task.steps.some(step => step.spec.id === target.spec.id
          && step.attempts.some(entry => entry !== attempt && !terminal(entry.state)))) {
        blocked('目标或原尝试已变化，请回读当前步骤并核对原运行')
      }
      const priorName = target.spec.routing?.requestedAgentId
      const name = releaseRequestedAgent ? undefined : requestedAgentId ?? priorName
      if (name !== undefined && name !== routeAgentId(executor)) blocked(`执行器须符合真人点名 ${name}`)
      if (executor.kind === 'bridge' && nativeOnlyRoute(target.spec)) blocked('此步骤需要 DSH 原生执行入口')
      if (identical(executor, target.spec.executor) && name === priorName && !target.spec.routing?.workTags?.length) {
        invalid('相同执行配置请使用步骤重试')
      }
      const spec: StepSpec = { ...target.spec, executor: structuredClone(executor) }
      if (name) spec.routing = { requestedAgentId: name }
      else delete spec.routing
      delete spec.alternateExecutors
      const dispatch = attempt?.dispatch ?? (readiness(task, target, true).status === 'ready' ? this.dispatchFor(task, target) : undefined)
      if (dispatch) {
        if (!dispatchInputsMatch(task, dispatch)) blocked('固定输入或材料已变化，请核对受影响范围')
        const { artifacts, reviewArtifacts } = dispatch
        if (!(await Promise.all([...artifacts, ...reviewArtifacts].map(item => this.verify(item)))).every(Boolean)) {
          blocked('固定输入无法通过文件校验')
        }
        const pin = <T extends InputRef>(ref: T, artifact: OfficeArtifact | undefined): T => {
          if (!artifact) blocked('步骤缺少约定的固定输入')
          return { ...ref, versionId: artifact.versionId }
        }
        if (spec.inputs) spec.inputs = spec.inputs.map((ref, i) => pin(ref, artifacts[i]))
        if (spec.review) spec.review = spec.review.map((ref, i) => pin(ref, reviewArtifacts[i]))
        if (spec.checkpointInputs) spec.checkpointInputs = spec.checkpointInputs.map((ref, i) =>
          pin(ref, artifacts[(spec.inputs?.length ?? 0) + i]))
      }
      await replacePlan(task, { steps: steps.map(step => step === target ? spec : step.spec),
        reason, delivery: task.plan.delivery }, item => this.verify(item))
      task.plan.reassignment = structuredClone(operation)
      return true
    }, 12)
  }

  receiveMaterials(id: string, revision: number, materials: OfficeMaterial[], reason: string): Promise<OfficeTask> {
    validateMaterials(materials)
    if (!reason.trim()) invalid('材料变化需要原因')
    return this.edit(id, revision, async (task) => {
      this.ensureOpen(task)
      const changedInputs = new Set<string>()
      let changed = false
      for (const material of materials) {
        const index = task.materials.findIndex((entry) => entry.id === material.id)
        const previous = task.materials[index]
        if (identical(previous, material)) continue
        changed = true
        if (previous) {
          if (!sameMaterialScope(previous, material)) changedInputs.add(material.id)
          task.materialHistory.push(previous)
          task.materials[index] = structuredClone(material)
        } else {
          changedInputs.add(material.id)
          task.materials.push(structuredClone(material))
        }
      }
      const steps = currentSteps(task).map((step) => step.spec)
      if (task.plan && steps.some((step) => step.materials.some((material) => changedInputs.has(material)))) {
        await replacePlan(task, { steps, reason, delivery: task.plan.delivery }, (artifact) => this.verify(artifact), changedInputs)
      }
      return changed
    })
  }

  async control(id: string, revision: number, command: 'pause' | 'continue' | 'stop'): Promise<OfficeTask> {
    const phase = { pause: 'paused', continue: 'active', stop: 'stopped' } as const
    const task = await this.edit(id, undefined, (current) => {
      if (revision <= current.revision && current.phase === phase[command]) return false
      this.ensureOpen(current)
      const minimum = current.phase === 'awaiting-authorization' ? current.revision : current.phaseRevision ?? current.revision
      if (revision > current.revision || revision < minimum) {
        throw new OfficeError('conflict', '任务控制状态已变化，请读取当前任务', current.revision)
      }
      current.phase = phase[command]
      current.phaseRevision = current.revision + 1
      if (command === 'stop') {
        for (const step of current.steps) {
          for (const attempt of step.attempts) {
            if (attempt.state === 'claimed') {
              attempt.state = 'not-started'
              attempt.reason = '终止时尚未提交执行入口'
            }
          }
        }
      }
      return true
    }, 12)
    if (command !== 'stop') return task
    await this.cancelActive(task)
    return this.get(id)
  }

  retry(id: string, revision: number, stepId: string, reason: string): Promise<OfficeTask> {
    if (!reason.trim()) invalid('重试需要原因')
    return this.edit(id, revision, (task) => {
      this.ensureOpen(task)
      const step = currentSteps(task).find((entry) => entry.id === stepId || entry.spec.id === stepId)
      if (!step) invalid(`当前计划没有步骤 ${stepId}`)
      const attempt = latest(step)
      if (!attempt || !['failed', 'cancelled', 'not-started'].includes(attempt.state)) {
        blocked(`步骤 ${step.spec.id} 暂不可重试`)
      }
      if (step.retryReason) return false
      step.blocker = undefined
      step.retryReason = reason
      return true
    })
  }

  private ensureOpen(task: OfficeTask): void {
    if (task.phase === 'stopped') throw new OfficeError('stopped', '任务已终止', task.revision)
  }

  private dispatchFor(task: OfficeTask, step: OfficeStep): Dispatch {
    const identity = { taskId: task.id, stepId: step.id, attemptId: `${step.id}-${step.attempts.length + 1}` }
    const steps = currentSteps(task)
    const checkpoints = checkpointInputs(task, step.spec).map((entry) => entry!.artifact)
    const deliverables = step.spec.workFor ? [step.spec.workFor]
      : (task.plan?.delivery?.outputs ?? []).filter((ref) => ref.stepId === step.spec.id)
    const dispatch: Dispatch = {
      identity,
      step: structuredClone(step.spec),
      materials: step.spec.materials.map((id) => task.materials.find((entry) => entry.id === id)!),
      artifacts: [...(step.spec.inputs ?? []).map((ref) => selectedInput(task, steps, ref)!), ...checkpoints],
      reviewArtifacts: (step.spec.review ?? []).map((ref) => selectedInput(task, steps, ref)!),
      outputLocation: this.artifacts.outputLocation(identity),
      requiresCheckpoints: requiresDynamicCheckpoints(steps, step.spec.id),
      checkpointVersionIds: checkpoints.length ? checkpoints.map((entry) => entry.versionId) : undefined,
      workVersionBases: deliverables.length ? deliverables.map((deliverable) => ({
        deliverable, versionId: workVersion(task, deliverable)?.id ?? null,
        intentDigest: workIntentDigest(task, deliverable),
      })) : undefined,
      workFocus: deliverables.map((deliverable) => workFocus(task, deliverable)).find(Boolean),
    }
    // A replacement can reuse earlier batches only under the same source scope and input bytes.
    if (!step.spec.review?.length && task.workVersions?.length) {
      const inputs = workInputsDigest(dispatch)
      const batches = task.workVersions.filter(entry => {
        if (!entry.checkpointAvailable || entry.conflictingFingerprints?.length || entry.inputsDigest !== inputs) return false
        const prior = lookup(task, entry.artifact)
        return prior?.dispatch.step.id === step.spec.id && ['failed', 'cancelled'].includes(prior.state)
          && checkpointSourceCurrent(task, entry)
      })
      if (batches.length) dispatch.resumeCheckpoints = batches.map(({ artifact, covered, pending }) => ({ artifact, covered, pending }))
    }
    return dispatch
  }

  private async verify(artifact: OfficeArtifact): Promise<boolean> {
    try {
      return await this.artifacts.check(artifact)
    } catch {
      return false
    }
  }

  private async routesFor(dispatch: Dispatch) {
    const { step } = dispatch
    const requested = step.routing?.requestedAgentId
    const workTags = [...normalizedWorkTags(step.routing?.workTags ?? [])]
    const planned = [step.executor, ...(step.alternateExecutors ?? [])]
      .filter(executor => !nativeOnlyRoute(step) || executor.kind === 'dsh')
      .filter(executor => !requested || routeAgentId(executor) === requested)
    const defaults = planned.map(executor => ({ executor, matchedTags: [] as string[] }))
    const needsCatalogue = requested ? requested !== 'native' && !planned.length : workTags.length > 0
    if (!needsCatalogue || !this.executor.routeCandidates || !allowsDiscoveredBridgeRoute(dispatch)) return { candidates: defaults }
    try {
      const catalogue = await this.executor.routeCandidates(dispatch)
      const tagsByAgent = new Map<string, Set<string>>()
      const discovered = new Map<string, StepSpec['executor']>()
      const plannedAgents = new Set(planned.map(routeAgentId))
      for (const { executor, workTags: configuredTags } of catalogue) {
        const id = routeAgentId(executor)
        if (executor.kind !== 'bridge' || !id || (requested && id !== requested) || !explicitConfiguration(executor)) continue
        const tags = tagsByAgent.get(id) ?? new Set<string>()
        for (const tag of normalizedWorkTags(configuredTags)) tags.add(tag)
        tagsByAgent.set(id, tags)
        // Catalog tags prefer the plan's chosen model when the agent is already listed.
        if (!plannedAgents.has(id)) discovered.set(canonical(executor)!, executor)
      }
      const matchTags = (executor: StepSpec['executor']) => ({
        executor,
        matchedTags: workTags.filter(tag => tagsByAgent.get(routeAgentId(executor) ?? '')?.has(tag)),
      })
      const extra = [...discovered.keys()].sort().map(key => matchTags(discovered.get(key)!))
        .filter(candidate => requested || candidate.matchedTags.length)
      return { candidates: [...planned.map(matchTags), ...extra].sort((a, b) => b.matchedTags.length - a.matchedTags.length) }
    } catch (error) {
      return { candidates: defaults, catalogueError: `执行器目录检查失败：${message(error)}` }
    }
  }

  private async launchBlocker(dispatch: Dispatch, chooseRoute = false): Promise<string | undefined> {
    for (const artifact of [...dispatch.artifacts, ...dispatch.reviewArtifacts, ...(dispatch.resumeCheckpoints ?? []).map(batch => batch.artifact)]) {
      if (!await this.verify(artifact)) return `输入产物 ${artifact.key} 的版本 ${artifact.versionId} 不可读取或内容变化`
    }
    // Pick once before the claim. The subsequent submission checks only the frozen route.
    const { candidates, catalogueError } = chooseRoute ? await this.routesFor(dispatch)
      : { candidates: [{ executor: dispatch.step.executor, matchedTags: [] }], catalogueError: undefined }
    const requested = chooseRoute ? dispatch.step.routing?.requestedAgentId : undefined
    const reasons: string[] = []
    for (const { executor, matchedTags } of candidates) {
      try {
        const availability = await this.executor.available({ ...dispatch, step: { ...dispatch.step, executor } })
        if (availability.available) {
          if (chooseRoute) {
            dispatch.step.executor = executor
            dispatch.selectionReason = requested ? `真人点名：${requested}`
              : matchedTags.length ? `匹配任务标签：${matchedTags.join('、')}` : '符合步骤能力与执行条件'
            if (reasons.length) dispatch.routeReason = reasons.join('、')
          }
          return
        }
        reasons.push(availability.reason ?? '执行者当前不可用')
      } catch (error) {
        reasons.push(`执行者检查失败：${message(error)}`)
      }
    }
    if (catalogueError) reasons.push(catalogueError)
    const details = reasons.join('、') || (nativeOnlyRoute(dispatch.step) ? '此步骤需要 DSH 原生执行入口' : '没有符合本步骤要求的显式执行配置')
    return requested ? `指定执行器 ${requested} 无法派工：${details}` : details
  }

  private launchKey(taskId: string, stepId: string): string {
    return 'launch:' + fingerprint([taskId, stepId])
  }

  isLaunching(task: OfficeTask): boolean {
    return currentSteps(task).some(step => this.advancing.has(this.launchKey(task.id, step.id)))
  }

  advance(task: OfficeTask, launch: boolean, wake: () => void, failed: (error: unknown) => void, recheckBlocked = false): void {
    const queue = (key: string, work: () => Promise<OfficeTask | undefined>, wakeOnNoChange = false) => {
      if (this.advancing.has(key)) return
      this.advancing.add(key)
      void work().then(result => {
        if (wakeOnNoChange || (result && result.revision > task.revision)) wake()
      }, failed).finally(() => this.advancing.delete(key))
    }
    for (const attempt of this.unconfirmedAttempts(task)) {
      queue('inspect:' + fingerprint(attempt.dispatch.identity), () => this.inspectAttempt(attempt))
    }
    if (task.phase === 'stopped') {
      queue('cancel:' + task.id, async () => {
        await this.cancelActive(task)
        return this.get(task.id)
      })
    }
    if (task.receipts.some(receipt => receipt.status === 'pending' && !receipt.supersededAt)) {
      queue('present:' + task.id, async () => {
        await this.recoverPresentation(task)
        return this.get(task.id)
      })
    }
    if (!launch || task.phase !== 'active') return
    const priority = task.priority?.deliverable
    const preferred = priority && isDeliverable(task, priority)
      ? prioritySteps(task, priority, workFocus(task, priority)?.focusStepIds) : []
    const preferredIds = new Set(preferred.map(step => step.id))
    const candidates = [...preferred, ...currentSteps(task).filter(step => !preferredIds.has(step.id))]
    for (const step of candidates) {
      if (readiness(task, step, true).status !== 'ready') continue
      if (step.blocker && !step.retryReason && !recheckBlocked) continue
      queue(this.launchKey(task.id, step.id), () => this.dispatchStep(task.id, step.id, task.priority?.revision ?? 0, wake),
        Boolean(step.blocker))
    }
  }

  async dispatch(id: string): Promise<OfficeTask> {
    let task = await this.get(id)
    const processed = new Set<string>()
    let priorityRevision = task.priority?.revision
    while (task.phase === 'active') {
      if (priorityRevision !== task.priority?.revision) {
        priorityRevision = task.priority?.revision
        processed.clear()
      }
      const priority = task.priority?.deliverable
      const selected = priority && isDeliverable(task, priority) && prioritySteps(task, priority, workFocus(task, priority)?.focusStepIds)
        .find((step) => !processed.has(step.id) && readiness(task, step, true).status === 'ready')
      if (!selected) {
        await Promise.all(currentSteps(task).filter((step) => !processed.has(step.id))
          .map((step) => this.dispatchStep(id, step.id, priorityRevision ?? 0)))
        return this.get(id)
      }
      processed.add(selected.id)
      await this.dispatchStep(id, selected.id, priorityRevision ?? 0)
      task = await this.get(id)
    }
    return task
  }

  private async dispatchStep(id: string, stepId: string, priorityRevision: number, progress?: () => void): Promise<OfficeTask | undefined> {
    let ready: { basis: string; dispatch: Dispatch; reason?: string } | undefined
    for (let retry = 0; retry < 12; retry++) {
      const task = await this.get(id)
      if (task.phase !== 'active' || (task.priority?.revision ?? 0) !== priorityRevision) return
      const step = currentSteps(task).find((entry) => entry.id === stepId)
      if (!step || readiness(task, step, true).status !== 'ready') return
      const previous = latest(step)
      if (previous?.state === 'claimed') {
        return this.submit(previous.dispatch, progress)
      }
      if (previous && (!terminal(previous.state)
        || (!step.retryReason && !needsNewWorkVersion(task, step, previous)))) return
      const candidate = this.dispatchFor(task, step)
      const basis = fingerprint(candidate)
      if (basis !== ready?.basis) ready = { basis, dispatch: candidate, reason: await this.launchBlocker(candidate, true) }
      const { dispatch, reason } = ready
      const next = structuredClone(task)
      const target = next.steps.find((entry) => entry.id === stepId)!
      if (!reason) {
        target.attempts.push({
          dispatch,
          state: 'claimed',
          claimedAt: new Date().toISOString(),
          artifacts: [],
          evidence: [],
          retryReason: target.retryReason,
        })
        target.retryReason = undefined
      } else if (reason === target.blocker) {
        return
      }
      target.blocker = reason
      next.revision += 1
      if (!await this.store.compareAndSwap(id, task.revision, next)) continue
      return reason ? next : await this.submit(dispatch, progress) ?? next
    }
    throw new OfficeError('conflict', `步骤 ${stepId} 的认领遇到持续并发，稍后重新核对`)
  }

  private async submit(dispatch: Dispatch, progress?: () => void): Promise<OfficeTask | undefined> {
    const { identity } = dispatch
    const key = fingerprint(identity)
    if (this.submitting.has(key)) return
    this.submitting.add(key)
    try {
      const reason = await this.launchBlocker(dispatch)
      let authorized = false
      const staged = await this.edit(identity.taskId, undefined, (task) => {
        authorized = false
        const steps = currentSteps(task)
        const step = steps.find((entry) => entry.id === identity.stepId)
        const attempt = step && latest(step)
        if (task.phase !== 'active' || !step || attempt?.state !== 'claimed'
          || attempt.dispatch.identity.attemptId !== identity.attemptId) return false
        const stored = readiness(task, step, true)
        const addedCheckpoint = dispatch.step.executor.kind === 'bridge' && !dispatch.requiresCheckpoints
          && requiresDynamicCheckpoints(steps, step.spec.id)
        if (addedCheckpoint || stored.status !== 'ready' || reason || !dispatchInputsMatch(task, dispatch)) {
          attempt.state = 'not-started'
          attempt.reason = addedCheckpoint ? '计划新增检查点依赖，Bridge 派工需重新校验增量能力'
            : stored.reason ?? reason ?? '派工固定输入在启动前已变化'
          step.blocker = attempt.reason
          step.retryReason = '执行入口尚未收到此前派工'
          return true
        }
        authorized = true
        attempt.state = 'submitting'
        attempt.submittedAt = new Date().toISOString()
        return true
      }, 12)
      if (!authorized) return staged
      let observation: RunObservation
      try {
        const accepted: RunAcceptance = async receipt => {
          await this.report(identity, receipt)
          progress?.()
        }
        observation = await this.executor.start(dispatch, accepted)
      } catch (error) {
        observation = { state: 'unknown', reason: `启动待对账：${message(error)}` }
      }
      const task = await this.report(identity, observation)
      if (task.phase === 'stopped') await this.cancelActive(task)
      return task
    } finally {
      this.submitting.delete(key)
    }
  }

  private unconfirmedAttempts(task: OfficeTask): Attempt[] {
    return task.steps.flatMap(step => step.attempts).filter(attempt => !terminal(attempt.state) && attempt.state !== 'claimed')
  }

  private async inspectAttempt(attempt: Attempt): Promise<OfficeTask | undefined> {
    const { identity } = attempt.dispatch
    if (this.submitting.has(fingerprint(identity))) return
    let observation: RunObservation
    try {
      observation = await this.executor.inspect(attempt.dispatch, attempt.actual)
    } catch (error) {
      observation = { state: 'unknown', reason: `运行待对账：${message(error)}` }
    }
    return this.report(identity, observation)
  }

  async reconcile(id: string): Promise<OfficeTask> {
    const task = await this.get(id)
    await Promise.all(this.unconfirmedAttempts(task).map(attempt => this.inspectAttempt(attempt)))
    const current = await this.get(id)
    if (current.phase === 'stopped') await this.cancelActive(current)
    await this.recoverPresentation(current)
    return this.get(id)
  }

  async recoverDelivery(id: string): Promise<OfficeTask> {
    await this.recoverPresentation(await this.get(id))
    return this.get(id)
  }

  private async cancelActive(task: OfficeTask): Promise<void> {
    const cancel = this.executor.cancel?.bind(this.executor)
    if (!cancel) return
    const attempts = task.steps.flatMap((step) => step.attempts).filter(
      (attempt) => !terminal(attempt.state) && attempt.actual?.canCancel,
    )
    await Promise.all(attempts.map(async (attempt) => {
      const { identity } = attempt.dispatch
      const key = fingerprint(identity)
      if (this.cancelling.has(key) || this.cancellationSent.has(key)) return
      this.cancelling.add(key)
      try {
        const current = await this.edit(task.id, undefined, (next) => {
          const matched = lookup(next, identity)
          if (!matched || terminal(matched.state) || matched.cancelRequested) return false
          matched.cancelRequested = true
          return true
        })
        const matched = lookup(current, identity)
        if (!matched || terminal(matched.state) || !matched.actual) return
        let observation: RunObservation
        try {
          observation = await cancel(matched.dispatch, matched.actual)
          this.cancellationSent.add(key)
        } catch (error) {
          observation = { state: 'unknown', reason: `取消待对账：${message(error)}` }
        }
        await this.report(identity, observation)
      } finally {
        this.cancelling.delete(key)
      }
    }))
  }

  async reportCheckpoint(identity: RunIdentity, input: WorkCheckpointInput): Promise<OfficeTask> {
    const task = await this.get(identity.taskId)
    const attempt = lookup(task, identity)
    if (!attempt?.actual || attempt.state === 'not-started') {
      blocked('检查点需要可核对的实际运行身份')
    }
    const expected = attempt.dispatch.step.outputs.find((output) => output.key === input.output.key)
    if (!expected || !input.eventId.trim() || input.eventId.length > 160 || input.eventId.startsWith('@terminal:')
      || (input.baseWorkVersionId !== null && !/^[a-f0-9]{64}$/u.test(input.baseWorkVersionId))
      || !input.covered.length || !input.evidence.length
      || [...input.covered, ...input.evidence, ...(input.pending ?? [])].some((entry) => !entry.trim())) {
      invalid('检查点需要事件标识、工作版本基线、约定产物、覆盖范围和出处')
    }
    if ((expected.kind === 'text' && (!input.output.text?.trim() || input.output.location !== undefined))
      || (expected.kind === 'file' && (!input.output.location?.trim() || input.output.text !== undefined))) {
      invalid('检查点需要有效的约定文件或正文')
    }
    const artifact = await this.pinOutput(attempt.dispatch, input.output, expected, input.eventId)
    if (artifact.sha256 === createHash('sha256').digest('hex')) invalid('空文件不能登记为检查点')
    const deliverable = attempt.dispatch.step.workFor ?? { stepId: attempt.dispatch.step.id, key: artifact.key }
    const normalized = (entries: string[]) => [...new Set(entries.map((entry) => entry.trim()))].sort()
    const version: OfficeWorkVersion = {
      id: artifact.versionId,
      eventId: input.eventId,
      eventFingerprint: '',
      deliverable,
      artifact,
      baseWorkVersionId: input.baseWorkVersionId,
      covered: normalized(input.covered),
      evidence: normalized(input.evidence),
      pending: normalized(input.pending ?? []),
      summary: input.summary?.trim() || undefined,
      requestHelp: input.requestHelp?.trim() || undefined,
      disposition: 'candidate',
      inputsDigest: workInputsDigest(attempt.dispatch),
      intentDigest: workIntentDigest(task, deliverable),
      ruleVersion: 1,
      createdAt: new Date().toISOString(),
    }
    version.eventFingerprint = fingerprint([
      version.baseWorkVersionId, version.inputsDigest, artifact.key, artifact.sha256,
      version.covered, version.evidence, version.pending, version.summary,
      ...(version.requestHelp ? [version.requestHelp] : []),
    ])
    const inputsVerified = (await Promise.all([...attempt.dispatch.artifacts, ...attempt.dispatch.reviewArtifacts]
      .map((entry) => this.verify(entry)))).every(Boolean)
    const matchingEvent = (current: OfficeTask) => current.workVersions?.find((entry) => entry.eventId === input.eventId
      && entry.artifact.stepId === identity.stepId && entry.artifact.attemptId === identity.attemptId)
    const updated = await this.edit(task.id, undefined, (current) => {
      const prior = matchingEvent(current)
      if (prior) {
        if (prior.eventFingerprint === version.eventFingerprint
          || prior.conflictingFingerprints?.includes(version.eventFingerprint)) return false
        const conflicts = prior.conflictingFingerprints ??= []
        conflicts.push(version.eventFingerprint)
        return true
      }
      const matched = lookup(current, identity)
      if (!matched?.actual) blocked('检查点需要可核对的实际运行身份')
      const selected = isDeliverable(current, deliverable)
      const reason = matched.state !== 'running' && '检查点在运行结束或待对账后抵达'
        || (matched.dispatch.reviewArtifacts.length > 0 && '复核运行可提交检查结论')
        || (!inputsVerified && '检查点所用的固定输入无法核验')
        || workingBasisReason(current, matched, deliverable)
        || (selected && versionConflict(current, version)) || undefined
      const entry = {
        ...version,
        disposition: selected && !reason ? 'published' : 'candidate',
        checkpointAvailable: !reason,
        reason: reason ?? (!selected ? '中间批次已固定，可供计划声明的制作步骤使用' : undefined),
      } satisfies OfficeWorkVersion
      const versions = current.workVersions ??= []
      versions.push(entry)
      return true
    }, 12)
    if (matchingEvent(updated)?.eventFingerprint !== version.eventFingerprint) {
      throw new OfficeError('conflict', '同一运行事件已有不同的检查点内容', updated.revision)
    }
    return updated
  }

  private publishMaterializerResult(task: OfficeTask, attempt: Attempt): void {
    const { dispatch } = attempt
    const deliverable = dispatch.step.workFor
    const artifact = attempt.artifacts[0]
    const base = dispatch.workVersionBases?.[0]
    if (!deliverable || !artifact || !base || !dispatch.checkpointVersionIds?.length) return
    const inputs = dispatch.checkpointVersionIds.map((versionId) =>
      task.workVersions?.find((entry) => entry.artifact.versionId === versionId))
    if (inputs.some((entry) => !entry)) return
    const unique = (items: string[]) => [...new Set(items)].sort()
    const eventId = `@terminal:${artifact.key}`
    const version: OfficeWorkVersion = {
      id: artifact.versionId,
      artifact,
      deliverable,
      eventId,
      eventFingerprint: fingerprint([eventId, artifact.sha256]),
      baseWorkVersionId: base.versionId,
      covered: unique(inputs.flatMap((entry) => entry?.covered ?? [])),
      evidence: unique(inputs.flatMap((entry) => entry?.evidence ?? [])),
      pending: unique(inputs.flatMap((entry) => entry?.pending ?? [])),
      summary: attempt.summary,
      disposition: 'candidate',
      inputsDigest: workInputsDigest(dispatch),
      intentDigest: base.intentDigest,
      ruleVersion: 1,
      createdAt: attempt.endedAt ?? new Date().toISOString(),
    }
    version.reason = artifact.sha256 === createHash('sha256').digest('hex') ? '工作版本文件没有内容'
      : workingBasisReason(task, attempt, deliverable) ?? versionConflict(task, version)
    if (!version.reason) version.disposition = 'published'
    const versions = task.workVersions ??= []
    versions.push(version)
  }

  async report(identity: RunIdentity, observation: RunObservation): Promise<OfficeTask> {
    const task = await this.get(identity.taskId)
    const attempt = lookup(task, identity)
    if (!attempt || attempt.state === 'claimed') return task
    const actual = observation.state === 'accepted'
      ? { ...observation.actual, acceptedAt: observation.actual.acceptedAt ?? observation.acceptedAt, startedAt: undefined }
      : 'actual' in observation ? observation.actual : undefined
    if (actual && (actual.provider !== attempt.dispatch.step.executor.kind || !actual.runId.trim()
      || !actual.agentId.trim())) return task
    const evidence: RunEvidence = {
      state: observation.state,
      fingerprint: fingerprint({ ...observation, actual }),
      actual,
      endedAt: 'endedAt' in observation ? observation.endedAt : undefined,
      reason: 'reason' in observation ? observation.reason : undefined,
    }
    if (isRedundant(attempt, evidence)) return task
    const identityConflict = actual && hasRunConflict(task, attempt, actual)
    const result = observation.state === 'succeeded' && !identityConflict
      ? await this.registerResult(attempt.dispatch, observation)
      : undefined
    const partial = !identityConflict && (observation.state === 'failed' || observation.state === 'cancelled')
      && observation.outputs?.length
      ? await this.registerOutputs(attempt.dispatch, observation.outputs)
      : undefined
    return this.edit(task.id, undefined, (current) => {
      const matched = lookup(current, identity)
      if (!matched || matched.state === 'claimed' || isRedundant(matched, evidence)) return false
      if (observation.state === 'unknown') {
        if (terminal(matched.state) || matched.state === 'conflicting') return false
        if (matched.state === 'unknown' && matched.reason === observation.reason) return false
        matched.state = 'unknown'
        matched.reason = observation.reason ?? '运行状态待对账'
        matched.observedAt = new Date().toISOString()
        return true
      }
      const actualConflict = actual && hasRunConflict(current, matched, actual)
      const earlier = matched.evidence.findLast((item) =>
        item.state === 'succeeded' || item.state === 'failed' || item.state === 'cancelled' || item.state === 'not-started')
      const seen = matched.evidence.some((item) => item.fingerprint === evidence.fingerprint)
      if (!seen) matched.evidence.push(evidence)
      matched.observedAt = new Date().toISOString()
      if (observation.sourceReadIssues?.length) matched.sourceReadIssues = observation.sourceReadIssues
      if (actualConflict || (observation.state === 'not-started' && matched.actual)) {
        matched.state = 'conflicting'
        matched.reason = '执行入口的运行身份、启动或模型配置证据存在冲突'
        return true
      }
      if (matched.state === 'conflicting') return true
      if (observation.state === 'accepted') {
        if (matched.state === 'not-started') {
          matched.state = 'conflicting'
          matched.reason = '已确认未启动的派工收到实际受理回执'
          return true
        }
        const alreadyStarted = terminal(matched.state) || matched.state === 'running'
          || matched.evidence.some((item) => item.state === 'running')
        if (actual) matched.actual = matched.actual ? mergeActual(matched.actual, actual, alreadyStarted) : actual
        matched.acceptedAt ??= actual?.acceptedAt ?? new Date().toISOString()
        if (!alreadyStarted) {
          matched.state = 'accepted'
          matched.reason = observation.reason
        }
        return true
      }
      if (observation.state === 'running' && terminal(matched.state)) {
        if (matched.state === 'not-started') {
          matched.state = 'conflicting'
          matched.reason = '已确认未启动的派工收到运行证据'
        } else if (actual && matched.actual) {
          matched.actual = mergeActual(matched.actual, actual, true)
        }
        return true
      }
      if (earlier && earlier.state !== observation.state) {
        matched.state = 'conflicting'
        matched.reason = '执行入口报告了互相矛盾的终态，待核查'
        return true
      }
      if (actual) matched.actual = matched.actual ? mergeActual(matched.actual, actual) : actual
      if (observation.state === 'running') {
        matched.state = 'running'
        matched.reason = undefined
        return true
      }
      matched.endedAt = evidence.endedAt ?? matched.endedAt ?? new Date().toISOString()
      if ('troubleshooting' in observation && observation.troubleshooting?.length) {
        matched.troubleshooting ??= structuredClone(observation.troubleshooting)
      }
      if (observation.state !== 'succeeded') {
        matched.state = observation.state
        if ('reason' in observation && observation.reason) matched.reason = observation.reason
        if (observation.state === 'not-started' && observation.retryOnResume && current.phase !== 'stopped') {
          const step = currentSteps(current).find(entry => entry.id === identity.stepId)
          if (step && latest(step) === matched) step.retryReason = '执行入口未收到本次提交，恢复后继续'
        }
        for (const artifact of partial?.artifacts ?? []) {
          const registered = matched.artifacts.find((item) => item.key === artifact.key)
          if (!registered) matched.artifacts.push(artifact)
          else if (registered.sha256 !== artifact.sha256) {
            matched.state = 'conflicting'
            matched.reason = '执行入口为同一次尝试报告了不同的部分产物'
          }
        }
        return true
      }
      if (matched.state === 'succeeded') {
        if (result && !result.reason && (!identical(matched.artifacts, result.artifacts)
          || !identical(reviewFinding(matched.review), reviewFinding(result.review)))) {
          matched.state = 'conflicting'
          matched.reason = '执行入口为同一次运行报告了不同的结果'
        } else if (observation.summary && !matched.summary) {
          matched.summary = observation.summary
        }
        return true
      }
      if (seen && result && matched.rejectedResult && matched.reason === result.reason
        && identical(matched.artifacts, result.artifacts)) return false
      matched.state = result?.reason ? 'failed' : 'succeeded'
      matched.rejectedResult = result?.reason ? true : undefined
      matched.reason = result?.reason
      matched.summary = observation.summary
      matched.artifacts = result?.artifacts ?? []
      matched.review = result?.review
      if (matched.state === 'succeeded') this.publishMaterializerResult(current, matched)
      return true
    }, 12)
  }

  private async registerOutputs(
    dispatch: Dispatch,
    outputs: RunOutput[],
  ): Promise<{ artifacts: OfficeArtifact[]; reason?: string }> {
    const artifacts: OfficeArtifact[] = []
    const unexpected = outputs.find((output) => !dispatch.step.outputs.some((expected) => expected.key === output.key))
    if (unexpected) return { artifacts, reason: `收到未约定的产物 ${unexpected.key}` }
    const failures: string[] = []
    for (const expected of dispatch.step.outputs) {
      const matches = outputs.filter((output) => output.key === expected.key)
      const output = matches[0]
      if (matches.length !== 1 || !output || (expected.kind === 'file' && !output.location?.trim())
        || (expected.kind === 'text' && typeof output.text !== 'string')) {
        failures.push(`缺少唯一可核验的约定产物 ${expected.key}`)
        continue
      }
      try {
        artifacts.push(await this.pinOutput(dispatch, output, expected))
      } catch (error) {
        failures.push(`产物 ${expected.key} 核验失败：${message(error)}`)
      }
    }
    return { artifacts, reason: failures.length ? failures.join('；') : undefined }
  }

  private async pinOutput(dispatch: Dispatch, output: RunOutput, expected: OutputSpec, eventId?: string): Promise<OfficeArtifact> {
    const registered = await this.artifacts.register(dispatch, output)
    if (!registered.location.trim() || !/^[a-f0-9]{64}$/i.test(registered.sha256)) {
      throw new Error('核验回执缺少位置或内容指纹')
    }
    const sha256 = registered.sha256.toLowerCase()
    const artifact: OfficeArtifact = {
      ...dispatch.identity,
      versionId: fingerprint(eventId ? [dispatch.identity, eventId, expected.key, sha256] : [dispatch.identity, expected.key]),
      key: expected.key,
      kind: expected.kind,
      location: registered.location,
      sha256,
    }
    if (!await this.verify(artifact)) throw new Error('登记内容不可重读或指纹不一致')
    return artifact
  }

  private async registerResult(
    dispatch: Dispatch,
    observation: Extract<RunObservation, { state: 'succeeded' }>,
  ): Promise<{ artifacts: OfficeArtifact[]; review?: ReviewRecord; reason?: string }> {
    const { artifacts, reason } = await this.registerOutputs(dispatch, observation.outputs ?? [])
    if (reason) return { artifacts, reason }
    if (dispatch.step.workFor && !(await Promise.all(dispatch.artifacts.map((artifact) => this.verify(artifact)))).every(Boolean)) {
      return { artifacts, reason: '制作工作版本采用的检查点无法回读核验' }
    }
    if (!dispatch.reviewArtifacts.length) return { artifacts }
    const review = observation.review
    if (!review || !['pass', 'revise', 'missing'].includes(review.verdict)) {
      return { artifacts, reason: '复核运行未返回有效结论' }
    }
    const issues: ReviewIssue[] = []
    for (const issue of review.issues ?? []) {
      const source = dispatch.step.review?.find((ref, index) =>
        ref.key === issue.key && (ref.stepId === issue.stepId || dispatch.reviewArtifacts[index]?.stepId === issue.stepId))
      if (!source || ![issue.item, issue.evidence, issue.action].every((value) => value.trim())) {
        return { artifacts, reason: '复核问题需要关联受检产物、依据和待处理事项' }
      }
      issues.push({ ...issue, stepId: source.stepId })
    }
    const requirements = dispatch.step.reviewCoverageRequirements ?? []
    const coverage = review.coverage ?? []
    if (new Set(coverage.map(item => item.id)).size !== coverage.length) return { artifacts, reason: '复核覆盖要求重复回报' }
    for (const item of coverage) {
      const requirement = requirements.find(entry => entry.id === item.id)
      if (!requirement) return { artifacts, reason: `复核回报包含未约定的覆盖要求 ${item.id}` }
      const sources = coverageArtifacts(dispatch, requirement)
      if (item.findings.some(finding => !finding.locator.trim() || !sources.some(source => source.versionId === finding.versionId))
        || item.gaps?.some(gap => !gap.trim())) {
        return { artifacts, reason: `复核覆盖要求 ${item.id} 需要定位到本次固定证据版本` }
      }
    }
    if (review.verdict === 'pass') {
      for (const requirement of requirements) {
        const finding = coverage.find(item => item.id === requirement.id)
        const sources = coverageArtifacts(dispatch, requirement)
        if (!finding || finding.gaps?.length || sources.length !== requirement.evidence.length
          || !sources.every(source => finding.findings.some(item => item.versionId === source.versionId))) {
          return { artifacts, reason: `覆盖要求 ${requirement.id}（${requirement.scope}）缺少齐备的实际证据或仍有缺口` }
        }
      }
    }
    if (!review.evidence?.some((item) => item.trim()) && !review.issues?.length
      && !coverage.some(item => item.findings.length || item.gaps?.length)) {
      return { artifacts, reason: '复核结论缺少检查依据' }
    }
    if ((review.verdict === 'revise' && !review.issues?.length)
      || (review.verdict === 'missing' && !review.issues?.length && !review.pending?.some((item) => item.trim())
        && !coverage.some(item => item.gaps?.length))) {
      return { artifacts, reason: '复核未列出需修改的项目或缺少的材料和口径' }
    }
    for (const inspected of dispatch.reviewArtifacts) {
      if (inspected.attemptId === dispatch.identity.attemptId || !await this.verify(inspected)) {
        return { artifacts, reason: `复核所用产物 ${inspected.key} 不可读取、内容变化或来自本次运行` }
      }
    }
    return {
      artifacts,
      review: {
        ...structuredClone(review), issues: review.issues ? issues : undefined,
        actual: observation.actual, inspected: dispatch.reviewArtifacts, inputsDigest: workInputsDigest(dispatch),
      },
    }
  }

  async deliver(id: string, revision: number): Promise<OfficeTask> {
    const task = await this.get(id)
    this.ensureOpen(task)
    if (task.phase !== 'active') blocked('任务当前未允许交付')
    const selected = this.deliverySelection(task)
    const legacyId = fingerprint([id, selected.mode, selected.artifacts.map((artifact) => artifact.versionId).sort()])
    const formalId = selected.mode === 'formal' ? fingerprint([legacyId, reviewFingerprints(selected.reviews)]) : legacyId
    const existing = task.receipts.find((receipt) => (receipt.id === formalId || receipt.id === legacyId)
      && matchingDelivery(receipt, selected))
    const receiptId = existing?.id ?? formalId
    if (task.revision !== revision && !existing) {
      throw new OfficeError('conflict', '任务修订已变化，请读取当前任务', task.revision)
    }
    await this.checkDeliveryArtifacts(selected.artifacts)
    if (selected.mode === 'formal') await this.checkCoverageEvidence(task, selected.reviews)
    if (existing?.status === 'presented') return task
    this.checkDeliveryConfiguration(task, selected)
    if (!this.presenter) blocked('原会话当前没有交付入口')
    const saved = existing ? task : await this.edit(id, revision, (current) => {
      if (current.receipts.some((receipt) => receipt.id === receiptId)) return false
      const now = new Date().toISOString()
      if (selected.mode === 'formal') {
        for (const pending of current.receipts) {
          if (pending.status === 'pending' && pending.mode === 'formal' && !pending.supersededAt && !pending.presentationCommittedAt) {
            pending.supersededAt = now
            pending.reason = '新呈现快照已绑定现行产物和复核范围'
          }
        }
      }
      current.receipts.push({
        id: receiptId,
        taskId: id,
        sessionId: task.sessionId,
        mode: selected.mode,
        artifacts: selected.artifacts,
        reviews: selected.reviews,
        status: 'pending',
        createdAt: now,
      })
      return true
    }).catch(async (error: unknown) => {
      if (!(error instanceof OfficeError) || error.code !== 'conflict') throw error
      const latestTask = await this.get(id)
      if (!latestTask.receipts.some((receipt) => receipt.id === receiptId)) throw error
      return latestTask
    })
    if (saved.receipts.some((receipt) => receipt.id === receiptId && receipt.status === 'presented')) return saved
    return this.presentOnce(id, receiptId)
  }

  private async presentOnce(id: string, receiptId: string): Promise<OfficeTask> {
    const pending = this.presenting.get(receiptId)
    if (pending) return pending
    const operation = this.presentReceipt(id, receiptId)
    this.presenting.set(receiptId, operation)
    try {
      return await operation
    } finally {
      this.presenting.delete(receiptId)
    }
  }

  private deliverySelection(task: OfficeTask): Pick<DeliveryReceipt, 'mode' | 'artifacts' | 'reviews'> {
    const delivery = task.plan?.delivery
    if (!delivery) blocked('当前计划尚未约定交付级别和产物范围')
    const steps = currentSteps(task)
    const activeOutputs = delivery.outputs.filter((ref) => {
      const step = steps.find((entry) => entry.spec.id === ref.stepId)!
      const branch = deliveryBranch(task, steps, step)
      if (branch === 'unresolved') blocked(`步骤 ${ref.stepId} 的交付分支尚未获得独立复核结论`)
      return branch === 'active'
    })
    if (!activeOutputs.length) blocked('当前复核结论未选中任何交付产物')
    const artifacts = activeOutputs.map((ref) => {
      const artifact = selectedOutput(task, steps, ref)
      if (!artifact) blocked(`当前候选缺少 ${ref.stepId}/${ref.key}`)
      return artifact
    })
    const candidates = steps.filter((step) => step.spec.review?.some((ref) =>
      activeOutputs.some((output, index) => output.stepId === ref.stepId && output.key === ref.key
        && (!ref.versionId || ref.versionId === artifacts[index]?.versionId)))
      && deliveryBranch(task, steps, step) !== 'inactive')
    const reviews: ReviewRecord[] = []
    for (const step of candidates) {
      const attempt = successfulAttempt(task, step)
      if (!attempt?.review || !dispatchInputsMatch(task, attempt.dispatch)) {
        if (delivery.mode === 'formal') blocked(`复核步骤 ${step.spec.id} 尚未验证当前产物`)
        continue
      }
      const review = attempt.review
      if (!independentReview(task, review)) blocked('受检产物缺少独立复核运行')
      reviews.push(review)
    }
    if (delivery.mode === 'formal') {
      if (reviews.some((review) => review.verdict !== 'pass' || review.pending?.length || review.issues?.length)) {
        blocked('正式交付的独立复核尚有待修改或待确认事项')
      }
      for (const [index, artifact] of artifacts.entries()) {
        if (!reviews.some((review) => review.inspected.some((inspected) =>
          inspected.versionId === artifact.versionId && inspected.sha256 === artifact.sha256))) {
          blocked(`产物 ${artifact.key} 的当前版本尚未获得独立复核通过`)
        }
        for (const requirement of delivery.coverage ?? []) {
          if (sameOutput(requirement.subject, activeOutputs[index]!) && !reviews.some(review =>
            review.inspected.some(inspected => inspected.versionId === artifact.versionId && inspected.sha256 === artifact.sha256)
            && review.coverage?.some(item => item.id === requirement.id && item.findings.length && !item.gaps?.length))) {
            blocked(`产物 ${artifact.key} 的覆盖要求 ${requirement.id} 尚未获得独立复核通过`)
          }
        }
      }
    }
    return { mode: delivery.mode, artifacts, reviews }
  }

  private async checkDeliveryArtifacts(artifacts: OfficeArtifact[]): Promise<void> {
    for (const artifact of artifacts) {
      if (!await this.verify(artifact)) blocked(`交付产物 ${artifact.key} 的版本 ${artifact.versionId} 不可读取或内容变化`)
    }
  }

  private async checkCoverageEvidence(task: OfficeTask, reviews: ReviewRecord[]): Promise<void> {
    for (const review of reviews) {
      if (!review.coverage?.length) continue
      const attempt = task.steps.flatMap(step => step.attempts).find(run => run.actual && sameRun(run.actual, review.actual))
      for (const finding of review.coverage.flatMap(item => item.findings)) {
        const artifact = [...(attempt?.dispatch.artifacts ?? []), ...(attempt?.dispatch.reviewArtifacts ?? [])]
          .find(item => item.versionId === finding.versionId)
        if (!artifact || !await this.verify(artifact)) blocked(`复核覆盖证据 ${finding.versionId} 不可读取或内容变化`)
      }
    }
  }

  private checkDeliveryConfiguration(
    task: OfficeTask,
    selected: Pick<DeliveryReceipt, 'mode' | 'artifacts' | 'reviews'>,
  ): void {
    if (selected.mode !== 'formal') return
    const checked = new Set<Attempt>()
    const check = (attempt: Attempt | undefined, label: string) => {
      if (!attempt || !verifiedConfiguration(attempt) || attempt.state === 'conflicting') {
        blocked(`${label}缺少匹配的实际模型和推理强度凭证，需要重新核验`)
      }
      if (checked.has(attempt)) return
      checked.add(attempt)
      for (const artifact of [...attempt.dispatch.artifacts, ...attempt.dispatch.reviewArtifacts]) {
        check(lookup(task, artifact), `固定输入 ${artifact.key} 的来源运行`)
      }
    }
    for (const artifact of selected.artifacts) check(lookup(task, artifact), `产物 ${artifact.key} 的制作运行`)
    for (const review of selected.reviews) {
      const run = task.steps.flatMap((step) => step.attempts).find((attempt) =>
        attempt.actual && sameRun(attempt.actual, review.actual))
      check(run, '独立复核运行')
    }
  }

  private async presentReceipt(id: string, receiptId: string): Promise<OfficeTask> {
    const presenter = this.presenter!
    const task = await this.get(id)
    const receipt = task.receipts.find((entry) => entry.id === receiptId)!
    if (receipt.status === 'presented') return task
    try {
      let presented = await presenter.find?.(receipt)
      if (!presented?.trim()) {
        presented = await presenter.present(receipt, () => this.commitPresentation(id, receipt))
        if (!presented?.trim()) blocked('原会话未返回可定位的交付回执')
        const current = await this.get(id)
        if (!current.receipts.find((entry) => entry.id === receiptId)?.presentationCommittedAt) {
          blocked('原会话没有正式呈现提交点')
        }
      }
      return this.finishPresentation(id, receiptId, presented)
    } catch (error) {
      return this.edit(id, undefined, (current) => {
        const pending = current.receipts.find((entry) => entry.id === receiptId)!
        const reason = message(error)
        if (pending.status === 'presented' || pending.reason === reason) return false
        pending.reason = reason
        return true
      })
    }
  }

  private async commitPresentation(id: string, receipt: DeliveryReceipt): Promise<void> {
    await this.checkDeliveryArtifacts(receipt.artifacts)
    await this.edit(id, undefined, async (task) => {
      const pending = task.receipts.find((entry) => entry.id === receipt.id)!
      if (pending.presentationCommittedAt || pending.status === 'presented') return false
      if (task.phase !== 'active') blocked('任务当前未允许交付')
      const selected = this.deliverySelection(task)
      if (!matchingDelivery(pending, selected)) blocked('当前计划已选择其他交付版本或复核范围')
      this.checkDeliveryConfiguration(task, selected)
      if (selected.mode === 'formal') await this.checkCoverageEvidence(task, selected.reviews)
      pending.presentationCommittedAt = new Date().toISOString()
      pending.supersededAt = undefined
      return true
    }, 12)
  }

  private async recoverPresentation(task: OfficeTask): Promise<void> {
    const presenter = this.presenter
    if (!presenter) return
    for (const receipt of task.receipts) {
      if (receipt.status !== 'pending' || this.presenting.has(receipt.id)) continue
      if (receipt.presentationCommittedAt) {
        await this.presentOnce(task.id, receipt.id)
        continue
      }
      let presentationId: string | undefined
      try {
        presentationId = await presenter.find?.(receipt)
      } catch {
        continue
      }
      if (presentationId?.trim()) await this.finishPresentation(task.id, receipt.id, presentationId)
    }
  }

  private finishPresentation(taskId: string, receiptId: string, presentationId: string): Promise<OfficeTask> {
    return this.edit(taskId, undefined, (task) => {
      const receipt = task.receipts.find((entry) => entry.id === receiptId)!
      if (receipt.status === 'presented') return false
      receipt.status = 'presented'
      receipt.presentationId = presentationId
      receipt.reason = undefined
      receipt.supersededAt = undefined
      return true
    })
  }
}

function sameRun(a: ActualRun, b: ActualRun): boolean {
  return a.provider === b.provider && a.runId === b.runId
}

function sameMaterialScope(a: OfficeMaterial, b: OfficeMaterial): boolean {
  return a.status === b.status && a.source === b.source && a.reference === b.reference
    && a.version === b.version && a.location === b.location
}

function hasRunConflict(task: OfficeTask, attempt: Attempt, actual: ActualRun): boolean {
  const known = attempt.actual
  const configConflict = known?.configEvidence && actual.configEvidence && (
    known.modelProvider !== actual.modelProvider || known.model !== actual.model || known.reasoningEffort !== actual.reasoningEffort
  )
  return Boolean(configConflict || (known && (!sameRun(actual, known) || actual.agentId !== known.agentId))
    || task.steps.some((step) => step.attempts.some((other) =>
      other !== attempt && other.actual && sameRun(other.actual, actual))))
}

function isRedundant(attempt: Attempt, evidence: RunEvidence): boolean {
  if (attempt.state === 'unknown' && (evidence.state === 'running'
    || (evidence.state === 'accepted' && !attempt.evidence.some((item) => item.state === 'running')))) return false
  if (attempt.rejectedResult && attempt.state === 'failed' && evidence.state === 'succeeded') return false
  return attempt.evidence.some((item) => item.fingerprint === evidence.fingerprint)
}

function mergeActual(known: ActualRun, incoming: ActualRun, older = false): ActualRun {
  const primary = older ? known : incoming
  const secondary = older ? incoming : known
  return {
    provider: known.provider,
    runId: known.runId,
    agentId: primary.agentId,
    connection: primary.connection ?? secondary.connection,
    modelProvider: primary.modelProvider ?? secondary.modelProvider,
    model: primary.model ?? secondary.model,
    reasoningEffort: primary.reasoningEffort ?? secondary.reasoningEffort,
    configEvidence: primary.configEvidence ?? secondary.configEvidence,
    configVerifiedAt: primary.configVerifiedAt ?? secondary.configVerifiedAt,
    configVerificationStage: primary.configVerificationStage ?? secondary.configVerificationStage,
    fileCapabilities: primary.fileCapabilities ?? secondary.fileCapabilities,
    acceptedAt: known.acceptedAt ?? incoming.acceptedAt,
    startedAt: known.startedAt ?? incoming.startedAt,
    canCancel: primary.canCancel ?? secondary.canCancel,
  }
}

function reviewFinding(record: ReviewRecord | undefined): ReviewOutput | undefined {
  if (!record) return undefined
  return { verdict: record.verdict, issues: record.issues, evidence: record.evidence, pending: record.pending, coverage: record.coverage }
}

function sameArtifacts(a: OfficeArtifact[], b: OfficeArtifact[]): boolean {
  return a.length === b.length && a.every((artifact) =>
    b.some((other) => other.versionId === artifact.versionId && other.sha256 === artifact.sha256))
}

function reviewFingerprints(reviews: ReviewRecord[]): string[] {
  return reviews.map((review) => fingerprint(review)).sort()
}

function matchingDelivery(receipt: DeliveryReceipt, selected: Pick<DeliveryReceipt, 'mode' | 'artifacts' | 'reviews'>): boolean {
  return selected.mode === receipt.mode && sameArtifacts(selected.artifacts, receipt.artifacts)
    && (selected.mode === 'draft' || identical(reviewFingerprints(receipt.reviews), reviewFingerprints(selected.reviews)))
}
