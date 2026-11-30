import { afterEach, expect, it, vi } from 'vitest'
import type { CardChannel, CardModel, Projector } from '../../src/experience/contracts.ts'
import type { ContractRecord, EventEnvelope, FactInput, Grant, MissionRecord, NodeRecord, PlanningLease } from '../../src/mission/contracts.ts'
import { CardService, MissionTargets } from '../../src/orchestrator/card-service.ts'
import { missionStatusTool, missionTools, type MissionToolsHost } from '../../src/orchestrator/mission-tools.ts'
import type { Ticket } from '../../src/core/model.ts'
import type { Tool } from '../../src/app/tools/tool.ts'

vi.mock('../../src/app/resources.ts', () => ({ resourceGrammar: () => '' }))

type MissionStore = MissionToolsHost['store']

class FakeStore implements MissionStore {
  readonly missions = new Map<string, MissionRecord>()
  readonly nodes = new Map<string, NodeRecord>()
  readonly events = new Map<string, EventEnvelope[]>()
  readonly leases = new Map<string, PlanningLease>()
  readonly facts: FactInput[] = []
  private missionSequence = 0
  private transactionSequence = 0

  close(): void {}

  createMission(input: { title: string; goal: string; budget: { attempts: number; wallClockH: number }; grant: Grant }): MissionRecord {
    const missionId = `m-${++this.missionSequence}`
    const now = new Date().toISOString()
    const mission: MissionRecord = {
      missionId, shortCode: missionId, title: input.title, goal: input.goal,
      status: 'open', phase: 'planned', graphRevision: 0, revision: 0,
      budget: input.budget, grantId: input.grant.grantId, createdAt: now, updatedAt: now,
    }
    this.missions.set(missionId, mission)
    return mission
  }

  getMission(missionId: string): MissionRecord | undefined { return this.missions.get(missionId) }
  listMissions(): MissionRecord[] { return [...this.missions.values()] }
  getNode(nodeId: string): NodeRecord | undefined { return this.nodes.get(nodeId) }
  listNodes(missionId: string): NodeRecord[] {
    return [...this.nodes.values()].filter(node => node.missionId === missionId).sort((left, right) => left.priority - right.priority)
  }
  setMissionStatus(missionId: string, status: 'open' | 'closed'): void {
    const mission = this.mission(missionId)
    this.missions.set(missionId, { ...mission, status })
  }

  reviseGraph(missionId: string, patch: { nodes?: Array<Partial<NodeRecord> & { nodeId: string }> }, expect: { graphRevision: number; leaseEpoch: number }): { graphRevision: number; affected: string[] } {
    const mission = this.mission(missionId)
    if (mission.graphRevision !== expect.graphRevision) throw new Error('stale graph')
    if (this.leases.get(missionId)?.epoch !== expect.leaseEpoch) throw new Error('stale lease')
    const affected: string[] = []
    for (const change of patch.nodes ?? []) {
      const old = this.nodes.get(change.nodeId)
      const node = {
        ...old, ...change, missionId, graphRevision: mission.graphRevision + 1,
        attempts: change.attempts ?? old?.attempts ?? [],
      } as NodeRecord
      this.nodes.set(node.nodeId, node)
      affected.push(node.nodeId)
    }
    this.missions.set(missionId, { ...mission, graphRevision: mission.graphRevision + 1 })
    return { graphRevision: mission.graphRevision + 1, affected }
  }

  readEvents(missionId: string, sinceTxn: number, limit = 200): { items: EventEnvelope[]; nextCursor?: number } {
    const all = this.events.get(missionId) ?? []
    const items = all.filter(event => event.txn > sinceTxn).slice(0, limit)
    const last = items.at(-1)?.txn
    return { items, ...(last !== undefined && all.some(event => event.txn > last) ? { nextCursor: last } : {}) }
  }
  appendFact(fact: FactInput): { txn: number; receivedSeq: number; watermark: number } {
    this.facts.push(fact)
    const missionId = String(fact.payload?.missionId ?? fact.payload?.stream)
    const txn = ++this.transactionSequence
    const event: EventEnvelope = {
      txn, ts: new Date().toISOString(), actor: fact.actorName, actorKind: fact.actor,
      events: [{ type: fact.type, nodeId: fact.nodeId, humanSummary: fact.humanSummary, payload: fact.payload }], revisionAfter: txn,
    }
    this.events.set(missionId, [...(this.events.get(missionId) ?? []), event])
    return { txn, receivedSeq: txn, watermark: txn }
  }
  watermark(stream: string): number { return this.facts.filter(fact => fact.payload?.stream === stream).length }

  takePlanningLease(missionId: string, session: string): PlanningLease {
    const lease: PlanningLease = { missionId, epoch: (this.leases.get(missionId)?.epoch ?? 0) + 1, session, cursor: 0, expiresAt: Date.now() + 60_000 }
    this.leases.set(missionId, lease)
    const mission = this.mission(missionId)
    this.missions.set(missionId, { ...mission, orchestratorBinding: { session, leaseEpoch: lease.epoch, consumerCursor: 0 } })
    return lease
  }
  renewLease(missionId: string, epoch: number, session: string, cursor: number): PlanningLease {
    const lease = this.leases.get(missionId)
    if (!lease || lease.epoch !== epoch) throw new Error('stale lease')
    const renewed = { ...lease, session, cursor }
    this.leases.set(missionId, renewed)
    return renewed
  }
  releaseLease(missionId: string): void { this.leases.delete(missionId) }

  setContract(missionId: string, contract: ContractRecord): void {
    const mission = this.mission(missionId)
    this.missions.set(missionId, { ...mission, contract })
  }
  setCardRef(missionId: string, ref: { platformMessageId?: string; detached?: boolean }): void {
    const mission = this.mission(missionId)
    this.missions.set(missionId, { ...mission, cardRef: { ...mission.cardRef, ...ref } })
  }
  listPools(): [] { return [] }

  private mission(missionId: string): MissionRecord {
    const mission = this.missions.get(missionId)
    if (!mission) throw new Error(`unknown mission ${missionId}`)
    return mission
  }
}

class FakeProjector implements Projector {
  readonly models: CardModel[] = []
  project(input: Parameters<Projector['project']>[0]): CardModel {
    const card: CardModel = {
      missionId: input.mission.missionId, shortCode: input.mission.shortCode, title: input.mission.title,
      state: input.mission.status === 'closed' ? 'CLOSED' : 'RUNNING', color: 'blue', repos: [],
      done: input.nodes.filter(node => node.phase === 'completed').length, total: input.nodes.length,
      running: [], poolLights: [], buttons: [], updatedAt: input.updatedAt,
      microReport: input.recentEvents.at(-1)?.humanSummary,
    }
    this.models.push(card)
    return card
  }
  toFeishuCard(card: CardModel): Record<string, unknown> { return { state: card.state, microReport: card.microReport } }
}

class FakeCardChannel implements CardChannel {
  readonly sent: Record<string, unknown>[] = []
  readonly patched: Record<string, unknown>[] = []
  async sendCard(_chatId: string, card: Record<string, unknown>): Promise<{ platformMessageId?: string }> {
    this.sent.push(card)
    return { platformMessageId: 'om_card' }
  }
  async patchCard(_messageId: string, card: Record<string, unknown>): Promise<{ ok: boolean }> {
    this.patched.push(card)
    return { ok: true }
  }
}

function ticket(id = 't1'): Ticket {
  return {
    id, title: 'Worker', decisionId: 'd1', channels: [{ source: 'feishu', thread: 'c1', address: { chatId: 'c1', botId: 'b1' } }],
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'u' }, scope: '' },
    assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'x', triggerIds: ['x'] },
  }
}

function fake() {
  const store = new FakeStore()
  const projector = new FakeProjector()
  const channel = new FakeCardChannel()
  const targets = new MissionTargets()
  const cards = new CardService(store, projector, () => channel, targets)
  const host: MissionToolsHost = { store, targets, cards }
  return { store, projector, channel, host }
}

const signal = new AbortController().signal
const findTool = (host: MissionToolsHost, name: string, owner = ticket()) => missionTools(host, owner).find(tool => tool.name === name)!
const execute = (tool: Tool, input: unknown) => tool.execute(tool.schema.parse(input), signal)
const start = (host: MissionToolsHost, owner = ticket(), budget: { maxAttempts?: number; wallClockH?: number } = {}) => execute(findTool(host, 'mission_start', owner), {
  title: 'Ship', goal: 'Release', steps: [{ title: 'Implement', goal: 'Code' }, { title: 'Verify', goal: 'Test' }],
  ...budget,
}) as Promise<{ missionId: string; nodeIds: string[] }>

afterEach(() => { vi.useRealTimers() })

it('starts a linear graph with contract, lease, fact, and live card', async () => {
  const { host, store, channel } = fake()
  const creation = vi.spyOn(store, 'createMission')
  const owner = ticket()
  owner.execution = { name: 'worker', directory: '/worktree', assignment: '', repository: 'org/repo' }
  const result = await start(host, owner)
  expect(creation.mock.calls[0]?.[0].grant).toMatchObject({
    operator: 'worker:t1', authorizingTrigger: 'd1', repos: ['org/repo'], paths: ['**'],
    actions: { read: true, writeLocal: true, createPr: true, publish: false },
    budgets: { attempts: 6, wallClockH: 8 }, machineRetry: true,
  })
  const nodes = store.listNodes(result.missionId)
  expect(nodes.map(node => [node.phase, node.edges])).toEqual([['claimable', []], ['planned', [nodes[0]!.nodeId]]])
  expect(store.getMission(result.missionId)?.contract).toEqual({
    version: 1, blueprint: ['Implement', 'Verify'], assumptions: ['可逆沙盒任务，自动开跑'], approved: true, ignitionMode: 'auto',
  })
  expect(store.getMission(result.missionId)?.orchestratorBinding?.session).toBe('worker:t1')
  expect(store.facts[0]).toMatchObject({ type: 'planned', payload: { stream: result.missionId } })
  expect(host.targets.get(result.missionId)).toEqual({ chatId: 'c1', botId: 'b1' })
  expect(await start(host, owner)).toEqual(result)
  expect(creation).toHaveBeenCalledTimes(1)
  expect(store.facts).toHaveLength(1)
  expect(channel.sent).toHaveLength(1)
})

it('completing a step unlocks the next node and refreshes the card micro-report', async () => {
  vi.useFakeTimers()
  const { host, store, projector, channel } = fake()
  const started = await start(host)
  await vi.advanceTimersByTimeAsync(30_001)
  await execute(findTool(host, 'mission_step'), { nodeId: started.nodeIds[0], state: 'completed', summary: 'implementation done' })
  expect(store.getNode(started.nodeIds[1]!)?.phase).toBe('claimable')
  expect(projector.models.at(-1)?.microReport).toBe('implementation done')
  expect(channel.patched).toHaveLength(1)
})

it('renews its own lease receipt when the persisted record omits the binding', async () => {
  const { host, store } = fake()
  const tools = missionTools(host, ticket())
  const result = await execute(tools.find(t => t.name === 'mission_start')!, {
    title: 'Release', goal: 'Verify', steps: [{ title: 'Check', goal: 'Run checks' }],
  }) as { missionId: string; nodeIds: string[] }
  const mission = store.getMission(result.missionId)!
  store.missions.set(mission.missionId, { ...mission, orchestratorBinding: undefined })
  const renew = vi.spyOn(store, 'renewLease')
  await execute(tools.find(t => t.name === 'mission_step')!, {
    nodeId: result.nodeIds[0], state: 'running', summary: '🟢'.repeat(61),
  })
  expect(renew).toHaveBeenCalledWith(result.missionId, 1, 'worker:t1', 0)
  expect(store.facts.at(-1)?.humanSummary).toBe('🟢'.repeat(60))
})

it('records delegation as a running executor attempt and keeps card delivery best-effort', async () => {
  const { host, store } = fake()
  const started = await start(host)
  host.cards = { refresh: vi.fn().mockRejectedValue(new Error('card unavailable')) }
  await execute(findTool(host, 'mission_delegate'), {
    nodeId: started.nodeIds[0], executor: 'fleet:kimi', note: 'delegate implementation',
  })
  const node = store.getNode(started.nodeIds[0]!)!
  expect(node).toMatchObject({ phase: 'running', executorExpected: 'fleet:kimi' })
  expect(node.attempts).toHaveLength(1)
  expect(store.facts.at(-1)).toMatchObject({ type: 'executor_switched', humanSummary: 'delegate implementation' })
})

it.each(['wallClockH', 'attempts'] as const)('halts on the declared %s limit before changing work', async limit => {
  vi.useFakeTimers()
  const { host, store } = fake()
  const started = await start(host, ticket(), { maxAttempts: 1, wallClockH: 1 })
  const nodeId = started.nodeIds[0]!
  if (limit === 'wallClockH') vi.setSystemTime(Date.now() + 3_600_001)
  else await execute(findTool(host, 'mission_step'), { nodeId, state: 'running' })
  const before = store.getNode(nodeId)
  await expect(execute(findTool(host, 'mission_step'), { nodeId, state: 'completed' })).rejects.toThrow(limit)
  expect(store.facts.at(-1)).toMatchObject({ type: 'budget_halted', payload: { limit } })
  expect(store.getNode(nodeId)).toEqual(before)
})

it('closes remaining work, sends a terminal card, and renders mission status', async () => {
  const { host, store, channel } = fake()
  const started = await start(host)
  await execute(findTool(host, 'mission_step'), { nodeId: started.nodeIds[0], state: 'completed' })
  const result = await execute(findTool(host, 'mission_finish'), { summary: 'released', outcome: 'delivered' }) as { missionId: string }
  expect(result.missionId).toBe(started.missionId)
  expect(store.getMission(started.missionId)?.status).toBe('closed')
  expect(store.listNodes(started.missionId).map(node => node.phase)).toEqual(['completed', 'superseded'])
  expect(store.facts.slice(-2).map(fact => fact.type)).toEqual(['acceptance_passed', 'mission_closed'])
  expect(channel.patched.at(-1)).toMatchObject({ state: 'CLOSED' })
  const status = await execute(missionStatusTool(host), { missionId: started.missionId }) as { text: string }
  expect(status.text).toMatch(/Ship/)
  expect(status.text).toContain('[closed]')
  expect(status.text).toContain('[superseded] 待分配 · Verify')
  expect(store.leases.has(started.missionId)).toBe(false)
  await expect(execute(findTool(host, 'mission_step'), { nodeId: started.nodeIds[0], state: 'running' })).rejects.toThrow(/closed/)
})

it('keeps another worker from changing or closing a mission it does not own', async () => {
  const { host } = fake()
  const started = await start(host)
  const other = ticket('t2')
  await expect(execute(findTool(host, 'mission_step', other), { nodeId: started.nodeIds[0], state: 'running' })).rejects.toThrow(/没有这个使命节点/)
  await expect(execute(findTool(host, 'mission_finish', other), { summary: 'other worker', outcome: 'aborted' })).rejects.toThrow(/尚未登记/)
})

it('records an aborted finish as failed and closes its terminal card', async () => {
  const { host, store, channel } = fake()
  const started = await start(host)
  await execute(findTool(host, 'mission_finish'), { summary: 'stopped safely', outcome: 'aborted' })
  expect(store.getMission(started.missionId)?.status).toBe('closed')
  expect(store.facts.slice(-2).map(fact => fact.type)).toEqual(['failed', 'mission_closed'])
  expect(channel.patched.at(-1)).toMatchObject({ state: 'CLOSED' })
})

it('returns only five recent summaries after reading paginated event history', async () => {
  const { host, store } = fake()
  const started = await start(host)
  for (let index = 0; index < 205; index++) {
    store.appendFact({
      factId: `history-${index}`,
      actor: 'worker',
      actorName: 'worker:t1',
      type: 'note',
      humanSummary: `summary ${index}`,
      payload: { missionId: started.missionId, stream: started.missionId },
    })
  }
  const status = await execute(missionStatusTool(host), { missionId: started.missionId }) as { text: string }
  expect(status.text).toContain('summary 204')
  expect(status.text).toContain('summary 200')
  expect(status.text).not.toContain('summary 199')
})
