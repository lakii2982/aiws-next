import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { ActualRun, Dispatch, RunObservation } from './engine.ts'
import { isFastTextReview, isFastTextWrite, sha256, type OfficeFiles, type WorkPackage } from './files.ts'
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
  const preset = override ?? presets(ctx)?.presetForSession?.(session) ?? session.header.agentPreset
  if (preset === workerPreset && session.header.parentSession) return 'worker'
  if (preset === controllerPreset && !session.header.parentSession && session.header.origin !== 'subagent') return 'controller'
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

export class NativeOffice {
  private readonly allocations = new Map<string, Allocation>()
  private readonly running = new Map<string, LiveRun>()
  constructor(private readonly ctx: Context, private readonly files: OfficeFiles) {}

  worker(agent: Agent) {
    const assignment = this.allocations.get(agent.id) ?? this.running.get(agent.id)
    if (assignment?.parent !== agent.session.header.parentSession || assignment?.work.cwd !== agent.session.header.cwd) return
    return assignment
  }

  async start(dispatch: Dispatch, work: WorkPackage, owner: Agent): Promise<RunObservation> {
    const id = nativeId(dispatch)
    const model = owner.model.current()
    const factory = presets(this.ctx)
    if (!model || !factory) return { state: 'not-started', reason: '主会话未配置可用于 DSH 子代理的模型' }
    if (await storedSession(this.ctx, id)) return this.inspect(dispatch)
    const allocation = { parent: owner.id, dispatch, work }
    this.allocations.set(id, allocation)
    try {
      const handle = await this.ctx.agents.withInitiator(owner, () => this.ctx.agents.create({
        sessionId: id,
        meta: {
          cwd: work.cwd, parentSession: owner.id, origin: 'subagent',
          delegationDepth: (owner.session.header.delegationDepth ?? 0) + 1, agentPreset: workerPreset,
        },
        agentOptions: { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort },
        setup: async ctx => { await factory.mount(ctx, workerPreset) },
      }))
      const actual: ActualRun = {
        provider: 'dsh', runId: id, agentId: 'DSH 子代理', connection: 'DSH 子会话',
        startedAt: new Date().toISOString(), canCancel: true,
      }
      this.running.set(id, { ...allocation, actual, handle })
      let prompt = work.prompt + '\nstep_inputs 和 step_read 可快速查看固定输入。按需使用宿主工具处理其他资料和二进制文件。用 step_write 或文件工具保存成果，最后调用 step_submit 提交结果。'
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
            prompt = '受检原件不是有效 UTF-8 文本。请用文件工具检查实际内容和编码，按要求提交有依据的复核结论。'
          }
        }
      }
      handle.agent.followup(officeMessage(id + ':start', prompt))
      await this.ctx.get('sessionPersistence')?.flush()
      return { state: 'running', actual }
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
    const index = observed.events.findIndex(event =>
      event.type === 'user/message' && event.data.id === id + ':start' && event.data.source.kind === 'aiws-office')
    const prior = index >= 0 ? observed.events.slice(0, index + 1).findLast(event => event.type === 'turn/start') : undefined
    const ending = prior?.type === 'turn/start' ? observed.events.slice(index + 1).find(event =>
      event.type === 'turn/end' && event.data.turn === prior.data.turn) : undefined
    const actual: ActualRun = live?.actual ?? {
      provider: 'dsh', runId: id, agentId: 'DSH 子代理', connection: 'DSH 子会话',
      startedAt: typeof prior?.time === 'number' ? new Date(prior.time).toISOString() : undefined,
      canCancel: false,
    }
    if (live?.cancelled) {
      this.running.delete(id)
      return { state: 'cancelled', actual, endedAt: new Date().toISOString() }
    }
    if (!ending || ending.type !== 'turn/end') {
      return live ? { state: 'running', actual } : { state: 'unknown', reason: '宿主恢复后原 DSH 运行尚无确定终态' }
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
