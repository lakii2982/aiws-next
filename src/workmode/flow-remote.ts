/** DSH Remote endpoints for the conversation graph and local operator settings. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { WORK_CONTROLLER_PRESET, type LocalWorkMode } from './host.ts'
import type { PanelSnapshot } from './panel.ts'

export type FlowSnapshot =
  | { state: 'unbound' }
  | { state: 'bound'; jid: string; snapshot: PanelSnapshot }

export type LocalAgent = Awaited<ReturnType<LocalWorkMode['listAgents']>>[number]

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'aiws-flow/not-controller': { readonly sessionId: string }
    'aiws-flow/setup': Record<string, never>
    'aiws-flow/local-owner-required': Record<string, never>
  }
  interface TypertRemoteMap {
    'aiwsFlow/snapshot': (sessionId: SessionId) => Promise<FlowSnapshot>
    'aiwsFlow/listAgents': (probe: boolean) => Promise<LocalAgent[]>
    'aiwsFlow/setAgent': (id: string, enabled: boolean) => Promise<boolean>
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the session-scoped `aiwsFlow` Remote namespace. */
    aiwsFlow: WorkFlowRemote
  }
}

interface SessionObservation extends Disposable {
  readonly header: Session['header']
  readonly projections?: { readonly values: { readonly agentPreset?: string | null } }
}

/**
 * Gateway authorizes the `sessionId` wire argument using Session Controller's
 * registered session resource. The method also verifies the selected preset
 * and top-level ownership before resolving an AIWS task binding.
 */
export class WorkFlowRemote extends TypertRemoteService {
  static inject = ['agents', 'typert', 'sessionController']

  constructor(ctx: Context, private readonly getMode: () => LocalWorkMode) {
    super(ctx, 'aiwsFlow', { namespace: 'aiwsFlow' })
    for (const init of remoteInitializers) init.call(this)
  }

  async snapshot(sessionId: SessionId, signal: AbortSignal): Promise<FlowSnapshot> {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      throw new RemoteError('gateway/bad-request', '缺少会话编号', {})
    }
    await this.assertController(sessionId, signal)
    return this.mode().flowSnapshot(sessionId)
  }

  async listAgents(probe: boolean): Promise<LocalAgent[]> {
    this.assertOwner()
    if (typeof probe !== 'boolean') throw new RemoteError('gateway/bad-request', '代理检查选项无效', {})
    return this.mode().listAgents(probe)
  }

  async setAgent(id: string, enabled: boolean): Promise<boolean> {
    this.assertOwner()
    if (typeof id !== 'string' || !id.trim() || id.length > 100 || typeof enabled !== 'boolean') {
      throw new RemoteError('gateway/bad-request', '本地代理设置无效', {})
    }
    await this.mode().setAgent(id, enabled)
    return true
  }

  private mode(): LocalWorkMode {
    try {
      return this.getMode()
    } catch (error) {
      throw new RemoteError('aiws-flow/setup', error instanceof Error ? error.message : 'AI Workspace 工作模式未配置', {})
    }
  }

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('aiws-flow/local-owner-required', '请在本机 DSH 桌面管理代理', {})
    }
  }

  private async assertController(sessionId: SessionId, signal: AbortSignal): Promise<void> {
    const live = this.ctx.agents.get(sessionId)?.session
    if (live) {
      const presets = this.ctx.get('agentPresets') as { presetForSession?(session: Session): string | null } | undefined
      this.assertIdentity(sessionId, live.header, presets?.presetForSession?.(live))
      return
    }

    // Indexed history can open without creating an Agent. Observe the saved
    // header and preset projection without resuming or running the session.
    const query = this.ctx.get('sessionQuery') as {
      observeSession(id: SessionId, options: { signal: AbortSignal; projectionMode: 'all' }): Promise<SessionObservation>
    } | undefined
    if (!query) throw new RemoteError('gateway/bad-request', '当前会话不可读取', {})
    using observed = await query.observeSession(sessionId, { signal, projectionMode: 'all' })
    this.assertIdentity(sessionId, observed.header, observed.projections?.values.agentPreset)
  }

  private assertIdentity(sessionId: SessionId, header: Session['header'], selection: string | null | undefined): void {
    const preset = selection === undefined ? header.agentPreset : selection
    if (header.parentSession || (header as { origin?: string }).origin === 'subagent' || preset !== WORK_CONTROLLER_PRESET) {
      throw new RemoteError('aiws-flow/not-controller', '流程图只在 AI Workspace 主控会话中可用', { sessionId })
    }
  }
}

// Apply DSH's standard method decorators without emitting decorator syntax,
// which the Node runtimes supported by the plugin cannot parse by default.
const remoteInitializers: ((this: WorkFlowRemote) => void)[] = []
function registerRemote<K extends 'snapshot' | 'listAgents' | 'setAgent'>(
  name: K,
  decorate: (method: WorkFlowRemote[K], context: ClassMethodDecoratorContext<WorkFlowRemote, WorkFlowRemote[K]>) => void = Remote,
): void {
  decorate(WorkFlowRemote.prototype[name], {
    name, kind: 'method', static: false, private: false, metadata: undefined,
    access: { has: value => name in value, get: value => value[name] },
    addInitializer: initialize => { remoteInitializers.push(initialize) },
  })
}
registerRemote('snapshot', Remote({ resources: { session: (sessionId: SessionId) => sessionId } }))
registerRemote('listAgents')
registerRemote('setAgent')

export default WorkFlowRemote
