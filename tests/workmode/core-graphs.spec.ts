import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CoreWorkGraphs } from '../../src/workmode/core-graphs.ts'
import type { WorkGraph } from '../../src/workmode/service.ts'

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'aiws-core-graphs-'))
  const file = join(root, 'graphs.json')
  let revision = 1
  let plan: WorkGraph | null = null
  const core = {
    async call(name: string, input: object) {
      const args = input as {jid: string; revision?: number; plan?: WorkGraph}
      if (name === 'save_orchestration') {
        if (args.revision !== revision) throw new Error('revision changed')
        plan = structuredClone(args.plan!)
        revision++
      }
      return {job_id: args.jid, revision, orchestration: structuredClone(plan)}
    },
  }
  return {root, file, core, getRevision: () => revision}
}
const nodes = [{id:'draft', title:'准备草稿', source:'dsh' as const, plannedAgent:'DSH'}]

describe('AI Workspace authoritative work plan', () => {
  it('reads and updates one job through Core, retrying conflicting writes and admitting only one launch', async () => {
    const h = setup()
    const a = new CoreWorkGraphs(h.core, h.file)
    const b = new CoreWorkGraphs(h.core, h.file)
    expect(await a.findGraph('JOB-0001')).toBeUndefined()
    await a.createGraph({jid:'JOB-0001', workRoot:h.root, title:'周会', nodes})
    const claims = await Promise.all([a.claimStart('JOB-0001','draft','once'), b.claimStart('JOB-0001','draft','once')])
    expect(claims.filter(claim => !claim.repeated)).toHaveLength(1)
    expect((await b.snapshot('JOB-0001')).nodes.draft?.attempt).toBe(1)
    expect(h.getRevision()).toBe(3)
  })

  it('imports legacy attempts once, preserves their source ledger and never creates a job from a read', async () => {
    const h = setup()
    const seed = new CoreWorkGraphs(setup().core, h.file)
    const old = await seed.createGraph({jid:'JOB-0002', title:'旧清单', workRoot:h.root, nodes})
    const raw = JSON.stringify({schema:1, graphs:{'JOB-0002':old}, agents:{}, intake:{}})
    writeFileSync(h.file,raw)
    const store = new CoreWorkGraphs(h.core,h.file)
    expect(await store.findGraph('JOB-0002')).toBeUndefined()
    expect(await store.migrateLegacy({ checkOnly:true, jid:'JOB-0002' })).toEqual({
      imported:[], existing:[], pending:['JOB-0002'], tasks:[{jid:'JOB-0002', nodes:1, attempts:0}],
    })
    expect(h.getRevision()).toBe(1)
    expect(await store.migrateLegacy()).toMatchObject({imported:['JOB-0002'], existing:[]})
    expect(await store.migrateLegacy()).toMatchObject({imported:[], existing:['JOB-0002']})
    expect(await store.snapshot('JOB-0002')).toEqual(old)
    expect(h.getRevision()).toBe(2)
    expect(readFileSync(h.file,'utf8')).toBe(raw)
  })

  it('leaves an in-flight legacy attempt to its current executor', async () => {
    const h = setup()
    const seed = new CoreWorkGraphs(setup().core, h.file)
    await seed.createGraph({jid:'JOB-0002', title:'旧清单', workRoot:h.root, nodes})
    await seed.claimStart('JOB-0002', 'draft', 'legacy-active')
    const old = await seed.snapshot('JOB-0002')
    writeFileSync(h.file, JSON.stringify({schema:1, graphs:{'JOB-0002':old}, agents:{}}))
    const store = new CoreWorkGraphs(h.core, h.file)
    await expect(store.migrateLegacy({ jid:'JOB-0002' })).rejects.toThrow('任务还有在途执行')
    expect(h.getRevision()).toBe(1)
  })

  it('reports explicitly when a known Core task has no legacy graph', async () => {
    const h = setup()
    const store = new CoreWorkGraphs(h.core, h.file)
    expect(await store.migrateLegacy({ checkOnly:true, jid:'JOB-0002' })).toEqual({
      imported:[], existing:[], pending:[], tasks:[], missingLegacy:['JOB-0002'],
    })
    await expect(store.migrateLegacy({ jid:'JOB-0002' })).rejects.toThrow('旧账本找不到任务图')
    expect(h.getRevision()).toBe(1)
  })
})
