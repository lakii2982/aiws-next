import { createHash } from 'node:crypto'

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
export interface OutputSpec { key: string; kind: 'file' | 'text'; filename?: string }
export type ReviewVerdict = 'pass' | 'revise' | 'missing'

export interface StepSpec {
  id: string
  title: string
  instructions: string
  executor: { kind: 'dsh' | 'bridge'; agentId?: string }
  dependencies: string[]
  materials: string[]
  outputs: OutputSpec[]
  inputs?: InputRef[]
  review?: InputRef[]
  trustedReviewRequirements?: string
  /** Host-only capability marker. It is never accepted from work_plan. */
  native?: { kind: 'fast-text-write' | 'fast-text-review' }
  when?: { stepId: string; verdict: ReviewVerdict }
}

export interface DeliveryPlan { mode: 'draft' | 'formal'; outputs: OutputRef[] }
export interface PlanInput { steps: StepSpec[]; reason: string; delivery?: DeliveryPlan }
export interface PlanVersion {
  revision: number
  reason: string
  stepIds: string[]
  delivery?: DeliveryPlan
}

export interface RunIdentity { taskId: string; stepId: string; attemptId: string }
export interface ActualRun {
  provider: 'dsh' | 'bridge'
  runId: string
  agentId: string
  connection?: string
  startedAt?: string
  canCancel?: boolean
}

export interface RunOutput { key: string; location?: string; text?: string }
export interface ReviewIssue extends OutputRef { item: string; evidence: string; action: string }
export interface ReviewOutput {
  verdict: ReviewVerdict
  issues?: ReviewIssue[]
  evidence?: string[]
  pending?: string[]
}

export type RunObservation =
  | { state: 'unknown' | 'not-started'; reason?: string }
  | { state: 'running'; actual: ActualRun }
  | { state: 'failed' | 'cancelled'; actual: ActualRun; endedAt?: string; reason?: string; outputs?: RunOutput[] }
  | {
      state: 'succeeded'
      actual: ActualRun
      endedAt?: string
      summary?: string
      outputs?: RunOutput[]
      review?: ReviewOutput
    }

export interface OfficeArtifact extends RunIdentity {
  versionId: string
  key: string
  kind: OutputSpec['kind']
  location: string
  sha256: string
}

export interface ReviewRecord extends ReviewOutput {
  actual: ActualRun
  inspected: OfficeArtifact[]
}

export interface Dispatch {
  identity: RunIdentity
  step: StepSpec
  materials: OfficeMaterial[]
  artifacts: OfficeArtifact[]
  reviewArtifacts: OfficeArtifact[]
  outputLocation: string
}

export type AttemptState =
  | 'claimed'
  | 'submitting'
  | 'unknown'
  | 'not-started'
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
  actual?: ActualRun
  reason?: string
  endedAt?: string
  summary?: string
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
  presentationId?: string
  createdAt: string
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
  plan?: PlanVersion
  planHistory: PlanVersion[]
  materials: OfficeMaterial[]
  materialHistory: OfficeMaterial[]
  steps: OfficeStep[]
  receipts: DeliveryReceipt[]
}

export interface OfficeStore {
  load(taskId: string): Promise<OfficeTask | undefined>
  compareAndSwap(taskId: string, expectedRevision: number | null, next: OfficeTask): Promise<boolean>
}

export interface OfficeExecutor {
  available(dispatch: Dispatch): Promise<{ available: boolean; reason?: string }>
  start(dispatch: Dispatch): Promise<RunObservation>
  inspect(dispatch: Dispatch, actual?: ActualRun): Promise<RunObservation>
  cancel?(dispatch: Dispatch, actual: ActualRun): Promise<RunObservation>
}

export interface OfficeArtifacts {
  outputLocation(identity: RunIdentity): string
  register(dispatch: Dispatch, output: RunOutput): Promise<{ location: string; sha256: string }>
  check(artifact: OfficeArtifact): Promise<boolean>
}

export interface OfficePresenter {
  present(receipt: DeliveryReceipt): Promise<string>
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

function currentSteps(task: OfficeTask): OfficeStep[] {
  return (task.plan?.stepIds ?? []).map((id) => task.steps.find((step) => step.id === id)!)
}

function latest(step: OfficeStep): Attempt | undefined {
  return step.attempts.at(-1)
}

export function coordinatorPlan(task: OfficeTask) {
  if (!task.plan) return undefined
  const steps = currentSteps(task)
  const logicalIds = new Map(steps.map((step) => [step.id, step.spec.id]))
  const artifactMetadata = ({ key, versionId, sha256 }: OfficeArtifact) => ({ key, versionId, sha256 })
  return {
    revision: task.plan.revision,
    reason: task.plan.reason,
    steps: steps.map(({ spec: { trustedReviewRequirements, native, ...editable } }) => editable),
    delivery: task.plan.delivery,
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
        outputs: attempt.artifacts.map(artifactMetadata),
        review: review && {
          verdict: review.verdict,
          issues: review.issues,
          evidence: review.evidence,
          pending: review.pending,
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
  const visit = (step: StepSpec) => {
    if (visiting.has(step.id)) invalid(`步骤 ${step.id} 的依赖成环`)
    if (visited.has(step.id)) return
    if (!/^[A-Za-z0-9_-]+$/.test(step.id) || !step.title.trim() || !step.instructions.trim()) {
      invalid('步骤需要有效标识、标题及执行要求')
    }
    if (!['dsh', 'bridge'].includes(step.executor.kind)) invalid(`步骤 ${step.id} 的执行入口无效`)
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
    visiting.add(step.id)
    for (const dependency of relationships(step)) {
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
    if (!sameExecution(dispatch.step, spec)) continue
    if (spec.materials.length !== dispatch.materials.length || !spec.materials.every((id, index) => {
      const current = task.materials.find((material) => material.id === id)
      const received = dispatch.materials[index]
      return current?.status === 'available' && received?.id === id
        && current.version === received.version && current.location === received.location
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
  const specifications = new Map(input.steps.map((step) => [step.id, step]))
  const selected = new Map<string, OfficeStep>()
  const revision = (task.plan?.revision ?? 0) + 1
  async function select(spec: StepSpec): Promise<OfficeStep> {
    const known = selected.get(spec.id)
    if (known) return known
    const predecessors: OfficeStep[] = []
    for (const id of relationships(spec)) predecessors.push(await select(specifications.get(id)!))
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
  for (const spec of input.steps) stepIds.push((await select(spec)).id)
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
  if (!attempt || missingPinnedInput(task, step)) return undefined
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

export type StepStatus = 'waiting' | 'ready' | 'blocked' | 'claimed' | 'running'
  | 'completed' | 'failed' | 'withdrawn' | 'historical'

function readiness(task: OfficeTask, step: OfficeStep, forDispatch = false): { status: StepStatus; reason?: string } {
  if (!task.plan?.stepIds.includes(step.id)) return { status: step.attempts.length ? 'historical' : 'withdrawn' }
  const attempt = latest(step)
  switch (attempt?.state) {
    case 'claimed':
      if (forDispatch) break
      return { status: 'claimed' }
    case 'submitting':
      return { status: 'claimed' }
    case 'running':
      return { status: 'running' }
    case 'succeeded':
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
  ): Promise<OfficeTask> {
    for (;;) {
      const current = await this.get(id)
      const next = structuredClone(current)
      if (expected !== undefined && expected !== current.revision) {
        throw new OfficeError('conflict', '任务修订已变化，请读取当前任务', current.revision)
      }
      if (!await apply(next)) return current
      next.revision += 1
      if (await this.store.compareAndSwap(id, current.revision, next)) return next
    }
  }

  savePlan(id: string, revision: number, input: PlanInput): Promise<OfficeTask> {
    return this.edit(id, revision, async (task) => {
      this.ensureOpen(task)
      if (!task.plan && !input.steps.length) invalid('初始计划需要至少一个步骤')
      const current = currentSteps(task).map((step) => step.spec)
      if (task.plan && identical(current, input.steps) && identical(task.plan.delivery, input.delivery)) return false
      await replacePlan(task, input, (artifact) => this.verify(artifact))
      return true
    })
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
          if (previous.status !== material.status || previous.version !== material.version
            || previous.location !== material.location) changedInputs.add(material.id)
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
      if (current.phase === phase[command]) return false
      this.ensureOpen(current)
      if (current.revision !== revision) {
        throw new OfficeError('conflict', '任务修订已变化，请读取当前任务', current.revision)
      }
      current.phase = phase[command]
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
    })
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
    return {
      identity,
      step: structuredClone(step.spec),
      materials: step.spec.materials.map((id) => task.materials.find((entry) => entry.id === id)!),
      artifacts: (step.spec.inputs ?? []).map((ref) => selectedInput(task, steps, ref)!),
      reviewArtifacts: (step.spec.review ?? []).map((ref) => selectedInput(task, steps, ref)!),
      outputLocation: this.artifacts.outputLocation(identity),
    }
  }

  private async verify(artifact: OfficeArtifact): Promise<boolean> {
    try {
      return await this.artifacts.check(artifact)
    } catch {
      return false
    }
  }

  private async launchBlocker(dispatch: Dispatch): Promise<string | undefined> {
    for (const artifact of [...dispatch.artifacts, ...dispatch.reviewArtifacts]) {
      if (!await this.verify(artifact)) return `输入产物 ${artifact.key} 的版本 ${artifact.versionId} 不可读取或内容变化`
    }
    try {
      const availability = await this.executor.available(dispatch)
      return availability.available ? undefined : availability.reason ?? '执行者当前不可用'
    } catch (error) {
      return `执行者检查失败：${message(error)}`
    }
  }

  async dispatch(id: string): Promise<OfficeTask> {
    const task = await this.get(id)
    if (task.phase !== 'active') return task
    await Promise.all(currentSteps(task).map((step) => this.dispatchStep(id, step.id)))
    return this.get(id)
  }

  private async dispatchStep(id: string, stepId: string): Promise<void> {
    for (;;) {
      const task = await this.get(id)
      if (task.phase !== 'active') return
      const step = currentSteps(task).find((entry) => entry.id === stepId)
      if (!step || readiness(task, step, true).status !== 'ready') return
      const previous = latest(step)
      if (previous?.state === 'claimed') {
        await this.submit(previous.dispatch)
        return
      }
      if (previous && (!terminal(previous.state) || !step.retryReason)) return
      const dispatch = this.dispatchFor(task, step)
      const reason = await this.launchBlocker(dispatch)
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
      if (!reason) await this.submit(dispatch)
      return
    }
  }

  private async submit(dispatch: Dispatch): Promise<void> {
    const { identity } = dispatch
    const key = fingerprint(identity)
    if (this.submitting.has(key)) return
    this.submitting.add(key)
    try {
      const reason = await this.launchBlocker(dispatch)
      let authorized = false
      await this.edit(identity.taskId, undefined, (task) => {
        authorized = false
        const step = currentSteps(task).find((entry) => entry.id === identity.stepId)
        const attempt = step && latest(step)
        if (task.phase !== 'active' || !step || attempt?.state !== 'claimed'
          || attempt.dispatch.identity.attemptId !== identity.attemptId) return false
        const stored = readiness(task, step, true)
        if (stored.status !== 'ready' || reason) {
          attempt.state = 'not-started'
          attempt.reason = stored.reason ?? reason
          step.blocker = attempt.reason
          step.retryReason = '执行入口尚未收到此前派工'
          return true
        }
        authorized = true
        attempt.state = 'submitting'
        return true
      })
      if (!authorized) return
      let observation: RunObservation
      try {
        observation = await this.executor.start(dispatch)
      } catch (error) {
        observation = { state: 'unknown', reason: `启动待对账：${message(error)}` }
      }
      const task = await this.report(identity, observation)
      if (task.phase === 'stopped') await this.cancelActive(task)
    } finally {
      this.submitting.delete(key)
    }
  }

  async reconcile(id: string): Promise<OfficeTask> {
    const task = await this.get(id)
    const attempts = task.steps.flatMap((step) => step.attempts).filter((attempt) =>
      !terminal(attempt.state) && attempt.state !== 'claimed')
    await Promise.all(attempts.map(async (attempt) => {
      const { identity } = attempt.dispatch
      if (this.submitting.has(fingerprint(identity))) return
      let observation: RunObservation
      try {
        observation = await this.executor.inspect(attempt.dispatch, attempt.actual)
      } catch (error) {
        observation = { state: 'unknown', reason: `运行待对账：${message(error)}` }
      }
      await this.report(identity, observation)
    }))
    const current = await this.get(id)
    if (current.phase === 'stopped') await this.cancelActive(current)
    await this.recoverPresentation(current)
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

  async report(identity: RunIdentity, observation: RunObservation): Promise<OfficeTask> {
    const task = await this.get(identity.taskId)
    const attempt = lookup(task, identity)
    if (!attempt || attempt.state === 'claimed') return task
    const actual = 'actual' in observation ? observation.actual : undefined
    if (actual && (actual.provider !== attempt.dispatch.step.executor.kind || !actual.runId.trim()
      || !actual.agentId.trim())) return task
    const evidence: RunEvidence = {
      state: observation.state,
      fingerprint: fingerprint(observation),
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
        return true
      }
      const actualConflict = actual && hasRunConflict(current, matched, actual)
      const earlier = matched.evidence.findLast((item) =>
        item.state === 'succeeded' || item.state === 'failed' || item.state === 'cancelled' || item.state === 'not-started')
      const seen = matched.evidence.some((item) => item.fingerprint === evidence.fingerprint)
      if (!seen) matched.evidence.push(evidence)
      if (actualConflict || (observation.state === 'not-started' && matched.actual)) {
        matched.state = 'conflicting'
        matched.reason = '执行入口的运行身份或启动证据存在冲突'
        return true
      }
      if (matched.state === 'conflicting') return true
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
      if (observation.state !== 'succeeded') {
        matched.state = observation.state
        if ('reason' in observation && observation.reason) matched.reason = observation.reason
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
      return true
    })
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
        const registered = await this.artifacts.register(dispatch, output)
        if (!registered.location.trim() || !/^[a-f0-9]{64}$/i.test(registered.sha256)) {
          throw new Error('核验回执缺少位置或内容指纹')
        }
        const artifact: OfficeArtifact = {
          ...dispatch.identity,
          versionId: fingerprint([dispatch.identity, expected.key]),
          key: expected.key,
          kind: expected.kind,
          location: registered.location,
          sha256: registered.sha256.toLowerCase(),
        }
        if (!await this.verify(artifact)) throw new Error('登记内容不可重读或指纹不一致')
        artifacts.push(artifact)
      } catch (error) {
        failures.push(`产物 ${expected.key} 核验失败：${message(error)}`)
      }
    }
    return { artifacts, reason: failures.length ? failures.join('；') : undefined }
  }

  private async registerResult(
    dispatch: Dispatch,
    observation: Extract<RunObservation, { state: 'succeeded' }>,
  ): Promise<{ artifacts: OfficeArtifact[]; review?: ReviewRecord; reason?: string }> {
    const { artifacts, reason } = await this.registerOutputs(dispatch, observation.outputs ?? [])
    if (reason) return { artifacts, reason }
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
    if (!review.evidence?.some((item) => item.trim()) && !review.issues?.length) {
      return { artifacts, reason: '复核结论缺少检查依据' }
    }
    if ((review.verdict === 'revise' && !review.issues?.length)
      || (review.verdict === 'missing' && !review.issues?.length && !review.pending?.some((item) => item.trim()))) {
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
        actual: observation.actual, inspected: dispatch.reviewArtifacts,
      },
    }
  }

  async deliver(id: string, revision: number): Promise<OfficeTask> {
    const task = await this.get(id)
    this.ensureOpen(task)
    if (task.phase !== 'active') blocked('任务当前未允许交付')
    const selected = this.deliverySelection(task)
    const receiptId = fingerprint([id, selected.mode, selected.artifacts.map((artifact) => artifact.versionId).sort()])
    const existing = task.receipts.find((receipt) => receipt.id === receiptId)
    if (task.revision !== revision && !existing) {
      throw new OfficeError('conflict', '任务修订已变化，请读取当前任务', task.revision)
    }
    await this.checkDeliveryArtifacts(selected.artifacts)
    if (existing?.status === 'presented') return task
    if (!this.presenter) blocked('原会话当前没有交付入口')
    const saved = existing ? task : await this.edit(id, revision, (current) => {
      if (current.receipts.some((receipt) => receipt.id === receiptId)) return false
      current.receipts.push({
        id: receiptId,
        taskId: id,
        sessionId: task.sessionId,
        mode: selected.mode,
        artifacts: selected.artifacts,
        reviews: selected.reviews,
        status: 'pending',
        createdAt: new Date().toISOString(),
      })
      return true
    }).catch(async (error: unknown) => {
      if (!(error instanceof OfficeError) || error.code !== 'conflict') throw error
      const latestTask = await this.get(id)
      if (!latestTask.receipts.some((receipt) => receipt.id === receiptId)) throw error
      return latestTask
    })
    if (saved.receipts.some((receipt) => receipt.id === receiptId && receipt.status === 'presented')) return saved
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
      if (!attempt?.review) {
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
      for (const artifact of artifacts) {
        if (!reviews.some((review) => review.inspected.some((inspected) =>
          inspected.versionId === artifact.versionId && inspected.sha256 === artifact.sha256))) {
          blocked(`产物 ${artifact.key} 的当前版本尚未获得独立复核通过`)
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

  private async presentReceipt(id: string, receiptId: string): Promise<OfficeTask> {
    const presenter = this.presenter!
    const task = await this.get(id)
    const receipt = task.receipts.find((entry) => entry.id === receiptId)!
    if (receipt.status === 'presented') return task
    try {
      let presented = await presenter.find?.(receipt)
      if (!presented?.trim()) {
        const current = await this.get(id)
        if (current.phase !== 'active') blocked('任务当前未允许交付')
        const selected = this.deliverySelection(current)
        if (selected.mode !== receipt.mode || !sameArtifacts(selected.artifacts, receipt.artifacts)) {
          blocked('当前计划已选择其他交付版本')
        }
        await this.checkDeliveryArtifacts(receipt.artifacts)
        const latestTask = await this.get(id)
        if (latestTask.revision !== current.revision) {
          throw new OfficeError('conflict', '交付校验期间任务修订已变化', latestTask.revision)
        }
        presented = await presenter.present(receipt)
        if (!presented?.trim()) blocked('原会话未返回可定位的交付回执')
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

  private async recoverPresentation(task: OfficeTask): Promise<void> {
    const presenter = this.presenter
    if (!presenter?.find) return
    for (const receipt of task.receipts) {
      if (receipt.status !== 'pending' || this.presenting.has(receipt.id)) continue
      let presentationId: string | undefined
      try {
        presentationId = await presenter.find(receipt)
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
      return true
    })
  }
}

function sameRun(a: ActualRun, b: ActualRun): boolean {
  return a.provider === b.provider && a.runId === b.runId
}

function hasRunConflict(task: OfficeTask, attempt: Attempt, actual: ActualRun): boolean {
  return Boolean((attempt.actual && (!sameRun(actual, attempt.actual) || actual.agentId !== attempt.actual.agentId))
    || task.steps.some((step) => step.attempts.some((other) =>
      other !== attempt && other.actual && sameRun(other.actual, actual))))
}

function isRedundant(attempt: Attempt, evidence: RunEvidence): boolean {
  if (attempt.state === 'unknown' && evidence.state === 'running') return false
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
    startedAt: known.startedAt ?? incoming.startedAt,
    canCancel: primary.canCancel ?? secondary.canCancel,
  }
}

function reviewFinding(record: ReviewRecord | undefined): ReviewOutput | undefined {
  if (!record) return undefined
  return { verdict: record.verdict, issues: record.issues, evidence: record.evidence, pending: record.pending }
}

function sameArtifacts(a: OfficeArtifact[], b: OfficeArtifact[]): boolean {
  return a.length === b.length && a.every((artifact) =>
    b.some((other) => other.versionId === artifact.versionId && other.sha256 === artifact.sha256))
}
