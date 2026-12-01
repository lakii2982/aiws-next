import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkGraphError, WorkGraphService } from '../../src/workmode/service.ts'

const hash = 'a'.repeat(64)
const artifact = { ref: 'aiws://artifact/1', sha256: hash, name: 'brief.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
const directories: string[] = []
const make = () => { const directory = mkdtempSync(join(tmpdir(), 'work-mode-')); directories.push(directory); const stateFile = join(directory, 'graphs.json'); return { service: new WorkGraphService({ stateFile, now: (() => { let n = 0; return () => new Date(1_700_000_000_000 + ++n) })() }), stateFile } }
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }) })

describe('WorkGraphService', () => {
  it('declares then starts only ready nodes, stores an actual run, and survives reopen', () => {
    const { service } = make()
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/aiws/J-1', nodes: [
      { id: 'source', title: '核对来源', source: 'dsh', plannedAgent: 'DSH' },
      { id: 'draft', title: '起草', source: 'bridge', plannedAgent: 'Codex', dependencies: ['source'] },
    ] })
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    expect(service.graph('J-1').nodes.source!.status).toBe('ready')
    expect(() => service.claimStart('J-1', 'draft', 'd-1')).toThrow(WorkGraphError)
    const start = service.claimStart('J-1', 'source', 's-1')
    expect(service.claimStart('J-1', 'source', 's-1').repeated).toBe(true)
    service.recordRun('J-1', 'source', 's-1', { id: 'subagent-7', source: 'dsh', agent: 'DSH', protocol: 'host' })
    service.completeNode('J-1', 'source', 'subagent-7', { succeeded: true, artifacts: [artifact], outcomeKey: 'done-1' })
    expect(service.graph('J-1').nodes.draft!.status).toBe('ready')
    expect(start.node.attempt).toBe(1)
    expect(service.recoverRunning()).toEqual([])
  })

  it('replaces an unstarted draft once with an explicit version and reason, retaining the prior plan in history', () => {
    const { service } = make()
    service.createGraph({ jid:'J-1', title:'样本', workRoot:'/tmp/J-1', nodes:[
      {id:'unsafe',title:'直接清理',source:'bridge',plannedAgent:'Codex'},
    ]})
    const changed=service.replaceDraftPlan('J-1',{expectedVersion:1,reason:'先完成只读盘点与复核',nodes:[
      {id:'inventory',title:'只读盘点',source:'dsh',plannedAgent:'DSH'},
      {id:'review',title:'独立复核',source:'supervisor',plannedAgent:'主控',dependencies:['inventory']},
    ]})
    expect(changed.version).toBe(2)
    expect(Object.keys(changed.nodes)).toEqual(['inventory','review'])
    expect(changed.events.at(-1)).toMatchObject({type:'plan_replanned',summary:expect.stringContaining('unsafe 直接清理')})
    expect(service.replaceDraftPlan('J-1',{expectedVersion:1,reason:'先完成只读盘点与复核',nodes:[
      {id:'inventory',title:'只读盘点',source:'dsh',plannedAgent:'DSH'},
      {id:'review',title:'独立复核',source:'supervisor',plannedAgent:'主控',dependencies:['inventory']},
    ]}).version).toBe(2)
    expect(() => service.replaceDraftPlan('J-1',{expectedVersion:1,reason:'另一种方案',nodes:[
      {id:'other',title:'另一方案',source:'dsh',plannedAgent:'DSH'},
    ]})).toThrow('已更新到版本 2')
    service.claimStart('J-1','inventory','start')
    expect(() => service.replaceDraftPlan('J-1',{expectedVersion:2,reason:'不能覆盖',nodes:[
      {id:'other',title:'另一方案',source:'dsh',plannedAgent:'DSH'},
    ]})).toThrow('已有节点已启动')
  })

  it('persists an unanswered project choice for a restarted controller', () => {
    const { service, stateFile } = make()
    service.savePendingIntake('chat-1',{
      request:{id:'human-message-1',text:'整理本周事项'},
      choices:{status:'candidates',match:'none',reason:'no_project',intent:'整理本周事项',
        projects:[{project_id:'PRJ-1',name:'青瞳'}]},
    })
    expect(new WorkGraphService({stateFile}).pendingIntake('chat-1')).toMatchObject({
      request:{id:'human-message-1',text:'整理本周事项'},
      choices:{projects:[{project_id:'PRJ-1'}]},
    })
    service.clearPendingIntake('chat-1')
    expect(new WorkGraphService({stateFile}).pendingIntake('chat-1')).toBeUndefined()
  })

  it('keeps tasks isolated, requires hash-bound artifacts, and changes downstream to a revision', () => {
    const { service } = make()
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    for (const jid of ['J-1', 'J-2']) service.createGraph({ jid, title: jid, workRoot: `/tmp/${jid}`, nodes: [
      { id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' }, { id: 'review', title: '复核', source: 'dsh', plannedAgent: 'DSH', dependencies: ['draft'] },
    ] })
    expect(service.graph('J-2').nodes.review!.dependencies).toEqual(['draft'])
    service.addRevision('J-1', { id: 'revision', title: '修订', source: 'bridge', plannedAgent: 'Antigravity', revisionOf: 'draft', redirects: ['review'], reason: '遗漏清册' })
    expect(service.graph('J-1').nodes.review!.dependencies).toEqual(['revision'])
    expect(service.graph('J-2').nodes.review!.dependencies).toEqual(['draft'])
    service.claimStart('J-2', 'draft', 'J2')
    service.recordRun('J-2', 'draft', 'J2', { id: 'run-J2', source: 'bridge', agent: 'Codex', protocol: 'exec' })
    expect(() => service.completeNode('J-2', 'draft', 'run-J2', { succeeded: true, artifacts: [], outcomeKey: 'missing-artifact' })).toThrow(WorkGraphError)
  })

  it('deduplicates a run outcome and recovers an incomplete declared run', () => {
    const { service, stateFile } = make()
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [{ id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' }] })
    service.claimStart('J-1', 'draft', 'key')
    service.recordRun('J-1', 'draft', 'key', { id: 'bridge-1', source: 'bridge', agent: 'Codex', protocol: 'exec' })
    expect(service.recoverRunning()).toHaveLength(1)
    expect(new WorkGraphService({ stateFile }).recoverRunning()[0]?.node.run?.id).toBe('bridge-1')
    service.completeNode('J-1', 'draft', 'bridge-1', { succeeded: true, artifacts: [artifact], outcomeKey: 'result-1' })
    const revision = service.graph('J-1').version
    service.completeNode('J-1', 'draft', 'bridge-1', { succeeded: true, artifacts: [artifact], outcomeKey: 'result-1' })
    expect(service.graph('J-1').version).toBe(revision)
  })

  it('only starts a configured local agent and gives every attempt its own Workspace child directory', () => {
    const { service } = make()
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [{ id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' }] })
    expect(() => service.claimStart('J-1', 'draft', 'key')).toThrow('本地代理当前不可派工')
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    service.claimStart('J-1', 'draft', 'key')
    expect(service.attempt('J-1', 'draft').attemptDirectory).toBe('/tmp/J-1/.workspace/local-work/attempts/draft/1')
  })

  it('re-reads state inside the write lock so a second host cannot dispatch the same node', () => {
    const { service, stateFile } = make()
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [{ id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' }] })
    const anotherHost = new WorkGraphService({ stateFile })
    expect(service.claimStart('J-1', 'draft', 'first').repeated).toBe(false)
    expect(() => anotherHost.claimStart('J-1', 'draft', 'second')).toThrow('当前不能启动')
    expect(anotherHost.claimStart('J-1', 'draft', 'first').repeated).toBe(true)
  })

  it('requires a readback observation of the complete artifact set before supervisor acceptance', () => {
    const { service } = make()
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }])
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [{ id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' }] })
    service.claimStart('J-1', 'draft', 'key')
    service.recordRun('J-1', 'draft', 'key', { id: 'run', source: 'bridge', agent: 'Codex', protocol: 'exec' })
    service.completeNode('J-1', 'draft', 'run', { succeeded: true, artifacts: [artifact], outcomeKey: 'done', actualProtocol: 'ACP' })
    expect(() => service.applyReview('J-1', 'draft', true, '通过')).toThrow('验收前必须')
    service.observeArtifacts('J-1', 'draft', [hash], 'readback:1')
    service.applyReview('J-1', 'draft', true, '通过')
    const node = service.graph('J-1').nodes.draft!
    expect(node.actualProtocol).toBe('ACP')
    expect(node.acceptance?.status).toBe('accepted')
  })

  it('records a supervisor return and revision atomically, then permits only the accepted final hash to be delivered', () => {
    const { service } = make()
    service.configureAgents([{ id: 'Codex', name: 'Codex', protocol: 'exec', available: true }, { id: 'Antigravity', name: 'Antigravity', protocol: 'ACP', available: true }])
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [
      { id: 'draft', title: '草稿', source: 'bridge', plannedAgent: 'Codex' },
      { id: 'inspect', title: '初检', source: 'supervisor', plannedAgent: '主控', dependencies: ['draft'] },
      { id: 'final', title: '终验', source: 'supervisor', plannedAgent: '主控', dependencies: ['draft'] },
    ] })
    service.claimStart('J-1', 'draft', 'd'); service.recordRun('J-1', 'draft', 'd', { id: 'd-run', source: 'bridge', agent: 'Codex', protocol: 'exec' }); service.completeNode('J-1', 'draft', 'd-run', { succeeded: true, artifacts: [artifact], outcomeKey: 'd-end' })
    service.observeArtifacts('J-1', 'draft', [hash], '读回两个版本的字段')
    service.returnWithRevision('J-1', 'inspect', 'draft', [hash], 'readback:draft', { id: 'revision', title: '修订', source: 'bridge', plannedAgent: 'Antigravity', revisionOf: 'draft', redirects: ['final'], reason: '漏项' })
    expect(service.graph('J-1').nodes.final!.status).toBe('blocked')
    expect(service.graph('J-1').nodes.final!.replacedDependencies).toEqual(['draft'])
    expect(() => service.recordLocalDelivery('J-1', 'final', [hash], 'local')).toThrow()
    service.reassign('J-1', 'revision', 'Antigravity', '确认执行者')
    const reassigned = service.graph('J-1').nodes.revision!
    expect(reassigned.previousAttempts).toEqual(undefined)

    service.claimStart('J-1', 'revision', 'r')
    service.recordRun('J-1', 'revision', 'r', { id: 'old-run', source: 'bridge', agent: 'Antigravity', protocol: 'ACP' })
    service.completeNode('J-1', 'revision', 'old-run', { succeeded: false, artifacts: [artifact], error: '预览超时', outcomeKey: 'old-end' })
    service.reassign('J-1', 'revision', 'Codex', '交接续验')
    const handedOff = service.graph('J-1').nodes.revision!
    expect(handedOff.status).toBe('ready')
    expect(handedOff.artifacts).toEqual([])
    expect(handedOff.previousAttempts?.[0]).toMatchObject({ attempt: 1, run: { id: 'old-run', status: 'failed' }, artifacts: [artifact] })
  })

  it('freezes graph edits after a final supervisor has recorded delivery', () => {
    const { service } = make()
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [
      { id: 'draft', title: '草稿', source: 'dsh', plannedAgent: 'DSH' },
      { id: 'final', title: '终验', source: 'supervisor', plannedAgent: '主控', dependencies: ['draft'] },
    ] })
    service.claimStart('J-1', 'draft', 'd')
    service.recordRun('J-1', 'draft', 'd', { id: 'd-run', source: 'dsh', agent: 'DSH', protocol: 'host' })
    service.completeNode('J-1', 'draft', 'd-run', { succeeded: true, artifacts: [artifact], outcomeKey: 'd-end' })
    service.observeArtifacts('J-1', 'draft', [hash], 'readback')
    service.completeSupervisor('J-1', 'final', 'draft', [hash], 'readback', true, '通过')
    service.recordLocalDelivery('J-1', 'final', [hash], '本地交付')
    expect(() => service.addNode('J-1', { id: 'late', title: '后加', source: 'dsh', plannedAgent: 'DSH' }, '不应允许')).toThrow('已交付')
    expect(() => service.addRevision('J-1', { id: 'late-revision', title: '后修订', source: 'dsh', plannedAgent: 'DSH', revisionOf: 'draft', redirects: [], reason: '不应允许' })).toThrow('已交付')
    expect(() => service.reassign('J-1', 'draft', 'Codex', '不应允许')).toThrow('已交付')
  })

  it('persists a whole-task halt before cancelling known or still-dispatching work', () => {
    const { service } = make()
    service.createGraph({ jid: 'J-1', title: '样本', workRoot: '/tmp/J-1', nodes: [
      { id: 'running', title: '运行中', source: 'dsh', plannedAgent: 'DSH' },
      { id: 'waiting', title: '未开始', source: 'dsh', plannedAgent: 'DSH' },
      { id: 'claimed', title: '等待运行号', source: 'dsh', plannedAgent: 'DSH' },
    ] })
    service.claimStart('J-1', 'running', 'running-key')
    service.recordRun('J-1', 'running', 'running-key', { id: 'run-1', source: 'dsh', agent: 'DSH', protocol: 'host' })
    service.claimStart('J-1', 'claimed', 'claimed-key')
    service.halt('J-1', '用户停止整项任务')
    expect(service.graph('J-1')).toMatchObject({ halt: { reason: '用户停止整项任务' }, nodes: { running: { status: 'stopping' }, waiting: { status: 'stopped' }, claimed: { status: 'dispatching' } } })
    expect(() => service.claimStart('J-1', 'waiting', 'late')).toThrow('已停止')
    service.recordRun('J-1', 'claimed', 'claimed-key', { id: 'run-2', source: 'dsh', agent: 'DSH', protocol: 'host' })
    expect(service.graph('J-1').nodes.claimed!.status).toBe('stopping')
    service.confirmStopped('J-1', 'running', 'run-1')
    service.confirmStopped('J-1', 'claimed', 'run-2')
    expect(service.graph('J-1').halt?.confirmedAt).toEqual(expect.any(String))
  })
})

it('reuses an explicitly planned repair and keeps the original review path traceable', () => {
  const {service} = make()
  service.createGraph({jid:'J-1',title:'清单',workRoot:'/tmp/J-1',nodes:[
    {id:'draft',title:'初稿',source:'dsh',plannedAgent:'DSH'},
    {id:'check',title:'检查',source:'supervisor',plannedAgent:'主控',dependencies:['draft']},
    {id:'revise',title:'按需修订',source:'bridge',plannedAgent:'antigravity',dependencies:['check']},
    {id:'final',title:'验收',source:'supervisor',plannedAgent:'主控',dependencies:['revise']},
  ]})
  service.claimStart('J-1','draft','one')
  service.recordRun('J-1','draft','one',{id:'run',source:'dsh',agent:'DSH',protocol:'host'})
  service.completeNode('J-1','draft','run',{succeeded:true,artifacts:[artifact],outcomeKey:'end'})
  service.observeArtifacts('J-1','draft',[hash],'读回文件')
  const graph=service.returnWithRevision('J-1','check','draft',[hash],'读回文件',{
    id:'revise',title:'补充原文出处',source:'bridge',plannedAgent:'antigravity',
    revisionOf:'draft',redirects:['final'],reason:'缺少出处',
  })
  expect(Object.keys(graph.nodes)).toHaveLength(4)
  expect(graph.nodes.revise).toMatchObject({status:'ready',revisionOf:'draft',dependencies:['check','draft']})
  expect(graph.nodes.final?.dependencies).toEqual(['revise'])
})

it('retires only unstarted steps and reconnects their waiting successors once', () => {
  const {service}=make()
  service.createGraph({jid:'J-1',title:'清单',workRoot:'/tmp/J-1',nodes:[
    {id:'draft',title:'初稿',source:'dsh',plannedAgent:'DSH'},
    {id:'redo',title:'备用修订',source:'dsh',plannedAgent:'DSH',dependencies:['draft']},
    {id:'final',title:'验收',source:'supervisor',plannedAgent:'主控',dependencies:['redo']},
  ]})
  const graph=service.retireStep('J-1','redo','源稿已满足要求',1)
  expect(graph.nodes.final?.dependencies).toEqual(['draft'])
  expect(graph.nodes.redo?.status).toBe('superseded')
  expect(service.retireStep('J-1','redo','源稿已满足要求',1).version).toBe(2)
  service.claimStart('J-1','draft','start')
  expect(()=>service.retireStep('J-1','draft','错误移除',2)).toThrow('尚未启动')
})

it('transfers a confirmed failed native step to an enabled Bridge while retaining the failed attempt', () => {
  const { service } = make()
  service.configureAgents([{id:'Codex',name:'Codex',available:true,enabled:true,protocol:'exec'}])
  service.createGraph({jid:'J-1',title:'独立复核',workRoot:'/tmp/example',nodes:[{id:'review',title:'核对',source:'dsh',plannedAgent:'DSH'}]})
  service.claimStart('J-1','review','J-1:review:1')
  service.recordRun('J-1','review','J-1:review:1',{id:'dsh-1',source:'dsh',agent:'DSH 子代理',protocol:'DSH 子会话'})
  expect(() => service.reassign('J-1','review','Codex','准备转派','bridge')).toThrow('确认失败')
  service.completeNode('J-1','review','dsh-1',{succeeded:false,outcomeKey:'dsh-1:end',error:'原运行已终止'})
  expect(service.reassign('J-1','review','Codex','改用本地代理','bridge').nodes.review).toMatchObject({
    source:'bridge',plannedAgent:'Codex',status:'ready',previousAttempts:[{attempt:1,run:{id:'dsh-1',source:'dsh',status:'failed'}}],
  })
})
