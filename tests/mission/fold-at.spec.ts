import { afterAll, describe, expect, it } from 'vitest'
import { makeStore, testGrant } from './helpers.ts'

describe('foldAt', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)
  const id = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() }).missionId

  it('replays envelopes up to the target timestamp and returns the mission+node snapshot', () => {
    store.takePlanningLease(id, 'p1')
    const r1 = store.reviseGraph(id, { requestId: 'F1', nodes: [{ nodeId: 'A', title: 'A', goal: 'g', scopePaths: [], acceptance: [], edges: [], priority: 0 }] }, { graphRevision: 0, leaseEpoch: 1 })
    const t1 = store.readEvents(id, 2).items.at(-1)!.ts // ts of the F1 'replanned' envelope
    store.reviseGraph(id, { requestId: 'F2', nodes: [{ nodeId: 'B', title: 'B', goal: 'g', scopePaths: [], acceptance: [], edges: ['A'], priority: 0 }] }, { graphRevision: 1, leaseEpoch: 1 })

    const at = store.foldAt(id, t1)
    expect(at.mission.graphRevision).toBe(1)
    expect(at.nodes.map(n => n.nodeId)).toEqual(['A'])

    const latest = store.foldAt(id, new Date(Date.now() + 60_000).toISOString())
    expect(latest.mission.graphRevision).toBe(2)
    expect(latest.nodes.map(n => n.nodeId).sort()).toEqual(['A', 'B'])
  })

  it('a time before any envelope is NOT_FOUND', () => {
    expect(() => store.foldAt(id, '2020-01-01T00:00:00.000Z')).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() => store.foldAt('MISSION-9999', new Date().toISOString())).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }))
  })
})

describe('executor profiles', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)

  it('accumulates attempts/success by type and tracks inflight ±1 with a floor at 0', () => {
    store.recordExecutorOutcome('ex-1', 'impl', 'completed')
    store.recordExecutorOutcome('ex-1', 'impl', 'failed')
    store.recordExecutorOutcome('ex-1', 'review', 'completed')
    let profile = store.getExecutorProfile('ex-1')!
    expect(profile.attemptsByType).toEqual({ impl: 2, review: 1 })
    expect(profile.successByType).toEqual({ impl: 1, review: 1 })
    expect(profile.inflight).toBe(0)

    profile = store.beginInflight('ex-1')
    profile = store.beginInflight('ex-1')
    expect(profile.inflight).toBe(2)
    profile = store.endInflight('ex-1')
    expect(profile.inflight).toBe(1)
    store.endInflight('ex-1')
    store.endInflight('ex-1') // never below zero
    expect(store.getExecutorProfile('ex-1')!.inflight).toBe(0)
  })

  it('executor bindings round-trip', () => {
    store.bindExecutor({ executorId: 'ex-1', poolId: 'POOL-1', boundAt: '2026-11-30T00:00:00.000Z' })
    expect(store.executorBinding('ex-1')).toEqual({ executorId: 'ex-1', poolId: 'POOL-1', boundAt: '2026-11-30T00:00:00.000Z' })
    expect(store.executorBinding('nope')).toBeUndefined()
  })
})
