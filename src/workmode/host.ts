/**
 * Local DSH work-controller tools.
 *
 * This is deliberately a narrow control plane. It opens an AI Workspace task,
 * records the task's graph, creates an owned DSH child or an Agent Bridge run,
 * and records evidence. The controller never receives file-write or shell tools.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { captureCurrentSessionInventory } from './session-inventory.ts'
import { importSessionInputs, type InputAttachment } from './session-inputs.ts'
import { archiveConfirmation, archiveSelectionLimit, SessionArchive } from './session-archive.ts'
import { z } from 'zod'
export const WORK_CONTROLLER_PRESET = 'aiws-next-work-controller'
export const WORK_STEP_PRESET = 'aiws-next-work-step'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'aiws-next': { kind: 'aiws-next' } & ContextFormed
  }
}
import { workTool as tool, type WorkTool as Tool } from './tool.ts'
import { StandardWorkspace, type BoundWork } from './aiws.ts'
import { WorkCoordinator, type NativeAdapter } from './coordinator.ts'
import { type WorkGraphs, type NodeInput, type PendingWorkIntake, type WorkNode } from './service.ts'
import type { PanelSnapshot } from './panel.ts'

const text = z.string().trim().min(1).max(12_000)
const nodeId = z.string().trim().regex(/^[a-z][a-z0-9_-]{0,63}$/).describe('步骤编号，以小写英文字母开头，可含数字、下划线和短横线。')
const childPrefix = 'aiws-work-exec:'
const workerId = (dispatchKey: string) => (childPrefix + dispatchKey) as SessionId
const idMatches = (text: string, pattern: RegExp) => [...new Set(Array.from(text.matchAll(pattern), match => match[0].toUpperCase()))]
const needsTask = { status: 'needs_task', next: '请先在当前工作主控会话中用 work_open 打开这个任务。' } as const
const intakeBinding = z.discriminatedUnion('state', [
  z.object({session_id:z.string(),state:z.literal('unbound'),jid:z.undefined().optional()}),
  z.object({session_id:z.string(),state:z.literal('bound'),jid:z.string().min(1)}),
])

function requestKey(sessionId: string, messageId: string) {
  return createHash('sha256').update(['aiws-next', sessionId, messageId].join('\u0000')).digest('hex')
}


interface ControllerWork {
  readonly jid: string
  readonly controller: string
  readonly bound: BoundWork
}

interface ChildRun {
  readonly handle: AgentHandle
  readonly owner: string
  settled?: true
  error?: string
}

interface HumanRequest {
  id: string
  text: string
  attachments: InputAttachment[]
}
/** The model's tool arguments are suggestions. Only a human message may choose a project or provide material. */
function humanRequest(controller: Agent, id?: string): HumanRequest | undefined {
  const event = controller.session.snapshotEvents().slice().reverse().find(event => {
    return event.type === 'user/message' && (id === undefined || String(event.data.id) === id)
  })
  if (!event || event.type !== 'user/message' || event.data.source.kind !== 'user') return undefined
  const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  const attachments = event.data.content.filter(block => block.type === 'file' || block.type === 'image')
  return text || attachments.length ? {id:String(event.data.id),text,attachments} : undefined
}

function selectionText(text: string) {
  return text.trim().toLocaleLowerCase().replace(/^(?:选择|选定|选)\s*/u, '').trim()
}

function choiceMatches(text: string, choices: {project_id:string;name:string;aliases?:string[]}[], exactOnly = false) {
  const folded = text.toLocaleLowerCase()
  const selected = selectionText(text)
  const namesFor = (choice: typeof choices[number]) => [choice.project_id, choice.name, ...(choice.aliases ?? [])]
    .map(value => value.trim().toLocaleLowerCase()).filter(Boolean)
  const exact = choices.filter(choice => namesFor(choice).includes(selected))
  if (exact.length || exactOnly) return exact

  const mentionedIds = idMatches(text, /\bPRJ-\d+\b/gi)
  if (mentionedIds.length) return choices.filter(choice => mentionedIds.includes(choice.project_id.toUpperCase()))
  return choices.filter(choice => namesFor(choice).some(name => folded.includes(name)))
}

function exactSelection(human: HumanRequest, pending: PendingWorkIntake) {
  const projects = choiceMatches(human.text, pending.choices.projects ?? [], true)
  const selected = selectionText(human.text)
  const tasks = (pending.choices.tasks ?? []).filter(task => [task.job_id,task.title].some(value => value.trim().toLocaleLowerCase() === selected))
  if (projects.length === 1 && tasks.length === 0) return {projectId:projects[0]!.project_id}
  if (tasks.length === 1 && projects.length === 0) return {jid:tasks[0]!.job_id}
}

function replaysSelection(human: HumanRequest, pending: PendingWorkIntake, work: ControllerWork, selected: ReturnType<typeof exactSelection>) {
  const jobs = idMatches(pending.request.text, /\bJOB-\d+\b/gi)
  const projects = idMatches(pending.request.text, /\bPRJ-\d+\b/gi)
  if (jobs.some(jid => jid !== work.jid) || projects.some(pid => pid !== work.bound.projectId)) return false
  if (pending.request.id === human.id) return true
  return selected?.projectId === work.bound.projectId || selected?.jid === work.jid
}

/** Hosts the opt-in work controller. It owns children until the plugin stops. */
export class LocalWorkMode {
  private readonly works = new Map<string, ControllerWork>()
  /** A controller session can see only its own latest explicit AIWS binding. */
  private readonly controllerWorks = new Map<string, ControllerWork>()
  /** Cache the one durable restore per session so polling remains side-effect free. */
  private readonly restoredWorks = new Map<string, Promise<ControllerWork | undefined>>()
  private readonly opening = new Map<string, Promise<Awaited<ReturnType<LocalWorkMode['intake']>>>>()
  private readonly allocated = new Map<string, { owner: string; cwd: string }>()
  private readonly children = new Map<string, ChildRun>()
  private closed = false
  private readonly coordinator: WorkCoordinator
  private readonly refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly notified = new Set<string>()
  private readonly archives = new WeakMap<Agent, SessionArchive>()

  constructor(private readonly ctx: Context, readonly workspace: StandardWorkspace, readonly graph: WorkGraphs,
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
        description: '接单或续办。用户明确给出项目名或编号时直接传入，已有任务可传任务号。新工作传 new_task=true。归属不明确时，正常返回候选。',
        schema: z.object({ intent: text, project: text.optional(), jid: text.optional(), new_task: z.boolean().optional() }).strict(),
        execute: async args => {
          const pending = this.opening.get(controller.id)
          if (pending) return pending
          const opening = this.intake(controller, args).finally(() => this.opening.delete(controller.id))
          this.opening.set(controller.id, opening)
          return opening
        },
      }),
      tool({
        name: 'work_agents',
        description: '查看本机已发现的执行者、可用协议及是否已在工作区启用。',
        schema: z.object({jid: text}).strict(),
        execute: async ({jid}) => {
          await this.workFor(controller, jid)
          return this.coordinator.listAgents()
        },
      }),
      tool({
        name: 'work_read_source',
        description: '只读核对已绑定项目的资料或任务过程材料，返回正文和版本哈希。',
        schema: z.object({jid: text, ref: text, offset:z.number().int().nonnegative().optional().describe('继续读取时填上一页的 next_offset')}).strict(),
        execute: async ({jid,ref,offset}) => {
          const {bound} = await this.workFor(controller, jid)
          if (ref.startsWith('资料/') && bound.projectDir) return this.workspace.readArtifact(bound.projectDir,ref,offset)
          if (ref.startsWith('过程材料/')) return this.workspace.readArtifact(bound.jobDir,ref,offset)
          throw new Error('请选择当前项目资料或本任务过程材料')
        },
      }),
      tool({
        name: 'work_import_inputs',
        description: '导入当前真人工作消息提供的 DSH 正式附件或 @绝对文件路径。先在本轮用 work_open 核对任务，仅传已打开的 jid。成功项返回过程材料 ref 可用于读回和派工；逐项报告失败原因。只复制明确提交的普通文件。',
        schema: z.object({jid: text}).strict(),
        execute: async ({jid}, signal) => {
          const work = await this.workFor(controller, jid)
          const current = humanRequest(controller)
          const receipt = this.graph.preferredProject(controller.id)
          if (!current || !receipt || receipt.messageId !== current.id ||
              receipt.jid !== work.jid || receipt.projectId !== work.bound.projectId) {
            return {status:'needs_open', next:'请对当前真人消息先用 work_open 核对工作归属，再导入本条消息指定的材料。'}
          }
          const source = receipt.inputMessageId ? humanRequest(controller, receipt.inputMessageId) : current
          if (!source) return {status:'needs_inputs', next:'原工作消息已无法核验，请重新上传或引用需要用到的文件。'}
          const assertCurrent = () => {
            if (signal.aborted || this.closed || this.ctx.agents.get(controller.id) !== controller ||
                this.controllerWorks.get(controller.id) !== work || humanRequest(controller)?.id !== current.id ||
                controller.inbox?.nextStep?.some(message => message.source.kind === 'user') ||
                controller.inbox?.nextTurn?.some(message => message.source.kind === 'user')) {
              throw new Error('当前消息或任务绑定已变化，请先核对最新工作归属')
            }
          }
          return importSessionInputs(work.bound.jobDir, source.text, source.attachments, controller.ctx.get('attachments'), signal, assertCurrent)
        },
      }),
      tool({
        name: 'work_capture_inventory',
        description: '仅当用户明确要求盘点当前会话所选目录的顶层文件时使用。把名称、大小和修改时间登记为当前任务的过程材料。不会读取文件内容、不会进入目录、不会跟随链接、不会删除、移动或归档任何文件。不得用它处理其他路径，项目或任务未打开时必须先请求选择。',
        schema: z.object({jid: text, scope: z.literal('current_session_root')}).strict(),
        execute: async ({jid}) => {
          const work = await this.workFor(controller, jid)
          const cwd = controller.session.header.cwd
          if (typeof cwd !== 'string') throw new Error('当前会话未选择可盘点的目录')
          return await captureCurrentSessionInventory(work.bound.jobDir, cwd)
        },
      }),
      tool({
        name: 'work_preview_archive',
        description: '按文件名预览将已选本机目录的顶层文件移入本任务的可恢复归档区。只有在用户要求归档时使用。逐项展示源目录、目标目录、文件和版本，并原样展示确认句，等待用户在本会话回复。',
        schema: z.object({jid: text, files: z.array(z.string().min(1).max(255)).min(1).max(archiveSelectionLimit)}).strict(),
        execute: async ({jid, files}) => {
          const context = await this.archiveContext(controller, jid)
          let archive = this.archives.get(controller)
          if (!archive) this.archives.set(controller, archive = new SessionArchive())
          return archive.preview(context, files, () => controller.session.snapshotEvents().length)
        },
      }),
      tool({
        name: 'work_archive_selected',
        description: '请求工作区执行当前版本的可恢复归档。只传预览编号，由工作区核验 DSH 本会话真人确认。核对工具回执，并报告逐项结果。',
        schema: z.object({jid: text, preview_id: z.string().regex(/^[0-9a-f]{24}$/u)}).strict(),
        execute: async ({jid, preview_id}, signal) => {
          const context = await this.archiveContext(controller, jid)
          const archive = this.archives.get(controller)
          if (!archive) return {status: 'needs_preview'}
          const currentWork = context.work
          return archive.execute(context, preview_id, (floor, command) => {
            if (signal.aborted || this.closed || this.ctx.agents.get(controller.id) !== controller ||
                this.controllerWorks.get(controller.id) !== currentWork ||
                controller.session.header.cwd !== context.cwd ||
                controller.inbox?.nextStep?.some(message => message.source.kind === 'user') ||
                controller.inbox?.nextTurn?.some(message => message.source.kind === 'user')) return undefined
            return archiveConfirmation(controller.session.snapshotEvents(), floor, command)
          })
        },
      }),
      tool({
        name: 'work_plan',
        description: '为已打开的任务登记当前执行图。每个节点必须声明执行来源和计划代理，依赖只可指向同一图中较早节点。',
        schema: z.object({ jid: text, nodes: z.array(z.object({ id: nodeId, title: text.describe('步骤的简短中文名称'), description: text.optional(), source: z.enum(['dsh', 'bridge', 'supervisor']),
          agent: text, depends_on: z.array(nodeId).optional() }).strict()).min(1).max(24),
          expected_version: z.number().int().nonnegative().describe('首次登记可省略或填 0。调整已有计划时传当前版本。').optional(), reason: text.optional() }).strict(),
        execute: async args => {
          const work = await this.lookupWork(controller, args.jid)
          if (!work) return needsTask
          const nodes: NodeInput[] = args.nodes.map(node => ({ id: node.id, title: node.title, ...(node.description ? {description:node.description} : {}), source: node.source, plannedAgent: node.agent,
            dependencies: node.depends_on ?? [] }))
          const existing=await this.graph.findGraph(work.jid)
          if (existing && existing.workRoot !== work.bound.jobDir) throw new Error('该任务图属于另一工作目录')
          if (existing && (args.expected_version === undefined || !args.reason)) {
            return { ...this.coordinator.view(existing),
              status:'current_plan', next:'这是当前计划。调整前请提供 expected_version 和具体 reason。' }
          }
          const graph=existing
            ? await this.graph.replaceDraftPlan(work.jid,{expectedVersion:args.expected_version!,nodes,reason:args.reason!})
            : await this.graph.createGraph({ jid: work.jid, title: work.bound.title, workRoot: work.bound.jobDir, nodes })
          return this.coordinator.view(graph)
        },
      }),
      tool({
        name: 'work_add_step',
        description: '追加任务所需的新步骤。说明原因、执行者与依赖。修正已读回的产物时，使用 work_return 登记退回并插入修订节点。',
        schema: z.object({jid: text, id: nodeId, title: text, source: z.enum(['dsh','bridge','supervisor']), agent: text,
          depends_on: z.array(nodeId), reason: text}).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          await this.graphFor(work)
          return this.coordinator.view(await this.graph.addNode(args.jid, {id: args.id, title: args.title, source: args.source,
            plannedAgent: args.agent, dependencies: args.depends_on}, args.reason))
        },
      }),
      tool({
        name: 'work_remove_step',
        description: '在当前计划版本中撤下一个重复或已无必要的从未启动步骤，保留原步骤和撤下理由供审计。',
        schema: z.object({jid:text,node_id:nodeId,reason:text,expected_version:z.number().int().positive()}).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          await this.graphFor(work)
          return this.coordinator.view(await this.graph.retireStep(args.jid,args.node_id,args.reason,args.expected_version))
        },
      }),
      tool({
        name: 'work_dispatch',
        description: '启动已就绪的 DSH 或本地代理节点，按计划中登记的执行者派工。主控验收节点用 work_accept 或 work_return 结算。',
        schema: z.object({ jid: text, node_id: nodeId, instruction: text.describe('说明本步骤的事实、验收标准和文件名。执行者应把产物直接放在 outputs/。'), input_refs: z.array(z.string().trim().min(1).max(300)).max(16).optional() }).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          try {
            const run = await this.coordinator.dispatch(work.bound, args.node_id, args.instruction, this.adapter(controller), args.input_refs)
            if (!('repeated' in run) || !run.repeated) this.scheduleRefresh(controller, work, args.node_id)
            return { node_id: args.node_id, run_id: run.id, protocol: run.protocol, repeated: 'repeated' in run && run.repeated === true }
          } catch (error) {
            void this.recoverController(controller)
            throw error
          }
        },
      }),
      tool({
        name: 'work_status',
        description: '读取当前任务图和实际运行记录。可用 refresh 查询在途 Bridge 运行或 DSH 子会话。',
        schema: z.object({ jid: text, refresh: z.boolean().optional() }).strict(),
        execute: async args => {
          const work = await this.lookupWork(controller, args.jid)
          if (!work) return needsTask
          return this.coordinator.taskView(work.bound, this.adapter(controller), args.refresh)
        },
      }),
      tool({
        name: 'work_inspect',
        description: '逐页核对已完成节点的登记产物。最后一项带 next_cursor 时用同一节点和该 cursor 继续；读完全部内容后可验收。',
        schema: z.object({ jid:text, node_id:nodeId, cursor:z.string().max(150).optional() }).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          return this.coordinator.inspect(work.bound, args.node_id, args.cursor, controller.id)
        },
      }),
      tool({
        name: 'work_accept',
        description: '为已就绪的主控检查节点登记验收。请选择完整读回、位于该步骤依赖链的版本。最终验收指向用户要求的实际工作稿，独立复核作为检查依据。',
        schema: z.object({ jid: text, review_node_id: nodeId, artifact_node_id: nodeId, reason: text }).strict(),
        execute: async args => this.completeReview(controller, args.jid, args.review_node_id, args.artifact_node_id, true, args.reason),
      }),
      tool({
        name: 'work_return',
        description: '发现已读回产物有遗漏或错误时使用。由已就绪的主控检查节点登记退回、指出依据、登记受控修订并改接后续依赖。有匹配且未启动的修订节点时，可复用该节点编号。',
        schema: z.object({ jid: text, review_node_id: nodeId, artifact_node_id: nodeId, reason: text,
          revision: z.object({ id: nodeId, title: text, source: z.enum(['dsh', 'bridge']), agent: text, redirect_nodes: z.array(nodeId).max(12).describe('选填。只指定仍待执行且直接依赖本次稿件或检查的步骤。').optional() }).strict() }).strict(),
        execute: async args => this.returnForRevision(controller, args),
      }),
      tool({
        name: 'work_reassign',
        description: '为已确认失败的 DSH 步骤准备一次新的原生尝试，省略 source 和 agent 即保留计划执行者。也可用 source=bridge 与可用 agent 显式转派。保留原运行与候选产物，准备后用 work_dispatch 启动；运行待核对时先刷新。也可改派未启动的 Bridge 步骤。',
        schema: z.object({ jid: text, node_id: nodeId, agent: text.optional(), reason: text,
          source: z.enum(['dsh', 'bridge']).optional() }).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          await this.graphFor(work)
          return this.graph.reassign(args.jid, args.node_id, args.agent, args.reason, args.source)
        },
      }),
      tool({
        name: 'work_stop',
        description: '请求停止一个在途节点；省略 node_id 时先冻结整项任务的新派工，再向全部已知运行发出停止并等待确认。',
        schema: z.object({ jid: text, node_id: nodeId.optional(), reason: text }).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          return await this.coordinator.stop(work.bound, args.node_id, args.reason, this.adapter(controller))
        },
      }),
      tool({
        name: 'work_deliver',
        description: '对已验收的最终节点执行宿主二次读回，并回写标准 AI Workspace 的本地交付检查点。',
        schema: z.object({ jid: text, final_node_id: nodeId, evidence: text }).strict(),
        execute: async args => {
          const work = await this.workFor(controller, args.jid)
          return await this.coordinator.deliver(work.bound, args.final_node_id, args.evidence)
        },
      }),
      tool({
        name: 'work_panel',
        description: '打开当前任务的本地实时流程图。链接只展示该任务的节点、运行与产物引用。',
        schema: z.object({ jid: text }).strict(),
        execute: async ({ jid }) => {
          const work = await this.lookupWork(controller, jid)
          if (!work) return needsTask
          return { jid, url: await this.coordinator.panelUrl(work.bound, this.adapter(controller)) }
        },
      }),
    ].map(entry => entry.name === 'work_open' ? entry : {
      ...entry,
      execute: async (args, signal) => {
        // Tool batches can carry work_open alongside a tool aimed at the old task.
        const opening = this.opening.get(controller.id)
        if (opening) {
          const result = await opening
          if (result.status === 'needs_selection') return result
        }
        const pending = this.graph.pendingIntake(controller.id)
        if (pending && !await this.restoreAfterSelection(controller, pending)) return this.selectionResponse(pending, pending.choices.reason)
        return entry.execute(args, signal)
      },
    })
  }

  private async archiveContext(controller: Agent, jid: string) {
    const work = await this.workFor(controller, jid)
    const cwd = controller.session.header.cwd
    if (controller.session.header.parentSession || typeof cwd !== 'string') throw new Error('请在主会话选择本机目录')
    return {jid, cwd, jobDir: work.bound.jobDir, workspaceRoot: this.workspace.root, work}
  }

  private async restoreAfterSelection(controller: Agent, pending: PendingWorkIntake): Promise<ControllerWork | undefined> {
    const before = intakeBinding.safeParse(pending.choices.session_binding)
    if (!before.success || before.data.session_id !== controller.id || controller.session.header.parentSession) return undefined
    // A pending selection intentionally blocks the previous binding. Only a later Core binding for this exact session can supersede it.
    const bound = await this.workspace.resumeSession(controller.id, this.graph.preferredProject(controller.id)).catch(() => undefined)
    if (!bound || (before.data.state === 'bound' && before.data.jid === bound.jid) || this.closed ||
        this.ctx.agents.get(controller.id) !== controller || !isDeepStrictEqual(this.graph.pendingIntake(controller.id),pending)) return undefined
    const current = this.controllerWorks.get(controller.id)
    const work = current?.jid === bound.jid && current.bound.projectId === bound.projectId && current.bound.jobDir === bound.jobDir
      ? current : {jid:bound.jid,controller:controller.id,bound}
    this.track(work)
    this.restoredWorks.set(controller.id, Promise.resolve(work))
    return work
  }

  private selectionResponse(pending: PendingWorkIntake, reason: string) {
    return {
      status:'needs_selection',
      intent:pending.request.text,
      reason,
      projects:(pending.choices.projects ?? []).map(project => ({id:project.project_id,name:project.name,aliases:project.aliases ?? []})),
      tasks:(pending.choices.tasks ?? []).map(task => ({id:task.job_id,title:task.title,project_ids:task.project_ids ?? []})),
      has_more_projects:pending.choices.has_more_projects ?? false,
      next: pending.choices.reason === 'no_task'
        ? '已确认项目，暂无可续办任务。用户要求新工作时用同一项目传 new_task=true。'
        : '向用户展示候选并请他选择项目、任务，或确认这是新工作。',
    }
  }

  private async intake(controller: Agent, args: { project?: string; jid?: string; new_task?: boolean }) {
    const human = humanRequest(controller)
    if (!human) return {status:'needs_user_request',next:'等待用户提交一条文字需求后再接单。'}
    const receipt = this.graph.preferredProject(controller.id)
    if (receipt?.messageId === human.id) {
      const current = await this.restore(controller.id)
      if (!current || current.jid !== receipt.jid) return {status:'needs_task',next:'会话已切换任务，请在新消息中明确要继续的任务。'}
      return this.openedResponse(current.bound)
    }
    const stored = this.graph.pendingIntake(controller.id)
    const recovered = stored?.choices.session_binding ? await this.restoreAfterSelection(controller, stored) : undefined
    const selected = stored && recovered ? exactSelection(human, stored) : undefined
    if (stored && recovered && replaysSelection(human, stored, recovered, selected)) {
      return this.openedWork(controller, recovered.bound, human.id, stored.request.id)
    }
    // Replaying a choice for a different project or task still belongs to the original intake.
    const pending = recovered && !selected ? undefined : stored
    const jobIds = idMatches(human.text, /\bJOB-\d+\b/gi)
    const projectIds = idMatches(human.text, /\bPRJ-\d+\b/gi)
    const matches = choiceMatches(human.text, stored?.choices.projects ?? [])
    const normalized = selectionText(human.text)
    const taskMatches = (pending?.choices.tasks ?? []).filter(task => normalized === task.title.trim().toLocaleLowerCase())
    const project = matches.length === 1 ? matches[0]!.project_id : projectIds[0] ??
      (args.project && human.text.toLocaleLowerCase().includes(args.project.toLocaleLowerCase()) ? args.project : undefined)
    const inheritedTask = pending?.choices.reason === 'choose_project_for_task'
      ? idMatches(pending.request.text, /\bJOB-\d+\b/gi)[0] : undefined
    const jid = jobIds[0] ?? taskMatches[0]?.job_id ?? inheritedTask
    const sameMessage = pending?.request.id === human.id
    const confirmedEmptyProject = sameMessage && pending?.choices.reason === 'no_task' && args.new_task && project
    if (sameMessage && !confirmedEmptyProject) return this.selectionResponse(pending, pending.choices.reason)
    const original = pending?.request ?? {id: human.id, text: human.text || '处理当前消息提供的附件'}
    const requestId = requestKey(controller.id, original.id)
    if (jobIds.length > 1 || taskMatches.length > 1 || matches.length > 1 || projectIds.length > 1) {
      const reason = jobIds.length > 1 || taskMatches.length > 1 ? 'multiple_tasks_selected' : 'multiple_projects_selected'
      const available = pending ?? {request: original, choices: {
        status: 'candidates' as const, match: 'ambiguous' as const, reason, intent: original.text,
        projects: projectIds.map(id => ({project_id: id, name: id})),
        tasks: jobIds.map(id => ({job_id: id, title: id})),
      }}
      this.graph.savePendingIntake(controller.id, available)
      return this.selectionResponse(available, reason)
    }
    if (pending && !jobIds.length && !taskMatches.length && !project) return this.selectionResponse(pending, pending.choices.reason)
    const bound = await this.workspace.open({sessionId:controller.id,intent:original.text,project,jid,requestId,
      newTask: Boolean(project && !jid && args.new_task)})
    if ('jid' in bound) {
      const confirmed = pending && exactSelection(human, pending)
      const inputMessageId = pending && confirmed &&
        replaysSelection(human, pending, {jid:bound.jid, controller:controller.id, bound}, confirmed)
        ? pending.request.id : undefined
      return this.openedWork(controller, bound, human.id, inputMessageId)
    }
    const selection = {request: original, choices:bound}
    this.graph.savePendingIntake(controller.id, selection)
    return this.selectionResponse(selection,bound.reason)
  }

  private openedWork(controller: Agent, bound: BoundWork, messageId: string, inputMessageId?: string) {
    this.graph.rememberProject(controller.id, bound.jid, bound.projectId, messageId, inputMessageId !== messageId ? inputMessageId : undefined)
    const current = { jid: bound.jid, controller: controller.id, bound }
    this.track(current)
    this.restoredWorks.set(controller.id, Promise.resolve(current))
    void this.recoverController(controller)
    return this.openedResponse(bound)
  }

  private openedResponse(bound: BoundWork) {
    return {
      status: 'opened',
      jid: bound.jid,
      title: bound.title,
      sources: bound.sources ?? [],
      next: '可在会话顶部查看任务流程图。需要登记步骤时，使用 work_plan。',
    }
  }

  private track(work: ControllerWork) {
    this.works.set(work.jid, work)
    this.controllerWorks.set(work.controller, work)
  }

  listAgents(probe = false) { return this.coordinator.listAgents(probe) }
  setAgent(id: string, enabled: boolean) { return this.coordinator.setAgent(id, enabled) }

  private async lookupWork(controller: Agent, jid: string): Promise<ControllerWork | undefined> {
    if (controller.session.header.parentSession || this.closed || this.ctx.agents.get(controller.id) !== controller) return undefined
    const restored = await this.restore(controller.id)
    if (this.closed || this.ctx.agents.get(controller.id) !== controller) return undefined
    // A concurrent explicit opening takes precedence over the in-flight restore.
    const active = this.controllerWorks.get(controller.id)
    const work = active ?? restored
    if (work?.jid !== jid) return undefined
    if (!active) this.track(work)
    return work
  }

  private async workFor(controller: Agent, jid: string): Promise<ControllerWork> {
    const work = await this.lookupWork(controller, jid)
    if (!work) throw new Error(needsTask.next)
    return work
  }

  private async graphFor(work: ControllerWork) {
    const graph = await this.graph.snapshot(work.jid)
    if (graph.workRoot !== work.bound.jobDir) throw new Error('该任务图属于另一工作目录')
    return graph
  }

  private async restore(sessionId: string): Promise<ControllerWork | undefined> {
    const active = this.controllerWorks.get(sessionId)
    if (active) return active
    let restore = this.restoredWorks.get(sessionId)
    if (!restore) {
      restore = this.workspace.resumeSession(sessionId, this.graph.preferredProject(sessionId)).then(bound => bound && {jid:bound.jid,controller:sessionId,bound})
      this.restoredWorks.set(sessionId, restore)
      void restore.then(
        value => { if (!value && this.restoredWorks.get(sessionId) === restore) this.restoredWorks.delete(sessionId) },
        () => { if (this.restoredWorks.get(sessionId) === restore) this.restoredWorks.delete(sessionId) },
      )
    }
    return restore
  }

  /** Read the persisted graph without waking or reconciling workers. */
  async flowSnapshot(sessionId: SessionId): Promise<{state:'unbound'} | {state:'bound'; jid:string; snapshot:PanelSnapshot}> {
    const work = await this.restore(sessionId)
    if (!work) return {state:'unbound'}
    return {state:'bound',jid:work.jid,snapshot:await this.coordinator.taskView(work.bound)}
  }

  async recoverController(controller: Agent): Promise<void> {
    if (controller.session.header.parentSession) return
    try {
      const restored = await this.restore(controller.id)
      if (!restored || this.closed || this.ctx.agents.get(controller.id) !== controller) return
      const current = this.controllerWorks.get(controller.id)
      if (current && (current.jid !== restored.jid || current.bound.projectId !== restored.bound.projectId)) return
      const work = current ?? restored
      this.track(work)
      const graph = await this.graph.findGraph(work.jid)
      if (graph && graph.workRoot !== work.bound.jobDir) throw new Error('该任务图属于另一工作目录')
      for (const node of Object.values(graph?.nodes ?? {})) {
        if (!this.owns(controller, work)) break
        if (node.status === 'dispatching' && node.source === 'dsh' && node.dispatchKey) {
          const id = workerId(node.dispatchKey)
          const cwd = join(work.bound.jobDir,'.workspace','local-work','attempts',node.id,String(node.attempt))
          const report = await this.nativeReport(id, node.dispatchKey, cwd)
          if (report && report.parent === controller.id) {
            await this.graph.recordRun(work.jid, node.id, node.dispatchKey, {id,source:'dsh',agent:'DSH 子代理',protocol:'DSH 子会话'})
            this.scheduleRefresh(controller, work, node.id)
          }
        } else if (node.status === 'dispatching' && node.source === 'bridge') {
          this.scheduleRefresh(controller, work, node.id)
        } else if (node.run && ['running','stopping'].includes(node.status)) {
          this.scheduleRefresh(controller, work, node.id)
        } else if (node.run && ['succeeded','failed','stopped'].includes(node.status)) {
          this.notify(controller, work, node)
        }
      }
    } catch (error) {
      this.ctx.logger.warn('AI Workspace 恢复会话 %s：%s', controller.id, String(error))
    }
  }

  private async completeReview(controller: Agent, jid: string, reviewNodeId: string, artifactNodeId: string, accepted: boolean, reason: string) {
    const work = await this.workFor(controller, jid)
    const artifact = (await this.graphFor(work)).nodes[artifactNodeId]
    if (!artifact?.observed) throw new Error('请先用 work_inspect 读回该节点当前全部产物')
    return this.graph.completeSupervisor(jid, reviewNodeId, artifactNodeId, artifact.observed.hashes, artifact.observed.evidence, accepted, reason)
  }

  private async returnForRevision(controller: Agent, args: { jid: string; review_node_id: string; artifact_node_id: string; reason: string;
    revision: { id: string; title: string; source: 'dsh' | 'bridge'; agent: string; redirect_nodes?: string[] } }) {
    const work = await this.workFor(controller, args.jid)
    const artifact = (await this.graphFor(work)).nodes[args.artifact_node_id]
    if (!artifact?.observed) throw new Error('请先用 work_inspect 读回该节点当前全部产物')
    return this.graph.returnWithRevision(args.jid, args.review_node_id, args.artifact_node_id, artifact.observed.hashes, artifact.observed.evidence, {
      id: args.revision.id, title: args.revision.title, source: args.revision.source, plannedAgent: args.revision.agent,
      revisionOf: args.artifact_node_id, redirects: args.revision.redirect_nodes ?? [], reason: args.reason,
    })
  }

  /** Refresh in the host, not through the panel, and wake the owning controller when a real run reaches a terminal state. */
  private scheduleRefresh(controller: Agent, work: ControllerWork, nodeId: string, retry = 0, unconfirmedPolls = 0): void {
    if (this.closed) return
    const key = `${controller.id}:${work.jid}:${nodeId}`
    const existing = this.refreshTimers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(async () => {
      this.refreshTimers.delete(key)
      if (!this.owns(controller, work)) return
      try {
        const graph = await this.coordinator.refresh(work.bound, this.adapter(controller))
        const node = graph.nodes[nodeId]
        if (node?.status === 'dispatching' && node.source === 'bridge' && unconfirmedPolls < 5) {
          return this.scheduleRefresh(controller, work, nodeId, 0, unconfirmedPolls + 1)
        }
        if (node && ['running','stopping'].includes(node.status)) {
          if (node.reason && graph.events.some(event => event.dedupeKey === `awaiting:${node.run?.id}`)) this.notify(controller, work, node)
          return this.scheduleRefresh(controller, work, nodeId)
        }
        if (!node || this.closed || !this.owns(controller, work)) return
        this.notify(controller, work, node)
      } catch (error) {
        this.ctx.logger.warn('aiws-next could not refresh work node %s: %s', nodeId, String(error))
        // A transient bridge/MCP failure is not a worker failure. Keep monitoring while the host is alive, with a small cap.
        if (this.closed) return
        const backoff = Math.min(30_000, 2_000 * 2 ** Math.min(retry + 1, 4))
        const again = setTimeout(() => { this.refreshTimers.delete(key); this.scheduleRefresh(controller, work, nodeId, retry + 1, unconfirmedPolls) }, backoff)
        again.unref(); this.refreshTimers.set(key, again)
      }
    }, 2_000)
    timer.unref()
    this.refreshTimers.set(key, timer)
  }

  private owns(controller: Agent, work: ControllerWork): boolean {
    return this.works.get(work.jid) === work && this.controllerWorks.get(controller.id) === work
      && this.ctx.agents.get(controller.id) === controller
  }

  private notify(controller: Agent, work: ControllerWork, node: WorkNode) {
    const id = MessageId(`aiws-work-status:${work.jid}:${node.id}:${node.run?.id ?? node.dispatchKey ?? 'none'}:${node.status}`)
    const scopedId = controller.id + ':' + id
    if (this.notified.has(scopedId) || controller.inbox?.nextTurn.some(message => message.id === id)
      || controller.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === id)) return
    controller.followup(freezeMessage({ id, role: 'user',
      content: [{ type: 'text', text: `任务 ${work.jid} 的节点“${node.title}”状态：${node.status}。${node.reason ?? (node.status === 'dispatching' ? '派工回执待核实，请避免重复派工。' : '')} ${node.artifacts.length ? '请用 work_inspect 核对登记产物。' : ''}` }],
      source: { kind: 'aiws-next', form: 'relay' } }))
    this.notified.add(scopedId)
  }

  async workerDirectory(agent: Agent): Promise<string> {
    const match = /^aiws-work-exec:([^:]+):([^:]+):(\d+)$/.exec(agent.id)
    const parent = agent.session.header.parentSession
    if (!match || !parent || agent.session.header.agentPreset !== WORK_STEP_PRESET) throw new Error('子会话没有有效的步骤身份')
    const dispatchKey = match[0].slice(childPrefix.length)
    const jid = match[1]!
    const nodeId = match[2]!
    const allocation = this.allocated.get(agent.id)
    const run = this.children.get(agent.id)
    const bound = await this.restore(parent)
    if (!jid || !nodeId || bound?.jid !== jid || (allocation && allocation.owner !== parent)) throw new Error('子会话的主控没有绑定该任务')
    const attempt = await this.graph.attempt(jid, nodeId)
    const node = attempt.node
    if (node.source !== 'dsh' || node.dispatchKey !== dispatchKey ||
      (node.status === 'dispatching' ? !(allocation || run?.owner === parent) : node.run?.id !== agent.id)) throw new Error('步骤未派给这个子会话')
    const directory = await realpath(attempt.attemptDirectory)
    if (directory !== agent.session.header.cwd || (allocation && allocation.cwd !== directory)) throw new Error('子会话目录与步骤派工不一致')
    return directory
  }

  private async nativeReport(id: SessionId, dispatchKey: string, cwd: string) {
    const live = this.ctx.agents.get(id)
    if (live) return this.childHistory(live.session.header, live.session.snapshotEvents(), id, dispatchKey, cwd)
    const persistence = this.ctx.get('sessionPersistence')
    if (!persistence || !await persistence.stat(id)) return undefined
    const handle = await persistence.open(id, 'read')
    try {
      return this.childHistory(handle.header, (await handle.read()).events, id, dispatchKey, cwd)
    } finally { await handle.close() }
  }

  private childHistory(header: SessionHeader, events: readonly SessionEvent[], id: SessionId, dispatchKey: string, cwd: string) {
    if (header.id !== id || header.cwd !== cwd || header.origin !== 'subagent' ||
      header.isSeeded || header.agentPreset !== WORK_STEP_PRESET || !header.parentSession) return undefined
    const matches = (message: {id: string; source: {kind: string}}) =>
      message.id === MessageId(`aiws-work:${dispatchKey}`) && message.source.kind === 'aiws-next'
    const submitted = events.findIndex(event => event.type === 'user/message' && matches(event.data))
    if (submitted < 0) {
      return events.some(event => event.type === 'agent/inbox/spliced' && event.data.inserted.some(matches))
        ? {parent:header.parentSession,end:undefined} : undefined
    }
    const lastBefore = events.slice(0, submitted).findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    const boundaries = events.slice(submitted + 1).filter(event => event.type === 'turn/start' || event.type === 'turn/end')
    const lastAfter = boundaries[0]
    // The submitted message belongs to the already-open turn. A terminal fact
    // from a different or subsequently resumed turn cannot settle this attempt.
    const end = lastBefore?.type === 'turn/start' && boundaries.length === 1 && lastAfter?.type === 'turn/end'
      && lastAfter.data.turn === lastBefore.data.turn ? lastAfter.data.reason : undefined
    return { parent: header.parentSession, end }
  }

  /** DSH terminal events describe execution. The coordinator separately verifies submitted files. */
  private adapter(controller: Agent): NativeAdapter {
    return {
      start: async work => {
        const sessionId = workerId(work.dispatchKey)
        const presets = this.ctx.get('agentPresets') as { mount(ctx: Context, preset: string): Promise<unknown> } | undefined
        if (!presets) throw new Error('当前 DSH 宿主未提供步骤预设')
        const model = controller.model.current()
        if (!model) throw new Error('当前主控没有可用于步骤执行的模型')
        this.allocated.set(sessionId, {owner:controller.id,cwd:work.cwd})
        try {
          const child = await this.ctx.agents.withInitiator(controller, () => this.ctx.agents.create({ sessionId,
            meta: { cwd: work.cwd, parentSession: controller.id, origin: 'subagent', delegationDepth: (controller.session.header.delegationDepth ?? 0) + 1,
              agentPreset: WORK_STEP_PRESET },
            agentOptions: {provider:model.provider,model:model.model,reasoningEffort:model.reasoningEffort},
            setup: async agentCtx => { await presets.mount(agentCtx, WORK_STEP_PRESET) },
          }))
          try { await this.workerDirectory(child.agent) } catch (error) {
            await child.dispose()
            throw error
          }
          const run: ChildRun = { handle: child, owner: controller.id }
          this.children.set(child.agent.id, run)
          child.agent.followup(freezeMessage({ id: MessageId(`aiws-work:${work.dispatchKey}`), role: 'user', content: [{ type: 'text', text: work.prompt }],
            source: { kind: 'aiws-next', form: 'relay' } }))
          void child.agent.whenIdle().then(
            () => { run.settled = true },
            () => { run.settled = true },
          )
          await this.ctx.get('sessionPersistence')?.flush()
          return { id: child.agent.id, protocol: 'DSH 子会话' }
        } finally {
          this.allocated.delete(sessionId)
        }
      },
      inspect: async (id,cwd) => {
        if (!id.startsWith(childPrefix)) return { status: 'unknown', result: '运行编号不属于 DSH 工作步骤。' }
        const run = this.children.get(id)
        if (run?.owner === controller.id && run.handle.agent.session.header.cwd === cwd) {
          if (run.error) return { status: 'failed', result: '', error: run.error }
          if (!run.settled) return { status: 'running', result: 'DSH 子会话正在执行。' }
        }
        const report = await this.nativeReport(id as SessionId, id.slice(childPrefix.length), cwd)
        if (report?.end && report.parent === controller.id) {
          if (report.end.kind === 'completed') return { status: 'succeeded', result: 'DSH 已结束执行，正在核对产物。' }
          if (report.end.kind === 'error') return { status: 'failed', result: '', error: report.end.error.message }
          if (report.end.kind === 'aborted' && report.end.reason?.kind === 'disposed') {
            return { status: 'failed', result: '', error: 'DSH 子会话已释放，原运行已终止。可保留记录后重试或转派。' }
          }
        }
        return { status: 'unknown', result: 'DSH 子会话是否已结束待核对；请核对原运行。' }
      },
      cancel: async id => {
        const run = this.children.get(id)
        if (!run || run.owner !== controller.id) throw new Error('DSH 子会话句柄暂不可得，停止待确认')
        await run.handle.dispose()
        run.error = '已停止 DSH 子会话'
      },
    }
  }
}
