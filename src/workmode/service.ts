import { isAbsolute, join } from 'node:path'
import { WorkGraphStore, type WorkAgent, type WorkGraphLedger, type GraphStorage } from './store.ts'

export type NodeSource = 'dsh' | 'bridge' | 'workspace' | 'supervisor'
export type NodeStatus = 'blocked' | 'ready' | 'dispatching' | 'running' | 'stopping' | 'stopped' | 'succeeded' | 'failed' | 'superseded'
export const BRIDGE_PROTOCOL_PENDING = '等待协议回报'

export interface ArtifactReference {
  ref: string
  sha256: string
  name: string
  mime: string
}

export interface RunRecord {
  id: string
  source: Extract<NodeSource, 'dsh' | 'bridge'>
  agent: string
  protocol: string
  startedAt: string
  endedAt?: string
  status: 'running' | 'succeeded' | 'failed'
  error?: string
  awaiting?: string
}

/** A retained terminal attempt. Reassignment never deletes an unaccepted candidate. */
export interface PreviousAttempt {
  attempt: number
  run: RunRecord
  artifacts: ArtifactReference[]
  observed?: WorkNode['observed']
  acceptance?: WorkNode['acceptance']
  reason?: string
}

export interface WorkNode {
  id: string
  title: string
  description?: string
  source: NodeSource
  plannedAgent: string
  dependencies: string[]
  status: NodeStatus
  attempt: number
  dispatchKey?: string
  actualAgent?: string
  actualProtocol?: string
  run?: RunRecord
  artifacts: ArtifactReference[]
  /** Terminal attempts replaced by a later assignment; used for audit and hand-off, never for acceptance. */
  previousAttempts?: PreviousAttempt[]
  revisionOf?: string
  reason?: string
  observed?: { hashes: string[]; evidence: string; at: string }
  acceptance?: { status: 'accepted' | 'returned'; hashes: string[]; evidence: string; at: string }
  replacedDependencies?: string[]
  updatedAt: string
}

export interface WorkGraph {
  jid: string
  title: string
  /** A directory returned by AI Workspace. It is only passed through to an executor. */
  workRoot: string
  version: number
  createdAt: string
  updatedAt: string
  nodes: Record<string, WorkNode>
  events: WorkEvent[]
  delivery?: { hashes: string[]; evidence: string; at: string; confirmedAt?: string }
  /** A task-level stop request. It outlives host restarts and blocks every new dispatch. */
  halt?: { reason: string; at: string; confirmedAt?: string }
}

export interface WorkEvent { at: string; type: string; nodeId?: string; summary: string; dedupeKey?: string }
export interface NodeInput { id: string; title: string; description?: string; source: NodeSource; plannedAgent: string; dependencies?: string[] }
/** A project-selection question that has been shown to a person but not yet answered. */
export interface PendingWorkIntake {
  request: { id: string; text: string }
  choices: {
    status: 'candidates'
    match: 'none' | 'ambiguous'
    reason: string
    intent: string
    projects?: { project_id: string; name: string; aliases?: string[] }[]
    tasks?: { job_id: string; title: string; project_ids?: string[] }[]
    closed_tasks?: { job_id: string; title: string; project_ids?: string[] }[]
    has_more_projects?: boolean
    /** Older ledgers may not have a Core binding snapshot. Validate before trusting it. */
    session_binding?: unknown
  }
}
export interface StartClaim { node: WorkNode; repeated: boolean }
export interface RunAttempt {
  jid: string
  graphVersion: number
  node: WorkNode
  /** Workspace-controlled child directory reserved for this attempt. */
  attemptDirectory: string
}

/** Identifies a graph transition that cannot be applied to the current task. */
export class WorkGraphError extends Error {}
export type WorkGraphServiceOptions = ({ stateFile: string } | { storage: GraphStorage<WorkGraph> }) & { now?: () => Date }
type SettingsMethod = 'rememberProject' | 'preferredProject' | 'agents' | 'configureAgents' | 'pendingIntake' | 'savePendingIntake' | 'clearPendingIntake'
type JobMethod = Exclude<keyof WorkGraphService, SettingsMethod | 'listGraphs' | 'recoverRunning'>
export type WorkGraphs = Pick<WorkGraphService, SettingsMethod> & {
  [K in JobMethod]: (...args: Parameters<WorkGraphService[K]>) => ReturnType<WorkGraphService[K]> | Promise<ReturnType<WorkGraphService[K]>>
}

/**
 * Execution graph service for the local DSH work mode.
 * It records only orchestration evidence and references to AI Workspace artifacts.
 */
export class WorkGraphService {
  private readonly store: GraphStorage<WorkGraph>
  private readonly now: () => Date

  constructor(options: WorkGraphServiceOptions) {
    this.store = 'storage' in options ? options.storage : new WorkGraphStore(options.stateFile)
    this.now = options.now ?? (() => new Date())
  }

  configureAgents(agents: Array<Omit<WorkAgent, 'updatedAt' | 'enabled'> & { enabled?: boolean }>): WorkAgent[] {
    return this.mutate(ledger => {
      const at = this.time()
      for (const agent of agents) {
        this.assertSafeId(agent.id)
        const previous = ledger.agents[agent.id]
        ledger.agents[agent.id] = { ...agent, enabled: agent.enabled ?? previous?.enabled ?? true, updatedAt: at }
      }
      return Object.values(ledger.agents)
    })
  }

  agents(): WorkAgent[] { return Object.values(this.ledger().agents) }

  rememberProject(sessionId: string, jid: string, projectId: string, messageId?: string, inputMessageId?: string): void {
    this.mutate(ledger => {
      const sessions = ledger.sessions ?? (ledger.sessions = {})
      sessions[sessionId] = {jid, projectId, messageId, ...(inputMessageId ? {inputMessageId} : {})}
      if (ledger.intake) delete ledger.intake[sessionId]
    })
  }
  preferredProject(sessionId: string) { return this.ledger().sessions?.[sessionId] }

  pendingIntake(sessionId: string): PendingWorkIntake | undefined {
    const value=this.ledger().intake?.[sessionId]
    return value ? structuredClone(value as PendingWorkIntake) : undefined
  }

  savePendingIntake(sessionId: string, intake: PendingWorkIntake): void {
    this.mutate(ledger => {
      const pending=ledger.intake ?? (ledger.intake={})
      pending[sessionId]=structuredClone(intake)
    })
  }

  clearPendingIntake(sessionId: string): void {
    this.mutate(ledger => { if (ledger.intake) delete ledger.intake[sessionId] })
  }

  createGraph(input: { jid: string; title: string; workRoot: string; nodes: NodeInput[] }): WorkGraph {
    if (!input.jid || !input.title || !isAbsolute(input.workRoot)) throw new WorkGraphError('jid、标题和 AI Workspace 受控工作目录是必填项')
    return this.mutate(ledger => {
      if (ledger.graphs[input.jid]) return structuredClone(ledger.graphs[input.jid]!)
      const at = this.time(); const nodes: Record<string, WorkNode> = {}
      for (const item of input.nodes) { this.validateNodeInput(item, nodes); nodes[item.id] = { ...item, dependencies: [...(item.dependencies ?? [])], status: 'blocked', attempt: 0, artifacts: [], updatedAt: at } }
      this.assertAcyclic(nodes)
      const graph: WorkGraph = { jid: input.jid, title: input.title, workRoot: input.workRoot, version: 1, createdAt: at, updatedAt: at, nodes, events: [] }
      this.refreshReady(graph); this.event(graph, 'graph_created', `创建任务图 ${input.title}`, `create:${input.jid}`)
      ledger.graphs[input.jid] = graph; return structuredClone(graph)
    })
  }

  /** Replaces an entirely unstarted draft plan while retaining an audit event for the prior version. */
  replaceDraftPlan(jid: string, input: { expectedVersion: number; nodes: NodeInput[]; reason: string }): WorkGraph {
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) throw new WorkGraphError('调整计划需要当前任务图版本号')
    if (!input.reason.trim()) throw new WorkGraphError('调整计划需要说明原因')
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid)
      this.assertNotDelivered(graph)
      const fingerprint = JSON.stringify(input.nodes.map(node => ({
        id: node.id, title: node.title, source: node.source, plannedAgent: node.plannedAgent, dependencies: node.dependencies ?? [],
      })))
      const dedupeKey = 'plan:' + input.expectedVersion + ':' + fingerprint
      if (graph.events.some(event => event.dedupeKey === dedupeKey)) return structuredClone(graph)
      if (graph.version !== input.expectedVersion) throw new WorkGraphError('任务图已更新到版本 ' + graph.version + '，请先读取当前计划再调整')
      if (Object.values(graph.nodes).some(node => node.attempt > 0 || !['blocked','ready'].includes(node.status))) {
        throw new WorkGraphError('已有节点已启动或结束，不能覆盖任务图；请追加或退回修订节点')
      }
      const at = this.time()
      const nodes: Record<string, WorkNode> = {}
      for (const item of input.nodes) {
        this.validateNodeInput(item, nodes)
        nodes[item.id] = { ...item, dependencies:[...(item.dependencies ?? [])], status:'blocked', attempt:0, artifacts:[], updatedAt:at }
      }
      this.assertAcyclic(nodes)
      const prior = Object.values(graph.nodes).map(node => node.id + ' ' + node.title + '（' + node.source + '/' + node.plannedAgent + '）').join('；')
      graph.nodes = nodes
      graph.version++
      this.refreshReady(graph)
      this.event(graph, 'plan_replanned', '计划 v' + input.expectedVersion + ' 已调整为 v' + graph.version + '。原因：' + input.reason + '。上一版：' + prior, dedupeKey)
      return structuredClone(graph)
    })
  }

  graph(jid: string): WorkGraph { return structuredClone(this.mustGraph(this.ledger(), jid)) }
  findGraph(jid: string): WorkGraph | undefined { return this.store.snapshot().graphs[jid] }
  listGraphs(): WorkGraph[] { return Object.values(this.ledger().graphs).map(graph => structuredClone(graph)) }
  /** UI-safe snapshot. Artifact refs are opaque AI Workspace references, never file contents. */
  snapshot(jid: string): WorkGraph { return this.graph(jid) }

  addNode(jid: string, node: NodeInput, reason: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); this.assertNotDelivered(graph); this.validateNodeInput(node, graph.nodes); const at = this.time()
      graph.nodes[node.id] = { ...node, dependencies: [...(node.dependencies ?? [])], status: 'blocked', attempt: 0, artifacts: [], updatedAt: at }; this.assertAcyclic(graph.nodes); this.changed(graph, 'node_added', node.id, reason); this.refreshReady(graph); return structuredClone(graph) })
  }

  /** Retire a never-started step and let its waiting successors follow the original prerequisites. */
  retireStep(jid: string, nodeId: string, reason: string, expectedVersion: number): WorkGraph {
    if (!reason.trim()) throw new WorkGraphError('请说明移除步骤的原因')
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid)
      this.assertNotDelivered(graph)
      const node = this.mustNode(graph, nodeId)
      const key = 'retire:' + expectedVersion + ':' + nodeId + ':' + reason
      if (graph.events.some(event => event.dedupeKey === key)) return structuredClone(graph)
      if (graph.version !== expectedVersion) throw new WorkGraphError('任务图已更新，请打开当前版本再调整')
      if (node.attempt || !['ready','blocked'].includes(node.status)) throw new WorkGraphError('仅可移除尚未启动的步骤')
      const downstream = Object.values(graph.nodes).filter(n => n.status !== 'superseded' && n.dependencies.includes(nodeId))
      if (downstream.some(n => !['ready','blocked'].includes(n.status))) throw new WorkGraphError('后续步骤已开始，不能移除该前置步骤')
      node.status = 'superseded'
      node.reason = reason
      node.updatedAt = this.time()
      for (const next of downstream) {
        next.replacedDependencies = [...new Set([...(next.replacedDependencies ?? []), ...next.dependencies])]
        next.dependencies = [...new Set(next.dependencies.flatMap(id => id === nodeId ? node.dependencies : [id]))]
        next.status = 'blocked'
        next.updatedAt = node.updatedAt
      }
      this.changed(graph, 'step_retired', nodeId, reason, key)
      this.refreshReady(graph)
      return structuredClone(graph)
    })
  }

  /** Adds a revision as a new node, then redirects the named downstream node to it. */
  addRevision(jid: string, input: NodeInput & { revisionOf: string; redirects: string[]; reason: string }): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const old = graph.nodes[input.revisionOf]
      this.assertNotDelivered(graph)
      if (!old) throw new WorkGraphError(`原节点不存在：${input.revisionOf}`)
      this.validateNodeInput(input, graph.nodes); const at = this.time()
      graph.nodes[input.id] = { ...input, dependencies: [...(input.dependencies ?? [input.revisionOf])], revisionOf: input.revisionOf, status: 'blocked', attempt: 0, artifacts: [], updatedAt: at }
      for (const id of input.redirects) {
        const target = graph.nodes[id]
        if (!target) throw new WorkGraphError(`下游节点不存在：${id}`)
        if (!['ready','blocked'].includes(target.status)) throw new WorkGraphError(`已派出节点不能无声改接：${id}`)
        target.replacedDependencies = [...target.dependencies]; target.dependencies = target.dependencies.map(dependency => dependency === input.revisionOf ? input.id : dependency)
        target.status = 'blocked'; target.updatedAt = at
      }
      this.assertAcyclic(graph.nodes); this.changed(graph, 'revision_added', input.id, input.reason); this.refreshReady(graph)
      return structuredClone(graph)
    })
  }

  claimStart(jid: string, nodeId: string, dispatchKey: string, expectedAttempt?: number): StartClaim {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (graph.delivery || graph.halt || Object.values(graph.nodes).some(n => n.status === 'stopped' || n.status === 'stopping')) throw new WorkGraphError('任务已停止或交付，不能继续派工')
      if (!dispatchKey) throw new WorkGraphError('派工键不能为空')
      if (node.dispatchKey === dispatchKey && ['dispatching', 'running'].includes(node.status)) return { node: structuredClone(node), repeated: true }
      if (node.status !== 'ready') throw new WorkGraphError(`节点 ${nodeId} 当前不能启动：${node.status}`)
      if (expectedAttempt !== undefined && node.attempt !== expectedAttempt) throw new WorkGraphError('执行尝试已更新，请先核对当前运行')
      if (node.source === 'bridge') { const agent = ledger.agents[node.plannedAgent]; if (!agent?.available || !agent.enabled) throw new WorkGraphError(`本地代理当前不可派工：${node.plannedAgent}`) }
      if (!['dsh', 'bridge'].includes(node.source)) throw new WorkGraphError(`节点 ${nodeId} 不由执行器启动：${node.source}`)
      node.status = 'dispatching'; node.dispatchKey = dispatchKey; node.attempt++; node.updatedAt = this.time(); this.event(graph, 'node_claimed', `声明第 ${node.attempt} 次派工`, undefined, nodeId)
      return { node: structuredClone(node), repeated: false }
    })
  }

  /**
   * Returns the one directory an executor may use for this attempt. The AI Workspace adapter
   * creates it after checking that `workRoot` is a controlled root. The graph service never
   * writes business files itself.
   */
  attempt(jid: string, nodeId: string): RunAttempt {
    const graph = this.graph(jid); const node = graph.nodes[nodeId]
    if (!node || !['dispatching', 'running'].includes(node.status)) throw new WorkGraphError('节点尚未声明派工')
    return { jid, graphVersion: graph.version, node, attemptDirectory: join(graph.workRoot, '.workspace', 'local-work', 'attempts', node.id, String(node.attempt)) }
  }

  recordRun(jid: string, nodeId: string, dispatchKey: string, run: Omit<RunRecord, 'startedAt' | 'status'>): WorkNode {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.dispatchKey !== dispatchKey) throw new WorkGraphError('运行回报没有匹配的派工声明')
      if (node.run?.id === run.id && node.run.source === run.source && node.run.agent === run.agent) return structuredClone(node)
      if (node.status !== 'dispatching') throw new WorkGraphError('运行回报没有匹配的派工声明')
      if (run.source !== node.source || (node.source === 'bridge' && run.agent !== node.plannedAgent)) throw new WorkGraphError('运行来源或执行者与计划不一致')
      node.run = { ...run, startedAt: this.time(), status: 'running' }; node.actualAgent = run.agent; node.actualProtocol = run.protocol
      node.status = graph.halt ? 'stopping' : 'running'; if (graph.halt) node.reason = graph.halt.reason; node.updatedAt = this.time()
      this.event(graph, 'run_started', `${run.source} 已返回运行编号 ${run.id}`, undefined, nodeId)
      if (graph.halt) this.event(graph, 'stop_requested', graph.halt.reason, `halt-run:${run.id}`, nodeId)
      return structuredClone(node)
    })
  }

  /** Persist a Bridge run's first known protocol once while the run is active. */
  observeRunProtocol(jid: string, nodeId: string, runId: string, protocol: string): void {
    this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.run?.id !== runId || node.run.source !== 'bridge' || !['running', 'stopping'].includes(node.status) ||
        ![BRIDGE_PROTOCOL_PENDING, 'unknown'].includes(node.run.protocol) || !['acp', 'exec'].includes(protocol.toLowerCase())) return
      node.run.protocol = protocol
      node.actualProtocol = protocol
      node.updatedAt = this.time()
      this.event(graph, 'run_protocol_observed', `已回读运行协议 ${protocol}`, `protocol:${runId}`, nodeId)
    })
  }

  completeNode(jid: string, nodeId: string, runId: string, input: { succeeded: boolean; artifacts?: ArtifactReference[]; error?: string; outcomeKey: string; actualProtocol?: string }): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (graph.events.some(event => event.dedupeKey === input.outcomeKey)) return structuredClone(graph)
      if (node.run?.id !== runId || node.status !== 'running') throw new WorkGraphError('完成回报不是当前运行')
      if (input.succeeded && (!input.artifacts?.length || input.artifacts.some(artifact => !this.validArtifact(artifact)))) throw new WorkGraphError('成功完成必须含有可核对的产物引用和 SHA-256')
      this.clearRunAwaiting(graph, node)
      node.status = input.succeeded ? 'succeeded' : 'failed'; node.artifacts = input.artifacts ? structuredClone(input.artifacts) : []; node.run = { ...node.run, protocol: input.actualProtocol ?? node.run.protocol, status: input.succeeded ? 'succeeded' : 'failed', endedAt: this.time(), error: input.error }; node.actualProtocol = node.run.protocol; node.updatedAt = this.time()
      if (!input.succeeded) node.reason = input.error
      this.event(graph, input.succeeded ? 'run_succeeded' : 'run_failed', input.succeeded ? '执行产物已回写，等待验收' : input.error ?? '执行失败', input.outcomeKey, nodeId); this.refreshReady(graph)
      return structuredClone(graph)
    })
  }

  /** Records the exact artifacts inspected by the supervisor. Evidence is an opaque readback receipt. */
  observeArtifacts(jid: string, nodeId: string, hashes: string[], evidence: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.status !== 'succeeded') throw new WorkGraphError('只能检查已完成节点'); const known = node.artifacts.map(artifact => artifact.sha256).sort()
      if (!hashes.length || [...hashes].sort().join(',') !== known.join(',') || !evidence) throw new WorkGraphError('检查必须绑定当前节点完整产物哈希与读回凭证')
      node.observed = { hashes: [...hashes].sort(), evidence, at: this.time() }; this.event(graph, 'artifact_observed', evidence, undefined, nodeId); return structuredClone(graph) })
  }

  applyReview(jid: string, nodeId: string, accepted: boolean, reason: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
    if (!node.observed) throw new WorkGraphError('验收前必须先读回并登记产物')
    const hashes = node.artifacts.map(artifact => artifact.sha256).sort()
    if (hashes.join(',') !== node.observed.hashes.join(',')) throw new WorkGraphError('验收观察未覆盖当前完整产物集')
    node.acceptance = { status: accepted ? 'accepted' : 'returned', ...node.observed }
    if (!accepted) node.reason = reason
    this.event(graph, accepted ? 'artifact_accepted' : 'artifact_returned', reason, undefined, nodeId)
    return structuredClone(graph) })
  }

  /** Completes a supervisor inspection node only after it reads a named executor artifact. */
  completeSupervisor(jid: string, nodeId: string, artifactNodeId: string, hashes: string[], evidence: string, accepted: boolean, reason: string): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId); const artifact = this.mustNode(graph, artifactNodeId)
      if (node.source !== 'supervisor' || node.status !== 'ready') throw new WorkGraphError('主控检查节点尚未就绪')
      const inputs = new Set(node.dependencies)
      const isFinal = !Object.values(graph.nodes).some(step => step.status !== 'superseded' && step.dependencies.includes(node.id))
      if (isFinal) {
        // The last dependency can be an independent review report. Deliver the inspected work product in that chain.
        for (const dependency of inputs) for (const parent of graph.nodes[dependency]?.dependencies ?? []) inputs.add(parent)
      }
      if (!inputs.has(artifactNodeId) || artifact.status !== 'succeeded' || artifact.acceptance?.status === 'returned'
        || [...inputs].some(id => graph.nodes[id]?.revisionOf === artifactNodeId && graph.nodes[id]?.status !== 'superseded')) {
        throw new WorkGraphError('请选择本次检查所依赖、已完成且未被修订替代的产物')
      }
      const known = artifact.artifacts.map(item => item.sha256).sort()
      if (!hashes.length || [...hashes].sort().join(',') !== known.join(',') || !evidence) throw new WorkGraphError('主控检查必须读回完整目标产物并保存凭证')
      if (artifact.observed?.hashes.join(',') !== known.join(',')) throw new WorkGraphError('请先读回该版本的全部文件')
      artifact.acceptance = { status: accepted ? 'accepted' : 'returned', ...artifact.observed }
      if (!accepted) artifact.reason = reason
      node.acceptance = { status: accepted ? 'accepted' : 'returned', hashes: known, evidence: reason, at: this.time() }; node.reason = reason
      node.status = 'succeeded'; node.artifacts = structuredClone(artifact.artifacts); node.updatedAt = this.time()
      this.event(graph, accepted ? 'supervisor_accepted' : 'supervisor_returned', reason, undefined, nodeId); this.refreshReady(graph)
      return structuredClone(graph)
    })
  }

  /** Atomically records a rejection, inserts one revision node, and blocks/redirects future work. */
  returnWithRevision(jid: string, reviewNodeId: string, artifactNodeId: string, hashes: string[], evidence: string, revision: NodeInput & { revisionOf: string; redirects: string[]; reason: string }): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid)
      this.assertNotDelivered(graph)
      const repeated = graph.nodes[revision.id]
      if (repeated?.revisionOf) {
        if (repeated.revisionOf !== artifactNodeId || repeated.plannedAgent !== revision.plannedAgent || repeated.reason !== revision.reason) throw new WorkGraphError('修订编号已被另一决定使用')
        return structuredClone(graph)
      }
      const review = this.mustNode(graph, reviewNodeId); const artifact = this.mustNode(graph, artifactNodeId)
      if (review.source !== 'supervisor' || review.status !== 'ready' || !review.dependencies.includes(artifactNodeId) || artifact.status !== 'succeeded') throw new WorkGraphError('退回必须来自就绪的主控检查节点')
      const known = artifact.artifacts.map(item => item.sha256).sort()
      if (!hashes.length || [...hashes].sort().join(',') !== known.join(',') || !evidence) throw new WorkGraphError('退回必须绑定完整读回产物')
      if (artifact.observed?.hashes.join(',') !== known.join(',')) throw new WorkGraphError('请先读回该版本的全部文件')
      if (revision.revisionOf !== artifactNodeId || !['bridge','dsh'].includes(revision.source)) throw new WorkGraphError('修订必须指向退回的原产物和可派工执行者')
      if (repeated && (repeated.attempt > 0 || !['blocked','ready'].includes(repeated.status)
        || repeated.source !== revision.source || repeated.plannedAgent !== revision.plannedAgent
        || !repeated.dependencies.some(id => id === reviewNodeId || id === artifactNodeId))) {
        throw new WorkGraphError('已有步骤无法作为本次修订，请选尚未运行且依赖初稿或本次检查的同一执行者步骤')
      }
      const revisionDependencies = [...new Set([...(repeated?.dependencies ?? []), ...(revision.dependencies ?? []), artifactNodeId, reviewNodeId])]
      if (!repeated) this.validateNodeInput({...revision,dependencies:revisionDependencies}, graph.nodes)
      const at = this.time(); artifact.acceptance = { status: 'returned', ...artifact.observed }; artifact.reason = revision.reason
      review.acceptance = { status: 'returned', hashes: known, evidence: revision.reason, at }; review.status = 'succeeded'; review.artifacts = structuredClone(artifact.artifacts); review.reason = revision.reason; review.updatedAt = at
      graph.nodes[revision.id] = { ...repeated, ...revision, dependencies: revisionDependencies, revisionOf: artifactNodeId, status: 'blocked', attempt: 0, artifacts: [], updatedAt: at }
      const affected = Object.values(graph.nodes).filter(target =>
        target.id !== reviewNodeId && target.id !== revision.id && ['ready','blocked'].includes(target.status)
        && target.dependencies.some(id => id === artifactNodeId || id === reviewNodeId))
      for (const targetId of new Set([...revision.redirects, ...affected.map(target => target.id)])) {
        if (targetId === revision.id) continue
        const target = this.mustNode(graph, targetId)
        if (!['ready','blocked'].includes(target.status)) throw new WorkGraphError(`已派出节点不能无声改接：${targetId}`)
        const replaces = (id: string) => id === revision.revisionOf || id === reviewNodeId
        if (!target.dependencies.some(replaces)) {
          if (target.dependencies.includes(revision.id)) continue
          throw new WorkGraphError('待改接步骤并不依赖本次退回的稿件或检查')
        }
        target.replacedDependencies = [...new Set([...(target.replacedDependencies ?? []), ...target.dependencies])]
        target.dependencies = [...new Set(target.dependencies.map(id => replaces(id) ? revision.id : id))]; target.status = 'blocked'; target.updatedAt = at
      }
      this.assertAcyclic(graph.nodes); this.changed(graph, 'revision_added', revision.id, revision.reason); this.refreshReady(graph)
      return structuredClone(graph)
    })
  }

  /** A local delivery record can only name hashes the final supervisor node accepted. */
  recordLocalDelivery(jid: string, finalNodeId: string, hashes: string[], evidence: string): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const final = this.mustNode(graph, finalNodeId)
      if (graph.delivery) {
        if (graph.delivery.hashes.join(',') !== [...hashes].sort().join(',')) throw new WorkGraphError('任务已交付另一版本')
        return structuredClone(graph)
      }
      if (graph.halt || Object.values(graph.nodes).some(node => ['stopping', 'stopped'].includes(node.status))) throw new WorkGraphError('任务已停止或停止待确认，不能交付')
      if (final.source !== 'supervisor' || final.status !== 'succeeded') throw new WorkGraphError('只有完成的最终主控验收节点可以交付')
      if (Object.values(graph.nodes).some(n => n.status !== 'superseded' && (n.dependencies.includes(finalNodeId) || n.status !== 'succeeded'))) throw new WorkGraphError('任务仍有待处理节点，或本次验收不是最后一步')
      const accepted = final.acceptance?.status === 'accepted' ? final.acceptance.hashes : []
      if (!hashes.length || [...hashes].sort().join(',') !== [...accepted].sort().join(',') || !evidence) throw new WorkGraphError('交付必须引用最终验收指定的完整哈希')
      graph.delivery = { hashes: [...hashes].sort(), evidence, at: this.time() }; this.event(graph, 'local_delivery_recorded', evidence, undefined, finalNodeId)
      return structuredClone(graph)
    })
  }

  confirmLocalReceipt(jid: string): void {
    this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid)
      if (!graph.delivery) throw new WorkGraphError('当前任务还没有验收后的交付文件')
      if (graph.delivery.confirmedAt) return
      graph.delivery.confirmedAt = this.time()
      this.event(graph, 'workspace_receipt_saved', '已在 AI Workspace 登记本地交付回执')
    })
  }

  reassign(jid: string, nodeId: string, agentId: string | undefined, reason: string, source?: 'bridge' | 'dsh'): WorkGraph {
    return this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      this.assertNotDelivered(graph)
      if (graph.halt || Object.values(graph.nodes).some(n => n.status === 'stopped' || n.status === 'stopping')) {
        throw new WorkGraphError('任务已停止或停止待确认，不能继续改派')
      }
      if (node.source !== 'bridge' && node.source !== 'dsh') throw new WorkGraphError('该节点不由执行器派工')
      if (node.source === 'dsh' ? node.status !== 'failed' : !['blocked', 'ready', 'failed'].includes(node.status)) {
        throw new WorkGraphError('只能改派未启动的 Bridge 节点或确认失败的执行节点')
      }
      const executor = source ?? node.source
      if (executor === 'dsh' && node.source === 'dsh' && agentId && agentId !== node.plannedAgent) {
        throw new WorkGraphError('原生重试沿用当前 DSH 工作步骤和执行者')
      }
      const agent = agentId ?? (executor === node.source ? node.plannedAgent : executor === 'dsh' ? 'DSH 子代理' : undefined)
      if (!agent) throw new WorkGraphError('请指定步骤的执行者')
      if (executor === 'bridge' && (!ledger.agents[agent]?.available || !ledger.agents[agent]?.enabled)) {
        throw new WorkGraphError(`本地代理当前不可派工：${agent}`)
      }
      const previous = node.run ? { attempt: node.attempt, run: structuredClone(node.run), artifacts: structuredClone(node.artifacts),
        observed: node.observed && structuredClone(node.observed), acceptance: node.acceptance && structuredClone(node.acceptance), reason: node.reason } : undefined
      if (previous) node.previousAttempts = [...(node.previousAttempts ?? []), previous]
      node.source = executor; node.plannedAgent = agent; node.dispatchKey = undefined; node.run = undefined
      node.actualAgent = undefined; node.actualProtocol = undefined
      node.artifacts = []; node.observed = undefined; node.acceptance = undefined; node.reason = undefined
      node.status = node.dependencies.every(id => graph.nodes[id]?.status === 'succeeded') ? 'ready' : 'blocked'; node.updatedAt = this.time()
      this.changed(graph, 'node_reassigned', nodeId, previous ? `${reason}；已保留第 ${previous.attempt} 次运行与候选产物` : reason); return structuredClone(graph)
    })
  }

  /** Returns runs that existed before a restart. The caller asks the source adapter for their actual status. */
  recoverRunning(): Array<{ jid: string; node: WorkNode }> {
    const result: Array<{ jid: string; node: WorkNode }> = []
    for (const graph of Object.values(this.ledger().graphs)) for (const node of Object.values(graph.nodes)) {
      if (node.status === 'running' && node.run) result.push({ jid: graph.jid, node: structuredClone(node) })
    }
    return result
  }

  /** Marks a known run as stopping. The host asks DSH or Bridge to stop it, then reports the confirmed outcome. */
  requestStop(jid: string, nodeId: string, reason: string): RunRecord {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.status === 'stopping' && node.run) return structuredClone(node.run)
      if (node.status !== 'running' || !node.run) throw new WorkGraphError('当前节点没有可停止的运行')
      node.status = 'stopping'; node.reason = reason; node.updatedAt = this.time(); this.event(graph, 'stop_requested', reason, undefined, nodeId); return structuredClone(node.run) })
  }

  /** Persist a whole-task stop before an adapter is asked to cancel any executor. */
  halt(jid: string, reason: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid)
      if (graph.delivery) throw new WorkGraphError('任务已交付，不能停止或改写任务图')
      if (graph.halt) return structuredClone(graph)
      const at = this.time(); graph.halt = { reason, at }
      for (const node of Object.values(graph.nodes)) {
        if (['ready', 'blocked'].includes(node.status)) { node.status = 'stopped'; node.reason = reason; node.updatedAt = at }
        else if (node.status === 'running' && node.run) { node.status = 'stopping'; node.reason = reason; node.updatedAt = at; this.event(graph, 'stop_requested', reason, `halt-run:${node.run.id}`, node.id) }
      }
      graph.version++; this.event(graph, 'graph_halt_requested', reason)
      this.refreshHalt(graph)
      return structuredClone(graph) })
  }

  /** The host did not contact an executor because preparing the attempt failed. */
  failBeforeLaunch(jid: string, nodeId: string, dispatchKey: string, detail: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.status !== 'dispatching' || node.dispatchKey !== dispatchKey) return structuredClone(graph)
      node.status = graph.halt ? 'stopped' : 'failed'; node.reason = detail || graph.halt?.reason || '派工准备失败'; node.updatedAt = this.time()
      this.event(graph, graph.halt ? 'unstarted_run_stopped' : 'dispatch_rejected', node.reason, `unstarted:${dispatchKey}`, nodeId); this.refreshHalt(graph)
      return structuredClone(graph) })
  }

  confirmStopped(jid: string, nodeId: string, runId: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (node.status === 'stopped' && node.run?.id === runId) return structuredClone(graph)
      if (node.status !== 'stopping' || node.run?.id !== runId) throw new WorkGraphError('停止确认不是当前运行')
      this.clearRunAwaiting(graph, node)
      node.status = 'stopped'; node.run = { ...node.run, status: 'failed', endedAt: this.time(), error: 'stopped' }; node.updatedAt = this.time(); this.event(graph, 'stop_confirmed', '执行器已确认停止', undefined, nodeId); this.refreshHalt(graph); return structuredClone(graph) })
  }

  /** The source adapter disappeared (for example, after host restart), so no new claim is allowed. */
  markRunAwaiting(jid: string, nodeId: string, runId: string, note: string): WorkGraph {
    return this.mutate(ledger => { const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (!['running', 'stopping'].includes(node.status) || node.run?.id !== runId || node.run.awaiting) return structuredClone(graph)
      this.clearRunAwaiting(graph, node)
      node.run.awaiting = note; node.updatedAt = this.time(); this.event(graph, 'run_awaiting_recovery', note, `awaiting:${runId}`, nodeId)
      return structuredClone(graph) })
  }

  markRunObserved(jid: string, nodeId: string, runId: string): void {
    this.mutate(ledger => {
      const graph = this.mustGraph(ledger, jid); const node = this.mustNode(graph, nodeId)
      if (!['running', 'stopping'].includes(node.status) || node.run?.id !== runId || !this.clearRunAwaiting(graph, node)) return
      node.updatedAt = this.time()
      this.event(graph, 'run_recovered', '已重新读到执行器状态', `recovered:${runId}`, nodeId)
    })
  }

  private clearRunAwaiting(graph: WorkGraph, node: WorkNode): boolean {
    if (!node.run) return false
    if (node.run.awaiting !== undefined) {
      delete node.run.awaiting
      return true
    }
    const runId = node.run.id
    const legacy = graph.events.findLast(event => event.nodeId === node.id && event.dedupeKey === `awaiting:${runId}`)
    if (!legacy || node.reason !== legacy.summary || graph.events.some(event => event.dedupeKey === `recovered:${runId}`)) return false
    delete node.reason
    return true
  }

  private ledger(): WorkGraphLedger<WorkGraph> { return structuredClone(this.store.snapshot()) }
  private mutate<T>(operation: (ledger: WorkGraphLedger<WorkGraph>) => T): T { return this.store.update(operation) }
  private time(): string { return this.now().toISOString() }
  private mustGraph(ledger: WorkGraphLedger<WorkGraph>, jid: string): WorkGraph { const graph = ledger.graphs[jid]; if (!graph) throw new WorkGraphError(`未找到任务 ${jid}`); return graph }
  private mustNode(graph: WorkGraph, id: string): WorkNode { const node = graph.nodes[id]; if (!node) throw new WorkGraphError(`未找到节点 ${id}`); return node }
  private assertNotDelivered(graph: WorkGraph): void { if (graph.delivery) throw new WorkGraphError('任务已交付，不能再修改任务图') }
  private validArtifact(artifact: ArtifactReference): boolean { return Boolean(artifact.ref && artifact.name && artifact.mime && /^[a-f0-9]{64}$/i.test(artifact.sha256)) }
  private validateNodeInput(node: NodeInput, existing: Record<string, WorkNode>): void {
    this.assertSafeId(node.id)
    if (!node.title || !node.plannedAgent || existing[node.id]) throw new WorkGraphError(`节点无效或重复：${node.id}`)
    for (const dependency of node.dependencies ?? []) if (!existing[dependency]) throw new WorkGraphError(`节点 ${node.id} 依赖不存在：${dependency}`)
  }
  private assertSafeId(id: string): void { if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id) || ['__proto__', 'prototype', 'constructor'].includes(id)) throw new WorkGraphError(`不安全的标识：${id}`) }
  private assertAcyclic(nodes: Record<string, WorkNode>): void {
    const visiting = new Set<string>(); const done = new Set<string>()
    const visit = (id: string): void => { if (done.has(id)) return; if (visiting.has(id)) throw new WorkGraphError('任务图不能有循环依赖'); visiting.add(id); for (const dependency of nodes[id]!.dependencies) visit(dependency); visiting.delete(id); done.add(id) }
    for (const id of Object.keys(nodes)) visit(id)
  }
  private refreshReady(graph: WorkGraph): void {
    for (const node of Object.values(graph.nodes)) if (node.status === 'blocked' && node.dependencies.every(id => graph.nodes[id]?.status === 'succeeded')) { node.status = 'ready'; node.updatedAt = this.time() }
  }
  private refreshHalt(graph: WorkGraph): void {
    if (!graph.halt || graph.halt.confirmedAt) return
    if (Object.values(graph.nodes).some(node => ['dispatching', 'running', 'stopping'].includes(node.status))) return
    graph.halt.confirmedAt = this.time(); this.event(graph, 'graph_halt_confirmed', '任务已停止', `halt-confirmed:${graph.halt.at}`)
  }
  private event(graph: WorkGraph, type: string, summary: string, dedupeKey?: string, nodeId?: string): void { graph.events.push({ at: this.time(), type, nodeId, summary, dedupeKey }); graph.updatedAt = this.time() }
  private changed(graph: WorkGraph, type: string, nodeId: string, summary: string, dedupeKey?: string): void { graph.version++; this.event(graph, type, summary, dedupeKey, nodeId) }
}
