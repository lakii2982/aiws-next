/** Deterministic card projection (005 §2/§3). No LLM, no I/O; the same input always yields the same card. */
import type { CardButton, CardModel, CardState, Projector, ProjectorInput } from './contracts.ts'
import type { MissionEventType, MissionRecord, NodeRecord } from '../mission/contracts.ts'

/** Feishu header.template values the contract allows, mapped from the designed eight states (005 §3). */
const STATE_COLOR: Record<CardState, string> = {
  PREPARING: 'wathet',
  PRECHECK_FAILED: 'orange',
  IGNITING: 'blue',
  RUNNING: 'turquoise',
  PAUSED: 'grey',
  WAITING_HUMAN: 'orange',
  BUDGET_HALTED: 'red',
  PENDING_ACCEPT: 'green',
  CLOSED: 'grey',
}

const HEADER_COLORS = new Set(['blue', 'wathet', 'turquoise', 'orange', 'red', 'grey', 'green'])
const MAX_MICRO_REPORT = 60
const MAX_TITLE = 32
const MAX_EXECUTOR = 24
const MAX_POOL_ID = 24
const MAX_RAW_TIME = 32
const MAX_POOLS = 12
/** Leave 1 KB for the platform's style-tag overhead; the documented hard limit is 30 KB of card JSON. */
const MAX_CARD_BYTES = 30 * 1024 - 1024
/** A graph that moved past planning proves ignition even before the contract card has landed (005 §5 reversible path). */
const STARTED_PHASES: ReadonlySet<string> = new Set(['claimable', 'claimed', 'running', 'review', 'completed', 'failed'])

/** Mission-level flags folded from the recent event window; the fleet state machine reads only these. */
interface StateFlags {
  closed: boolean
  precheckFailed: boolean
  contractProposed: boolean
  ignited: boolean
  paused: boolean
  budgetHalted: boolean
  acceptanceRequested: boolean
  attentionCount: number
}

const STATE_EVENTS: ReadonlySet<string> = new Set<MissionEventType>([
  'precheck_failed', 'contract_proposed', 'contract_amended', 'ignited', 'mission_paused', 'mission_resumed',
  'attention_set', 'attention_cleared', 'budget_halted', 'acceptance_requested', 'acceptance_passed',
  'acceptance_rejected', 'mission_closed',
])

/** The projector folds chronology, not array order; equal or unparsable timestamps keep their supplied order. */
function orderedEvents(events: ProjectorInput['recentEvents']): ProjectorInput['recentEvents'] {
  return [...events].sort((a, b) => {
    const left = Date.parse(a.ts)
    const right = Date.parse(b.ts)
    return Number.isNaN(left) || Number.isNaN(right) || left === right ? 0 : left - right
  })
}

function foldEvents(input: ProjectorInput, events: ProjectorInput['recentEvents']): StateFlags {
  const flags: StateFlags = {
    closed: input.mission.status === 'closed' || input.mission.phase === 'superseded',
    precheckFailed: false,
    contractProposed: false,
    ignited: false,
    paused: false,
    budgetHalted: false,
    acceptanceRequested: false,
    attentionCount: 0,
  }
  for (const event of events) {
    if (!STATE_EVENTS.has(event.type)) continue
    switch (event.type) {
      case 'precheck_failed': flags.precheckFailed = true; break
      case 'contract_proposed':
      case 'contract_amended': flags.contractProposed = true; flags.precheckFailed = false; break
      case 'ignited': flags.ignited = true; flags.precheckFailed = false; break
      case 'mission_paused': flags.paused = true; break
      case 'mission_resumed': flags.paused = false; break
      case 'attention_set': flags.attentionCount += 1; break
      case 'attention_cleared': flags.attentionCount = Math.max(0, flags.attentionCount - 1); break
      case 'budget_halted': flags.budgetHalted = true; break
      case 'acceptance_requested': flags.acceptanceRequested = true; break
      case 'acceptance_passed':
      case 'acceptance_rejected': flags.acceptanceRequested = false; break
      case 'mission_closed': flags.closed = true; flags.attentionCount = 0; flags.acceptanceRequested = false; break
    }
  }
  return flags
}

/** The contract is already running when it was auto-ignited, explicitly ignited, or the mission graph moved on. */
function hasIgnited(mission: MissionRecord, flags: StateFlags): boolean {
  if (flags.ignited || STARTED_PHASES.has(mission.phase)) return true
  const contract = mission.contract
  if (!contract) return false
  if (contract.ignitionMode === 'auto') return true
  // A blocked gated mission is past ignition; without a contract, `blocked` is still preparation.
  return mission.phase === 'blocked'
}

/**
 * Eight-state derivation with the 005 §3 priority: CLOSED > BUDGET_HALTED > PAUSED, then the active delivery/attention
 * state, then the contract's ignition state. PAUSED and BUDGET_HALTED replace the display state; an uncleared attention
 * remains visible as the `waiting` badge.
 */
function deriveState(input: ProjectorInput, flags: StateFlags): CardState {
  if (flags.closed) return 'CLOSED'
  if (flags.budgetHalted) return 'BUDGET_HALTED'
  if (flags.paused) return 'PAUSED'
  const ignited = hasIgnited(input.mission, flags)
  // 005 §3: precheck_failed is a PREPARING transition only; a late failure never replaces a running or contracted mission.
  if (flags.precheckFailed && !input.mission.contract && !flags.contractProposed && !ignited) return 'PRECHECK_FAILED'
  // A delivery under acceptance owns the main card; pending attention remains a badge (`waiting`).
  if (flags.acceptanceRequested) return 'PENDING_ACCEPT'
  if (flags.attentionCount > 0) return 'WAITING_HUMAN'
  if (ignited) return 'RUNNING'
  if (input.mission.contract || flags.contractProposed) return 'IGNITING'
  return 'PREPARING'
}

/** Latest human summary, bounded to the 60-character micro-report budget (005 §1/§11). */
function microReport(events: ProjectorInput['recentEvents']): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const summary = events[index]?.humanSummary
    if (summary?.trim()) return truncate(summary.trim(), MAX_MICRO_REPORT)
  }
  return undefined
}

function truncate(text: string, limit: number): string {
  const chars = [...text]
  return chars.length <= limit ? text : `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`
}

function executorOf(node: NodeRecord): string {
  const active = [...node.attempts].reverse().find(attempt => attempt.endedAt === undefined)
  return active?.executor ?? node.attempts.at(-1)?.executor ?? node.executorExpected ?? '未派单'
}

/** Task/review nodes are the card's progress line; goal and plan nodes are structure, not executor work. */
function workNodes(nodes: NodeRecord[]): NodeRecord[] {
  return nodes.filter(node => node.kind === 'task' || node.kind === 'review')
}

function runningLines(nodes: NodeRecord[]): CardModel['running'] {
  return workNodes(nodes)
    .filter(node => node.phase === 'running')
    .sort((a, b) => b.priority - a.priority || a.nodeId.localeCompare(b.nodeId))
    .slice(0, 2)
    .map(node => ({ nodeId: node.nodeId, executor: executorOf(node), action: truncate(node.title, MAX_TITLE) }))
}

function poolLights(input: ProjectorInput): CardModel['poolLights'] {
  const unique = new Map<string, CardModel['poolLights'][number]>()
  for (const pool of input.pools) if (!unique.has(pool.poolId)) unique.set(pool.poolId, { ...pool })
  return [...unique.values()].sort((a, b) => a.poolId.localeCompare(b.poolId))
}

function button(id: string, label: string, action: string, payload: Record<string, unknown>, primary = false): CardButton {
  return { id, label, action, payload, ...(primary ? { primary: true } : {}) }
}

/** Chinese buttons per state (005 §3); preflight buttons carry no decision_id, only the mission identity. */
function buttonsFor(state: CardState, mission: MissionRecord): CardButton[] {
  const missionId = mission.missionId
  const contractVersion = mission.contract ? { contractVersion: mission.contract.version } : {}
  switch (state) {
    case 'PREPARING':
      return [button('cancel', '取消', 'mission.cancel', { missionId })]
    case 'PRECHECK_FAILED':
      return [button('recheck', '重新预检', 'mission.precheck', { missionId }, true),
        button('abandon', '放弃', 'mission.abandon', { missionId })]
    case 'IGNITING':
      return [button('ignite', '立刻发车', 'mission.ignite', { missionId, ...contractVersion }, true),
        button('amend', '改假设', 'contract.amend', { missionId, ...contractVersion }),
        button('pause', '先停一下', 'mission.pause', { missionId, ...contractVersion })]
    case 'RUNNING':
      return [button('pause', '暂停派单', 'mission.pause', { missionId, graphRevision: mission.graphRevision }, true),
        button('timeline', '时间轴', 'mission.timeline', { missionId })]
    case 'PAUSED':
      return [button('resume', '恢复', 'mission.resume', { missionId }, true),
        button('stop', '停止使命', 'mission.stop', { missionId })]
    case 'WAITING_HUMAN':
      return [button('open', '查看/去拍板', 'attention.open', { missionId })]
    case 'BUDGET_HALTED':
      return [button('bill', '看账单', 'mission.bill', { missionId }, true),
        button('closeout', '收尾', 'mission.closeout', { missionId })]
    case 'PENDING_ACCEPT':
      // The actionable buttons live on the separately sent L2 acceptance card (005 §8).
      return []
    case 'CLOSED':
      return [button('timeline', '时间轴', 'mission.timeline', { missionId })]
  }
}

/** Deterministic projection of mission events into the eight-state card and its Feishu card JSON. */
export class CardProjector implements Projector {
  project(input: ProjectorInput): CardModel {
    const events = orderedEvents(input.recentEvents)
    const flags = foldEvents(input, events)
    const state = deriveState(input, flags)
    const nodes = workNodes(input.nodes)
    const done = nodes.filter(node => node.phase === 'completed').length
    const micro = microReport(events)
    const waiting = flags.attentionCount > 0 && state !== 'CLOSED' ? flags.attentionCount : undefined
    return {
      missionId: input.mission.missionId,
      shortCode: input.mission.shortCode,
      title: input.mission.title,
      state,
      color: STATE_COLOR[state],
      // ProjectorInput carries no grant/repository list; keeping this empty is honest rather than guessing from paths.
      repos: [],
      done,
      total: nodes.length,
      running: runningLines(input.nodes),
      ...(micro === undefined ? {} : { microReport: micro }),
      poolLights: poolLights(input),
      updatedAt: input.updatedAt,
      buttons: buttonsFor(state, input.mission),
      ...(waiting === undefined ? {} : { waiting }),
    }
  }

  /** Feishu Interactive Card JSON 2.0 (005 §12); the header is never removed. */
  toFeishuCard(card: CardModel): Record<string, unknown> {
    const variants = [
      { detail: true, micro: true, actions: true, pools: true, running: true },
      { detail: false, micro: true, actions: true, pools: true, running: true },
      { detail: false, micro: false, actions: true, pools: true, running: true },
      { detail: false, micro: false, actions: false, pools: true, running: true },
      { detail: false, micro: false, actions: false, pools: false, running: true },
      { detail: false, micro: false, actions: false, pools: false, running: false },
    ]
    for (const variant of variants) {
      const rendered = this.render(card, variant)
      if (byteLength(rendered) <= MAX_CARD_BYTES) return rendered
    }
    // Last resort for an oversized header: the contract says the header is never truncated, while the platform hard-caps
    // a card at 30 KB. Keep the short code and fit the title, rather than dropping the header or sending an invalid card.
    return this.fitTitle(card)
  }

  private render(card: CardModel, include: {
    detail: boolean; micro: boolean; actions: boolean; pools: boolean; running: boolean
  }): Record<string, unknown> {
    const elements: Array<Record<string, unknown>> = []
    const line = (content: string): Record<string, unknown> => ({ tag: 'markdown', content })
    elements.push(line(`**${statusLine(card)}**`))
    if (card.state !== 'WAITING_HUMAN' && card.state !== 'CLOSED' && card.waiting !== undefined && card.waiting > 0) {
      elements.push(line(`待拍板 ${card.waiting} 项`))
    }
    elements.push(line(`**✓ ${card.done}/${card.total}**`))
    if (include.running) {
      for (const running of card.running.slice(0, 2)) {
        elements.push(line(`▶ ${truncate(running.executor, MAX_EXECUTOR)} · ${running.action}`))
      }
    }
    if (include.detail && card.repos.length > 0) elements.push(line(`仓库：${card.repos.join(' · ')}`))
    if (include.micro && card.microReport) elements.push(line(`微语：${card.microReport}`))
    if (include.pools) {
      const lights = card.poolLights.slice(0, MAX_POOLS)
      if (lights.length > 0) {
        const overflow = card.poolLights.length - lights.length
        elements.push(line(`池灯：${lights.map(light => `${truncate(light.poolId, MAX_POOL_ID)} ${lightMark(light.level)}`).join('  ')}`
          + (overflow > 0 ? `  +${overflow}` : '')))
      }
    }
    if (include.actions) {
      for (const [index, item] of card.buttons.entries()) elements.push(buttonElement(item, index, card.buttons.length))
    }
    elements.push(line(`更新于 ${formatUpdatedAt(card.updatedAt)}`))
    return {
      schema: '2.0',
      config: { update_multi: true },
      header: {
        title: { tag: 'plain_text', content: `${card.shortCode} · ${card.title}` },
        template: HEADER_COLORS.has(card.color) ? card.color : 'grey',
      },
      body: { elements },
      i18n_elements: {},
    }
  }

  private fitTitle(card: CardModel): Record<string, unknown> {
    const full = [...`${card.shortCode} · ${card.title}`]
    const base = this.render(card, { detail: false, micro: false, actions: false, pools: false, running: false })
    let low = 1
    let high = full.length
    let best = this.withTitle(base, `${full[0] ?? ''}…`)
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const candidate = this.withTitle(base, `${full.slice(0, middle).join('')}…`)
      if (byteLength(candidate) <= MAX_CARD_BYTES) { best = candidate; low = middle + 1 }
      else high = middle - 1
    }
    return best
  }

  private withTitle(card: Record<string, unknown>, content: string): Record<string, unknown> {
    const header = card.header as { title: Record<string, unknown>; template: string }
    return { ...card, header: { ...header, title: { ...header.title, content } } }
  }
}

function statusLine(card: CardModel): string {
  switch (card.state) {
    case 'PREPARING': return '正在检查工作区并起草作战方案…'
    case 'PRECHECK_FAILED': return '预检未通过，请重新预检或放弃'
    case 'IGNITING': return '作战合同已就绪，等待发车'
    case 'RUNNING': return '执行中'
    case 'PAUSED': return `已暂停派单 · 在途 ${card.running.length}`
    case 'WAITING_HUMAN': return `待拍板 ${card.waiting ?? 0} 项`
    case 'BUDGET_HALTED': return '预算已触顶 · 已停止派单'
    case 'PENDING_ACCEPT': return '待验收 · 请在最新验收卡操作'
    case 'CLOSED': return '使命已结束'
  }
}

function lightMark(level: 'green' | 'yellow' | 'red'): string {
  return level === 'green' ? '🟢' : level === 'yellow' ? '🟡' : '🔴'
}

/** Card 2.0 button: the action and its payload travel together in the callback value (005 §7). */
function buttonElement(button: CardButton, index: number, count: number): Record<string, unknown> {
  const danger = button.action === 'mission.stop' || button.action === 'mission.abandon' || button.action === 'mission.cancel'
  const type = count === 1 ? 'primary_filled' : index === 0 || button.primary ? 'primary_filled' : danger ? 'danger' : 'default'
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: button.label },
    type,
    ...(count === 1 ? { width: 'fill' } : {}),
    behaviors: [{ type: 'callback', value: { ...button.payload, action: button.action } }],
  }
}

/** Absolute Beijing time (the product's operating timezone); the projector never renders a relative time (005 §4). */
const TIME_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function formatUpdatedAt(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value.slice(0, MAX_RAW_TIME)
  const parts = TIME_FORMAT.formatToParts(date)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? ''
  return `${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`
}

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}
