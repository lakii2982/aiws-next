import { afterAll, describe, expect, it } from 'vitest'
import { MissionStore } from '../../src/mission/store.ts'
import { errorCode, makeStore, testGrant } from './helpers.ts'

function graphPatch(nodeId: string, fields: Record<string, unknown> = {}) {
  return { nodeId, title: nodeId, goal: 'g', scopePaths: [], acceptance: [], edges: [], priority: 0, kind: 'task' as const, ...fields }
}

describe('reviseGraph', () => {
  const { store, dbPath, cleanup } = makeStore()
  afterAll(cleanup)
  const store2 = new MissionStore(dbPath)
  afterAll(() => store2.close())

  const mission = store.createMission({ title: 't', goal: 'g', budget: { attempts: 10, wallClockH: 1 }, grant: testGrant() })
  const id = mission.missionId
  const lease = store.takePlanningLease(id, 'planner-1')
  expect(lease.epoch).toBe(1)

  it('creates nodes with a full-target-state patch under an active lease', () => {
    const receipt = store.reviseGraph(id, { requestId: 'R0', nodes: [graphPatch('A'), graphPatch('B', { edges: ['A'] })] }, { graphRevision: 0, leaseEpoch: 1 })
    expect(receipt.graphRevision).toBe(1)
    expect(receipt.affected.sort()).toEqual(['A', 'B'])
    expect(store.getNode('A')!.graphRevision).toBe(1)
    expect(store.getNode('B')!.edges).toEqual(['A'])
    expect(store.getMission(id)!.graphRevision).toBe(1)
  })

  it('concurrent CAS: one winner, the loser gets STALE (second connection, same database)', () => {
    expect(errorCode(() =>
      store2.reviseGraph(id, { requestId: 'R1', nodes: [graphPatch('C')] }, { graphRevision: 0, leaseEpoch: 1 })))
      .toBe('STALE')
    const receipt = store.reviseGraph(id, { requestId: 'R1', nodes: [graphPatch('C')] }, { graphRevision: 1, leaseEpoch: 1 })
    expect(receipt.graphRevision).toBe(2)
    expect(store.getNode('C')).toBeDefined()
  })

  it('rejects cycles with INVALID', () => {
    expect(errorCode(() =>
      store.reviseGraph(id, { requestId: 'R2', nodes: [graphPatch('A', { edges: ['B'] })] }, { graphRevision: 2, leaseEpoch: 1, nodeVersions: { A: 1 } })))
      .toBe('INVALID')
  })

  it('rejects edges referencing unknown nodes with INVALID', () => {
    expect(errorCode(() =>
      store.reviseGraph(id, { requestId: 'R3', nodes: [graphPatch('D', { edges: ['MISSING'] })] }, { graphRevision: 2, leaseEpoch: 1 })))
      .toBe('INVALID')
  })

  it('rejects when node pre-versions do not match with STALE', () => {
    expect(errorCode(() =>
      store.reviseGraph(id, { requestId: 'R4', nodes: [graphPatch('C', { priority: 5 })] }, { graphRevision: 2, leaseEpoch: 1, nodeVersions: { C: 42 } })))
      .toBe('STALE')
    // sanity: with the correct pre-version the same patch applies
    const receipt = store.reviseGraph(id, { requestId: 'R4', nodes: [graphPatch('C', { priority: 5 })] }, { graphRevision: 2, leaseEpoch: 1, nodeVersions: { C: 2 } })
    expect(receipt.graphRevision).toBe(3)
    expect(store.getNode('C')!.priority).toBe(5)
  })

  it('replays the same requestId with the original receipt, without re-applying', () => {
    const before = store.getMission(id)!
    const replay = store.reviseGraph(id, { requestId: 'R5', nodes: [graphPatch('E')] }, { graphRevision: 3, leaseEpoch: 1 })
    const receipt = store.reviseGraph(id, { requestId: 'R5', nodes: [graphPatch('E')] }, { graphRevision: 3, leaseEpoch: 1 })
    expect(receipt).toEqual(replay)
    const after = store.getMission(id)!
    expect(after.revision).toBe(before.revision + 1)
    expect(after.graphRevision).toBe(before.graphRevision + 1)
    const replayed = store.reviseGraph(id, { requestId: 'R5', nodes: [graphPatch('E')] }, { graphRevision: 0, leaseEpoch: 99 })
    expect(replayed).toEqual(replay)
    expect(store.getMission(id)!.graphRevision).toBe(after.graphRevision)
  })

  it('refuses a wrong lease epoch with LEASE_REQUIRED', () => {
    expect(errorCode(() =>
      store.reviseGraph(id, { requestId: 'R6', nodes: [graphPatch('F')] }, { graphRevision: store.getMission(id)!.graphRevision, leaseEpoch: 99 })))
      .toBe('LEASE_REQUIRED')
  })

  it('refuses to revise after the lease is released', () => {
    store.releaseLease(id, 1, 'planner-1')
    expect(errorCode(() =>
      store.reviseGraph(id, { requestId: 'R7', nodes: [graphPatch('F')] }, { graphRevision: store.getMission(id)!.graphRevision, leaseEpoch: 1 })))
      .toBe('LEASE_REQUIRED')
  })
})
