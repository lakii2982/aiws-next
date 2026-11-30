/** SQLite mission store implementing the frozen `MissionStoreApi` contracts (001 task-graph, 002 intents/facts, 004 pools). */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { StoreError } from './contracts.ts'
import type {
  ActorKind, ContractRecord, EventEnvelope, EventPage, ExecutorBinding, ExecutorProfile, FactInput,
  GraphPatch, Grant, IntentEnvelope, IntentRecord, IntentState, MissionEvent, MissionRecord,
  MissionStoreApi, NodeRecord, PlanningLease, PoolRecord, Reservation,
} from './contracts.ts'

export const MISSION_SCHEMA_VERSION = 1

export interface MissionStoreOptions {
  /** Planning-lease TTL in milliseconds (default 30s). */
  leaseTtlMs?: number
  /** Injectable clock (milliseconds) for deterministic expiry tests. */
  now?: () => number
}

/**
 * Exported revocation checkpoint (002 §3): every guarded write entry (admission, start, resume,
 * machine retry, handoff) asserts its captured epoch is still current before proceeding.
 * @throws StoreError('REVOKED') when the mission has been revoked past `epoch`.
 */
export function assertNotRevoked(store: Pick<MissionStoreApi, 'revocationEpoch'>, missionId: string, epoch: number): void {
  const current = store.revocationEpoch(missionId)
  if (current > epoch) throw new StoreError('REVOKED', `mission ${missionId} revoked at epoch ${current}; write guarded at epoch ${epoch} is refused`)
}

interface MissionRow {
  mission_id: string; value: string; revision: number; graph_revision: number; short_code: string
  status: string; grant_id: string; created_at: string; last_graph_request_id: string | null; last_graph_receipt: string | null
}
interface LeaseRow { epoch: number; session: string; cursor: number; expires_at: number }
interface PoolRow { pool_id: string; value: string; concurrency_cap: number }
interface ReservationRow {
  reservation_id: string; request_id: string; mission_id: string; node_id: string | null; pool_id: string
  slots: number; est_cost: number; state: string; run_ref: string | null; actual: number | null
  expires_at: number; created_at: string; released_reason: string | null
}
interface IntentRow { value: string; digest: string }

/** Strips `undefined` values so graph patches merge without erasing existing fields. */
function defined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) if (value !== undefined) out[key] = value
  return out as { [K in keyof T]: Exclude<T[K], undefined> }
}

/** The fact stream a factId belongs to: everything before its last `:segment` (001 §3: `<instance>:<aggregate>:<seq>`). */
function defaultStream(factId: string): string {
  const at = factId.lastIndexOf(':')
  return at > 0 ? factId.slice(0, at) : factId
}

/** The per-stream sequence DSH assigned inside its own transaction (numeric factId suffix), if present. */
function seqFromFactId(factId: string): number | undefined {
  const at = factId.lastIndexOf(':')
  const last = at >= 0 ? factId.slice(at + 1) : factId
  return /^\d+$/.test(last) ? Number(last) : undefined
}

/** True when the final node set contains a cycle (DFS, three colours). */
function hasCycle(nodes: Map<string, NodeRecord>): boolean {
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (id: string): boolean => {
    if (done.has(id)) return false
    if (visiting.has(id)) return true
    visiting.add(id)
    for (const edge of nodes.get(id)?.edges ?? []) if (nodes.has(edge) && visit(edge)) return true
    visiting.delete(id)
    done.add(id)
    return false
  }
  for (const id of nodes.keys()) if (visit(id)) return true
  return false
}

/**
 * SQLite-backed mission store: missions/nodes current state plus an append-only per-mission envelope log (truth),
 * facts with per-stream continuous watermarks, intent adjudication records, planning leases, grants, pools,
 * reservations, executor profiles, and revocation epochs. Every logical write is one envelope in one transaction.
 */
/** SQLite-backed mission store: one envelope per logical write, graph CAS under lease epochs, idempotent facts and non-overselling reservations. */
export class MissionStore implements MissionStoreApi {
  private readonly db: DatabaseSync
  private readonly leaseTtlMs: number
  private readonly clock: () => number
  private depth = 0

  constructor(dbPath: string, options: MissionStoreOptions = {}) {
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000
    this.clock = options.now ?? Date.now
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(dbPath)
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      this.tx(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS missions (
            mission_id TEXT PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL, graph_revision INTEGER NOT NULL,
            short_code TEXT NOT NULL, status TEXT NOT NULL, grant_id TEXT NOT NULL, created_at TEXT NOT NULL,
            last_graph_request_id TEXT, last_graph_receipt TEXT);
          CREATE TABLE IF NOT EXISTS nodes (
            node_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, value TEXT NOT NULL, graph_revision INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS nodes_mission ON nodes(mission_id);
          CREATE TABLE IF NOT EXISTS events (
            mission_id TEXT NOT NULL, txn INTEGER NOT NULL, ts TEXT NOT NULL, value TEXT NOT NULL, snapshot TEXT NOT NULL,
            PRIMARY KEY (mission_id, txn));
          CREATE TABLE IF NOT EXISTS facts (
            fact_id TEXT PRIMARY KEY, stream TEXT NOT NULL, received_seq INTEGER NOT NULL, txn INTEGER NOT NULL,
            ts TEXT NOT NULL, value TEXT NOT NULL, receipt TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS facts_stream ON facts(stream, received_seq);
          CREATE TABLE IF NOT EXISTS intents (
            intent_id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, node_id TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS leases (
            mission_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, session TEXT NOT NULL, cursor INTEGER NOT NULL, expires_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS grants (grant_id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS pools (pool_id TEXT PRIMARY KEY, value TEXT NOT NULL, concurrency_cap INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS reservations (
            reservation_id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, mission_id TEXT NOT NULL, node_id TEXT,
            pool_id TEXT NOT NULL, slots INTEGER NOT NULL, est_cost REAL NOT NULL, state TEXT NOT NULL, run_ref TEXT,
            actual REAL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, released_reason TEXT);
          CREATE INDEX IF NOT EXISTS reservations_mission ON reservations(mission_id);
          CREATE INDEX IF NOT EXISTS reservations_pool ON reservations(pool_id);
          CREATE TABLE IF NOT EXISTS executors (executor_id TEXT PRIMARY KEY, value TEXT NOT NULL, inflight INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS revocations (mission_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
        `)
        this.setKv('schema_version', String(MISSION_SCHEMA_VERSION))
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void { this.db.close() }
  private lastTsMs = 0
  /** Monotonic timestamps: two logical writes never share a millisecond, so time-ordered folds stay deterministic. */
  private ts(): string {
    const nowMs = Math.max(this.clock(), this.lastTsMs + 1)
    this.lastTsMs = nowMs
    return new Date(nowMs).toISOString()
  }

  /** Runs `operation` in a transaction: `BEGIN IMMEDIATE` at the outer level, savepoints when nested; rolls back on error. */
  private tx<T>(operation: () => T): T {
    if (this.depth > 0) {
      this.depth++
      try { return operation() } finally { this.depth-- }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const value = operation()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* the connection rolls back on close anyway */ }
      throw error
    } finally {
      this.depth = 0
    }
  }

  private setKv(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }
  private getKv(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key) as { value: string } | undefined
    return row?.value
  }

  // ---- missions & graph -------------------------------------------------

  createMission(input: { title: string; goal: string; budget: MissionRecord['budget']; grant: Grant; precheckOk?: boolean }): MissionRecord {
    return this.tx(() => {
      const grant: Grant = { ...input.grant }
      if (!grant.grantId) grant.grantId = `G-${(this.db.prepare('SELECT COUNT(*) AS n FROM grants').get() as { n: number }).n + 1}`
      this.db.prepare('INSERT INTO grants (grant_id, value) VALUES (?,?) ON CONFLICT(grant_id) DO UPDATE SET value=excluded.value')
        .run(grant.grantId, JSON.stringify(grant))
      const seq = (this.db.prepare('SELECT COUNT(*) AS n FROM missions').get() as { n: number }).n + 1
      const now = this.ts()
      const mission: MissionRecord = {
        missionId: `MISSION-${String(seq).padStart(4, '0')}`,
        shortCode: `M-${String(seq).padStart(2, '0')}`,
        title: input.title,
        goal: input.goal,
        status: 'open',
        phase: 'planned',
        graphRevision: 0,
        revision: 1,
        budget: input.budget,
        grantId: grant.grantId,
        createdAt: now,
        updatedAt: now,
      }
      this.db.prepare(`INSERT INTO missions (mission_id, value, revision, graph_revision, short_code, status, grant_id, created_at, last_graph_request_id, last_graph_receipt)
        VALUES (?,?,?,?,?,?,?,?,NULL,NULL)`)
        .run(mission.missionId, JSON.stringify(mission), 1, 0, mission.shortCode, mission.status, mission.grantId, now)
      if (input.precheckOk !== undefined) this.setKv(`precheck:${mission.missionId}`, JSON.stringify({ ok: input.precheckOk, problems: [] as string[] }))
      this.appendEnvelope(mission.missionId, 'mission-store', 'system', [{ type: 'planned', humanSummary: `mission ${mission.shortCode} created` }])
      return mission
    })
  }

  getMission(missionId: string): MissionRecord | undefined {
    const row = this.db.prepare('SELECT value FROM missions WHERE mission_id=?').get(missionId) as { value: string } | undefined
    return row ? JSON.parse(row.value) as MissionRecord : undefined
  }
  listMissions(): MissionRecord[] {
    return this.db.prepare('SELECT value FROM missions ORDER BY created_at, mission_id').all()
      .map(row => JSON.parse(String((row as { value: string }).value)) as MissionRecord)
  }
  private mustMission(missionId: string): MissionRow {
    const row = this.db.prepare('SELECT * FROM missions WHERE mission_id=?').get(missionId) as unknown as MissionRow | undefined
    if (!row) throw new StoreError('NOT_FOUND', `mission ${missionId} not found`)
    return row
  }

  setMissionStatus(missionId: string, status: 'open' | 'closed'): void {
    this.tx(() => {
      this.mustMission(missionId)
      this.writeMission(missionId, 'mission-store', 'system',
        [{ type: status === 'closed' ? 'mission_closed' : 'mission_resumed', humanSummary: `mission ${status}` }],
        { status })
    })
  }

  getNode(nodeId: string): NodeRecord | undefined {
    const row = this.db.prepare('SELECT value FROM nodes WHERE node_id=?').get(nodeId) as { value: string } | undefined
    return row ? JSON.parse(row.value) as NodeRecord : undefined
  }
  listNodes(missionId: string): NodeRecord[] {
    return this.db.prepare('SELECT value FROM nodes WHERE mission_id=?').all(missionId)
      .map(row => JSON.parse(String((row as { value: string }).value)) as NodeRecord)
  }

  /**
   * Graph transaction (001 §5): idempotent replay on requestId, CAS on graphRevision, lease-epoch check,
   * node pre-version check, edge existence + acyclicity, then full-target-state upsert in one envelope.
   */
  reviseGraph(missionId: string, patch: GraphPatch, expect: { graphRevision: number; leaseEpoch: number; nodeVersions?: Record<string, number> }): { graphRevision: number; affected: string[] } {
    return this.tx(() => {
      const row = this.mustMission(missionId)
      if (patch.requestId && row.last_graph_request_id === patch.requestId && row.last_graph_receipt) {
        return JSON.parse(row.last_graph_receipt) as { graphRevision: number; affected: string[] }
      }
      if (row.graph_revision !== expect.graphRevision) {
        throw new StoreError('STALE', `expected graphRevision ${expect.graphRevision}, current ${row.graph_revision}`)
      }
      const lease = this.activeLease(missionId)
      if (!lease || lease.epoch !== expect.leaseEpoch) {
        throw new StoreError('LEASE_REQUIRED', `no active planning lease at epoch ${expect.leaseEpoch}`)
      }
      for (const [nodeId, version] of Object.entries(expect.nodeVersions ?? {})) {
        const nodeRow = this.db.prepare('SELECT graph_revision FROM nodes WHERE node_id=?').get(nodeId) as { graph_revision: number } | undefined
        if (!nodeRow || nodeRow.graph_revision !== version) {
          throw new StoreError('STALE', `node ${nodeId} expected at version ${version}, current ${nodeRow?.graph_revision ?? 'missing'}`)
        }
      }
      const removed = new Set(patch.remove ?? [])
      const nodes = new Map<string, NodeRecord>()
      for (const node of this.listNodes(missionId)) if (!removed.has(node.nodeId)) nodes.set(node.nodeId, node)
      const affected: string[] = [...removed]
      const base: Omit<NodeRecord, 'nodeId'> = {
        missionId, title: '', goal: '', scopePaths: [], acceptance: [], edges: [], kind: 'task',
        phase: 'planned', priority: 0, attempts: [], graphRevision: 0,
      }
      for (const partial of patch.nodes ?? []) {
        const { nodeId, ...fields } = partial
        const existing = nodes.get(nodeId)
        const next: NodeRecord = { ...(existing ?? base), ...defined(fields as Record<string, unknown>), nodeId, missionId } as NodeRecord
        nodes.set(nodeId, next)
        if (!removed.has(nodeId) && !affected.includes(nodeId)) affected.push(nodeId)
      }
      for (const node of nodes.values()) {
        for (const edge of node.edges) {
          if (!nodes.has(edge)) throw new StoreError('INVALID', `node ${node.nodeId} references unknown node ${edge}`)
        }
      }
      if (hasCycle(nodes)) throw new StoreError('INVALID', 'graph patch would introduce a cycle')
      const newGraphRevision = row.graph_revision + 1
      for (const id of removed) this.db.prepare('DELETE FROM nodes WHERE node_id=?').run(id)
      for (const id of affected) {
        if (removed.has(id)) continue
        const node = nodes.get(id)!
        node.graphRevision = newGraphRevision
        this.db.prepare(`INSERT INTO nodes (node_id, mission_id, value, graph_revision) VALUES (?,?,?,?)
          ON CONFLICT(node_id) DO UPDATE SET value=excluded.value, graph_revision=excluded.graph_revision`)
          .run(id, missionId, JSON.stringify(node), newGraphRevision)
      }
      const receipt = { graphRevision: newGraphRevision, affected }
      this.writeMission(missionId, 'planner', 'planner',
        [{ type: 'replanned', humanSummary: `graph revised to ${newGraphRevision} (${affected.length} nodes)`, payload: { requestId: patch.requestId, affected } }],
        { graphRevision: newGraphRevision, graphRequestId: patch.requestId, graphReceipt: receipt })
      return receipt
    })
  }

  /**
   * Bumps the mission revision, persists the (mutated) record, and appends the transaction envelope.
   * `status`/`graphRevision` override the stored scalar columns kept for CAS reads.
   */
  private writeMission(missionId: string, actor: string, actorKind: ActorKind, events: MissionEvent[],
    opts: { status?: 'open' | 'closed'; graphRevision?: number; graphRequestId?: string; graphReceipt?: unknown; causal?: EventEnvelope['causal']; mutate?: (mission: MissionRecord) => void } = {}): MissionRecord {
    const row = this.mustMission(missionId)
    const mission = JSON.parse(row.value) as MissionRecord
    opts.mutate?.(mission)
    if (opts.status !== undefined) mission.status = opts.status
    if (opts.graphRevision !== undefined) mission.graphRevision = opts.graphRevision
    mission.revision = row.revision + 1
    mission.updatedAt = this.ts()
    const graphRevision = opts.graphRevision ?? row.graph_revision
    this.db.prepare(`INSERT INTO missions (mission_id, value, revision, graph_revision, short_code, status, grant_id, created_at, last_graph_request_id, last_graph_receipt)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(mission_id) DO UPDATE SET value=excluded.value, revision=excluded.revision, graph_revision=excluded.graph_revision,
        status=excluded.status, last_graph_request_id=excluded.last_graph_request_id, last_graph_receipt=excluded.last_graph_receipt`)
      .run(missionId, JSON.stringify(mission), mission.revision, graphRevision, mission.shortCode, mission.status, mission.grantId, mission.createdAt,
        opts.graphRequestId ?? row.last_graph_request_id,
        opts.graphReceipt !== undefined ? JSON.stringify(opts.graphReceipt) : row.last_graph_receipt)
    this.appendEnvelope(missionId, actor, actorKind, events, opts.causal)
    return mission
  }

  /** Appends one envelope (one logical transaction) and captures the post-write snapshot used by `foldAt`. */
  private appendEnvelope(missionId: string, actor: string, actorKind: ActorKind, events: MissionEvent[], causal?: EventEnvelope['causal']): EventEnvelope {
    const mission = this.getMission(missionId)!
    const max = this.db.prepare('SELECT COALESCE(MAX(txn),0) AS m FROM events WHERE mission_id=?').get(missionId) as { m: number }
    const envelope: EventEnvelope = { txn: max.m + 1, ts: this.ts(), actor, actorKind, events, revisionAfter: mission.revision, ...(causal ? { causal } : {}) }
    this.db.prepare('INSERT INTO events (mission_id, txn, ts, value, snapshot) VALUES (?,?,?,?,?)')
      .run(missionId, envelope.txn, envelope.ts, JSON.stringify(envelope), JSON.stringify({ mission, nodes: this.listNodes(missionId) }))
    return envelope
  }

  // ---- events & facts ---------------------------------------------------

  readEvents(missionId: string, sinceTxn: number, limit = 50): EventPage {
    const rows = this.db.prepare('SELECT value FROM events WHERE mission_id=? AND txn>? ORDER BY txn LIMIT ?').all(missionId, sinceTxn, limit + 1) as { value: string }[]
    const items = rows.slice(0, limit).map(row => JSON.parse(row.value) as EventEnvelope)
    const nextCursor = rows.length > limit && items.length > 0 ? { nextCursor: items[items.length - 1]!.txn } : {}
    // Full reads (cursor 0) also surface mission facts as synthetic envelopes so cards, status and
    // projections can see worker reports. Facts carry their own stream sequence; offset their txn to
    // keep ordering stable against event envelopes.
    if (sinceTxn !== 0) return { items, ...nextCursor }
    const factRows = this.db.prepare(
      `SELECT f.value AS value, f.ts AS ts, f.txn AS txn FROM facts f
       LEFT JOIN nodes n ON n.node_id = json_extract(f.value, '$.nodeId')
       WHERE n.mission_id = ? OR json_extract(f.value, '$.payload.missionId') = ?
       ORDER BY f.ts, f.txn`).all(missionId, missionId) as { value: string; ts: string; txn: number }[]
    const synthetic: EventEnvelope[] = factRows.map(row => {
      const fact = JSON.parse(row.value) as { actorName?: string; actor?: string; type: string; nodeId?: string; humanSummary?: string; payload?: Record<string, unknown> }
      return { txn: 1000000 + row.txn, ts: row.ts, actor: fact.actorName ?? fact.actor ?? 'worker',
        actorKind: (fact.actor as EventEnvelope['actorKind']) ?? 'worker',
        events: [{ type: fact.type as EventEnvelope['events'][number]['type'], ...(fact.nodeId ? { nodeId: fact.nodeId } : {}), ...(fact.humanSummary ? { humanSummary: fact.humanSummary } : {}), ...(fact.payload ? { payload: fact.payload } : {}) }],
        revisionAfter: 0 }
    })
    const merged = [...items, ...synthetic].sort((a, b) => a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.txn - b.txn)
    return { items: merged.slice(0, Math.max(limit, merged.length)), ...nextCursor }
  }

  /** Appends a fact; idempotent on factId. `receivedSeq` is the DSH-assigned per-stream sequence (numeric factId suffix). */
  appendFact(fact: FactInput): { txn: number; receivedSeq: number; watermark: number; duplicate?: boolean } {
    return this.tx(() => {
      const existing = this.db.prepare('SELECT receipt FROM facts WHERE fact_id=?').get(fact.factId) as { receipt: string } | undefined
      if (existing) return { ...(JSON.parse(existing.receipt) as { txn: number; receivedSeq: number; watermark: number }), duplicate: true }
      const stream = typeof fact.payload?.stream === 'string' ? fact.payload.stream : defaultStream(fact.factId)
      const maxSeq = this.db.prepare('SELECT COALESCE(MAX(received_seq),0) AS m FROM facts WHERE stream=?').get(stream) as { m: number }
      const receivedSeq = seqFromFactId(fact.factId) ?? maxSeq.m + 1
      const txn = (this.db.prepare('SELECT COUNT(*) AS n FROM facts WHERE stream=?').get(stream) as { n: number }).n + 1
      const ts = this.ts()
      this.db.prepare('INSERT INTO facts (fact_id, stream, received_seq, txn, ts, value, receipt) VALUES (?,?,?,?,?,?,?)')
        .run(fact.factId, stream, receivedSeq, txn, ts, JSON.stringify(fact), '{}')
      const watermark = this.computeWatermark(stream)
      const receipt = { txn, receivedSeq, watermark }
      this.db.prepare('UPDATE facts SET receipt=? WHERE fact_id=?').run(JSON.stringify(receipt), fact.factId)
      return receipt
    })
  }

  /** Continuous watermark of `stream`: the longest run of stream sequences present, anchored at the first sequence ever seen (older gaps land in the history bucket, 002 §5). */
  watermark(stream: string): number {
    return this.computeWatermark(stream)
  }
  private computeWatermark(stream: string): number {
    const rows = this.db.prepare('SELECT received_seq FROM facts WHERE stream=? ORDER BY received_seq').all(stream) as { received_seq: number }[]
    if (rows.length === 0) return 0
    let expected = rows[0]!.received_seq
    for (const row of rows) {
      if (row.received_seq > expected) break
      if (row.received_seq === expected) expected++
    }
    return expected - 1
  }

  // ---- intents ----------------------------------------------------------

  recordIntent(intent: IntentEnvelope): IntentRecord {
    return this.tx(() => {
      const existing = this.db.prepare('SELECT value, digest FROM intents WHERE intent_id=?').get(intent.intentId) as unknown as IntentRow | undefined
      if (existing) {
        if (existing.digest !== intent.digest) throw new StoreError('CONFLICT', `intent ${intent.intentId} already recorded with a different digest`)
        return JSON.parse(existing.value) as IntentRecord
      }
      const record: IntentRecord = {
        intentId: intent.intentId, missionId: intent.missionId, nodeId: intent.nodeId,
        state: 'submitted', history: [{ at: this.ts(), state: 'submitted' as IntentState }],
      }
      this.db.prepare('INSERT INTO intents (intent_id, mission_id, node_id, digest, value) VALUES (?,?,?,?,?)')
        .run(intent.intentId, intent.missionId, intent.nodeId, intent.digest, JSON.stringify(record))
      if (this.getMission(intent.missionId)) {
        this.writeMission(intent.missionId, 'orchestrator', 'adapter',
          [{ type: 'intent_submitted', nodeId: intent.nodeId, humanSummary: `intent ${intent.intentId} submitted`, payload: { digest: intent.digest, ticketGen: intent.ticketGen } }])
      }
      return record
    })
  }

  setIntentState(intentId: string, state: IntentState, reason?: string, ticketId?: string): IntentRecord {
    return this.tx(() => {
      const row = this.db.prepare('SELECT value FROM intents WHERE intent_id=?').get(intentId) as { value: string } | undefined
      if (!row) throw new StoreError('NOT_FOUND', `intent ${intentId} not found`)
      const record = JSON.parse(row.value) as IntentRecord
      record.state = state
      if (reason !== undefined) record.reason = reason
      if (ticketId !== undefined) record.ticketId = ticketId
      record.history = [...record.history, { at: this.ts(), state, ...(reason !== undefined ? { reason } : {}) }]
      this.db.prepare('UPDATE intents SET value=? WHERE intent_id=?').run(JSON.stringify(record), intentId)
      return record
    })
  }

  queryIntent(intentId: string): IntentRecord | undefined {
    const row = this.db.prepare('SELECT value FROM intents WHERE intent_id=?').get(intentId) as { value: string } | undefined
    return row ? JSON.parse(row.value) as IntentRecord : undefined
  }

  // ---- planning lease ---------------------------------------------------

  private leaseRow(missionId: string): LeaseRow | undefined {
    return this.db.prepare('SELECT epoch, session, cursor, expires_at FROM leases WHERE mission_id=?').get(missionId) as unknown as LeaseRow | undefined
  }
  /** An active lease is held by a non-empty session and not yet expired. */
  private activeLease(missionId: string): LeaseRow | undefined {
    const row = this.leaseRow(missionId)
    return row && row.session !== '' && row.expires_at > this.clock() ? row : undefined
  }

  /** Single-writer lease (001 §5): only when no active lease exists (or it expired); the epoch is strictly monotonic. */
  takePlanningLease(missionId: string, session: string): PlanningLease {
    return this.tx(() => {
      this.mustMission(missionId)
      const now = this.clock()
      const existing = this.activeLease(missionId)
      if (existing) {
        throw new StoreError('CONFLICT', `planning lease held by session ${existing.session} until ${existing.expires_at}`)
      }
      const epoch = (this.leaseRow(missionId)?.epoch ?? 0) + 1
      const lease: PlanningLease = { missionId, epoch, session, cursor: 0, expiresAt: now + this.leaseTtlMs }
      this.db.prepare(`INSERT INTO leases (mission_id, epoch, session, cursor, expires_at) VALUES (?,?,?,?,?)
        ON CONFLICT(mission_id) DO UPDATE SET epoch=excluded.epoch, session=excluded.session, cursor=excluded.cursor, expires_at=excluded.expires_at`)
        .run(missionId, epoch, session, 0, lease.expiresAt)
      this.writeMission(missionId, session, 'planner', [{ type: 'note', humanSummary: `planning lease taken, epoch ${epoch}` }])
      return lease
    })
  }

  /** Validates epoch + session, advances cursor/expiry, bumps only `revision` (never graphRevision, 001 §5). */
  renewLease(missionId: string, epoch: number, session: string, cursor: number): PlanningLease {
    return this.tx(() => {
      this.mustMission(missionId)
      const existing = this.activeLease(missionId)
      if (!existing || existing.epoch !== epoch || existing.session !== session) {
        throw new StoreError('INVALID', `no active lease for session ${session} at epoch ${epoch}`)
      }
      const lease: PlanningLease = { missionId, epoch, session, cursor, expiresAt: this.clock() + this.leaseTtlMs }
      this.db.prepare('UPDATE leases SET cursor=?, expires_at=? WHERE mission_id=?').run(cursor, lease.expiresAt, missionId)
      this.writeMission(missionId, session, 'planner', [{ type: 'checkpoint', humanSummary: `lease renewed, cursor ${cursor}` }])
      return lease
    })
  }

  /** Clears the holder; the epoch row is retained so the next take keeps epochs strictly monotonic. */
  releaseLease(missionId: string, epoch: number, session: string): void {
    this.tx(() => {
      this.mustMission(missionId)
      const existing = this.leaseRow(missionId)
      if (!existing || existing.epoch !== epoch || existing.session !== session) {
        throw new StoreError('INVALID', `no lease for session ${session} at epoch ${epoch}`)
      }
      this.db.prepare("UPDATE leases SET session='', expires_at=0 WHERE mission_id=?").run(missionId)
      this.writeMission(missionId, session, 'planner', [{ type: 'note', humanSummary: `planning lease released, epoch ${epoch}` }])
    })
  }

  // ---- revocation -------------------------------------------------------

  revoke(missionId: string): number {
    return this.tx(() => {
      this.mustMission(missionId)
      const row = this.db.prepare('SELECT epoch FROM revocations WHERE mission_id=?').get(missionId) as { epoch: number } | undefined
      const epoch = (row?.epoch ?? 0) + 1
      this.db.prepare('INSERT INTO revocations (mission_id, epoch) VALUES (?,?) ON CONFLICT(mission_id) DO UPDATE SET epoch=excluded.epoch').run(missionId, epoch)
      this.writeMission(missionId, 'mission-store', 'system', [{ type: 'note', humanSummary: `mission revoked, epoch ${epoch}`, payload: { epoch } }])
      return epoch
    })
  }
  revocationEpoch(missionId: string): number {
    const row = this.db.prepare('SELECT epoch FROM revocations WHERE mission_id=?').get(missionId) as { epoch: number } | undefined
    return row?.epoch ?? 0
  }

  // ---- pools & executors ------------------------------------------------

  upsertPool(pool: PoolRecord): void {
    this.db.prepare('INSERT INTO pools (pool_id, value, concurrency_cap) VALUES (?,?,?) ON CONFLICT(pool_id) DO UPDATE SET value=excluded.value, concurrency_cap=excluded.concurrency_cap')
      .run(pool.poolId, JSON.stringify(pool), pool.concurrencyCap)
  }
  getPool(poolId: string): PoolRecord | undefined {
    const row = this.db.prepare('SELECT value FROM pools WHERE pool_id=?').get(poolId) as { value: string } | undefined
    return row ? JSON.parse(row.value) as PoolRecord : undefined
  }
  listPools(): PoolRecord[] {
    return this.db.prepare('SELECT value FROM pools ORDER BY pool_id').all()
      .map(row => JSON.parse(String((row as { value: string }).value)) as PoolRecord)
  }

  bindExecutor(binding: ExecutorBinding): void {
    this.setKv(`binding:${binding.executorId}`, JSON.stringify(binding))
  }
  executorBinding(executorId: string): ExecutorBinding | undefined {
    const value = this.getKv(`binding:${executorId}`)
    return value === undefined ? undefined : JSON.parse(value) as ExecutorBinding
  }

  private mustPool(poolId: string): PoolRow {
    const row = this.db.prepare('SELECT * FROM pools WHERE pool_id=?').get(poolId) as unknown as PoolRow | undefined
    if (!row) throw new StoreError('NOT_FOUND', `pool ${poolId} not found`)
    return row
  }
  /** Marks expired `reserved` reservations (TTL elapsed before bind, 004 §4) — the only state TTL may reclaim. */
  private reapExpiredReservations(now: number): void {
    this.db.prepare("UPDATE reservations SET state='expired' WHERE state='reserved' AND expires_at<=?").run(now)
  }
  /** Slots currently occupied in `poolId`: bound/launched always, reserved only while unexpired. */
  private occupiedSlots(poolId: string, now: number): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(slots),0) AS s FROM reservations
      WHERE pool_id=? AND (state IN ('bound','launched') OR (state='reserved' AND expires_at>?))`).get(poolId, now) as { s: number }
    return row.s
  }
  /** Mission-level accounting (004 §4): consumed = settled cost, inflight = promised cost of active reservations. */
  private missionReservationSums(missionId: string, now: number): { consumed: number; inflight: number } {
    const consumed = this.db.prepare("SELECT COALESCE(SUM(est_cost),0) AS s FROM reservations WHERE mission_id=? AND state='settled'").get(missionId) as { s: number }
    const inflight = this.db.prepare(`SELECT COALESCE(SUM(est_cost),0) AS s FROM reservations WHERE mission_id=?
      AND (state IN ('bound','launched') OR (state='reserved' AND expires_at>?))`).get(missionId, now) as { s: number }
    return { consumed: consumed.s, inflight: inflight.s }
  }
  private reservationRow(id: string): ReservationRow {
    const row = this.db.prepare('SELECT * FROM reservations WHERE reservation_id=?').get(id) as unknown as ReservationRow | undefined
    if (!row) throw new StoreError('NOT_FOUND', `reservation ${id} not found`)
    return row
  }
  private toReservation(row: ReservationRow): Reservation {
    return {
      reservationId: row.reservation_id, requestId: row.request_id, missionId: row.mission_id,
      ...(row.node_id ? { nodeId: row.node_id } : {}), poolId: row.pool_id, slots: row.slots, estCost: row.est_cost,
      state: row.state as Reservation['state'], ...(row.run_ref ? { runRef: row.run_ref } : {}), createdAt: row.created_at,
    }
  }

  /**
   * Atomic reservation (004 §4): requestId idempotency → pool cap on occupied+slots (not active<cap) →
   * mission budget on consumed+inflight+this ≤ attempts — one operation, so a mission's last attempt cannot double-book across pools.
   */
  reserve(input: { requestId: string; missionId: string; nodeId?: string; poolId: string; slots: number; estCost: number; ttlMs: number }): Reservation {
    return this.tx(() => {
      const now = this.clock()
      this.reapExpiredReservations(now)
      const replay = this.db.prepare('SELECT * FROM reservations WHERE request_id=?').get(input.requestId) as unknown as ReservationRow | undefined
      if (replay) return this.toReservation(replay)
      const pool = this.mustPool(input.poolId)
      const missionRow = this.mustMission(input.missionId)
      const mission = JSON.parse(missionRow.value) as MissionRecord
      if (this.occupiedSlots(input.poolId, now) + input.slots > pool.concurrency_cap) {
        throw new StoreError('OVERBOOKED', `pool ${input.poolId} cap ${pool.concurrency_cap} exceeded`)
      }
      const { consumed, inflight } = this.missionReservationSums(input.missionId, now)
      if (consumed + inflight + input.estCost > mission.budget.attempts) {
        throw new StoreError('OVERBOOKED', `mission ${input.missionId} attempt budget ${mission.budget.attempts} exceeded (${consumed} consumed + ${inflight} inflight + ${input.estCost})`)
      }
      const seq = (this.db.prepare('SELECT COUNT(*) AS n FROM reservations').get() as { n: number }).n + 1
      const row: ReservationRow = {
        reservation_id: `RSV-${String(seq).padStart(4, '0')}`, request_id: input.requestId, mission_id: input.missionId,
        node_id: input.nodeId ?? null, pool_id: input.poolId, slots: input.slots, est_cost: input.estCost,
        state: 'reserved', run_ref: null, actual: null, expires_at: now + input.ttlMs, created_at: this.ts(), released_reason: null,
      }
      this.db.prepare(`INSERT INTO reservations (reservation_id, request_id, mission_id, node_id, pool_id, slots, est_cost, state, run_ref, actual, expires_at, created_at, released_reason)
        VALUES (?,?,?,?,?,?,?,?,NULL,NULL,?,?,NULL)`)
        .run(row.reservation_id, row.request_id, row.mission_id, row.node_id, row.pool_id, row.slots, row.est_cost, row.state, row.expires_at, row.created_at)
      return this.toReservation(row)
    })
  }

  /** reserved → bound: only from the unexpired `reserved` state (after bind, TTL no longer reclaims). */
  bindRun(reservationId: string, runRef: string): Reservation {
    return this.tx(() => {
      const now = this.clock()
      this.reapExpiredReservations(now)
      const row = this.reservationRow(reservationId)
      if (row.state !== 'reserved' || row.expires_at <= now) {
        throw new StoreError('INVALID', `reservation ${reservationId} cannot bind from state ${row.state}`)
      }
      this.db.prepare("UPDATE reservations SET state='bound', run_ref=? WHERE reservation_id=?").run(runRef, reservationId)
      return this.toReservation(this.reservationRow(reservationId))
    })
  }

  /** Auxiliary transition bound → launched (not part of the frozen API; run started, reservation still occupies its slots). */
  launchRun(reservationId: string): Reservation {
    return this.tx(() => {
      this.reapExpiredReservations(this.clock())
      const row = this.reservationRow(reservationId)
      if (row.state !== 'bound') throw new StoreError('INVALID', `reservation ${reservationId} cannot launch from state ${row.state}`)
      this.db.prepare("UPDATE reservations SET state='launched' WHERE reservation_id=?").run(reservationId)
      return this.toReservation(this.reservationRow(reservationId))
    })
  }

  /** bound/launched → settled; frees the slots and moves est_cost into consumed accounting with `actual` recorded. */
  settleRun(reservationId: string, actual: number): Reservation {
    return this.tx(() => {
      const now = this.clock()
      this.reapExpiredReservations(now)
      const row = this.reservationRow(reservationId)
      if (row.state !== 'bound' && row.state !== 'launched') {
        throw new StoreError('INVALID', `reservation ${reservationId} cannot settle from state ${row.state}`)
      }
      this.db.prepare("UPDATE reservations SET state='settled', actual=? WHERE reservation_id=?").run(actual, reservationId)
      return this.toReservation(this.reservationRow(reservationId))
    })
  }

  /** Any non-terminal state → released (cancel/filter/start-failure). Terminal states refuse. */
  releaseReservation(reservationId: string, reason: string): Reservation {
    return this.tx(() => {
      const now = this.clock()
      this.reapExpiredReservations(now)
      const row = this.reservationRow(reservationId)
      if (row.state !== 'reserved' && row.state !== 'bound' && row.state !== 'launched') {
        throw new StoreError('INVALID', `reservation ${reservationId} already terminal (${row.state})`)
      }
      this.db.prepare("UPDATE reservations SET state='released', released_reason=? WHERE reservation_id=?").run(reason, reservationId)
      return this.toReservation(this.reservationRow(reservationId))
    })
  }

  recordExecutorOutcome(executorId: string, taskType: string, outcome: 'completed' | 'failed' | 'timed_out'): ExecutorProfile {
    return this.tx(() => {
      const profile = this.getExecutorProfile(executorId) ?? {
        executorId, labels: [], successByType: {}, attemptsByType: {}, inflight: 0,
      }
      profile.attemptsByType[taskType] = (profile.attemptsByType[taskType] ?? 0) + 1
      if (outcome === 'completed') profile.successByType[taskType] = (profile.successByType[taskType] ?? 0) + 1
      profile.lastSeen = this.ts()
      this.saveExecutorProfile(profile)
      return profile
    })
  }
  /** In-flight ±1 helpers: the caller (dispatcher) brackets a run's lifetime around these. */
  beginInflight(executorId: string): ExecutorProfile {
    return this.adjustInflight(executorId, 1)
  }
  endInflight(executorId: string): ExecutorProfile {
    return this.adjustInflight(executorId, -1)
  }
  private adjustInflight(executorId: string, delta: number): ExecutorProfile {
    return this.tx(() => {
      const profile = this.getExecutorProfile(executorId) ?? {
        executorId, labels: [], successByType: {}, attemptsByType: {}, inflight: 0,
      }
      profile.inflight = Math.max(0, profile.inflight + delta)
      this.saveExecutorProfile(profile)
      return profile
    })
  }
  private saveExecutorProfile(profile: ExecutorProfile): void {
    this.db.prepare('INSERT INTO executors (executor_id, value, inflight) VALUES (?,?,?) ON CONFLICT(executor_id) DO UPDATE SET value=excluded.value, inflight=excluded.inflight')
      .run(profile.executorId, JSON.stringify(profile), profile.inflight)
  }
  getExecutorProfile(executorId: string): ExecutorProfile | undefined {
    const row = this.db.prepare('SELECT value FROM executors WHERE executor_id=?').get(executorId) as { value: string } | undefined
    return row ? JSON.parse(row.value) as ExecutorProfile : undefined
  }

  // ---- projections ------------------------------------------------------

  /** Folds the envelope log up to `at` (inclusive, ts-ordered) and returns the mission + node snapshot at that moment. */
  foldAt(missionId: string, at: string): { mission: MissionRecord; nodes: NodeRecord[] } {
    this.mustMission(missionId)
    const rows = this.db.prepare('SELECT snapshot FROM events WHERE mission_id=? AND ts<=? ORDER BY txn').all(missionId, at) as { snapshot: string }[]
    const last = rows[rows.length - 1]
    if (!last) throw new StoreError('NOT_FOUND', `mission ${missionId} had no transactions at or before ${at}`)
    return JSON.parse(last.snapshot) as { mission: MissionRecord; nodes: NodeRecord[] }
  }

  // ---- contract & card --------------------------------------------------

  setContract(missionId: string, contract: ContractRecord): void {
    this.tx(() => {
      this.mustMission(missionId)
      this.writeMission(missionId, 'planner', 'planner',
        [{ type: contract.approved ? 'contract_proposed' : 'contract_amended', humanSummary: `contract v${contract.version}`, payload: { version: contract.version, approved: contract.approved } }],
        { mutate: mission => { mission.contract = contract } })
    })
  }
  setCardRef(missionId: string, ref: { platformMessageId?: string; detached?: boolean }): void {
    this.tx(() => {
      this.mustMission(missionId)
      this.writeMission(missionId, 'mission-store', 'system', [{ type: 'note', humanSummary: 'card ref updated' }], { mutate: mission => { mission.cardRef = ref } })
    })
  }
  setPreferences(missionId: string, prefs: { preferredExecutors: string[]; avoidExecutors: string[] }): void {
    this.tx(() => {
      this.mustMission(missionId)
      this.writeMission(missionId, 'mission-store', 'system', [{ type: 'note', humanSummary: 'executor preferences updated' }], { mutate: mission => { mission.preferences = prefs } })
    })
  }

  // ---- precheck / readiness ---------------------------------------------

  recordPrecheck(missionId: string, ok: boolean, problems: string[]): void {
    this.tx(() => {
      this.mustMission(missionId)
      this.setKv(`precheck:${missionId}`, JSON.stringify({ ok, problems }))
      this.writeMission(missionId, 'root-worker', 'worker', [
        ok
          ? { type: 'note', humanSummary: 'precheck passed' }
          : { type: 'precheck_failed', humanSummary: `precheck failed: ${problems.join('; ') || 'unknown'}`, payload: { problems } },
      ])
    })
  }
}
