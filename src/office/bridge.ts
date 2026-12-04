import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { bundledBridge } from './components.ts'
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import packageMetadata from '../../package.json' with { type: 'json' }
import { normalizeWorkTags, type OfficeAgent } from '../office-client/contract.ts'
import type { ActualRun, Dispatch, RunAcceptance, RunObservation, StepSpec, WorkCheckpointInput } from './engine.ts'
import { pinFile, sha256, type OfficeFiles, type WorkPackage } from './files.ts'
import { fileCapabilities, type FileCapability } from './file-capabilities.ts'
import { workCheckpoint, workerReport } from './report.ts'

interface RpcResponse { id?: number; result?: unknown; error?: { message?: string } }
interface BridgeAgent {
  agent: string; label: string; available: boolean; binary?: string; protocol?: string; strengths?: string; version?: string
  exact_configuration?: unknown
  file_capabilities?: unknown
}
const runCli = promisify(execFile)
const bridgeClient = { name: packageMetadata.name, version: packageMetadata.version }

const identifier = z.string().min(1).max(200).refine(value => value === value.trim())
const requestedModel = z.object({ provider: identifier, model: identifier, reasoning_effort: identifier })
const exactConfiguration = z.object({
  version: z.literal(1), fail_closed: z.literal(true), configurations: z.array(requestedModel), checkpoints: z.literal(1).optional(),
})
const evidenceId = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/iu)
const fileCapabilityReceipt = z.object({
  capability: z.enum(fileCapabilities), verified: z.literal(true), evidence_id: evidenceId,
})
const requestId = z.string().regex(/^[a-f0-9]{64}$/u)
const runId = /^t_[a-z0-9_]{1,128}$/iu
const configurationReceipt = requestedModel.extend({
  version: z.literal(1), request_id: requestId,
  protocol: z.enum(['acp', 'exec', 'codex-app-server']), verified: z.literal(true), defaulted: z.literal(false),
  evidence_id: evidenceId, checkpoints: z.literal(1).optional(),
  verified_at: z.iso.datetime().optional(), verification_stage: z.literal('before_prompt').optional(),
})
const safeModelId = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/iu)
const configurationChangeBase = z.object({ request_id: requestId, observed_at: z.iso.datetime(),
  from_model: safeModelId.optional(), to_model: safeModelId.optional(),
})
const configurationChangeReceipt = z.discriminatedUnion('kind', [
  configurationChangeBase.extend({ kind: z.literal('model_rerouted') }),
  configurationChangeBase.extend({ kind: z.literal('settings_changed'),
    changed_fields: z.array(z.enum(['model', 'provider', 'reasoning_effort'])).min(1).max(3),
  }),
])
const checkpointReport = z.object({
  version: z.literal(1), run_id: z.string().regex(runId), request_id: requestId, evidence_id: evidenceId, checkpoint: workCheckpoint,
}).strict()
const checkpointFile = /^office-checkpoint-([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})\.json$/u
const checkpointReceiptPrefix = 'office-checkpoint-receipt-'
const executionStates = new Set(['running', 'succeeded', 'failed', 'error', 'timeout', 'canceled', 'cancelled'])

type CheckpointConsumer = (actual: ActualRun, input: WorkCheckpointInput) => Promise<{
  eventId: string; versionId: string; disposition: 'candidate' | 'published'; reason?: string
}>

function advertisedCapabilities(agent?: BridgeAgent) {
  const capability = exactConfiguration.safeParse(agent?.exact_configuration)
  if (!capability.success) return { configurations: [], checkpoints: undefined }
  const { configurations, checkpoints } = capability.data
  return { configurations: configurations.filter(configuration => !/astra/iu.test(configuration.model)), checkpoints }
}

function checkedFiles(agent?: BridgeAgent) {
  const results = z.array(fileCapabilityReceipt).max(fileCapabilities.length).safeParse(agent?.file_capabilities)
  return results.success ? results.data : []
}

function modelRequest(executor: StepSpec['executor']) {
  const parsed = requestedModel.safeParse({ provider: executor.provider, model: executor.model, reasoning_effort: executor.reasoningEffort })
  if (parsed.success && !/astra/iu.test(parsed.data.model)) return parsed.data
}

function sameConfiguration(a: z.infer<typeof requestedModel>, b: z.infer<typeof requestedModel>) {
  return a.provider === b.provider && a.model === b.model && a.reasoning_effort === b.reasoning_effort
}

function configurationRequestId(dispatch: Dispatch) {
  const { identity, step } = dispatch
  return sha256(JSON.stringify([identity.taskId, identity.stepId, identity.attemptId, step.executor.agentId, modelRequest(step.executor)]))
}

type StdioRpc = {
  send(packet: object): void
  response(method: string, params: object): Promise<unknown>
}

function safeBridgeError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  if (/EPERM|EACCES|operation not permitted|permission denied/iu.test(detail)) return new Error('bridge-private-state-denied')
  if (/auth|login|credential|token|未登录|凭据/iu.test(detail)) return new Error('bridge-auth-unavailable')
  return new Error('Agent Bridge 未确认请求结果')
}

async function usingStdioRpc<T>(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  operation: (rpc: StdioRpc) => Promise<T>,
  cwd?: string,
  timeout = 24_000,
) {
  const child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })
  let request = 0
  const send = (packet: object) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n')
  const response = (method: string, params: object) => new Promise<unknown>((resolve, reject) => {
    const id = ++request
    const release = () => {
      clearTimeout(timer)
      lines.off('line', onLine)
      child.off('error', onError)
      child.off('exit', onExit)
      child.stdin.off('error', onError)
    }
    function onError(error: Error) { release(); reject(error) }
    function onExit() { onError(new Error('代理连接已断开')) }
    function onLine(line: string) {
      let value: RpcResponse
      try { value = JSON.parse(line) as RpcResponse } catch { return }
      if (value.id !== id) return
      release()
      if (value.error) reject(new Error(value.error.message || '代理请求失败'))
      else resolve(value.result)
    }
    const timer = setTimeout(() => onError(new Error('代理回执超时')), timeout)
    lines.on('line', onLine)
    child.once('error', onError)
    child.once('exit', onExit)
    child.stdin.once('error', onError)
    send({ id, method, params })
  })
  try {
    return await operation({ send, response })
  } finally {
    lines.close()
    // An exited child can close this asynchronously after a response.
    child.stdin.on('error', () => undefined)
    child.stdin.end()
    child.kill()
  }
}

type BridgeTool = (tool: string, input: object) => Promise<Record<string, unknown>>

async function bridgeSession<T>(server: string, env: NodeJS.ProcessEnv, operation: (call: BridgeTool) => Promise<T>) {
  // Electron can expose its GUI binary as process.execPath. Its run-as-Node
  // mode uses the same runtime and keeps server and detached runner headless.
  try {
    return await usingStdioRpc(process.execPath, [server], { ...env, ELECTRON_RUN_AS_NODE: '1' }, async ({ send, response }) => {
      await response('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: bridgeClient })
      send({ method: 'notifications/initialized' })
      return operation(async (tool, input) => {
        const result = await response('tools/call', { name: tool, arguments: input }) as { content: { type: string; text?: string }[]; isError?: boolean }
        const value = result?.content?.find(item => item.type === 'text')?.text
        // Provider errors can carry the submitted prompt or credential paths.
        if (!value || result.isError) throw new Error(value || 'Agent Bridge 未确认请求结果')
        return JSON.parse(value) as Record<string, unknown>
      })
    })
  } catch (error) {
    throw safeBridgeError(error)
  }
}

const bridgeCall = (server: string, tool: string, input: object, env: NodeJS.ProcessEnv) =>
  bridgeSession(server, env, call => call(tool, input))

export interface SettingState {
  enabled: string[]
  checks: Record<string, NonNullable<OfficeAgent['check']>>
  workTags?: Record<string, string[]>
}
type SettingAccess = {
  read(): Promise<SettingState>
  update(change: (state: SettingState) => void): Promise<void>
}

function bridgeProtocol(value: unknown) {
  return value === 'acp' ? 'ACP' : value === 'exec' ? '官方 CLI' : value === 'codex-app-server' ? 'Codex App Server' : undefined
}

const acpArguments: Record<string, string[]> = {
  kimi: ['acp'],
  opencode: ['acp'],
  antigravity: ['acp', '--process-per-session'],
  dsh: ['--profile', 'acp'],
}

function completedFailure(agent: string, result: unknown): string {
  const text = typeof result === 'string' ? result : ''
  if (/EPERM|EACCES|permission denied|operation not permitted/iu.test(text)) return `${agent} 无法访问所需文件，请检查 CLI 的运行权限。`
  if (/timed? out|timeout|ETIMEDOUT/iu.test(text)) return `${agent} 请求超时，请检查网络或服务状态后重试。`
  if (/auth|login|credential|token|未登录|凭据/iu.test(text)) return '代理登录或凭据不可用；请完成该 CLI 登录后重试或改派。'
  return `代理运行失败（${agent}）；请检查该 CLI 的本地诊断信息后重试或改派。`
}

function configurationChangeReason(change: z.infer<typeof configurationChangeReceipt>): string {
  const models = change.from_model && change.to_model ? `（${change.from_model} → ${change.to_model}）` : ''
  if (change.kind === 'model_rerouted') return `Codex 报告本次运行发生模型改道${models}。`
  const labels = { model: '模型', provider: '服务方', reasoning_effort: '推理强度' }
  return `Codex 报告本次运行的${[...new Set(change.changed_fields)].map(field => labels[field]).join('、')}发生变化${models}。`
}

export class OfficeBridge {
  private agents: BridgeAgent[] = []
  private refreshedAt = 0
  private readonly probes = new Map<string, Promise<true>>()
  constructor(readonly files: OfficeFiles, private readonly settings: SettingAccess,
    private readonly server = bundledBridge) {}

  private async discovery(probe = false) {
    if (!probe && Date.now() - this.refreshedAt < 8_000) return this.agents
    const result = await bridgeCall(this.server, 'list_agents', { probe }, {
      ...process.env, AGENT_BRIDGE_HOME: join(this.files.root, 'bridge-discovery'),
      AGENT_BRIDGE_WORK: join(this.files.root, 'bridge-discovery', 'work'),
    })
    if (!Array.isArray(result.agents)) throw new Error('Agent Bridge 未返回可用代理')
    this.agents = result.agents as BridgeAgent[]
    this.refreshedAt = Date.now()
    return this.agents
  }

  async list(): Promise<OfficeAgent[]> {
    const state = await this.settings.read()
    const workTags = new Map(Object.entries(state.workTags ?? {}))
    let available = true
    const agents = await this.discovery().catch(() => { available = false; return this.agents })
    const rows = new Map<string, OfficeAgent>(agents.map(agent => [agent.agent, {
      id: agent.agent, name: agent.label, enabled: state.enabled.includes(agent.agent),
      available: available && agent.available,
      preferredProtocol: bridgeProtocol(agent.protocol), protocol: state.checks[agent.agent]?.protocol,
      capabilities: agent.strengths ? [agent.strengths] : [], check: state.checks[agent.agent],
      workTags: workTags.get(agent.agent),
      executionConfigurations: advertisedCapabilities(agent).configurations.map(config => ({
        provider: config.provider, model: config.model, reasoningEffort: config.reasoning_effort,
      })),
      checkpoints: advertisedCapabilities(agent).checkpoints,
      fileCapabilities: available && agent.available ? checkedFiles(agent).map(item => ({
        capability: item.capability, evidenceId: item.evidence_id,
      })) : [],
    }]))
    for (const id of new Set([...state.enabled, ...workTags.keys()])) {
      if (!rows.has(id)) rows.set(id, { id, name: id, enabled: state.enabled.includes(id), available: false, preferredProtocol: undefined,
        protocol: state.checks[id]?.protocol, capabilities: [], check: state.checks[id], workTags: workTags.get(id),
        executionConfigurations: [], checkpoints: undefined, fileCapabilities: [] })
    }
    return [...rows.values()]
  }

  async set(id: string, enabled: boolean) {
    if (enabled && !(await this.discovery()).some(agent => agent.agent === id && agent.available)) throw new Error('这个代理当前不可接入')
    await this.settings.update(state => {
      state.enabled = enabled ? [...new Set([...state.enabled, id])] : state.enabled.filter(agent => agent !== id)
    })
    return true
  }

  async setAgentTags(id: string, tags: string[]): Promise<true> {
    const normalized = normalizeWorkTags(tags)
    await this.settings.update(state => {
      if (normalized.length) {
        state.workTags = { ...state.workTags, [id]: normalized }
      } else if (state.workTags && Object.hasOwn(state.workTags, id)) {
        delete state.workTags[id]
        if (!Object.keys(state.workTags).length) delete state.workTags
      }
    })
    return true
  }

  async probe(id: string) {
    const existing = this.probes.get(id)
    if (existing) return existing
    const checking = this.probeOnce(id).finally(() => this.probes.delete(id))
    this.probes.set(id, checking)
    return checking
  }

  private async probeOnce(id: string): Promise<true> {
    let check: NonNullable<OfficeAgent['check']>
    const at = new Date().toISOString()
    let version: string | undefined
    let directory: string | undefined
    try {
      const agent = (await this.discovery(true)).find(item => item.agent === id)
      if (!agent?.available || !agent.version || !agent.binary) throw new Error('未能发现可启动的 CLI')
      version = agent.version
      await mkdir(this.files.root, { recursive: true, mode: 0o700 })
      directory = await mkdtemp(join(this.files.root, 'connection-'))
      const cwd = join(directory, 'run')
      await mkdir(cwd, { recursive: true, mode: 0o700 })
      const executable = await realpath(agent.binary)
      const env = this.stateEnv(directory)
      if (agent.protocol === 'acp' && Object.hasOwn(acpArguments, agent.agent)) {
        await usingStdioRpc(executable, acpArguments[agent.agent]!, env, async ({ response }) => {
          const initialized = await response('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: bridgeClient }) as { protocolVersion?: number }
          if (initialized?.protocolVersion !== 1) throw new Error('代理没有确认 ACP 版本')
          const session = await response('session/new', { cwd, mcpServers: [] }) as { sessionId?: string }
          if (!session?.sessionId) throw new Error('代理没有确认 ACP 会话')
        }, cwd, 35_000)
        check = { state: 'connected', at, version, protocol: 'ACP', message: 'ACP 握手和会话创建成功。' }
      } else if (agent.agent === 'codex' && agent.protocol === 'exec') {
        await runCli(executable, ['--version'], { env, cwd, timeout: 12_000 })
        await runCli(executable, ['login', 'status'], { env, cwd, timeout: 12_000 })
        check = { state: 'connected', at, version, protocol: '官方 CLI', message: '官方 CLI 启动和本机登录均已检查。' }
      } else {
        check = { state: 'unverified', at, version, message: '已发现本机 CLI，连接协议待验证。' }
      }
    } catch {
      check = { state: 'unavailable', at, version, message: '代理连接检查失败。请核对 CLI 登录和连接设置。' }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
    await this.settings.update(state => { state.checks[id] = check })
    return true
  }

  async available(id?: string) {
    const state = await this.settings.read()
    if (!id || !state.enabled.includes(id)) return { available: false, reason: '此代理未启用，请在设置添加或改派。' }
    try {
      const agent = (await this.discovery()).find(item => item.agent === id)
      if (agent?.available) return { available: true }
    } catch {
      return { available: false, reason: '未连接到 Agent Bridge，请恢复连接或改派。' }
    }
    return { available: false, reason: '代理不可用，请恢复连接或改派。' }
  }

  private stateEnv(directory: string) {
    return {
      ...process.env,
      AGENT_BRIDGE_HOME: join(directory, 'bridge-state'), AGENT_BRIDGE_WORK: join(directory, 'bridge-work'),
    }
  }

  async eligibility(executor: StepSpec['executor'], requiresCheckpoints = false, requiredFiles: readonly FileCapability[] = []) {
    const where = await this.available(executor.agentId)
    if (!where.available) return where
    const requested = modelRequest(executor)
    if (!requested) return { available: false, reason: 'Bridge 派工需要明确指定非 Astra 服务方、模型和推理强度。' }
    const agent = (await this.discovery()).find(item => item.agent === executor.agentId)
    const { configurations: options, checkpoints } = advertisedCapabilities(agent)
    if (!options.length) return { available: false, reason: '当前 Agent Bridge 缺少对实际模型与推理强度的确认，请改派到有执行凭证的入口。' }
    if (requiresCheckpoints && checkpoints !== 1) {
      return { available: false, reason: '当前 Bridge 代理没有声明支持在途检查点，此步骤的下游需要可核验的批次回报。' }
    }
    const files = checkedFiles(agent)
    const missing = requiredFiles.filter(required => !files.some(item => item.capability === required))
    if (missing.length) return { available: false, reason: `当前 Bridge 代理未提供 ${missing.join('、')} 的实样能力凭证。` }
    return options.some(config => sameConfiguration(requested, config)) ? { available: true }
      : { available: false, reason: 'Bridge 代理未声明支持该服务方、模型和推理强度的组合。' }
  }

  private async runs(dispatch: Dispatch) {
    const root = this.stateEnv(this.files.attempt(dispatch.identity)).AGENT_BRIDGE_HOME
    const directory = join(root, 'tasks')
    try {
      if (await realpath(directory) !== directory) throw new Error('Bridge 运行账本目录已重定向')
      return (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory() && runId.test(entry.name)).map(entry => entry.name)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  async start(dispatch: Dispatch, work: WorkPackage, onCheckpoint?: CheckpointConsumer, accepted?: RunAcceptance): Promise<RunObservation> {
    const previous = await this.runs(dispatch)
    if (previous.length) return this.inspect(dispatch, undefined, onCheckpoint)
    const eligibility = await this.eligibility(dispatch.step.executor, dispatch.requiresCheckpoints, dispatch.step.fileCapabilities)
    if (!eligibility.available) return { state: 'not-started', reason: eligibility.reason }
    const agentId = dispatch.step.executor.agentId!
    const requested = modelRequest(dispatch.step.executor)!
    const requestId = configurationRequestId(dispatch)
    const directory = this.files.attempt(dispatch.identity)
    if (work.cwd !== dirname(dispatch.outputLocation)) return { state: 'not-started', reason: 'Bridge 工作包与派工目录不一致。' }
    // Each attempt has its own Bridge task registry. No other request writes
    // into it. A lost response can be reconciled by its sole persisted run ID.
    try { await mkdir(join(directory, 'bridge-submitted'), { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.inspect(dispatch, undefined, onCheckpoint)
      throw error
    }
    let result: Record<string, unknown>
    let fileEvidence: ActualRun['fileCapabilities']
    try {
      result = await bridgeSession(this.server, this.stateEnv(directory), async call => {
        // Confirm the same adapter process that receives the business prompt still opts in.
        const current = await call('list_agents', { probe: false })
        const selected = Array.isArray(current.agents) ? (current.agents as BridgeAgent[]).find(item => item.agent === agentId && item.available) : undefined
        const { configurations, checkpoints } = advertisedCapabilities(selected)
        if (!configurations.some(config => sameConfiguration(requested, config)) || (dispatch.requiresCheckpoints && checkpoints !== 1)) {
          return { status: 'not_started', code: 'configuration_rejected', request_id: requestId }
        }
        const verifiedFiles = checkedFiles(selected)
        const missing = dispatch.step.fileCapabilities?.filter(required => !verifiedFiles.some(item => item.capability === required))
        if (missing?.length) {
          return { status: 'not_started', code: 'file_capability_unverified', request_id: requestId, capabilities: missing }
        }
        if (dispatch.step.fileCapabilities?.length) {
          fileEvidence = verifiedFiles.filter(item => dispatch.step.fileCapabilities?.includes(item.capability))
            .map(item => ({ capability: item.capability, evidenceId: item.evidence_id }))
        }
        const checkpointInstructions = checkpoints === 1 ? [
          '有可用批次时，用当前进程环境中的 AIWS_BRIDGE_RUN_ID、AIWS_BRIDGE_REQUEST_ID、AIWS_BRIDGE_EVIDENCE_ID 来填写 run_id、request_id 和 evidence_id。',
          '构造 JSON {version:1,run_id,request_id,evidence_id,checkpoint:{eventId,baseWorkVersionId,output:{key,location},covered,evidence,pending,requestHelp?}}。需要其他执行者时用 requestHelp 写明协作问题。',
          '同一事件重试沿用 eventId。先写 outputs 中的临时文件，再原子重命名为 office-checkpoint-<eventId>.json。收到回执后可移除该事件描述文件。复用约定的输出文件名时，先收到旧回执并移除旧事件描述文件。',
          '宿主回执写为 outputs/office-checkpoint-receipt-<eventId>.json。第一批 baseWorkVersionId 取派工基线。发布版的下一批以回执 versionId 作为新基准。',
          '派工基线：' + JSON.stringify(dispatch.workVersionBases ?? []),
        ].join('\n') : ''
        return call('delegate_task', {
          agent: agentId, cwd: work.cwd, title: 'AI Workspace · ' + dispatch.step.title,
          configuration: { ...requested, version: 1, policy: 'require', request_id: requestId, checkpoints },
          prompt: [work.prompt, checkpointInstructions, '最终把结果 JSON 写入 outputs/step-result.json。'].filter(Boolean).join('\n'),
          timeout_ms: (dispatch.step.bridgeTimeoutSeconds ?? 900) * 1000,
        })
      })
    } catch {
      // A delegate response can be lost after the runner was created. Reconcile
      // the sole per-attempt task registry before deciding it did not start.
      try {
        return await this.inspect(dispatch, undefined, onCheckpoint)
      } catch {
        return { state: 'unknown', reason: '派工回执未确认，正在保留本次独立账本以防重复启动。' }
      }
    }
    if (result.status === 'not_started' && ['configuration_rejected', 'file_capability_unverified'].includes(String(result.code)) && result.request_id === requestId
      && result.task_id === undefined && !(await this.runs(dispatch)).length) {
      return { state: 'not-started', reason: result.code === 'file_capability_unverified'
        ? 'Bridge 在启动前无法再次确认所需的文件处理能力，未启动本次步骤。'
        : 'Bridge 已确认无法使用指定配置，未启动本次步骤。' }
    }
    if (typeof result.task_id !== 'string' || !runId.test(result.task_id)) return this.inspect(dispatch, undefined, onCheckpoint)
    const actual: ActualRun = { provider: 'bridge', runId: result.task_id, agentId,
      ...(fileEvidence?.length && { fileCapabilities: fileEvidence }) }
    await accepted?.({ state: 'accepted', actual, reason: '执行入口已受理，启动状态及实际配置待核验。' })
    return this.inspect(dispatch, actual, onCheckpoint)
  }

  async inspect(dispatch: Dispatch, prior?: ActualRun, onCheckpoint?: CheckpointConsumer): Promise<RunObservation> {
    const env = this.stateEnv(this.files.attempt(dispatch.identity))
    let id = prior?.runId
    if (!id) {
      const candidates = await this.runs(dispatch)
      if (candidates.length !== 1) return { state: 'unknown', reason: '未能从本次派工的独立日志确认原运行，暂停重复启动。' }
      id = candidates[0]!
    }
    if (!runId.test(id)) return { state: 'unknown', reason: 'Bridge 运行编号无法核验。' }
    const row = await bridgeCall(this.server, 'task_status', { task_id: id }, env)
    if (row.task_id !== id || row.agent !== dispatch.step.executor.agentId || row.cwd !== dirname(dispatch.outputLocation)) {
      return { state: 'unknown', reason: '原运行身份尚未对账' }
    }
    const requested = modelRequest(dispatch.step.executor)
    const receipt = configurationReceipt.safeParse(row.execution_configuration)
    const observed = receipt.success && receipt.data.request_id === configurationRequestId(dispatch)
      && receipt.data.protocol === row.protocol ? receipt.data : undefined
    const proof = requested && observed && sameConfiguration(requested, observed) ? observed : undefined
    const changed = configurationChangeReceipt.safeParse(row.configuration_change)
    const change = row.protocol === 'codex-app-server' && changed.success && changed.data.request_id === configurationRequestId(dispatch)
      ? configurationChangeReason(changed.data) : undefined
    const configurationIssue = observed && !proof ? '原 Bridge 运行实际使用的服务方、模型或推理强度与派工不一致。'
      : '原 Bridge 运行的实际配置尚未核验。'
    const established = proof || typeof row.session_id === 'string' || row.status === 'succeeded'
    const acceptedAt = typeof row.accepted_at === 'string' ? row.accepted_at : typeof row.created_at === 'string' ? row.created_at : undefined
    const actual: ActualRun = {
      provider: 'bridge', runId: id, agentId: String(row.agent), connection: established ? bridgeProtocol(row.protocol) : undefined,
      startedAt: typeof row.started_at === 'string' ? row.started_at : undefined, canCancel: true,
      ...(proof && { modelProvider: proof.provider, model: proof.model, reasoningEffort: proof.reasoning_effort, configEvidence: `${id}/${proof.evidence_id}` }),
      ...(proof?.verification_stage === 'before_prompt' && proof.verified_at
        && { configVerifiedAt: proof.verified_at, configVerificationStage: proof.verification_stage }),
      ...(prior?.fileCapabilities?.length && { fileCapabilities: prior.fileCapabilities }),
    }
    const checkpointVerified = proof?.checkpoints === 1
    if (!change && onCheckpoint && proof && checkpointVerified && executionStates.has(String(row.status))) {
      await this.readCheckpoints(dispatch, actual, proof, onCheckpoint)
    }
    if (actual.connection) {
      const current = (await this.settings.read()).checks[actual.agentId]
      if (current?.state !== 'connected' || current.protocol !== actual.connection) {
        await this.settings.update(state => {
          state.checks[actual.agentId] = { state: 'connected', at: new Date().toISOString(), protocol: actual.connection }
        })
      }
    }
    const endedAt = typeof row.finished_at === 'string' ? row.finished_at : undefined
    const checkpointIssue = dispatch.requiresCheckpoints && !checkpointVerified ? 'Bridge 未回读确认此步骤所需的检查点通道。' : undefined
    if (row.status === 'starting' || row.status === 'queued') return { state: 'accepted', actual, acceptedAt }
    if (row.status === 'running') {
      if (requested && !proof) return { state: 'accepted', actual, acceptedAt, reason: configurationIssue + '持续按原编号对账。' }
      if (checkpointIssue) return { state: 'accepted', actual, acceptedAt, reason: checkpointIssue }
      if (!established) return { state: 'accepted', actual, acceptedAt, reason: '原 Bridge 账本已有编号，尚未核实执行已开始。' }
      return { state: 'running', actual }
    }
    if (row.status === 'configuration_rejected') {
      return { state: 'failed', actual, endedAt, reason: `${change ?? '执行入口未确认指定配置。'}本步骤的业务提示尚未发送。` }
    }
    if (!['timeout', 'canceled', 'cancelled', 'failed', 'error', 'succeeded'].includes(String(row.status))) {
      return { state: 'accepted', actual, acceptedAt, reason: 'Bridge 尚未报告可核验的执行状态。' }
    }
    const outcome = await this.outputReport(dispatch)
    const partial = { outputs: outcome.report?.outputs, troubleshooting: outcome.report?.troubleshooting }
    if (row.status === 'timeout') return { state: 'failed', actual, endedAt, ...partial,
      reason: `${change ?? ''}Bridge 执行端达到步骤时限（timeout），请核对已登记输入和检查点后续作。` }
    if (row.status === 'canceled' || row.status === 'cancelled') return { state: 'cancelled', actual, endedAt, ...partial, reason: change }
    if (change) return { state: 'failed', actual, endedAt, ...partial, reason: `${change}已保留可登记产物供复验。` }
    if (row.status === 'failed' || row.status === 'error') {
      try {
        const response = await bridgeCall(this.server, 'task_result', { task_id: id }, env)
        return { state: 'failed', actual, endedAt, ...partial, reason: completedFailure(actual.agentId, response.result ?? response.error) }
      } catch {
        return { state: 'failed', actual, endedAt, ...partial, reason: `代理运行结束（${actual.agentId}），但无法取得脱敏诊断分类。` }
      }
    }
    if (!outcome.report) return { state: 'failed', actual, endedAt, reason: outcome.reason }
    if (!proof) return { state: 'failed', actual, endedAt, ...partial,
      reason: configurationIssue + '已保留可登记产物供复验。' }
    if (checkpointIssue) return { state: 'failed', actual, endedAt, ...partial, reason: checkpointIssue }
    return { state: 'succeeded', actual, endedAt, ...outcome.report }
  }

  private async readCheckpoints(dispatch: Dispatch, actual: ActualRun, proof: z.infer<typeof configurationReceipt>, consume: CheckpointConsumer) {
    const directory = this.files.outputLocation(dispatch.identity)
    const candidates = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const candidate of candidates) {
      if (!candidate.isFile() || candidate.name.startsWith(checkpointReceiptPrefix)) continue
      const eventId = checkpointFile.exec(candidate.name)?.[1]
      if (!eventId) continue
      try {
        const event = checkpointReport.parse(await this.files.bridgeCheckpointReport(dispatch, candidate.name))
        if (event.checkpoint.eventId !== eventId || event.run_id !== actual.runId || event.request_id !== proof.request_id
          || event.evidence_id !== proof.evidence_id) continue
        const { versionId, disposition, reason } = await consume(actual, event.checkpoint)
        const receipt = { recorded: true, eventId, versionId, disposition, reason }
        await pinFile(join(directory, `${checkpointReceiptPrefix}${eventId}.json`), Buffer.from(JSON.stringify(receipt)))
      } catch {
        // A malformed, partial or failed event does not prevent other batches or terminal reconciliation.
      }
    }
  }

  private async outputReport(dispatch: Dispatch) {
    let submitted: unknown
    try {
      submitted = await this.files.resultReport(dispatch, true)
    } catch (error) {
      const reason = error instanceof SyntaxError
        ? '本地代理的步骤结果文件不是有效 JSON。'
        : '本地代理完成运行，但无法读取 outputs/step-result.json。'
      return { reason }
    }
    const result = workerReport.safeParse(submitted)
    return result.success ? { report: result.data } : { reason: '本地代理的步骤结果 JSON 与约定格式不符。' }
  }

  async cancel(dispatch: Dispatch, actual: ActualRun) {
    await bridgeCall(this.server, 'cancel_task', { task_id: actual.runId }, this.stateEnv(this.files.attempt(dispatch.identity)))
    return this.inspect(dispatch, actual)
  }
}
