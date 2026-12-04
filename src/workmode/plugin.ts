import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { join } from 'node:path'
import { z } from 'zod'
import s from '@deepseek-ai/schemastery'
import { workTool as tool, type WorkTool as Tool } from './tool.ts'
import { StandardWorkspace } from './aiws.ts'
import { LocalWorkMode, WORK_CONTROLLER_PRESET, WORK_STEP_PRESET } from './host.ts'
import { WorkFlowRemote } from './flow-remote.ts'
import { CoreWorkGraphs } from './core-graphs.ts'
import { boundedWorkerTools } from './worker-tools.ts'

export const name = 'aiws-next-local-work'
export const inject = ['agents', 'tools', 'systemPrompt']
export { WORK_CONTROLLER_PRESET }
type WorkRole = 'controller' | 'worker'
const definitions: Record<WorkRole, WeakSet<ToolDefinition>> = { controller: new WeakSet(), worker: new WeakSet() }

export const Config = s.object({
  workspaceRoot: s.string(),
  launcher: s.string(),
  role: s.union(['controller', 'worker']),
})
export interface LocalWorkConfig {
  role?: WorkRole
  /** Persisted in the DSH profile so the desktop host need not inherit shell environment variables. */
  workspaceRoot?: string
  launcher?: string
}
const controllerPrompt = [
  '你是日常工作的工作主控。向用户确认工作归属、输入资料、交付物和验收条件。',
  '只使用当前任务已有的资料和用户提交的材料。用户在本轮提供 DSH 附件或 @绝对文件路径时，先用 work_open 核对当前工作，再调用 work_import_inputs。用户是在回答项目或任务选择时，打开后同样检查待接单的原消息材料，不需要请用户重发。已绑定任务收到新材料也先用 work_open 核对本轮归属。只有回执中的成功 ref 可用于读回和派工。',
  '输入缺失或导入失败时，一次说明缺项和原因，请用户上传、引用文件或粘贴所需信息。当前主控没有飞书搜索能力。需要飞书资料时，请用户提供可用副本或相关正文。直接告诉用户已核实的材料和待补项。',
  '用 work_open 接单。用户报出任务号时直接恢复。收到 needs_selection 时，列出候选并结束本轮，等用户明确选择后用 work_open 继续原来的工作要求。需要新建时向工具传 new_task=true。',
  '任务打开后可引导用户查看会话顶部的「任务流程图」。用 work_plan 登记步骤和依赖，在图上标明执行者。用户要求先看计划或等待确认时，展示图后结束本轮，保留所有执行步骤在待开始状态。',
  '用户明确授权盘点当前会话目录，且进入执行阶段时，可用 work_capture_inventory 获取顶层普通文件的名称、大小和修改时间，作为子代理的输入。判断用途需要文件正文或治理规范时，请用户指定或提供资料。盘点工具只登记元数据。根据实际操作回执报告结果。',
  '归档当前会话目录中位于项目之外的文件，只能用 work_preview_archive 和 work_archive_selected。先逐项展示预览及其确认句，等真人原样确认再执行，最后按工具回执报告结果。确认与归档留在主会话。',
  '整理、起草和独立复核由执行者负责。DSH 子代理只读取指派输入并提交文本；制作 Office 文件请选择已启用的合适本地代理。派工时要求只把产物放在本步骤的 outputs/，在交付时再给用户登记后的文件路径。只有在步骤可执行时才派工。需要等待异步回报时，告诉用户当前进度并结束本轮。',
  '安排主控验收步骤，覆盖最终工作稿与独立复核。用独立复核作为核对依据，验收并交付用户要求的实际工作稿。收到回报后用 work_inspect 读回文件。产物达标时用 work_accept，发现缺项或错误时用 work_return 登记退回并安排修订。若已有适用且从未启动的修订节点，复用它的编号。计划有重复且从未启动的步骤，可用 work_remove_step 记录原因并撤下。主控的验收节点由 work_accept 或 work_return 结算。最后用 work_deliver 登记实际交付并把文件交给用户。',
].join('\n')
const workerPrompt = '你负责 AI Workspace 的单个工作步骤。先列出收到的文件，只读取本步骤的输入，按指派核对内容，引用原文位置，将结果提交到本步骤的输出目录。完成后报告文件名和待确认项。'

/** The executor lives with the preset so switching a blank chat back restores the normal executor. */
function restrictPreset(ctx: Context, role: WorkRole): void {
  const admitted = definitions[role]
  const native = new NativeToolExecutor(ctx)
  ctx.tools.restrict({ allow: [] })
  ctx.tools.setExecutor({
    describe: visible => native.describe(visible.filter(entry => admitted.has(entry))),
    execute: batch => native.execute(batch),
  })
  ctx.tools.guard(execution => {
    const entry = execution.agent && ctx.tools.get(execution.name, execution.agent, execution.toolSet)
    if (!entry || !admitted.has(entry)) return '当前工作模式只允许本角色的 AI Workspace 工具'
  })
}

export function apply(ctx: Context, config: LocalWorkConfig = {}) {
  if (config.role) {
    restrictPreset(ctx, config.role)
    return
  }

  let mode: LocalWorkMode | undefined
  const bindings = new Map<Agent, { role: WorkRole; release: () => void }>()
  function getMode() {
    if (!mode) {
      const workspace = new StandardWorkspace(config.workspaceRoot || process.env.AIWS_WORKSPACE,
        config.launcher || process.env.AIWS_MCP_LAUNCHER)
      mode = new LocalWorkMode(ctx, workspace, new CoreWorkGraphs(workspace, join(workspace.root, '.workspace', 'local-work', 'graphs.json')))
    }
    return mode
  }
  ctx.plugin(WorkFlowRemote, getMode)

  async function decorate(agent: Agent, override?: string) {
    const presets = ctx.get('agentPresets') as { presetForSession?(session: Agent['session']): string | null } | undefined
    const preset = override ?? presets?.presetForSession?.(agent.session) ?? agent.session.header.agentPreset
    const role: WorkRole | undefined = preset === WORK_STEP_PRESET ? 'worker'
      : preset === WORK_CONTROLLER_PRESET && !agent.session.header.parentSession ? 'controller' : undefined
    const previous = bindings.get(agent)
    if (previous?.role === role) return
    previous?.release()
    if (!role) return

    const releases: (() => void)[] = []
    const binding = { role, release: () => {
      for (const release of releases.reverse()) release()
      releases.length = 0
      bindings.delete(agent)
    } }
    bindings.set(agent, binding)
    let tools: Tool[]
    try {
      const local = getMode()
      if (role === 'controller') {
        tools = local.tools(agent)
        void local.recoverController(agent)
      } else {
        const directory = await local.workerDirectory(agent)
        tools = boundedWorkerTools(local.workspace, directory, () => local.workerDirectory(agent))
      }
    } catch (error) {
      const description = error instanceof Error ? error.message : String(error)
      tools = [tool({ name: 'work_setup', description, schema: z.object({}).strict(), execute: async () => ({ description }) })]
    }
    if (bindings.get(agent) !== binding) return

    releases.push(agent.ctx.systemPrompt.section({name: 'aiws-local-work', order: 9999, interpolate: false,
      text: role === 'controller' ? controllerPrompt : workerPrompt}))
    for (const entry of tools) {
      const definition: ToolDefinition = {
        name: entry.name, description: entry.description, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(entry.schema))),
        output: { schema: {}, render: (_args, value) => [{ type:'text', text: JSON.stringify(value) }] },
        execute: async (input, execution) => JSON.parse(JSON.stringify(await entry.execute(entry.schema.parse(input), execution.signal))),
      }
      definitions[role].add(definition)
      releases.push(agent.ctx.tools.register(definition))
      releases.push(() => { definitions[role].delete(definition) })
    }
  }
  ctx.on('agent/created', ({agent}) => decorate(agent).then(() => undefined))
  ctx.on('agent/disposed', ({agent}) => { bindings.get(agent)?.release() })
  ctx.on('agent-preset/selected', (id, preset) => {
    const agent = ctx.agents.get(id as SessionId)
    if (agent) void decorate(agent).catch(error => ctx.logger.warn('AI Workspace preset setup: %s', String(error)))
  })
  for (const agent of ctx.agents.list()) void decorate(agent).catch(error => ctx.logger.warn('AI Workspace session setup: %s', String(error)))
  ctx.effect(() => () => { for (const binding of bindings.values()) binding.release() })
}
