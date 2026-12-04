import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { StandardWorkspace } from './aiws.ts'
import { WorkGraphService, type WorkGraph, type WorkGraphs } from './service.ts'
import { WorkGraphStore, type WorkGraphLedger } from './store.ts'

type Args<K extends keyof WorkGraphService> = Parameters<WorkGraphService[K]>
interface CoreRecord { job_id: string; revision: number; orchestration: WorkGraph | null }

/** Each operation reads one business task. Only Core may commit its changed graph. */
export class CoreWorkGraphs implements WorkGraphs {
  private readonly settings: WorkGraphService
  private readonly legacy: WorkGraphStore<WorkGraph>

  constructor(private readonly workspace: Pick<StandardWorkspace, 'call'>, legacyFile: string) {
    this.legacy = new WorkGraphStore(legacyFile)
    const preferences = new WorkGraphStore<WorkGraph>(join(dirname(legacyFile), 'preferences.json'), () => {
      const { agents, intake } = this.legacy.snapshot()
      return { schema: 1, graphs: {}, agents, intake }
    })
    this.settings = new WorkGraphService({ storage: preferences })
  }

  private async read(jid: string): Promise<CoreRecord> {
    const reply = await this.workspace.call('get_orchestration', { jid }) as Partial<CoreRecord> | null
    if (!reply || reply.job_id !== jid || !Number.isInteger(reply.revision) ||
      (reply.orchestration !== null && (!reply.orchestration || reply.orchestration.jid !== jid))) {
      throw new Error('AI Workspace 返回的编排记录与当前任务不一致')
    }
    return reply as CoreRecord
  }

  /** Transitions are pure until save_orchestration succeeds. A CAS conflict is re-evaluated against the latest plan. */
  private async change<T>(jid: string, transition: (domain: WorkGraphService) => T): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const current = await this.read(jid)
      const graph = current.orchestration
      const state: WorkGraphLedger<WorkGraph> = {
        schema: 1,
        graphs: graph ? { [jid]: structuredClone(graph) } : {},
        agents: Object.fromEntries(this.settings.agents().map(agent => [agent.id, agent])),
      }
      const domain = new WorkGraphService({ storage: {
        snapshot: () => state,
        update: operation => operation(state),
      } })
      const result = transition(domain)
      const next = state.graphs[jid]
      if (next && !isDeepStrictEqual(next, graph)) {
        try {
          await this.workspace.call('save_orchestration', { jid, revision: current.revision, plan: next })
        } catch (error) {
          if (attempt < 3 && error instanceof Error && /REVISION_CONFLICT|STALE_REVISION|revision changed/i.test(error.message)) continue
          throw error
        }
      }
      return result
    }
  }

  /** Run explicitly when upgrading. Reading or opening a conversation never imports or dispatches work. */
  async migrateLegacy({ checkOnly = false, jid: selectedJob, leaseTokens = {} }: {
    checkOnly?: boolean
    jid?: string
    leaseTokens?: Record<string, string>
  } = {}) {
    const imported: string[] = []
    const existing: string[] = []
    const pending: Array<{ jid: string; plan: WorkGraph; revision: number }> = []
    const entries = Object.entries(this.legacy.snapshot().graphs).filter(([jid]) => !selectedJob || jid === selectedJob)
    if (selectedJob && !entries.length) {
      if (!checkOnly) throw new Error('旧账本找不到任务图：' + selectedJob)
      if ((await this.read(selectedJob)).orchestration) existing.push(selectedJob)
      return { imported, existing, pending: [], tasks: [], missingLegacy: [selectedJob] }
    }
    const tasks: Array<{ jid: string; nodes: number; attempts: number }> = []
    for (const [jid, plan] of entries) {
      const nodes = Object.values(plan.nodes)
      if (nodes.some(node => ['dispatching', 'running', 'stopping'].includes(node.status) || node.run?.status === 'running')) {
        throw new Error('任务还有在途执行，请在旧版结束后再迁移：' + jid)
      }
      tasks.push({ jid, nodes: nodes.length, attempts: nodes.reduce((count, node) => count + node.attempt, 0) })
      const current = await this.read(jid)
      if (current.orchestration) {
        existing.push(jid)
        continue
      }
      pending.push({ jid, plan, revision: current.revision })
    }
    if (checkOnly) return { imported, existing, pending: pending.map(item => item.jid), tasks }
    for (const { jid, plan, revision } of pending) {
      if (!isDeepStrictEqual(this.legacy.snapshot().graphs[jid], plan)) throw new Error('迁移期间旧任务图发生变化：' + jid)
      const lease_token = leaseTokens[jid]
      await this.workspace.call('save_orchestration', { jid, revision, plan, ...(lease_token ? { lease_token } : {}) })
      const saved = await this.read(jid)
      if (!isDeepStrictEqual(saved.orchestration, plan)) throw new Error('任务图迁移回读不一致：' + jid)
      imported.push(jid)
    }
    return { imported, existing, pending: [], tasks }
  }

  rememberProject(...args: Args<'rememberProject'>) { this.settings.rememberProject(...args) }
  preferredProject(...args: Args<'preferredProject'>) { return this.settings.preferredProject(...args) }
  agents() { return this.settings.agents() }
  configureAgents(...args: Args<'configureAgents'>) { return this.settings.configureAgents(...args) }
  pendingIntake(...args: Args<'pendingIntake'>) { return this.settings.pendingIntake(...args) }
  savePendingIntake(...args: Args<'savePendingIntake'>) { this.settings.savePendingIntake(...args) }
  clearPendingIntake(...args: Args<'clearPendingIntake'>) { this.settings.clearPendingIntake(...args) }
  async findGraph(jid: string) { return (await this.read(jid)).orchestration ?? undefined }
  async graph(jid: string) {
    const graph = await this.findGraph(jid)
    if (!graph) throw new Error('未找到任务图 ' + jid)
    return graph
  }
  snapshot(jid: string) { return this.graph(jid) }
  createGraph(...args: Args<'createGraph'>) { return this.change(args[0].jid, domain => domain.createGraph(...args)) }
  replaceDraftPlan(...args: Args<'replaceDraftPlan'>) { return this.change(args[0], domain => domain.replaceDraftPlan(...args)) }
  addNode(...args: Args<'addNode'>) { return this.change(args[0], domain => domain.addNode(...args)) }
  retireStep(...args: Args<'retireStep'>) { return this.change(args[0], domain => domain.retireStep(...args)) }
  addRevision(...args: Args<'addRevision'>) { return this.change(args[0], domain => domain.addRevision(...args)) }
  claimStart(...args: Args<'claimStart'>) { return this.change(args[0], domain => domain.claimStart(...args)) }
  attempt(...args: Args<'attempt'>) { return this.change(args[0], domain => domain.attempt(...args)) }
  recordRun(...args: Args<'recordRun'>) { return this.change(args[0], domain => domain.recordRun(...args)) }
  observeRunProtocol(...args: Args<'observeRunProtocol'>) { return this.change(args[0], domain => domain.observeRunProtocol(...args)) }
  completeNode(...args: Args<'completeNode'>) { return this.change(args[0], domain => domain.completeNode(...args)) }
  observeArtifacts(...args: Args<'observeArtifacts'>) { return this.change(args[0], domain => domain.observeArtifacts(...args)) }
  applyReview(...args: Args<'applyReview'>) { return this.change(args[0], domain => domain.applyReview(...args)) }
  completeSupervisor(...args: Args<'completeSupervisor'>) { return this.change(args[0], domain => domain.completeSupervisor(...args)) }
  returnWithRevision(...args: Args<'returnWithRevision'>) { return this.change(args[0], domain => domain.returnWithRevision(...args)) }
  recordLocalDelivery(...args: Args<'recordLocalDelivery'>) { return this.change(args[0], domain => domain.recordLocalDelivery(...args)) }
  confirmLocalReceipt(...args: Args<'confirmLocalReceipt'>) { return this.change(args[0], domain => domain.confirmLocalReceipt(...args)) }
  reassign(...args: Args<'reassign'>) { return this.change(args[0], domain => domain.reassign(...args)) }
  requestStop(...args: Args<'requestStop'>) { return this.change(args[0], domain => domain.requestStop(...args)) }
  halt(...args: Args<'halt'>) { return this.change(args[0], domain => domain.halt(...args)) }
  failBeforeLaunch(...args: Args<'failBeforeLaunch'>) { return this.change(args[0], domain => domain.failBeforeLaunch(...args)) }
  confirmStopped(...args: Args<'confirmStopped'>) { return this.change(args[0], domain => domain.confirmStopped(...args)) }
  markRunAwaiting(...args: Args<'markRunAwaiting'>) { return this.change(args[0], domain => domain.markRunAwaiting(...args)) }
  markRunObserved(...args: Args<'markRunObserved'>) { return this.change(args[0], domain => domain.markRunObserved(...args)) }
}
