/**
 * Local DSH work-controller tools.
 *
 * This is deliberately a narrow control plane. It opens an AI Workspace task,
 * records the task's graph, creates an owned DSH child or an Agent Bridge run,
 * and records evidence. The controller never receives file-write or shell tools.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
export const WORK_CONTROLLER_PRESET = 'aiws-next-work-controller'
import { workTool as tool, type WorkTool as Tool } from './tool.ts'
import { StandardWorkspace, type BoundWork } from './aiws.ts'
import { WorkCoordinator, type NativeAdapter } from './coordinator.ts'
import { WorkGraphService, type NodeInput } from './service.ts'

const text = z.string().trim().min(1).max(12_000)
const nodeId = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,63}$/)
const childPrefix = 'aiws-work-exec:'

interface ControllerWork {
  readonly jid: string
  readonly controller: string
  readonly bound: BoundWork
}

interface ChildRun {
  readonly handle: AgentHandle
  owner: string
  settled?: true
  error?: string
}

/** Hosts the opt-in work controller. It owns children until the plugin stops. */
export class LocalWorkMode {
  private readonly works = new Map<string, ControllerWork>()
  private readonly children = new Map<string, ChildRun>()
  private closed = false
  private readonly coordinator: WorkCoordinator
  private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly ctx: Context, readonly workspace: StandardWorkspace, readonly graph: WorkGraphService,
    coordinator = new WorkCoordinator(workspace, graph)) {
    this.coordinator = coordinator
    ctx.effect(() => () => {
      this.closed = true
      this.coordinator.close()
      for (const timer of this.refreshTimers.values()) clearTimeout(timer)
      return Promise.allSettled([...this.children.values()].map(child => child.handle.dispose())).then(() => {})
    })
  }

  /** Tool definitions bound only to a Session with the work-controller preset. */
  tools(controller: Agent): Tool[] {
    return [
      tool({
        name: 'work_open',
        description: '打开一个已明确的 AI Workspace 项目或任务。项目归属不明确时不写入，也不猜测本机目录。',
        schema: z.object({ intent: text, project: text.optional(), jid: text.optional(), new_task: z.boolean().optional(), request_id: text.optional() }).strict(),
        execute: async args => {
          const bound = await this.workspace.open({ sessionId: controller.id, intent: args.intent, project: args.project, jid: args.jid,
            newTask: args.new_task, requestId: args.request_id })
          const current = { jid: bound.jid, controller: controller.id, bound }
          this.works.set(bound.jid, current)
          const active = this.graph.listGraphs().find(task => task.jid === bound.jid)
          for (const node of Object.values(active?.nodes ?? {})) {
            if (!node.run || !['running','stopping'].includes(node.status)) continue
            const child = this.children.get(node.run.id)
            if (child) child.owner = controller.id
            this.scheduleRefresh(controller, current, node.id)
          }
          return { jid: bound.jid, title: bound.title, sources: bound.sources ?? [], next: '使用 work_plan 创建任务图，再用 work_dispatch 派发节点。' }
        },
      }),
      tool({
        name: 'work_agents',
        description: '查看本机已发现的执行者、可用协议及是否已在工作区启用。',
        schema: z.object({jid: text}).strict(),
        execute: async ({jid}) => {
          this.workFor(controller, jid)
          return this.coordinator.listAgents()
        },
      }),
      tool({
        name: 'work_read_source',
        description: '只读核对已绑定项目的资料或任务过程材料，返回正文和版本哈希。',
        schema: z.object({jid: text, ref: text}).strict(),
        execute: async ({jid,ref}) => {
          const {bound} = this.workFor(controller, jid)
          if (ref.startsWith('资料/') && bound.projectDir) return this.workspace.readArtifact(bound.projectDir,ref)
          if (ref.startsWith('过程材料/')) return this.workspace.readArtifact(bound.jobDir,ref)
          throw new Error('请选择当前项目资料或本任务过程材料')
        },
      }),
      tool({
        name: 'work_plan',
        description: '为已打开的任务登记当前执行图。每个节点必须声明执行来源和计划代理，依赖只可指向同一图中较早节点。',
        schema: z.object({ jid: text, nodes: z.array(z.object({ id: nodeId, title: text, source: z.enum(['dsh', 'bridge', 'supervisor']),
          agent: text, depends_on: z.array(nodeId).optional() }).strict()).min(1).max(24) }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          const nodes: NodeInput[] = args.nodes.map(node => ({ id: node.id, title: node.title, source: node.source, plannedAgent: node.agent,
            dependencies: node.depends_on ?? [] }))
          const graph = this.graph.createGraph({ jid: work.jid, title: work.bound.title, workRoot: work.bound.jobDir, nodes })
          return this.coordinator.view(graph)
        },
      }),
      tool({
        name: 'work_add_step',
        description: '根据任务进展追加整理、制作或复核步骤。说明原因，选择执行者，并声明要等待的当前节点。',
        schema: z.object({jid: text, id: nodeId, title: text, source: z.enum(['dsh','bridge','supervisor']), agent: text,
          depends_on: z.array(nodeId), reason: text}).strict(),
        execute: async args => {
          this.workFor(controller, args.jid)
          return this.coordinator.view(this.graph.addNode(args.jid, {id: args.id, title: args.title, source: args.source,
            plannedAgent: args.agent, dependencies: args.depends_on}, args.reason))
        },
      }),
      tool({
        name: 'work_dispatch',
        description: '启动已规划且可执行的节点。节点的执行来源和代理来自已登记计划，不能由本次派工覆盖。',
        schema: z.object({ jid: text, node_id: nodeId, instruction: text, input_refs: z.array(z.string().trim().min(1).max(300)).max(16).optional() }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          const run = await this.coordinator.dispatch(work.bound, args.node_id, args.instruction, this.adapter(controller), args.input_refs)
          if (!('repeated' in run) || !run.repeated) this.scheduleRefresh(controller, work, args.node_id)
          return { node_id: args.node_id, run_id: run.id, protocol: run.protocol, repeated: 'repeated' in run && run.repeated === true }
        },
      }),
      tool({
        name: 'work_status',
        description: '读取当前任务图和实际运行记录。可用 refresh 查询在途 Bridge 运行或 DSH 子会话。',
        schema: z.object({ jid: text, refresh: z.boolean().optional() }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          const graph = args.refresh ? await this.coordinator.refresh(work.bound, this.adapter(controller)) : this.graph.snapshot(args.jid)
          return this.coordinator.view(graph)
        },
      }),
      tool({
        name: 'work_inspect',
        description: '只读检查一个已完成节点的登记产物并记录观察到的 SHA-256，供后续验收使用。',
        schema: z.object({ jid: text, node_id: nodeId }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          return this.coordinator.inspect(work.bound, args.node_id)
        },
      }),
      tool({
        name: 'work_accept',
        description: '由已规划的工作主控验收节点通过一个已读回的执行产物。执行成功不等于验收通过。',
        schema: z.object({ jid: text, review_node_id: nodeId, artifact_node_id: nodeId, reason: text }).strict(),
        execute: async args => this.completeReview(controller, args.jid, args.review_node_id, args.artifact_node_id, true, args.reason),
      }),
      tool({
        name: 'work_return',
        description: '由已规划的工作主控验收节点退回已读回产物，并动态插入一个受限 dsh 或本地代理修订节点。',
        schema: z.object({ jid: text, review_node_id: nodeId, artifact_node_id: nodeId, reason: text,
          revision: z.object({ id: nodeId, title: text, source: z.enum(['dsh', 'bridge']), agent: text, redirect_nodes: z.array(nodeId).max(12).optional() }).strict() }).strict(),
        execute: async args => this.returnForRevision(controller, args),
      }),
      tool({
        name: 'work_reassign',
        description: '改派尚未启动或已失败的本地 Agent Bridge 节点；不能改写已在运行的执行者。',
        schema: z.object({ jid: text, node_id: nodeId, agent: text, reason: text }).strict(),
        execute: async args => { this.workFor(controller, args.jid); return this.graph.reassign(args.jid, args.node_id, args.agent, args.reason) },
      }),
      tool({
        name: 'work_stop',
        description: '请求停止一个在途节点；省略 node_id 时先冻结整项任务的新派工，再向全部已知运行发出停止并等待确认。',
        schema: z.object({ jid: text, node_id: nodeId.optional(), reason: text }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          return await this.coordinator.stop(work.bound, args.node_id, args.reason, this.adapter(controller))
        },
      }),
      tool({
        name: 'work_deliver',
        description: '对已验收的最终节点执行宿主二次读回，并回写标准 AI Workspace 的本地交付检查点。',
        schema: z.object({ jid: text, final_node_id: nodeId, evidence: text }).strict(),
        execute: async args => {
          const work = this.workFor(controller, args.jid)
          return await this.coordinator.deliver(work.bound, args.final_node_id, args.evidence)
        },
      }),
      tool({
        name: 'work_panel',
        description: '打开当前任务的本地实时流程图。链接只展示该任务的节点、运行与产物引用。',
        schema: z.object({ jid: text }).strict(),
        execute: async ({ jid }) => {
          const work = this.workFor(controller, jid)
          return { jid, url: await this.coordinator.panelUrl(work.bound, this.adapter(controller)) }
        },
      }),
    ]
  }

  private workFor(controller: Agent, jid: string): ControllerWork {
    const work = this.works.get(jid)
    if (!work || work.controller !== controller.id) throw new Error('请先在当前工作主控会话中用 work_open 打开这个任务')
    return work
  }

  private completeReview(controller: Agent, jid: string, reviewNodeId: string, artifactNodeId: string, accepted: boolean, reason: string) {
    this.workFor(controller, jid)
    const artifact = this.graph.snapshot(jid).nodes[artifactNodeId]
    if (!artifact?.observed) throw new Error('请先用 work_inspect 读回该节点当前全部产物')
    return this.graph.completeSupervisor(jid, reviewNodeId, artifactNodeId, artifact.observed.hashes, artifact.observed.evidence, accepted, reason)
  }

  private returnForRevision(controller: Agent, args: { jid: string; review_node_id: string; artifact_node_id: string; reason: string;
    revision: { id: string; title: string; source: 'dsh' | 'bridge'; agent: string; redirect_nodes?: string[] } }) {
    this.workFor(controller, args.jid)
    const artifact = this.graph.snapshot(args.jid).nodes[args.artifact_node_id]
    if (!artifact?.observed) throw new Error('请先用 work_inspect 读回该节点当前全部产物')
    return this.graph.returnWithRevision(args.jid, args.review_node_id, args.artifact_node_id, artifact.observed.hashes, artifact.observed.evidence, {
      id: args.revision.id, title: args.revision.title, source: args.revision.source, plannedAgent: args.revision.agent,
      revisionOf: args.artifact_node_id, redirects: args.revision.redirect_nodes ?? [], reason: args.reason,
    })
  }

  /** Refresh in the host, not through the panel, and wake the owning controller when a real run reaches a terminal state. */
  private scheduleRefresh(controller: Agent, work: ControllerWork, nodeId: string, retry = 0): void {
    if (this.closed) return
    const key = `${controller.id}:${work.jid}:${nodeId}`
    const existing = this.refreshTimers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(async () => {
      this.refreshTimers.delete(key)
      if (this.works.get(work.jid)?.controller !== controller.id) return
      try {
        const graph = await this.coordinator.refresh(work.bound, this.adapter(controller))
        const node = graph.nodes[nodeId]
        if (node && ['running','stopping'].includes(node.status)) return this.scheduleRefresh(controller, work, nodeId)
        if (!node || this.closed || this.works.get(work.jid)?.controller !== controller.id) return
        await controller.followup(freezeMessage({ id: MessageId(`aiws-work-status:${work.jid}:${nodeId}:${node.run?.id ?? 'none'}`), role: 'user',
          content: [{ type: 'text', text: `任务 ${work.jid} 的节点“${node.title}”状态已更新为 ${node.status}。请用 work_inspect 核对登记产物后再验收或修订。` }],
          source: { kind: 'aiws-next', form: 'relay' } }))
      } catch (error) {
        this.ctx.logger.warn('aiws-next could not refresh work node %s: %s', nodeId, String(error))
        // A transient bridge/MCP failure is not a worker failure. Keep monitoring while the host is alive, with a small cap.
        if (this.closed) return
        const backoff = Math.min(30_000, 2_000 * 2 ** Math.min(retry + 1, 4))
        const again = setTimeout(() => { this.refreshTimers.delete(key); this.scheduleRefresh(controller, work, nodeId, retry + 1) }, backoff)
        again.unref(); this.refreshTimers.set(key, again)
      }
    }, 2_000)
    timer.unref()
    this.refreshTimers.set(key, timer)
  }

  /** A per-controller native DSH adapter. A completed turn is not enough to complete a graph node: the coordinator still
   * requires an artifact under the allocated outputs directory before it records success. */
  private adapter(controller: Agent): NativeAdapter {
    return {
      start: async work => {
        const sessionId = `${childPrefix}${work.jid}:${work.nodeId}:${Date.now().toString(36)}` as SessionId
        const child = await this.ctx.agents.withInitiator(controller, () => this.ctx.agents.create({ sessionId, parentAgent: controller,
          meta: { cwd: work.cwd, parentSession: controller.id, origin: 'subagent', delegationDepth: (controller.session.header.delegationDepth ?? 0) + 1,
            agentPreset: WORK_CONTROLLER_PRESET } }))
        const run: ChildRun = { handle: child, owner: controller.id }
        this.children.set(child.agent.id, run)
        try {
          await child.agent.followup(freezeMessage({ id: MessageId(`aiws-work:${work.dispatchKey}`), role: 'user', content: [{ type: 'text', text: work.prompt }],
            source: { kind: 'aiws-next', form: 'relay' } }))
          void child.agent.whenIdle().then(() => { run.settled = true }).catch(error => { run.error = String(error) })
        } catch (error) {
          run.error = error instanceof Error ? error.message : String(error)
          throw error
        }
        return { id: child.agent.id, protocol: 'DSH 子会话' }
      },
      inspect: async id => {
        const run = this.children.get(id)
        if (!run || run.owner !== controller.id) return { status: 'unknown', result: 'DSH 子会话句柄暂不可得，状态待核对；未将其误记为失败。' }
        if (run.error) return { status: 'failed', result: '', error: run.error }
        return run.settled ? { status: 'succeeded', result: 'DSH 子会话已结束本轮执行；正在核对 outputs/ 产物。' }
          : { status: 'running', result: 'DSH 子会话仍在执行或等待本轮响应。' }
      },
      cancel: async id => {
        const run = this.children.get(id)
        if (!run || run.owner !== controller.id) throw new Error('DSH 子会话句柄暂不可得，停止待确认')
        await run.handle.dispose()
      },
    }
  }
}
