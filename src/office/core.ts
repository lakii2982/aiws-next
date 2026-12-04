import { bundledCore } from './components.ts'
import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, opendir, readFile, realpath, rename, stat, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import lockfile from 'proper-lockfile'
import { stepStatus } from './engine.ts'
import type { OfficeTask, StepStatus } from './engine.ts'

type RecordValue = Record<string, unknown>
const object = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
const str = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const revision = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

export class CoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'CoreError'
  }
}

function coreCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof CoreError && codes.includes(error.code)
}

export interface CoreTransport {
  call(operation: string, params: RecordValue): Promise<unknown>
  close?(): void
}

type PendingRpc = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

/** Core uses newline-delimited MCP stdio. */
export class CoreMcpTransport implements CoreTransport {
  private child?: ChildProcessWithoutNullStreams
  private ready?: Promise<void>
  private nextId = 0
  private readonly pending = new Map<number, PendingRpc>()
  private closed = false

  constructor(private readonly launcher: string, private readonly workspace: string,
    private readonly timeoutMs = 185_000) {}

  private connect(): Promise<void> {
    if (this.closed) return Promise.reject(new CoreError('ENTRY_UNAVAILABLE', 'Core connection is closed'))
    if (this.ready) return this.ready
    const bundled = this.launcher === bundledCore
    const child = spawn(bundled ? process.execPath : this.launcher, bundled ? [bundledCore, '--mcp'] : ['--mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(bundled ? { ELECTRON_RUN_AS_NODE: '1' } : {}), AIWS_WORKSPACE: this.workspace },
    })
    this.child = child
    let buffer = ''
    const fail = (error: Error) => {
      if (this.child !== child) return
      this.child = undefined
      this.ready = undefined
      child.kill()
      for (const [id, request] of this.pending) {
        clearTimeout(request.timer)
        request.reject(error)
        this.pending.delete(id)
      }
    }
    child.on('error', error => fail(new CoreError('ENTRY_UNAVAILABLE', `Core launcher failed (${error.name})`)))
    child.on('close', () => fail(new CoreError('ENTRY_UNAVAILABLE', 'Core MCP connection ended before the response')))
    child.stdin.on('error', () => fail(new CoreError('ENTRY_UNAVAILABLE', 'Core MCP input closed')))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      buffer += chunk
      let boundary = buffer.indexOf('\n')
      while (boundary >= 0) {
        const line = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 1)
        boundary = buffer.indexOf('\n')
        if (!line.trim()) continue
        try {
          const response = object(JSON.parse(line))
          const request = typeof response.id === 'number' ? this.pending.get(response.id) : undefined
          if (!request || typeof response.id !== 'number') continue
          clearTimeout(request.timer)
          this.pending.delete(response.id)
          if (response.error) {
            request.reject(new CoreError('CORE_PROTOCOL', str(object(response.error).message) ?? 'Core MCP rejected the request'))
          } else {
            request.resolve(response.result)
          }
        } catch {
          fail(new CoreError('CORE_PROTOCOL', 'Core emitted invalid MCP JSON'))
          return
        }
      }
    })
    this.ready = this.request(child, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'AI Workspace NEXT', version: '1.0.0' },
    }, bundled ? this.timeoutMs : Math.min(this.timeoutMs, 10_000)).then(response => {
      if (!str(object(response).protocolVersion)) throw new CoreError('CORE_PROTOCOL', 'Core MCP setup was incomplete')
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    }).catch(error => {
      fail(error instanceof Error ? error : new CoreError('CORE_PROTOCOL', 'Core MCP setup failed'))
      throw error
    })
    return this.ready
  }

  private request(child: ChildProcessWithoutNullStreams, method: string, params: RecordValue,
    timeoutMs = this.timeoutMs): Promise<unknown> {
    const id = ++this.nextId
    return new Promise((resolveRequest, reject) => {
      const message = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CoreError('TIMEOUT', `${method} did not return a receipt from Core`))
      }, timeoutMs)
      this.pending.set(id, { resolve: resolveRequest, reject, timer })
      child.stdin.write(message)
    })
  }

  async call(operation: string, params: RecordValue): Promise<unknown> {
    await this.connect()
    const child = this.child
    if (!child) throw new CoreError('ENTRY_UNAVAILABLE', 'Core MCP connection ended')
    const mcp = object(await this.request(child, 'tools/call', { name: operation, arguments: params }))
    const structured = object(mcp.structuredContent)
    let envelope = object(structured.result)
    if (typeof envelope.ok !== 'boolean') envelope = structured
    if (typeof envelope.ok !== 'boolean' && Array.isArray(mcp.content)) {
      const part = mcp.content.map(object).find(item => item.type === 'text')
      if (mcp.isError && part?.text === 'Unknown tool: ' + operation) {
        throw new CoreError('UNSUPPORTED_CORE', `当前工作区选用的 Core 版本缺少 ${operation}。请在该工作区选择支持办公编排的 Core 发布，再恢复本次交办。`)
      }
      try { envelope = object(JSON.parse(str(part?.text) ?? '')) } catch { /* reported as protocol error below */ }
    }
    if (envelope.ok === true && !mcp.isError) return envelope.result
    if (envelope.ok === false) {
      const details = object(envelope.error)
      throw new CoreError(str(details.code) ?? 'CORE_ERROR', str(details.message) ?? `Core ${operation} failed`)
    }
    throw new CoreError('CORE_PROTOCOL', `Core ${operation} did not return a valid tool result`)
  }

  close(): void {
    this.closed = true
    this.child?.kill()
  }
}

export interface CoreProject { id: string; name: string; path?: string }
export interface CoreTask { jid: string; projectId: string; revision: number; title: string; workRoot: string }
export interface CoreProjectSource { name: string; path: string }
export interface CoreOpenInput {
  sessionId: string
  requestId?: string
  intent: string
  project?: string
  jid?: string
  newTask?: boolean
}
interface BoundRecovery {
  sessionId: string
  jid?: string
  projectId?: string
}
export type CoreOpenResult =
  | { status: 'opened'; task: CoreTask; bound: true; replayed: boolean }
  | { status: 'candidates'; projects: CoreProject[]; reason: string; hasMore: boolean }

export interface CoreOfficeOptions {
  workspace: string
  launcher?: string
  transport?: CoreTransport
  leaseRoot?: string
  leaseToken?: (jid: string) => string | undefined | Promise<string | undefined>
}

interface OfficeRecord { id: string; projectId: string; revision: number; intent: string }
type FlowRecord<T> = Pick<CoreTask, 'jid' | 'title' | 'projectId'> & { state?: T; legacy: boolean }
interface CoreLease { token: string; expires: number }
const OFFICE_STATE = 'aiws-next-office-state-v1'

function projectsFrom(value: unknown): CoreProject[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(entry => {
    const project = object(entry)
    const id = str(project.project_id)
    const name = str(project.name)
    const path = str(project.path)
    return id && name ? [{ id, name, ...(path ? { path } : {}) }] : []
  })
}

function workJobId(result: RecordValue): string | undefined {
  return str(result.job_id) ?? str(result.jid) ?? str(object(result.work).job_id) ?? str(object(result.task).job_id)
}

export function within(root: string, path: string): boolean {
  const offset = relative(root, path)
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)
}

export const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** Check both the selected path and the open descriptor before returning any bytes. */
export async function readScopedFile(path: string, roots: readonly string[]): Promise<Buffer> {
  if (!isAbsolute(path)) throw new CoreError('INVALID_SCOPE', 'An absolute file path is required')
  const target = await realpath(path)
  const allowed = await Promise.all(roots.map(async root => {
    try { return await realpath(root) } catch { return undefined }
  }))
  if (!allowed.some(root => root && within(root, target))) {
    throw new CoreError('INVALID_SCOPE', 'The real file target is outside the permitted directories')
  }
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw new CoreError('INVALID_ARGUMENT', 'The selected location does not contain a regular file')
    const bytes = await file.readFile()
    const after = await file.stat({ bigint: true })
    const current = await stat(target, { bigint: true })
    if (before.dev !== current.dev || before.ino !== current.ino || before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs || after.size !== BigInt(bytes.length) || await realpath(path) !== target) {
      throw new CoreError('CONFLICT', 'The source changed while receiving the file')
    }
    return bytes
  } finally {
    await file.close()
  }
}

export class CoreOffice<T extends OfficeRecord = OfficeTask> {
  readonly workspace: string
  private readonly transport: CoreTransport

  constructor(private readonly options: CoreOfficeOptions) {
    if (!isAbsolute(options.workspace)) throw new CoreError('INVALID_SCOPE', 'An absolute Core workspace path is required')
    this.workspace = resolve(options.workspace)
    const launcher = options.launcher ?? bundledCore
    this.transport = options.transport ?? new CoreMcpTransport(launcher, this.workspace)
  }

  close(): void { this.transport.close?.() }

  async projects(): Promise<CoreProject[]> {
    const projects: CoreProject[] = []
    let offset = 0
    for (;;) {
      const page = object(await this.transport.call('list_projects', { query: '', limit: 100, offset }))
      projects.push(...projectsFrom(page.items))
      if (!page.has_more) return projects
      const next = revision(page.next_offset)
      if (!next || next <= offset) throw new CoreError('CORE_PROTOCOL', '项目列表的分页位置无效。')
      offset = next
    }
  }

  async resolveProject(selection: string): Promise<CoreProject | undefined> {
    const result = object(await this.transport.call('open_work', { intent: '选择项目', project: selection }))
    if (result.reason === 'unknown_project' || result.reason === 'ambiguous_projects') return undefined
    const candidates = projectsFrom(result.projects)
    if (candidates.length === 1) return candidates[0]
    const projectId = str(result.project_id)
    return projectId ? this.project(projectId) : undefined
  }

  private async project(id: string): Promise<CoreProject> {
    const result = await this.transport.call('get_project', { project_id: id })
    const project = projectsFrom([result])[0]
    if (!project || project.id !== id) throw new CoreError('CORE_PROTOCOL', 'Core returned a different project identity')
    return project
  }

  async task(jid: string, project?: string): Promise<CoreTask> {
    const result = object(await this.transport.call('resolve_job', { jid }))
    const record = object(result.task)
    const scopes = strings(object(record.scope).project_ids)
    if (workJobId(record) !== jid || !revision(record.revision) || !scopes.length) {
      throw new CoreError('CORE_PROTOCOL', 'Core could not verify the task identity and project scope')
    }
    const pid = project ?? (scopes.length === 1 ? scopes[0] : undefined)
    if (!pid || !scopes.includes(pid)) throw new CoreError('INVALID_SCOPE', 'Select a project belonging to this task')
    const dirs = Array.isArray(record.directories) ? record.directories.map(object) : []
    const work = str(dirs.find(dir => dir.project_id === pid)?.work)
    if (!work || isAbsolute(work) || work.split('/').includes('..')) {
      throw new CoreError('CORE_PROTOCOL', 'Core did not return an owned task directory')
    }
    const root = await realpath(this.workspace)
    return { jid, projectId: pid, revision: revision(record.revision)!, title: str(record.title) ?? jid, workRoot: resolve(root, work) }
  }

  private async sessionJob(sessionId: string): Promise<string | undefined> {
    try {
      const current = object(await this.transport.call('resume_session', { session_id: sessionId }))
      const jid = workJobId(current)
      if (!jid) throw new CoreError('CORE_PROTOCOL', 'Core returned no task for this binding')
      return jid
    } catch (error) {
      // This Core release reports a missing session record as INVALID_DATA.
      // Verify unbound explicitly so a corrupted binding or task remains visible.
      if (!coreCode(error, 'INVALID_DATA', 'NOT_FOUND')) throw error
      const probe = object(await this.transport.call('open_work', { intent: '查询会话绑定', session_id: sessionId }))
      if (object(probe.session_binding).state === 'unbound') return undefined
      throw error
    }
  }

  async session(sessionId: string): Promise<CoreTask | undefined> {
    const jid = await this.sessionJob(sessionId)
    if (!jid) return
    const { state } = await this.get(jid)
    return this.task(jid, state?.projectId)
  }

  /** Core authenticates the current binding before reconciling this one task. */
  async reconcileBoundJob(input: BoundRecovery): Promise<CoreTask> {
    if (!input.sessionId || input.jid && !/^JOB-\d+$/u.test(input.jid)
      || input.projectId && !/^PRJ-\d+$/u.test(input.projectId)) {
      throw new CoreError('INVALID_SCOPE', '任务对账需要有效的原会话和工作范围。')
    }
    let expectedJob = input.jid
    let unknownReceipt = false
    try {
      const receipt = object(await this.transport.call('reconcile_job_payload', {
        session_id: input.sessionId, ...(input.jid && { jid: input.jid }), ...(input.projectId && { project_id: input.projectId }),
      }))
      const { recovered, unresolved } = receipt
      if (!Array.isArray(recovered) || recovered.length > 1 || recovered.some(jid => typeof jid !== 'string' || !/^JOB-\d+$/u.test(jid))
        || !Array.isArray(unresolved) || unresolved.some(id => typeof id !== 'string')) {
        throw new CoreError('CORE_PROTOCOL', 'Core 未返回可核验的单任务对账回执。')
      }
      if (unresolved.length) throw new CoreError('REMOTE_DRIFT', 'Core 对账后仍有未解决的远端载荷差异，当前任务无法续办。')
      if (expectedJob && recovered.length && recovered[0] !== expectedJob) {
        throw new CoreError('INVALID_SCOPE', 'Core 对账回执指向了另一个任务。')
      }
      expectedJob ??= recovered[0] as string | undefined
    } catch (error) {
      if (coreCode(error, 'UNSUPPORTED_CORE')) throw new CoreError('UNSUPPORTED_CORE', '当前 Core 版本不支持按绑定会话修复任务载荷。请切换到支持 reconcile_job_payload 的 Core 后续办。')
      if (!coreCode(error, 'TIMEOUT', 'ENTRY_UNAVAILABLE')) throw error
      if (!expectedJob) throw new CoreError('WRITE_UNCONFIRMED', 'Core 对账回执丢失，无法确认原任务号。')
      unknownReceipt = true
    }

    try {
      const jid = await this.sessionJob(input.sessionId)
      if (!jid || (expectedJob && jid !== expectedJob)) throw new CoreError('INVALID_SCOPE', '原会话的任务绑定已变化，无法续办。')
      const logical = await this.get(jid)
      const state = object(logical.state)
      const workPlan = object(state.plan)
      if (!logical.state || logical.graph?.version !== logical.state.revision || !str(state.requestId) || !str(state.sessionId)
        || !['active', 'awaiting-authorization', 'paused', 'stopped'].includes(String(state.phase))
        || !['materials', 'materialHistory', 'steps', 'planHistory', 'receipts'].every(key => Array.isArray(state[key]))
        || (state.plan !== undefined && (!revision(workPlan.revision) || !Array.isArray(workPlan.stepIds)
          || workPlan.stepIds.some(id => typeof id !== 'string' || !(state.steps as unknown[]).some(step => object(step).id === id))))) {
        throw new CoreError('WRITE_UNCONFIRMED', 'Core 远端未回读到该任务的完整办公版本，无法继续派工。')
      }
      if (input.projectId && logical.state.projectId !== input.projectId) {
        throw new CoreError('INVALID_SCOPE', '远端办公任务与已确认项目不同。')
      }
      const task = await this.task(jid, logical.state.projectId)
      if (await this.sessionJob(input.sessionId) !== jid) throw new CoreError('INVALID_SCOPE', '原会话的任务绑定已变化，无法续办。')
      return task
    } catch (error) {
      if (!unknownReceipt || coreCode(error, 'INVALID_SCOPE')) throw error
      throw new CoreError('WRITE_UNCONFIRMED', 'Core 对账回执丢失，远端也未确认完整的办公版本。')
    }
  }

  /** Only the display path may read Core's local commit mirror. Commands still go through Core. */
  async flowSession(sessionId: string, fresh = false): Promise<FlowRecord<T> | undefined> {
    if (!fresh && !this.options.transport) {
      const local = await this.localFlowSession(sessionId)
      if (local) return local
    }
    const jid = await this.sessionJob(sessionId)
    if (!jid) return
    const { state, graph } = await this.get(jid)
    const { title, projectId } = await this.task(jid, state?.projectId)
    return { jid, title, projectId, state, legacy: Boolean(graph && !state) }
  }

  private async localFlowSession(sessionId: string): Promise<FlowRecord<T> | undefined> {
    const root = join(this.workspace, '.workspace')
    const bindingPath = join(root, 'sessions', sha256(sessionId) + '.json')
    const read = async (path: string) => {
      // Keep the projection on this workspace's canonical record paths.
      if (await realpath(path) !== path) throw new CoreError('INVALID_SCOPE', 'Redirected Core record')
      return object(JSON.parse(await readFile(path, 'utf8')))
    }
    try {
      const binding = await read(bindingPath)
      const jid = str(binding.jid)
      if (binding.schema_version !== 1 || binding.session_id !== sessionId || !jid || !/^JOB-\d+$/u.test(jid)) return
      const job = await read(join(root, 'jobs', jid, 'job.json'))
      const title = str(job.title)
      if (job.schema_version !== 1 || !title) return
      const { state, graph } = this.decode(jid, { ...job, orchestration: job.orchestration ?? null })
      const scopes = strings(object(job.scope).project_ids)
      const projectId = state?.projectId ?? (scopes.length === 1 ? scopes[0] : undefined)
      if (!projectId || !scopes.includes(projectId) || !strings(binding.project_ids).includes(projectId)) return
      const current = await read(bindingPath)
      if (!isDeepStrictEqual(binding, current)) return
      return { jid, title, projectId, state, legacy: Boolean(graph && !state) }
    } catch {
      // Missing or unrecognized local records are resolved by Core itself.
      return undefined
    }
  }

  async bindSession(sessionId: string, jid: string, project?: string): Promise<CoreTask> {
    const task = await this.task(jid, project)
    let missingReceipt: unknown
    try {
      await this.transport.call('bind_session', { session_id: sessionId, jid })
    } catch (error) {
      if (!coreCode(error, 'ENTRY_UNAVAILABLE', 'TIMEOUT')) throw error
      missingReceipt = error
    }
    const record = object(await this.transport.call('resume_session', { session_id: sessionId }))
    if (workJobId(record) !== jid) {
      throw missingReceipt ?? new CoreError('CONFLICT', 'The session is currently bound to a different task')
    }
    return { ...task, revision: revision(record.revision) ?? task.revision }
  }

  async open(input: CoreOpenInput): Promise<CoreOpenResult> {
    if (input.newTask && (!input.requestId || input.jid)) {
      throw new CoreError('INVALID_ARGUMENT', 'New work requires the original request identity and no existing task ID')
    }
    let project = input.project?.trim()
    if (!project && !input.jid) {
      const bound = await this.session(input.sessionId)
      if (bound && !input.newTask) return { status: 'opened', task: bound, bound: true, replayed: false }
      project = bound?.projectId
    }
    const selected = project ? await this.resolveProject(project) : undefined
    const result = object(await this.transport.call('open_work', {
      intent: input.intent, project: selected?.id ?? project, jid: input.jid, request_id: input.requestId,
      new_task: Boolean(project && input.newTask),
    }))
    if (result.status === 'candidates') {
      return {
        status: 'candidates', projects: projectsFrom(result.projects),
        reason: str(result.reason) ?? 'project_selection', hasMore: result.has_more_projects === true,
      }
    }
    // A compact receipt can omit the work body and binding while carrying both stable identities.
    const jid = workJobId(result) ?? (result.status === 'opened' ? input.jid : undefined)
    const pid = str(result.project_id) ?? str(object(result.work).project_id)
    if (!jid || (input.jid && input.jid !== jid)) throw new CoreError('CORE_PROTOCOL', 'Core did not return the expected task identity')
    const expectedProject = selected?.id ?? (/^PRJ-\d+$/i.test(project ?? '') ? project?.toUpperCase() : undefined)
    if (project && !expectedProject) throw new CoreError('CONFLICT', 'The selected project is no longer uniquely resolvable')
    if (pid && expectedProject && pid !== expectedProject) throw new CoreError('CONFLICT', 'Core returned a task in a different project')
    const task = await this.bindSession(input.sessionId, jid, pid ?? expectedProject)
    return { status: 'opened', task, bound: true, replayed: result.replayed === true }
  }

  private decode(jid: string, payload: unknown): { revision: number; graph: RecordValue | null; state?: T } {
    const record = object(payload)
    const currentRevision = revision(record.revision)
    if (record.job_id !== jid || !currentRevision || (record.orchestration !== null && !record.orchestration)) {
      throw new CoreError('CORE_PROTOCOL', 'Core returned an invalid orchestration receipt')
    }
    if (record.orchestration === null) return { revision: currentRevision, graph: null }
    const graph = object(record.orchestration)
    if (graph.jid !== jid || !Array.isArray(graph.events)) throw new CoreError('CORE_PROTOCOL', 'Core returned the wrong orchestration graph')
    const state = graph.events.map(object).find(event => event.type === OFFICE_STATE)?.state
    if (!state) return { revision: currentRevision, graph }
    const entry = object(state)
    if (entry.id !== jid || !revision(entry.revision) || !str(entry.projectId) || !str(entry.intent)) {
      throw new CoreError('CORE_PROTOCOL', 'Office state does not match the Core task')
    }
    return { revision: currentRevision, graph, state: state as T }
  }

  async get(jid: string): Promise<{ revision: number; graph: RecordValue | null; state?: T }> {
    return this.decode(jid, await this.transport.call('get_orchestration', { jid }))
  }

  async load(jid: string): Promise<T | undefined> {
    try { return (await this.get(jid)).state }
    catch (error) {
      if (coreCode(error, 'NOT_FOUND')) return undefined
      throw error
    }
  }

  async compareAndSwap(jid: string, expectedRevision: number | null, next: T): Promise<boolean> {
    if (next.id !== jid) throw new CoreError('INVALID_SCOPE', 'Office state belongs to another task')
    if (next.revision !== (expectedRevision ?? 0) + 1) {
      throw new CoreError('INVALID_ARGUMENT', 'The Office revision must advance by one')
    }
    const at = new Date().toISOString()
    const persisted = JSON.parse(JSON.stringify(next)) as T
    for (let retry = 0; retry < 4; retry++) {
      const current = await this.get(jid)
      if (current.graph && !current.state) throw new CoreError('CONFLICT', 'This Core task already contains another orchestration')
      if ((current.state?.revision ?? null) !== expectedRevision) return false
      if (current.state && current.state.projectId !== next.projectId) throw new CoreError('INVALID_SCOPE', 'The task project cannot change')
      const task = await this.task(jid, next.projectId)
      if (task.revision !== current.revision) continue
      const plan = {
        jid, title: task.title, workRoot: task.workRoot, version: next.revision,
        createdAt: str(current.graph?.createdAt) ?? at, updatedAt: at,
        nodes: graphNodes(persisted, at), events: [{ type: OFFICE_STATE, at, summary: task.title, state: persisted }],
      }
      const token = await this.leaseToken(jid)
      try {
        const payload = await this.transport.call('save_orchestration', {
          jid, revision: current.revision, plan, lease_token: token,
        })
        return isDeepStrictEqual(this.decode(jid, payload).state, persisted)
      } catch (error) {
        if (coreCode(error, 'LEASE_REQUIRED') && !this.options.leaseToken) {
          await this.acquireLease(jid, token)
          continue
        }
        if (coreCode(error, 'CONFLICT')) continue
        if (coreCode(error, 'TIMEOUT', 'ENTRY_UNAVAILABLE')) {
          const latest = await this.get(jid)
          const sameState = isDeepStrictEqual(latest.state, persisted)
          if (latest.revision > current.revision && sameState) return true
          if (latest.revision !== current.revision || sameState) {
            throw new CoreError('WRITE_UNCONFIRMED', 'Core did not confirm the complete saved Office state and its advanced revision')
          }
        }
        throw error
      }
    }
    throw new CoreError('CONFLICT', 'The Core task changed repeatedly before the Office update could be saved')
  }

  private leaseFile(jid: string): string {
    if (!/^JOB-\d+$/.test(jid)) throw new CoreError('INVALID_ARGUMENT', 'Invalid Core task identity')
    const root = this.options.leaseRoot ?? join(this.workspace, '.workspace', 'next-office-leases')
    if (!isAbsolute(root)) throw new CoreError('INVALID_SCOPE', 'The Core lease directory must be absolute')
    return join(root, `${jid}.json`)
  }

  private async localLease(jid: string): Promise<CoreLease | undefined> {
    const path = this.leaseFile(jid)
    try {
      if (await realpath(path) !== join(await realpath(dirname(path)), `${jid}.json`)) {
        throw new CoreError('INVALID_SCOPE', 'The Core lease receipt path has been redirected')
      }
      const data = object(JSON.parse(await readFile(path, 'utf8')))
      if (!str(data.token) || typeof data.expires !== 'number' || !Number.isFinite(data.expires)) {
        throw new CoreError('INVALID_DATA', 'The stored Core lease receipt is incomplete')
      }
      return { token: data.token as string, expires: data.expires }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    }
  }

  private async leaseToken(jid: string): Promise<string | undefined> {
    if (this.options.leaseToken) return this.options.leaseToken(jid)
    const lease = await this.localLease(jid)
    return lease && lease.expires * 1_000 > Date.now() ? lease.token : undefined
  }

  private async acquireLease(jid: string, rejected?: string): Promise<string> {
    const path = this.leaseFile(jid)
    const folder = dirname(path)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const release = await lockfile.lock(path, { realpath: false, retries: { retries: 12, minTimeout: 80, maxTimeout: 400 } })
    try {
      const local = await this.localLease(jid)
      if (local && local.token !== rejected && local.expires * 1_000 > Date.now()) return local.token
      const current = await this.get(jid)
      const claimed = object(await this.transport.call('claim_job', {
        jid, owner: 'AI Workspace NEXT', revision: current.revision, ttl: 120,
      }))
      const lease = object(claimed.lease)
      if (claimed.job_id !== jid || !str(lease.token) || typeof lease.expires !== 'number' || !Number.isFinite(lease.expires)) {
        throw new CoreError('WRITE_UNCONFIRMED', 'Core did not return the lease receipt')
      }
      const temporary = join(folder, `.pending-${randomUUID()}`)
      try {
        const file = await open(temporary, 'wx', 0o600)
        try {
          await file.writeFile(JSON.stringify({ token: lease.token, expires: lease.expires }))
          await file.sync()
        } finally { await file.close() }
        await rename(temporary, path)
        const dir = await open(folder, constants.O_RDONLY)
        try { await dir.sync() } finally { await dir.close() }
      } finally { await unlink(temporary).catch(() => undefined) }
      return lease.token as string
    } finally { await release() }
  }

  async projectSources(projectId: string, query: string, limit = 8): Promise<CoreProjectSource[]> {
    if (!query.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new CoreError('INVALID_ARGUMENT', 'A source query and a bounded result limit are required')
    }
    const root = await this.projectDirectory(projectId)
    const selected = join(root, '资料')
    if (await realpath(selected) !== selected) throw new CoreError('INVALID_SCOPE', 'The project material directory is redirected')
    const located = new Map<string, CoreProjectSource>()
    const folders = [selected]
    const search = query.trim().normalize('NFC').toLowerCase()
    let remaining = 1_000
    // Files with unsupported extraction formats remain selectable by name.
    while (folders.length && located.size < limit && remaining > 0) {
      const folder = folders.shift()!
      if (await realpath(folder) !== folder) continue
      for await (const entry of await opendir(folder)) {
        if (--remaining < 0 || located.size >= limit) break
        if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue
        const path = join(folder, entry.name)
        if (entry.isDirectory()) folders.push(path)
        if (entry.isFile() && entry.name.normalize('NFC').toLowerCase().includes(search)) {
          const locator = relative(root, path)
          located.set(locator, { name: entry.name, path: locator })
        }
      }
    }
    if (located.size) return [...located.values()].sort((a, b) => a.path.localeCompare(b.path))
    const result = object(await this.transport.call('search_sources', { project_id: projectId, query, limit }))
    if (!Array.isArray(result.matches)) return []
    for (const match of result.matches.map(object)) {
      const path = str(match.source_path)
      if (match.project_id === projectId && path) located.set(path, { name: basename(path), path })
    }
    return [...located.values()]
  }

  private async projectDirectory(projectId: string): Promise<string> {
    const project = await this.project(projectId)
    if (!project.path || isAbsolute(project.path) || project.path.split('/').includes('..')) {
      throw new CoreError('INVALID_SCOPE', 'Core did not identify a local project directory')
    }
    const root = await realpath(this.workspace)
    const projectRoot = resolve(root, project.path)
    if (await realpath(projectRoot) !== projectRoot || !within(root, projectRoot)) {
      throw new CoreError('INVALID_SCOPE', 'The project directory does not match the workspace scope')
    }
    return projectRoot
  }

  async readProjectFile(projectId: string, source: string, commit?: string): Promise<CoreProjectFile> {
    if (!source.trim() || source.split('/').some(part => ['..', '.git', '.workspace'].includes(part))) {
      throw new CoreError('INVALID_SCOPE', 'Select a file in the current project material scope')
    }
    const projectRoot = await this.projectDirectory(projectId)
    const result = object(await this.transport.call('read_project_file', { project_id: projectId, path: source, commit }))
    const path = str(result.path)
    const hash = str(result.sha256)
    const observed = str(result.commit)
    if (result.project_id !== projectId || !path || isAbsolute(path) || path.split('/').some(part => ['..', '.git', '.workspace'].includes(part)) ||
        !hash || !/^[a-f0-9]{64}$/.test(hash) || (commit && observed !== commit.toLowerCase())) {
      throw new CoreError('CORE_PROTOCOL', 'Core could not verify the requested project material version')
    }
    const bytes = observed ? await readGitBlob(projectRoot, path, observed) : await readScopedFile(resolve(projectRoot, path), [projectRoot])
    if (sha256(bytes) !== hash) throw new CoreError('CONFLICT', 'The project material differs from the version verified by Core')
    return { projectId, path, hash, commit: observed, bytes }
  }

  async receiveSource(jid: string, projectId: string, name: string, bytes: Uint8Array, sourceRef: string,
    replacement?: { expectedHash: string }): Promise<{ path: string; hash: string; revision: number }> {
    await this.task(jid, projectId)
    const token = await this.leaseToken(jid)
    const receive = async (lease_token?: string) => object(await this.transport.call('receive_source', {
      jid, project_id: projectId, name, content_base64: Buffer.from(bytes).toString('base64'), source_ref: sourceRef,
      lease_token, confirm: Boolean(replacement), expected_hash: replacement?.expectedHash,
    }))
    let result: RecordValue
    try {
      result = await receive(token)
    } catch (error) {
      if (!coreCode(error, 'LEASE_REQUIRED') || this.options.leaseToken) throw error
      result = await receive(await this.acquireLease(jid, token))
    }
    const path = str(result.path)
    const hash = str(result.hash)
    const jobRevision = revision(result.job_revision)
    if (!path || !hash || hash !== sha256(bytes) || !jobRevision) {
      throw new CoreError('CORE_PROTOCOL', 'The project reception receipt did not verify the original bytes')
    }
    return { path, hash, revision: jobRevision }
  }
}

export interface CoreProjectFile { projectId: string; path: string; hash: string; commit?: string; bytes: Buffer }

async function readGitBlob(root: string, path: string, commit: string): Promise<Buffer> {
  if (!/^[a-f0-9]{40,64}$/.test(commit) || await realpath(resolve(root, '.git')) !== resolve(root, '.git')) {
    throw new CoreError('INVALID_SCOPE', 'The observed project file or commit is invalid')
  }
  return new Promise((resolveBlob, reject) => {
    const git = spawn('git', ['-C', root, '--git-dir', resolve(root, '.git'), 'show', `${commit}:${path}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const chunks: Buffer[] = []
    git.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    git.on('error', () => reject(new CoreError('ENTRY_UNAVAILABLE', 'Git could not read the observed project material')))
    git.on('close', code => {
      if (code === 0) resolveBlob(Buffer.concat(chunks))
      else reject(new CoreError('NOT_FOUND', 'The observed project material is unavailable from the project repository'))
    })
  })
}

const nodeStatus: Record<StepStatus, string> = {
  waiting: 'blocked', ready: 'ready', blocked: 'blocked', claimed: 'dispatching', submitting: 'dispatching', accepted: 'dispatching',
  running: 'running', completed: 'succeeded', failed: 'failed', withdrawn: 'stopped', historical: 'superseded',
}

function graphNodes(state: OfficeRecord, at: string): RecordValue {
  const task = state as OfficeTask
  if (!Array.isArray(task.steps) || !Array.isArray(task.planHistory)) return {}
  const steps = new Map(task.steps.map(step => [step.id, step]))
  const plans = [...task.planHistory, task.plan]
  const graphId = (id: string) => `s-${sha256(Buffer.from(id)).slice(0, 62)}`
  return Object.fromEntries(task.steps.map(step => {
    const plan = plans.findLast(candidate => candidate?.stepIds.includes(step.id))
    const planSteps = new Map(plan?.stepIds.map(id => [steps.get(id)?.spec.id, id]))
    const dependencies = [...new Set([...step.spec.dependencies, ...(step.spec.when ? [step.spec.when.stepId] : [])])]
      .map(id => planSteps.get(id)).filter((id): id is string => typeof id === 'string').map(graphId)
    const attempt = step.attempts.at(-1)
    const id = graphId(step.id)
    return [id, {
      id, title: step.spec.title, source: step.spec.executor.kind, plannedAgent: step.spec.executor.agentId ?? step.spec.executor.kind,
      status: nodeStatus[stepStatus(task, step)], attempt: step.attempts.length, updatedAt: at, dependencies,
      artifacts: attempt?.artifacts.map(artifact => ({ ref: artifact.location, sha256: artifact.sha256, name: artifact.key,
        mime: artifact.kind === 'text' ? 'text/plain' : 'application/octet-stream' })) ?? [],
    }]
  }))
}
