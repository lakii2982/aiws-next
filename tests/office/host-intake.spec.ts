import { schedulePass } from './schedule-pass.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { OfficeHost } from '../../src/office/host.ts'
import { fastTextReviewPrefix, fastTextWritePrefix, isFastTextReview, isFastTextWrite, OfficeFiles } from '../../src/office/files.ts'
import type { CoreOpenInput, CoreTask } from '../../src/office/core.ts'
import { OfficeEngine, type ActualRun, type DeliveryReceipt, type Dispatch, type NewOfficeTask, type OfficeMaterial, type OfficeTask, type PlanInput, type StepSpec } from '../../src/office/engine.ts'
import type { HumanMessage, PendingIntake } from '../../src/office/ledger.ts'
import type { MaterialInput } from '../../src/office/materials.ts'

const agent = { id: 'main-chat' } as Agent
const firstProject = { id: 'PRJ-0001', name: 'Example Alpha' }
const secondProject = { id: 'PRJ-0002', name: 'Example Beta' }
const firstTask: CoreTask = { jid: 'JOB-0001', projectId: firstProject.id, title: 'Example Alpha任务', revision: 1, workRoot: '/tmp/aiws-next-fixture' }
const secondTask: CoreTask = { ...firstTask, jid: 'JOB-0002', projectId: secondProject.id, title: 'Example Beta任务' }
const fixtures = [firstProject, secondProject]
const textExecutor = { kind: 'dsh', provider: 'fixture', model: 'fixture-model', reasoningEffort: 'low' } as const
const task = (definition: NewOfficeTask): OfficeTask => ({
  ...definition, revision: 1, phase: definition.planOnly ? 'awaiting-authorization' : 'active', materials: definition.materials ?? [],
  steps: [], planHistory: [], materialHistory: [], receipts: [],
})

function hostFixture(...messages: HumanMessage[]) {
  const state = { messages, requests: {} as Record<string, { jid: string; projectId: string }>, pending: undefined as PendingIntake | undefined }
  const bindings = { current: undefined as CoreTask | undefined }
  const tasks = new Map<string, OfficeTask>()
  const core = {
    session: vi.fn(async () => bindings.current),
    load: vi.fn(async (jid: string) => tasks.get(jid)),
    projects: vi.fn(async () => fixtures),
    resolveProject: vi.fn(async (text: string) => fixtures.find(project => project.id === text || project.name === text)),
    open: vi.fn(async (input: CoreOpenInput) => {
      bindings.current = input.jid === secondTask.jid || input.project === secondProject.id ? secondTask : firstTask
      return { status: 'opened' as const, task: bindings.current }
    }),
  }
  const materials = {
    receive: vi.fn(async (input: MaterialInput): Promise<OfficeMaterial> => ({
      id: input.id, reference: input.reference, name: input.name, source: input.source, status: 'available',
      location: '/tmp/aiws-next-pinned', version: input.reference,
    })),
    verify: vi.fn(async () => true),
  }
  const savePlan = vi.fn(async (id: string, _revision: number, input: PlanInput) => {
    const current = tasks.get(id)!
    current.steps = input.steps.map(spec => ({ id: spec.id, spec, attempts: [] }))
    current.plan = { reason: input.reason, revision: 1, stepIds: input.steps.map(step => step.id), delivery: input.delivery }
    return current
  })
  const engine = {
    savePlan,
    reassignStep: vi.fn(async (jid: string, _revision: number, _input: object) => tasks.get(jid)!),
    control: vi.fn(async (jid: string, revision: number, command: 'pause' | 'continue' | 'stop') => {
      const current = tasks.get(jid)!
      if (current.revision !== revision) throw new Error('conflict')
      current.phase = command === 'continue' ? 'active' : command === 'pause' ? 'paused' : 'stopped'
      current.revision++
      return current
    }),
    get: async (jid: string) => tasks.get(jid),
    create: vi.fn(async (record: NewOfficeTask) => {
      const created = task(record)
      tasks.set(created.id, created)
      return created
    }),
    setPriority: vi.fn(async (jid: string, _revision: number, deliverable: { stepId: string; key: string } | null) => {
      const current = tasks.get(jid)!
      current.priority = { deliverable, revision: current.revision + 1 }
      current.revision++
      return current
    }),
    receiveMaterials: async (id: string, _revision: number, staged: OfficeMaterial[]) => {
      const current = tasks.get(id)!
      current.materials = [...current.materials, ...staged]
      return current
    },
  }
  const host = Object.assign(Object.create(OfficeHost.prototype), {
    sessionWork: new Map(), core, materials, track: vi.fn(),
    native: { configurations: async () => [{ provider: textExecutor.provider, model: textExecutor.model, reasoningEfforts: ['low'] }] },
    ledger: { settings: async () => ({ enabled: [], checks: {} }), session: async () => structuredClone(state), editSession: async (_id: string, update: (next: typeof state) => void) => update(state) },
    engine,
  }) as OfficeHost
  const execute = (method: string, args: unknown) => host.controllerTools(agent).find(item => item.name === method)!
    .execute(args, new AbortController().signal)
  return { host, bindings, core, execute, materials, state, tasks, savePlan, engine }
}

const human = (id: string, text: string, ...refs: string[]): HumanMessage => ({ id, text,
  attachments: refs.map(attachmentId => ({ type: 'file', attachment: { attachmentId, name: '同名.txt', bytes: 4 } } as HumanMessage['attachments'][number])),
})

const formalNotice = '请在Example Alpha将「请在前台登记。」保存为notice.txt，制作和逐字复核各用一个不同的 DSH 子代理，复核原件后交付正式版。'

const pendingDelivery: DeliveryReceipt = {
  id: 'receipt-1', taskId: firstTask.jid, sessionId: agent.id, mode: 'formal', status: 'pending',
  artifacts: [], reviews: [], createdAt: '2026-12-03T07:00:00Z',
}

function deliveryHostFixture() {
  const boundary = { openTurnStartSeq: 4 as number | null, lastTurn: 4 }
  const events: { type: string; data: { callId: string; turn: number } }[] = []
  const append = vi.fn((type: string, data: (typeof events)[number]['data']) => { events.push({ type, data }) })
  const live = {
    id: agent.id, followup: vi.fn(), session: { append, snapshotEvents: () => events },
  }
  const host = Object.assign(Object.create(OfficeHost.prototype), {
    ctx: { agents: { get: () => live, turnBoundaryOf: () => ({ ...boundary }) } },
    findReceipt: vi.fn(async () => events.find(event => event.type === 'deliverables/presented')?.data.callId),
  }) as OfficeHost
  const present = (receipt: DeliveryReceipt, commit: () => Promise<void>): Promise<string> =>
    Reflect.get(host, 'presentReceipt').call(host, receipt, commit)
  return { boundary, events, append, present, live }
}

describe('office host delivery', () => {
  it('requires a successful commit immediately before it can append a formal card', async () => {
    const f = deliveryHostFixture()
    const denied = vi.fn(async () => { throw new Error('任务当前未允许交付') })
    await expect(f.present(pendingDelivery, denied)).rejects.toThrow('任务当前未允许交付')
    expect(denied).toHaveBeenCalledOnce()
    expect(f.append).not.toHaveBeenCalled()
  })

  it.each(['next turn', 'no turn', 'existing card'])('checks %s again after presentation commits', async (change) => {
    const f = deliveryHostFixture()
    const commit = vi.fn(async () => {
      expect(f.append).not.toHaveBeenCalled()
      if (change === 'next turn') Object.assign(f.boundary, { openTurnStartSeq: 10, lastTurn: 7 })
      else if (change === 'no turn') f.boundary.openTurnStartSeq = null
      else f.events.push({ type: 'deliverables/presented', data: { turn: 4, callId: 'office-delivery:receipt-1' } })
    })
    const presenting = f.present(pendingDelivery, commit)
    if (change === 'no turn') {
      await expect(presenting).rejects.toThrow('等待原对话接收')
      expect(f.append).not.toHaveBeenCalled()
      await expect(f.present({ ...pendingDelivery, presentationCommittedAt: pendingDelivery.createdAt }, commit))
        .rejects.toThrow('等待原对话接收')
      expect(f.live.followup).toHaveBeenCalledWith(expect.objectContaining({ id: 'office-delivery:receipt-1:resume' }))
    } else {
      await expect(presenting).resolves.toBe('office-delivery:receipt-1')
      expect(f.events).toHaveLength(1)
      expect(f.events[0]?.data.turn).toBe(change === 'next turn' ? 7 : 4)
    }
    expect(commit).toHaveBeenCalledOnce()
  })

  it.each([true, false])('retries presentation in a paused task only when the receipt already committed (%s)', async (committed) => {
    const record = {
      id: firstTask.jid, phase: 'paused', steps: [], receipts: [
        { ...pendingDelivery, presentationCommittedAt: committed ? pendingDelivery.createdAt : undefined },
      ],
    }
    const get = vi.fn(async () => record)
    const advance = vi.fn()
    const schedule = vi.fn()
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      ctx: { agents: { get: () => agent } }, engine: { get, advance }, schedule,
      pumping: new Map(), current: new Map(), receiptWaits: new Map(),
    }) as OfficeHost
    await Reflect.get(host, 'pump').call(host, firstTask.jid)
    expect(get).toHaveBeenCalledWith(firstTask.jid)
    expect(advance).toHaveBeenCalledWith(record, false, expect.any(Function), expect.any(Function), false)
    if (committed) expect(schedule).toHaveBeenCalledWith(firstTask.jid, 2_200)
    else expect(schedule).not.toHaveBeenCalled()
  })
})

describe('office host intake', () => {
  it('requires the latest human message to select or clear a deliverable priority', async () => {
    const f = hostFixture(human('first', 'Example Alpha核对当前在售商品。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const deliverable = { stepId: 'price', key: 'book' }
    const args = { jid: firstTask.jid, deliverable, userQuote: '会议先缺价', focusStepIds: ['price-source'] }
    await expect(f.execute('work_priority', args)).rejects.toThrow('真人指令')
    f.state.messages.push(human('priority', '会议先缺价，其余差异继续。'))
    await expect(f.execute('work_priority', args)).resolves.toMatchObject({ graph: { revision: 2 } })
    expect(f.engine.setPriority).toHaveBeenCalledWith(firstTask.jid, 1, deliverable, expect.stringMatching(/^[a-f0-9]{64}$/u),
      { focusStepIds: ['price-source'], focusText: '会议先缺价' })
    f.state.messages.push(human('clear', '取消会议的优先项。'))
    await expect(f.execute('work_priority', args)).rejects.toThrow('真人指令')
    await expect(f.execute('work_priority', { ...args, deliverable: null, userQuote: '取消会议的优先项' }))
      .resolves.toMatchObject({ graph: { revision: 3 } })
  })

  it('accepts a checkpoint from an actual worker and opens the resulting pinned work file before production completes', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-host-work-version-'))
    try {
      const files = new OfficeFiles(root)
      const original = 'original-chat'
      const worker = { id: 'source-worker' } as Agent
      const run = (runId: string): ActualRun => ({
        provider: 'dsh', runId, agentId: 'DSH 子代理', modelProvider: textExecutor.provider,
        model: textExecutor.model, reasoningEffort: textExecutor.reasoningEffort, configEvidence: `request/header:${runId}`,
      })
      let stored: OfficeTask | undefined
      const payload = 'sku,price,source\nB,,R02\n'
      const opened = vi.fn(async ({ path }: { path: string }) => readFile(path, 'utf8'))
      const schedule = vi.fn()
      const engine = new OfficeEngine({
        async load() { return structuredClone(stored) },
        async compareAndSwap(_id, previous, next) {
          if ((stored?.revision ?? null) !== previous) return false
          stored = structuredClone(next)
          return true
        },
      }, {
        async available() { return { available: true } },
        async start(dispatch) {
          const work = await files.prepare(dispatch)
          if (dispatch.step.id === 'source') return { state: 'running', actual: run(worker.id) }
          const bytes = await readFile(join(work.cwd, work.inputs[0]!.path))
          await writeFile(join(dispatch.outputLocation, '缺价清单.csv'), bytes)
          return { state: 'succeeded', actual: run('maker-worker'), outputs: [{ key: 'table', location: '缺价清单.csv' }] }
        },
        async inspect(dispatch) {
          return dispatch.step.id === 'source'
            ? { state: 'running', actual: run(worker.id) }
            : { state: 'unknown' }
        },
      }, files, { async find() { return undefined }, async present() { throw new Error('formal work still pending') } })
      const created = await engine.create({ id: firstTask.jid, projectId: firstTask.projectId, sessionId: original,
        requestId: 'first', intent: '向会议交付可查出处的缺价清单，其余按正式流程完成。', planOnly: false })
      const output = { stepId: 'formal', key: 'table' }
      const table = [{ key: 'table', kind: 'file', filename: '缺价清单.csv' }] as const
      const step = (id: string, options: Partial<StepSpec>): StepSpec => ({
        id, title: id, instructions: id, executor: textExecutor, dependencies: [], materials: [], outputs: [], ...options,
      })
      await engine.savePlan(created.id, created.revision, {
        reason: '先生成缺价清单工作文件', delivery: { mode: 'formal', outputs: [output] },
        steps: [
          step('source', { outputs: [{ key: 'batch', kind: 'text' }] }),
          step('maker', { outputs: [...table], workFor: output, checkpointInputs: [{ stepId: 'source', key: 'batch', covered: ['B'] }] }),
          step('formal', { outputs: [...table], dependencies: ['source'], inputs: [{ stepId: 'source', key: 'batch' }] }),
        ],
      })
      const initial = await schedulePass(engine, created.id)
      const dispatch = initial.steps.find(step => step.spec.id === 'source')!.attempts[0]!.dispatch
      const assignment = { dispatch, work: await files.prepare(dispatch) }
      const bound = (sessionId: string) => sessionId === original ? firstTask : undefined
      let liveWorker: Agent | undefined = worker
      const host = Object.assign(Object.create(OfficeHost.prototype), {
        engine, files, schedule, sessionWork: new Map(),
        native: { worker: () => ({ ...assignment }), configurationEvidence: () => run(worker.id) },
        core: {
          session: async (sessionId: string) => bound(sessionId), load: async () => structuredClone(stored),
          flowSession: async (sessionId: string) => bound(sessionId) && { ...firstTask, state: structuredClone(stored) },
        },
        ledger: { session: async () => ({}) },
        ctx: { agents: { get: () => liveWorker }, get: () => ({ openWorkspacePath: opened }) },
      }) as OfficeHost
      const update = host.workerTools(worker).find(tool => tool.name === 'step_update')!
      const signal = new AbortController().signal
      const updateArgs = { eventId: 'first-batch', baseWorkVersionId: null,
        output: { key: 'batch', text: payload }, covered: ['B'], evidence: ['R02'], pending: ['F 尚在核查'] }
      await expect(update.execute({ ...updateArgs, taskId: 'JOB-0002' }, signal)).rejects.toThrow()
      liveWorker = undefined
      await expect(update.execute(updateArgs, signal)).rejects.toThrow('会话已失去')
      liveWorker = worker
      await expect(update.execute(updateArgs, signal)).resolves.toMatchObject({ recorded: true, disposition: 'candidate' })
      expect(schedule).toHaveBeenCalledWith(created.id, 0)
      await schedulePass(engine, created.id)
      const snapshot = await host.snapshot(original)
      expect(snapshot.state).toBe('bound')
      if (snapshot.state !== 'bound') throw new Error('missing bound task')
      expect(snapshot.task.steps.find(step => step.title === 'source')).toMatchObject({ state: 'running' })
      expect(snapshot.task.steps.find(step => step.title === 'formal')).toMatchObject({ state: 'waiting' })
      expect(snapshot.task.deliveries).toEqual([])
      const work = snapshot.task.workResults?.[0]?.current
      expect(work).toMatchObject({ covered: ['B'], evidence: ['R02'], pending: ['F 尚在核查'] })
      await expect(host.openFile('unbound-chat', work!.file.id, signal)).rejects.toThrow('当前会话没有')
      await expect(host.openFile(original, work!.file.id, signal)).resolves.toBe(true)
      await expect(opened.mock.results[0]!.value).resolves.toBe(payload)
      const tools = host.controllerTools({ id: original } as Agent)
      const evidence = tools.find((entry: { name: string }) => entry.name === 'work_evidence')!
      const check = tools.find((entry: { name: string }) => entry.name === 'work_check')!
      const ref = { jid: created.id, versionId: work!.file.id }
      await expect(evidence.execute({ ...ref, range: { start: payload.indexOf('R02'), length: 3 } }, signal))
        .resolves.toMatchObject({ text: 'R02', range: { start: payload.indexOf('R02'), length: 3 } })
      await expect(check.execute({ ...ref, rule: 'nonempty' }, signal)).resolves.toMatchObject({ passed: true, versionId: ref.versionId })
      await expect(check.execute({ ...ref, rule: 'registered-bytes', path: '/etc/hosts' }, signal)).rejects.toThrow()
      await expect(check.execute({ ...ref, jid: 'JOB-9876', rule: 'registered-bytes' }, signal)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not treat a request for choices or a different task number as control consent', async () => {
    const f = hostFixture(human('first', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    for (const text of ['请给我两个选项，先暂停 JOB-0001 或保持当前状态，等我选。', '请暂停 JOB-0002。']) {
      f.state.messages.push(human(text, text))
      await expect(f.execute('work_control', { jid: firstTask.jid, revision: 1, command: 'pause' })).rejects.toThrow('明确指令')
    }
    expect(f.engine.control).not.toHaveBeenCalled()
  })

  it('combines an explicit single text delivery into two independent DSH steps', async () => {
    const f = hostFixture(human('one', formalNotice))
    await expect(f.execute('work_open', {
      project: 'Example Alpha',
      formalText: { filename: 'notice.txt', instructions: '正文为真人交办中的提示语。' },
    })).resolves.toEqual({ jid: firstTask.jid, scheduled: true })
    const planned = f.savePlan.mock.lastCall?.[2]
    expect(planned).toBeDefined()
    if (!planned) throw new Error('expected a saved plan')
    expect(planned).toMatchObject({ delivery: { mode: 'formal', outputs: [{ stepId: 'write', key: 'file' }] } })
    expect(planned.steps).toEqual([
      expect.objectContaining({ id: 'write', executor: textExecutor, outputs: [{ key: 'file', kind: 'file', filename: 'notice.txt' }] }),
      expect.objectContaining({ id: 'review', executor: textExecutor, dependencies: ['write'], review: [{ stepId: 'write', key: 'file' }] }),
    ])
    expect(planned.steps[0]!.instructions.startsWith(fastTextWritePrefix)).toBe(true)
    expect(planned.steps[1]!.instructions.startsWith(fastTextReviewPrefix)).toBe(true)
    expect(planned.steps[0]!.instructions).toContain(formalNotice)
    expect(planned.steps[1]!.trustedReviewRequirements).toBe(formalNotice)
    expect(planned.steps[0]!.native).toEqual({ kind: 'fast-text-write' })
    expect(planned.steps[1]!.native).toEqual({ kind: 'fast-text-review' })
    await expect(f.execute('work_open', {
      project: 'Example Alpha', formalText: { filename: 'notice.txt', instructions: '正文为真人交办中的提示语。' },
    })).resolves.toEqual({ jid: firstTask.jid, scheduled: true })
    expect(f.savePlan).toHaveBeenCalledTimes(1)
  })

  it('keeps type-shaped delivery off existing work, named agents, templates, and multi-file requests', async () => {
    for (const request of [
      '请在Example Alpha交给 Codex 制作notice.txt，另派独立复核并交付正式版。',
      '请在Example Alpha修复代码并运行测试，结果保存为notice.txt，独立复核后正式交付。',
      '请在Example Alpha制作notice.txt。',
      '请在Example Alpha制作notice.txt，先给草稿，无需独立复核或正式交付。',
      '请在Example Alpha将「独立复核、交付正式版」保存为notice.txt。',
      '请在Example Alpha制作notice.txt，交付正式版。',
      '请在Example Alpha制作notice.txt，另一名执行者复核，交付初稿。',
      '请在Example Alpha制作教学模板。',
      '请在Example Alpha制作notice.txt 和说明.txt，独立复核后正式交付。',
    ]) {
      const f = hostFixture(human('one', request))
      await expect(f.execute('work_open', {
        project: 'Example Alpha', formalText: { filename: 'notice.txt', instructions: '写入提示。' },
      })).resolves.toMatchObject({ status: 'opened', jid: firstTask.jid })
      expect(f.savePlan).not.toHaveBeenCalled()
    }

    const f = hostFixture(human('first', '请在Example Alpha准备普通任务。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    f.state.messages.push(human('second', '请在Example Alpha制作notice。'))
    await f.execute('work_open', {
      project: 'Example Alpha', formalText: { filename: 'notice.txt', instructions: '写入提示。' },
    })
    expect(f.savePlan).not.toHaveBeenCalled()
  })

  it('does not grant a legacy instruction prefix the type-shaped worker capability', () => {
    const dispatch = {
      materials: [], artifacts: [], reviewArtifacts: [], step: {
        instructions: fastTextWritePrefix, outputs: [{ key: 'file', kind: 'file', filename: '提示.txt' }],
      },
    } as unknown as Dispatch
    expect(isFastTextWrite(dispatch)).toBe(false)
    expect(isFastTextReview({ ...dispatch, reviewArtifacts: [{ versionId: 'a'.repeat(64) }] } as Dispatch, {
      inputs: [{ name: '提示.txt', version: 'v', path: 'inputs/1/提示.txt', review: true }],
    })).toBe(false)
  })

  it('rejects an untrusted native capability marker in ordinary work_plan input', async () => {
    const f = hostFixture(human('one', '请在Example Alpha制作提示。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await expect(f.execute('work_plan', {
      jid: firstTask.jid, revision: 1, reason: '普通计划', steps: [{
        id: 'write', title: '制作', instructions: fastTextWritePrefix, native: { kind: 'fast-text-write' },
        executor: { kind: 'dsh' }, dependencies: [], materials: [], outputs: [{ key: 'file', kind: 'file', filename: '提示.txt' }],
      }],
    })).rejects.toThrow()
    expect(f.savePlan).not.toHaveBeenCalled()
  })

  it('restores a trusted native marker only when a status plan is resubmitted unchanged', async () => {
    const f = hostFixture(human('one', formalNotice))
    const opened = await f.execute('work_open', {
      project: 'Example Alpha', formalText: { filename: 'notice.txt', instructions: '写入提示。' },
    }) as { jid: string }
    const status = await f.execute('work_status', { jid: opened.jid }) as {
      plan: { revision: number, reason: string, steps: StepSpec[], delivery: { mode: 'formal' | 'draft', outputs: { stepId: string, key: string }[] } }
    }
    expect(status.plan.steps[0]).not.toHaveProperty('native')

    await f.execute('work_plan', {
      jid: opened.jid, revision: status.plan.revision, reason: status.plan.reason,
      steps: status.plan.steps, delivery: status.plan.delivery,
    })
    expect(f.savePlan.mock.lastCall?.[2].steps.map(step => step.native)).toEqual([
      { kind: 'fast-text-write' }, { kind: 'fast-text-review' },
    ])

    const changed = structuredClone(status.plan.steps)
    changed[0]!.instructions += '\n改为另一版正文。'
    await f.execute('work_plan', {
      jid: opened.jid, revision: status.plan.revision, reason: status.plan.reason,
      steps: changed, delivery: status.plan.delivery,
    })
    const saved = f.savePlan.mock.lastCall?.[2]
    expect(saved?.steps[0]?.native).toBeUndefined()
    expect(saved?.steps[1]?.native).toEqual({ kind: 'fast-text-review' })
  })

  it('keeps input helpers for text writers and a concise report schema for reviewers', async () => {
    const writer = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({
        work: { inputs: [] },
        dispatch: { materials: [], artifacts: [], reviewArtifacts: [], step: {
          instructions: fastTextWritePrefix, native: { kind: 'fast-text-write' }, outputs: [{ key: 'file', kind: 'file', filename: '提示.txt' }],
        } },
      }) }, files: {},
    }) as OfficeHost
    expect(writer.workerTools(agent).map(tool => tool.name)).toEqual(['step_inputs', 'step_read', 'step_write', 'step_submit'])

    const report = vi.fn()
    const reviewer = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({
        work: { inputs: [{ name: '提示.txt', version: 'v', path: 'inputs/1/提示.txt', review: true }] },
        dispatch: { reviewArtifacts: [{ versionId: 'a'.repeat(64) }], step: {
          instructions: fastTextReviewPrefix, native: { kind: 'fast-text-review' }, outputs: [],
        } },
      }) }, files: { workerReport: report },
    }) as OfficeHost
    const tools = reviewer.workerTools(agent)
    expect(tools.map(tool => tool.name)).toEqual(['step_read', 'step_submit'])
    const submit = tools[1]!
    await expect(submit.execute({ verdict: 'pass', evidence: ['逐字核对通过'], outputs: [] }, new AbortController().signal)).rejects.toThrow()
    await submit.execute({ verdict: 'pass', evidence: ['逐字核对通过'] }, new AbortController().signal)
    expect(report).toHaveBeenCalledWith(expect.anything(), { outputs: [], review: { verdict: 'pass', evidence: ['逐字核对通过'] } })
  })

  it.each([true, false])('returns verifiable byte metadata alongside decoded worker text (BOM=%s)', async bom => {
    const content = '签到后请入座。\n'
    const bytes = Buffer.from((bom ? '\uFEFF' : '') + content)
    const workerInputPreview = vi.fn(async () => ({ byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes }))
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({ work: { inputs: [] } }) }, files: { workerInputPreview },
    }) as OfficeHost
    const read = host.workerTools(agent).find(tool => tool.name === 'step_read')!
    await expect(read.execute({ path: 'inputs/1/notice.txt' }, new AbortController().signal)).resolves.toEqual({
      text: content, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), utf8Bom: bom,
    })
    expect(workerInputPreview).toHaveBeenCalledWith({ inputs: [] }, 'inputs/1/notice.txt')
  })

  it.each([
    ['请修复额度工具栏并独立复核', 'active'],
    ['不用先给我看计划，请直接处理', 'active'],
    ['不用等我确认，按计划做完', 'active'],
    ['先查看计划表，再汇总差异', 'active'],
    ['先给我看计划，然后直接执行', 'active'],
    ['先看计划', 'awaiting-authorization'],
    ['等我确认后再执行', 'awaiting-authorization'],
    ['先看计划，确认后再直接执行', 'awaiting-authorization'],
    ['先别开工', 'awaiting-authorization'],
  ])('reports the execution policy of %s from the persisted phase', async (instruction, phase) => {
    const f = hostFixture(human('one', 'Example Alpha。' + instruction))
    await f.execute('work_open', { project: 'Example Alpha' })
    const result = await f.execute('work_plan', { jid: firstTask.jid, revision: 1, reason: '按交办执行',
      steps: [{ id: 'make', title: '制作', instructions: '制作', executor: { kind: 'dsh' }, dependencies: [], materials: [], outputs: [] }] })
    expect(result).toMatchObject({ graph: { phase }, next: expect.stringContaining(phase === 'active' ? '自动派工' : '等其放行') })
    if (phase === 'awaiting-authorization') {
      expect(result).toMatchObject({ planSummary: expect.stringContaining('make · 制作 · DSH 子代理') })
    }
    const card = f.host.prepareQuestion(agent, { questions: [{ id: 'control:JOB-0001:1', question: '开始？', options: [{ label: '按当前计划执行' }] }] })
    if (phase === 'active') {
      const save = await card
      await expect(save({ answers: [{ id: 'control:JOB-0001:1', selected: ['按当前计划执行'] }] }))
        .rejects.toThrow('不适用于')
    } else await expect(card).resolves.toBeTypeOf('function')
  })

  it('validates full explicit task identity and preserves explicit unresolved project scope', async () => {
    const fresh = hostFixture(human('one', '续办 JOB-00010'))
    await expect(fresh.execute('work_open', { jid: 'JOB-0001' })).rejects.toThrow('完整任务号')
    fresh.state.messages.push(human('two', '续办 JOB-0001，项目为未知项目'))
    await expect(fresh.execute('work_open', { jid: 'JOB-0001', project: '未知项目' })).rejects.toThrow('续办消息中的项目')
    expect(fresh.core.open).not.toHaveBeenCalled()
  })

  it('commits original intake before Core binding and replays a lost bind receipt using the same request', async () => {
    const fixture = hostFixture(human('turn-1', 'Example Alpha的任务。先看计划。', 'content-a', 'content-b'))
    fixture.core.open.mockImplementationOnce(async input => {
      expect(fixture.state.pending).toMatchObject({ requestId: input.requestId, selectedProject: firstProject.id, planOnly: true })
      fixture.bindings.current = firstTask
      throw new Error('receipt lost')
    })
    await expect(fixture.execute('work_open', { project: 'Example Alpha' })).rejects.toThrow('receipt lost')
    await expect(fixture.execute('work_open', { project: 'Example Alpha' })).resolves.toMatchObject({ status: 'opened', jid: firstTask.jid })
    expect(fixture.core.open.mock.calls.map(([input]) => input.requestId)[1]).toBe(fixture.core.open.mock.calls[0]![0].requestId)
    expect(fixture.tasks.get(firstTask.jid)).toMatchObject({ phase: 'awaiting-authorization', materials: [
      { name: '同名.txt', reference: 'content-a' }, { name: '同名.txt', reference: 'content-b' },
    ] })
    expect(fixture.state.pending).toBeUndefined()
  })

  it('serializes scoped operations with rebinding and does not expose the old task after the switch', async () => {
    const fixture = hostFixture(human('turn-1', '续办 JOB-0002'))
    fixture.bindings.current = firstTask
    for (const record of [firstTask, secondTask]) fixture.tasks.set(record.jid, task({
      id: record.jid, projectId: record.projectId, sessionId: agent.id, requestId: record.jid, intent: record.title, planOnly: true,
    }))
    let release!: () => void
    const waiting = new Promise<void>(resolve => { release = resolve })
    fixture.core.open.mockImplementationOnce(async () => {
      await waiting
      fixture.bindings.current = secondTask
      return { status: 'opened', task: secondTask }
    })
    const opening = fixture.execute('work_open', { jid: secondTask.jid })
    const reading = expect(fixture.execute('work_status', { jid: firstTask.jid })).rejects.toThrow('未绑定')
    release()
    await opening
    await reading
  })

  it('keeps pending attachments out of a task already bound to the session', async () => {
    const previous = human('previous', '请处理另一项新任务。', 'unrelated-content')
    const fixture = hostFixture(previous)
    fixture.state.pending = { message: previous, requestId: 'unrelated', planOnly: false, projects: fixtures, materials: [] }
    fixture.bindings.current = firstTask
    fixture.tasks.set(firstTask.jid, task({ id: firstTask.jid, projectId: firstTask.projectId, sessionId: agent.id,
      requestId: 'bound-request', intent: firstTask.title, planOnly: false }))
    await expect(fixture.execute('work_materials', { jid: firstTask.jid, reason: '附件', items: [
      { name: '同名.txt', source: 'attachment', reference: 'unrelated-content' },
    ] })).rejects.toThrow('另一项交办')
    expect(fixture.materials.receive).not.toHaveBeenCalled()
  })

  it('keeps explicit quoted paths attached in ordinary Chinese sentences', async () => {
    const fixture = hostFixture(human('turn-1', '请在Example Alpha处理这项工作。@"/fixtures/原始 纪要.txt"，另附@"/fixtures/上周表.csv"。'))
    await expect(fixture.execute('work_open', { project: 'Example Alpha' })).resolves.toMatchObject({ status: 'opened' })
    expect(fixture.tasks.get(firstTask.jid)?.materials).toMatchObject([
      { source: 'path', name: '原始 纪要.txt', reference: '/fixtures/原始 纪要.txt' },
      { source: 'path', name: '上周表.csv', reference: '/fixtures/上周表.csv' },
    ])
  })

  it('stages a task-scoped local path without requiring a second verbatim mention', async () => {
    const fixture = hostFixture(human('turn-1', '请在Example Alpha按客户需求表制作报价说明。'))
    await fixture.execute('work_open', { project: 'Example Alpha' })
    await fixture.execute('work_materials', { jid: firstTask.jid, reason: '客户需求表', items: [{
      name: '客户需求表 12月.xlsx', source: 'path', reference: '/Users/example/Documents/客户资料/客户需求表 12月.xlsx',
    }] })
    expect(fixture.materials.receive).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'path', reference: '/Users/example/Documents/客户资料/客户需求表 12月.xlsx',
    }), firstProject.id)
  })

  it('keeps a whole batch of attachments and lets DSH produce and review Office files', async () => {
    const refs = Array.from({ length: 35 }, (_, index) => 'attachment-' + index)
    const f = hostFixture(human('one', '请在Example Alpha汇总资料、查询飞书并独立复核。', ...refs))
    await f.execute('work_open', { project: 'Example Alpha' })
    const materials = f.tasks.get(firstTask.jid)!.materials
    expect(materials.map(item => item.reference)).toEqual(refs)
    const outputs = refs.map((_, index) => ({ kind: 'file', key: 'sheet' + index, filename: index + '.xlsx' }))
    const review = outputs.map(({ key }) => ({ stepId: 'fetch', key }))
    const executor = { kind: 'dsh' }
    await f.execute('work_plan', { jid: firstTask.jid, revision: 1, reason: '按来源核对工作簿', steps: [
      { id: 'fetch', title: '取数', instructions: '用飞书技能取数并制作工作簿', executor,
        dependencies: [], materials: materials.map(item => item.id), outputs },
      { id: 'check', title: '复核', instructions: '核对原件', executor, dependencies: ['fetch'], materials: [], outputs: [], review },
    ], delivery: { mode: 'formal', outputs: review } })
    expect(f.savePlan.mock.lastCall?.[2].steps[1]?.review).toEqual(review)
  })

  it('requires a data connection or explicit sequencing for each predecessor with outputs', async () => {
    const f = hostFixture(human('one', '请在Example Alpha汇总六路证据。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const base = { instructions: '使用固定输入', executor: { kind: 'dsh' }, dependencies: [], materials: [], outputs: [] }
    const sources = [3, 2, 2, 2, 2, 2].map((count, index) => ({
      ...base, id: 'source' + index, title: '来源 ' + index,
      outputs: Array.from({ length: count }, (_, key) => ({ key: 'result' + key, kind: 'file' })),
    }))
    const report = { ...base, id: 'report', title: '汇总', dependencies: sources.map(source => source.id) }
    const input = { jid: firstTask.jid, revision: 1, reason: '合并固定证据' }
    await expect(f.execute('work_plan', { ...input, steps: [...sources, report] })).rejects.toThrow('未引用其产物')
    expect(f.savePlan).not.toHaveBeenCalled()

    await f.execute('work_plan', { ...input, steps: [...sources, { ...report, inputs: 'all-dependency-outputs' }] })
    expect(f.savePlan.mock.lastCall?.[2].steps.at(-1)?.inputs).toEqual(sources.flatMap(source =>
      source.outputs.map(output => ({ stepId: source.id, key: output.key }))))
    expect(f.savePlan.mock.lastCall?.[2].steps.at(-1)?.inputs).toHaveLength(13)

    await f.execute('work_plan', { ...input, steps: [...sources, { ...report, inputs: 'all-dependency-outputs',
      orderOnlyDependencies: [sources[0]!.id] }] })
    expect(f.savePlan.mock.lastCall?.[2].steps.at(-1)?.inputs).toHaveLength(10)
  })

  it('rebases a local plan edit across runtime updates and rejects a changed plan', async () => {
    const f = hostFixture(human('original', '请在Example Alpha汇总规格和价格。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const source = { id: 'source', title: '规格', instructions: '登记规格', executor: textExecutor,
      dependencies: [], materials: [], outputs: [{ key: 'summary', kind: 'text' }] }
    const price = { ...source, id: 'price', title: '价格' }
    const input = { jid: firstTask.jid, revision: 1, reason: '优先核价格' }
    await f.execute('work_plan', { ...input, steps: [source, price] })
    const current = f.tasks.get(firstTask.jid)!
    const sourceBefore = structuredClone(current.steps[0]!.spec)
    current.revision = 3
    const edit = { basePlanRevision: current.plan!.revision, steps: [{ ...price, instructions: '仅核在售价格' }] }
    await f.execute('work_plan', { ...input, edit })
    expect(f.savePlan.mock.lastCall?.[1]).toBe(3)
    expect(f.savePlan.mock.lastCall?.[2].steps.map(step => step.id)).toEqual(['source', 'price'])
    expect(f.savePlan.mock.lastCall?.[2].steps[0]).toEqual(sourceBefore)
    expect(f.savePlan.mock.lastCall?.[2].steps[1]?.instructions).toBe('仅核在售价格')
    current.plan!.revision++
    await expect(f.execute('work_plan', { ...input, edit })).rejects.toThrow('当前计划版本')
    expect(f.savePlan).toHaveBeenCalledTimes(2)
  })

  it('wakes the controller once for a usable specialist request in the active graph', () => {
    const queued = new Set<string>()
    const followup = vi.fn((message: { id: string }) => queued.add(message.id))
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      hasMessage: (_agent: unknown, id: string) => queued.has(id),
    })
    const first = { id: 'fixed-version', eventId: 'attachment-page', checkpointAvailable: true,
      artifact: { stepId: 'source', key: 'pages', attemptId: 'one' }, requestHelp: '请核对第 3 页原图' }
    const current = { id: 'JOB-0012', phase: 'active', plan: { stepIds: ['source'], delivery: {} },
      workVersions: [first, { ...first, eventId: 'late', checkpointAvailable: false },
        { ...first, eventId: 'conflict', conflictingFingerprints: ['other'] },
        { ...first, eventId: 'retired', artifact: { ...first.artifact, stepId: 'retired' } }] }
    host.notify({ followup }, current)
    host.notify({ followup }, current)
    expect(followup).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(followup.mock.calls[0])).toContain('fixed-version')
    expect(JSON.stringify(followup.mock.calls[0])).toContain('请核对第 3 页原图')
  })

  it('lets the controller register a project source it located by tool', async () => {
    const f = hostFixture(human('one', '请在Example Alpha整理上周会议纪要。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const source = { source: 'project', name: '纪要.docx', reference: '资料/周会/纪要.docx' }
    await f.execute('work_materials', { jid: firstTask.jid, items: [source], reason: '已检索到上周原件' })
    expect(f.materials.receive).toHaveBeenCalledWith(expect.objectContaining(source), firstProject.id)
  })

  it.each(['明细.xlsx', '宏报表.XLSM', '文稿.odt'])('does not report a text placeholder as a completed %s', async filename => {
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({ dispatch: { step: { outputs: [{ key: 'book', kind: 'file', filename }] } } }) },
    }) as OfficeHost
    const write = host.workerTools(agent).find(tool => tool.name === 'step_write')!
    await expect(write.execute({ key: 'book', text: '表格内容', finish: true }, new AbortController().signal))
      .rejects.toThrow('outputs/' + filename)
  })

  it('points the worker to the actual file when a text preview cannot represent it', async () => {
    const bytes = Buffer.from([0x50, 0x4b, 0, 0xff])
    const path = 'inputs/1/清单.xlsx'
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({ work: { inputs: [{ path }] } }) }, files: {
        workerInputPreview: async () => ({ byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes }),
      },
    }) as OfficeHost
    const read = host.workerTools(agent).find(tool => tool.name === 'step_read')!
    await expect(read.execute({ path }, new AbortController().signal)).resolves.toMatchObject({
      path, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), hint: expect.stringContaining('命令'),
    })
  })

  it('returns a large fixed input path without requesting its buffered contents', async () => {
    const path = 'inputs/1/历史资料.csv'
    const workerInputPreview = vi.fn(async () => ({ byteLength: 120_001, sha256: 'a'.repeat(64) }))
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => ({ work: { inputs: [{ path }] } }) }, files: { workerInputPreview },
    }) as OfficeHost
    const read = host.workerTools(agent).find(tool => tool.name === 'step_read')!
    await expect(read.execute({ path }, new AbortController().signal)).resolves.toEqual({
      path, byteLength: 120_001, sha256: 'a'.repeat(64), hint: expect.stringContaining('分段读取'),
    })
  })

  it('keeps exact human requirements on formal review through executor reassignment', async () => {
    const original = 'Example Alpha的初稿允许日期占位。'
    const formal = '请独立复核原稿。正式版未定期限留空，占位不算出处。'
    const fixture = hostFixture(human('original', original))
    await fixture.execute('work_open', { project: 'Example Alpha' })
    fixture.state.messages.push(human('formal', formal))
    const production: StepSpec = { id: 'make', title: '制作', instructions: '制作初稿', executor: { kind: 'dsh' },
      dependencies: [], materials: [], outputs: [{ key: 'draft', kind: 'text' }] }
    const review: StepSpec = { id: 'check', title: '复核', instructions: '按正式要求查期限', executor: { kind: 'bridge', agentId: 'kimi' },
      dependencies: ['make'], materials: [], outputs: [], review: [{ stepId: 'make', key: 'draft' }] }
    const input = { jid: firstTask.jid, revision: 1, reason: '按真人要求复核', steps: [production, review] }
    const result = await fixture.execute('work_plan', input)
    expect(fixture.savePlan.mock.lastCall?.[2].steps).toEqual([production, { ...review, trustedReviewRequirements: original + '\n\n' + formal }])
    expect(JSON.stringify(result)).not.toContain('trustedReviewRequirements')

    fixture.state.messages.push(human('reassign', '只把原复核改派 Codex。'))
    const reassigned: StepSpec = { ...review, executor: { kind: 'bridge', agentId: 'codex' } }
    await fixture.execute('work_plan', { ...input, steps: [production, reassigned] })
    expect(fixture.savePlan.mock.lastCall?.[2].steps[1]).toEqual({ ...reassigned, trustedReviewRequirements: original + '\n\n' + formal })
  })
})

describe('controller routing for an office assignment', () => {
  const writer = { id: 'write', title: '写稿', instructions: '写一份简报', executor: textExecutor,
    dependencies: [], materials: [], outputs: [{ key: 'draft', kind: 'text' }] }
  const reviewer = { id: 'review', title: '独立复核', instructions: '按原要求审稿', executor: textExecutor,
    dependencies: ['write'], materials: [], outputs: [], review: [{ stepId: 'write', key: 'draft' }] }
  const header = { jid: firstTask.jid, revision: 1, reason: '按原交办写稿' }

  it('binds a sole writer to a direct nomination and keeps it when a plan is edited', async () => {
    const f = hostFixture(human('one', 'Example Alpha，这次用 Kimi 写初稿。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await f.execute('work_plan', { ...header, steps: [writer] })
    expect(f.savePlan.mock.lastCall?.[2].steps[0]?.routing).toEqual({ requestedAgentId: 'kimi' })
    await f.execute('work_plan', { ...header, edit: { basePlanRevision: 1, steps: [{ ...writer, title: '改稿' }] } })
    expect(f.savePlan.mock.lastCall?.[2].steps[0]?.routing).toEqual({ requestedAgentId: 'kimi' })
  })

  it('requires multi-step plans to bind the named worker to its role', async () => {
    const f = hostFixture(human('one', 'Example Alpha，请用 Kimi 写简报，再独立复核。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await expect(f.execute('work_plan', { ...header, steps: [writer, reviewer] })).rejects.toThrow('点名')
    const evidence = { requestedAgentId: 'kimi', requestQuote: '用 Kimi' }
    await expect(f.execute('work_plan', { ...header, steps: [writer, { ...reviewer, routing: evidence }] })).rejects.toThrow('点名')
    await expect(f.execute('work_plan', { ...header, steps: [
      { ...writer, routing: evidence }, { ...reviewer, routing: evidence },
    ] })).rejects.toThrow('点名')
    await f.execute('work_plan', { ...header, steps: [
      { ...writer, routing: { requestedAgentId: 'kimi', requestQuote: '请用 Kimi 写简报' } }, reviewer,
    ] })
    const steps = f.savePlan.mock.lastCall![2].steps
    expect(steps[0]!.routing).toEqual({ requestedAgentId: 'kimi' })
    expect(steps[1]!.routing).toBeUndefined()
    f.state.messages.push(human('next', '继续按原要求。'))
    await expect(f.execute('work_plan', { ...header, steps: [
      { ...writer, id: 'rewrite' }, { ...reviewer, dependencies: ['rewrite'], review: [{ stepId: 'rewrite', key: 'draft' }] },
    ] })).rejects.toThrow('点名')
  })

  it('keeps tag routing optional and does not turn an article topic into an assignment', async () => {
    const f = hostFixture(human('one', 'Example Alpha，写一篇介绍 Codex 的文章。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await expect(f.execute('work_plan', { ...header, steps: [
      { ...writer, routing: { requestedAgentId: 'codex', requestQuote: '介绍 Codex' } },
    ] })).rejects.toThrow('真人')
    await f.execute('work_plan', { ...header, steps: [{ ...writer, routing: { workTags: ['中文润色'] } }] })
    expect(f.savePlan.mock.lastCall?.[2].steps[0]?.routing).toEqual({ workTags: ['中文润色'] })
  })

  it('uses the latest human reply when changing or releasing a nomination', async () => {
    const f = hostFixture(human('one', 'Example Alpha，这次用 Kimi 写初稿。'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await f.execute('work_plan', { ...header, steps: [writer] })
    const args = { jid: firstTask.jid, revision: 1, stepId: 'write', reason: '用户改派',
      executor: { kind: 'bridge', agentId: 'codex', provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' } }
    await expect(f.execute('work_reassign', { ...args, requestQuote: '可以换人' })).rejects.toThrow('真人')
    f.state.messages.push(human('review', '让 Codex 复核。'))
    await expect(f.execute('work_reassign', { ...args, requestQuote: '让 Codex' })).rejects.toThrow('真人')
    f.state.messages.push(human('two', '这篇改用 Codex。'))
    await f.execute('work_reassign', { ...args, requestQuote: '这篇改用 Codex' })
    expect(f.engine.reassignStep.mock.lastCall?.[2]).toMatchObject({ requestedAgentId: 'codex' })
    f.state.messages.push(human('three', '可以换人，你来选。'))
    await f.execute('work_reassign', { ...args, requestQuote: '可以换人，你来选。' })
    expect(f.engine.reassignStep.mock.lastCall?.[2]).toMatchObject({ releaseRequestedAgent: true })
  })

  it('passes a text job through the planner when enabled preferences may apply', async () => {
    const f = hostFixture(human('one', formalNotice))
    vi.spyOn(f.host.ledger, 'settings').mockResolvedValue({ enabled: ['kimi'], checks: {}, workTags: { kimi: ['写作'] } })
    const result = await f.execute('work_open', { project: 'Example Alpha', formalText: { filename: 'notice.txt', instructions: '制作' } })
    expect(result).toMatchObject({ status: 'opened', nextAction: expect.stringContaining('工作标签') })
    expect(f.savePlan).not.toHaveBeenCalled()
  })
})

describe('controller Ask User decisions', () => {
  const original = '先看计划。请根据附件整理Example Beta照明的维修记录。'
  const ask = async (host: OfficeHost, id: string, label: string) => {
    const reply = await host.prepareQuestion(agent, { questions: [
      { id, question: '如何处理本次交办？', options: [{ label }] },
    ] })
    await reply({ answers: [{ id, selected: [label] }] })
  }

  it('ranks every project, opens the clicked ID, and replays the original request with its attachment', async () => {
    const f = hostFixture(human('initial', original, 'drawing'))
    f.core.projects.mockResolvedValue([...Array.from({ length: 10 }, (_, i) => ({ id: 'TEST-' + i, name: '示例' + i })), ...fixtures])
    const opened = await f.execute('work_open', {}) as { question: { id: string; options: { label: string }[] } }
    const label = opened.question.options[0]!.label
    expect(label).toBe('Example Beta（PRJ-0002）')
    expect(f.core.open).not.toHaveBeenCalled()
    await expect(ask(f.host, 'project', 'Example Alpha')).rejects.toThrow('原样')
    const answer = await f.host.prepareQuestion(agent, { questions: [opened.question] })
    await answer({ answers: [{ id: 'project', selected: [label] }] })
    await expect(f.execute('work_open', { project: label })).resolves.toMatchObject({ jid: secondTask.jid, intent: original })
    await f.execute('work_open', { project: undefined })
    expect(new Set(f.core.open.mock.calls.map(([op]) => op.requestId)).size).toBe(1)
    expect(f.tasks.size).toBe(1)
    expect(f.tasks.get(secondTask.jid)).toMatchObject({ phase: 'awaiting-authorization', materials: [{ reference: 'drawing' }] })
  })

  it('pages through real options without creating work and rejects an answer after a newer user message', async () => {
    const f = hostFixture(human('first', '处理本次交办。'))
    f.core.projects.mockResolvedValue([...fixtures, ...Array.from({ length: 6 }, (_, i) => ({ id: 'X' + i, name: '候选' + i }))])
    const open = async () => (await f.execute('work_open', {}) as { question: { options: { label: string }[] } }).question
    const first = await open()
    const save = await f.host.prepareQuestion(agent, { questions: [first] })
    await save({ answers: [{ id: 'project', selected: ['查看下一组项目'] }] })
    const next = await open()
    expect(next.options[0]?.label).toBe('候选3（X3）')
    const late = await f.host.prepareQuestion(agent, { questions: [next] })
    f.state.messages.push(human('newer', '等等，我有补充。'))
    await expect(late({ answers: [{ id: 'project', selected: [next.options[0]!.label] }] })).rejects.toThrow('已过期')
    expect(f.core.open).not.toHaveBeenCalled()
  })

  it('accepts only the clicked control for the shown task revision and treats skipping as undecided', async () => {
    const f = hostFixture(human('one', 'Example Alpha先看计划'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const id = 'control:JOB-0001:1'
    const submit = (command: string, revision = 1) => f.execute('work_control', { jid: firstTask.jid, revision, command })
    await expect(f.host.prepareQuestion(agent, { questions: [{ id, question: '开始？' }] })).rejects.toThrow()
    await ask(f.host, id, '保持当前状态')
    await expect(submit('continue')).rejects.toThrow('明确指令')
    await ask(f.host, id, '按当前计划执行')
    await expect(submit('continue', 2)).rejects.toThrow('明确指令')
    await expect(submit('stop')).rejects.toThrow('明确指令')
    await expect(submit('continue')).resolves.toMatchObject({ jid: firstTask.jid })
    const skipped = hostFixture(human('one', 'Example Alpha先看计划'))
    await skipped.execute('work_open', { project: 'Example Alpha' })
    const skip = await skipped.host.prepareQuestion(agent, { questions: [{ id, question: '开始？', options: [{ label: '按当前计划执行' }] }] })
    await skip({ answers: [{ id, selected: [] }] })
    await expect(skipped.execute('work_control', { jid: firstTask.jid, revision: 1, command: 'continue' })).rejects.toThrow('明确指令')
  })

  it('binds a legacy control card with an explicit task ID to the clicked pause action', async () => {
    const f = hostFixture(human('one', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await f.execute('work_plan', { jid: firstTask.jid, revision: 1, reason: '按交办执行',
      steps: [{ id: 'make', title: '制作', instructions: '制作', executor: { kind: 'dsh' }, dependencies: [], materials: [], outputs: [] }] })

    const save = await f.host.prepareQuestion(agent, { questions: [{
      id: 'next', question: '下一步？', options: [{ label: '先暂停 JOB-0001' }, { label: '保持当前状态' }],
    }] })
    await save({ answers: [{ id: 'next', selected: ['先暂停 JOB-0001'] }] })

    expect(f.state.messages.at(-1)?.answers).toContainEqual({
      id: 'control:JOB-0001:1', question: '下一步？', values: ['pause'],
    })
    await expect(f.execute('work_control', { jid: firstTask.jid, revision: 1, command: 'pause' }))
      .resolves.toMatchObject({ jid: firstTask.jid })
  })

  it('commits a current, exact native control click immediately and only once', async () => {
    const f = hostFixture(human('one', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const id = 'control:JOB-0001:1:choose3'
    const save = await f.host.prepareQuestion(agent, { questions: [{
      id, question: '任务控制？', options: [{ label: '暂停 JOB-0001' }, { label: '保持当前状态（推荐）' }],
    }] })

    const click = { answers: [{ id, selected: ['暂停 JOB-0001'] }] }
    await save(click)
    await save(click)

    expect(f.engine.control).toHaveBeenCalledTimes(1)
    expect(f.engine.control).toHaveBeenCalledWith(firstTask.jid, 1, 'pause')
    expect(f.state.messages.at(-1)?.answers).toContainEqual({ id: 'control:JOB-0001:1', question: '任务控制？', values: ['pause'] })
  })

  it('retries a saved native control answer when its first CAS did not land', async () => {
    const f = hostFixture(human('one', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const id = 'control:JOB-0001:1'
    const save = await f.host.prepareQuestion(agent, { questions: [{
      id, question: '任务控制？', options: [{ label: '暂停任务' }],
    }] })
    f.engine.control.mockRejectedValueOnce(new Error('temporary CAS failure'))
    const click = { answers: [{ id, selected: ['暂停任务'] }] }

    await expect(save(click)).rejects.toThrow('temporary CAS failure')
    await save(click)

    expect(f.engine.control).toHaveBeenCalledTimes(2)
    expect(f.tasks.get(firstTask.jid)).toMatchObject({ phase: 'paused', revision: 2 })
  })

  it('does not apply a native control click after a newer human message', async () => {
    const f = hostFixture(human('one', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const id = 'control:JOB-0001:1'
    const save = await f.host.prepareQuestion(agent, { questions: [{
      id, question: '任务控制？', options: [{ label: '暂停任务' }],
    }] })
    f.state.messages.push(human('newer', '先不要暂停。'))

    await expect(save({ answers: [{ id, selected: ['暂停任务'] }] })).rejects.toThrow('已过期')
    expect(f.engine.control).not.toHaveBeenCalled()
  })

  it('never derives control authority from vague labels, custom input, skipped cards, or multi-select cards', async () => {
    const f = hostFixture(human('one', 'Example Alpha先看计划'))
    await f.execute('work_open', { project: 'Example Alpha' })
    const submit = () => f.execute('work_control', { jid: firstTask.jid, revision: 1, command: 'continue' })
    const id = 'control:JOB-0001:1'
    for (const question of [
      { id: 'next', question: '下一步？', options: [{ label: '开始执行' }] },
      { id, question: '下一步？', options: [{ label: '保持当前状态，暂不执行' }] },
      { id, question: '下一步？', options: [{ label: '取消暂停' }] },
      { id, question: '下一步？', multi_select: true, options: [{ label: '按当前计划执行' }] },
    ]) {
      const save = await f.host.prepareQuestion(agent, { questions: [question] })
      await save({ answers: [{ id: question.id, selected: [question.options[0]!.label] }] })
      await expect(submit()).rejects.toThrow('明确指令')
    }
    const custom = await f.host.prepareQuestion(agent, { questions: [{
      id, question: '下一步？', options: [{ label: '按当前计划执行' }],
    }] })
    await custom({ answers: [{ id, selected: ['按当前计划执行'], custom: '但先不要执行' }] })
    await expect(submit()).rejects.toThrow('明确指令')

    const skip = await f.host.prepareQuestion(agent, { questions: [{
      id, question: '下一步？', options: [{ label: '按当前计划执行' }],
    }] })
    await skip({ answers: [{ id, selected: [] }] })
    await expect(submit()).rejects.toThrow('明确指令')
  })

  it('keeps a valid exact pause control when a batch also contains an ordinary startup card', async () => {
    const f = hostFixture(human('one', 'Example Alpha直接处理'))
    await f.execute('work_open', { project: 'Example Alpha' })
    await f.execute('work_plan', { jid: firstTask.jid, revision: 1, reason: '按交办执行',
      steps: [{ id: 'make', title: '制作', instructions: '制作', executor: { kind: 'dsh' }, dependencies: [], materials: [], outputs: [] }] })
    const id = 'control:JOB-0001:1'
    const save = await f.host.prepareQuestion(agent, { questions: [
      { id: 'next', question: '下一步？', options: [{ label: '开始执行' }] },
      { id, question: '任务控制？', options: [{ label: '暂停任务' }, { label: '保持当前状态' }] },
    ] })
    await save({ answers: [
      { id: 'next', selected: ['开始执行'] },
      { id, selected: ['暂停任务'] },
    ] })
    expect(f.state.messages.at(-1)?.answers).toContainEqual({
      id, question: '任务控制？', values: ['pause'],
    })
    await expect(f.execute('work_control', { jid: firstTask.jid, revision: 1, command: 'pause' }))
      .resolves.toMatchObject({ jid: firstTask.jid })
  })

  it('continues an existing task or creates one in the selected project using the original intent', async () => {
    const original = '请在Example Beta处理这项维修'
    const f = hostFixture(human('new', original))
    f.bindings.current = firstTask
    f.tasks.set(firstTask.jid, task({ id: firstTask.jid, projectId: firstProject.id, sessionId: agent.id,
      requestId: 'earlier', intent: '另一项工作', planOnly: true }))
    const result = await f.execute('work_open', { project: 'Example Beta' }) as { question: { options: { label: string }[] } }
    const save = await f.host.prepareQuestion(agent, { questions: [result.question] })
    await save({ answers: [{ id: 'scope', selected: [result.question.options[1]!.label] }] })
    await expect(f.execute('work_open', {})).resolves.toMatchObject({ jid: secondTask.jid, intent: original })
  })
})
