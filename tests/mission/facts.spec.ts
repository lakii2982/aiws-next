import { afterAll, describe, expect, it } from 'vitest'
import type { FactInput } from '../../src/mission/contracts.ts'
import { makeStore } from './helpers.ts'

function fact(factId: string, payload: Record<string, unknown> = {}): FactInput {
  return { factId, actor: 'adapter', actorName: 'dsh', type: 'report_received', humanSummary: 'fact', payload }
}

describe('facts & stream watermarks', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)

  it('assigns received_seq from the factId stream suffix and anchors the watermark at the first seen seq', () => {
    const r7 = store.appendFact(fact('dsh1:T-9:7'))
    expect(r7).toEqual({ txn: 1, receivedSeq: 7, watermark: 7 })
  })

  it('a gap holds the watermark: 7 then 9 stops at 7', () => {
    const r9 = store.appendFact(fact('dsh1:T-9:9'))
    expect(r9.receivedSeq).toBe(9)
    expect(r9.watermark).toBe(7)
    expect(store.watermark('dsh1:T-9')).toBe(7)
  })

  it('filling the gap (8) advances the watermark to 9', () => {
    const r8 = store.appendFact(fact('dsh1:T-9:8'))
    expect(r8.watermark).toBe(9)
    expect(store.watermark('dsh1:T-9')).toBe(9)
  })

  it('replaying a known factId returns the original receipt marked duplicate', () => {
    const replay = store.appendFact(fact('dsh1:T-9:7'))
    expect(replay).toEqual({ txn: 1, receivedSeq: 7, watermark: 7, duplicate: true })
    expect(store.watermark('dsh1:T-9')).toBe(9)
  })

  it('payload.stream overrides the factId-derived stream', () => {
    const r = store.appendFact(fact('dsh2:T-1:3', { stream: 'custom' }))
    expect(r.receivedSeq).toBe(3)
    expect(store.watermark('custom')).toBe(3)
    expect(store.watermark('dsh2:T-1')).toBe(0)
  })

  it('streams are independent; unknown streams watermark at 0', () => {
    expect(store.appendFact(fact('dsh1:T-10:1')).watermark).toBe(1)
    expect(store.watermark('nope')).toBe(0)
  })
})
