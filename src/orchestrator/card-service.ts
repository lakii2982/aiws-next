/** Card projection service: deterministic projector + throttled send/patch (005 §2/§4). */
import type { MissionStoreApi, PoolRecord } from '../mission/contracts.ts'
import type { CardChannel, Projector } from '../experience/contracts.ts'

export interface CardTarget { chatId: string; botId?: string }

/** Persisted-in-memory chat targets per mission (populated when a mission starts in a worker session). */
export class MissionTargets {
  private readonly map = new Map<string, CardTarget>()
  set(missionId: string, target: CardTarget): void { this.map.set(missionId, target) }
  get(missionId: string): CardTarget | undefined { return this.map.get(missionId) }
}

const HEADROOM_SOFT = 0.3
const HEADROOM_HARD = 0.1

function poolLevel(pool: PoolRecord): 'green' | 'yellow' | 'red' {
  let headroom = 1
  for (const window of pool.windows) {
    const remaining = window.limit && window.limit > 0 ? Math.max(0, 1 - window.used) : Math.max(0, 1 - window.used)
    headroom = Math.min(headroom, remaining)
  }
  if (headroom > HEADROOM_SOFT) return 'green'
  if (headroom > HEADROOM_HARD) return 'yellow'
  return 'red'
}

/** Refreshes one live mission card after facts are written; 30 s between same-state patches, immediate on state changes. */
export class CardService {
  private readonly lastAt = new Map<string, number>()
  private readonly lastState = new Map<string, string>()

  constructor(
    private readonly store: Pick<MissionStoreApi, 'getMission' | 'listNodes' | 'readEvents' | 'listPools' | 'setCardRef'>,
    private readonly projector: Projector,
    private readonly channelFor: (target: CardTarget) => CardChannel,
    private readonly targets: MissionTargets,
  ) {}

  /** Refresh a mission's live card; throttled to one PATCH per 30s unless the state changed or force is set. */
  async refresh(missionId: string, force = false): Promise<void> {
    const mission = this.store.getMission(missionId)
    if (!mission) return
    const target = this.targets.get(missionId)
    if (!target) return
    const nodes = this.store.listNodes(missionId)
    const page = this.store.readEvents(missionId, 0, 400)
    const recentEvents = page.items.flatMap(envelope => envelope.events.map(event => ({ type: event.type, humanSummary: event.humanSummary, ts: envelope.ts })))
    const pools = this.store.listPools().map(pool => ({ poolId: pool.poolId, level: poolLevel(pool) }))
    const card = this.projector.project({ mission, nodes, recentEvents, pools, updatedAt: new Date().toISOString() })
    const now = Date.now()
    const last = this.lastAt.get(missionId) ?? 0
    const stateChanged = this.lastState.get(missionId) !== card.state
    const ref = mission.cardRef
    const needsSend = !ref?.platformMessageId || ref.detached === true
    if (!force && !stateChanged && !needsSend && now - last < 30_000) return
    const channel = this.channelFor(target)
    const json = this.projector.toFeishuCard(card)
    if (ref?.platformMessageId && !ref.detached) {
      const patched = await channel.patchCard(ref.platformMessageId, json)
      if (patched.ok) { this.lastAt.set(missionId, now); this.lastState.set(missionId, card.state); return }
      if (!patched.permanent) return
      this.store.setCardRef(missionId, { detached: true })
    }
    const sent = await channel.sendCard(target.chatId, json)
    if (sent.platformMessageId) this.store.setCardRef(missionId, { platformMessageId: sent.platformMessageId })
    this.lastAt.set(missionId, now)
    this.lastState.set(missionId, card.state)
  }
}
