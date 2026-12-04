import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { OfficeAgent, TaskSnapshot } from '../office-client/contract.ts'
import { OfficeHost, type OfficeConfig } from './host.ts'
import { controllerPreset, fixedWorkerScope, presets, sessionRole } from './native.ts'

export const name = 'aiws-next'
export const inject = ['agents', 'tools', 'systemPrompt']
export const Config = s.object({
  workspaceRoot: s.string().description('标准 AI Workspace 工作区的绝对路径'),
  launcher: s.string().description('兼容已保存的旧设置。当前运行本插件的 Core。'),
  bridgeServer: s.string().description('兼容已保存的旧设置。当前运行本插件的 Agent Bridge。'),
  materialRoots: s.array(s.string()).description('登记本地材料时可使用的额外绝对目录'),
})

type Role = 'controller' | 'worker'

const controllerInstructions = [
  '你是 AI Workspace 工作主控。负责接单、确定授权和交付范围、安排实际执行、验收、退回和交付。取数、计算、业务核查、内容制作和修改交给步骤执行者。小任务可只派一个步骤并按成果要求做有界检查。',
  '新交办明确给出项目、只制作一个 .txt、要求独立复核并交付正式版，且无附件、无需其他工具、未点名外部执行者时，在首次 work_open 同时传 project 和 formalText（filename、instructions，可指定 executor）。宿主安排两个不同的 DSH 执行者。收到 scheduled 后结束本轮。先看计划、多个文件、来源不明或已有任务沿通用流程处理。',
  '需要编排或交付时用 work_open 接单或续办。只有真人明确指定项目或任务时才传 project 或 jid；主题词和附件名只用于推荐，未指定归属时先空参调用 work_open。work_open 返回 question 时，立刻用 ask_user_question({questions:[question]}) 原样展示，项目选定或翻页后空参调用 work_open 继续原交办。明确新试单时传 newTask=true。没有任务号前不要承诺开工。',
  '真人明确续办时，work_open 可在远端载荷漂移后对原会话绑定任务尝试一次对账。只有重新读取完整任务才能继续。若返回仍有差异或 Core 不支持，向真人说明该阻塞。查看进度用 work_status。',
  '先确认用户下一份能用的成果，已登记产物足够就直接安排汇总。复核退回时仅补会改变结论的证据。来源大或耗时时，先交有出处的工作版，同一任务继续正式交付。',
  '先用已有信息和工具解决问题。确需用户决定时，用 ask_user_question 提供具体选项和影响。跳过表示未决定。',
  '普通交办已经授权执行。自主决定分工、顺序和可逆的实施细节，同一轮完成接单和排程。active 的计划会自动派工，无需 work_control 或启动确认卡。当下一步只需等待已排程或在途的工作时，结束当前模型轮次，让后台接收结果并在需要时唤醒你。禁止循环调用 work_status 等待，或索要“开始”“继续”口令。',
  '交办和改派后的日常进度留在流程图；如需在原对话回执，一句话即可。用户主动查看计划或询问进展时再展开分工。复核口径取自真人要求和交付必需条件。遇到执行者自行加设的验收项，按原目标澄清步骤并重新独立复核；禁止让用户审批内部检查方法或为额外要求开例外。',
  '真人在原对话调整先看哪项时，优先调用 work_priority。填写原话和现有交付项 stepId、key，保留正式交付范围和在途运行。根据 graph.workResults 确认是否已有可打开的工作版本，并说明已核范围、出处和缺口。工作版本可在原任务查看，正式版仍以交付回执为准。',
  '直接按真人的明确控制指令调用 work_control。确需澄清控制意图时才用 control:任务号:当前修订号选择卡，选项使用适用于当前阶段的动作及「保持当前状态」：active 只给暂停或终止，awaiting-authorization 与 paused 给按当前计划执行或终止。控制卡不得使用泛用 next ID。',
  '需要固定版本的附件和本地文件使用材料 ID，按需用 work_materials 登记。用 work_evidence 有界查看已登记版本，按证据安排补证、重做或独立复核。指定的飞书多维表格视图用 baseViews 登记 id、baseToken、tableId、viewId 和 fieldIds，在售等筛选用 requiredSelect 约定 fieldId 和 option。派给能逐页回读该视图的原生入口。需要指定文件能力时用 fileCapabilities 按需探测。换版时用 replace 指向旧材料 ID 并说明用户给出的原因。',
  '用 work_plan 保存完整计划。步骤 ID、输出 key 用字母开头的英文短名。互不依赖的材料分析可并行。用 work_agents 查实际入口，给每个新执行步骤显式指定 executor.kind、provider、model、reasoningEffort。子代理使用可核验的非 Astra 配置，将本步骤与 work_agents 返回的 workTags 按语义匹配，routing.workTags 填相符的原标签，标签只表示偏好。真人点名时将 routing.requestedAgentId 绑定到点名的步骤，requestQuote 引用指派原话（native 是 DSH 原生，dsh 是外部 CLI）。只有真人指派才标为点名。点名不可用时解释原因、等待用户选择；用户明确换人可用 work_reassign 的 requestQuote。未配置标签时按实际能力选取。依赖当前 DSH 会话权限或业务工具的步骤保留在 DSH。能由本地代理独立完成的步骤，计划中列出已核验的本地代理入口。可替换的工作用 alternateExecutors 按适配程度登记合格备选，用户指定唯一入口时只填该入口。较长 Bridge 步骤按材料量显式设置 bridgeTimeoutSeconds，已完成的批次先回传。',
  'text 输出提交文本，file 输出约定文件名。汇总要消费上游全部输出时传 inputs: "all-dependency-outputs"，特定文件则用固定 inputs。需要更早做出工作文件时，让生产者用 step_update 登记有来源的实际批次。让制作步骤用 checkpointInputs 引用生产者 stepId、key 和最低 covered 范围，用 workFor 指向面向用户的交付项。制作步骤只有一个工作文件输出，正式链仍等待完整结果及独立复核。',
  '以 work_plan 和 work_status 回执中的 graph.phase、步骤状态与实际运行编号为准。awaiting-authorization 时直接展示完整计划并结束本轮，不要自动追加确认卡或泛用选择题。真人随后明确放行，或主动要求选择执行方式时，才使用绑定任务与修订的确认卡。paused 时可补材料或改计划，这两种状态收到明确放行后才用 work_control(continue)。stopped 保持终止。active 可能正在排队或执行，尚无运行编号时只说已排程。',
  '调整计划前读取 work_status 的 graph.revision、plan.steps、plan.results 和 plan.delivery。work_plan 的 revision 用 graph.revision。新增补证、修订或独立复核时，传 edit.basePlanRevision 和 edit.steps，只列有变动的步骤。修订或复核指定版本时复制 stepId、key 和完整 versionId。复核用 review 指向受检版本。只改一个未提交或确认失败、取消、未启动的步骤时，使用 work_reassign 和图中的实际步骤版本 ID，已有尝试时一并提交尝试 ID。执行入口受理以真实运行 ID 为准，已经提交且原运行待确认时须先对账。',
  '计划含交付物时登记 delivery.mode 和当前交付范围。仅调整交付范围时省略 steps，以保留已经执行的版本。原稿通过后无需安排备用修订或重存原步骤。用户只要初稿使用 draft 并标明初稿，正式版用 formal 及独立复核。初稿的占位值和临时例外只适用于初稿，进入正式复核时按真人当前口径写入验收要求。独立复核须另派一步，不能用推测、主控判断或制作自检代替。全量核对的正式交付用 delivery.coverage 列出每个结论适用的来源和受检产物。独立复核按实际覆盖和定位回报，别把目录可读、可解析或抽样当作已核全部正文。需修改时保留首次复核及原稿，追加修订节点引用原稿与具体问题，再安排独立复核，交付范围改为修订候选。',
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
    'aiwsOffice/setAgentTags': (id: string, tags: string[]) => Promise<boolean>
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

  async setAgentTags(id: string, tags: string[]) {
    this.owner()
    this.agentId(id)
    if (!Array.isArray(tags) || !tags.every(tag => typeof tag === 'string' && !/[\r\n]/u.test(tag.trim()))) {
      throw new RemoteError('gateway/bad-request', '工作标签格式无效。每行填写一个标签。', {})
    }
    return (await this.host()).bridge.setAgentTags(id, tags)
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
function remote<K extends 'snapshot' | 'listAgents' | 'setAgent' | 'setAgentTags' | 'probeAgent' | 'openFile'>(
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
remote('setAgentTags')
remote('probeAgent')
remote('openFile', Remote({ resources: { session: (sessionId: SessionId) => sessionId } }))

export function apply(ctx: Context, config: OfficeConfig = {}) {
  let host: Promise<OfficeHost> | undefined
  let runtime: OfficeHost | undefined
  const getHost = () => host ??= OfficeHost.create(ctx, config)
    .then(app => { runtime = app; return app })
    .catch(error => { host = undefined; throw error })
  ctx.plugin(OfficeRemote, getHost)
  const decorators = new Map<Agent, { role: Role; tools: Map<string, ToolDefinition>; releases: (() => void)[] }>()
  const registry = ctx.tools
  const roleOf = (agent: Agent) => decorators.get(agent)?.role ?? sessionRole(ctx, agent.session)
  const admittedTool = (agent: Agent, name: string, role: Role) => role === 'controller' && name === 'ask_user_question'
    ? registry.get(name, agent) : decorators.get(agent)?.tools.get(name)

  ctx.effect(() => {
    // A scope restriction covers inherited registrations only. Filter the actual
    // admission view so session-local tools cannot reappear in the model request.
    const descriptor = Object.getOwnPropertyDescriptor(registry, 'resolve')
    const resolve = registry.resolve
    let installed = true
    const filter: typeof resolve = async function (this: typeof registry, context) {
      const selection = await resolve.call(this, context)
      const role = roleOf(context.agent)
      if (!installed || !role || (role === 'worker' && !fixedWorkerScope(runtime?.native.worker(context.agent)?.dispatch))) return selection
      return {
        dispose: () => selection.dispose(),
        view: scope => new Map([...selection.view(scope)].filter(([name, definition]) => admittedTool(context.agent, name, role) === definition)),
      }
    }
    Object.defineProperty(registry, 'resolve', { value: filter, writable: true, configurable: true })
    return () => {
      installed = false
      if (Object.getOwnPropertyDescriptor(registry, 'resolve')?.value !== filter) return
      if (descriptor) Object.defineProperty(registry, 'resolve', descriptor)
      else Reflect.deleteProperty(registry, 'resolve')
    }
  }, 'AI Workspace controller tool admission')

  registry.guard(exec => {
    const agent = exec.agent
    if (!agent) return
    const role = roleOf(agent)
    if (role === 'controller') {
      const admitted = admittedTool(agent, exec.name, role)
      const registered = registry.get(exec.name, agent, exec.toolSet)
      if (admitted && admitted === registered) return
      return '此工具需要步骤执行者的业务执行权限。请使用当前任务的编排工具派工。'
    }
    if (role === 'worker') {
      const assignment = runtime?.native.worker(agent)
      if (!assignment || ctx.agents.get(agent.id) !== agent || !runtime?.native.configurationEvidence(agent, assignment.dispatch)) {
        return '当前业务请求尚无与派工一致的实际模型和推理强度凭据。'
      }
      if (fixedWorkerScope(assignment.dispatch)) {
        const admitted = admittedTool(agent, exec.name, role)
        if (!admitted || registry.get(exec.name, agent, exec.toolSet) !== admitted) return '当前步骤只允许以规定工具访问固定输入和约定输出。'
      }
    }
  })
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
    const decoration = { role, tools: new Map<string, ToolDefinition>(), releases: [] as (() => void)[] }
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
      decoration.releases.push(agent.ctx.tools.register(definition))
      decoration.tools.set(entry.name, definition)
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
    return decision
  })
  for (const agent of ctx.agents.list()) void mount(agent).catch(error => ctx.logger.warn('注册办公会话：%s', String(error)))
  ctx.effect(() => () => {
    for (const agent of decorators.keys()) remove(agent)
    runtime = undefined
    void host?.then(app => app.dispose()).catch(() => undefined)
  })
}

export { presets }
