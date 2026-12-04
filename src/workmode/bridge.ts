import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'

/** The installed Bridge owns processes and run ids; its stdio server can be reopened for each query. */
function installedBridge(): string {
  const override = process.env.AIWS_AGENT_BRIDGE_SERVER
  if (override) {
    if (!isAbsolute(override)) throw new Error('AIWS_AGENT_BRIDGE_SERVER 需要绝对路径')
    return override
  }
  const cache = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'plugins/cache/agent-bridge-local/agent-bridge')
  if (existsSync(cache)) {
    const versions = readdirSync(cache).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    for (const version of versions) {
      const candidate = join(cache, version, 'server/bridge.mjs')
      if (existsSync(candidate)) return candidate
    }
  }
  throw new Error('未找到本机 Agent Bridge，请指定 AIWS_AGENT_BRIDGE_SERVER')
}
const toolReply = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
class StdioToolRejected extends Error {}

/** The adapter verified the executor was never launched. Transport errors do not carry this guarantee. */
export class LaunchRejected extends Error {}

export async function callStdioTool(command: string, args: string[], name: string, input: object, env = process.env): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true })
    const reader = createInterface({ input: child.stdout })
    let settled = false
    function settle(error?: Error, value?: unknown) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reader.close()
      child.stdin.end()
      child.kill()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => settle(new Error('本机工具响应超时：'+name)), 30_000)
    const send = (payload: object) => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...payload})+'\n')
    child.on('error', error => settle(error))
    child.stdin.on('error', error => settle(error))
    child.on('close', () => settle(new Error('本机工具连接关闭：'+name)))
    reader.on('line', line => {
      try {
        const message = JSON.parse(line)
        if (message.error) throw new Error(String(message.error.message || 'MCP 调用失败'))
        if (message.id === 1) {
          send({ method:'notifications/initialized' })
          send({ id:2, method:'tools/call', params:{ name, arguments:input } })
        } else if (message.id === 2) {
          const reply = toolReply.parse(message.result)
          const body = reply.content.find(item => item.type === 'text')?.text
          if (reply.isError) throw new StdioToolRejected(body?.slice(0, 500) || '工具拒绝请求')
          if (!body) throw new Error('工具未返回结果')
          settle(undefined, JSON.parse(body))
        }
      } catch (error) { settle(error instanceof Error ? error : new Error(String(error))) }
    })
    send({ id:1, method:'initialize', params:{protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{ name:'aiws-local-work',version:'1' } } })
  })
}

const credentialState = z.enum(['env-key', 'saved-login', 'likely', 'unknown'])
const candidate = z.object({
  agent:z.string(), label:z.string(), available:z.boolean(), protocol:z.string(),
  version:z.string().nullish(), auth:z.object({state:z.string()}).optional(),
})
const started = z.object({task_id:z.string().min(1),protocol:z.string().nullish()})
const recentRun = z.object({
  task_id:z.string().min(1), agent:z.string(), title:z.string().nullable(),
  mode:z.string(), cwd:z.string(), created_at:z.string(),
})
const report = z.object({task_id:z.string(),agent:z.string(),status:z.enum(['starting','running','succeeded','failed','timeout','canceled','interrupted']),protocol:z.string().nullable(),result:z.string(),error:z.string().nullable().optional()})
/** Adapts the installed Agent Bridge MCP to the local execution graph. */
export class LocalAgentBridge {
  constructor(private readonly server?: string) {}
  private call(name: string, args: object) {
    return callStdioTool(process.execPath, [this.server || installedBridge()], name, args)
  }
  async list(probe = false) {
    const data = z.object({ agents:z.array(candidate) }).parse(await this.call('list_agents',probe ? {probe:true} : {}))
    return data.agents.map(a => ({
      id:a.agent, name:a.label, protocol:a.protocol, available:a.available,
      ...(probe && a.available ? { version:a.version ?? null, credential:credentialState.safeParse(a.auth?.state).data ?? 'unknown' as const } : {}),
    }))
  }
  async start(agentId: string,prompt: string,cwd: string,title: string) {
    if (!isAbsolute(cwd)) throw new LaunchRejected('运行目录需要绝对路径')
    let server: string
    try { server = this.server || installedBridge() }
    catch (error) { throw new LaunchRejected(error instanceof Error ? error.message : String(error)) }
    if (!existsSync(server)) throw new LaunchRejected('未找到本机 Agent Bridge 服务入口')
    try {
      const data = started.parse(await callStdioTool(process.execPath, [server], 'delegate_task', {
        agent:agentId,prompt,cwd,title,timeout_ms:600_000,
      }))
      return {id:data.task_id,protocol:data.protocol ?? undefined}
    } catch (error) {
      // These Bridge diagnostics are emitted before the detached runner is created.
      if (error instanceof StdioToolRejected && /^Error: (Unknown agent |"[^"]+" was not found on PATH\.|cwd does not exist: |cwd is not a directory: )/.test(error.message)) {
        throw new LaunchRejected(error.message)
      }
      throw error
    }
  }
  async inspect(id: string) {
    const data = report.parse(await this.call('task_result',{task_id:id, wait_ms:0}))
    const status: 'running'|'succeeded'|'failed' = data.status==='succeeded'?'succeeded':['running','starting'].includes(data.status)?'running':'failed'
    return {id:data.task_id,agent:data.agent,status,protocol:data.protocol || 'unknown',result:status==='running'?'':data.result,error:data.error ?? undefined}
  }
  /** The Bridge list is capped at twenty recent tasks and includes their original launch coordinates. */
  async recentRuns() {
    const data = z.object({tasks:z.array(recentRun).max(20)}).parse(await this.call('task_status',{}))
    return data.tasks.map(run => ({
      id:run.task_id, agent:run.agent, title:run.title, mode:run.mode, cwd:run.cwd, createdAt:run.created_at,
    }))
  }
  async cancel(id: string) { await this.call('cancel_task',{task_id:id}) }
}
