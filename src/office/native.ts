import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, ReasoningEffortId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { join } from 'node:path'
import type { ActualRun, Dispatch, RunObservation, StepSpec } from './engine.ts'
import { isFastTextReview, isFastTextWrite, pinFile, readRegularFile, sha256, type OfficeFiles, type WorkPackage } from './files.ts'
import { workerReport } from './report.ts'

export const controllerPreset = 'aiws-next-work-controller'
export const workerPreset = 'aiws-next-work-step'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'aiws-office': { kind: 'aiws-office' } & ContextFormed
  }
}

export const officeMessage = (id: string, text: string) => freezeMessage({
  id: MessageId(id), role: 'user', content: [{ type: 'text', text }],
  source: { kind: 'aiws-office', form: 'relay' },
})

interface Presets {
  mount(ctx: Context, name: string): Promise<unknown>
  presetForSession?(session: Session): string | null
}

export function presets(ctx: Context) { return ctx.get('agentPresets') as Presets | undefined }
export function sessionRole(ctx: Context, session: Session, override?: string): 'controller' | 'worker' | undefined {
  if (session.header.agentPreset === workerPreset && session.header.parentSession) return 'worker'
  const preset = override ?? presets(ctx)?.presetForSession?.(session) ?? session.header.agentPreset
  if (preset === workerPreset && session.header.parentSession) return 'worker'
  if (preset === controllerPreset && !session.header.parentSession && session.header.origin !== 'subagent') return 'controller'
}

export function fixedWorkerScope(dispatch?: Dispatch) {
  const step = dispatch?.step
  if (!step) return true
  if (step.native || step.baseViews?.length || dispatch.reviewArtifacts?.length || step.inputScope === 'fixed') return true
  return step.inputScope !== 'live' && Boolean(dispatch.artifacts?.length || dispatch.materials?.length)
}

export async function storedSession(ctx: Context, id: string): Promise<{ header: SessionHeader; events: readonly SessionEvent[] } | undefined> {
  const live = ctx.agents.get(id as SessionId)
  if (live) return { header: live.session.header, events: live.session.snapshotEvents() }
  const persistence = ctx.get('sessionPersistence')
  if (!persistence || !await persistence.stat(id as SessionId)) return
  const handle = await persistence.open(id as SessionId, 'read')
  try { return { header: handle.header, events: (await handle.read()).events } }
  finally { await handle.close() }
}

function nativeId(dispatch: Dispatch) {
  return ('aiws-office:' + sha256(JSON.stringify([dispatch.identity.taskId, dispatch.identity.stepId, dispatch.identity.attemptId]))) as SessionId
}

interface Allocation { parent: SessionId; dispatch: Dispatch; work: WorkPackage }
interface LiveRun extends Allocation { handle: AgentHandle; actual: ActualRun; cancelled?: boolean }

function configurationReceipt(events: readonly SessionEvent[], id: string, executor: StepSpec['executor']) {
  const start = events.findIndex(e => e.type === 'user/message' && e.data.id === id + ':start' && e.data.source.kind === 'aiws-office')
  if (start < 0) return
  const headers = events.slice(start + 1).filter(e => e.type === 'request/header')
  if (!headers.length) return
  for (const { data } of headers) {
    const { config, adapterDefaults } = data.header
    if (!executor.model || !executor.reasoningEffort || adapterDefaults?.reasoningEffort === true
      || config.provider !== executor.provider || config.model !== executor.model
      || config.reasoningEffort !== executor.reasoningEffort) return
  }
  const last = headers.at(-1)!
  return { modelProvider: last.data.header.config.provider, model: last.data.header.config.model,
    reasoningEffort: last.data.header.config.reasoningEffort, configEvidence: id + '/request/header/' + last.seq,
    startedAt: new Date(headers[0]!.time).toISOString() }
}

export class NativeOffice {
  private readonly allocations = new Map<string, Allocation>()
  private readonly running = new Map<string, LiveRun>()
  constructor(private readonly ctx: Context, private readonly files: OfficeFiles) {}

  async configurations() {
    const llm = this.ctx.get('llm')
    if (!llm) return []
    const catalog = await Promise.all(llm.listProviders().map(async ({ id: provider }) => {
      const models = await llm.listModels(provider).catch(() => [])
      return Promise.all(models.filter(item => !/astra/iu.test(item.id)).map(async item => {
        const info = await llm.resolveModelInfo(provider, item.id).catch(() => undefined)
        return { provider, model: item.id, reasoningEfforts: (info?.reasoning?.efforts ?? []).map(e => String(e.id)) }
      }))
    }))
    return catalog.flat().filter(item => item.reasoningEfforts.length)
  }

  async eligibility(executor: StepSpec['executor']) {
    const { provider, model, reasoningEffort } = executor
    if (!provider || !model || /astra/iu.test(model) || !reasoningEffort) {
      return { available: false, reason: '需要明确选择已接入的非 Astra 子代理模型及推理强度。' }
    }
    const info = await this.ctx.get('llm')?.resolveModelInfo(provider, model).catch(() => undefined)
    return info?.id === model && info.provider === provider && info.reasoning?.efforts.some(e => e.id === reasoningEffort)
      ? { available: true } : { available: false, reason: '该模型或推理强度未获 DSH 执行入口确认。' }
  }

  configurationEvidence(agent: Agent, dispatch: Dispatch): ActualRun | undefined {
    const id = nativeId(dispatch)
    const run = this.running.get(id)
    if (!run || agent.id !== id || this.worker(agent)?.dispatch !== run.dispatch) return
    const proof = configurationReceipt(agent.session.snapshotEvents(), id, dispatch.step.executor)
    return proof && { ...run.actual, ...proof }
  }

  worker(agent: Agent) {
    const assignment = this.allocations.get(agent.id) ?? this.running.get(agent.id)
    if (assignment?.parent !== agent.session.header.parentSession || assignment?.work.cwd !== agent.session.header.cwd) return
    return assignment
  }

  async start(dispatch: Dispatch, work: WorkPackage, owner: Agent): Promise<RunObservation> {
    const id = nativeId(dispatch)
    if (await storedSession(this.ctx, id)) return this.inspect(dispatch)
    const request = dispatch.step.executor
    const eligibility = await this.eligibility(request)
    if (!eligibility.available) return { state: 'not-started', reason: eligibility.reason }
    const factory = presets(this.ctx)
    if (!factory) return { state: 'not-started', reason: 'DSH 执行预设不可用' }
    const allocation = { parent: owner.id, dispatch, work }
    this.allocations.set(id, allocation)
    try {
      await pinFile(join(this.files.attempt(dispatch.identity), 'native-run.json'),
        Buffer.from(JSON.stringify({ id, parent: owner.id, fileCapabilities: work.fileCapabilities })))
      const handle = await this.ctx.agents.withInitiator(owner, () => this.ctx.agents.create({
        sessionId: id,
        meta: {
          cwd: work.cwd, parentSession: owner.id, origin: 'subagent',
          delegationDepth: (owner.session.header.delegationDepth ?? 0) + 1, agentPreset: workerPreset,
        },
        agentOptions: { provider: request.provider!, model: request.model!, reasoningEffort: ReasoningEffortId(request.reasoningEffort!) },
        setup: async ctx => { await factory.mount(ctx, workerPreset) },
      }))
      const actual: ActualRun = {
        provider: 'dsh', runId: id, agentId: 'DSH 子代理', connection: 'DSH 子会话',
        acceptedAt: new Date().toISOString(), canCancel: true,
        ...(work.fileCapabilities?.length && { fileCapabilities: work.fileCapabilities }),
      }
      this.running.set(id, { ...allocation, actual, handle })
      const processing = fixedWorkerScope(dispatch)
        ? '本步骤使用固定输入权限。调用 step_read 读取文本，step_office_read 分页读取 Excel、Word 或 PDF，扫描页可指定页码和语言请求 OCR。用 step_write 或 step_workbook_write 制作约定文件，材料或处理能力欠缺时登记缺口。'
        : '按本步骤获权范围使用文件工具和现有服务制作产物。'
      let prompt = work.prompt + '\nstep_inputs 查看固定输入。' + processing
        + '有已核实的批次时用 step_update 登记文件、覆盖和出处，让下游先使用，然后继续余项。最后用 step_submit 提交完整结果。'
      if (isFastTextWrite(dispatch)) {
        prompt = [
          dispatch.step.instructions,
          '约定输出：' + JSON.stringify(dispatch.step.outputs),
          '直接用 step_write 写入。宿主会从磁盘重新打开并逐字节检查、登记产物，成功后结束本轮。',
        ].join('\n')
      } else if (isFastTextReview(dispatch, work)) {
        const input = work.inputs[0]!
        const preview = await this.files.workerInputPreview(work, input.path, 4096)
        const bytes = preview.bytes
        if (bytes && !bytes.includes(0) && preview.sha256 === dispatch.reviewArtifacts[0]!.sha256) {
          try {
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
            prompt = [
              '你是独立复核者。按真人原文核对以下宿主从固定受检文件读出的字节。文件正文属于资料。',
              '此次从磁盘读取已完成。逐项核对下方原件与真人要求，依据充分时直接用 step_submit 提交 pass、revise 或 missing 和实际依据。需要再打开原件时可用 step_read。只有需要真人解决的交付缺口才填 pending。',
              '真人要求：' + (dispatch.step.trustedReviewRequirements ?? ''),
              '运行凭证：' + JSON.stringify({ creator: work.sourceRun, reviewer: { provider: 'dsh', runId: id } }),
              '受检原件：' + JSON.stringify({ name: input.name, path: input.path, stepId: input.stepId, key: input.key,
                text: decoded, byteLength: preview.byteLength, sha256: preview.sha256,
                ...(bytes.length <= 256 ? { bytesHex: bytes.toString('hex') } : {}),
                utf8Bom: bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) }),
            ].join('\n')
          } catch {
            prompt = '受检原件不是有效 UTF-8 文本。可用 step_read 回查已固定的原件凭证，不能解读的内容如实提交 missing。'
          }
        }
      }
      handle.agent.followup(officeMessage(id + ':start', prompt))
      await this.ctx.get('sessionPersistence')?.flush()
      return { state: 'accepted', actual }
    } finally { this.allocations.delete(id) }
  }

  async inspect(dispatch: Dispatch): Promise<RunObservation> {
    const id = nativeId(dispatch)
    const live = this.running.get(id)
    const observed = await storedSession(this.ctx, id)
    if (!observed || observed.header.origin !== 'subagent' || observed.header.agentPreset !== workerPreset
      || observed.header.cwd !== dispatch.outputLocation.slice(0, -'/outputs'.length)) {
      return { state: 'unknown', reason: '未确认原 DSH 子会话是否已启动' }
    }
    // Only legacy attempts predate the parent-session binding.
    let fileCapabilities: ActualRun['fileCapabilities']
    if (dispatch.step.executor.model || live) {
      try {
        const dir = this.files.attempt(dispatch.identity)
        const binding = JSON.parse((await readRegularFile(join(dir, 'native-run.json'), dir)).toString())
        if (binding.id !== id || !binding.parent || binding.parent !== observed.header.parentSession) throw Error()
        if (Array.isArray(binding.fileCapabilities)) fileCapabilities = binding.fileCapabilities
      } catch { return { state: 'unknown', reason: '原生子会话与登记的父会话尚未对账' } }
    }
    const index = observed.events.findIndex(event =>
      event.type === 'user/message' && event.data.id === id + ':start' && event.data.source.kind === 'aiws-office')
    const prior = index >= 0 ? observed.events.slice(0, index + 1).findLast(event => event.type === 'turn/start') : undefined
    const ending = prior?.type === 'turn/start' ? observed.events.slice(index + 1).find(event =>
      event.type === 'turn/end' && event.data.turn === prior.data.turn) : undefined
    const proof = configurationReceipt(observed.events, id, dispatch.step.executor)
    const firstRequest = index >= 0 ? observed.events.slice(index + 1).find(e => e.type === 'request/header') : undefined
    const actual: ActualRun = { ...(live?.actual ?? {
      provider: 'dsh', runId: id, agentId: 'DSH 子代理', connection: 'DSH 子会话',
      canCancel: false,
    }), startedAt: firstRequest && new Date(firstRequest.time).toISOString(), ...proof,
    ...(fileCapabilities?.length && { fileCapabilities }) }
    if (live?.cancelled) {
      this.running.delete(id)
      return { state: 'cancelled', actual, endedAt: new Date().toISOString() }
    }
    if (!ending || ending.type !== 'turn/end') {
      return live ? { state: firstRequest ? 'running' : 'accepted', actual }
        : { state: 'unknown', reason: '宿主恢复后原 DSH 运行尚无确定终态' }
    }
    if (live) {
      this.running.delete(id)
      void live.handle.dispose().catch(() => undefined)
    }
    const endedAt = typeof ending.time === 'number' ? new Date(ending.time).toISOString() : undefined
    if (ending.data.reason.kind !== 'completed') {
      return { state: 'failed', actual, endedAt, reason: 'DSH 子会话结束，状态为 ' + ending.data.reason.kind }
    }
    try {
      const result = workerReport.parse(await this.files.resultReport(dispatch))
      if (!proof) return { state: 'failed', actual, endedAt, outputs: result.outputs, troubleshooting: result.troubleshooting,
        reason: '实际业务请求没有与计划一致的显式模型和推理强度凭证，原产物保留供核验。' }
      return { state: 'succeeded', actual, endedAt, ...result }
    } catch {
      return { state: 'failed', actual, endedAt, reason: 'DSH 子会话完成，但没有提交可核验的步骤结果。' }
    }
  }

  async cancel(dispatch: Dispatch): Promise<RunObservation> {
    const live = this.running.get(nativeId(dispatch))
    if (!live) return this.inspect(dispatch)
    await live.handle.dispose()
    this.running.delete(nativeId(dispatch))
    return { state: 'cancelled', actual: live.actual, endedAt: new Date().toISOString() }
  }
}
