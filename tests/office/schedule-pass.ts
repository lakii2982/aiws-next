import type { OfficeEngine } from '../../src/office/engine.ts'

export async function schedulePass(engine: OfficeEngine, id: string, { launch = true, recheckBlocked = false } = {}) {
  await engine.advance(await engine.get(id), launch, () => undefined, error => { throw error }, recheckBlocked)
  return engine.get(id)
}
