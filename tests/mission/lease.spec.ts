import { afterAll, describe, expect, it } from 'vitest'
import { errorCode, makeStore, testGrant } from './helpers.ts'

describe('planning lease', () => {
  let t = 1_000_000
  const { store, cleanup } = makeStore({ leaseTtlMs: 100, now: () => t })
  afterAll(cleanup)

  const mission = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() })
  const id = mission.missionId

  it('take: first epoch is 1, a second take while active conflicts', () => {
    const lease = store.takePlanningLease(id, 's1')
    expect(lease.epoch).toBe(1)
    expect(lease.cursor).toBe(0)
    expect(errorCode(() => store.takePlanningLease(id, 's2'))).toBe('CONFLICT')
  })

  it('renew: validates epoch and session; advances cursor and expiry', () => {
    expect(errorCode(() => store.renewLease(id, 1, 's2', 10))).toBe('INVALID')
    expect(errorCode(() => store.renewLease(id, 2, 's1', 10))).toBe('INVALID')
    t += 60
    const renewed = store.renewLease(id, 1, 's1', 42)
    expect(renewed.cursor).toBe(42)
    expect(renewed.expiresAt).toBe(t + 100)
  })

  it('renew bumps revision but never graphRevision', () => {
    const before = store.getMission(id)!
    store.reviseGraph(id, { requestId: 'L1', nodes: [{ nodeId: 'A', title: 'A', goal: 'g', scopePaths: [], acceptance: [], edges: [], priority: 0 }] }, { graphRevision: 0, leaseEpoch: 1 })
    const mid = store.getMission(id)!
    store.renewLease(id, 1, 's1', 43)
    const after = store.getMission(id)!
    expect(after.revision).toBe(mid.revision + 1)
    expect(after.graphRevision).toBe(mid.graphRevision)
    expect(after.graphRevision).toBe(before.graphRevision + 1)
  })

  it('an expired lease can be taken over by a new session with the next epoch', () => {
    t += 200 // lease held by s1 expired
    const lease = store.takePlanningLease(id, 's2')
    expect(lease.epoch).toBe(2)
    expect(errorCode(() => store.renewLease(id, 1, 's1', 44))).toBe('INVALID')
  })

  it('release clears the holder; the next take keeps epochs strictly monotonic', () => {
    store.releaseLease(id, 2, 's2')
    const lease = store.takePlanningLease(id, 's3')
    expect(lease.epoch).toBe(3)
    expect(errorCode(() => store.releaseLease(id, 2, 's2'))).toBe('INVALID')
  })

  it('lease operations require an existing mission', () => {
    expect(errorCode(() => store.takePlanningLease('MISSION-9999', 's'))).toBe('NOT_FOUND')
  })
})
