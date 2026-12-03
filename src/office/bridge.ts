import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { access, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import packageMetadata from '../../package.json' with { type: 'json' }
import type { OfficeAgent } from '../office-client/contract.ts'
import type { ActualRun, Dispatch, RunObservation } from './engine.ts'
import type { OfficeFiles, WorkPackage } from './files.ts'
import { workerReport } from './report.ts'

interface RpcResponse { id?: number; result?: unknown; error?: { message?: string } }
interface BridgeAgent { agent: string; label: string; available: boolean; binary?: string; protocol?: string; strengths?: string; version?: string }
const runCli = promisify(execFile)
const bridgeClient = { name: packageMetadata.name, version: packageMetadata.version }
const legacyBridge = join(homedir(), '.codex/plugins/cache/agent-bridge-local/agent-bridge/0.6.0/server/bridge.mjs')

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

async function bridgeCall(server: string, tool: string, input: object, env: NodeJS.ProcessEnv) {
  // Electron can expose its GUI binary as process.execPath. Its run-as-Node
  // mode uses the same runtime and keeps server and detached runner headless.
  try {
    return await usingStdioRpc(process.execPath, [server], { ...env, ELECTRON_RUN_AS_NODE: '1' }, async ({ send, response }) => {
      await response('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: bridgeClient })
      send({ method: 'notifications/initialized' })
      const result = await response('tools/call', { name: tool, arguments: input }) as { content: { type: string; text?: string }[]; isError?: boolean }
      const value = result?.content.find(item => item.type === 'text')?.text
      // Provider errors can carry the submitted prompt or credential paths.
      if (!value || result.isError) throw new Error(value || 'Agent Bridge 未确认请求结果')
      return JSON.parse(value) as Record<string, unknown>
    })
  } catch (error) {
    throw safeBridgeError(error)
  }
}

export interface SettingState {
  enabled: string[]
  checks: Record<string, NonNullable<OfficeAgent['check']>>
}
type SettingAccess = {
  read(): Promise<SettingState>
  update(change: (state: SettingState) => void): Promise<void>
}

function bridgeProtocol(value: unknown) {
  return value === 'acp' ? 'ACP' : value === 'exec' ? '官方 CLI' : undefined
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

export class OfficeBridge {
  private agents: BridgeAgent[] = []
  private refreshedAt = 0
  private readonly probes = new Map<string, Promise<true>>()
  // An explicit plugin setting wins over the environment, then an installed
  // local Agent Bridge is used for backwards compatibility.
  constructor(readonly files: OfficeFiles, private readonly settings: SettingAccess, private readonly server = process.env.AIWS_AGENT_BRIDGE_SERVER) {}

  private async bridgeServer(): Promise<string> {
    if (this.server) return this.server
    try {
      await access(legacyBridge)
      return legacyBridge
    } catch {
      throw new Error('未配置或未检测到 Agent Bridge；请设置 bridgeServer 或 AIWS_AGENT_BRIDGE_SERVER。')
    }
  }

  private async discovery(probe = false) {
    if (!probe && Date.now() - this.refreshedAt < 8_000) return this.agents
    const result = await bridgeCall(await this.bridgeServer(), 'list_agents', { probe }, {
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
    let available = true
    const agents = await this.discovery().catch(() => { available = false; return this.agents })
    const rows = new Map(agents.map(agent => [agent.agent, {
      id: agent.agent, name: agent.label, enabled: state.enabled.includes(agent.agent),
      available: available && agent.available,
      preferredProtocol: bridgeProtocol(agent.protocol), protocol: state.checks[agent.agent]?.protocol,
      capabilities: agent.strengths ? [agent.strengths] : [], check: state.checks[agent.agent],
    }]))
    for (const id of state.enabled) {
      if (!rows.has(id)) rows.set(id, { id, name: id, enabled: true, available: false, preferredProtocol: undefined, protocol: state.checks[id]?.protocol, capabilities: [], check: state.checks[id] })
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

  async start(dispatch: Dispatch, work: WorkPackage): Promise<RunObservation> {
    const eligibility = await this.available(dispatch.step.executor.agentId)
    if (!eligibility.available) return { state: 'not-started', reason: eligibility.reason }
    const agent = this.agents.find(item => item.agent === dispatch.step.executor.agentId)
    if (!agent) return { state: 'not-started', reason: '未找到计划中的代理' }
    const directory = this.files.attempt(dispatch.identity)
    // Each attempt has its own Bridge task registry. No other request writes
    // into it. A lost response can be reconciled by its sole persisted run ID.
    let result: Record<string, unknown>
    try {
      result = await bridgeCall(await this.bridgeServer(), 'delegate_task', {
        agent: agent.agent, cwd: work.cwd, title: 'AI Workspace · ' + dispatch.step.title,
        prompt: work.prompt + '\n即使只有文本或复核结论，也请把结果 JSON 写入 outputs/step-result.json。', timeout_ms: 900_000,
      }, this.stateEnv(directory))
    } catch {
      // A delegate response can be lost after the runner was created. Reconcile
      // the sole per-attempt task registry before deciding it did not start.
      try {
        return await this.inspect(dispatch)
      } catch {
        return { state: 'unknown', reason: '派工回执未确认，正在保留本次独立账本以防重复启动。' }
      }
    }
    if (typeof result.task_id !== 'string') return { state: 'unknown', reason: 'Agent Bridge 未提供可核对的启动编号' }
    return this.inspect(dispatch, { provider: 'bridge', runId: result.task_id, agentId: agent.agent })
  }

  async inspect(dispatch: Dispatch, prior?: ActualRun): Promise<RunObservation> {
    const env = this.stateEnv(this.files.attempt(dispatch.identity))
    let id = prior?.runId
    if (!id) {
      const directory = join(env.AGENT_BRIDGE_HOME, 'tasks')
      const names = await readdir(directory).catch(() => [])
      const candidates = names.filter(name => /^t_[a-z0-9_]+$/iu.test(name))
      if (candidates.length !== 1) return { state: 'unknown', reason: '未能从本次派工的独立日志确认原运行，暂停重复启动。' }
      id = candidates[0]!
    }
    const row = await bridgeCall(await this.bridgeServer(), 'task_status', { task_id: id }, env)
    if (row.task_id !== id || row.agent !== dispatch.step.executor.agentId || row.cwd !== dirname(dispatch.outputLocation)) {
      return { state: 'unknown', reason: '原运行身份尚未对账' }
    }
    const established = typeof row.session_id === 'string' || row.status === 'succeeded'
    const actual: ActualRun = {
      provider: 'bridge', runId: id, agentId: String(row.agent), connection: established ? bridgeProtocol(row.protocol) : undefined,
      startedAt: typeof row.created_at === 'string' ? row.created_at : undefined, canCancel: true,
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
    if (row.status === 'starting' || row.status === 'running') return { state: 'running', actual }
    if (row.status === 'canceled') return { state: 'cancelled', actual, endedAt }
    if (row.status !== 'succeeded') {
      try {
        const response = await bridgeCall(await this.bridgeServer(), 'task_result', { task_id: id }, env)
        return { state: 'failed', actual, endedAt, reason: completedFailure(actual.agentId, response.result ?? response.error) }
      } catch {
        return { state: 'failed', actual, endedAt, reason: `代理运行结束（${actual.agentId}），但无法取得脱敏诊断分类。` }
      }
    }
    let submitted: unknown
    try {
      submitted = await this.files.resultReport(dispatch, true)
    } catch (error) {
      const reason = error instanceof SyntaxError
        ? '本地代理的步骤结果文件不是有效 JSON。'
        : '本地代理完成运行，但无法读取 outputs/step-result.json。'
      return { state: 'failed', actual, endedAt, reason }
    }
    const result = workerReport.safeParse(submitted)
    if (!result.success) return { state: 'failed', actual, endedAt, reason: '本地代理的步骤结果 JSON 与约定格式不符。' }
    return { state: 'succeeded', actual, endedAt, ...result.data }
  }

  async cancel(dispatch: Dispatch, actual: ActualRun) {
    await bridgeCall(await this.bridgeServer(), 'cancel_task', { task_id: actual.runId }, this.stateEnv(this.files.attempt(dispatch.identity)))
    return this.inspect(dispatch, actual)
  }
}
