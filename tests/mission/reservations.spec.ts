import { afterAll, describe, expect, it } from 'vitest'
import { errorCode, makeStore, testGrant, testPool } from './helpers.ts'

describe('pool reservations', () => {
  let t = 5_000_000
  const { store, cleanup } = makeStore({ now: () => t })
  afterAll(cleanup)

  store.upsertPool(testPool({ poolId: 'POOL-1', concurrencyCap: 3 }))
  store.upsertPool(testPool({ poolId: 'POOL-2', concurrencyCap: 10 }))
  const mission = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() })
  const id = mission.missionId
  let seq = 0
  const req = () => `REQ-${++seq}`

  it('pool cap is occupied+slots ≤ cap: 2+2>3 refused', () => {
    const r = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 2, estCost: 0, ttlMs: 10_000 })
    expect(r.state).toBe('reserved')
    expect(r.reservationId).toBe('RSV-0001')
    expect(errorCode(() => store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 2, estCost: 0, ttlMs: 10_000 }))).toBe('OVERBOOKED')
  })

  it('2+1=3 passes; a fourth slot does not', () => {
    store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 1, estCost: 0, ttlMs: 10_000 })
    expect(errorCode(() => store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 1, estCost: 0, ttlMs: 10_000 }))).toBe('OVERBOOKED')
  })

  it('requestId replays return the original reservation without double-booking', () => {
    const a = store.reserve({ requestId: 'REQ-idem', missionId: id, poolId: 'POOL-2', slots: 1, estCost: 0, ttlMs: 10_000 })
    const b = store.reserve({ requestId: 'REQ-idem', missionId: id, poolId: 'POOL-2', slots: 1, estCost: 0, ttlMs: 10_000 })
    expect(b).toEqual(a)
    expect(errorCode(() => store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-2', slots: 10, estCost: 0, ttlMs: 10_000 }))).toBe('OVERBOOKED')
  })

  it('reserve requires an existing pool', () => {
    expect(errorCode(() => store.reserve({ requestId: req(), missionId: id, poolId: 'NOPE', slots: 1, estCost: 0, ttlMs: 1 }))).toBe('NOT_FOUND')
  })
})

describe('mission-level atomic accounting (last-attempt double-spend)', () => {
  let t = 6_000_000
  const { store, cleanup } = makeStore({ now: () => t })
  afterAll(cleanup)
  store.upsertPool(testPool({ poolId: 'P1', concurrencyCap: 10 }))
  store.upsertPool(testPool({ poolId: 'P2', concurrencyCap: 10 }))
  const id = store.createMission({ title: 't', goal: 'g', budget: { attempts: 2, wallClockH: 1 }, grant: testGrant() }).missionId

  it('one prior settled attempt leaves room for exactly one more across all pools', () => {
    const first = store.reserve({ requestId: 'M-1', missionId: id, poolId: 'P1', slots: 1, estCost: 1, ttlMs: 10_000 })
    store.bindRun(first.reservationId, 'run-1')
    store.settleRun(first.reservationId, 1)
    const winner = store.reserve({ requestId: 'M-2', missionId: id, poolId: 'P1', slots: 1, estCost: 1, ttlMs: 10_000 })
    expect(winner.state).toBe('reserved')
    // the mission's last attempt cannot be promised to a second pool in the same operation
    expect(errorCode(() => store.reserve({ requestId: 'M-3', missionId: id, poolId: 'P2', slots: 1, estCost: 1, ttlMs: 10_000 }))).toBe('OVERBOOKED')
    // and an estCost beyond the remaining budget is refused outright
    expect(errorCode(() => store.reserve({ requestId: 'M-4', missionId: id, poolId: 'P2', slots: 1, estCost: 2, ttlMs: 10_000 }))).toBe('OVERBOOKED')
  })
})

describe('reservation state machine & TTL', () => {
  let t = 7_000_000
  const { store, cleanup } = makeStore({ now: () => t })
  afterAll(cleanup)
  store.upsertPool(testPool({ poolId: 'POOL-1', concurrencyCap: 3 }))
  const id = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() }).missionId
  let seq = 0
  const req = () => `REQ-${++seq}`

  it('TTL reclaims only unstarted (reserved) reservations, lazily', () => {
    const expired = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 3, estCost: 0, ttlMs: 100 })
    t += 200
    // slots freed: a new reservation of the full cap succeeds
    const next = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 3, estCost: 0, ttlMs: 100 })
    expect(next.state).toBe('reserved')
    // the expired reservation can no longer bind
    expect(errorCode(() => store.bindRun(expired.reservationId, 'run-x'))).toBe('INVALID')
    store.releaseReservation(next.reservationId, 'cleanup')
  })

  it('a bound reservation survives its TTL: slots stay occupied until settle', () => {
    const bound = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 3, estCost: 0, ttlMs: 100 })
    const boundRef = store.bindRun(bound.reservationId, 'run-1')
    expect(boundRef.state).toBe('bound')
    expect(boundRef.runRef).toBe('run-1')
    t += 500 // TTL long gone
    expect(errorCode(() => store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 1, estCost: 0, ttlMs: 100 }))).toBe('OVERBOOKED')
    const settled = store.settleRun(bound.reservationId, 1)
    expect(settled.state).toBe('settled')
    // slots freed after settle
    const leftover = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 3, estCost: 0, ttlMs: 100 })
    expect(leftover.state).toBe('reserved')
    store.releaseReservation(leftover.reservationId, 'cleanup')
  })

  it('illegal prior states are rejected with INVALID', () => {
    const r = store.reserve({ requestId: req(), missionId: id, poolId: 'POOL-1', slots: 1, estCost: 0, ttlMs: 10_000 })
    expect(errorCode(() => store.settleRun(r.reservationId, 1))).toBe('INVALID')
    expect(errorCode(() => store.launchRun(r.reservationId))).toBe('INVALID')
    store.bindRun(r.reservationId, 'run-a')
    expect(errorCode(() => store.bindRun(r.reservationId, 'run-b'))).toBe('INVALID')
    store.launchRun(r.reservationId)
    expect(errorCode(() => store.bindRun(r.reservationId, 'run-c'))).toBe('INVALID')
    const released = store.releaseReservation(r.reservationId, 'stopped')
    expect(released.state).toBe('released')
    expect(errorCode(() => store.releaseReservation(r.reservationId, 'again'))).toBe('INVALID')
    expect(errorCode(() => store.settleRun(r.reservationId, 1))).toBe('INVALID')
  })
})
