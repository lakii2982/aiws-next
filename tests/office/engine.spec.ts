import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { coordinatorPlan, OfficeEngine, stepStatus } from '../../src/office/engine.ts'
import { OfficeHost } from '../../src/office/host.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  ActualRun, Dispatch, OfficeArtifacts, OfficeExecutor, OfficeMaterial, OfficeStore, OfficeTask,
  PlanInput, RunObservation, StepSpec,
} from '../../src/office/engine.ts'

const taskId = 'JOB-001'
const producerOutput = { key: 'table', kind: 'text' } as const

function hash(content: string) {
  return createHash('sha256').update(content).digest('hex')
}

function spec(id: string, overrides: Partial<StepSpec> = {}): StepSpec {
  return {
    id, title: id, instructions: `execute ${id}`, executor: { kind: 'dsh' },
    dependencies: [], materials: [], outputs: [], ...overrides,
  }
}

function actual(dispatch: Dispatch): ActualRun {
  return {
    provider: dispatch.step.executor.kind,
    runId: dispatch.identity.attemptId,
    agentId: dispatch.step.executor.agentId ?? 'host-agent',
    canCancel: true,
  }
}

function succeeded(dispatch: Dispatch): RunObservation {
  const observation: RunObservation = { state: 'succeeded', actual: actual(dispatch) }
  if (dispatch.step.outputs.length) {
    observation.outputs = dispatch.step.outputs.map((item) => ({ key: item.key, text: 'expected content' }))
  }
  if (dispatch.reviewArtifacts.length) observation.review = { verdict: 'pass', evidence: ['checked source A1'] }
  return observation
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((callback) => { resolve = callback })
  return { promise, resolve }
}

function fixture() {
  const tasks = new Map<string, OfficeTask>()
  const files = new Map<string, string>()
  const store: OfficeStore = {
    async load(id) { return structuredClone(tasks.get(id)) },
    async compareAndSwap(id, revision, next) {
      if ((tasks.get(id)?.revision ?? null) !== revision) return false
      tasks.set(id, structuredClone(next))
      return true
    },
  }
  const start = vi.fn<OfficeExecutor['start']>(async (dispatch) => succeeded(dispatch))
  const originalRuns = new Map<string, ActualRun>()
  const inspect = vi.fn<OfficeExecutor['inspect']>(async (dispatch) => {
    const run = originalRuns.get(dispatch.identity.attemptId)
    return run ? { state: 'running', actual: run } : { state: 'unknown' }
  })
  const available = vi.fn<OfficeExecutor['available']>(async () => ({ available: true }))
  const cancel = vi.fn<NonNullable<OfficeExecutor['cancel']>>(async (_dispatch, run) => ({ state: 'cancelled', actual: run }))
  const executor = { available, start, inspect, cancel }
  const artifacts: OfficeArtifacts = {
    outputLocation: (id) => `/${id.attemptId}`,
    async register(dispatch, output) {
      const content = output.text!
      const location = `${dispatch.outputLocation}/${output.key}`
      if (files.has(location) && files.get(location) !== content) throw new Error('immutable version path')
      files.set(location, content)
      return { location, sha256: hash(content) }
    },
    async check(artifact) {
      const value = files.get(artifact.location)
      return value !== undefined && hash(value) === artifact.sha256
    },
  }
  const published = new Map<string, string>()
  const presenter = {
    present: vi.fn(async (receipt: { id: string }) => {
      const id = `message-${receipt.id}`
      published.set(receipt.id, id)
      return id
    }),
    find: vi.fn(async (receipt: { id: string }) => published.get(receipt.id)),
  }
  const newEngine = () => new OfficeEngine(store, executor, artifacts, presenter)
  const engine = newEngine()
  const create = (planOnly = false, materials?: OfficeMaterial[]) => engine.create({
    id: taskId, projectId: 'project-01', sessionId: 'original-chat', requestId: 'message-01',
    intent: 'structured office task', planOnly, materials,
  })
  const save = async (plan: PlanInput) => engine.savePlan(taskId, (await engine.get(taskId)).revision, plan)
  const control = async (command: 'pause' | 'continue' | 'stop') =>
    engine.control(taskId, (await engine.get(taskId)).revision, command)
  return { engine, newEngine, create, save, control, start, available, inspect, cancel, files, originalRuns, published, presenter }
}

function instance(task: OfficeTask, logicalId: string) {
  return task.steps.find((node) => node.spec.id === logicalId && task.plan?.stepIds.includes(node.id))!
}

function desktopScheduler(engine: OfficeEngine) {
  const followup = vi.fn()
  const agent = { id: 'original-chat', status: 'idle', followup, session: { snapshotEvents: () => [] } } as unknown as Agent
  const host: OfficeHost = Reflect.construct(OfficeHost, [
    { agents: { get: () => agent } },
    { session: async () => ({ jid: taskId }), load: () => engine.get(taskId), close: vi.fn() },
  ])
  Object.assign(host, { engine })
  return { host, agent, followup }
}

describe('office task scheduling', () => {
  it.each([true, false])('resumes automatic dispatch and only wakes the controller for unresolved work (available=%s)', async available => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent, followup } = desktopScheduler(f.engine)
    try {
      await f.create()
      f.available.mockImplementation(async d => ({ available: available || d.step.id === 'independent', reason: '指定执行者离线' }))
      await f.save({ reason: '正式交付', steps: [spec('independent'), spec('make', { outputs: [producerOutput] }),
        spec('review', { dependencies: ['make'], review: [{ stepId: 'make', key: 'table' }] })],
        delivery: { mode: 'formal', outputs: [{ stepId: 'make', key: 'table' }] } })
      await host.restore(agent)
      await vi.advanceTimersByTimeAsync(12_000)
      expect(f.start.mock.calls.map(([d]) => d.step.id).sort()).toEqual(available ? ['independent', 'make', 'review'] : ['independent'])
      expect(followup).toHaveBeenCalledTimes(available ? 0 : 1)
      expect(f.presenter.present).toHaveBeenCalledTimes(available ? 1 : 0)
    } finally {
      host.dispose()
      vi.useRealTimers()
    }
  })

  it('dispatches a newly saved plan even when its wake-up overlaps an older Core reply', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent } = desktopScheduler(f.engine)
    const reply = deferred<OfficeTask>()
    try {
      const empty = await f.create()
      const dispatch = vi.spyOn(f.engine, 'dispatch').mockImplementationOnce(() => reply.promise)
      await host.restore(agent)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(dispatch).toHaveBeenCalledTimes(1)
      await f.save({ reason: 'new plan', steps: [spec('make')] })
      await host.restore(agent)
      await vi.advanceTimersByTimeAsync(2_000)
      reply.resolve(empty)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(f.start).toHaveBeenCalledTimes(1)
    } finally {
      host.dispose()
      vi.useRealTimers()
    }
  })

  it('rechecks a blocker on idle instead of queuing a stale question during a working turn', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent, followup } = desktopScheduler(f.engine)
    try {
      await f.create()
      await f.save({ reason: '准备初稿', steps: [spec('make', { outputs: [producerOutput] })],
        delivery: { mode: 'draft', outputs: [{ stepId: 'make', key: 'table' }] } })
      Object.assign(agent, { status: 'running' })
      f.available.mockResolvedValue({ available: false, reason: '等待执行者' })
      await host.restore(agent)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(followup).not.toHaveBeenCalled()
      f.available.mockResolvedValue({ available: true })
      Object.assign(agent, { status: 'idle' })
      host.onControllerIdle(agent)
      await vi.advanceTimersByTimeAsync(3_000)
      expect(f.presenter.present).toHaveBeenCalledOnce()
      expect(followup).not.toHaveBeenCalled()
    } finally {
      host.dispose()
      vi.useRealTimers()
    }
  })

  it('presents a short authorized delivery during the originating tool turn', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent, followup } = desktopScheduler(f.engine)
    try {
      await f.create()
      await f.save({ reason: '单文件', steps: [spec('make', { outputs: [producerOutput] })],
        delivery: { mode: 'draft', outputs: [{ stepId: 'make', key: 'table' }] } })
      Object.assign(agent, { status: 'running' })
      await host.restore(agent)
      const waiting = host.awaitScheduledReceipt(agent, taskId, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(1)
      await waiting
      expect((await f.engine.get(taskId)).receipts[0]?.status).toBe('presented')
      expect(f.presenter.present).toHaveBeenCalledOnce()
      expect(followup).not.toHaveBeenCalled()
    } finally {
      host.dispose()
      vi.useRealTimers()
    }
  })

  it('releases a held tool turn on new human input and keeps the authorized job recoverable', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent } = desktopScheduler(f.engine)
    try {
      await f.create()
      await f.save({ reason: '单步', steps: [spec('make')] })
      await host.restore(agent)
      const waiting = host.awaitScheduledReceipt(agent, taskId, new AbortController().signal)
      host.finishControllerWait(agent)
      await waiting
      expect((await f.engine.get(taskId)).phase).toBe('active')
      await vi.advanceTimersByTimeAsync(1)
      expect(f.start).toHaveBeenCalledOnce()
    } finally {
      host.dispose()
      vi.useRealTimers()
    }
  })

  it('holds plans for authorization and atomically claims parallel steps once', async () => {
    const f = fixture()
    const bothStarted = deferred<void>()
    const returnResult = deferred<void>()
    f.start.mockImplementation(async (dispatch) => {
      if (f.start.mock.calls.length === 2) bothStarted.resolve()
      await returnResult.promise
      return succeeded(dispatch)
    })
    await f.create(true)
    await f.save({ reason: 'initial DAG', steps: [spec('extract'), spec('prior'), spec('compose', {
      dependencies: ['extract', 'prior'],
    })] })
    await f.engine.get(taskId)
    await f.engine.dispatch(taskId)
    expect(f.start).not.toHaveBeenCalled()
    await f.control('continue')
    const first = f.engine.dispatch(taskId)
    const second = f.newEngine().dispatch(taskId)
    await bothStarted.promise
    expect(f.start.mock.calls.map(([dispatch]) => dispatch.step.id).sort()).toEqual(['extract', 'prior'])
    returnResult.resolve()
    await Promise.all([first, second])
    const ready = await f.engine.get(taskId)
    expect(stepStatus(ready, instance(ready, 'compose'))).toBe('ready')
    const completed = await f.engine.dispatch(taskId)
    expect(stepStatus(completed, instance(completed, 'compose'))).toBe('completed')
  })

  it('rejects cycles and stale edits, reuses independent work across material versions, and keeps pause', async () => {
    const f = fixture()
    const v1: OfficeMaterial = {
      id: 'memo', name: 'memo.txt', source: 'attachment', reference: 'attachment-id', status: 'available',
      location: '/inputs/m1', version: 'v1',
    }
    const original = await f.create(false, [v1])
    await expect(f.save({ reason: 'cycle', steps: [
      spec('one', { dependencies: ['two'] }), spec('two', { dependencies: ['one'] }),
    ] })).rejects.toMatchObject({ code: 'invalid' })
    const plan = await f.save({ reason: 'initial DAG', steps: [
      spec('memo', { materials: ['memo'], outputs: [producerOutput] }), spec('old'),
      spec('compose', { dependencies: ['memo', 'old'], inputs: [{ stepId: 'memo', key: 'table' }] }),
    ] })
    await expect(f.engine.savePlan(taskId, original.revision, {
      reason: 'stale', steps: [spec('one')],
    })).rejects.toMatchObject({ code: 'conflict', revision: plan.revision })
    await f.engine.dispatch(taskId)
    const before = await f.engine.dispatch(taskId)
    const paused = await f.control('pause')
    const after = await f.engine.receiveMaterials(taskId, paused.revision, [
      { ...v1, version: 'v2', location: '/inputs/m2' },
    ], 'user replaced memo')
    expect(after.phase).toBe('paused')
    expect(after.materialHistory).toEqual([v1])
    expect(instance(after, 'old')).toEqual(instance(before, 'old'))
    expect(instance(after, 'memo').id).not.toBe(instance(before, 'memo').id)
    expect(instance(after, 'compose').id).not.toBe(instance(before, 'compose').id)
    const oldMemo = after.steps.find((step) => step.id === 'memo')!
    expect(stepStatus(after, oldMemo)).toBe('historical')
    expect(oldMemo.attempts[0]?.dispatch.materials[0]?.version).toBe('v1')
    const retitled = await f.save({
      reason: 'clarify old-table node label',
      steps: after.plan!.stepIds.map((id) => {
        const { spec } = after.steps.find((step) => step.id === id)!
        return spec.id === 'old' ? { ...spec, title: 'read prior table' } : spec
      }),
    })
    const oldBranch = instance(retitled, 'old')
    expect(oldBranch.id).toBe(instance(before, 'old').id)
    expect(oldBranch.spec.title).toBe('read prior table')
    expect(oldBranch.attempts).toEqual(instance(before, 'old').attempts)
    expect(instance(retitled, 'compose').id).toBe(instance(after, 'compose').id)
    await f.engine.dispatch(taskId)
    expect(f.start).toHaveBeenCalledTimes(3)
    await f.control('continue')
    const rerun = await f.engine.dispatch(taskId)
    expect(instance(rerun, 'memo').attempts[0]?.dispatch.materials[0]?.version).toBe('v2')
    expect(f.start.mock.calls.filter(([dispatch]) => dispatch.step.id === 'old')).toHaveLength(1)
  })

  it('restores a verified historical execution when all of its pinned inputs are unchanged', async () => {
    const f = fixture()
    const input: OfficeMaterial = {
      id: 'input', name: 'previous table', source: 'attachment', reference: 'original-message', status: 'available',
      version: 'v1', location: '/inputs/previous-v1',
    }
    const produce = spec('produce', { materials: ['input'], outputs: [producerOutput] })
    const consume = spec('consume', {
      materials: ['input'], dependencies: ['produce'], inputs: [{ stepId: 'produce', key: 'table' }],
      outputs: [producerOutput],
    })
    await f.create(false, [input])
    await f.save({ reason: 'initial', steps: [consume, produce] })
    await f.engine.dispatch(taskId)
    const completed = await f.engine.dispatch(taskId)
    const original = instance(completed, 'consume')
    const variant = { ...consume, instructions: 'updated requirements' }
    const replaced = await f.save({ reason: 'change execution', steps: [variant, produce] })
    expect(instance(replaced, 'consume').id).not.toBe(original.id)

    const reselected = await f.save({ reason: 'restore exact work', steps: [{ ...consume, title: 'revised display title' }, produce] })
    const reused = instance(reselected, 'consume')
    expect(reused.id).toBe(original.id)
    expect(reused.attempts).toEqual(original.attempts)
    expect(reused.replacedBy).toBeUndefined()
    expect(reused.spec.title).toBe('revised display title')
    expect(stepStatus(reselected, reused)).toBe('completed')
    await f.engine.dispatch(taskId)
    expect(f.start).toHaveBeenCalledTimes(2)

    await f.save({ reason: 'change execution again', steps: [variant, produce] })
    f.files.set(original.attempts[0]!.artifacts[0]!.location, 'changed pinned result')
    const changedResult = await f.save({ reason: 'restore without valid prior result', steps: [consume, produce] })
    expect(instance(changedResult, 'consume').id).not.toBe(original.id)
    expect(stepStatus(changedResult, instance(changedResult, 'consume'))).toBe('ready')
    f.files.set(original.attempts[0]!.artifacts[0]!.location, 'expected content')

    const amendedMaterial = await f.engine.receiveMaterials(taskId, changedResult.revision, [
      { ...input, version: 'v2', location: '/inputs/previous-v2' },
    ], 'new pinned source')
    expect(instance(amendedMaterial, 'produce').id).not.toBe(instance(completed, 'produce').id)
    expect(instance(amendedMaterial, 'consume').id).not.toBe(original.id)
    expect(stepStatus(amendedMaterial, instance(amendedMaterial, 'consume'))).toBe('waiting')
  })

  it('reconciles a lost launch on restart, resumes the same run, and never falsely cancels', async () => {
    const f = fixture()
    f.start.mockImplementation(async (dispatch) => {
      if (dispatch.step.id === 'local') {
        f.originalRuns.set(dispatch.identity.attemptId, actual(dispatch))
        throw new Error('accepted but acknowledgement lost')
      }
      return succeeded(dispatch)
    })
    await f.create()
    await f.save({ reason: 'mixed launch', steps: [
      spec('local', { executor: { kind: 'bridge', agentId: 'local' } }), spec('other'),
    ] })
    const unknown = await f.engine.dispatch(taskId)
    expect(stepStatus(unknown, instance(unknown, 'local'))).toBe('blocked')
    expect(stepStatus(unknown, instance(unknown, 'other'))).toBe('completed')
    const restart = f.newEngine()
    const recovered = await restart.reconcile(taskId)
    expect(instance(recovered, 'local').attempts[0]?.actual?.runId).toBe('local-1')
    const launch = instance(recovered, 'local').attempts[0]!
    await restart.report(launch.dispatch.identity, { state: 'unknown', reason: 'connection down' })
    const recoveredAgain = await restart.reconcile(taskId)
    expect(stepStatus(recoveredAgain, instance(recoveredAgain, 'local'))).toBe('running')
    await restart.dispatch(taskId)
    expect(f.start).toHaveBeenCalledTimes(2)
    f.cancel.mockImplementation(async (_dispatch, run) => ({ state: 'running', actual: run }))
    const stopped = await restart.control(taskId, recoveredAgain.revision, 'stop')
    expect(stopped.phase).toBe('stopped')
    expect(instance(stopped, 'local').attempts[0]?.state).toBe('running')
    const ended = await restart.report(launch.dispatch.identity, { state: 'cancelled', actual: launch.actual! })
    expect(instance(ended, 'local').attempts[0]?.state).toBe('cancelled')
    await expect(restart.control(taskId, ended.revision, 'continue')).rejects.toMatchObject({ code: 'stopped' })
  })

  it('rechecks pause after claiming and before sending the work', async () => {
    const f = fixture()
    const secondCheck = deferred<{ available: boolean }>()
    const checking = deferred<void>()
    f.available.mockResolvedValueOnce({ available: true }).mockImplementationOnce(() => {
      checking.resolve()
      return secondCheck.promise
    })
    await f.create()
    await f.save({ reason: 'claim fence', steps: [spec('step')] })
    const launch = f.engine.dispatch(taskId)
    await checking.promise
    const paused = await f.control('pause')
    expect(instance(paused, 'step').attempts[0]?.state).toBe('claimed')
    secondCheck.resolve({ available: true })
    await launch
    expect(f.start).not.toHaveBeenCalled()
    await f.control('continue')
    const completed = await f.engine.dispatch(taskId)
    expect(instance(completed, 'step').attempts).toHaveLength(1)
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('keeps step versions across harmless key ordering and supports withdrawing the only unstarted step', async () => {
    const f = fixture()
    await f.create(true)
    await expect(f.save({ reason: 'empty initial plan', steps: [] })).rejects.toMatchObject({ code: 'invalid' })
    const original = spec('step')
    const before = await f.save({ reason: 'initial plan', steps: [original] })
    const { id, ...fields } = original
    const stable = await f.save({ reason: 'same plan in another property order', steps: [{ ...fields, id }] })
    expect(stable.revision).toBe(before.revision)
    const empty = await f.save({ reason: 'user withdrew the only unstarted step', steps: [] })
    expect(empty.plan?.stepIds).toEqual([])
    expect(stepStatus(empty, empty.steps[0]!)).toBe('withdrawn')
    await f.engine.dispatch(taskId)
    expect(f.start).not.toHaveBeenCalled()
  })

  it('requires a proven end before retry and gives the new attempt its own output location', async () => {
    const f = fixture()
    const firstFailure: RunObservation = { state: 'unknown', reason: 'launch unconfirmed' }
    f.start.mockResolvedValueOnce(firstFailure)
    await f.create()
    await f.save({ reason: 'initial plan', steps: [spec('step', { outputs: [producerOutput] })] })
    const uncertain = await f.engine.dispatch(taskId)
    await expect(f.engine.retry(taskId, uncertain.revision, 'step', 'retry requested')).rejects.toMatchObject({ code: 'blocked' })
    f.inspect.mockResolvedValueOnce({ state: 'not-started', reason: 'no submission reached provider' })
    const confirmed = await f.engine.reconcile(taskId)
    const approvedRetry = await f.engine.retry(taskId, confirmed.revision, 'step', 'retry original work')
    expect(stepStatus(approvedRetry, instance(approvedRetry, 'step'))).toBe('ready')
    const completed = await f.engine.dispatch(taskId)
    const [old, next] = instance(completed, 'step').attempts
    expect(old?.state).toBe('not-started')
    expect(next?.state).toBe('succeeded')
    expect(next?.dispatch.identity).not.toEqual(old?.dispatch.identity)
    expect(next?.dispatch.outputLocation).not.toBe(old?.dispatch.outputLocation)
    expect(next?.retryReason).toBe('retry original work')
  })

  it('keeps terminal evidence, ignores stale running updates, and blocks descendants on contradictory results', async () => {
    const f = fixture()
    await f.create()
    await f.save({ reason: 'result chain', steps: [
      spec('initial', { outputs: [producerOutput] }),
      spec('later', { dependencies: ['initial'], outputs: [producerOutput] }),
    ], delivery: { mode: 'draft', outputs: [{ stepId: 'later', key: 'table' }] } })
    await f.engine.dispatch(taskId)
    const done = await f.engine.dispatch(taskId)
    const first = instance(done, 'initial').attempts[0]!
    const late = await f.engine.report(first.dispatch.identity, { state: 'running', actual: first.actual! })
    expect(stepStatus(late, instance(late, 'initial'))).toBe('completed')
    const conflicted = await f.engine.report(first.dispatch.identity, { state: 'failed', actual: first.actual!, reason: 'conflict' })
    expect(instance(conflicted, 'initial').attempts[0]?.state).toBe('conflicting')
    expect(stepStatus(conflicted, instance(conflicted, 'later'))).toBe('blocked')
    await expect(f.engine.deliver(taskId, conflicted.revision)).rejects.toMatchObject({ code: 'blocked' })
    expect(f.presenter.present).not.toHaveBeenCalled()
  })
})

describe('office task delivery', () => {
  it('pins a historical producer version through correction, rejecting mismatched references and changed bytes', async () => {
    const f = fixture()
    const producer = spec('draft', { outputs: [producerOutput] })
    await f.create()
    await f.save({ reason: 'original work', steps: [producer] })
    const produced = await f.engine.dispatch(taskId)
    const original = instance(produced, 'draft').attempts[0]!.artifacts[0]!
    const pinned = { stepId: 'draft', key: 'table', versionId: original.versionId }
    const corrected = { stepId: 'repair', key: 'table' }
    const repair = spec('repair', { inputs: [pinned], outputs: [producerOutput] })
    const recheck = spec('recheck', { dependencies: ['repair'], inputs: [pinned], review: [corrected] })
    const updatedProducer = { ...producer, instructions: 'unrelated future generation' }
    const oldReview = spec('old-review', { review: [pinned] })
    await expect(f.save({
      reason: 'incorrect producer reference',
      steps: [updatedProducer, { ...repair, inputs: [{ ...pinned, stepId: 'repair' }] }],
    })).rejects.toMatchObject({ code: 'invalid' })
    await expect(f.save({
      reason: 'incorrect output key reference',
      steps: [updatedProducer, { ...repair, inputs: [{ ...pinned, key: 'not-table' }] }],
    })).rejects.toMatchObject({ code: 'invalid' })
    const plan = await f.save({
      reason: 'review correction against the original version',
      steps: [updatedProducer, repair, recheck, oldReview],
      delivery: { mode: 'formal', outputs: [corrected] },
    })
    expect(coordinatorPlan(plan)?.historicalOutputs).toEqual([{
      stepId: 'draft', instanceId: 'draft', key: 'table', versionId: original.versionId, sha256: original.sha256,
    }])

    f.files.set(original.location, 'changed original')
    const affected = await f.engine.dispatch(taskId)
    expect(f.start.mock.calls.map(([work]) => work.step.id)).toEqual(['draft', 'draft'])
    expect(stepStatus(affected, instance(affected, 'repair'))).toBe('blocked')
    expect(instance(affected, 'draft').attempts[0]?.artifacts[0]?.versionId).not.toBe(original.versionId)

    f.files.set(original.location, 'expected content')
    const revised = await f.engine.dispatch(taskId)
    expect(instance(revised, 'repair').attempts[0]?.dispatch.artifacts).toEqual([original])
    expect(instance(revised, 'old-review').attempts[0]?.dispatch.reviewArtifacts).toEqual([original])
    const rechecked = await f.engine.dispatch(taskId)
    const verification = instance(rechecked, 'recheck').attempts[0]!
    expect(verification.dispatch.artifacts).toEqual([original])
    expect(verification.dispatch.reviewArtifacts).toEqual(instance(rechecked, 'repair').attempts[0]?.artifacts)
    const delivered = await f.engine.deliver(taskId, rechecked.revision)
    expect(delivered.receipts[0]?.artifacts).toEqual(verification.dispatch.reviewArtifacts)
    const currentOnly = await f.save({
      reason: 'new producer requires its own review', steps: [updatedProducer, oldReview],
      delivery: { mode: 'formal', outputs: [{ stepId: 'draft', key: 'table' }] },
    })
    await expect(f.engine.deliver(taskId, currentOnly.revision)).rejects.toThrow('当前版本尚未获得独立复核通过')
  })

  it('preserves valid maker output while ignoring its extra self-review', async () => {
    const f = fixture()
    const subject = { stepId: 'draft', key: 'table' }
    const draft = spec('draft', { outputs: [producerOutput] })
    const delivery = { mode: 'formal' as const, outputs: [subject] }
    f.start.mockImplementation(async (dispatch) => {
      const result = succeeded(dispatch)
      if (dispatch.step.id === 'draft' && result.state === 'succeeded') {
        result.review = { verdict: 'pass', evidence: ['maker compared its own output'] }
      }
      return result
    })
    await f.create()
    await f.save({ reason: 'first work', steps: [draft], delivery })
    const produced = await f.engine.dispatch(taskId)
    const attempt = instance(produced, 'draft').attempts[0]!
    expect(attempt.state).toBe('succeeded')
    expect(attempt.artifacts).toHaveLength(1)
    expect(attempt.review).toBeUndefined()
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toThrow('尚未获得独立复核通过')

    await f.save({
      reason: 'add independent review',
      steps: [draft, spec('review', { dependencies: ['draft'], review: [subject] })], delivery,
    })
    const reviewed = await f.engine.dispatch(taskId)
    const done = await f.engine.deliver(taskId, reviewed.revision)
    expect(done.receipts[0]?.artifacts).toEqual(attempt.artifacts)
    expect(f.start.mock.calls.map(([work]) => work.step.id)).toEqual(['draft', 'review'])
  })

  it('gives the controller a logical plan and scopes review evidence to the current pinned versions', async () => {
    const f = fixture()
    const initial = await f.create()
    expect(coordinatorPlan(initial)).toBeUndefined()
    const subject = { stepId: 'draft', key: 'table' }
    const draft = spec('draft', { outputs: [producerOutput] })
    const review = spec('review', { dependencies: ['draft'], inputs: [subject], review: [subject] })
    const trustedReviewRequirements = '最新真人要求：没有明确来源的期限保持为空。'
    const delivery = { mode: 'formal' as const, outputs: [subject] }
    await f.save({ reason: 'first plan', steps: [draft, { ...review, trustedReviewRequirements }], delivery })
    await f.engine.dispatch(taskId)

    const corrected = { ...draft, instructions: 'use the corrected workbook rules' }
    await f.save({ reason: 'confirmed correction', steps: [corrected, { ...review, trustedReviewRequirements }], delivery })
    f.start.mockImplementation(async (dispatch) => {
      const result = succeeded(dispatch)
      if (dispatch.step.id === 'review' && result.state === 'succeeded') {
        result.review = {
          verdict: 'missing', evidence: ['source A3 has no due date'], pending: ['confirm the due date for A3'],
          issues: [{ ...subject, item: 'A3', evidence: 'no authority for date', action: 'ask the user' }],
        }
      }
      return result
    })
    await f.engine.dispatch(taskId)
    const inspected = await f.engine.dispatch(taskId)
    const plan = coordinatorPlan(inspected)!
    expect(plan.steps).toEqual([corrected, review])
    expect(instance(inspected, 'review').attempts[0]?.dispatch.step.trustedReviewRequirements).toBe(trustedReviewRequirements)
    expect(JSON.stringify(plan)).not.toContain(trustedReviewRequirements)
    expect(plan.delivery).toEqual(delivery)
    expect(plan.results.map(({ stepId, instanceId }) => [stepId, instanceId]))
      .toEqual([['draft', 'draft@2'], ['review', 'review@2']])
    const version = instance(inspected, 'draft').attempts[0]?.artifacts[0]!
    expect(plan.results[1]?.review).toEqual({
      verdict: 'missing', evidence: ['source A3 has no due date'], pending: ['confirm the due date for A3'],
      issues: [{ ...subject, item: 'A3', evidence: 'no authority for date', action: 'ask the user' }],
      inspected: [{ ...subject, versionId: version.versionId, sha256: version.sha256 }],
    })
    expect(JSON.stringify(plan)).not.toContain(version.location)
  })

  it('revalidates an already presented formal candidate and keeps its historical receipt', async () => {
    const f = fixture()
    const subject = { stepId: 'draft', key: 'table' }
    await f.create()
    await f.save({
      reason: 'formal version',
      steps: [
        spec('draft', { outputs: [producerOutput] }),
        spec('review', { dependencies: ['draft'], review: [subject] }),
      ],
      delivery: { mode: 'formal', outputs: [subject] },
    })
    await f.engine.dispatch(taskId)
    const reviewed = await f.engine.dispatch(taskId)
    const delivered = await f.engine.deliver(taskId, reviewed.revision)
    expect(delivered.receipts[0]?.status).toBe('presented')
    const location = delivered.receipts[0]!.artifacts[0]!.location
    f.files.set(location, 'bytes replaced after publication')
    await expect(f.engine.deliver(taskId, delivered.revision)).rejects.toThrow('内容变化')
    expect((await f.engine.get(taskId)).receipts).toEqual(delivered.receipts)

    f.files.set(location, 'expected content')
    expect((await f.engine.deliver(taskId, delivered.revision)).receipts).toEqual(delivered.receipts)
    expect(f.presenter.present).toHaveBeenCalledTimes(1)
  })

  it('delivers the reviewed original once when its optional repair branch is inactive', async () => {
    const f = fixture()
    const original = { stepId: 'draft', key: 'table' }
    const fixed = { stepId: 'repair', key: 'table' }
    const steps = [
      spec('draft', { outputs: [producerOutput] }),
      spec('review', { dependencies: ['draft'], review: [original] }),
      spec('repair', {
        dependencies: ['draft', 'review'], inputs: [original], outputs: [producerOutput],
        when: { stepId: 'review', verdict: 'revise' },
      }),
      spec('recheck', { dependencies: ['repair'], review: [fixed] }),
    ]
    await f.create()
    await f.save({ reason: 'pass or repair', steps, delivery: { mode: 'formal', outputs: [original, fixed] } })
    const produced = await f.engine.dispatch(taskId)
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toThrow('交付分支尚未获得独立复核结论')
    const reviewed = await f.engine.dispatch(taskId)
    const delivered = await f.engine.deliver(taskId, reviewed.revision)
    const repeated = await f.engine.deliver(taskId, delivered.revision)
    expect(repeated.receipts).toEqual(delivered.receipts)
    expect(delivered.receipts).toHaveLength(1)
    expect(delivered.receipts[0]?.artifacts).toEqual(instance(reviewed, 'draft').attempts[0]?.artifacts)
    expect(delivered.receipts[0]?.reviews).toEqual([instance(reviewed, 'review').attempts[0]?.review])
    await f.engine.dispatch(taskId)
    expect(f.start.mock.calls.map(([work]) => work.step.id)).toEqual(['draft', 'review'])
    expect(f.presenter.present).toHaveBeenCalledTimes(1)

    const empty = await f.save({ reason: 'select only the inactive repair', steps, delivery: { mode: 'formal', outputs: [fixed] } })
    await expect(f.engine.deliver(taskId, empty.revision)).rejects.toThrow('未选中任何交付产物')
    expect((await f.engine.get(taskId)).receipts).toHaveLength(1)
  })

  it('releases only a reviewed current version and recovers a lost presentation receipt after stopping', async () => {
    const f = fixture()
    const ref = { stepId: 'draft', key: 'table' }
    await f.create()
    const plan: PlanInput = { reason: 'independent review', steps: [
      spec('draft', { outputs: [producerOutput] }),
      spec('review', { dependencies: ['draft'], review: [ref] }),
    ], delivery: { mode: 'formal', outputs: [ref] } }
    await f.save(plan)
    const produced = await f.engine.dispatch(taskId)
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toMatchObject({ code: 'blocked' })
    const reviewed = await f.engine.dispatch(taskId)
    const output = instance(reviewed, 'draft').attempts[0]?.artifacts[0]!
    const review = instance(reviewed, 'review').attempts[0]?.review
    expect(review?.actual.runId).not.toBe(output.attemptId)
    expect(review?.inspected[0]).toEqual(output)
    f.files.set(output.location, 'tampered')
    await expect(f.engine.deliver(taskId, reviewed.revision)).rejects.toThrow('内容变化')
    f.files.set(output.location, 'expected content')
    f.presenter.present.mockImplementationOnce(async (receipt) => {
      f.published.set(receipt.id, 'actual original-chat message')
      throw new Error('response lost after publish')
    })
    const pending = await f.engine.deliver(taskId, reviewed.revision)
    expect(pending.receipts[0]).toMatchObject({ sessionId: 'original-chat', status: 'pending' })
    const stopped = await f.control('stop')
    expect(stopped.phase).toBe('stopped')
    const recovered = await f.newEngine().reconcile(taskId)
    expect(recovered.receipts[0]).toMatchObject({
      status: 'presented', presentationId: 'actual original-chat message',
    })
    expect(f.presenter.present).toHaveBeenCalledTimes(1)
  })

  it('uses a review rejection to activate repair and keeps the rejected original version', async () => {
    const f = fixture()
    const original = { stepId: 'draft', key: 'table' }
    const fixed = { stepId: 'repair', key: 'table' }
    await f.create()
    f.start.mockImplementation(async (dispatch) => {
      const output = succeeded(dispatch)
      if (dispatch.step.id === 'review' && output.state === 'succeeded') {
        output.review = { verdict: 'revise', issues: [{ ...original, item: 'C3', evidence: 'M02', action: 'blank C3' }] }
      }
      return output
    })
    const steps = [
      spec('draft', { outputs: [producerOutput] }),
      spec('review', { dependencies: ['draft'], review: [original] }),
      spec('repair', {
        dependencies: ['draft', 'review'], inputs: [original], outputs: [producerOutput],
        when: { stepId: 'review', verdict: 'revise' },
      }),
      spec('recheck', { dependencies: ['repair'], review: [fixed] }),
    ]
    await f.save({ reason: 'produce draft then review', steps, delivery: { mode: 'draft', outputs: [original] } })
    const draft = await f.engine.dispatch(taskId)
    const delivered = await f.engine.deliver(taskId, draft.revision)
    expect(delivered.receipts[0]?.mode).toBe('draft')
    await f.save({ reason: 'user asks for formal result', steps, delivery: { mode: 'formal', outputs: [fixed] } })
    const rejected = await f.engine.dispatch(taskId)
    expect(stepStatus(rejected, instance(rejected, 'review'))).toBe('completed')
    expect(stepStatus(rejected, instance(rejected, 'repair'))).toBe('ready')
    await expect(f.engine.deliver(taskId, rejected.revision)).rejects.toMatchObject({ code: 'blocked' })
    await f.engine.dispatch(taskId)
    const rechecked = await f.engine.dispatch(taskId)
    const final = await f.engine.deliver(taskId, rechecked.revision)
    const [draftReceipt, formalReceipt] = final.receipts
    expect(formalReceipt?.mode).toBe('formal')
    expect(formalReceipt?.artifacts[0]?.location).not.toBe(draftReceipt?.artifacts[0]?.location)
    expect(formalReceipt?.reviews[0]?.inspected).toEqual(formalReceipt?.artifacts)
    expect(final.receipts).toHaveLength(2)
  })
})
