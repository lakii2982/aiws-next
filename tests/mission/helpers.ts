import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StoreError } from '../../src/mission/contracts.ts'
import type { Grant, PoolRecord } from '../../src/mission/contracts.ts'
import { MissionStore } from '../../src/mission/store.ts'
import type { MissionStoreOptions } from '../../src/mission/store.ts'

export interface TestStore {
  store: MissionStore
  dir: string
  dbPath: string
  cleanup: () => void
}

export function makeStore(options: MissionStoreOptions = {}): TestStore {
  const dir = mkdtempSync(join(tmpdir(), 'mission-store-'))
  const dbPath = join(dir, 'mission.db')
  const store = new MissionStore(dbPath, options)
  return { store, dir, dbPath, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

export function testGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    grantId: '', operator: 'feishu:ou_test', authorizingTrigger: 'T-1', repos: ['repo'], paths: [],
    actions: { read: true, writeLocal: true, createPr: false, publish: false },
    budgets: { attempts: 10, wallClockH: 48 }, machineRetry: true, stopRights: ['requester'], policyVersion: 'v1',
    ...overrides,
  }
}

export function testPool(overrides: Partial<PoolRecord> = {}): PoolRecord {
  return { poolId: 'POOL-1', provider: 'kimi', windows: [], concurrencyCap: 3, ...overrides }
}

/** Runs `fn`, returning the StoreError code it threw ('OK' would mean it did not throw — asserted by callers). */
export function errorCode(fn: () => unknown): StoreError['code'] | 'NONE' {
  try {
    fn()
    return 'NONE'
  } catch (error) {
    if (error instanceof StoreError) return error.code
    throw error
  }
}
