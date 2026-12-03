import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import { mkdir, realpath } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { homedir } from 'node:os'
import { z } from 'zod'
import type { FlowFile, FlowMaterial, FlowTask, TaskSnapshot } from '../office-client/contract.ts'
import { OfficeBridge } from './bridge.ts'
import { CoreOffice, type CoreTask } from './core.ts'
import { coordinatorPlan, OfficeEngine, OfficeError, stepReason, stepStatus, type DeliveryReceipt, type Dispatch, type OfficeArtifact, type OfficeMaterial, type OfficeTask, type StepSpec } from './engine.ts'
import { fastTextReviewPrefix, fastTextWritePrefix, isFastTextReview, isFastTextWrite, leaf, OfficeFiles, pinFile, readRegularFile, sha256 } from './files.ts'
import { OfficeLedger, type AttachmentPart, type HumanMessage, type PendingIntake } from './ledger.ts'
import { OfficeMaterials, type MaterialInput, type OfficeAttachmentRef } from './materials.ts'
import { NativeOffice, officeMessage, storedSession } from './native.ts'
import { answerBatch, controlLabels, firstProjects, moreProjects, nextProjectOffset, projectLabel, projectQuestion, questionBatch, rankProjects } from './questions.ts'
import { workerReport } from './report.ts'

const name = z.string().trim().min(1).max(210)
const short = z.string().trim().min(1).max(1000)
const instruction = z.string().trim().min(1).max(9000)
const key = z.string().trim().regex(/^[a-zA-Z][\w-]{0,60}$/u)
const jidSchema = z.string().trim().regex(/^JOB-[0-9]+$/u)
const revision = z.number().int().positive()
const ref = z.object({ stepId: key, key }).strict()
const inputRef = ref.extend({ versionId: z.string().regex(/^[a-f0-9]{64}$/u).optional() })
const step = z.object({
  id: key, title: short, instructions: instruction,
  executor: z.object({ kind: z.enum(['dsh', 'bridge']), agentId: key.optional() }).strict(),
  dependencies: z.array(key).max(30), materials: z.array(key).max(30),
  outputs: z.array(z.object({ key, kind: z.enum(['file', 'text']), filename: name.optional() }).strict()).max(20),
  inputs: z.array(inputRef).max(30).optional(), review: z.array(inputRef).max(30).optional(),
  when: z.object({ stepId: key, verdict: z.enum(['pass', 'revise', 'missing']) }).strict().optional(),
}).strict()
const plan = z.object({
  jid: jidSchema, revision, reason: short, steps: z.array(step).max(40).optional(),
  delivery: z.object({ mode: z.enum(['draft', 'formal']), outputs: z.array(ref).min(1).max(20) }).strict().optional(),
}).strict()
const textFormats = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml'])
function nativeCompatible(filename: string) {
  const extension = extname(filename).toLowerCase()
  return !extension || textFormats.has(extension)
}

const material = z.object({
  source: z.enum(['attachment', 'path', 'project']),
  name, reference: z.string().trim().max(1000), replace: key.optional(),
}).strict()

const fastText = z.object({
  filename: name,
  instructions: instruction,
}).strict()

function singleTextFileRequest(intent: string, filename: string) {
  if (/\b(?:xlsx|xls|docx|doc|pptx|ppt|pdf|zip)\b|(?:模板|教案|课件|多(?:个|份)?文件|文件夹|压缩包)/iu.test(intent)) return false
  if (/(?:修复|修改|编译|部署|运行|执行|重跑|运行完|安装|提交|合并).{0,16}(?:代码|源码|服务|测试|命令|脚本|程序|分支|补丁)|(?:运行|执行|测试|部署)结果|(?:发送|发到|上传|发布).{0,12}(?:飞书|邮箱|群聊|网站|服务器)|\b(?:deploy|compile|run (?:the )?(?:tests?|command)|push to|send to|fix (?:the )?code)\b/iu.test(intent)) return false
  if (/(?:命令|终端|shell|指定(?:软件|应用)|Excel|Word|PowerPoint).{0,24}(?:验证|核验|制作|读取|打开)|(?:验证|核验).{0,24}(?:命令|终端|shell|指定(?:软件|应用)|Excel|Word|PowerPoint)/iu.test(intent)) return false
  // Check the suffix at its actual character position. Chinese prose can
  // touch either side of a filename, e.g. “将「正文」保存为通知.txt，…”.
  const normalized = intent.normalize('NFC')
  const target = filename.normalize('NFC')
  const mentions = [...normalized.matchAll(/\.[a-z][a-z0-9]{0,7}\b/giu)]
  if (!mentions.length) return /(?:纯文本|文本文件|\.txt\b|text file)/iu.test(normalized)
  return mentions.every(match => {
    const end = match.index + match[0].length
    const start = end - target.length
    if (start < 0 || normalized.slice(start, end) !== target) return false
    return start === 0 || !/[\p{L}\p{N}_./\\-]/u.test(normalized[start - 1]!)
      || /(?:存为|存成|写入|保存为|保存成|命名为|输出为|生成为|生成|制作|创建|名为|叫作|叫做|是|为)$/u.test(normalized.slice(0, start))
  })
}

function requestsFormalIndependentReview(intent: string) {
  // Quoted file contents cannot authorize a workflow.
  const request = intent.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/gu, ' ')
  if (/(?:草稿|初稿|非正式|无需|不必|不用|不要|不需|暂不|免于).{0,12}(?:复核|审校|审阅|审核|正式)|(?:只要|仅需|仅要|只出|交付)(?:初稿|草稿)|\b(?:draft|skip review|without review)\b/iu.test(request)) return false
  return /正式(?:版|稿|交付)|交付定稿|\bfinal\b/iu.test(request)
    && /复核|审校|审核|审阅|校对|\breview(?:er)?\b/iu.test(request)
    && /独立|另(?:一|外)|不同|分开|分别|\b(?:independent|separate|different)\b/iu.test(request)
}

function requiresNamedExecutor(intent: string) {
  const request = intent.replace(/\bDSH\s*(?:原生)?\s*(?:子代理|代理|执行者)/giu, 'DSH')
  return /\b(?:codex|kimi|opencode|antigravity|claude|gemini)\b|(?:本地|外部|Bridge|桥接)(?:代理|执行者)|(?:指定|使用|交给).{0,24}(?:代理|执行者)/iu.test(request)
}

function canonicalStep(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalStep).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalStep(record[key])}`).join(',')}}`
}

/** Native capability markers are host-owned. Restore one only for an unchanged
 * coordinator step, so copying work_status cannot accidentally re-run it. */
function sameTrustedStep(previous: StepSpec, proposed: StepSpec) {
  const editable = ({ title: _title, native: _native, trustedReviewRequirements: _requirements, ...step }: StepSpec) => step
  return canonicalStep(editable(previous)) === canonicalStep(editable(proposed))
}

export interface OfficeConfig {
  workspaceRoot?: string
  launcher?: string
  bridgeServer?: string
  materialRoots?: string[]
}

export interface ToolSpec<S extends z.ZodType = z.ZodType> {
  name: string
  description: string
  schema: S
  execute(raw: unknown, signal: AbortSignal): Promise<unknown>
}
function tool<S extends z.ZodType>(toolName: string, description: string, schema: S, run: (args: z.output<S>, signal: AbortSignal) => unknown): ToolSpec<S> {
  return { name: toolName, description, schema, async execute(raw, signal) { return run(schema.parse(raw), signal) } }
}

function planOnly(text: string) {
  // An explicit hold takes precedence over automation requested for a later stage.
  const request = text.replace(/(?:无需|不必|不用|不需要|不要)(?:先[^。；，,\n]{0,12}(?:计划|方案)|等我(?:确认|同意|批准))/gu, '')
  if (/(?:暂不|先别|先不要|暂时不要)(?:执行|开工|开始)|(?:等我|待我|经我)(?:确认|同意|批准)|(?:确认|批准)后再(?:直接)?(?:执行|开工)|\b(?:plan only|wait for my (?:approval|confirmation))\b/iu.test(request)) return true
  if (/(?:然后|随后|接着|并|再)直接(?:执行|开工)|计划(?:登记|保存|排好)后(?:自动|直接)(?:执行|开工)/u.test(request)) return false
  return /先[^。；，,\n]{0,16}(?:看|给|展示|审)[^。；，,\n]{0,12}计划(?!表)|(?:只|仅)[^。；，,\n]{0,6}(?:要|看|做|给|提供)(?:一份|一个)?计划(?!表)|(?:show|review)[^.!?\n]{0,30}plan[^.!?\n]{0,20}before (?:you )?(?:start|execute)/iu.test(request)
}
const requestsNew = (text: string) => /新试单|新(?:交办|任务)|另(?:开|建|起)|new (?:task|request)/iu.test(text)
const changesMaterial = (text: string) => /替代|替换|换成|更新|补(?:件|发|充)|replace|updated/iu.test(text)
const commands = {
  pause: /(?:暂停|停一下|先停|pause)/iu,
  continue: /(?:按.{0,18}计划.{0,6}(?:开始|执行)|(?:可以|请|现在)(?:开始|执行|继续)|^(?:(?:好|可以)[，, ]+)?(?:开始|开始吧|执行|继续)[。！!\s]*$|恢复执行|继续(?:执行|处理|这项|这个)|^start\b|^(?:resume|continue)\b)/iu,
  stop: /(?:停止(?:这|该|当前)?(?:项)?任务|终止(?:这|该|当前)?(?:项)?任务|取消(?:任务|这项)|^stop\b|^cancel\b)/iu,
} as const
type Command = keyof typeof commands
function approved(text: string, command: Command, jid: string) {
  const taskIds = [...text.matchAll(/\bJOB-[0-9]+\b/giu)]
  if (taskIds.some(match => match[0].toUpperCase() !== jid)) return false
  if (/(?:选项|选择卡|按钮|等我选|供我选|是否|要不要|能否|如果|假如|要是|\b(?:option|button|whether|if)\b|[？?])/iu.test(text)) return false
  const negated = /(?:不(?:要|必)?|别|勿)\s*(?:继续|执行|开始|暂停|停止|终止|取消)/u.test(text)
  return commands[command].test(text) && !negated && !(command === 'continue' && planOnly(text))
}

// The optional tail distinguishes UI question instances. Only the bound task,
// its revision and the option actually selected identify a control action.
const controlId = /^control:(JOB-[0-9]+):([1-9][0-9]*)(?::[^:\s]+)?$/u
const legacyPauseControl = /^(?:先)?暂停 (JOB-[0-9]+)$/u
const optionAction = (label: string) => label.replace(/\s*(?:（推荐）|\(Recommended\))$/iu, '')
const controlCommand = (label: string, jid: string): Command | undefined => {
  label = optionAction(label)
  if (label === controlLabels.continue) return 'continue'
  if (label === controlLabels.pause || label === '暂停' || label === '暂停 ' + jid || label === '先暂停 ' + jid) return 'pause'
  if (label === controlLabels.stop) return 'stop'
}

function allowedControl(task: OfficeTask, command: Command) {
  if (task.phase === 'active') return command === 'pause' || command === 'stop'
  if (task.phase === 'awaiting-authorization' || task.phase === 'paused') return command === 'continue' || command === 'stop'
  return false
}

function asHuman(message: UserMessage): HumanMessage | undefined {
  if (message.source.kind !== 'user') return
  return {
    id: message.id, text: message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n'),
    attachments: message.content.filter((part): part is AttachmentPart => (part.type === 'file' || part.type === 'image') && 'attachment' in part),
  }
}

function toMaterial(input: OfficeMaterial, superseded = false): FlowMaterial {
  return { id: input.id, name: input.name, source: input.source, reference: input.reference, state: input.status,
    version: input.version, reason: [input.reason, input.remedy].filter(Boolean).join(' ') || undefined, superseded }
}

function toFile(artifact: OfficeArtifact): FlowFile {
  return { id: artifact.versionId, name: basename(artifact.location), version: artifact.versionId, sha256: artifact.sha256, path: artifact.location }
}

function planSummary(task: OfficeTask): string | undefined {
  if (!task.plan) return
  const current = task.plan.stepIds.map(id => task.steps.find(step => step.id === id)!).filter(Boolean)
  const outputs = task.plan.delivery?.outputs.map(ref => `${ref.stepId}/${ref.key}`).join('、')
  const lines = [
    `计划 ${task.plan.revision} · ${task.plan.reason}`,
    ...current.map(step => {
      const executor = step.spec.executor.kind === 'dsh' ? 'DSH 子代理' : step.spec.executor.agentId ?? '本地代理'
      const dependencies = step.spec.dependencies.length ? `，前置 ${step.spec.dependencies.join('、')}` : ''
      const produced = step.spec.outputs.length ? `，产出 ${step.spec.outputs.map(output => output.filename ?? output.key).join('、')}` : ''
      const review = step.spec.review?.length ? '，独立复核' : ''
      return `${step.spec.id} · ${step.spec.title} · ${executor}${dependencies}${produced}${review}`
    }),
    outputs ? `交付 ${task.plan.delivery!.mode === 'formal' ? '正式版' : '初稿'} · ${outputs}` : undefined,
    task.phase === 'awaiting-authorization' ? '状态 · 已展示计划，等待你的明确放行。' : undefined,
  ].filter((line): line is string => Boolean(line))
  return lines.join('\n')
}

export function projectTask(task: OfficeTask, title?: string): FlowTask {
  const current = new Set(task.plan?.stepIds)
  const now = new Map(task.steps.filter(step => current.has(step.id)).map(step => [step.spec.id, step.id]))
  const latestDelivery = task.receipts.at(-1)
  return {
    id: task.id, projectId: task.projectId, title: title || task.id, revision: task.revision,
    phase: task.phase,
    waiting: task.phase === 'awaiting-authorization' ? '计划尚未授权执行' : latestDelivery?.reason,
    planRevision: task.plan?.revision, planReason: task.plan?.reason, planHistory: task.planHistory.map(p => ({ revision: p.revision, reason: p.reason, stepIds: p.stepIds })),
    materials: [...task.materials.map(input => toMaterial(input)), ...task.materialHistory.map(input => toMaterial(input, true))],
    steps: task.steps.map(step => {
      const last = step.attempts.at(-1)
      const historical = !current.has(step.id)
      const lastPlan = [...task.planHistory, ...(task.plan ? [task.plan] : [])].findLast(plan => plan.stepIds.includes(step.id))
      const dependencies = step.spec.dependencies.map(id => historical
        ? lastPlan?.stepIds.find(candidate => task.steps.find(node => node.id === candidate)?.spec.id === id) ?? id
        : now.get(id) ?? id)
      return {
        id: step.id, title: step.spec.title, role: step.spec.review?.length ? '复核' : '执行', state: stepStatus(task, step),
        plannedAgent: step.spec.executor.kind === 'dsh' ? 'DSH 子代理' : step.spec.executor.agentId ?? '本地代理',
        dependencies, historical, supersededBy: step.replacedBy,
        retryOf: step.spec.when?.verdict === 'revise' ? now.get(step.spec.when.stepId) : undefined, instruction: step.spec.instructions, reason: stepReason(task, step),
        inputs: last ? [
          ...last.dispatch.materials.map(input => ({ name: input.name, version: input.version, state: input.status })),
          ...[...new Map([...last.dispatch.artifacts, ...last.dispatch.reviewArtifacts].map(input => [input.versionId, input])).values()]
            .map(input => ({ name: basename(input.location), version: input.versionId })),
        ] : task.materials.filter(input => step.spec.materials.includes(input.id)).map(input => ({ name: input.name, version: input.version, state: input.status })),
        attempts: step.attempts.map(attempt => ({
          id: attempt.dispatch.identity.attemptId, state: attempt.state, runId: attempt.actual?.runId,
          agent: attempt.actual?.agentId, protocol: attempt.actual?.connection, startedAt: attempt.actual?.startedAt,
          endedAt: attempt.endedAt, cancelable: attempt.actual?.canCancel, reason: attempt.reason, summary: attempt.summary,
          files: attempt.artifacts.map(toFile), review: attempt.review && {
            verdict: attempt.review.verdict, version: attempt.review.inspected.map(item => item.versionId).join('、'),
            issues: (attempt.review.issues ?? []).map(issue => ({ item: issue.item, evidence: issue.evidence, action: issue.action })),
          },
        })),
      }
    }),
    deliveries: task.receipts.map(receipt => ({
      id: receipt.id, grade: receipt.mode, state: receipt.status, at: receipt.createdAt, files: receipt.artifacts.map(toFile),
      review: receipt.reviews.map(review => review.verdict).join('、') || undefined,
      pending: receipt.reviews.flatMap(review => review.pending ?? []), reason: receipt.reason, conversationId: receipt.sessionId,
    })),
  }
}

export class OfficeHost {
  private readonly current = new Map<string, Agent>()
  private readonly sessionWork = new Map<string, Promise<void>>()
  private readonly ticks = new Map<string, NodeJS.Timeout>()
  private readonly pumping = new Map<string, { requested: boolean }>()
  private readonly receiptWaits = new Map<string, { owner: Agent; finish: () => void }>()
  private readonly controlling = new Map<string, Promise<void>>()
  private closed = false
  private constructor(
    readonly ctx: Context, readonly core: CoreOffice, readonly files: OfficeFiles,
    readonly ledger: OfficeLedger, readonly materials: OfficeMaterials, readonly bridge: OfficeBridge,
    readonly native: NativeOffice,
  ) {}

  private engine!: OfficeEngine

  static async create(ctx: Context, config: OfficeConfig) {
    const workspace = config.workspaceRoot || process.env.AIWS_WORKSPACE
    const launcher = config.launcher || process.env.AIWS_CORE_LAUNCHER || process.env.AIWS_MCP_LAUNCHER
    if (!workspace || !launcher) throw new Error('请在 DSH 的 aiws-next 插件配置中设置 workspaceRoot 和 launcher。')
    const canonical = await realpath(workspace)
    const location = join(canonical, '.workspace', 'next-office')
    await mkdir(location, { recursive: true, mode: 0o700 })
    if (await realpath(location) !== location) throw new Error('办公状态目录不可信')
    const core = new CoreOffice({ workspace: canonical, launcher })
    const ledger = new OfficeLedger(join(location, 'admission'))
    const files = new OfficeFiles(location)
    const roots = [...(config.materialRoots ?? []), canonical, join(homedir(), 'Downloads'), join(homedir(), 'Desktop')]
    const store = new OfficeMaterials({ root: join(location, 'materials'), core, allowedRoots: roots,
      attachments: reference => OfficeHost.readAttachment(ctx, ledger, reference) })
    const bridge = new OfficeBridge(files, { read: () => ledger.settings(), update: change => ledger.editSettings(change) }, config.bridgeServer)
    const host = new OfficeHost(ctx, core, files, ledger, store, bridge, new NativeOffice(ctx, files))
    host.engine = new OfficeEngine(core, {
      available: dispatch => host.availability(dispatch),
      start: dispatch => host.start(dispatch),
      inspect: (dispatch, actual) => dispatch.step.executor.kind === 'bridge' ? bridge.inspect(dispatch, actual) : host.native.inspect(dispatch),
      cancel: (dispatch, actual) => dispatch.step.executor.kind === 'bridge' ? bridge.cancel(dispatch, actual) : host.native.cancel(dispatch),
    }, files, {
      find: receipt => host.findReceipt(receipt),
      present: receipt => host.presentReceipt(receipt),
    })
    return host
  }

  dispose() {
    this.closed = true
    for (const wait of this.receiptWaits.values()) wait.finish()
    for (const timer of this.ticks.values()) clearTimeout(timer)
    this.ticks.clear()
    this.core.close()
  }

  private static async readAttachment(ctx: Context, ledger: OfficeLedger, ref: OfficeAttachmentRef) {
    const store = ctx.get('attachments')
    if (!store) return
    const human = (await ledger.session(ref.sessionId)).messages.find(message => message.id === ref.messageId)
    const item = human?.attachments.find(item => item.attachment.attachmentId === ref.attachmentId)
    if (!item || item.attachment.bytes > 32 * 1024 * 1024) return
    if (item.type === 'image') return (await store.readImage(item.attachment)).data
    const chunks: Uint8Array[] = []
    let count = 0
    for await (const chunk of store.readFileStream(item.attachment)) {
      count += chunk.byteLength
      if (count > item.attachment.bytes) throw new Error('附件长度无法核验')
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    const digest = item.attachment.attachmentId.replace(/^sha256:/u, '')
    if (bytes.byteLength !== item.attachment.bytes || sha256(bytes) !== digest) throw new Error('附件版本无法核验')
    return bytes
  }

  async record(agent: Agent, message: UserMessage) {
    const human = asHuman(message)
    if (!human) return
    await this.ledger.editSession(agent.id, state => {
      if (state.messages.some(item => item.id === human.id)) return
      state.messages.push(human)
      if (state.messages.length > 40) state.messages = state.messages.filter((item, index) =>
        item.id === state.pending?.message.id || index >= state.messages.length - 32)
    })
  }

  async restore(agent: Agent) {
    const bound = await this.core.session(agent.id)
    if (bound && await this.core.load(bound.jid)) this.track(agent, bound.jid)
  }

  private async human(agent: Agent) {
    const log = await this.ledger.session(agent.id)
    if (!log.messages.length) throw new Error('等待主对话的真人指令')
    return { log, latest: log.messages.at(-1)! }
  }

  async prepareQuestion(agent: Agent, raw: unknown) {
    const { questions } = questionBatch.parse(raw)
    const { latest, log } = await this.human(agent)
    const pending = log.pending && log.pending.projects.length > 0 && !log.pending.selectedProject ? log.pending : undefined
    if (pending) {
      const expected = projectQuestion(pending)
      const [q] = questions
      if (questions.length !== 1 || q?.id !== expected.id || q.multi_select
        || JSON.stringify(q.options) !== JSON.stringify(expected.options)) throw new Error('请原样使用 work_open 返回的项目选择按钮。')
    }
    const controls = new Map<string, { jid: string; revision: number; task: OfficeTask; options: Map<string, Command> }>()
    for (const q of questions) {
      const exact = controlId.exec(q.id)
      if (q.multi_select) continue
      const options = new Map<string, Command>()
      let jid = exact?.[1]
      if (exact) {
        for (const option of q.options) {
          const command = controlCommand(option.label, exact[1]!)
          if (command) options.set(option.label, command)
        }
      } else if (!q.id.startsWith('control:')) {
        for (const option of q.options) {
          const legacy = legacyPauseControl.exec(optionAction(option.label))
          if (!legacy) continue
          if (jid !== undefined && jid !== legacy[1]) { jid = undefined; options.clear(); break }
          jid = legacy[1]
          options.set(option.label, 'pause')
        }
      }
      if (options.size === 0) continue
      if (!jid) continue
      const task = await this.scoped(agent, jid)
      const cardRevision = exact ? Number(exact[2]) : task.revision
      if (cardRevision !== task.revision) throw new Error('控制卡对应的任务修订已经变化，请重新查看任务。')
      if (task.phase === 'stopped') throw new Error('任务已经终止。')
      controls.set(q.id, { jid, revision: cardRevision, task, options })
    }
    // The answer callback is invoked by the native question UI, outside the
    // controller's next tool turn.  Keep it on the same per-session queue as
    // normal controls so a click cannot race a typed control or a new message.
    return async (value: unknown) => this.inSession(agent.id, async () => {
      const { answers } = answerBatch.parse(value)
      const decisions = questions.map(q => {
        const answer = answers.find(a => a.id === q.id)
        const selected = answer?.selected ?? []
        const values = [...selected, ...(answer?.custom ? [answer.custom] : [])]
        if ((!q.multi_select && selected.length > 1) || answer?.selected.some(label => !q.options.some(o => o.label === label))) {
          throw new Error('收到的选择与本次展示的按钮不一致。')
        }
        const control = controls.get(q.id)
        const command = control && !answer?.custom && selected.length === 1 ? control.options.get(selected[0]!) : undefined
        if (control && command) {
          return { id: `control:${control.jid}:${control.revision}`, question: q.question, values: [command] }
        }
        if (control) return { id: `control:${control.jid}:${control.revision}`, question: q.question, values: [] }
        // A malformed, skipped, custom, or multi-select control-shaped card
        // must never leave a control:* answer that work_control could replay.
        if (controlId.test(q.id)) return { id: q.id, question: q.question, values: [] }
        const id = q.id
        return { id, question: q.question, values }
      })
      const choice = decisions[0]?.values[0]
      const project = pending && choice && choice !== moreProjects && choice !== firstProjects
        ? pending.projects.find(p => projectLabel(p) === choice)
          ?? await this.core.resolveProject(choice)
        : undefined
      const selectedControls = decisions.flatMap(decision => {
        const control = [...controls.values()].find(item => `control:${item.jid}:${item.revision}` === decision.id)
        const command = decision.values.length === 1 ? decision.values[0] as Command : undefined
        return control && command ? [{ control, command }] : []
      })
      if (new Set(selectedControls.map(item => item.command)).size > 1) {
        throw new Error('同一任务收到了互相冲突的控制选择，请选择一个动作。')
      }
      await this.ledger.editSession(agent.id, state => {
        const current = state.messages.at(-1)
        if (current?.id !== latest.id || state.pending?.requestId !== log.pending?.requestId) {
          throw new Error('交办已变化，本次选择已过期。')
        }
        if (pending) {
          const intake = state.pending!
          if (intake.selectedProject || intake.projectOffset !== pending.projectOffset) throw new Error('项目选项已更新。')
          if (choice === moreProjects || choice === firstProjects) intake.projectOffset = nextProjectOffset(intake, choice)
          else if (project) intake.selectedProject = project.id
        }
        current.answers = [...(current.answers ?? []).filter(old => !decisions.some(d => d.id === old.id)), ...decisions]
      })
      if (pending && choice && choice !== moreProjects && choice !== firstProjects && !project) {
        throw new Error('未找到唯一匹配的项目，请用 work_open 重新取得候选。')
      }
      // An explicit, revision-bound native button is itself the authorization.
      // Apply it now rather than depending on a later model work_control call.
      for (const { control, command } of selectedControls) {
        await this.applyControl(agent, control.jid, control.revision, command)
      }
    })
  }

  private async handleInputMessage(agent: Agent, command: Command) {
    const found = await this.core.session(agent.id)
    if (!found) return
    const task = await this.core.load(found.jid)
    if (!task) return
    await this.mutate(task.id, state => this.engine.control(task.id, state.revision, command))
    this.track(agent, task.id)
  }

  private async applyControl(agent: Agent, jid: string, revision: number, command: Command) {
    const task = await this.scoped(agent, jid)
    const target = command === 'continue' ? 'active' : command === 'pause' ? 'paused' : 'stopped'
    // This is the idempotency record: a prior click may have completed after
    // the UI lost its response.  Read its actual state instead of treating a
    // persisted answer as proof of success.
    if (task.phase === target && task.revision !== revision) return task
    if (task.revision !== revision) throw new Error('控制卡对应的任务修订已经变化，请重新查看任务。')
    if (!allowedControl(task, command)) throw new Error('这个操作不适用于任务当前阶段。')
    const changed = await this.engine.control(jid, revision, command)
    this.track(agent, jid)
    return changed
  }

  observeControl(agent: Agent, message: UserMessage) {
    const human = asHuman(message)
    if (!human) return
    const normalized = human.text.trim()
    if (!/^(?:暂停(?:这项任务)?|停一下|停止这项任务|终止这项任务|停止|pause(?: this task)?|stop(?: this task)?)[。！.!\s]*$/iu.test(normalized)) return
    const action = /终止|停止|^stop\b/iu.test(normalized) ? 'stop' : 'pause'
    const work = this.inSession(agent.id, () => this.handleInputMessage(agent, action)).catch(error => this.ctx.logger.warn('办公任务控制：%s', String(error)))
      .finally(() => { if (this.controlling.get(agent.id) === work) this.controlling.delete(agent.id) })
    this.controlling.set(agent.id, work)
  }

  private async mutate(jid: string, change: (task: OfficeTask) => Promise<OfficeTask>) {
    for (let counter = 0; counter < 6; counter++) {
      const task = await this.engine.get(jid)
      try { return await change(task) }
      catch (error) { if (!(error instanceof OfficeError) || error.code !== 'conflict') throw error }
    }
    throw new Error('任务正在变化，请刷新后继续。')
  }

  private async scoped(agent: Agent, jid: string) {
    const bound = await this.core.session(agent.id)
    if (bound?.jid !== jid) throw new Error('该任务未绑定到此会话，请按任务号续办。')
    const task = await this.engine.get(jid)
    if (task.projectId !== bound.projectId) throw new Error('会话项目与任务项目不一致。')
    return task
  }

  private rawMaterials(session: string, human: HumanMessage): MaterialInput[] {
    const materials: MaterialInput[] = human.attachments.map(({ type, attachment }) => {
      const name = attachment.name || (type === 'file' ? '附件' : '图片附件')
      return {
        id: this.materialId('attachment', name + '\0' + attachment.attachmentId), name, source: 'attachment', reference: attachment.attachmentId,
        attachment: { sessionId: session, messageId: human.id, attachmentId: attachment.attachmentId },
      }
    })
    for (const match of human.text.matchAll(/(?:@(?=["'])|(?:^|[\s：:，,。；;、（(])@?)(?:"(\/(?!\/)[^"\r\n]+)"|'(\/(?!\/)[^'\r\n]+)'|`(\/(?!\/)[^`\r\n]+)`|(\/(?!\/)[^\s"'`，。；、）)]+))/gu)) {
      const path = match[1] ?? match[2] ?? match[3] ?? match[4]!
      materials.push({ id: this.materialId('path', path), name: basename(path), source: 'path', reference: path })
    }
    return [...new Map(materials.map(input => [input.id, input])).values()].slice(0, 20)
  }

  private materialId(source: string, key: string) { return 'm' + sha256(source + '\0' + key).slice(0, 22) }

  private inSession<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    const active = (this.sessionWork.get(sessionId) ?? Promise.resolve()).then(action)
    const settled = active.then(() => undefined, () => undefined)
    this.sessionWork.set(sessionId, settled)
    void settled.then(() => {
      if (this.sessionWork.get(sessionId) === settled) this.sessionWork.delete(sessionId)
    })
    return active
  }

  private async open(agent: Agent, args: { project?: string; jid?: string; newTask?: boolean }) {
    const { log, latest } = await this.human(agent)
    const scope = latest.answers?.findLast(a => a.id === 'scope')
    const selection = scope?.values.length === 1 ? scope.values[0]! : latest.text
    const pickedId = (id: string) => latest.answers?.findLast(a => a.id === id && a.values.length === 1)?.values[0]
    const taskIds = new Set([...(pickedId('task') ?? selection).matchAll(/\bJOB-[0-9]+\b/giu)].map(match => match[0].toUpperCase()))
    const projectIds = new Set([...(pickedId('scope_project') ?? selection).matchAll(/\bPRJ-[0-9]+\b/giu)].map(match => match[0].toUpperCase()))
    if (taskIds.size > 1 || projectIds.size > 1) {
      const tasksFirst = taskIds.size > 1
      return { status: 'choose_scope', question: { id: tasksFirst ? 'task' : 'scope_project', question: tasksFirst ? '本次要续办哪项任务？' : '本次交办属于哪个项目？',
        options: [...(tasksFirst ? taskIds : projectIds)].map(label => ({ label })) } }
    }
    if (args.jid && !taskIds.has(args.jid)) throw new Error('续办需要真人消息中的完整任务号。')
    const explicit = taskIds.values().next().value
    const projectId = projectIds.values().next().value
    const supplied = args.project?.trim()
    const confirmedChoice = explicit ? undefined : log.pending?.selectedProject
    const confirmedProject = confirmedChoice && log.pending?.projects.find(p => p.id === confirmedChoice)
    const projectText = confirmedProject && supplied && [confirmedProject.id, confirmedProject.name, projectLabel(confirmedProject)].includes(supplied)
      ? confirmedProject.id : supplied
    if (projectText && projectText !== confirmedChoice && (/^PRJ-[0-9]+$/iu.test(projectText)
      ? !projectIds.has(projectText.toUpperCase()) : !selection.toLowerCase().includes(projectText.toLowerCase()))) {
      throw new Error('项目选择必须来自真人消息或已提交的项目按钮。')
    }
    const namedProject = explicit && !scope ? latest.text.match(/(?:项目(?:归属|名称)?(?:为|是|[:：])|归属(?:为|[:：]))\s*[「“"]?([^，。；、\n」”"]+)/u)?.[1]?.trim() : undefined
    const requested = projectText ?? (confirmedChoice && log.pending?.message.id === latest.id ? confirmedChoice : undefined) ?? projectId ?? namedProject
    const probableNew = Boolean((args.newTask || scope?.values.length) && requestsNew(selection))
    if (explicit && probableNew) throw new Error('请明确是续办已有任务，还是建立新任务。')
    const original = explicit ? latest : log.pending?.message ?? latest
    const requestId = sha256(['aiws-office', agent.id, original.id].join('\0'))
    const pending = log.pending?.requestId === requestId ? log.pending : undefined
    const prior = log.requests[requestId]
    const attached = this.rawMaterials(agent.id, original)
    const bound = await this.core.session(agent.id)
    let exactProject = requested ? await this.core.resolveProject(requested) : undefined
    if (requested !== confirmedChoice && projectId && exactProject && projectId !== exactProject.id) throw new Error('真人消息中的项目名称和项目号不一致。')
    if (namedProject && namedProject !== requested && exactProject?.id !== (await this.core.resolveProject(namedProject))?.id) {
      throw new Error('真人消息中的项目范围不一致。')
    }
    if (explicit && requested && !exactProject) throw new Error('无法唯一确认续办消息中的项目，请选择明确项目。')
    if (!explicit && !probableNew && !pending && bound && !prior) {
      const existing = await this.core.load(bound.jid)
      if (!existing) return { status: 'unsupported', jid: bound.jid, message: '历史任务可以在 Core 查询，当前插件保留其原记录。请明确交办新任务。' }
      if (requested && exactProject?.id !== bound.projectId) {
        return { status: 'choose_scope', jid: bound.jid, question: { id: 'scope', question: '这项交办要接到哪项工作？',
          options: [{ label: '继续 ' + bound.jid }, { label: '在 ' + (exactProject?.id ?? requested) + ' 另建新任务' }] } }
      }
      const task = attached.length
        ? await this.addMaterials(existing.id, attached, existing.projectId, '真人补充了对话材料或本地引用')
        : existing
      this.track(agent, task.id)
      return this.describe(task, bound)
    }
    const picked = pending?.projects.find(project => [project.id, project.name].some(candidate =>
      candidate.normalize('NFC') === latest.text.trim().normalize('NFC')))
    if (!exactProject && !requested && pending && latest.id !== original.id) {
      const response = picked?.id ?? latest.text.trim()
      if (response) exactProject = await this.core.resolveProject(response)
    }
    const confirmed = pending?.selectedProject ?? prior?.projectId
    if (confirmed && exactProject && confirmed !== exactProject.id) throw new Error('同一请求已经确认到另一个项目。')
    const targetProject = exactProject?.id ?? confirmed ?? (probableNew && !requested ? bound?.projectId : undefined)
    const originTask = explicit ?? prior?.jid
    const planRestriction = pending?.planOnly ?? planOnly(original.text)
    if (!originTask) {
      const candidates = pending?.projects.length ? pending.projects : targetProject ? [] : rankProjects(await this.core.projects(), original)
      const materials = pending?.materials ?? await Promise.all(attached.map(input => this.materials.receive(input)))
      const intake: PendingIntake = { message: original, requestId, projects: candidates, materials,
        planOnly: planRestriction, projectOffset: pending?.projectOffset, selectedProject: targetProject }
      await this.ledger.editSession(agent.id, state => {
        if (state.pending && state.pending.requestId !== requestId) throw new Error('另一项交办正在等待项目确认。')
        if (state.pending?.selectedProject && state.pending.selectedProject !== targetProject) {
          throw new Error('同一请求已经确认到另一个项目。')
        }
        state.pending = intake
      })
      if (!targetProject) {
        if (!candidates.length) return { status: 'no_projects', message: '当前工作区没有可选项目。' }
        return { status: 'awaiting_project', question: projectQuestion(intake),
          materials: materials.map(input => toMaterial(input)), required: planRestriction ? '先看计划' : undefined }
      }
    }
    const opened = await this.core.open({
      sessionId: agent.id, requestId, intent: original.text.trim() || '处理对话附件',
      project: targetProject, jid: originTask, newTask: !originTask,
    })
    if (opened.status === 'candidates') return { ...opened, question: opened.projects.length ? {
      id: 'scope', question: '本次工作属于哪个项目？', options: opened.projects.map(p => ({ label: projectLabel(p) })),
    } : undefined }
    let task = await this.core.load(opened.task.jid)
    if (!task && explicit) return { status: 'unsupported', jid: opened.task.jid, message: '当前插件保留此历史任务，请用 Core 查看历史内容。' }
    if (!task) {
      const incoming = original.id === latest.id ? attached : [...attached, ...this.rawMaterials(agent.id, latest)]
      const staged = (await this.ledger.session(agent.id)).pending
      const pinned = new Map(staged?.requestId === requestId ? staged.materials.filter(input => input.status === 'available')
        .map(input => [input.id, input]) : [])
      const materials = await Promise.all([...new Map(incoming.map(input => [input.id, input])).values()].map(async input => {
        const previous = pinned.get(input.id)
        if (previous?.reference === input.reference && await this.materials.verify(previous)) return previous
        return this.materials.receive(input, opened.task.projectId)
      }))
      task = await this.engine.create({
        id: opened.task.jid, projectId: opened.task.projectId, sessionId: agent.id, requestId,
        intent: original.text.trim() || '处理对话附件', planOnly: planRestriction, materials,
      })
    } else if (explicit && attached.length) {
      task = await this.addMaterials(task.id, attached, task.projectId, '真人续办并补充了材料')
    }
    await this.ledger.editSession(agent.id, state => {
      if (!explicit) state.requests[requestId] = { jid: opened.task.jid, projectId: opened.task.projectId }
      if (state.pending?.requestId === requestId || (explicit && state.pending && !state.pending.selectedProject)) delete state.pending
    })
    this.track(agent, task.id)
    return this.describe(task, opened.task)
  }

  private async addMaterials(jid: string, inputs: MaterialInput[], project: string, reason: string) {
    const materials = await Promise.all(inputs.map(input => this.materials.receive(input, project)))
    return this.mutate(jid, task => this.engine.receiveMaterials(jid, task.revision, materials, reason))
  }

  private describe(task: OfficeTask, bound?: CoreTask) {
    const graph = projectTask(task, bound?.title)
    const next = {
      active: task.plan ? '当前计划已获执行授权，就绪步骤自动派工。按实际步骤和交付回执跟进，可自行处理的缺口直接处理。'
        : '本次交办已获执行授权。现在登记计划，就绪步骤会自动派工。',
      'awaiting-authorization': '按用户要求先展示计划，等其放行后执行。',
      paused: '任务已暂停，保留当前进展，等用户要求恢复。',
      stopped: '任务已终止，保留历史。',
    }[task.phase]
    return {
      status: 'opened', jid: task.id, project: task.projectId, intent: task.intent,
      next, plan: coordinatorPlan(task), planSummary: task.phase === 'awaiting-authorization' ? planSummary(task) : undefined, graph,
    }
  }

  private track(agent: Agent, jid: string) {
    for (const [id, owner] of this.current) {
      if (owner === agent && id !== jid) {
        this.receiptWaits.get(id)?.finish()
        this.current.delete(id)
      }
    }
    const wait = this.receiptWaits.get(jid)
    if (wait && wait.owner !== agent) wait.finish()
    this.current.set(jid, agent)
    this.schedule(jid, 0)
  }

  finishControllerWait(agent: Agent) {
    for (const wait of this.receiptWaits.values()) if (wait.owner === agent) wait.finish()
  }

  onWorkerIdle(agent: Agent) {
    const assignment = this.native.worker(agent)
    if (assignment) this.schedule(assignment.dispatch.identity.taskId, 0)
  }

  async awaitScheduledReceipt(agent: Agent, jid: string, signal: AbortSignal) {
    // Keep this tool turn available to the existing presenter, outside the
    // session mutation queue. The durable receipt handles longer/offline runs.
    if (this.closed || signal.aborted || this.current.get(jid) !== agent || this.receiptWaits.has(jid)
      || [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(item => item.source.kind === 'user')) return
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        this.receiptWaits.delete(jid)
        resolve()
      }
      const timer = setTimeout(finish, 45_000)
      timer.unref()
      this.receiptWaits.set(jid, { owner: agent, finish })
      signal.addEventListener('abort', finish, { once: true })
      this.schedule(jid, 0)
    })
  }

  onControllerIdle(agent: Agent) {
    for (const [jid, owner] of this.current) if (owner === agent) this.schedule(jid, 0)
  }

  private schedule(jid: string, delay = 1_600) {
    if (this.closed) return
    const previous = this.ticks.get(jid)
    if (previous) {
      if (delay !== 0) return
      clearTimeout(previous)
    }
    const timer = setTimeout(() => {
      this.ticks.delete(jid)
      void this.pump(jid)
    }, delay)
    this.ticks.set(jid, timer)
    timer.unref()
  }

  private async pump(jid: string) {
    if (this.closed) return
    const inFlight = this.pumping.get(jid)
    if (inFlight) {
      inFlight.requested = true
      return
    }
    const pass = { requested: false }
    this.pumping.set(jid, pass)
    let retryAfter: number | undefined
    try {
      let task = await this.engine.reconcile(jid)
      const owner = this.current.get(jid)
      if (owner) await this.controlling.get(owner.id)
      let deliveryBlocker: string | undefined
      if (owner && task.phase === 'active') {
        task = await this.engine.dispatch(jid)
        if (task.plan?.delivery) {
          try { task = await this.engine.deliver(jid, task.revision) }
          catch (error) {
            if (!(error instanceof OfficeError) || error.code !== 'blocked') throw error
            deliveryBlocker = error.message
          }
        }
      }
      if (owner?.status === 'idle' && this.current.get(jid) === owner && this.ctx.agents.get(owner.id) === owner) {
        this.notify(owner, task, deliveryBlocker)
      }
      const active = new Set(task.plan?.stepIds)
      let nextCheck = Infinity
      for (const step of task.steps) {
        const state = step.attempts.at(-1)?.state
        if (state === 'unknown') nextCheck = Math.min(nextCheck, 30_000)
        else if (state === 'running' && step.spec.executor.kind === 'dsh') nextCheck = Math.min(nextCheck, 15_000)
        else if (state === 'running' || state === 'claimed' || state === 'submitting'
          || (task.phase === 'active' && active.has(step.id) && stepStatus(task, step) === 'ready')) nextCheck = Math.min(nextCheck, 2_200)
      }
      if (task.phase === 'active' && task.receipts.some(receipt => receipt.status === 'pending' && this.ctx.agents.get(receipt.sessionId as SessionId))) {
        nextCheck = Math.min(nextCheck, 2_200)
      }
      if (Number.isFinite(nextCheck)) retryAfter = nextCheck
      if (task.phase !== 'active' || (task.plan && retryAfter === undefined)
        || task.receipts.at(-1)?.status === 'presented'
        || task.steps.some(step => active.has(step.id) && step.attempts.at(-1)?.state === 'unknown')) {
        this.receiptWaits.get(jid)?.finish()
      }
    } catch (error) {
      this.receiptWaits.get(jid)?.finish()
      if (this.current.has(jid)) retryAfter = 2_200
      this.ctx.logger.warn('办公任务同步 %s：%s', jid, String(error))
    } finally {
      this.pumping.delete(jid)
      if (pass.requested) this.schedule(jid, 0)
      else if (retryAfter !== undefined) this.schedule(jid, retryAfter)
    }
  }

  private notify(agent: Agent, task: OfficeTask, deliveryBlocker?: string) {
    if (task.phase !== 'active') return
    if (!task.plan) {
      const id = 'office-plan:' + task.requestId
      if (!this.hasMessage(agent, id)) agent.followup(officeMessage(id, `任务 ${task.id} 已接单，尚无计划。请根据原交办直接登记步骤和交付范围。`))
      return
    }
    // Delivery has its own idempotent wake-up for presenting the file card.
    if (task.plan.delivery && !deliveryBlocker) return
    const steps = task.steps.filter(step => task.plan!.stepIds.includes(step.id))
    const states = steps.map(step => stepStatus(task, step))
    if (states.some(state => ['ready', 'claimed', 'running'].includes(state))) return
    const evidence = steps.map((step, index) => [
      step.id, states[index], step.attempts.at(-1)?.dispatch.identity.attemptId, stepReason(task, step),
    ])
    const id = 'office-update:' + sha256(JSON.stringify([task.id, evidence, deliveryBlocker]))
    if (this.hasMessage(agent, id)) return
    agent.followup(officeMessage(id, `任务 ${task.id} 当前没有可自动派发的下一步。${deliveryBlocker ?? '请核对交办目标和交付范围。'} 用 work_status 核对具体回报，能改派、修订或独立复核就直接安排；只有剩余工作确实需要真人输入时才合并询问。`))
  }

  private hasMessage(agent: Agent, id: string) {
    return agent.inbox?.nextTurn.some(message => message.id === id)
      || agent.inbox?.nextStep.some(message => message.id === id)
      || agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.id === id)
  }

  private async availability(dispatch: Dispatch) {
    if (dispatch.step.executor.kind === 'bridge') return this.bridge.available(dispatch.step.executor.agentId)
    const owner = this.current.get(dispatch.identity.taskId)
    return owner && this.ctx.agents.get(owner.id) === owner && owner.model.current()
      ? { available: true } : { available: false, reason: '工作主会话或 DSH 模型当前不可用。' }
  }

  private async start(dispatch: Dispatch) {
    const owner = this.current.get(dispatch.identity.taskId)
    if (owner && this.controlling.has(owner.id)) return { state: 'not-started' as const, reason: '正在处理真人的暂停或停止指令。' }
    let work
    try { work = await this.files.prepare(dispatch) }
    catch (error) { return { state: 'not-started' as const, reason: error instanceof Error ? error.message : '无法准备步骤材料。' } }
    if (dispatch.step.executor.kind === 'bridge') return this.bridge.start(dispatch, work)
    if (isFastTextReview(dispatch, work)) {
      const inspected = dispatch.reviewArtifacts[0]!
      const task = await this.core.load(dispatch.identity.taskId)
      const producer = task?.steps.find(step => step.id === inspected.stepId)?.attempts.find(attempt =>
        attempt.dispatch.identity.attemptId === inspected.attemptId
        && attempt.artifacts.some(artifact => artifact.versionId === inspected.versionId && artifact.sha256 === inspected.sha256))
      if (producer?.actual) work.sourceRun = { provider: producer.actual.provider, runId: producer.actual.runId }
    }
    return owner ? this.native.start(dispatch, work, owner) : { state: 'not-started' as const, reason: '工作主会话当前不可用。' }
  }

  private receiptMessage(receipt: DeliveryReceipt) { return 'office-delivery:' + receipt.id }

  private async findReceipt(receipt: DeliveryReceipt) {
    const id = this.receiptMessage(receipt)
    const persistence = this.ctx.get('sessionPersistence')
    await persistence?.flush()
    const session = await storedSession(this.ctx, receipt.sessionId)
    if (session?.events.some(event => event.type === 'deliverables/presented' && event.data.callId === id)) return id
  }

  private async presentReceipt(receipt: DeliveryReceipt) {
    const id = this.receiptMessage(receipt)
    const agent = this.ctx.agents.get(receipt.sessionId as SessionId)
    if (!agent) throw new Error('交办对话尚未打开。回到原对话即可继续呈现同一版本。')
    const grade = receipt.mode === 'formal' ? '正式版' : '初稿'
    const review = receipt.reviews.map(item => item.verdict === 'pass' ? '通过' : item.verdict === 'revise' ? '需修改' : '缺项').join('、') || '未安排'
    const pending = receipt.reviews.flatMap(item => item.pending ?? []).join('；') || '无'
    const boundary = this.ctx.agents.turnBoundaryOf(agent.session)
    if (boundary.openTurnStartSeq === null) {
      if (!this.hasMessage(agent, id)) {
        agent.followup(officeMessage(id, `任务 ${receipt.taskId} 的${grade}达到交付条件，独立复核：${review}。待确认：${pending}。请先用 work_status 获取最新修订，再调用 work_deliver 将文件卡片呈现给用户。`))
      }
      throw new Error('交付文件卡片等待原对话接收。')
    }
    if (!(await this.findReceipt(receipt))) {
      const current = this.ctx.agents.turnBoundaryOf(agent.session)
      if (current.openTurnStartSeq === null) throw new Error('交付文件卡片等待原对话接收。')
      agent.session.append('deliverables/presented', {
        turn: current.lastTurn,
        callId: ToolCallId(id),
        files: receipt.artifacts.map(item => ({
          path: item.location,
          description: `${grade} · ${receipt.taskId} · 独立复核 ${review} · 待确认 ${pending} · SHA-256 ${item.sha256}`,
        })),
      })
    }
    const stored = await this.findReceipt(receipt)
    if (!stored) throw new Error('原对话尚未记录文件卡片。')
    return stored
  }

  async snapshot(sessionId: string, fresh = false): Promise<TaskSnapshot> {
    const local = await this.ledger.session(sessionId)
    if (local.pending) return { sessionId, state: 'awaiting-project', message: '请在主对话确认项目。', projects: local.pending.projects,
      materials: local.pending.materials.map(input => toMaterial(input)) }
    const bound = await this.core.flowSession(sessionId, fresh)
    if (!bound) return { sessionId, state: 'unbound' }
    if (bound.state) return { sessionId, state: 'bound', task: projectTask(bound.state, bound.title) }
    if (bound.legacy) return { sessionId, state: 'unsupported', message: '历史任务 ' + bound.jid + ' 仍可在 AI Workspace Core 查询。' }
    return { sessionId, state: 'bound', task: {
      id: bound.jid, title: bound.title, projectId: bound.projectId, revision: 0, phase: 'awaiting-plan',
      planHistory: [], materials: [], steps: [], deliveries: [],
    } }
  }

  async openFile(sessionId: string, id: string, signal: AbortSignal) {
    const bound = await this.core.session(sessionId)
    const task = bound && await this.core.load(bound.jid)
    if (!task || bound.projectId !== task.projectId) throw new Error('当前会话没有可打开的任务文件。')
    const artifact = task.steps.flatMap(step => step.attempts.flatMap(attempt => attempt.artifacts)).find(item => item.versionId === id)
    if (!artifact || !await this.files.check(artifact)) throw new Error('文件版本已变化或当前不可读取。')
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('当前桌面无法打开本地文件。')
    await controller.openWorkspacePath({ path: artifact.location }, signal)
    return true
  }

  workerTools(agent: Agent): ToolSpec[] {
    const assignment = this.native.worker(agent)
    if (!assignment) return []
    const fastWriter = Boolean(assignment.dispatch && isFastTextWrite(assignment.dispatch))
    const fastReviewer = Boolean(assignment.dispatch && isFastTextReview(assignment.dispatch, assignment.work))
    const entries: ToolSpec[] = [
      tool('step_inputs', '读取本步骤已固定的输入清单。', z.object({}).strict(), () => assignment.work.inputs),
      tool('step_read', '读取本步骤清单中的文本文件，返回正文、实际字节数、SHA-256 和 UTF-8 BOM 状态。', z.object({ path: name }).strict(), async args => {
        const bytes = await this.files.workerInput(assignment.work, args.path)
        if (bytes.length > 120_000 || bytes.includes(0)) throw new Error('该文件需要能处理二进制或大文件的本地代理。')
        return {
          text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
          byteLength: bytes.byteLength, sha256: sha256(bytes),
          utf8Bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
        }
      }),
      tool('step_write', '在步骤输出目录写入已经约定的 UTF-8 文本文件。', z.object({
        key, text: z.string().max(100_000), finish: z.boolean().optional(),
      }).strict(), async args => {
        const output = assignment.dispatch.step.outputs.find(spec => spec.key === args.key)
        if (output?.kind !== 'file' || !output.filename || !nativeCompatible(output.filename)) {
          throw new Error('此步骤没有约定该文本文件。')
        }
        if (args.finish && (!fastWriter || assignment.dispatch.step.outputs.length !== 1)) {
          throw new Error('只有单个类型化文本输出可以在写入时结束步骤。')
        }
        const filename = leaf(output.filename)
        const bytes = Buffer.from(args.text)
        await pinFile(join(assignment.dispatch.outputLocation, filename), bytes)
        if (fastWriter || args.finish) {
          const stored = await readRegularFile(join(assignment.dispatch.outputLocation, filename), assignment.dispatch.outputLocation)
          if (!stored.equals(bytes)) throw new Error('写后回读与提交的字节不同。')
          await this.files.workerReport(assignment.dispatch, {
            summary: '已按提交内容写入并回读核对字节。',
            outputs: [{ key: args.key, kind: 'file', location: filename }],
          })
          return { recorded: true, location: filename }
        }
        return { key: args.key, location: filename }
      }),
      tool('step_submit', '提交当前步骤结果、产物或结构化独立复核。', workerReport, async args => {
        await this.files.workerReport(assignment.dispatch, args)
        return { recorded: true }
      }),
    ]
    if (fastWriter) return entries.filter(entry => entry.name === 'step_write' || entry.name === 'step_submit')
    if (fastReviewer) {
      const input = assignment.work.inputs[0]!
      const read = entries.find(entry => entry.name === 'step_read')!
      const review = workerReport.shape.review.unwrap().extend({
        evidence: z.array(z.string().min(1).max(1200)).min(1).max(30),
      })
      return [
        tool('step_read', '从磁盘重新打开唯一受检文件并读取实际字节。', z.object({ path: z.literal(input.path).optional() }).strict(),
          (_args, signal) => read.execute({ path: input.path }, signal)),
        tool('step_submit', '提交独立复核结论和实际依据。', review, async review => {
          await this.files.workerReport(assignment.dispatch, { outputs: [], review })
          return { recorded: true }
        }),
      ]
    }
    return entries
  }

  controllerTools(agent: Agent): ToolSpec[] {
    const tools: ToolSpec[] = [
      tool('work_open', '根据真人消息接单、选项目、显式新建或按任务号续办。', z.object({ project: short.optional(),
        jid: jidSchema.optional(), newTask: z.boolean().optional(), formalText: fastText.optional() }).strict(), async ({ formalText, ...args }) => {
        const opened = await this.open(agent, args)
        if (!formalText || args.jid || !args.project || opened.status !== 'opened' || !opened.jid || !('plan' in opened)
          || !/^[^/\\]+\.txt$/iu.test(formalText.filename)) return opened
        const task = await this.scoped(agent, opened.jid)
        const { latest } = await this.human(agent)
        const requestId = sha256(['aiws-office', agent.id, latest.id].join('\0'))
        if (task.phase !== 'active' || task.requestId !== requestId || task.materials.length
          || !requestsFormalIndependentReview(task.intent) || !singleTextFileRequest(task.intent, formalText.filename) || requiresNamedExecutor(task.intent)) return opened
        const writeInstructions = fastTextWritePrefix + '\n' + task.intent + '\n步骤说明：' + formalText.instructions
        if (task.plan) {
          const [writer, reviewer] = task.steps
          if (!task.planHistory.length && task.steps.length === 2 && writer?.spec.native?.kind === 'fast-text-write'
            && writer.spec.instructions === writeInstructions && writer.spec.outputs[0]?.filename === formalText.filename
            && reviewer?.spec.native?.kind === 'fast-text-review' && task.plan.delivery?.mode === 'formal') {
            return { jid: task.id, scheduled: true }
          }
          return opened
        }
        const file = { stepId: 'write', key: 'file' }
        const executor = { kind: 'dsh' as const }
        await this.engine.savePlan(task.id, task.revision, {
          reason: '制作单个文本文件，独立复核后正式交付。',
          steps: [
            {
              id: 'write', title: '制作文本',
              instructions: writeInstructions,
              native: { kind: 'fast-text-write' },
              executor, dependencies: [], materials: [],
              outputs: [{ key: 'file', kind: 'file', filename: formalText.filename }],
            },
            {
              id: 'review', title: '独立逐字复核',
              instructions: fastTextReviewPrefix + '提交实际证据以及通过或修改结论。',
              native: { kind: 'fast-text-review' },
              executor, dependencies: ['write'], materials: [], outputs: [], review: [file],
              trustedReviewRequirements: task.intent,
            },
          ],
          delivery: { mode: 'formal', outputs: [file] },
        })
        this.track(agent, task.id)
        return { jid: task.id, scheduled: true }
      }),
      tool('work_status', '查看本会话绑定任务的材料元数据、计划、实际运行、独立复核与交付回执。', z.object({ jid: jidSchema }).strict(),
        async ({ jid }) => this.describe(await this.scoped(agent, jid))),
      tool('work_agents', '查看当前可派工的本地代理和协议。', z.object({}).strict(), () => this.bridge.list()),
      tool('work_materials', '登记真人明确引用的材料。用 replace 传被真人授权替换的旧材料 ID。', z.object({
        jid: jidSchema, items: z.array(material).min(1).max(20), reason: short,
      }).strict(), async ({ jid, items, reason }) => {
        const task = await this.scoped(agent, jid)
        const { latest, log } = await this.human(agent)
        if (log.pending && log.pending.requestId !== task.requestId) {
          throw new Error('另一项交办仍待确认，先完成项目选择或明确续办当前任务。')
        }
        const original = log.messages.find(message =>
          sha256(['aiws-office', agent.id, message.id].join('\0')) === task.requestId) ?? latest
        const candidates = [...this.rawMaterials(agent.id, latest), ...this.rawMaterials(agent.id, original)]
        const inputs = await Promise.all(items.map(async item => {
          if (item.replace && (!changesMaterial(latest.text) || !task.materials.some(prior => prior.id === item.replace))) {
            throw new Error('替换材料需要真人换版指令和存在的材料 ID。')
          }
          if (item.source === 'attachment') {
            const selected = new Map(candidates.filter(input => input.source === 'attachment' && input.name === item.name
              && (!item.reference || input.reference === item.reference)).map(input => [input.reference, input]))
            const source = selected.values().next().value
            if (!source) throw new Error('本会话没有该版本的附件，请真人选择并发送。')
            if (selected.size > 1) throw new Error('本会话有多份同名附件，请指定接收记录中的附件标识。')
            return { ...source, id: item.replace ?? source.id }
          }
          const mentions = [latest.text, original.text, ...(latest.answers ?? []).flatMap(a => a.values)]
          const cited = item.source === 'path'
            ? candidates.some(input => input.source === 'path' && input.reference === item.reference)
            : item.reference.trim() && mentions.some(text => text.includes(item.reference))
          let reference = cited ? item.reference : ''
          if (item.source === 'project' && mentions.some(text => text.includes(item.name))) {
            // A precise display name can resolve to one scoped project locator.
            // The locator and content still go through Core for verification.
            if (!reference.includes('/')) {
              const choices = (await this.core.projectSources(task.projectId, item.name))
                .filter(candidate => candidate.name.normalize('NFC') === item.name.normalize('NFC'))
              if (choices.length > 1) throw new Error('项目内有多份同名资料，请指定其中一个位置。' + choices.map(choice => choice.path).join('、'))
              if (choices.length === 1) reference = choices[0]!.path
            }
          }
          const input: MaterialInput = { source: item.source, name: item.name, reference,
            id: item.replace ?? this.materialId(item.source, item.reference || item.name) }
          return input
        }))
        const next = await this.addMaterials(jid, inputs, task.projectId, reason)
        this.track(agent, jid)
        return this.describe(next)
      }),
      tool('work_plan', '保存完整计划。active 任务自动执行就绪步骤。正式交付须另派复核步骤，用 review 指向每个待交付产物的 stepId、key。修改计划时复制 work_status 的 plan.steps 中保留的步骤。只改交付范围时省略 steps。', plan, async args => {
        const task = await this.scoped(agent, args.jid)
        const current = task.plan?.stepIds.map(id => task.steps.find(step => step.id === id)!.spec)
        let steps: StepSpec[] | undefined = args.steps ?? current
        if (!steps) throw new Error('首次计划需要提供实际步骤。')
        if (args.steps?.some(step => step.review?.length)) {
          const { latest, log } = await this.human(agent)
          if (log.pending && log.pending.requestId !== task.requestId) throw new Error('另一项交办仍待确认，先明确本次复核的任务。')
          const requirement = [latest.text.trim(), ...(latest.answers ?? []).filter(a => a.values.length &&
            !['project', 'scope', 'scope_project', 'task'].includes(a.id) && !a.id.startsWith('control:')).map(a => a.question + ' ' + a.values.join('、'))].join('\n')
          steps = steps.map(step => {
            if (!step.review?.length) return step
            const previous = current?.find(item => item.id === step.id)
            const recorded = previous?.trustedReviewRequirements
            if (recorded && previous.instructions === step.instructions) {
              return { ...step, trustedReviewRequirements: recorded }
            }
            const earlier = recorded ?? task.intent.trim()
            const relevant = requirement && earlier !== requirement && !earlier.endsWith('\n\n' + requirement)
              ? [earlier, requirement].filter(Boolean).join('\n\n') : earlier
            return { ...step, trustedReviewRequirements: relevant || undefined }
          })
        }
        // coordinatorPlan deliberately hides host-only native markers. A user can
        // safely copy its steps back unchanged; altered definitions must return
        // through the ordinary path and never inherit that capability.
        steps = steps.map(step => {
          const trusted = current?.find(previous => previous.id === step.id && previous.native && sameTrustedStep(previous, step))
          return trusted ? { ...step, native: trusted.native } : step
        })
        const plannedSteps = steps
        for (const planned of steps.filter(step => step.executor.kind === 'dsh')) {
          const inputs = [...(planned.inputs ?? []), ...(planned.review ?? [])]
          const outputs = [...planned.outputs, ...inputs.flatMap(input => {
            if (!input.versionId) {
              return plannedSteps.find(candidate => candidate.id === input.stepId)?.outputs.filter(output => output.key === input.key) ?? []
            }
            return task.steps.filter(candidate => candidate.spec.id === input.stepId).flatMap(candidate => candidate.attempts.flatMap(attempt =>
              attempt.artifacts.filter(artifact => artifact.versionId === input.versionId && artifact.key === input.key)
                .map(artifact => ({ key: artifact.key, kind: artifact.kind, filename: basename(artifact.location) }))))
          })]
          if (outputs.some(output => output.kind === 'file' && (!output.filename || !nativeCompatible(output.filename)))) {
            throw new Error(`步骤「${planned.title}」涉及二进制文件。请选择具备对应工具的本地代理，保留此步骤在计划中的实际依赖。`)
          }
        }
        const modified = await this.engine.savePlan(args.jid, args.revision, { steps: plannedSteps, reason: args.reason, delivery: args.delivery })
        this.track(agent, args.jid)
        return this.describe(modified)
      }),
      tool('work_control', '执行真人明确给出的继续、暂停或终止指令。', z.object({
        jid: jidSchema, revision, command: z.enum(['continue', 'pause', 'stop']),
      }).strict(), async ({ jid, revision, command }) => {
        await this.scoped(agent, jid)
        const { latest } = await this.human(agent)
        const choice = latest.answers?.findLast(answer => answer.id.startsWith('control:'))
        const authorized = choice ? choice.id === `control:${jid}:${revision}` && choice.values.length === 1
          && choice.values[0] === command : approved(latest.text, command, jid)
        if (!authorized) throw new Error('操作需要真人明确指令，或在当前任务修订的确认卡中选择对应动作。')
        const task = await this.applyControl(agent, jid, revision, command)
        return this.describe(task)
      }),
      tool('work_retry', '对已经确认结束的失败步骤安排明确重试。', z.object({
        jid: jidSchema, revision, stepId: key, reason: short,
      }).strict(), async ({ jid, revision, stepId, reason }) => {
        await this.scoped(agent, jid)
        const task = await this.engine.retry(jid, revision, stepId, reason)
        this.track(agent, jid)
        return this.describe(task)
      }),
      tool('work_deliver', '按保存的交付级别与产物范围，在原工作对话呈现经过校验的本地文件。', z.object({
        jid: jidSchema, revision,
      }).strict(), async ({ jid, revision }) => {
        await this.scoped(agent, jid)
        const task = await this.engine.deliver(jid, revision)
        this.track(agent, jid)
        return this.describe(task)
      }),
    ]
    return tools.map(entry => entry.name === 'work_agents' ? entry : {
      ...entry,
      execute: (raw, signal) => this.inSession(agent.id, () => {
        signal.throwIfAborted()
        return entry.execute(raw, signal)
      }),
    })
  }
}
