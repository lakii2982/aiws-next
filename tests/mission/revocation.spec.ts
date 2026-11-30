import { afterAll, describe, expect, it } from 'vitest'
import { assertNotRevoked } from '../../src/mission/store.ts'
import { makeStore, testGrant } from './helpers.ts'

describe('revocation epochs', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)
  const id = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() }).missionId

  it('starts at 0 and increments per revoke', () => {
    expect(store.revocationEpoch(id)).toBe(0)
    expect(store.revoke(id)).toBe(1)
    expect(store.revoke(id)).toBe(2)
    expect(store.revocationEpoch(id)).toBe(2)
  })

  it('assertNotRevoked passes at the current epoch and throws REVOKED below it', () => {
    expect(() => assertNotRevoked(store, id, 2)).not.toThrow()
    expect(() => assertNotRevoked(store, id, 3)).not.toThrow()
    expect(() => assertNotRevoked(store, id, 1)).toThrowError(/revoked/)
    try {
      assertNotRevoked(store, id, 0)
      expect.unreachable()
    } catch (error) {
      expect((error as { code?: string }).code).toBe('REVOKED')
    }
  })

  it('models a dispatch checkpoint: a write guarded at an old epoch is refused after revoke', () => {
    const guardedEpoch = store.revocationEpoch(id) // 2
    store.revoke(id) // 3
    // admission/start/resume/retry/handoff checkpoints all call this before writing
    expect(() => assertNotRevoked(store, id, guardedEpoch)).toThrowError(expect.objectContaining({ code: 'REVOKED' }))
  })
})
