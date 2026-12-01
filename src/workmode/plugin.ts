import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { join } from 'node:path'
import { z } from 'zod'
import { workTool as tool, type WorkTool as Tool } from './tool.ts'
import { StandardWorkspace } from './aiws.ts'
import { LocalWorkMode, WORK_CONTROLLER_PRESET } from './host.ts'
import { WorkGraphService } from './service.ts'
import { boundedWorkerTools } from './worker-tools.ts'

export const name = 'aiws-next-local-work'
export const inject = ['agents', 'tools', 'systemPrompt']
export { WORK_CONTROLLER_PRESET }
export interface LocalWorkConfig {
  /** Persisted in the DSH profile so the desktop host need not inherit shell environment variables. */
  workspaceRoot?: string
  launcher?: string
}
const controllerPrompt = '你是日常工作的工作主控。与发起人明确项目、资料、交付物和验收条件。用 work_open 打开任务，work_plan 登记步骤；整理、起草、修订和复核必须派给执行者。原生子代理可读取授权文件、提交文本；需要制作 Office 文件时选已启用的本地代理。安排显式的工作主控检查节点，并让最终验收直接依赖要交付的文件和独立复核。主动告诉用户 work_panel 返回的本地任务图链接。收到运行回报后用 work_inspect 阅读文件，再用 work_accept 或 work_return 记录决定。最终通过后用 work_deliver 把已核对的文件交给用户。资料不齐、执行者不可用或用户喊停时说明当前状态。'
const workerPrompt = '你负责 AI Workspace 的单个工作步骤。先列出收到的文件，只读取本步骤的输入，按指派核对内容，引用原文位置，将结果提交到本步骤的输出目录。完成后报告文件名和待确认项。'

/** Mount independent task tools into the selected main chat and its owned worker scopes. */
export function apply(ctx: Context, config: LocalWorkConfig = {}) {
  let mode: LocalWorkMode | undefined
  const bindings = new Map<Agent, { role: string; release: () => void }>()
  function getMode() {
    if (!mode) {
      const workspace = new StandardWorkspace(config.workspaceRoot || process.env.AIWS_WORKSPACE,
        config.launcher || process.env.AIWS_MCP_LAUNCHER)
      mode = new LocalWorkMode(ctx, workspace, new WorkGraphService({stateFile: join(workspace.root, '.workspace', 'local-work', 'graphs.json')}))
    }
    return mode
  }
  function decorate(agent: Agent, override?: string) {
    const presets = ctx.get('agentPresets') as { presetForSession?(session: Agent['session']): string | null } | undefined
    const preset = override ?? presets?.presetForSession?.(agent.session) ?? agent.session.header.agentPreset
    const worker = /^aiws-work-exec:([^:]+):([^:]+):[^:]+$/.exec(agent.id)
    const role = worker && agent.session.header.parentSession ? 'worker' : preset === WORK_CONTROLLER_PRESET ? 'controller' : ''
    const previous = bindings.get(agent)
    if (previous?.role === role) return
    previous?.release()
    bindings.delete(agent)
    if (!role) return

    let tools: Tool[]
    try {
      const local = getMode()
      tools = role === 'controller' ? local.tools(agent)
        : boundedWorkerTools(local.workspace, local.graph.attempt(worker![1]!, worker![2]!).attemptDirectory)
    } catch (error) {
      const description = error instanceof Error ? error.message : String(error)
      tools = [tool({ name: 'work_setup', description, schema: z.object({}).strict(), execute: async () => ({ description }) })]
    }
    // DSH restrict() masks inherited capabilities. The tools registered on this agent are its own.
    const allowed = new Set(tools.map(entry => entry.name))
    const releases = [
      agent.ctx.tools.restrict({allow: []}),
      ...(typeof agent.ctx.tools.presentAs === 'function' ? [agent.ctx.tools.presentAs('native')] : []),
      agent.ctx.tools.guard(execution => (!execution.agent || execution.agent.id === agent.id) && !allowed.has(execution.name) ? '当前工作模式只允许本步骤列出的工具' : undefined),
      agent.ctx.systemPrompt.section({name: 'aiws-local-work', order: 9999, interpolate: false, text: role === 'controller' ? controllerPrompt : workerPrompt}),
    ]
    for (const entry of tools) releases.push(agent.ctx.tools.register({
      name: entry.name, description: entry.description, parameters: JSON.parse(JSON.stringify(z.toJSONSchema(entry.schema))),
      output: { schema: {}, render: (_args, value) => [{ type:'text', text: JSON.stringify(value) }] },
      execute: async (input, execution) => {
        const result = await entry.execute(entry.schema.parse(input), execution.signal)
        // DSH validates the raw value before rendering. Absent optional graph fields stay absent on the wire.
        return JSON.parse(JSON.stringify(result))
      },
    }))
    bindings.set(agent, { role, release: () => releases.reverse().forEach(release => release()) })
  }
  ctx.on('agent/created', ({agent}) => { decorate(agent) })
  ctx.on('agent/disposed', ({agent}) => { bindings.get(agent)?.release(); bindings.delete(agent) })
  ctx.on('agent-preset/selected', (id, preset) => {
    const agent = ctx.agents.get(id as SessionId)
    if (agent) decorate(agent, preset)
  })
  for (const agent of ctx.agents.list()) decorate(agent)
  ctx.effect(() => () => { for (const binding of bindings.values()) binding.release(); bindings.clear() })
}
