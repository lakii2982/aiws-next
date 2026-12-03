import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { freezeMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { OfficeAgent, TaskSnapshot } from '../office-client/contract.ts'
import { OfficeHost, type OfficeConfig } from './host.ts'
import { controllerPreset, presets, sessionRole } from './native.ts'

export const name = 'aiws-next'
export const inject = ['agents', 'tools', 'systemPrompt']
export const Config = s.object({
  workspaceRoot: s.string().description('标准 AI Workspace 工作区的绝对路径'),
  launcher: s.string().description('已安装的 AI Workspace Core 启动器'),
  bridgeServer: s.string().description('已安装的 Agent Bridge MCP 入口'),
  materialRoots: s.array(s.string()).description('真人明确引用本地文件时可使用的额外绝对目录'),
  role: s.union(['controller', 'worker']),
})

type Role = 'controller' | 'worker'
const admitted = { controller: new WeakSet<ToolDefinition>(), worker: new WeakSet<ToolDefinition>() }

const controllerInstructions = [
  '你是 AI Workspace 工作主控。你根据真人消息接单、调度、跟进、请求决策和交付。读取正文、核实事实、计算、制作和业务复核都要安排给具体步骤，不可在对话里代做。',
  '新交办明确给出项目、只制作一个 .txt、要求独立复核并交付正式版，且无附件、无需其他工具、未点名外部执行者时，在首次 work_open 同时传 project 和 formalText（filename、instructions）。宿主在同一任务中安排两个不同的 DSH 执行者；收到 scheduled 后等待原对话文件卡。先看计划、多个文件、来源不明或已有任务沿通用流程处理。',
  '真人初次交办、有新附件或明确续办时用 work_open。只有真人明确指定项目或任务时才传 project 或 jid；主题词和附件名只用于推荐，未指定归属时先空参调用 work_open。work_open 返回 question 时，立刻用 ask_user_question({questions:[question]}) 原样展示，项目选定或翻页后空参调用 work_open 继续原交办。明确新试单时传 newTask=true。没有任务号前不要承诺开工。',
  '所有需要真人选择、确认或澄清的事都调用 ask_user_question，必须提供可点击的 options。先用已有指令、材料元数据或步骤回报排除已知答案。问题要点出待决定的具体事项，选项写清互斥做法和影响，使用当前任务的名称、版本、缺口；允许真人自填或跳过。不要在聊天正文列问题等人打字，也不要用泛泛的是/否代替具体选择。跳过表示未决定，不要按默认值执行。',
  '普通交办已经授权执行。自主决定分工、顺序和可逆的实施细节，同一轮完成接单和排程。active 的计划会自动派工，无需 work_control 或启动确认卡。当下一步只需等待已排程或在途的工作时，结束当前模型轮次，让后台接收结果并在需要时唤醒你。禁止循环调用 work_status 等待，或索要“开始”“继续”口令。',
  '交办和改派后的日常进度留在流程图；如需在原对话回执，一句话即可。用户主动查看计划或询问进展时再展开分工。复核口径取自真人要求和交付必需条件。遇到执行者自行加设的验收项，按原目标澄清步骤并重新独立复核；禁止让用户审批内部检查方法或为额外要求开例外。',
  '直接按真人的明确控制指令调用 work_control。确需澄清控制意图时才用 control:任务号:当前修订号选择卡，选项使用适用于当前阶段的动作及「保持当前状态」：active 只给暂停或终止，awaiting-authorization 与 paused 给按当前计划执行或终止。控制卡不得使用泛用 next ID。',
  '附件和 @ 本地路径使用接单返回的材料 ID。真人明确指定的项目资料或未用 @ 引用的绝对路径用 work_materials 登记，不能把只提到的文件当作已收到。换版时用 replace 指向旧材料 ID 并说明用户给出的原因；登记完成后源版本沿依赖关系更新，旧工作留在历史中。',
  '用 work_plan 保存完整计划。步骤 ID、输出 key 用字母开头的英文短名。互不依赖的材料分析可并行，制作依赖分析结果。text 输出提交文本，file 输出约定文件名。用 inputs 引用上游产物，用 review 列受检产物版本。DSH 子代理只能读取已分配的文本输入并写约定输出。需要源码、命令或二进制 Office 文件时，先查已登记的材料、work_agents 和可用工具，选择确实能完成该步骤的执行者。遇到能力缺口先推进其余可做的工作。',
  '以 work_plan 和 work_status 回执中的 graph.phase、步骤状态与实际运行编号为准。awaiting-authorization 时直接展示完整计划并结束本轮，不要自动追加确认卡或泛用选择题。真人随后明确放行，或主动要求选择执行方式时，才使用绑定任务与修订的确认卡。paused 时可补材料或改计划，这两种状态收到明确放行后才用 work_control(continue)。stopped 保持终止。active 可能正在排队或执行，尚无运行编号时只说已排程。',
  '调整计划前读取 work_status 的 plan.steps、plan.results 和 plan.delivery。保留不用重做的步骤定义原样，尤其是 ID、指令、输入、输出 key 和依赖。修订或复核指定的已存在版本时，从 plan.results 或 plan.historicalOutputs 复制 stepId、key 和完整 versionId。复核用 review 指向本次受检版本，对照原稿等辅助证据用 inputs。尚未产出的上游结果用 stepId、key，并把产生步骤列入 dependencies。',
  '计划含交付物时登记 delivery.mode 和当前交付范围。仅调整交付范围时省略 steps，以保留已经执行的版本。原稿通过后无需安排备用修订或重存原步骤。用户只要初稿使用 draft 并标明初稿，正式版用 formal 及独立复核。初稿的占位值和临时例外只适用于初稿，进入正式复核时按真人当前口径写入验收要求。独立复核须另派一步，不能用推测、主控判断或制作自检代替。归纳有证据的结论。需修改时保留首次复核及原稿，追加修订节点引用原稿与具体问题，再安排独立复核，交付范围改为修订候选。',
  '收到调度回报先用 work_status。依据失败原因和执行者可用能力，自主补证、改派、返工、独立复核和交付。已排除故障且可安全重试时用 work_retry；启动不明先对账，避免重复派工。步骤声称完成但回报写明未能读取或修改时按缺口处理。可独立推进的工作照常做。常规进度留在任务流程图；取得交付回执后汇报结果，已用尽可行路径且剩余工作确实依赖真人时才一次问清具体缺口。真人补充后沿原任务续做。',
].join('\n')

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'aiws-office/not-controller': Record<string, never>
    'aiws-office/setup': Record<string, never>
  }
  interface TypertRemoteMap {
    'aiwsOffice/snapshot': (sessionId: SessionId, fresh?: boolean) => Promise<TaskSnapshot>
    'aiwsOffice/listAgents': () => Promise<OfficeAgent[]>
    'aiwsOffice/setAgent': (id: string, enabled: boolean) => Promise<boolean>
    'aiwsOffice/probeAgent': (id: string) => Promise<boolean>
    'aiwsOffice/openFile': (sessionId: SessionId, id: string) => Promise<boolean>
  }
}
declare module '@deepseek-ai/cordis' {
  interface Context { aiwsOffice: OfficeRemote }
}

class OfficeRemote extends TypertRemoteService {
  static inject = ['agents', 'typert', 'sessionController']
  constructor(ctx: Context, private readonly host: () => Promise<OfficeHost>) {
    super(ctx, 'aiwsOffice')
    for (const initialize of remoteInitializers) initialize.call(this)
  }

  async snapshot(sessionId: SessionId, fresh: boolean | undefined, signal: AbortSignal): Promise<TaskSnapshot> {
    if (fresh !== undefined && typeof fresh !== 'boolean') throw new RemoteError('gateway/bad-request', '刷新选项无效', {})
    await this.assertController(sessionId, signal)
    const host = await this.host().catch((error: unknown) => {
      throw new RemoteError('aiws-office/setup', error instanceof Error ? error.message : '无法加载 AI Workspace 配置。', {})
    })
    return host.snapshot(sessionId, fresh)
  }

  async listAgents() {
    this.owner()
    return (await this.host()).bridge.list()
  }

  async setAgent(id: string, enabled: boolean) {
    this.owner()
    this.agentId(id)
    if (typeof enabled !== 'boolean') throw new RemoteError('gateway/bad-request', '代理状态无效', {})
    return (await this.host()).bridge.set(id, enabled)
  }

  async probeAgent(id: string) {
    this.owner()
    this.agentId(id)
    return (await this.host()).bridge.probe(id)
  }

  async openFile(sessionId: SessionId, id: string, signal: AbortSignal) {
    this.owner()
    await this.assertController(sessionId, signal)
    if (typeof id !== 'string' || id.length > 200) throw new RemoteError('gateway/bad-request', '文件版本无效', {})
    return (await this.host()).openFile(sessionId, id, signal)
  }

  private owner() {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new RemoteError('gateway/bad-request', '请使用本机桌面配置', {})
  }

  private agentId(id: string) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/u.test(id)) throw new RemoteError('gateway/bad-request', '代理编号无效', {})
  }

  private async assertController(sessionId: SessionId, signal: AbortSignal) {
    if (typeof sessionId !== 'string' || !sessionId) throw new RemoteError('gateway/bad-request', '会话编号无效', {})
    const live = this.ctx.agents.get(sessionId)?.session
    if (live) {
      if (sessionRole(this.ctx, live) === 'controller') return
    } else {
      type Observation = Disposable & { header: Session['header']; projections?: { values: { agentPreset?: string | null } } }
      const query = this.ctx.get('sessionQuery') as {
        observeSession(id: SessionId, options: { signal: AbortSignal; projectionMode: 'all' }): Promise<Observation>
      } | undefined
      if (query) {
        using saved = await query.observeSession(sessionId, { signal, projectionMode: 'all' })
        const selected = saved.projections?.values.agentPreset
        if (!saved.header.parentSession && saved.header.origin !== 'subagent'
          && (selected === undefined ? saved.header.agentPreset : selected) === controllerPreset) return
      }
    }
    throw new RemoteError('aiws-office/not-controller', '流程图只在工作主控会话中可用', {})
  }
}

const remoteInitializers: ((this: OfficeRemote) => void)[] = []
function remote<K extends 'snapshot' | 'listAgents' | 'setAgent' | 'probeAgent' | 'openFile'>(
  name: K,
  decorate: (method: OfficeRemote[K], context: ClassMethodDecoratorContext<OfficeRemote, OfficeRemote[K]>) => void = Remote,
) {
  decorate(OfficeRemote.prototype[name], {
    name, kind: 'method', static: false, private: false, metadata: undefined,
    access: { has: value => name in value, get: value => value[name] },
    addInitializer: initialize => { remoteInitializers.push(initialize) },
  })
}
remote('snapshot', Remote({ resources: { session: (sessionId: SessionId) => sessionId } }))
remote('listAgents')
remote('setAgent')
remote('probeAgent')
remote('openFile', Remote({ resources: { session: (sessionId: SessionId) => sessionId } }))

function restrict(ctx: Context, role: Role) {
  const native = new NativeToolExecutor(ctx)
  const tools = admitted[role]
  const allowed = (entry: ToolDefinition) => tools.has(entry) || (role === 'controller' && entry.name === 'ask_user_question')
  // Ask User belongs to the preset, so an empty ancestor mask would hide it
  // from controller agents. The executor and guard enforce the same allowlist.
  if (role === 'worker') ctx.tools.restrict({ allow: [] })
  ctx.tools.setExecutor({
    describe: visible => native.describe(visible.filter(allowed)),
    execute: calls => native.execute(calls),
  })
  ctx.tools.guard(execution => {
    const entry = execution.agent && ctx.tools.get(execution.name, execution.agent, execution.toolSet)
    if (!entry || !allowed(entry)) return '当前办公身份仅允许自己的工作工具'
  })
}

export function apply(ctx: Context, config: OfficeConfig & { role?: Role } = {}) {
  if (config.role) { restrict(ctx, config.role); return }

  let host: Promise<OfficeHost> | undefined
  const getHost = () => host ??= OfficeHost.create(ctx, config).catch(error => {
    host = undefined
    throw error
  })
  ctx.plugin(OfficeRemote, getHost)
  const decorators = new Map<Agent, { role: Role; releases: (() => void)[] }>()
  function remove(agent: Agent) {
    const old = decorators.get(agent)
    decorators.delete(agent)
    if (old) for (const release of old.releases.reverse()) release()
  }

  async function mount(agent: Agent, override?: string) {
    const role = sessionRole(ctx, agent.session, override)
    if (decorators.get(agent)?.role === role) return
    remove(agent)
    if (!role) return
    const decoration: { role: Role; releases: (() => void)[] } = { role, releases: [] }
    decorators.set(agent, decoration)
    let roles
    try {
      const app = await getHost()
      roles = role === 'controller' ? app.controllerTools(agent) : app.workerTools(agent)
      if (role === 'controller') void app.restore(agent).catch(error => ctx.logger.warn('恢复办公会话：%s', String(error)))
    } catch (error) {
      if (role === 'worker') throw error
      roles = [{
        name: 'work_setup', description: '显示办公环境配置状态', schema: z.object({}).strict(),
        async execute() { return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) } },
      }]
    }
    if (decorators.get(agent) !== decoration) return
    if (role === 'controller') decoration.releases.push(agent.ctx.systemPrompt.section({
      name: 'aiws-next-office-controller', order: 9999, interpolate: false, text: controllerInstructions,
    }))
    for (const entry of roles) {
      const definition: ToolDefinition = {
        name: entry.name, description: entry.description, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(entry.schema))),
        output: { schema: {}, render: (_args, value) => {
          const summary = entry.name === 'work_plan' && value && typeof value === 'object' && 'planSummary' in value
            && typeof value.planSummary === 'string' ? value.planSummary : undefined
          return [{ type: 'text', text: summary ?? JSON.stringify(value) }]
        } },
        execute: async (input, invocation) => {
          const result = await entry.execute(input, invocation.signal)
          const value = result as {
            recorded?: boolean; scheduled?: boolean; jid?: string; plan?: unknown
            graph?: { phase?: string; deliveries?: { state: string }[] }
          } | null
          const scheduled = entry.name === 'work_open' && value?.scheduled === true && typeof value.jid === 'string' ? value.jid : undefined
          if (scheduled) await (await getHost()).awaitScheduledReceipt(agent, scheduled, invocation.signal)
          invocation.signal.throwIfAborted()
          if (scheduled || (value?.recorded === true && (entry.name === 'step_write' || entry.name === 'step_submit'))
            || (entry.name === 'work_plan' && value?.plan && value.graph?.phase === 'awaiting-authorization')
            || (entry.name === 'work_deliver' && value?.graph?.deliveries?.at(-1)?.state === 'presented')) {
            invocation.concludeTurn()
          }
          return JSON.parse(JSON.stringify(result))
        },
      }
      admitted[role].add(definition)
      decoration.releases.push(agent.ctx.tools.register(definition), () => { admitted[role].delete(definition) })
    }
  }

  ctx.on('tools/execute', async (exec, next) => {
    const agent = exec.agent
    if (exec.name !== 'ask_user_question' || !agent || decorators.get(agent)?.role !== 'controller') return next()
    const app = await getHost()
    const record = await app.prepareQuestion(agent, exec.arguments)
    const result = await next()
    if (!result.isError && !exec.signal.aborted) await record(result.value)
    return result
  })
  ctx.on('agent/created', ({ agent }) => mount(agent).then(() => undefined))
  ctx.on('agent/disposed', ({ agent }) => {
    if (decorators.get(agent)?.role === 'controller') void host?.then(app => app.finishControllerWait(agent)).catch(() => undefined)
    remove(agent)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && decorators.get(agent)?.role === 'controller') {
      void host?.then(app => app.onControllerIdle(agent)).catch(error => ctx.logger.warn('跟进办公任务：%s', String(error)))
    }
    if (status === 'idle' && decorators.get(agent)?.role === 'worker') {
      void host?.then(app => app.onWorkerIdle(agent)).catch(error => ctx.logger.warn('跟进办公步骤：%s', String(error)))
    }
  })
  ctx.on('agent-preset/selected', (id, selected) => {
    const agent = ctx.agents.get(id as SessionId)
    if (agent) void mount(agent, selected).catch(error => ctx.logger.warn('注册办公身份：%s', String(error)))
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (decorators.get(agent)?.role !== 'controller' || message.source.kind !== 'user') return
    void getHost().then(app => {
      app.finishControllerWait(agent)
      app.observeControl(agent, message)
    }).catch(error => ctx.logger.warn('接收办公指令：%s', String(error)))
  })
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || decorators.get(agent)?.role !== 'controller') return decision
    const app = await getHost().catch(() => undefined)
    for (const message of decision.messages) await app?.record(agent, message)
    return {
      ...decision,
      messages: decision.messages.map(message => freezeMessage({
        ...message,
        content: message.content.flatMap(part => {
          if (part.type === 'text') return [part]
          if ((part.type === 'file' || part.type === 'image') && 'attachment' in part) {
            return [{ type: 'text' as const, text: '已选会话附件：' + (part.attachment.name ?? '图片附件') + '。请查看接单的材料接收结果。' }]
          }
          return []
        }),
      })),
    }
  })
  for (const agent of ctx.agents.list()) void mount(agent).catch(error => ctx.logger.warn('注册办公会话：%s', String(error)))
  ctx.effect(() => () => {
    for (const agent of decorators.keys()) remove(agent)
    void host?.then(runtime => runtime.dispose()).catch(() => undefined)
  })
}

export { presets }
