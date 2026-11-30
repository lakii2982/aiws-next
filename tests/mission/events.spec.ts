import { afterAll, describe, expect, it } from 'vitest'
import { errorCode, makeStore, testGrant } from './helpers.ts'

describe('event envelopes', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)

  const mission = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() })
  const id = mission.missionId

  it('assigns strictly monotonic txn per mission, one envelope per logical write', () => {
    store.recordPrecheck(id, true, [])
    store.setCardRef(id, { platformMessageId: 'm-1' })
    store.setPreferences(id, { preferredExecutors: [], avoidExecutors: [] })
    const page = store.readEvents(id, 0)
    expect(page.items.map(e => e.txn)).toEqual([1, 2, 3, 4])
    expect(page.items.map(e => e.revisionAfter)).toEqual([1, 2, 3, 4])
    expect(page.items.every(e => e.events.length >= 1)).toBe(true)
  })

  it('paginates with nextCursor', () => {
    store.setContract(id, { version: 1, blueprint: [], assumptions: [], ignitionMode: 'auto', approved: false })
    store.revoke(id)
    store.setMissionStatus(id, 'closed')
    const first = store.readEvents(id, 0, 3)
    expect(first.items.map(e => e.txn)).toEqual([1, 2, 3])
    expect(first.nextCursor).toBe(3)
    const second = store.readEvents(id, first.nextCursor!, 3)
    expect(second.items.map(e => e.txn)).toEqual([4, 5, 6])
    expect(second.nextCursor).toBe(6)
    const third = store.readEvents(id, second.nextCursor!, 3)
    expect(third.items.map(e => e.txn)).toEqual([7])
    expect(third.nextCursor).toBeUndefined()
    expect(store.readEvents(id, 7).items).toEqual([])
  })

  it('unknown missions read empty and refuse writes', () => {
    expect(store.readEvents('MISSION-9999', 0).items).toEqual([])
    expect(errorCode(() => store.setMissionStatus('MISSION-9999', 'closed'))).toBe('NOT_FOUND')
  })
})
