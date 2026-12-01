import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkCoordinator, type NativeAdapter } from '../../src/workmode/coordinator.ts'
import { WorkGraphService } from '../../src/workmode/service.ts'
import type { BoundWork } from '../../src/workmode/aiws.ts'

const directories: string[] = []
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
type BridgeStub = {
  list: () => Promise<never[]>
  start: (agentId: string, prompt: string, cwd: string, title: string) => Promise<{ id: string }>
  inspect: (id: string) => Promise<{ id: string; agent: string; status: 'running' | 'succeeded' | 'failed'; protocol: string; result: string }>
  cancel: (id: string) => Promise<void>
}
function setup(source: 'dsh' | 'bridge' = 'dsh') {
  const root = mkdtempSync(join(tmpdir(), 'work-coordinator-')); directories.push(root)
  const jobDir = join(root, 'job'); mkdirSync(jobDir)
  const service = new WorkGraphService({ stateFile: join(root, 'graphs.json') })
  service.configureAgents([{ id: 'Antigravity', name: 'Antigravity', protocol: 'ACP', available: true }])
  service.createGraph({ jid: 'J-1', title: '交接', workRoot: jobDir, nodes: [{ id: 'draft', title: '草稿', source, plannedAgent: source === 'bridge' ? 'Antigravity' : 'DSH' }] })
  service.claimStart('J-1', 'draft', 'claim')
  service.recordRun('J-1', 'draft', 'claim', { id: 'run-1', source, agent: source === 'bridge' ? 'Antigravity' : 'DSH', protocol: 'ACP' })
  const workspace = {
    registerDraft: async (_job: BoundWork, ref: string, version: string) => {
      const from = join(jobDir, ref), targetRef = `工作稿/${version}-${basename(ref)}`, target = join(jobDir, targetRef)
      mkdirSync(join(jobDir, '工作稿'), { recursive: true }); writeFileSync(target, readFileSync(from))
      return { ref: targetRef, sha256: sha(target), name: basename(target) }
    },
  }
  const bridge: BridgeStub = { list: async () => [], start: async () => ({ id: 'unused' }), inspect: async () => ({ id: 'run-1', agent: 'Antigravity', status: 'running', protocol: 'ACP', result: '' }), cancel: async () => {} }
  const job = { jid: 'J-1', title: '交接', jobDir, projectId: 'P-1' } as BoundWork
  return { root, jobDir, service, workspace, bridge, job, coordinator: new WorkCoordinator(workspace as never, service, bridge as never) }
}
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }) })

describe('WorkCoordinator terminal reconciliation', () => {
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
