import { schedulePass } from './schedule-pass.ts'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { coordinatorPlan, currentWorkVersions, OfficeEngine, stepReason, stepStatus } from '../../src/office/engine.ts'
import { OfficeHost, projectTask } from '../../src/office/host.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {
  ActualRun, Dispatch, OfficeArtifacts, OfficeExecutor, OfficeMaterial, OfficePresenter, OfficeStore, OfficeTask,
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
    modelProvider: dispatch.step.executor.provider ?? 'fixture-provider',
    model: dispatch.step.executor.model ?? 'fixture-model',
    reasoningEffort: dispatch.step.executor.reasoningEffort ?? 'high',
    configEvidence: 'fixture-evidence',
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

function fixture(withRouting = false) {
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
  const routeCandidates = vi.fn<NonNullable<OfficeExecutor['routeCandidates']>>(async () => [])
  const cancel = vi.fn<NonNullable<OfficeExecutor['cancel']>>(async (_dispatch, run) => ({ state: 'cancelled', actual: run }))
  const executor = { available, start, inspect, cancel, ...(withRouting ? { routeCandidates } : {}) }
  const artifacts: OfficeArtifacts = {
    outputLocation: (id) => `/${id.attemptId}`,
    async register(dispatch, output) {
      const content = output.text!
      const location = `${dispatch.outputLocation}/${output.key}/${hash(content)}`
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
    present: vi.fn<OfficePresenter['present']>(async (receipt, commit) => {
      await commit()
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
  return { engine, newEngine, create, save, control, start, available, routeCandidates, inspect, cancel, files, originalRuns, published, presenter }
}

function instance(task: OfficeTask, logicalId: string) {
  return task.steps.find((node) => node.spec.id === logicalId && task.plan?.stepIds.includes(node.id))!
}

it('freezes the first eligible approved route and submits that route only', async () => {
  const f = fixture()
  const native = { kind: 'dsh', provider: 'local', model: 'fixture-sol', reasoningEffort: 'low' } as const
  const primary = { kind: 'bridge', agentId: 'old', provider: 'cli', model: 'fixture-cli', reasoningEffort: 'high' } as const
  const steps = [spec('report', { executor: primary, alternateExecutors: [native], outputs: [producerOutput] })]
  f.available.mockImplementation(async dispatch => dispatch.step.executor.kind === 'dsh'
    ? { available: true } : { available: false, reason: '旧 Bridge 无配置回执' })
  await f.create()
  await f.save({ reason: '汇总允许原生补位', steps })
  const task = await schedulePass(f.engine, taskId)
  const step = instance(task, 'report')
  expect(step.spec.executor).toEqual(primary)
  expect(step.attempts).toHaveLength(1)
  expect(step.attempts[0]).toMatchObject({ state: 'succeeded', dispatch: { step: { executor: native }, routeReason: '旧 Bridge 无配置回执' } })
  expect(f.start).toHaveBeenCalledTimes(1)

  const fixed = fixture()
  fixed.available.mockResolvedValue({ available: false, reason: '指定入口不可用' })
  await fixed.create()
  await fixed.save({ reason: '用户指定入口', steps: [spec('report', { executor: primary })] })
  const blocked = instance(await schedulePass(fixed.engine, taskId), 'report')
  expect(blocked.attempts).toHaveLength(0)
  expect(blocked.blocker).toBe('指定入口不可用')
})

describe('executor routing', () => {
  const native = { kind: 'dsh', provider: 'local', model: 'fixture-sol', reasoningEffort: 'low' } as const
  const bridge = (agentId: string, model = 'fixture-cli') => ({
    kind: 'bridge' as const, agentId, provider: 'cli', model, reasoningEffort: 'high',
  })

  it.each(['dsh', 'native'])('recognizes %s without substituting its other DSH entry', async (requestedAgentId) => {
    const f = fixture(true)
    const external = bridge('dsh')
    const named = requestedAgentId === 'native' ? native : external
    const other = requestedAgentId === 'native' ? external : native
    f.available.mockImplementation(async dispatch => dispatch.step.executor.kind === named.kind
      ? { available: false, reason: '指定入口离线' } : { available: true })
    await f.create()
    await f.save({ reason: '真人点名', steps: [spec('report', {
      executor: other, alternateExecutors: [named], routing: { requestedAgentId, workTags: ['报告'] },
    })] })

    const blocked = instance(await schedulePass(f.engine, taskId), 'report')
    expect(blocked.attempts).toHaveLength(0)
    expect(blocked.blocker).toContain(`指定执行器 ${requestedAgentId}`)
    expect(blocked.blocker).toContain('指定入口离线')
    expect(f.available.mock.calls.map(([dispatch]) => dispatch.step.executor)).toEqual([named])
    expect(f.routeCandidates).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()

    f.available.mockResolvedValue({ available: true })
    const restarted = f.newEngine()
    expect(instance(await schedulePass(restarted, taskId), 'report')).toEqual(blocked)
    expect(f.available).toHaveBeenCalledOnce()
    expect(f.start).not.toHaveBeenCalled()

    const resumed = instance(await schedulePass(restarted, taskId, { recheckBlocked: true }), 'report')
    expect(resumed.attempts[0]?.dispatch).toMatchObject({
      step: { executor: named }, selectionReason: `真人点名：${requestedAgentId}`,
    })
  })

  it('uses a named catalog route with no matching tags and leaves other steps free to use their plans', async () => {
    const f = fixture(true)
    const executor = bridge('codex')
    f.routeCandidates.mockResolvedValue([{ executor, workTags: [] }])
    await f.create()
    await f.save({ reason: '只指定第一项', steps: [spec('report', {
      executor: native, alternateExecutors: [bridge('planned')], routing: { requestedAgentId: 'codex' }, outputs: [producerOutput],
    }), spec('summary', { executor: native })] })

    const dispatched = await schedulePass(f.engine, taskId)
    expect(instance(dispatched, 'report').attempts[0]?.dispatch).toMatchObject({
      step: { executor }, selectionReason: '真人点名：codex',
    })
    expect(instance(dispatched, 'summary').attempts[0]?.dispatch).toMatchObject({
      step: { executor: native }, selectionReason: '符合步骤能力与执行条件',
    })
    expect(f.routeCandidates).toHaveBeenCalledOnce()
  })

  it('blocks a named external route when the plan qualifies only native execution', async () => {
    const f = fixture(true)
    f.routeCandidates.mockResolvedValue([{ executor: bridge('codex'), workTags: ['报告'] }])
    await f.create()
    await f.save({ reason: '保留原生工具权限', steps: [spec('report', {
      executor: native, routing: { requestedAgentId: 'codex', workTags: ['报告'] },
    })] })
    const step = instance(await schedulePass(f.engine, taskId), 'report')
    expect(step.blocker).toContain('指定执行器 codex 无法派工')
    expect(step.attempts).toEqual([])
    expect(f.routeCandidates).not.toHaveBeenCalled()
    expect(f.start).not.toHaveBeenCalled()
  })

  it('matches normalized tags, preserves planned model choices and deterministically skips unqualified routes', async () => {
    const f = fixture(true)
    const unavailable = bridge('unavailable')
    const otherModel = bridge('unavailable', 'different-model')
    const alpha = bridge('alpha')
    const beta = bridge('beta')
    f.routeCandidates.mockResolvedValue([
      { executor: beta, workTags: [' PDF '] }, { executor: otherModel, workTags: ['PDF', '表格'] },
      { executor: alpha, workTags: ['ｐｄｆ'] },
      { executor: bridge('untagged'), workTags: [] }, { executor: bridge('astra', 'fixture-astra'), workTags: ['PDF', '表格'] },
    ])
    f.available.mockImplementation(async dispatch => dispatch.step.executor.agentId === unavailable.agentId
      && dispatch.step.executor.model === unavailable.model
      ? { available: false, reason: '未提供 PDF 实样能力' } : { available: true })
    await f.create()
    await f.save({ reason: '原表核对', steps: [spec('report', {
      executor: native, alternateExecutors: [unavailable], routing: { workTags: ['ＰＤＦ ', '表格', 'pdf'] },
      fileCapabilities: ['pdf-text'], outputs: [producerOutput],
    })] })

    const step = instance(await schedulePass(f.engine, taskId), 'report')
    expect(step.spec.executor).toEqual(native)
    expect(step.attempts[0]?.dispatch).toMatchObject({
      step: { executor: alpha, fileCapabilities: ['pdf-text'] },
      selectionReason: '匹配任务标签：pdf', routeReason: '未提供 PDF 实样能力',
    })
    expect(f.available.mock.calls.map(([dispatch]) => dispatch.step.executor)).toEqual([unavailable, alpha, alpha])
    expect(f.start).toHaveBeenCalledOnce()
    expect(f.routeCandidates).toHaveBeenCalledOnce()
  })

  it('falls back to the planned route when no tagged entry passes execution checks', async () => {
    const f = fixture(true)
    const tagged = bridge('needs-proof')
    f.routeCandidates.mockResolvedValue([{ executor: tagged, workTags: ['PDF'] }])
    f.available.mockImplementation(async dispatch => dispatch.step.executor.kind === 'bridge'
      ? { available: false, reason: '缺少 PDF 能力凭证' } : { available: true })
    await f.create()
    await f.save({ reason: '处理 PDF', steps: [spec('report', {
      executor: native, alternateExecutors: [bridge('planned')], routing: { workTags: ['pdf'] },
    })] })

    const step = instance(await schedulePass(f.engine, taskId), 'report')
    expect(step.attempts[0]?.dispatch).toMatchObject({
      step: { executor: native }, selectionReason: '符合步骤能力与执行条件', routeReason: '缺少 PDF 能力凭证',
    })
  })

  it.each([
    {}, { inputScope: 'fixed' }, { native: { kind: 'fast-text-write' }, alternateExecutors: [bridge('planned')] },
    { trustedReviewRequirements: '核对实际证据', alternateExecutors: [bridge('planned')] },
  ] satisfies Partial<StepSpec>[])('keeps a protected route in place with %j', async (protectedStep) => {
    const f = fixture(true)
    f.routeCandidates.mockResolvedValue([{ executor: bridge('tagged'), workTags: ['报告'] }])
    await f.create()
    await f.save({ reason: '保留约束', steps: [spec('report', {
      ...protectedStep, executor: native, routing: { workTags: ['报告'] },
    })] })
    const step = instance(await schedulePass(f.engine, taskId), 'report')
    expect(step.attempts[0]?.dispatch.step.executor).toEqual(native)
    expect(f.routeCandidates).not.toHaveBeenCalled()
  })

  it('keeps a plain review and implicitly fixed native inputs off discovery', async () => {
    const f = fixture(true)
    const output = { stepId: 'report', key: 'table' }
    const routing = { workTags: ['报告'] }
    const alternateExecutors = [bridge('planned')]
    f.routeCandidates.mockResolvedValue([{ executor: bridge('tagged'), workTags: ['报告'] }])
    await f.create()
    await f.save({ reason: '分别核实引用与复核入口', steps: [
      spec('report', { outputs: [producerOutput], executor: native }),
      spec('review', { review: [output], dependencies: ['report'], routing, executor: native, alternateExecutors }),
      spec('summary', { inputs: [output], dependencies: ['report'], routing, executor: native, alternateExecutors }),
    ], delivery: { mode: 'formal', outputs: [output] } })
    await schedulePass(f.engine, taskId)
    const result = await schedulePass(f.engine, taskId)
    expect(instance(result, 'review').attempts[0]?.dispatch.step.executor).toEqual(native)
    expect(instance(result, 'summary').attempts[0]?.dispatch.step.executor).toEqual(native)
    expect(f.routeCandidates).not.toHaveBeenCalled()
  })

  it('reuses a completed catalog-routed output without redoing it after settings change', async () => {
    const f = fixture(true)
    const step = spec('report', {
      executor: native, alternateExecutors: [bridge('planned')], routing: { workTags: ['报告'] }, outputs: [producerOutput],
    })
    f.routeCandidates.mockResolvedValue([{ executor: bridge('tagged'), workTags: ['报告'] }])
    await f.create()
    await f.save({ reason: '原工作范围', steps: [step] })
    const first = instance(await schedulePass(f.engine, taskId), 'report')
    f.routeCandidates.mockResolvedValue([])
    await f.save({ reason: '暂改工作范围', steps: [spec('other')] })
    await f.save({ reason: '回到原工作范围', steps: [step] })
    const reused = instance(await schedulePass(f.newEngine(), taskId), 'report')
    expect(reused.id).toBe(first.id)
    expect(reused.attempts).toEqual(first.attempts)
    expect(f.start).toHaveBeenCalledOnce()
  })

  it('requires a verified new ID to reassign a named step and pins the replacement config', async () => {
    const f = fixture(true)
    const first = bridge('codex')
    f.routeCandidates.mockResolvedValue([{ executor: bridge('tagged'), workTags: ['报告'] }])
    await f.create()
    const current = await f.save({ reason: '原点名', steps: [spec('report', {
      executor: first, routing: { requestedAgentId: 'codex', workTags: ['报告'] },
    })] })
    const change = { stepId: instance(current, 'report').id, executor: native, reason: '改派' }

    await expect(f.engine.reassignStep(taskId, current.revision, change)).rejects.toThrow('真人点名 codex')
    await f.engine.reassignStep(taskId, current.revision, { ...change, requestedAgentId: 'native' })
    const replaced = instance(await schedulePass(f.engine, taskId), 'report')
    expect(replaced.spec.routing).toEqual({ requestedAgentId: 'native' })
    expect(replaced.attempts[0]?.dispatch).toMatchObject({ step: { executor: native }, selectionReason: '真人点名：native' })
    expect(f.routeCandidates).not.toHaveBeenCalled()
  })

  it('releases a named constraint only with distinct authorization and keeps the explicit replacement', async () => {
    const f = fixture(true)
    const first = bridge('codex')
    f.routeCandidates.mockResolvedValue([{ executor: bridge('tagged'), workTags: ['报告'] }])
    await f.create()
    const current = await f.save({ reason: '原点名', steps: [spec('report', {
      executor: first, routing: { requestedAgentId: 'codex', workTags: ['报告'] },
    })] })
    const change = { stepId: instance(current, 'report').id, executor: native, reason: '真人授权改派' }

    expect(() => f.engine.reassignStep(taskId, current.revision, {
      ...change, releaseRequestedAgent: true, requestedAgentId: 'native',
    })).toThrow('点名新的执行器与解除点名需要分别处理')
    await f.engine.reassignStep(taskId, current.revision, { ...change, releaseRequestedAgent: true })

    const result = await schedulePass(f.engine, taskId)
    const released = instance(result, 'report')
    expect(released.spec.routing).toBeUndefined()
    expect(released.attempts[0]?.dispatch).toMatchObject({ step: { executor: native }, selectionReason: '符合步骤能力与执行条件' })
    expect(result.steps.find(step => step.id === change.stepId)?.spec.routing?.requestedAgentId).toBe('codex')
    expect(f.routeCandidates).not.toHaveBeenCalled()
  })
})

describe('formal coverage and fixed source references', () => {
  const source = { stepId: 'attachments', key: 'table' }
  const subject = { stepId: 'report', key: 'table' }
  const requirements = [{ id: 'attachment-range', subject, scope: '核对全部必查附件的实际正文范围', evidence: [source] }]
  const steps = [
    spec('attachments', { outputs: [producerOutput] }),
    spec('report', { outputs: [producerOutput], dependencies: ['attachments'], inputs: [source] }),
    spec('review', { dependencies: ['report', 'attachments'], review: [subject], inputs: [source] }),
  ]
  const delivery = { mode: 'formal' as const, outputs: [subject], coverage: requirements }

  it('rejects a newly scripted raw material path after intake recorded the directory unavailable', async () => {
    const f = fixture()
    const reference = '/outside/历史运行产物'
    await f.create(false, [{ id: 'audit', name: '历史产物', source: 'path', reference, status: 'unavailable' }])
    await expect(f.save({ reason: 'reuse failed intake', steps: [spec('report', {
      instructions: `请读取 ${reference}/audit.json`,
    })] })).rejects.toThrow('原材料不可用')
    await expect(f.save({ reason: '重新取得受权来源', steps })).resolves.toMatchObject({ plan: { revision: 1 } })
  })

  it('requires the review to receive both subject and evidence as registered inputs', async () => {
    const f = fixture()
    await f.create()
    await expect(f.save({ reason: 'formal review without evidence input', delivery,
      steps: [...steps.slice(0, 2), { ...steps[2]!, inputs: [] }] })).rejects.toThrow('缺少同时引用该交付产物及所需证据')
  })

  it.each(['no findings', 'changed version', 'remaining gap'])('prevents formal approval with %s', async (scenario) => {
    const f = fixture()
    await f.create()
    await f.save({ reason: 'formal needs actual attachment coverage', steps, delivery })
    f.start.mockImplementation(async (dispatch) => {
      const result = succeeded(dispatch)
      if (dispatch.step.id !== 'review' || result.state !== 'succeeded' || !result.review) return result
      const valid = dispatch.artifacts[0]!.versionId
      if (scenario !== 'no findings') result.review.coverage = [{
        id: 'attachment-range', findings: [{ locator: '来源台账 A2:E486', versionId: scenario === 'changed version' ? 'a'.repeat(64) : valid }],
        gaps: scenario === 'remaining gap' ? ['扫描件 A431 正文未读'] : [],
      }]
      return result
    })
    await schedulePass(f.engine, taskId)
    await schedulePass(f.engine, taskId)
    const task = await schedulePass(f.engine, taskId)
    expect(instance(task, 'review').attempts.at(-1)).toMatchObject({ state: 'failed', reason: expect.stringContaining('覆盖要求 attachment-range') })
    await expect(f.engine.deliver(taskId, task.revision)).rejects.toThrow('尚未验证当前产物')
    expect(f.presenter.present).not.toHaveBeenCalled()
  })

  it('publishes the reviewed version with fixed coverage evidence and invalidates only the review on a scope change', async () => {
    const f = fixture()
    await f.create()
    await f.save({ reason: 'formal needs actual attachment coverage', steps, delivery })
    f.start.mockImplementation(async (dispatch) => {
      const result = succeeded(dispatch)
      if (dispatch.step.id === 'review' && result.state === 'succeeded') {
        result.review = { verdict: 'pass', coverage: [{ id: 'attachment-range',
          findings: [{ locator: '来源台账 A2:E486、差集 G2:G2', versionId: dispatch.artifacts[0]!.versionId }] }] }
      }
      return result
    })
    await schedulePass(f.engine, taskId)
    await schedulePass(f.engine, taskId)
    const checked = await schedulePass(f.engine, taskId)
    const attempt = instance(checked, 'review').attempts.at(-1)!
    const evidence = attempt.dispatch.artifacts[0]!
    f.files.set(evidence.location, 'changed after review')
    await expect(f.engine.deliver(taskId, checked.revision)).rejects.toThrow('复核覆盖证据')
    f.files.set(evidence.location, 'expected content')
    const done = await f.engine.deliver(taskId, checked.revision)
    expect(done.receipts[0]).toMatchObject({ status: 'presented', reviews: [attempt.review] })

    const same = await f.save({ reason: '保留现有验收要求', steps, delivery: { mode: 'formal', outputs: [subject] } })
    expect(same.revision).toBe(done.revision)
    const update = await f.save({ reason: '覆盖新增来源', steps, delivery: { ...delivery,
      coverage: [{ ...requirements[0]!, scope: '增加全部必查扫描页的正文范围' }] } })
    expect(instance(update, 'report')).toEqual(instance(checked, 'report'))
    expect(instance(update, 'review').id).not.toBe(instance(checked, 'review').id)
    await expect(f.engine.deliver(taskId, update.revision)).rejects.toThrow('尚未验证当前产物')
  })
})

describe('working versions and priority', () => {
  const output = { stepId: 'formal-sheet', key: 'table' }
  const batchOutput = { key: 'batch', kind: 'text' } as const
  const makeBatch = (eventId: string, covered: string[], output = batchOutput.key as string) => ({
    eventId, baseWorkVersionId: null, output: { key: output, text: covered.join('\n') },
    covered, evidence: covered.map((row) => `source SKU rows/${row}`), pending: ['attachments pending'],
  })

  it.each(['claimed', 'running'])('rechecks a new checkpoint requirement for an already %s Bridge producer', async (state) => {
    const f = fixture()
    const producer = spec('producer', { executor: { kind: 'bridge', agentId: 'bridge-test' }, outputs: [batchOutput] })
    const preview = spec('preview', { checkpointInputs: [{ stepId: 'producer', key: 'batch' }] })
    const waiting = deferred<void>()
    const availability = deferred<{ available: boolean }>()
    if (state === 'claimed') {
      f.available.mockResolvedValueOnce({ available: true }).mockImplementationOnce(() => {
        waiting.resolve()
        return availability.promise
      })
    }
    f.start.mockImplementation(async (dispatch) => {
      const run = actual(dispatch)
      f.originalRuns.set(dispatch.identity.attemptId, run)
      return { state: 'running', actual: run }
    })
    await f.create()
    await f.save({ reason: '最初只需要终态结果', steps: [producer] })
    const sending = schedulePass(f.engine, taskId)
    if (state === 'claimed') await waiting.promise
    else await sending
    try { await f.save({ reason: '后来需要先看一批', steps: [producer, preview] }) }
    finally { availability.resolve({ available: true }) }
    const initial = await sending
    expect(instance(initial, 'producer').attempts[0]?.dispatch.requiresCheckpoints).toBe(false)
    const retried = await schedulePass(f.engine, taskId)
    const original = instance(retried, 'producer').attempts[0]
    const consumer = instance(retried, 'preview')
    if (state === 'claimed') {
      expect(original).toMatchObject({ state: 'not-started', reason: expect.stringContaining('重新校验增量能力') })
      expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requiresCheckpoints: true }), expect.any(Function))
      expect(stepStatus(retried, consumer)).toBe('waiting')
    } else {
      expect(original?.state).toBe('running')
      expect(f.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requiresCheckpoints: false }), expect.any(Function))
      expect(stepReason(retried, consumer)).toContain('原 Bridge 派工未确认增量能力')
    }
  })

  it('opens the first fixed working version while upstream runs and processes a cumulative second batch', async () => {
    const f = fixture()
    f.start.mockImplementation(async dispatch => {
      if (dispatch.step.id === 'producer') {
        const run = actual(dispatch)
        f.originalRuns.set(dispatch.identity.attemptId, run)
        return { state: 'running', actual: run }
      }
      if (dispatch.step.id === 'preview-sheet') return {
        state: 'succeeded', actual: actual(dispatch),
        outputs: [{ key: 'table', text: f.files.get(dispatch.artifacts[0]!.location) }],
      }
      return succeeded(dispatch)
    })
    await f.create()
    await f.save({
      reason: 'publish a first batch while formal work waits',
      steps: [
        spec('producer', { outputs: [batchOutput] }),
        spec('preview-sheet', {
          checkpointInputs: [{ stepId: 'producer', key: 'batch', covered: ['B: R02'] }],
          outputs: [producerOutput], workFor: output,
        }),
        spec('formal-sheet', { dependencies: ['producer'], inputs: [{ stepId: 'producer', key: 'batch' }], outputs: [producerOutput] }),
        spec('review', { dependencies: ['formal-sheet'], review: [output] }),
      ],
      delivery: { mode: 'formal', outputs: [output] },
    })
    let task = await schedulePass(f.engine, taskId)
    const producer = instance(task, 'producer').attempts[0]!.dispatch
    expect(stepStatus(task, instance(task, 'producer'))).toBe('running')
    expect(stepStatus(task, instance(task, 'preview-sheet'))).toBe('waiting')
    expect(currentWorkVersions(task)).toEqual([])

    const first = await f.engine.reportCheckpoint(producer.identity, makeBatch('first', ['B: R02']))
    expect(stepStatus(first, instance(first, 'preview-sheet'))).toBe('ready')
    expect(stepStatus(first, instance(first, 'formal-sheet'))).toBe('waiting')
    const restarted = f.newEngine()
    task = await schedulePass(restarted, taskId)
    const [v1] = currentWorkVersions(task)
    expect(v1).toMatchObject({
      deliverable: output, covered: ['B: R02'], pending: ['attachments pending'],
      evidence: ['source SKU rows/B: R02'], disposition: 'published',
    })
    expect(f.files.get(v1!.artifact.location)).toBe('B: R02')
    expect(stepStatus(task, instance(task, 'producer'))).toBe('running')
    await expect(restarted.deliver(taskId, task.revision)).rejects.toThrow(/当前候选缺少/)

    await restarted.reportCheckpoint(producer.identity, makeBatch('second', ['B: R02', 'C: R03']))
    task = await schedulePass(restarted, taskId)
    const [v2] = currentWorkVersions(task)
    expect(v2).toMatchObject({ baseWorkVersionId: v1!.id, covered: ['B: R02', 'C: R03'] })
    expect(v2!.id).not.toBe(v1!.id)
    expect(f.files.get(v1!.artifact.location)).toBe('B: R02')
    expect(f.files.get(v2!.artifact.location)).toBe('B: R02\nC: R03')
    expect(instance(task, 'preview-sheet').attempts).toHaveLength(2)

    await restarted.report(producer.identity, succeeded(producer))
    await schedulePass(restarted, taskId)
    task = await schedulePass(restarted, taskId)
    const delivered = await restarted.deliver(taskId, task.revision)
    const receipt = delivered.receipts[0]!
    expect(receipt.status).toBe('presented')
    expect(receipt.artifacts[0]!.versionId).not.toBe(v2!.artifact.versionId)
    expect(receipt.reviews[0]!.inspected).toEqual(receipt.artifacts)
  })

  it('replays identical checkpoints across engine instances and keeps a competing version as a candidate', async () => {
    const f = fixture()
    f.start.mockImplementation(async dispatch => ({ state: 'running', actual: actual(dispatch) }))
    await f.create()
    await f.save({
      reason: 'draft previews', steps: [spec('formal-sheet', { outputs: [producerOutput] })],
      delivery: { mode: 'draft', outputs: [output] },
    })
    const running = await schedulePass(f.engine, taskId)
    const { identity } = instance(running, 'formal-sheet').attempts[0]!.dispatch
    const first = makeBatch('batch-one', ['B: R02'], 'table')
    const other = makeBatch('batch-other', ['C: R03'], 'table')
    const restarted = f.newEngine()
    await Promise.all([f.engine.reportCheckpoint(identity, first), restarted.reportCheckpoint(identity, other)])
    let task = await restarted.get(taskId)
    const previous = currentWorkVersions(task)[0]!
    expect(task.workVersions?.map((version) => version.disposition).sort()).toEqual(['candidate', 'published'])
    expect(await restarted.reportCheckpoint(identity, first)).toEqual(task)
    await expect(restarted.reportCheckpoint(identity, { ...first, output: { ...first.output, text: 'conflicting bytes' } }))
      .rejects.toMatchObject({ code: 'conflict' })
    const afterConflict = await restarted.get(taskId)
    expect(afterConflict.workVersions?.find((version) => version.eventId === first.eventId)?.conflictingFingerprints)
      .toHaveLength(1)
    expect(currentWorkVersions(afterConflict)[0]?.id).toBe(previous.id)
    const usable = makeBatch('next', [...previous.covered, 'D: R04'], 'table')
    task = await restarted.reportCheckpoint(identity, { ...usable, baseWorkVersionId: previous.id })
    expect(currentWorkVersions(task)[0]).toMatchObject({ baseWorkVersionId: previous.id, eventId: 'next' })
  })

  it('keeps late checkpoints for the original attempt without promoting them', async () => {
    const f = fixture()
    f.start.mockImplementation(async dispatch => ({ state: 'running', actual: actual(dispatch) }))
    await f.create()
    await f.save({
      reason: 'draft previews', steps: [spec('formal-sheet', { outputs: [producerOutput] })],
      delivery: { mode: 'draft', outputs: [output] },
    })
    const running = await schedulePass(f.engine, taskId)
    const dispatch = instance(running, 'formal-sheet').attempts[0]!.dispatch
    const first = await f.engine.reportCheckpoint(dispatch.identity, makeBatch('before', ['B: R02'], 'table'))
    const [previous] = currentWorkVersions(first)
    await f.engine.report(dispatch.identity, { state: 'failed', actual: actual(dispatch), reason: 'source timed out' })
    const late = makeBatch('late', ['B: R02', 'C: R03'], 'table')
    const current = await f.engine.reportCheckpoint(dispatch.identity, { ...late, baseWorkVersionId: previous!.id })
    expect(current.workVersions?.at(-1)).toMatchObject({ disposition: 'candidate', checkpointAvailable: false, eventId: 'late' })
    expect(currentWorkVersions(current)).toEqual([previous])
  })

  it('queues the prerequisite of the new priority first and ignores replay of a superseded request', async () => {
    const f = fixture()
    await f.create()
    const standard = { stepId: 'standard', key: 'table' }
    const original = await f.save({
      reason: 'independent deliverables',
      steps: [spec('standard', { outputs: [producerOutput] }), spec('priority-source'),
        spec('formal-sheet', { dependencies: ['priority-source'], outputs: [producerOutput] })],
      delivery: { mode: 'draft', outputs: [standard, output] },
    })
    const prior = await f.engine.setPriority(taskId, original.revision, standard, 'message-first')
    const current = await f.engine.setPriority(taskId, prior.revision, output, 'message-second')
    const afterReplay = await f.newEngine().setPriority(taskId, original.revision, standard, 'message-first')
    expect(afterReplay).toEqual(current)
    const restarted = f.newEngine()
    await schedulePass(restarted, taskId)
    expect(f.available.mock.calls[0]?.[0].step.id).toBe('priority-source')
    expect(new Set(f.start.mock.calls.map(([dispatch]) => dispatch.step.id))).toEqual(new Set(['priority-source', 'standard']))
    await schedulePass(restarted, taskId)
    expect(f.start).toHaveBeenCalledTimes(3)
    expect(f.start.mock.lastCall?.[0].step.id).toBe('formal-sheet')
  })

  it('updates the same workbook for a new focus and keeps a late old-focus result out of the current version', async () => {
    const f = fixture()
    const started = new Map<string, Dispatch>()
    let renderCount = 0
    f.start.mockImplementation(async dispatch => {
      started.set(dispatch.step.id, dispatch)
      if (['prices', 'slow-C'].includes(dispatch.step.id) || (dispatch.step.id === 'preview' && ++renderCount === 2)) {
        const run = actual(dispatch)
        f.originalRuns.set(dispatch.identity.attemptId, run)
        return { state: 'running', actual: run }
      }
      if (dispatch.step.id === 'preview') return {
        state: 'succeeded', actual: actual(dispatch),
        outputs: [{ key: 'table', text: f.files.get(dispatch.artifacts[0]!.location) }],
      }
      return succeeded(dispatch)
    })
    await f.create()
    await f.save({
      reason: 'one workbook includes price gaps and the slower parameter audit',
      steps: [
        spec('slow-C'), spec('prices', { outputs: [batchOutput] }), spec('unrelated'),
        spec('preview', { checkpointInputs: [{ stepId: 'prices', key: 'batch' }], outputs: [producerOutput], workFor: output }),
        spec('formal-sheet', { dependencies: ['prices', 'slow-C'], outputs: [producerOutput] }),
      ],
      delivery: { mode: 'formal', outputs: [output] },
    })
    await schedulePass(f.engine, taskId)
    const prices = started.get('prices')!
    await f.engine.reportCheckpoint(prices.identity, makeBatch('prices-B', ['B: R02']))
    const first = await schedulePass(f.engine, taskId)
    expect(currentWorkVersions(first)[0]?.covered).toEqual(['B: R02'])

    await f.engine.reportCheckpoint(prices.identity, makeBatch('prices-before-meeting', ['B: R02', 'E: R05']))
    const rendering = await schedulePass(f.engine, taskId)
    const old = started.get('preview')!
    expect(stepStatus(rendering, instance(rendering, 'preview'))).toBe('running')
    await expect(f.engine.setPriority(taskId, rendering.revision, output, 'bad-focus', { focusStepIds: ['unrelated'] }))
      .rejects.toThrow(/不在该交付项/)
    const focus = { focusStepIds: ['prices'], focusText: '会议先看缺价' }
    const prioritized = await f.engine.setPriority(taskId, rendering.revision, output, 'meeting-focus', focus)
    expect(prioritized.priority).toMatchObject({ deliverable: output, ...focus })
    const oldResult = await f.engine.report(old.identity, succeeded(old))
    expect(oldResult.workVersions?.at(-1)).toMatchObject({ disposition: 'candidate', reason: expect.stringContaining('已变化') })
    expect(currentWorkVersions(oldResult)[0]?.covered).toEqual(['B: R02'])

    await f.engine.reportCheckpoint(prices.identity, makeBatch('prices-BF', ['B: R02', 'F: R06']))
    const latest = await schedulePass(f.engine, taskId)
    const [working] = currentWorkVersions(latest)
    expect(started.get('preview')?.workFocus).toEqual(focus)
    expect(working?.covered).toEqual(['B: R02', 'F: R06'])
    expect(f.files.get(working!.artifact.location)).toBe('B: R02\nF: R06')
    expect(stepStatus(latest, instance(latest, 'slow-C'))).toBe('running')
    expect(stepStatus(latest, instance(latest, 'formal-sheet'))).toBe('waiting')
    expect(latest.plan?.delivery?.outputs).toEqual([output])
  })

  it.each(['formal-sheet', 'review'])('blocks new formal delivery if %s has no matching configuration evidence', async (unverified) => {
    const f = fixture()
    const executor = { kind: 'dsh', provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' } as const
    f.start.mockImplementation(async dispatch => {
      const result = succeeded(dispatch)
      if (result.state === 'succeeded' && dispatch.step.id === unverified) {
        result.actual = unverified === 'review'
          ? { ...result.actual, reasoningEffort: 'low' }
          : { ...result.actual, configEvidence: undefined }
      }
      return result
    })
    await f.create()
    await f.save({
      reason: 'a formal delivery needs actual model evidence',
      steps: [
        spec('formal-sheet', { executor, outputs: [producerOutput] }),
        spec('review', { executor, dependencies: ['formal-sheet'], review: [output] }),
      ],
      delivery: { mode: 'formal', outputs: [output] },
    })
    await schedulePass(f.engine, taskId)
    const reviewed = await schedulePass(f.engine, taskId)
    expect(instance(reviewed, 'review').attempts[0]?.review?.verdict).toBe('pass')
    await expect(f.engine.deliver(taskId, reviewed.revision)).rejects.toThrow('缺少匹配的实际模型和推理强度凭证')
    expect((await f.engine.get(taskId)).receipts).toEqual([])
    expect(f.presenter.present).not.toHaveBeenCalled()
  })
})

function desktopScheduler(engine: OfficeEngine) {
  const followup = vi.fn()
  const agent = { id: 'original-chat', status: 'idle', followup, session: { snapshotEvents: () => [] } } as unknown as Agent
  const host: OfficeHost = Reflect.construct(OfficeHost, [
    { agents: { get: () => agent }, logger: { warn: vi.fn() } },
    { session: async () => ({ jid: taskId }), load: () => engine.get(taskId), close: vi.fn() },
  ])
  Object.assign(host, { engine })
  return { host, agent, followup }
}

it('retains recovered execution errors beside the real run after restart', async () => {
  const f = fixture()
  const troubleshooting = [{ error: '字段为对象，首次解析失败', recovery: '按实际字段结构重新读取',
    impact: '在原在售快照内复算 4 条，停售记录已排除' }]
  f.start.mockImplementation(async dispatch => ({ state: 'succeeded', actual: actual(dispatch), troubleshooting }))
  await f.create()
  await f.save({ reason: '核对来源', steps: [spec('source')] })
  await schedulePass(f.engine, taskId)
  const attempt = projectTask(await f.newEngine().get(taskId)).steps[0]!.attempts[0]!
  expect(attempt).toMatchObject({ state: 'succeeded', runId: expect.any(String), troubleshooting })
})

describe('reassigning a failed summary', () => {
  const executor = { kind: 'dsh', provider: 'test', model: 'worker', reasoningEffort: 'high' } as const
  const upstreamKeys = Array.from({ length: 13 }, (_, i) => 'data' + i)
  const sources = upstreamKeys.map(key => ({ stepId: 'fam-main', key }))
  const report = { stepId: 'report', key: 'table' }
  async function beforeReassignment() {
    const f = fixture()
    await f.create()
    await f.save({ reason: '初版', steps: [
      spec('fam-main', { outputs: upstreamKeys.map(key => ({ key, kind: 'text' })) }),
      spec('report', { dependencies: ['fam-main'], inputs: sources, outputs: [producerOutput] }),
      spec('review', { dependencies: ['report'], review: [report] }),
    ], delivery: { mode: 'formal', outputs: [report] } })
    f.start.mockImplementation(async d => d.step.id === 'report' ? { state: 'running', actual: actual(d) } : succeeded(d))
    await schedulePass(f.engine, taskId)
    await schedulePass(f.engine, taskId)
    const task = await f.engine.get(taskId)
    const attempt = instance(task, 'report').attempts[0]!
    const command = { stepId: 'report', attemptId: attempt.dispatch.identity.attemptId, executor, reason: '超时后只改汇总' }
    return { f, task, attempt, command }
  }
  it('reuses 13 pinned inputs, preserves the formal scope and replays once across an unrelated revision', async () => {
    const { f, task, attempt, command } = await beforeReassignment()
    await expect(f.engine.reassignStep(taskId, task.revision, command)).rejects.toMatchObject({ code: 'blocked' })
    const failed = await f.engine.report(attempt.dispatch.identity, { state: 'failed', actual: attempt.actual!, reason: 'timeout' })
    const upstream = instance(failed, 'fam-main')
    await f.engine.receiveMaterials(taskId, failed.revision, [{ id: 'other', name: '另一分支材料', source: 'path',
      reference: 'other.txt', status: 'mentioned' }], '无关状态更新')
    const [first, replay] = await Promise.all([1, 2].map(() => f.engine.reassignStep(taskId, failed.revision, command)))
    expect(first!.revision).toBe(replay!.revision)
    expect(first!.plan?.delivery).toEqual(failed.plan?.delivery)
    expect(instance(first!, 'fam-main')).toEqual(upstream)
    expect(instance(first!, 'report').spec.inputs?.map(ref => ref.versionId))
      .toEqual(attempt.dispatch.artifacts.map(item => item.versionId))
    f.start.mockImplementation(async d => succeeded(d))
    await schedulePass(f.engine, taskId)
    const finished = await schedulePass(f.engine, taskId)
    const retried = instance(finished, 'report').attempts.at(-1)!
    expect(retried.dispatch.artifacts).toEqual(attempt.dispatch.artifacts)
    expect(instance(finished, 'review').attempts.at(-1)?.dispatch.reviewArtifacts).toEqual(retried.artifacts)
    expect(f.start.mock.calls.filter(([d]) => d.step.id === 'fam-main')).toHaveLength(1)
    expect(f.start.mock.calls.filter(([d]) => d.step.id === 'report')).toHaveLength(2)
    expect(await f.engine.reassignStep(taskId, failed.revision, command)).toEqual(finished)
    await expect(f.engine.reassignStep(taskId, failed.revision, { ...command, executor: { ...executor, model: 'other' } }))
      .rejects.toMatchObject({ code: 'conflict' })
  })
  it('blocks reassignment when any pinned input no longer matches its registered bytes', async () => {
    const { f, attempt, command } = await beforeReassignment()
    const failed = await f.engine.report(attempt.dispatch.identity, { state: 'failed', actual: attempt.actual!, reason: 'timeout' })
    f.files.set(attempt.dispatch.artifacts[0]!.location, 'changed')
    await expect(f.engine.reassignStep(taskId, failed.revision, command)).rejects.toMatchObject({ code: 'blocked' })
    expect((await f.engine.get(taskId)).revision).toBe(failed.revision)
  })

  it('reassigns an unclaimed ready step using its thirteen current inputs and preserves formal scope', async () => {
    const f = fixture()
    await f.create()
    await f.save({ reason: '初版', steps: [
      spec('fam-main', { outputs: upstreamKeys.map(key => ({ key, kind: 'text' })) }),
      spec('report', { dependencies: ['fam-main'], inputs: sources, outputs: [producerOutput] }),
      spec('review', { dependencies: ['report'], review: [report] }),
    ], delivery: { mode: 'formal', outputs: [report] } })
    const original = await schedulePass(f.engine, taskId)
    const upstream = instance(original, 'fam-main')
    expect(instance(original, 'report').attempts).toHaveLength(0)
    const command = { stepId: 'report', executor, reason: '只改未领取的汇总' }
    const changed = await f.engine.reassignStep(taskId, original.revision, command)
    expect(await f.engine.reassignStep(taskId, original.revision, command)).toEqual(changed)
    expect(changed.plan?.delivery).toEqual(original.plan?.delivery)
    expect(instance(changed, 'fam-main')).toEqual(upstream)
    expect(instance(changed, 'report').spec.inputs?.map(ref => ref.versionId))
      .toEqual(upstream.attempts[0]!.artifacts.map(artifact => artifact.versionId))
    await schedulePass(f.engine, taskId)
    expect(f.start.mock.calls.map(([d]) => [d.step.id, d.step.executor.model])).toEqual([
      ['fam-main', undefined], ['report', executor.model],
    ])
  })

  it('withdraws a claimed attempt without submitting it when a targeted reassignment wins the race', async () => {
    const f = fixture()
    const preparing = deferred<void>()
    const availability = deferred<{ available: boolean }>()
    f.available.mockResolvedValueOnce({ available: true }).mockImplementationOnce(() => {
      preparing.resolve()
      return availability.promise
    })
    await f.create()
    await f.save({ reason: '最初入口', steps: [spec('report')] })
    const first = schedulePass(f.engine, taskId)
    await preparing.promise
    const task = await f.engine.get(taskId)
    const attempt = instance(task, 'report').attempts[0]!
    expect(projectTask(task).steps[0]?.attempts[0]).toMatchObject({ state: 'claimed', runId: undefined, claimedAt: expect.any(String) })
    const reportStep = instance(task, 'report')
    try {
      await f.engine.reassignStep(taskId, task.revision, {
        stepId: reportStep.id, attemptId: attempt.dispatch.identity.attemptId, executor, reason: '认领尚未提交',
      })
    } finally { availability.resolve({ available: true }) }
    await first
    const reissued = await schedulePass(f.engine, taskId)
    expect(reissued.steps.find(step => step.id === reportStep.id)?.attempts[0]?.state).toBe('not-started')
    expect(instance(reissued, 'report').attempts[0]?.dispatch.step.executor).toEqual(executor)
    expect(f.start).toHaveBeenCalledOnce()
  })

  it.each(['route', 'material scope', 'instructions'])('keeps the physical checkpoint and revalidates its source after a change to %s', async (change) => {
    const f = fixture()
    const source: OfficeMaterial = { id: 'sku', name: '在售视图', source: 'project',
      reference: '行 B:F', version: 'v1', location: '/isolated/v1', status: 'available' }
    const target = { stepId: 'report', key: 'table' }
    const steps = [
      spec('batch', { materials: [source.id], outputs: [{ key: 'rows', kind: 'text' }] }),
      spec('preview', { checkpointInputs: [{ stepId: 'batch', key: 'rows', covered: ['B'] }],
        outputs: [producerOutput], workFor: target }),
      spec('report', { outputs: [producerOutput], dependencies: ['batch'] }),
    ]
    await f.create(false, [source])
    await f.save({ reason: '第一批先做工作版', steps, delivery: { mode: 'draft', outputs: [target] } })
    f.start.mockImplementation(async (dispatch) => dispatch.step.id === 'batch'
      ? { state: 'running', actual: actual(dispatch) }
      : dispatch.step.id === 'preview' && dispatch.step.executor.model !== executor.model
        ? { state: 'failed', actual: actual(dispatch), reason: 'timeout' }
        : succeeded(dispatch))
    const started = await schedulePass(f.engine, taskId)
    const first = instance(started, 'batch').attempts[0]!
    await f.engine.reportCheckpoint(first.dispatch.identity, {
      eventId: 'B-rows', baseWorkVersionId: null, output: { key: 'rows', text: 'B' },
      covered: ['B'], evidence: ['在售视图 R02'],
    })
    const reportFailed = await schedulePass(f.engine, taskId)
    const preview = instance(reportFailed, 'preview').attempts[0]!
    const pinned = preview.dispatch.artifacts[0]!
    await f.engine.reassignStep(taskId, reportFailed.revision, {
      stepId: 'preview', attemptId: preview.dispatch.identity.attemptId, executor, reason: '沿用旧的第一批固定文件',
    })
    const failed = await f.engine.report(first.dispatch.identity, { state: 'failed', actual: first.actual!, reason: 'timeout' })
    if (change === 'material scope') {
      await f.engine.receiveMaterials(taskId, failed.revision, [{ ...source, reference: '行 B:G' }], '补入先前未挂的行')
    } else if (change === 'instructions') {
      const current = coordinatorPlan(failed)!
      await f.save({ reason: '改变源步骤范围', delivery: failed.plan?.delivery,
        steps: current.steps.map((step) => step.id === 'batch' ? { ...step, instructions: '只核附件' } : step) })
    } else {
      await f.engine.reassignStep(taskId, failed.revision, {
        stepId: 'batch', attemptId: first.dispatch.identity.attemptId,
        executor: { ...executor, model: 'another-worker' }, reason: '继续后续批次',
      })
    }
    const result = await schedulePass(f.newEngine(), taskId)
    const sourceNow = instance(result, 'batch')
    expect(sourceNow.id).not.toBe(pinned.stepId)
    expect(sourceNow.attempts[0]?.state).toBe('running')
    const currentPreview = instance(result, 'preview')
    expect(currentPreview.spec.checkpointInputs?.[0]?.versionId).toEqual(pinned.versionId)
    if (change === 'route') {
      expect(sourceNow.attempts[0]?.dispatch.resumeCheckpoints).toEqual([expect.objectContaining({ artifact: pinned, covered: ['B'] })])
      expect(currentPreview.attempts[0]?.dispatch.artifacts).toEqual([pinned])
      expect(currentWorkVersions(result)[0]?.covered).toEqual(['B'])
    } else {
      expect(sourceNow.attempts[0]?.dispatch.resumeCheckpoints).toBeUndefined()
      expect(currentPreview.attempts).toEqual([])
      expect(stepStatus(result, currentPreview)).toBe('waiting')
    }
  })
})

describe('office task scheduling', () => {
  it('records actual acceptance while execution is queued and preserves running if acceptance arrives late', async () => {
    const f = fixture()
    const acceptedAt = '2026-12-03T07:12:00.000Z'
    f.start.mockImplementation(async dispatch => ({ state: 'accepted', actual: actual(dispatch), acceptedAt, reason: '执行端排队' }))
    await f.create()
    await f.save({ reason: 'accepted does not mean running', steps: [spec('worker')] })
    const queued = await schedulePass(f.engine, taskId)
    const step = instance(queued, 'worker')
    const accepted = step.attempts[0]!
    expect(stepStatus(queued, step)).toBe('accepted')
    expect(accepted).toMatchObject({ acceptedAt, reason: '执行端排队', actual: { runId: expect.any(String), acceptedAt } })
    expect(accepted.actual?.startedAt).toBeUndefined()
    const original = { ...accepted.actual!, startedAt: '2026-12-03T07:12:01.000Z' }
    f.inspect.mockResolvedValueOnce({ state: 'running', actual: original })
    const running = await schedulePass(f.newEngine(), taskId, { launch: false })
    expect(stepStatus(running, instance(running, 'worker'))).toBe('running')
    const late = await f.engine.report(accepted.dispatch.identity, {
      state: 'accepted', actual: { ...original, startedAt: undefined }, reason: '迟到受理回执',
    })
    expect(stepStatus(late, instance(late, 'worker'))).toBe('running')
    expect(instance(late, 'worker').attempts[0]?.actual).toEqual(original)
    expect(f.start).toHaveBeenCalledTimes(1)
  })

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
      await host.restore(agent)
      const get = vi.spyOn(f.engine, 'get').mockImplementationOnce(() => reply.promise)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(get).toHaveBeenCalledTimes(1)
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

  it('keeps progressing current steps while an archived inspection and an unrelated launch acknowledgement remain pending', async () => {
    vi.useFakeTimers()
    const f = fixture()
    const { host, agent } = desktopScheduler(f.engine)
    const historical = deferred<RunObservation>()
    const acknowledgement = deferred<RunObservation>()
    try {
      await f.create()
      await f.save({ reason: '旧计划', steps: [spec('historical', { executor: { kind: 'bridge', agentId: 'local' } })] })
      f.start.mockImplementation(async d => d.step.id === 'historical' ? { state: 'running', actual: actual(d) }
        : d.step.id === 'slow' ? acknowledgement.promise : succeeded(d))
      const old = await schedulePass(f.engine, taskId)
      const oldRun = instance(old, 'historical').attempts[0]!.actual!
      f.inspect.mockImplementation(async d => d.step.id === 'historical' ? historical.promise : { state: 'unknown' })
      await f.save({ reason: '独立工作可推进', steps: [spec('slow'), spec('ready', { outputs: [producerOutput] }),
        spec('dependent', { dependencies: ['ready'], inputs: [{ stepId: 'ready', key: 'table' }] })] })
      await host.restore(agent)
      await vi.advanceTimersByTimeAsync(10_000)
      const progressing = await f.engine.get(taskId)
      expect(instance(progressing, 'dependent').attempts[0]?.state).toBe('succeeded')
      const slow = projectTask(progressing).steps.find(step => step.id === 'slow')!
      expect(slow.state).toBe('submitting')
      expect(slow.attempts[0]).toMatchObject({ runId: undefined, claimedAt: expect.any(String), submittedAt: expect.any(String) })
      expect(f.inspect).toHaveBeenCalledOnce()
      expect(f.start.mock.calls.map(([d]) => d.step.id).sort()).toEqual(['dependent', 'historical', 'ready', 'slow'])
      const unresolved = instance(progressing, 'slow').attempts[0]!
      await expect(f.engine.reassignStep(taskId, progressing.revision, {
        stepId: 'slow', attemptId: unresolved.dispatch.identity.attemptId,
        executor: { kind: 'dsh', provider: 'fixture', model: 'replacement', reasoningEffort: 'high' }, reason: '回执未到',
      })).rejects.toMatchObject({ code: 'blocked' })
      historical.resolve({ state: 'failed', actual: oldRun, reason: '原执行端超时' })
      acknowledgement.resolve({ state: 'unknown', reason: '请求回执丢失' })
      f.inspect.mockImplementation(async d => ({ state: 'running', actual: actual(d) }))
      await vi.advanceTimersByTimeAsync(2_000)
      const recovered = await f.engine.get(taskId)
      expect(recovered.steps.find(step => step.id === 'historical')?.attempts[0]).toMatchObject({ state: 'failed', actual: oldRun })
      expect(instance(recovered, 'slow').attempts[0]).toMatchObject({ state: 'running', actual: actual(unresolved.dispatch) })
      expect(f.start).toHaveBeenCalledTimes(4)
    } finally {
      historical.resolve({ state: 'unknown' })
      acknowledgement.resolve({ state: 'unknown' })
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
    await schedulePass(f.engine, taskId)
    expect(f.start).not.toHaveBeenCalled()
    await f.control('continue')
    const first = schedulePass(f.engine, taskId)
    const second = schedulePass(f.newEngine(), taskId)
    await bothStarted.promise
    expect(f.start.mock.calls.map(([dispatch]) => dispatch.step.id).sort()).toEqual(['extract', 'prior'])
    returnResult.resolve()
    await Promise.all([first, second])
    const ready = await f.engine.get(taskId)
    expect(stepStatus(ready, instance(ready, 'compose'))).toBe('ready')
    const completed = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
    const before = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
    expect(f.start).toHaveBeenCalledTimes(3)
    await f.control('continue')
    const rerun = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
    const completed = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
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
    const unknown = await schedulePass(f.engine, taskId)
    expect(stepStatus(unknown, instance(unknown, 'local'))).toBe('blocked')
    expect(stepStatus(unknown, instance(unknown, 'other'))).toBe('completed')
    const restart = f.newEngine()
    const recovered = await schedulePass(restart, taskId, { launch: false })
    expect(instance(recovered, 'local').attempts[0]?.actual?.runId).toBe('local-1')
    const launch = instance(recovered, 'local').attempts[0]!
    await restart.report(launch.dispatch.identity, { state: 'unknown', reason: 'connection down' })
    const recoveredAgain = await schedulePass(restart, taskId, { launch: false })
    expect(stepStatus(recoveredAgain, instance(recoveredAgain, 'local'))).toBe('running')
    await schedulePass(restart, taskId)
    expect(f.start).toHaveBeenCalledTimes(2)
    f.cancel.mockImplementation(async (_dispatch, run) => ({ state: 'running', actual: run }))
    const stopped = await restart.control(taskId, recoveredAgain.revision, 'stop')
    expect(stopped.phase).toBe('stopped')
    expect(instance(stopped, 'local').attempts[0]?.state).toBe('running')
    const ended = await restart.report(launch.dispatch.identity, { state: 'cancelled', actual: launch.actual! })
    expect(instance(ended, 'local').attempts[0]?.state).toBe('cancelled')
    await expect(restart.control(taskId, ended.revision, 'continue')).rejects.toMatchObject({ code: 'stopped' })
  })

  it('records actual acceptance before the executor finishes checking launch status', async () => {
    const f = fixture()
    const accepted = deferred<void>()
    const inspect = deferred<void>()
    f.start.mockImplementation(async (dispatch, acknowledge) => {
      const { provider, runId, agentId } = actual(dispatch)
      await acknowledge!({ state: 'accepted', actual: { provider, runId, agentId } })
      accepted.resolve()
      await inspect.promise
      return { state: 'running', actual: actual(dispatch) }
    })
    await f.create()
    await f.save({ reason: '派工受理与启动状态分别登记', steps: [spec('step')] })
    const dispatch = schedulePass(f.engine, taskId)
    await accepted.promise
    try {
      const staged = projectTask(await f.engine.get(taskId)).steps[0]!
      expect(staged.state).toBe('accepted')
      expect(staged.attempts[0]).toMatchObject({ runId: 'step-1', startedAt: undefined,
        actualConfig: { model: undefined }, observedAt: expect.any(String) })
    } finally { inspect.resolve() }
    const running = await dispatch
    expect(instance(running, 'step').attempts[0]).toMatchObject({ state: 'running', actual: { model: 'fixture-model' } })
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
    const launch = schedulePass(f.engine, taskId)
    await checking.promise
    const paused = await f.control('pause')
    expect(instance(paused, 'step').attempts[0]?.state).toBe('claimed')
    secondCheck.resolve({ available: true })
    await launch
    expect(f.start).not.toHaveBeenCalled()
    await f.control('continue')
    const completed = await schedulePass(f.engine, taskId)
    expect(instance(completed, 'step').attempts).toHaveLength(1)
    expect(f.start).toHaveBeenCalledTimes(1)
  })

  it('keeps a pause valid across unrelated run reports and rejects reversal from before the pause', async () => {
    const f = fixture()
    await f.create()
    await f.save({ reason: '一条在跑', steps: [spec('step')] })
    f.start.mockImplementation(async d => ({ state: 'running', actual: actual(d) }))
    const running = await schedulePass(f.engine, taskId)
    const original = instance(running, 'step').attempts[0]!
    const finished = await f.engine.report(original.dispatch.identity, succeeded(original.dispatch))
    const paused = await f.engine.control(taskId, running.revision, 'pause')
    expect(paused.phase).toBe('paused')
    expect(instance(paused, 'step')).toEqual(instance(finished, 'step'))
    await expect(f.engine.control(taskId, running.revision, 'continue')).rejects.toMatchObject({ code: 'conflict' })
    await expect(f.engine.control(taskId, paused.revision, 'continue')).resolves.toMatchObject({ phase: 'active' })
  })

  it('resumes a paused submission only when the host proves it never reached the executor', async () => {
    const f = fixture()
    const preparing = deferred<void>()
    const observation = deferred<RunObservation>()
    f.start.mockImplementationOnce(async () => {
      preparing.resolve()
      return observation.promise
    })
    await f.create()
    await f.save({ reason: '在准备材料时暂停', steps: [spec('step')] })
    const dispatch = schedulePass(f.engine, taskId)
    await preparing.promise
    await f.control('pause')
    observation.resolve({ state: 'not-started', reason: '控制期间未发送', retryOnResume: true })
    const paused = await dispatch
    const first = instance(paused, 'step').attempts[0]
    expect(first?.state).toBe('not-started')
    expect(first?.actual).toBeUndefined()
    await schedulePass(f.engine, taskId)
    expect(f.start).toHaveBeenCalledOnce()
    await f.control('continue')
    const resumed = await schedulePass(f.engine, taskId)
    expect(instance(resumed, 'step').attempts.map(attempt => attempt.state)).toEqual(['not-started', 'succeeded'])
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
    await schedulePass(f.engine, taskId)
    expect(f.start).not.toHaveBeenCalled()
  })

  it('requires a proven end before retry and gives the new attempt its own output location', async () => {
    const f = fixture()
    const firstFailure: RunObservation = { state: 'unknown', reason: 'launch unconfirmed' }
    f.start.mockResolvedValueOnce(firstFailure)
    await f.create()
    await f.save({ reason: 'initial plan', steps: [spec('step', { outputs: [producerOutput] })] })
    const uncertain = await schedulePass(f.engine, taskId)
    await expect(f.engine.retry(taskId, uncertain.revision, 'step', 'retry requested')).rejects.toMatchObject({ code: 'blocked' })
    f.inspect.mockResolvedValueOnce({ state: 'not-started', reason: 'no submission reached provider' })
    const confirmed = await schedulePass(f.engine, taskId, { launch: false })
    const approvedRetry = await f.engine.retry(taskId, confirmed.revision, 'step', 'retry original work')
    expect(stepStatus(approvedRetry, instance(approvedRetry, 'step'))).toBe('ready')
    const completed = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
    const done = await schedulePass(f.engine, taskId)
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
    const produced = await schedulePass(f.engine, taskId)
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
    const affected = await schedulePass(f.engine, taskId)
    expect(f.start.mock.calls.map(([work]) => work.step.id)).toEqual(['draft', 'draft'])
    expect(stepStatus(affected, instance(affected, 'repair'))).toBe('blocked')
    expect(instance(affected, 'draft').attempts[0]?.artifacts[0]?.versionId).not.toBe(original.versionId)

    f.files.set(original.location, 'expected content')
    const revised = await schedulePass(f.engine, taskId, { recheckBlocked: true })
    expect(instance(revised, 'repair').attempts[0]?.dispatch.artifacts).toEqual([original])
    expect(instance(revised, 'old-review').attempts[0]?.dispatch.reviewArtifacts).toEqual([original])
    const rechecked = await schedulePass(f.engine, taskId)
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
    const produced = await schedulePass(f.engine, taskId)
    const attempt = instance(produced, 'draft').attempts[0]!
    expect(attempt.state).toBe('succeeded')
    expect(attempt.artifacts).toHaveLength(1)
    expect(attempt.review).toBeUndefined()
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toThrow('尚未获得独立复核通过')

    await f.save({
      reason: 'add independent review',
      steps: [draft, spec('review', { dependencies: ['draft'], review: [subject] })], delivery,
    })
    const reviewed = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)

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
    await schedulePass(f.engine, taskId)
    const inspected = await schedulePass(f.engine, taskId)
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
    await schedulePass(f.engine, taskId)
    const reviewed = await schedulePass(f.engine, taskId)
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

  it.each(['pending', 'presented'])('binds a new formal receipt to the new review scope when the old receipt is %s', async (status) => {
    const f = fixture()
    const subject = { stepId: 'draft', key: 'table' }
    const v1: OfficeMaterial = {
      id: 'scope', name: 'source rows', source: 'project', reference: 'review input', status: 'available',
      version: 'scope-v1', location: '/isolated/scope-v1',
    }
    if (status === 'pending') f.presenter.present.mockRejectedValueOnce(new Error('presentation not confirmed'))
    await f.create(false, [v1])
    await f.save({
      reason: 'formal result with independently reviewed source rows',
      steps: [
        spec('draft', { outputs: [producerOutput] }),
        spec('review', { dependencies: ['draft'], review: [subject], materials: ['scope'] }),
      ],
      delivery: { mode: 'formal', outputs: [subject] },
    })
    await schedulePass(f.engine, taskId)
    const reviewed = await schedulePass(f.engine, taskId)
    const initial = await f.engine.deliver(taskId, reviewed.revision)
    const old = initial.receipts[0]!
    expect(old.status).toBe(status)
    const v2 = status === 'pending'
      ? { ...v1, version: 'scope-v2', location: '/isolated/scope-v2' }
      : { ...v1, reference: 'source rows R01–R06, previously R01–R03' }
    const changed = await f.engine.receiveMaterials(taskId, initial.revision, [v2], 'additional source rows in review')
    await expect(f.newEngine().deliver(taskId, reviewed.revision)).rejects.toThrow('尚未验证当前产物')
    const refreshed = await schedulePass(f.engine, taskId)
    expect(instance(refreshed, 'review').attempts[0]?.dispatch.materials).toEqual([v2])
    await expect(f.newEngine().deliver(taskId, reviewed.revision)).rejects.toMatchObject({ code: 'conflict' })
    const latest = await f.newEngine().deliver(taskId, refreshed.revision)
    const replacement = latest.receipts[1]!
    expect(replacement.id).not.toBe(old.id)
    expect(replacement.status).toBe('presented')
    expect(replacement.artifacts).toEqual(old.artifacts)
    expect(replacement.reviews[0]?.inputsDigest).not.toBe(old.reviews[0]?.inputsDigest)
    expect(replacement.reviews[0]?.actual.runId).not.toBe(old.reviews[0]?.actual.runId)
    expect(latest.receipts[0]?.status).toBe(status)
    expect(f.presenter.present.mock.calls.map(([receipt]) => receipt.id)).toEqual([old.id, replacement.id])
    if (status === 'pending') expect(latest.receipts[0]?.supersededAt).toBeTruthy()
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
    const produced = await schedulePass(f.engine, taskId)
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toThrow('交付分支尚未获得独立复核结论')
    const reviewed = await schedulePass(f.engine, taskId)
    const delivered = await f.engine.deliver(taskId, reviewed.revision)
    const repeated = await f.engine.deliver(taskId, delivered.revision)
    expect(repeated.receipts).toEqual(delivered.receipts)
    expect(delivered.receipts).toHaveLength(1)
    expect(delivered.receipts[0]?.artifacts).toEqual(instance(reviewed, 'draft').attempts[0]?.artifacts)
    expect(delivered.receipts[0]?.reviews).toEqual([instance(reviewed, 'review').attempts[0]?.review])
    await schedulePass(f.engine, taskId)
    expect(f.start.mock.calls.map(([work]) => work.step.id)).toEqual(['draft', 'review'])
    expect(f.presenter.present).toHaveBeenCalledTimes(1)

    const empty = await f.save({ reason: 'select only the inactive repair', steps, delivery: { mode: 'formal', outputs: [fixed] } })
    await expect(f.engine.deliver(taskId, empty.revision)).rejects.toThrow('未选中任何交付产物')
    expect((await f.engine.get(taskId)).receipts).toHaveLength(1)
  })

  it.each(['pause', 'review scope'])('rejects an in-flight formal receipt when the %s change commits first', async (change) => {
    const f = fixture()
    const ref = { stepId: 'draft', key: 'table' }
    const source: OfficeMaterial = { id: 'scope', name: '在售视图', source: 'project',
      reference: '行 B:F', version: 'v1', location: '/isolated/v1', status: 'available' }
    await f.create(false, [source])
    await f.save({ reason: 'independent review', steps: [
      spec('draft', { outputs: [producerOutput] }),
      spec('review', { dependencies: ['draft'], review: [ref], materials: [source.id] }),
    ], delivery: { mode: 'formal', outputs: [ref] } })
    await schedulePass(f.engine, taskId)
    const reviewed = await schedulePass(f.engine, taskId)
    const waiting = deferred<void>()
    const release = deferred<void>()
    f.presenter.present.mockImplementationOnce(async (receipt, commit) => {
      waiting.resolve()
      await release.promise
      await commit()
      f.published.set(receipt.id, 'stale card')
      return 'stale card'
    })
    const presenting = f.engine.deliver(taskId, reviewed.revision)
    await waiting.promise
    try {
      if (change === 'pause') await f.control('pause')
      else {
        const pending = await f.engine.get(taskId)
        await f.engine.receiveMaterials(taskId, pending.revision, [{ ...source, reference: '行 B:G' }], '补入复核范围')
      }
    } finally {
      release.resolve()
    }
    const finished = await presenting
    expect(f.published.size).toBe(0)
    expect(finished.receipts[0]).toMatchObject({
      status: 'pending',
      reason: change === 'pause' ? '任务当前未允许交付' : '复核步骤 review 尚未验证当前产物',
    })
    expect(finished.receipts[0]?.presentationCommittedAt).toBeUndefined()
    await schedulePass(f.newEngine(), taskId, { launch: false })
    expect(f.presenter.present).toHaveBeenCalledTimes(1)
  })

  it('recovers an exact committed formal receipt once when presentation commits before a pause', async () => {
    const f = fixture()
    const ref = { stepId: 'draft', key: 'table' }
    await f.create()
    await f.save({ reason: 'independent review', steps: [
      spec('draft', { outputs: [producerOutput] }),
      spec('review', { dependencies: ['draft'], review: [ref] }),
    ], delivery: { mode: 'formal', outputs: [ref] } })
    await schedulePass(f.engine, taskId)
    const reviewed = await schedulePass(f.engine, taskId)
    const committed = deferred<void>()
    const release = deferred<void>()
    f.presenter.present.mockImplementationOnce(async (_receipt, commit) => {
      await commit()
      committed.resolve()
      await release.promise
      throw new Error('宿主在追加文件卡片前退出')
    })
    const presenting = f.engine.deliver(taskId, reviewed.revision)
    await committed.promise
    try {
      const paused = await f.control('pause')
      expect(paused.receipts[0]?.presentationCommittedAt).toBeTruthy()
      expect(f.published.size).toBe(0)
    } finally {
      release.resolve()
    }
    const interrupted = await presenting
    expect(interrupted.phase).toBe('paused')
    expect(interrupted.receipts[0]?.status).toBe('pending')
    const recovered = await schedulePass(f.newEngine(), taskId, { launch: false })
    expect(recovered.phase).toBe('paused')
    expect(recovered.receipts[0]).toMatchObject({
      id: interrupted.receipts[0]?.id,
      status: 'presented',
      presentationCommittedAt: interrupted.receipts[0]?.presentationCommittedAt,
    })
    expect(f.published.size).toBe(1)
    await schedulePass(f.newEngine(), taskId, { launch: false })
    expect(f.presenter.present).toHaveBeenCalledTimes(2)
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
    const produced = await schedulePass(f.engine, taskId)
    await expect(f.engine.deliver(taskId, produced.revision)).rejects.toMatchObject({ code: 'blocked' })
    const reviewed = await schedulePass(f.engine, taskId)
    const output = instance(reviewed, 'draft').attempts[0]?.artifacts[0]!
    const review = instance(reviewed, 'review').attempts[0]?.review
    expect(review?.actual.runId).not.toBe(output.attemptId)
    expect(review?.inspected[0]).toEqual(output)
    f.files.set(output.location, 'tampered')
    await expect(f.engine.deliver(taskId, reviewed.revision)).rejects.toThrow('内容变化')
    f.files.set(output.location, 'expected content')
    f.presenter.present.mockImplementationOnce(async (receipt, commit) => {
      await commit()
      f.published.set(receipt.id, 'actual original-chat message')
      throw new Error('response lost after publish')
    })
    const pending = await f.engine.deliver(taskId, reviewed.revision)
    expect(pending.receipts[0]).toMatchObject({ sessionId: 'original-chat', status: 'pending' })
    const stopped = await f.control('stop')
    expect(stopped.phase).toBe('stopped')
    const recovered = await schedulePass(f.newEngine(), taskId, { launch: false })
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
    const draft = await schedulePass(f.engine, taskId)
    const delivered = await f.engine.deliver(taskId, draft.revision)
    expect(delivered.receipts[0]?.mode).toBe('draft')
    await f.save({ reason: 'user asks for formal result', steps, delivery: { mode: 'formal', outputs: [fixed] } })
    const rejected = await schedulePass(f.engine, taskId)
    expect(stepStatus(rejected, instance(rejected, 'review'))).toBe('completed')
    expect(stepStatus(rejected, instance(rejected, 'repair'))).toBe('ready')
    await expect(f.engine.deliver(taskId, rejected.revision)).rejects.toMatchObject({ code: 'blocked' })
    await schedulePass(f.engine, taskId)
    const rechecked = await schedulePass(f.engine, taskId)
    const final = await f.engine.deliver(taskId, rechecked.revision)
    const [draftReceipt, formalReceipt] = final.receipts
    expect(formalReceipt?.mode).toBe('formal')
    expect(formalReceipt?.artifacts[0]?.location).not.toBe(draftReceipt?.artifacts[0]?.location)
    expect(formalReceipt?.reviews[0]?.inspected).toEqual(formalReceipt?.artifacts)
    expect(final.receipts).toHaveLength(2)
  })
})
