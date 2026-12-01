import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WorkCoordinator, type NativeAdapter } from '../../src/workmode/coordinator.ts'
import { WorkGraphService } from '../../src/workmode/service.ts'
import type { BoundWork } from '../../src/workmode/aiws.ts'
import type { LocalAgentBridge } from '../../src/workmode/bridge.ts'

const directories: string[] = []
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
type BridgeStub = {
  list: () => Promise<never[]>
  start: (agentId: string, prompt: string, cwd: string, title: string) => Promise<{ id: string }>
  inspect: (id: string) => Promise<{ id: string; agent: string; status: 'running' | 'succeeded' | 'failed'; protocol: string; result: string }>
  cancel: (id: string) => Promise<void>
  recentRuns: LocalAgentBridge['recentRuns']
}
function setup(source: 'dsh' | 'bridge' = 'dsh', started = true) {
  const root = mkdtempSync(join(tmpdir(), 'work-coordinator-')); directories.push(root)
  const jobDir = join(root, 'job'); mkdirSync(jobDir)
  const service = new WorkGraphService({ stateFile: join(root, 'graphs.json') })
  service.configureAgents([{ id: 'Antigravity', name: 'Antigravity', protocol: 'ACP', available: true }])
  service.createGraph({ jid: 'J-1', title: '交接', workRoot: jobDir, nodes: [{ id: 'draft', title: '草稿', source, plannedAgent: source === 'bridge' ? 'Antigravity' : 'DSH' }] })
  if (started) {
    service.claimStart('J-1', 'draft', 'claim')
    service.recordRun('J-1', 'draft', 'claim', { id: 'run-1', source, agent: source === 'bridge' ? 'Antigravity' : 'DSH', protocol: 'ACP' })
  }
  const workspace = {beginExecution:async () => {},
    registerDraft: async (_job: BoundWork, ref: string, version: string) => {
      const from = join(jobDir, ref), targetRef = `工作稿/${version}-${basename(ref)}`, target = join(jobDir, targetRef)
      mkdirSync(join(jobDir, '工作稿'), { recursive: true }); writeFileSync(target, readFileSync(from))
      return { ref: targetRef, sha256: sha(target), name: basename(target) }
    },
  }
  const bridge: BridgeStub = { list: async () => [], start: async () => ({ id: 'unused' }), inspect: async () => ({ id: 'run-1', agent: 'Antigravity', status: 'running', protocol: 'ACP', result: '' }), cancel: async () => {}, recentRuns: async () => [] }
  const job = { jid: 'J-1', title: '交接', jobDir, projectId: 'P-1' } as BoundWork
  return { root, jobDir, service, workspace, bridge, job, coordinator: new WorkCoordinator(workspace as never, service, bridge as never) }
}
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }) })

describe('WorkCoordinator terminal reconciliation', () => {
  it('keeps the same task panel open from intake through the first plan', async () => {
    const h=setup()
    const unplanned:BoundWork={...h.job,jid:'J-2',title:'尚待规划的任务'}
    const native: NativeAdapter={start:async()=>{throw new Error('unexpected dispatch')},inspect:async()=>{throw new Error('unexpected poll')},cancel:async()=>{}}
    try {
      const link=new URL(await h.coordinator.panelUrl(unplanned,native))
      const load=async()=>{
        const reply=await fetch(new URL('/api/task',link),{headers:{Authorization:'Bearer '+link.hash.slice(1)}})
        expect(reply.status).toBe(200)
        return reply.json()
      }
      expect(await load()).toMatchObject({jid:'J-2',status:'等待制定计划',nodes:[]})
      h.service.createGraph({jid:'J-2',title:unplanned.title,workRoot:unplanned.jobDir,
        nodes:[{id:'draft',title:'准备初稿',source:'dsh',plannedAgent:'DSH'}]})
      expect(await load()).toMatchObject({jid:'J-2',version:1,nodes:[{id:'draft',label:'待开始'}]})
    } finally { h.coordinator.close() }
  })

  it('creates the task directory on the first dispatch and reuses the running attempt', async () => {
    const h = setup('dsh', false)
    rmSync(h.jobDir, {recursive: true})
    expect(existsSync(h.jobDir)).toBe(false)
    const start = vi.fn<NativeAdapter['start']>(async ({cwd}) => {
      expect(existsSync(join(cwd, 'inputs'))).toBe(true)
      expect(existsSync(join(cwd, 'outputs'))).toBe(true)
      expect(JSON.parse(readFileSync(join(cwd, 'inputs.json'), 'utf8'))).toEqual([])
      return {id: 'run-1', protocol: 'DSH'}
    })
    const native: NativeAdapter = {start, inspect: async () => ({status: 'running', result: ''}), cancel: async () => {}}
    await expect(h.coordinator.dispatch(h.job, 'draft', '起草', native)).resolves.toMatchObject({id: 'run-1'})
    await expect(h.coordinator.dispatch(h.job, 'draft', '重复请求', native)).resolves.toMatchObject({id: 'run-1', repeated: true})
    expect(start).toHaveBeenCalledOnce()
    expect(h.service.graph(h.job.jid).nodes.draft).toMatchObject({status: 'running', attempt: 1, run: {id: 'run-1'}})
  })

  it('retains a readable but unaccepted candidate when a worker ends failed', async () => {
    const h = setup()
    const output = join(h.jobDir, '.workspace/local-work/attempts/draft/1/outputs')
    mkdirSync(output, { recursive: true }); writeFileSync(join(output, 'answer.md'), '# 完整候选')
    const native: NativeAdapter = { start: async () => ({ id: 'unused', protocol: 'DSH' }), cancel: async () => {}, inspect: async () => ({ status: 'failed', result: '', error: '额外预览超时' }) }
    const graph = await h.coordinator.refresh(h.job, native)
    const node = graph.nodes.draft!
    expect(node).toMatchObject({ status: 'failed', run: { status: 'failed', error: expect.stringContaining('额外预览超时') } })
    expect(node.acceptance).toBeUndefined()
    expect(node.artifacts).toHaveLength(1)
    expect(h.coordinator.view(graph).files).toContainEqual(expect.objectContaining({ ref: node.artifacts[0]!.ref, sha256: node.artifacts[0]!.sha256 }))
  })

  it('leaves a cancellation in stopping until the executor actually terminates', async () => {
    const h = setup('bridge')
    let state: 'running' | 'failed' = 'running'
    h.bridge.inspect = async () => ({ id: 'run-1', agent: 'Antigravity', status: state, protocol: 'ACP', result: '' })
    const native: NativeAdapter = { start: async () => ({ id: 'unused', protocol: 'DSH' }), cancel: async () => {}, inspect: async () => ({ status: 'running', result: '' }) }
    await h.coordinator.stop(h.job, 'draft', '用户停止', native)
    expect(h.service.graph('J-1').nodes.draft!.status).toBe('stopping')
    state = 'failed'
    await h.coordinator.refresh(h.job, native)
    expect(h.service.graph('J-1').nodes.draft!.status).toBe('stopped')
  })

  it('marks a lost native child as awaiting verification instead of normally running', async () => {
    const h = setup()
    const native: NativeAdapter = { start: async () => ({ id: 'unused', protocol: 'DSH' }), cancel: async () => {}, inspect: async () => ({ status: 'unknown', result: 'DSH 子会话句柄暂不可得，状态待核对' }) }
    const graph = await h.coordinator.refresh(h.job, native)
    expect(graph.nodes.draft).toMatchObject({ status: 'running', reason: expect.stringContaining('待核对') })
    expect(h.coordinator.view(graph).nodes[0]).toMatchObject({ label: '待核对' })
  })

  it('halts the whole graph before cancelling every known run', async () => {
    const h = setup('bridge')
    let state: 'running' | 'failed' = 'running'
    h.bridge.inspect = async () => ({ id: 'run-1', agent: 'Antigravity', status: state, protocol: 'ACP', result: '' })
    const native: NativeAdapter = { start: async () => ({ id: 'unused', protocol: 'DSH' }), cancel: async () => {}, inspect: async () => ({ status: 'running', result: '' }) }
    const graph = await h.coordinator.stop(h.job, undefined, '停止整个任务', native)
    expect(graph).toMatchObject({ halt: { reason: '停止整个任务' }, nodes: { draft: { status: 'stopping' } } })
    state = 'failed'
    await h.coordinator.refresh(h.job, native)
    expect(h.service.graph('J-1').halt?.confirmedAt).toEqual(expect.any(String))
  })
})

describe('Agent Bridge dispatch acknowledgement recovery', () => {
  const native: NativeAdapter = {
    start: async () => { throw new Error('unexpected native start') },
    inspect: async () => { throw new Error('unexpected native inspect') },
    cancel: async () => { throw new Error('unexpected native cancel') },
  }

  it.each(['unique', 'missing', 'ambiguous'] as const)('handles a %s match without a second launch', async match => {
    const h = setup('bridge', false)
    type RecentRuns = Awaited<ReturnType<LocalAgentBridge['recentRuns']>>
    let candidates: RecentRuns = []
    h.bridge.start = vi.fn(async (agent, _prompt, cwd, title) => {
      const run = { id: 'run-1', agent, cwd, title, mode: 'run', createdAt: new Date().toISOString() }
      candidates = [
        { ...run, id: 'wrong-agent', agent: 'someone-else' },
        { ...run, id: 'wrong-title', title: 'other step' },
        { ...run, id: 'prior-attempt', cwd: cwd.replace(/1$/, '0') },
        { ...run, id: 'prior-claim', createdAt: new Date(0).toISOString() },
        { ...run, id: 'unowned-resume', mode: 'resume' },
        ...(match === 'missing' ? [] : [run]),
        ...(match === 'ambiguous' ? [{ ...run, id: 'second-match' }] : []),
      ]
      throw new Error('Bridge launch response lost')
    })
    h.bridge.recentRuns = vi.fn(async () => candidates)
    h.bridge.inspect = vi.fn(h.bridge.inspect)
    await expect(h.coordinator.dispatch(h.job, 'draft', '起草', native)).rejects.toThrow('response lost')
    expect(h.service.graph(h.job.jid).nodes.draft).toMatchObject({ status: 'dispatching', attempt: 1 })
    const refreshed = await h.coordinator.refresh(h.job, native)
    expect(h.bridge.recentRuns).toHaveBeenCalledOnce()
    if (match === 'unique') {
      expect(refreshed.nodes.draft).toMatchObject({ status: 'running', actualProtocol: 'ACP', run: { id: 'run-1' } })
      const repeated = await h.coordinator.refresh(h.job, native)
      expect(repeated.events.filter(event => event.type === 'run_started')).toHaveLength(1)
      expect(repeated.events.filter(event => event.type === 'run_protocol_observed')).toHaveLength(1)
      expect(await h.coordinator.dispatch(h.job, 'draft', '重复请求', native)).toMatchObject({ id: 'run-1', repeated: true })
    } else {
      expect(refreshed.nodes.draft).toMatchObject({ status: 'dispatching' })
      expect(refreshed.nodes.draft?.run).toBeUndefined()
      expect(h.bridge.inspect).not.toHaveBeenCalled()
      await expect(h.coordinator.dispatch(h.job, 'draft', '重复请求', native)).rejects.toThrow('上次派工正在确认')
    }
    expect(h.bridge.start).toHaveBeenCalledOnce()
  })
})
