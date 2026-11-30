import { afterAll, describe, expect, it } from 'vitest'
import type { IntentEnvelope } from '../../src/mission/contracts.ts'
import { errorCode, makeStore, testGrant } from './helpers.ts'

function intent(intentId: string, digest: string, overrides: Partial<IntentEnvelope> = {}): IntentEnvelope {
  return {
    intentId, digest, missionId: 'M', nodeId: 'A', ticketGen: 1,
    node: { nodeId: 'A', title: 'A', goal: 'g', scopePaths: [], acceptance: [] },
    auth: { grantRef: 'G-1' },
    ...overrides,
  }
}

describe('intents', () => {
  const { store, cleanup } = makeStore()
  afterAll(cleanup)

  it('same intentId + same digest replays the original record', () => {
    const first = store.recordIntent(intent('I-1', 'digest-a'))
    expect(first.state).toBe('submitted')
    expect(first.history).toEqual([{ at: expect.any(String), state: 'submitted' }])
    const replay = store.recordIntent(intent('I-1', 'digest-a'))
    expect(replay).toEqual(first)
  })

  it('same intentId + different digest is a CONFLICT', () => {
    expect(errorCode(() => store.recordIntent(intent('I-1', 'digest-b')))).toBe('CONFLICT')
    expect(store.queryIntent('I-1')!.state).toBe('submitted')
  })

  it('setIntentState appends to the adjudication history and returns the record', () => {
    const accepted = store.setIntentState('I-1', 'accepted', undefined, 'T-100')
    expect(accepted.state).toBe('accepted')
    expect(accepted.ticketId).toBe('T-100')
    const rejected = store.setIntentState('I-1', 'rejected', 'out_of_scope')
    expect(rejected.state).toBe('rejected')
    expect(rejected.reason).toBe('out_of_scope')
    expect(rejected.history.map(h => h.state)).toEqual(['submitted', 'accepted', 'rejected'])
    expect(rejected.history[1]!.reason).toBeUndefined()
    expect(store.queryIntent('I-1')).toEqual(rejected)
  })

  it('queryIntent distinguishes unknown intents from failures', () => {
    expect(store.queryIntent('I-unknown')).toBeUndefined()
    expect(errorCode(() => store.setIntentState('I-unknown', 'accepted'))).toBe('NOT_FOUND')
  })
})
