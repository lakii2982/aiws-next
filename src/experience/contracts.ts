/** AIWS NEXT experience layer — frozen contracts (spec: 005 v3.1). Card model consumed by the Feishu projector. */
import type { MissionRecord, NodeRecord } from '../mission/contracts.ts'

/** The eight designed card states (005 §3). PREPARING exists before ignition; IGNITING only for gated missions. */
export type CardState =
  | 'PREPARING' | 'PRECHECK_FAILED' | 'IGNITING' | 'RUNNING' | 'PAUSED'
  | 'WAITING_HUMAN' | 'BUDGET_HALTED' | 'PENDING_ACCEPT' | 'CLOSED'

export interface CardButton {
  id: string
  label: string
  action: string
  payload: Record<string, unknown>
  primary?: boolean
}

export interface CardModel {
  missionId: string
  shortCode: string
  title: string
  state: CardState
  /** Feishu header.template enum: blue | wathet | turquoise | orange | red | grey | green */
  color: string
  repos: string[]
  /** `done/total` node counts. */
  done: number
  total: number
  /** Up to two running nodes: executor badge + one-line action. */
  running: Array<{ nodeId: string; executor: string; action: string }>
  /** One line: the latest self-heal / switch / pool event (humanSummary, ≤60 chars). */
  microReport?: string
  /** Pool health lights, group-safe (no percentages outside DM/Panel). */
  poolLights: Array<{ poolId: string; level: 'green' | 'yellow' | 'red' }>
  /** Absolute timestamp, never relative. */
  updatedAt: string
  buttons: CardButton[]
  /** 0..n pending human items, rendered as a badge. */
  waiting?: number
}

export interface ProjectorInput {
  mission: MissionRecord
  nodes: NodeRecord[]
  /** Latest events for micro-report derivation. */
  recentEvents: Array<{ type: string; humanSummary?: string; ts: string }>
  pools: Array<{ poolId: string; level: 'green' | 'yellow' | 'red' }>
  updatedAt: string
}

/** Deterministic projection: no LLM, no I/O. refresh() is called by the plugin pass and by report_event callbacks. */
export interface Projector {
  project(input: ProjectorInput): CardModel
  /** Feishu interactive card JSON 2.0. */
  toFeishuCard(card: CardModel): Record<string, unknown>
}

export interface CardChannel {
  /** Send a new card message into a conversation; returns the platform message id. */
  sendCard(chatId: string, card: Record<string, unknown>): Promise<{ platformMessageId?: string }>
  /** In-place update; must be best-effort and never throw. */
  patchCard(messageId: string, card: Record<string, unknown>): Promise<{ ok: boolean; permanent?: boolean }>
}
