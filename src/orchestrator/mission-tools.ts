/** Ticket-scoped planning and progress tools for the root worker. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { tool, type Tool } from '../app/tools/tool.ts'
import type { Ticket } from '../core/model.ts'
import { StoreError, type AttemptRecord, type GraphPatch, type MissionEvent, type MissionRecord, type MissionStoreApi,
  type NodeRecord, type PlanningLease } from '../mission/contracts.ts'
import type { CardService, MissionTargets } from './card-service.ts'

export interface MissionToolsHost {
  store: Pick<MissionStoreApi, 'close' | 'createMission' | 'getMission' | 'listMissions' | 'setMissionStatus' | 'getNode'
    | 'listNodes' | 'reviseGraph' | 'readEvents' | 'appendFact' | 'watermark' | 'takePlanningLease' | 'renewLease' | 'releaseLease' | 'setContract'>
  targets: MissionTargets
  cards: Pick<CardService, 'refresh'>
}

type Store = MissionToolsHost['store']
const label = z.string().trim().min(1)
const states = z.enum(['running', 'completed', 'failed'])
type StepState = z.infer<typeof states>
const grantFor = (ticket: Ticket) => `root-ticket:${ticket.id}`

function* eventsOf(store: Store, id: string): Generator<MissionEvent> {
  let cursor = 0
  for (;;) {
    const page = store.readEvents(id, cursor, 200)
    for (const item of page.items) yield* item.events
    if (page.nextCursor === undefined || page.nextCursor <= cursor) return
    cursor = page.nextCursor
  }
}

function statusTool(store: Store, ticket?: Ticket): Tool {
  return tool({
    name: 'mission_status',
    description: ticket ? '查看本工单使命的节点、执行者和最近进展。' : '查看使命的节点、执行者和最近进展。多个使命时可用 missionId 选择。',
    schema: z.object({ missionId: label.optional() }).strict(),
    execute: async ({ missionId }) => {
      const missions = missionId ? [store.getMission(missionId)] : store.listMissions()
      const visible = missions.filter((m): m is MissionRecord => !!m && (!ticket || m.grantId === grantFor(ticket)))
      const mission = visible[0]
      if (!mission) return { text: '未找到使命。' }
      if (visible.length > 1) return { text: visible.map(m => `${m.missionId} [${m.status}] ${m.title}`).join('\n') }
      const notes: string[] = []
      for (const event of eventsOf(store, mission.missionId)) {
        if (event.humanSummary) {
          notes.push(event.humanSummary)
          if (notes.length > 5) notes.shift()
        }
      }
      const nodes = store.listNodes(mission.missionId).toSorted((a, b) => a.priority - b.priority)
      return { text: [`${mission.title} [${mission.status}] ${mission.missionId}`,
        ...nodes.map(n => `${n.nodeId} [${n.phase}] ${n.executorExpected ?? '待分配'} · ${n.title}`),
        ...notes.map(note => `· ${note}`)].join('\n') }
    },
  })
}

export function missionStatusTool(host: MissionToolsHost): Tool { return statusTool(host.store) }

function endAttempt(node: NodeRecord, outcome: NonNullable<AttemptRecord['outcome']>, at: string): AttemptRecord[] {
  const attempts = [...node.attempts]
  const last = attempts.at(-1)
  if (last && !last.endedAt) attempts[attempts.length - 1] = { ...last, outcome, endedAt: at }
  return attempts
}

export function missionTools(host: MissionToolsHost, ticket: Ticket): Tool[] {
  const { store } = host
  const session = `worker:${ticket.id}`
  const grantId = grantFor(ticket)
  const ownMission = () => store.listMissions().find(m => m.grantId === grantId)
  let held: PlanningLease | undefined

  function leaseFor(mission: MissionRecord): PlanningLease {
    const id = mission.missionId
    const binding = mission.orchestratorBinding
    // Prefer the persisted binding on resume. A store may omit it; this worker still has its own receipt.
    const local = held?.missionId === id ? held : undefined
    const epoch = binding ? binding.leaseEpoch : local?.epoch
    if (epoch !== undefined && (!binding || binding.session === session)) {
      try {
        held = store.renewLease(id, epoch, session, binding?.consumerCursor ?? local?.cursor ?? 0)
        return held
      } catch (error) {
        // A long-running CLI can outlive the lease. Only the store can grant a new epoch.
        if (!(error instanceof StoreError && ['LEASE_REQUIRED', 'STALE', 'INVALID'].includes(error.code))) throw error
      }
    }
    held = store.takePlanningLease(id, session)
    return held
  }

  function fact(missionId: string, event: MissionEvent) {
    store.appendFact({
      factId: `local-${missionId}-${Date.now()}-${randomUUID()}`, actor: 'worker', actorName: session,
      type: event.type, nodeId: event.nodeId,
      humanSummary: event.humanSummary && [...event.humanSummary.trim().replace(/\s+/gu, ' ')].slice(0, 60).join(''),
      payload: { ...event.payload, missionId, stream: missionId },
    })
  }

  async function refresh(id: string, force = false) {
    // Rebind from the ticket on every mutation: targets are in memory, the mission and its cardRef survive restart.
    const channel = ticket.channels.find(c => c.source === 'feishu' && c.address.chatId)
    if (channel) host.targets.set(id, { chatId: channel.address.chatId!, botId: channel.address.botId })
    try { await host.cards.refresh(id, force) } catch { /* Delivery can retry on the next milestone. */ }
  }

  async function changeNode(nodeId: string, state: StepState, executor?: string, summary?: string, delegated = false) {
    const node = store.getNode(nodeId)
    const mission = node && store.getMission(node.missionId)
    if (!node || !mission || mission.grantId !== grantId) throw new Error('本工单没有这个使命节点。')
    if (mission.status === 'closed') throw new Error('使命已收口 (closed)。')
    const id = mission.missionId
    const nodes = store.listNodes(id)
    const now = Date.now()
    const attempts = nodes.reduce((count, n) => count + n.attempts.length, 0)
    const budget = mission.budget
    let limit: string | undefined
    if (now > Date.parse(mission.createdAt) + budget.wallClockH * 3_600_000) limit = 'wallClockH'
    else if (attempts >= budget.attempts) limit = 'attempts'
    if (limit) {
      const done = nodes.filter(n => n.phase === 'completed').length
      const reason = `已达${limit === 'attempts' ? '尝试次数' : '时长'}上限，已完成 ${done}/${nodes.length} 项，可收口。`
      fact(id, { type: 'budget_halted', humanSummary: reason, payload: { limit } })
      await refresh(id)
      throw new Error(`Mission budget (${limit}): ${reason}`)
    }

    if (node.phase === 'planned' || node.phase === 'superseded') throw new Error(`节点当前为 ${node.phase}，无法开始或结算。`)
    if (node.phase === 'completed' && state !== 'completed') throw new Error('已完成的节点不能重新派发。')

    const lease = leaseFor(mission)
    const at = new Date(now).toISOString()
    const assigned = executor ?? node.executorExpected ?? session
    const history = endAttempt(node, state === 'running' ? 'superseded' : state, at)
    if (state === 'running') history.push({ n: history.length + 1, executor: assigned, runIds: [], startedAt: at })
    const patch: NonNullable<GraphPatch['nodes']> = [{ nodeId, phase: state, attempts: history,
      ...(state === 'running' ? { executorExpected: assigned } : {}) }]
    if (state === 'completed') {
      const next = nodes.find(n => n.phase === 'planned' && n.edges.includes(nodeId))
      if (next) patch.push({ nodeId: next.nodeId, phase: 'claimable' })
    }
    store.reviseGraph(id, { requestId: randomUUID(), nodes: patch }, { graphRevision: mission.graphRevision, leaseEpoch: lease.epoch })
    const type = delegated ? 'executor_switched' : state === 'running' ? 'started' : state
    const verb = { running: '开始', failed: '失败', completed: '完成' }[state]
    fact(id, { type, nodeId, humanSummary: summary ?? `${verb} · ${node.title}` })
    await refresh(id)
    return { missionId: id, nodeId, state }
  }

  return [
    tool({
      name: 'mission_start',
      description: '登记本工单的多步骤使命，依次列出目标和验收条件。重复调用可找回原使命。',
      schema: z.object({ title: label, goal: label, steps: z.array(z.object({
        title: label, goal: label, acceptance: z.union([label, z.array(label)]).optional(),
      }).strict()).min(1), maxAttempts: z.number().int().positive().optional(), wallClockH: z.number().positive().optional() }).strict(),
      execute: async ({ title, goal, steps, maxAttempts, wallClockH }) => {
        const budget = { attempts: maxAttempts ?? Math.max(6, steps.length * 2), wallClockH: wallClockH ?? 8 }
        const repo = ticket.execution?.repository?.trim() || ticket.execution?.worktree?.repositoryId
        const existing = ownMission()
        if (existing?.status === 'closed') throw new Error('本工单的使命已收口。')
        const mission = existing ?? store.createMission({ title, goal, budget, grant: {
          grantId, operator: session, authorizingTrigger: ticket.decisionId, rootTicket: ticket.id,
          repos: repo ? [repo] : [], paths: ['**'], actions: { read: true, writeLocal: true, createPr: true, publish: false },
          budgets: budget, machineRetry: true, stopRights: [], policyVersion: ticket.mandate.policyVersion,
        } })
        const id = mission.missionId
        const lease = leaseFor(mission)
        // Reuse the committed graph on a repeated start or after a failure between the store calls.
        let nodes = existing ? store.listNodes(id) : []
        if (!nodes.length) {
          const ids = steps.map((_, i) => `${id}-${i + 1}`)
          const graph = steps.map((step, i) => ({
            nodeId: ids[i]!, title: step.title, goal: step.goal, kind: 'task' as const,
            acceptance: typeof step.acceptance === 'string' ? [step.acceptance] : step.acceptance ?? [], scopePaths: ['**'],
            edges: i ? [ids[i - 1]!] : [], phase: i ? 'planned' as const : 'claimable' as const, priority: i, attempts: [],
          }))
          store.reviseGraph(id, { requestId: randomUUID(), nodes: graph }, { graphRevision: mission.graphRevision, leaseEpoch: lease.epoch })
          nodes = store.listNodes(id)
        }
        nodes.sort((a, b) => a.priority - b.priority)
        const blueprint = nodes.slice(0, 3).map(n => n.title)
        if (!mission.contract) store.setContract(id, { version: 1, blueprint,
          assumptions: ['可逆沙盒任务，自动开跑'], ignitionMode: 'auto', approved: true })
        if (!existing || store.watermark(id) === 0) {
          fact(id, { type: 'planned', humanSummary: `已拆解为 ${nodes.length} 步 · ${blueprint.join(' → ')}` })
        }
        await refresh(id, true)
        return { missionId: id, nodeIds: nodes.map(n => n.nodeId), hint: '用 subagent_* 执行工作，每个节点用 mission_step 更新，完成后用 mission_finish 收口。' }
      },
    }),
    tool({
      name: 'mission_step', description: '更新本工单的节点。开始一次尝试时记 running，完成时解锁下一步，失败时记 failed。',
      schema: z.object({ nodeId: label, state: states, executor: label.optional(), summary: label.optional() }).strict(),
      execute: async ({ nodeId, state, executor, summary }) => changeNode(nodeId, state, executor, summary),
    }),
    tool({
      name: 'mission_delegate', description: '登记节点执行者与委派原因。实际任务由 subagent_* 或 fleet 执行。',
      schema: z.object({ nodeId: label, executor: label, note: label }).strict(),
      execute: async ({ nodeId, executor, note }) => changeNode(nodeId, 'running', executor, note, true),
    }),
    tool({
      name: 'mission_finish', description: '提交交付或中止摘要，收口本工单使命并更新终态卡片。',
      schema: z.object({ summary: label, outcome: z.enum(['delivered', 'aborted']) }).strict(),
      execute: async ({ summary, outcome }) => {
        const mission = ownMission()
        if (!mission) throw new Error('本工单尚未登记使命。')
        const id = mission.missionId
        if (mission.status === 'closed') throw new Error('使命已收口 (closed)。')
        const lease = leaseFor(mission)
        const at = new Date().toISOString()
        const pending = store.listNodes(id).filter(n => n.phase !== 'completed' && n.phase !== 'superseded')
        if (pending.length) store.reviseGraph(id, { requestId: randomUUID(), nodes: pending.map(n => ({
          nodeId: n.nodeId, phase: 'superseded', attempts: endAttempt(n, 'superseded', at),
        })) }, { graphRevision: mission.graphRevision, leaseEpoch: lease.epoch })
        fact(id, { type: outcome === 'delivered' ? 'acceptance_passed' : 'failed', humanSummary: outcome === 'delivered' ? '交付验收通过' : '使命已中止' })
        fact(id, { type: 'mission_closed', humanSummary: summary, payload: { outcome } })
        store.setMissionStatus(id, 'closed')
        try { store.releaseLease(id, lease.epoch, session) } catch { /* Closed missions reject further work. */ }
        held = undefined
        await refresh(id, true)
        return { missionId: id, summary, outcome }
      },
    }),
    statusTool(store, ticket),
  ]
}
