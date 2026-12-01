import { mkdirSync, writeFileSync, mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import type { ToolDefinition, ToolExecutor, ToolGuard } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { createScope, bindScopeParent } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { apply as setNativeExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { LocalWorkMode, WORK_STEP_PRESET } from '../../src/workmode/host.ts'
import { WorkGraphService } from '../../src/workmode/service.ts'
import { boundedWorkerTools } from '../../src/workmode/worker-tools.ts'
import { apply, WORK_CONTROLLER_PRESET } from '../../src/workmode/plugin.ts'
import { StandardWorkspace, type WorkChoices } from '../../src/workmode/aiws.ts'



it('limits the model tool surface and keeps intake and plans tied to the original human request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-controller-'))
  const tools = new Map<string, ToolDefinition>()
  let executor: ToolExecutor | undefined
  let guard: ToolGuard | undefined
  const limit = vi.fn(() => () => {})
  let events: unknown[] = [{type:'user/message',data:{id:'message-1',source:{kind:'user'},content:[{type:'text',text:'整理本周事项'}]}}]
  const controller = { id: 'main-session', session: {header: {agentPreset: WORK_CONTROLLER_PRESET, cwd: root}, snapshotEvents: () => events}, ctx: {
    tools: {register: (entry: ToolDefinition) => {
      tools.set(entry.name, entry); return () => tools.delete(entry.name)
    }}, systemPrompt: {section: () => () => {}},
  }}
  const ordinary = {id: 'ordinary', session: {header:{agentPreset:'standard'}}}
  const plugin = vi.fn()
  const ctx = {get: () => undefined, effect: () => {}, on: () => {}, plugin, logger: {warn: vi.fn()},
    agents: {list: () => [ordinary,controller],get: (id: string) => id === controller.id ? controller : undefined}}
  const restricted = {tools: {
    restrict: limit, setExecutor: (value: ToolExecutor) => { executor = value },
    guard: (value: ToolGuard) => { guard = value }, get: (name: string) => tools.get(name) ?? cua,
  }}
  const cua: ToolDefinition = {
    name: 'cua_run_code', description: '同作用域的第三方工具', parameters: {type:'object', properties:{}},
    output: {schema:{},render: () => []}, execute: vi.fn(),
  }
  const invoke = (name: string, args: object) => tools.get(name)!.execute(args,
    {signal:AbortSignal.timeout(1000)} as never)
  const resume = vi.spyOn(StandardWorkspace.prototype, 'resumeSession').mockResolvedValue(undefined)
  const graphs = new Map<string, { revision: number; plan: unknown }>()
  vi.spyOn(StandardWorkspace.prototype, 'call').mockImplementation(async (name, params) => {
    const {jid, revision, plan} = params as {jid: string; revision: number; plan: unknown}
    if (name === 'get_orchestration') {
      const entry = graphs.get(jid)
      return {job_id: jid, revision: entry?.revision ?? 0, orchestration: entry?.plan ?? null}
    }
    if (name === 'save_orchestration') {
      graphs.set(jid, {revision: revision + 1, plan})
      return {job_id: jid, revision: revision + 1}
    }
    throw new Error(name)
  })
  vi.stubEnv('AIWS_WORKSPACE',join(root,'shell-workspace'))
  vi.stubEnv('AIWS_MCP_LAUNCHER',join(root,'shell-launcher'))
  const launcher=join(root,'aiws-from-profile')
  const candidates: WorkChoices={status:'candidates',match:'none',reason:'no_project',intent:'整理本周事项',projects:[{project_id:'PRJ-1',name:'青瞳'},{project_id:'PRJ-2',name:'另一个项目'}]}
  const opened=vi.spyOn(StandardWorkspace.prototype,'open')
    .mockResolvedValueOnce(candidates)
    .mockResolvedValueOnce({jid:'JOB-1',title:'核对会议结论',jobDir:root,projectId:'PRJ-1'})
    .mockResolvedValue({jid:'JOB-2',title:'另一项工作',jobDir:root,projectId:'PRJ-1'})
  try {
    apply(restricted as unknown as Context,{role:'controller'})
    apply(ctx as unknown as Context,{workspaceRoot:root,launcher})
    expect(plugin).toHaveBeenCalledOnce()
    expect(resume).toHaveBeenCalledWith(controller.id,undefined)
    const names = executor!.describe([...tools.values(),cua]).schemas.map(tool => tool.name)
    expect(names.sort()).toEqual([...tools.keys()].sort())
    expect(guard!({name:cua.name,agent:controller} as never)).toContain('只允许')
    expect(guard!({name:'work_dispatch',agent:controller} as never)).toBeUndefined()
    expect(limit.mock.calls).toEqual([[{allow:[]}]])
    for (const entry of tools.values()) {
      expect(Object.getOwnPropertySymbols(entry.parameters)).toEqual([])
      expect(Object.getOwnPropertyNames(entry.parameters)).toEqual(Object.keys(entry.parameters))
    }
    expect([...tools.keys()]).toContain('work_dispatch')
    expect([...tools.keys()]).toContain('work_capture_inventory')
    expect([...tools.keys()].every(name=>name.startsWith('work_'))).toBe(true)
    const selection=await invoke('work_open',{intent:'模型猜测的项目',project:'PRJ-1',new_task:true})
    expect(selection).toMatchObject({status:'needs_selection',projects:[{id:'PRJ-1',name:'青瞳'},{id:'PRJ-2',name:'另一个项目'}]})
    expect(opened.mock.calls[0]![0]).toMatchObject({sessionId:'main-session',intent:'整理本周事项',newTask:false})
    events=[{type:'user/message',data:{id:'message-2',source:{kind:'user'},content:[{type:'text',text:'选择 PRJ-1 和 PRJ-2'}]}}]
    expect(await invoke('work_open',{project:'PRJ-1',intent:'模型随意选择',new_task:true})).toMatchObject({reason:'multiple_projects_selected'})
    expect(opened).toHaveBeenCalledTimes(1)
    events=[{type:'user/message',data:{id:'message-3',source:{kind:'user'},content:[{type:'text',text:'选择 PRJ-1'}]}}]
    await invoke('work_open',{project:'PRJ-1',intent:'模型改写后的续办说明',new_task:true})
    expect(await invoke('work_capture_inventory',{jid:'JOB-1',scope:'current_session_root'})).toMatchObject({files:0})
    expect(opened.mock.calls.at(-1)?.[0]).toMatchObject({sessionId:'main-session',intent:'整理本周事项',newTask:true})
    expect(opened.mock.calls.at(-1)?.[0]).toMatchObject({requestId:createHash('sha256').update('aiws-next\u0000main-session\u0000message-1').digest('hex')})
    expect(await invoke('work_open',{project:'PRJ-1',intent:'重复接单',new_task:true})).toMatchObject({jid:'JOB-1'})
    expect(opened).toHaveBeenCalledTimes(2)
    expect(opened.mock.instances[0]).toMatchObject({root,launcher})
    const view=await invoke('work_plan',{jid:'JOB-1',expected_version:0,nodes:[{id:'source',title:'核对来源',source:'dsh',agent:'DSH'}]})
    expect(view).toStrictEqual(JSON.parse(JSON.stringify(view)))
    expect(view).toMatchObject({version:1,nodes:[{id:'source',label:'待开始'}]})
    const current=await invoke('work_plan',{jid:'JOB-1',nodes:[{id:'ignored',title:'不应替换',source:'dsh',agent:'DSH'}]})
    expect(current).toMatchObject({status:'current_plan',version:1,nodes:[{id:'source'}]})
    const revised=await invoke('work_plan',{jid:'JOB-1',expected_version:1,reason:'改为只读盘点',nodes:[{id:'inventory',title:'只读盘点',source:'dsh',agent:'DSH'}]})
    expect(revised).toMatchObject({version:2,nodes:[{id:'inventory'}]})
    const replay=await invoke('work_plan',{jid:'JOB-1',expected_version:1,reason:'改为只读盘点',nodes:[{id:'inventory',title:'只读盘点',source:'dsh',agent:'DSH'}]})
    expect(replay).toMatchObject({version:2,nodes:[{id:'inventory'}]})
    const removed=await invoke('work_remove_step',{jid:'JOB-1',node_id:'inventory',reason:'已由前置资料覆盖',expected_version:2})
    expect(removed).toMatchObject({version:3,nodes:[{id:'inventory',status:'returned',label:'已替代'}]})
    events=[{type:'user/message',data:{id:'message-4',source:{kind:'user'},content:[{type:'text',text:'在青瞳项目新建另一项工作'}]}}]
    expect(await invoke('work_open',{project:'青瞳',intent:'另一项工作',new_task:true})).toMatchObject({jid:'JOB-2'})
    expect(opened.mock.calls.at(-1)?.[0]).toMatchObject({intent:'在青瞳项目新建另一项工作',project:'青瞳',newTask:true})
    const openedCount = opened.mock.calls.length
    expect(await invoke('work_open',{project:'青瞳',intent:'再试一次',new_task:true})).toMatchObject({jid:'JOB-2'})
    expect(opened).toHaveBeenCalledTimes(openedCount)
    events.push({type:'user/message',data:{id:'relay',source:{kind:'aiws-next'},content:[{type:'text',text:'在另一个项目新建工作'}]}})
    expect(await invoke('work_open',{project:'另一个项目',intent:'创建',new_task:true})).toMatchObject({status:'needs_user_request'})

  } finally {vi.unstubAllEnvs();vi.restoreAllMocks();rmSync(root,{recursive:true,force:true})}
})


it.each(['completed', 'disposed', 'unconfirmed', 'other-owner'])('recovers a persisted %s native run without relaunching it', async outcome => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'local-worker-')))
  const jid = 'JOB-7'
  const mount = vi.fn()
  const sourceRef = '工作稿/source.md'
  const source = join(root,sourceRef)
  mkdirSync(join(root,'工作稿'))
  writeFileSync(source,'原始输入')
  const cleanup: (() => Promise<void>)[] = []
  const bound = {jid,title:'核对纪要',jobDir:root,projectId:'PRJ-1'}
  const graph = new WorkGraphService({stateFile:join(root,'graphs.json')})
  const workspace = new StandardWorkspace(root)
    vi.spyOn(workspace,'beginExecution').mockResolvedValue(undefined)
  vi.spyOn(workspace,'resumeSession').mockResolvedValue(bound)
  vi.spyOn(workspace,'inputPath').mockResolvedValue(source)
  vi.spyOn(workspace,'registerDraft').mockImplementation(async (_task, ref) => ({
    name:'result.md',ref,sha256:createHash('sha256').update(readFileSync(join(root,ref))).digest('hex'),
  }))
  const controller = {id:'main',session:{header:{},snapshotEvents:() => []},model:{current:() => ({provider:'test',model:'test'})},followup:vi.fn()} as unknown as Agent
  let worker: Agent | undefined
  const messages: unknown[] = []
  let terminal = false
  const create = vi.fn(async ({sessionId,meta,setup}: {
    sessionId: string; meta: object; setup(ctx: object): Promise<void>
  }) => {
    await setup({})
    worker = {
      id:sessionId, session:{header:{id:sessionId,...meta},snapshotEvents:() => messages},
      followup: (data: unknown) => {
        messages.push({type:'turn/start',data:{turn:1}}, {type:'user/message',data})
      },
      whenIdle: () => terminal ? Promise.resolve() : new Promise(() => {}),
    } as unknown as Agent
    return {agent:worker,dispose: async () => {}}
  })
  const ctx = {
    get: (name: string) => name === 'agentPresets' ? {mount} : undefined,
    effect: (fn: () => () => Promise<void>) => cleanup.push(fn()), logger: {warn: vi.fn()},
    agents: {
      get: (id: string) => id === controller.id ? controller : worker?.id === id ? worker : undefined,
      withInitiator: async (_agent: Agent, fn: () => Promise<unknown>) => fn(), create,
    },
  }
  try {
    const first = new LocalWorkMode(ctx as unknown as Context,workspace,graph)
    await first.recoverController(controller)
    graph.createGraph({jid,title:bound.title,workRoot:root,nodes:[{id:'step',title:'核对来源',source:'dsh',plannedAgent:'DSH'}]})
    const dispatch = first.tools(controller).find(entry => entry.name === 'work_dispatch')!
    const run = {jid,node_id:'step',instruction:'据原文核对',input_refs:[sourceRef]}
    const signal = new AbortController().signal
    expect(await dispatch.execute(run,signal)).toMatchObject({run_id:'aiws-work-exec:JOB-7:step:1'})
    expect(await dispatch.execute(run,signal)).toMatchObject({repeated:true})
    expect(mount).toHaveBeenCalledWith({},WORK_STEP_PRESET)
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toMatchObject({agentOptions:{provider:'test',model:'test'}})
    expect(messages[1]).toMatchObject({data:{id:'aiws-work:JOB-7:step:1',source:{kind:'aiws-next',form:'relay'}}})
    const active = worker!
    const directory = await first.workerDirectory(active)
    const submit = boundedWorkerTools(workspace,directory,() => first.workerDirectory(active)).find(entry => entry.name === 'work_submit')!
    await submit.execute({name:'result.md',content:'# 已核对'},signal)
    const reason = outcome === 'completed' ? {kind:'completed'} : {kind:'aborted',reason:{kind:'disposed'}}
    messages.push({type:'turn/end',data:{turn:outcome === 'unconfirmed' ? 2 : 1,reason}})
    terminal = true
    await cleanup.shift()!()
    worker = undefined
    const persistence = {stat:vi.fn(async () => ({})),flush:vi.fn(async () => {}),open:vi.fn(async () => ({
      header:outcome === 'other-owner' ? {...active.session.header,parentSession:'elsewhere'} : active.session.header,
      read:async () => ({events:messages}),close:async () => {},
    }))}
    const restoredGraph = new WorkGraphService({stateFile:join(root,'graphs.json')})
    const restored = new LocalWorkMode({...ctx,get:(name: string) => name === 'sessionPersistence' ? persistence : ctx.get(name)} as unknown as Context,
      workspace,restoredGraph)
    await restored.recoverController(controller)
    const status = restored.tools(controller).find(entry => entry.name === 'work_status')!
    if (outcome === 'disposed') restoredGraph.markRunAwaiting(jid,'step',active.id,'重启后原运行待核对')
    const snapshot = await status.execute({jid,refresh:true},signal)
    expect(persistence.open).toHaveBeenCalledWith(active.id,'read')
    expect(create).toHaveBeenCalledTimes(1)
    const reassign = restored.tools(controller).find(entry => entry.name === 'work_reassign')!
    const retry = {jid,node_id:'step',reason:'按原资料重新独立复核'}
    if (outcome === 'unconfirmed' || outcome === 'other-owner') {
      expect(snapshot).toMatchObject({nodes:[{id:'step',label:'待核对',artifacts:[]}]})
      await expect(reassign.execute(retry,signal)).rejects.toThrow('确认失败')
      return
    }
    expect(snapshot).toMatchObject({nodes:[{id:'step',artifacts:[{name:'result.md'}]}]})
    await expect(submit.execute({name:'result.md',content:'# 越过完成状态'},signal)).rejects.toThrow('尚未声明派工')
    if (outcome === 'completed') return
    expect(restoredGraph.graph(jid).nodes.step).toMatchObject({status:'failed',reason:expect.stringContaining('原运行已终止'),
      run:{error:expect.stringContaining('原运行已终止')}})
    await reassign.execute(retry,signal)
    expect(restoredGraph.graph(jid).nodes.step).toMatchObject({status:'ready',plannedAgent:'DSH',previousAttempts:[
      {attempt:1,run:{id:'aiws-work-exec:JOB-7:step:1',status:'failed'},artifacts:[{name:'result.md'}]},
    ]})
    writeFileSync(source,'来源现在已改变')
    const retryDispatch = restored.tools(controller).find(entry => entry.name === 'work_dispatch')!
    const launch = {jid,node_id:'step',instruction:'复核读回原稿'}
    expect(await retryDispatch.execute(launch,signal)).toMatchObject({run_id:'aiws-work-exec:JOB-7:step:2'})
    expect(await retryDispatch.execute(launch,signal)).toMatchObject({repeated:true})
    expect(create).toHaveBeenCalledTimes(2)
    const attempt = await restored.workerDirectory(worker!)
    expect(readFileSync(join(attempt,'inputs','1-source.md'),'utf8')).toBe('原始输入')
  } finally {
    for (const close of cleanup) await close()
    vi.restoreAllMocks()
    rmSync(root,{recursive:true,force:true})
  }
})


it('filters the real host model assembly and blocks forged calls while leaving a normal scope intact', async () => {
  const root = new Context()
  root.reflect.provide("sessionProjections", {register: async () => ({})})

  await root.plugin(SystemPrompt)
  await root.plugin(ToolsService)
  setNativeExecutor(root)
  const agent = {} as Agent
  const presetKey = {}
  const standardKey = {}
  const preset = createScope(root,presetKey)
  const standard = createScope(root,standardKey)
  const chat = createScope(root,agent)
  const parent = bindScopeParent(agent,presetKey)
  const execute = vi.fn(async () => ({}))
  const thirdParty: ToolDefinition = {
    name:'cua_run_code',description:'CUA',parameters:{type:'object',properties:{}},
    output:{schema:{},render:() => []},execute,
  }
  try {
    await chat.ctx.plugin({inject:['tools'],apply: ctx => { ctx.tools.register(thirdParty) }})
    await preset.ctx.plugin({inject:['tools'],apply: ctx => apply(ctx,{role:'controller'})})
    expect(root.tools.definitions(agent).map(tool => tool.name)).toEqual(['cua_run_code'])
    expect((await root.systemPrompt.assemble({scope:agent})).tools).toEqual([])
    const call = {type:'tool-call' as const,id:ToolCallId('forced'),name:'cua_run_code',arguments:'{}'}
    const guarded = await root.tools.execute({agent,signal:new AbortController().signal,calls:[call]})
    expect(guarded.results[0]?.result).toMatchObject({isError:true,error:{message:expect.stringContaining('只允许')}})
    expect(execute).not.toHaveBeenCalled()
    parent.rebind(standardKey)
    expect((await root.systemPrompt.assemble({scope:agent})).tools.map(tool => tool.name)).toEqual(['cua_run_code'])
    await root.tools.execute({agent,signal:new AbortController().signal,calls:[call]})
    expect(execute).toHaveBeenCalledOnce()
  } finally {
    await chat.dispose()
    await standard.dispose()
    await preset.dispose()
    await root.fiber.dispose()
  }
})
