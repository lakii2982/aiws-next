import { createHash } from 'node:crypto'
import { copyFile, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { ensureJobDirectory, StandardWorkspace, workPath, type BoundWork } from './aiws.ts'
import { LaunchRejected, LocalAgentBridge } from './bridge.ts'
import { WorkPanel, type PanelSnapshot } from './panel.ts'
import { BRIDGE_PROTOCOL_PENDING, type ArtifactReference, type WorkGraph, type WorkNode, type WorkGraphs } from './service.ts'

export { LaunchRejected } from './bridge.ts'

export interface NativeAdapter {
  start(work:{jid:string;nodeId:string;cwd:string;prompt:string;dispatchKey:string}):Promise<{id:string;protocol:string}>
  inspect(id:string,cwd:string):Promise<{status:'running'|'succeeded'|'failed'|'unknown';result:string;error?:string}>
  cancel(id:string):Promise<void>
}
const mime: Record<string,string>={
  '.txt':'text/plain','.md':'text/markdown','.csv':'text/csv','.json':'application/json',
  '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}
const sourceName={dsh:'DSH 子代理',bridge:'本地代理',workspace:'AI Workspace',supervisor:'工作主控'}
function attemptRef(node:Pick<WorkNode,'id'|'attempt'>) {return ['.workspace','local-work','attempts',node.id,String(node.attempt)].join('/')}
function dispatchKey(job:BoundWork,nodeId:string,attempt:number) { return `${job.jid}:${nodeId}:${attempt}` }
type RecentBridgeRuns = Awaited<ReturnType<LocalAgentBridge['recentRuns']>>
/** Dispatches graph nodes, reconciles actual executor runs and verifies local delivery. */
export class WorkCoordinator {
  private readonly collecting=new Map<string,Promise<WorkGraph>>()
  constructor(readonly workspace:StandardWorkspace,readonly graph:WorkGraphs,readonly bridge=new LocalAgentBridge(),readonly panel=new WorkPanel()) {}
  close() {this.panel.close()}
  private async bound(job:BoundWork) {
    const graph=await this.graph.snapshot(job.jid)
    if(graph.workRoot!==job.jobDir) throw new Error('该任务图属于另一工作目录')
    return graph
  }
  private async priorNativeInputs(job:BoundWork,node:WorkNode) {
    const previous = node.previousAttempts?.at(-1)
    if (previous?.run.source !== 'dsh') return []
    const dir = attemptRef({id:node.id,attempt:previous.attempt})
    const manifest: unknown = JSON.parse(await readFile(await workPath(job.jobDir,dir+'/inputs.json'),'utf8'))
    if (!Array.isArray(manifest)) throw new Error('原步骤输入清单无法核对')
    return Promise.all(manifest.map(async input => {
      if (!input || typeof input.ref !== 'string' || typeof input.name !== 'string' || basename(input.name) !== input.name ||
        typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) throw new Error('原步骤输入清单无法核对')
      return {ref:input.ref as string,path:await workPath(job.jobDir,dir+'/inputs/'+input.name),sha256:input.sha256 as string}
    }))
  }
  async dispatch(job:BoundWork,nodeId:string,instruction:string,native:NativeAdapter,inputs:string[]=[]) {
    const current=await this.bound(job), node=current.nodes[nodeId]
    if (!node || !['dsh','bridge'].includes(node.source)) throw new Error('请选择已规划的执行节点')
    if (node.run && ['running','succeeded'].includes(node.status)) return {id:node.run.id,protocol:node.run.protocol,repeated:true}
    if(node.status==='dispatching') throw new Error('上次派工正在确认，先核对原运行')
    const retained = node.status === 'ready' ? await this.priorNativeInputs(job,node) : []
    const retainedRefs = new Set(retained.map(input => input.ref))
    const refs=[...new Set([...inputs,...node.dependencies.flatMap(id=>current.nodes[id]?.artifacts.map(a=>a.ref)??[])])]
      .filter(ref => !retainedRefs.has(ref))
    const sources: {ref:string;path:string;sha256?:string}[] = [
      ...retained,...await Promise.all(refs.map(async ref=>({ref,path:await this.workspace.inputPath(job,ref)}))),
    ]
    for(const source of sources) {const s=await stat(source.path);if(!s.isFile()||s.size>32*1024*1024) throw new Error('输入必须是任务内 32 MB 以内的文件')}
    const key=dispatchKey(job,nodeId,node.attempt+1)
    const claim=await this.graph.claimStart(job.jid,nodeId,key,node.attempt)
    if(claim.repeated) {if(claim.node.run)return {id:claim.node.run.id,protocol:claim.node.run.protocol,repeated:true};throw new Error('原派工正在核对')}
    const rel=attemptRef(claim.node)
    let cwd: string
    try {
      await this.workspace.beginExecution(job)
      cwd=await workPath(await ensureJobDirectory(job.jobDir),rel,true)
      const inputDir=await workPath(job.jobDir,rel+'/inputs',true)
      await workPath(job.jobDir,rel+'/outputs',true)
      const manifest=[]
      for(const [i,src] of sources.entries()) {
        const name=(i+1)+'-'+basename(src.ref), copy=join(inputDir,name)
        await copyFile(src.path,copy)
        const sha256 = createHash('sha256').update(await readFile(copy)).digest('hex')
        if (src.sha256 && sha256 !== src.sha256) throw new Error('原步骤输入副本已改变，请先核对资料版本')
        manifest.push({ref:src.ref,name,sha256})
      }
      await writeFile(join(cwd,'inputs.json'),JSON.stringify(manifest),{mode:0o600})
      if ((await this.graph.snapshot(job.jid)).halt) throw new Error('用户已停止任务')
    } catch (error) {
      await this.graph.failBeforeLaunch(job.jid,nodeId,key,error instanceof Error ? error.message : String(error))
      throw error
    }
    const prompt='你在执行 AI Workspace 任务 '+job.jid+' 的节点「'+claim.node.title+'」。\n仅在本次目录处理材料。inputs/ 为授权输入，最终文件直接存入 outputs/，事实核对可提交 Markdown。保留引用与不确定项。不要联系他人或自行派工。\n'+instruction+'\n交付位置由工作区分配。请将最终产物直接写在当前目录的 outputs/ 下；步骤说明中出现其他交付路径时，只取文件名。'
    let run: {id:string;protocol?:string}
    try {
      run = claim.node.source === 'bridge' ? await this.bridge.start(claim.node.plannedAgent,prompt,cwd,claim.node.title)
        : await native.start({jid:job.jid,nodeId,cwd,prompt,dispatchKey:key})
    } catch (error) {
      // A lost acknowledgement may hide a live executor. Only verified rejections release the claim.
      if (error instanceof LaunchRejected) await this.graph.failBeforeLaunch(job.jid,nodeId,key,error.message)
      throw error
    }
    const recorded=await this.graph.recordRun(job.jid,nodeId,key,{id:run.id,source:claim.node.source as 'bridge'|'dsh',agent:claim.node.source === 'dsh' ? 'DSH 子代理' : claim.node.plannedAgent,protocol:run.protocol??BRIDGE_PROTOCOL_PENDING})
    if (recorded.status === 'stopping' && recorded.run) await this.stopKnown(job,nodeId,recorded.run,native)
    return run
  }
  refresh(job:BoundWork,native:NativeAdapter):Promise<WorkGraph> {
    const pending=this.collecting.get(job.jid)
    if(pending) return pending
    const operation=this.collect(job,native).finally(()=>this.collecting.delete(job.jid))
    this.collecting.set(job.jid,operation);return operation
  }
  private async recoverBridgeRun(job:BoundWork,node:WorkNode,recent:()=>Promise<RecentBridgeRuns>) {
    const key=dispatchKey(job,node.id,node.attempt)
    if (node.dispatchKey!==key || node.attempt<1) return node
    let cwd: string
    try { cwd=await workPath(job.jobDir,attemptRef(node)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return node; throw error }
    const matches=(await recent()).filter(run=>run.mode==='run' && run.cwd===cwd && run.agent===node.plannedAgent &&
      run.title===node.title.slice(0,200) && Date.parse(run.createdAt)>=Date.parse(node.updatedAt))
    if (matches.length!==1) return node
    return this.graph.recordRun(job.jid,node.id,key,{id:matches[0]!.id,source:'bridge',agent:node.plannedAgent,protocol:BRIDGE_PROTOCOL_PENDING})
  }
  private async collect(job:BoundWork,native:NativeAdapter) {
    let recent: Promise<RecentBridgeRuns> | undefined
    const updates=await Promise.allSettled(Object.values((await this.bound(job)).nodes).map(node =>
      this.collectNode(job,node,native,()=>recent??=this.bridge.recentRuns())))
    const failures=updates.filter(update=>update.status==='rejected')
    if (failures.length) throw failures[0]!.reason
    return this.bound(job)
  }
  private async collectNode(job:BoundWork,node:WorkNode,native:NativeAdapter,recent:()=>Promise<RecentBridgeRuns>) {
    if (node.status==='dispatching' && node.source==='bridge') {
      node=await this.recoverBridgeRun(job,node,recent)
      if (node.status==='stopping' && node.run) {
        await this.stopKnown(job,node.id,node.run,native)
        return
      }
    }
    const run=node.run
    if(!run || !['running','stopping'].includes(node.status)) return
    let report: Awaited<ReturnType<NativeAdapter['inspect']>> | Awaited<ReturnType<LocalAgentBridge['inspect']>>
    try {
      report=run.source==='bridge'?await this.bridge.inspect(run.id):await native.inspect(run.id,join(job.jobDir,attemptRef(node)))
      if ('id' in report && (report.id !== run.id || report.agent !== run.agent)) throw new Error('回执的运行编号或执行者与本步骤不匹配')
    } catch (error) {
      await this.graph.markRunAwaiting(job.jid,node.id,run.id,'执行器状态待核对：'+(error instanceof Error ? error.message : String(error)))
      return
    }
      const protocol='protocol' in report && typeof report.protocol==='string' && ['acp','exec'].includes(report.protocol.toLowerCase()) ? report.protocol : undefined
      if (protocol && [BRIDGE_PROTOCOL_PENDING,'unknown'].includes(run.protocol)) {
        await this.graph.observeRunProtocol(job.jid,node.id,run.id,protocol)
      }
      if(report.status==='running') {
        if (run.awaiting || node.reason) await this.graph.markRunObserved(job.jid,node.id,run.id)
        return
      }
      if (report.status === 'unknown') {
        await this.graph.markRunAwaiting(job.jid,node.id,run.id,report.result || '执行器状态待核对')
        return
      }
      if (node.status === 'stopping') {
        await this.graph.confirmStopped(job.jid,node.id,run.id)
        return
      }
      const artifacts:ArtifactReference[]=[]
      let error=report.error
      // An executor can time out or fail after writing a complete candidate.  Import that
      // candidate for a person/next agent to inspect, but keep this attempt failed until a
      // supervisor explicitly reads and accepts a later result.
      const dir=attemptRef(node)+'/outputs', root=await workPath(job.jobDir,dir)
      for(const file of await readdir(root,{withFileTypes:true})) {
        const type=mime[extname(file.name).toLowerCase()]
        if(!type||!file.isFile()) continue
        const saved=await this.workspace.registerDraft(job,dir+'/'+file.name,node.id+'-'+node.attempt)
        artifacts.push({...saved,mime:type})
      }
      if(report.status==='succeeded') {
        if(!artifacts.length) error='执行者未在 outputs/ 中提交可核对的产物'
      } else if (artifacts.length) {
        error=(error ? error+'；' : '')+'执行失败，但已保留 '+artifacts.length+' 个未验收候选产物供接手核对'
      }
      const outcome={succeeded:report.status==='succeeded' && !!artifacts.length,artifacts,error,outcomeKey:run.source+':'+run.id+':end',actualProtocol:protocol}
      await this.graph.completeNode(job.jid,node.id,run.id,outcome)
  }
  async inspect(job:BoundWork,nodeId:string) {
    const node=(await this.bound(job)).nodes[nodeId]
    if (!node?.artifacts.length) throw new Error('该节点尚无可读的登记产物')
    const results=await Promise.all(node.artifacts.map(async artifact=>{
      const result=await this.workspace.readArtifact(job.jobDir,artifact.ref)
      if(artifact.sha256!==result.sha256) throw new Error('产物已改变，不能按旧版本验收')
      return result
    }))
    if (results.every(result => !result.truncated)) await this.graph.observeArtifacts(job.jid,nodeId,results.map(r=>r.sha256),'已逐文件读回完整内容并核对登记哈希')
    return results
  }
  async deliver(job: BoundWork, finalNodeId: string, evidence: string) {
    const node = (await this.bound(job)).nodes[finalNodeId]
    if (!node?.artifacts.length || node.acceptance?.status !== 'accepted') throw new Error('请先读回并通过最终版本')
    const files = await Promise.all(node.artifacts.map(async file => {
      const path = await workPath(job.jobDir, file.ref)
      if (createHash('sha256').update(await readFile(path)).digest('hex') !== file.sha256) throw new Error('最终验收后的文件发生变化，请重新核对')
      return { ref: file.ref, sha256: file.sha256, path }
    }))
    await this.graph.recordLocalDelivery(job.jid, finalNodeId, files.map(file => file.sha256), evidence)
    // A retry after a workspace error repeats only the missing checkpoint.
    await this.workspace.recordLocalReceipt(job, files)
    await this.graph.confirmLocalReceipt(job.jid)
    return { jid: job.jid, files, evidence }
  }
  /** Stop only the run recorded in the graph, then persist the executor's confirmation. */
  private async stopKnown(job: BoundWork, nodeId: string, run: WorkNode['run'] & {}, native: NativeAdapter) {
    try {
      if (run.source === 'bridge') await this.bridge.cancel(run.id)
      else await native.cancel(run.id)
    } catch { return this.graph.snapshot(job.jid) }
    // A cancel call acknowledges only the request.  A run remains stopping until the
    // executor itself reports a terminal state; refresh() will perform later reconciliation.
    const graph = await this.bound(job)
    const node = graph.nodes[nodeId]
    if (node?.status !== 'stopping' || node.run?.id !== run.id) return graph
    const report = run.source === 'bridge' ? await this.bridge.inspect(run.id) : await native.inspect(run.id,join(job.jobDir,attemptRef(node)))
    if ('id' in report && (report.id !== run.id || !('agent' in report) || report.agent !== run.agent)) throw new Error('停止回执的运行编号或执行者与本步骤不匹配')
    if (report.status === 'running' || report.status === 'unknown') return this.graph.snapshot(job.jid)
    return this.graph.confirmStopped(job.jid, nodeId, run.id)
  }
  async stop(job: BoundWork, nodeId: string | undefined, reason: string, native: NativeAdapter) {
    if (nodeId) {
      const run = await this.graph.requestStop(job.jid, nodeId, reason)
      return this.stopKnown(job,nodeId,run,native)
    }
    // Persist before cancellation: a concurrent dispatch sees graph.halt and cannot create new work.
    const graph = await this.graph.halt(job.jid,reason)
    await Promise.all(Object.values(graph.nodes).filter(node=>node.status==='stopping' && node.run)
      .map(node=>this.stopKnown(job,node.id,node.run!,native)))
    return this.graph.snapshot(job.jid)
  }
  view(graph:WorkGraph):PanelSnapshot {
    const all=Object.values(graph.nodes)
    const pool = this.graph.agents()
    const nodes=all.map(n=>{
      const state = {
        blocked: ['queued','等待前置'], ready: ['queued','待开始'], dispatching: ['running','等待运行回执'],
        running: ['running','执行中'], stopping: ['blocked','停止待确认'], stopped: ['blocked','已停止'],
        succeeded: ['done','执行完成'], failed: ['blocked','执行失败'], superseded: ['returned','已替代'],
      }[n.status]
      const awaiting = n.run?.awaiting ?? (n.reason && graph.events.some(event => event.nodeId === n.id && event.dedupeKey === `awaiting:${n.run?.id}` && event.summary === n.reason) ? n.reason : undefined)
      if (n.status === 'running' && awaiting) state.splice(0,2,'running','待核对')
      if (n.source === 'bridge' && n.status === 'ready' && !pool.some(a=>a.id === n.plannedAgent && a.enabled && a.available)) {
        state.splice(0,2,'blocked','等待可用代理')
      }
      if (n.acceptance?.status === 'returned') state.splice(0,2,'returned','已退回')
      if (n.acceptance?.status === 'accepted') state.splice(0,2,'done','已验收')
      return {id:n.id,title:n.title,description:n.description,source:sourceName[n.source],agent:n.actualAgent||n.plannedAgent,status:state[0]!,
        plannedAgent:n.plannedAgent,actualAgent:n.actualAgent,updatedAt:n.updatedAt,label:state[1]!,
        runId:n.run?.id,protocol:n.actualProtocol,evidence:awaiting||n.reason||n.run?.error||n.acceptance?.evidence,
        history:graph.events.filter(event => event.nodeId === n.id).map(event => event.at+'　'+event.summary),
        artifacts:n.artifacts.map(file => ({ref:file.ref, name:file.name, sha256:file.sha256})),
        output:[...n.artifacts.map(a=>a.name),...(n.previousAttempts ?? []).flatMap(attempt=>attempt.artifacts.map(file=>`第${attempt.attempt}次候选/${file.name}`))].join('、')}
    })
    const edges:PanelSnapshot['edges']=all.flatMap(node=>node.dependencies.map(from=>({from,to:node.id,kind:node.revisionOf?'revision':'normal',label:node.revisionOf?'退回修订':undefined})))
    for(const node of all) for(const previous of node.replacedDependencies||[]) {
      if(!node.dependencies.includes(previous)) edges.push({from:previous,to:node.id,kind:'superseded',label:'原路径已替代'})
    }
    let status = '等待下一步'
    if (all.some(n=>n.status==='running'||n.status==='dispatching')) status='执行中'
    if (all.some(n=>n.status==='failed')) status='执行失败，等待处理'
    if (all.some(n=>n.status==='stopping')) status='停止待确认'
    else if (all.some(n=>n.status==='stopped')) status='已停止'
    if (graph.delivery) status=graph.delivery.confirmedAt?'已在本地交付':'正在登记交付回执'
    if (graph.halt) status=graph.halt.confirmedAt?'已停止':'停止待确认'
    const finalId = graph.delivery?.confirmedAt && graph.events.findLast(event => event.type === 'local_delivery_recorded')?.nodeId
    const finalRefs = new Set(finalId ? graph.nodes[finalId]?.artifacts.map(file => file.ref) : [])
    const files = [...new Map(all.flatMap(n=>[...n.artifacts,...(n.previousAttempts ?? []).flatMap(attempt=>attempt.artifacts)]).map(file=>[file.ref,file])).values()].map(file=>({...file, delivered:finalRefs.has(file.ref)}))
    return {title:graph.title,version:graph.version,status,nodes,edges,history:graph.events.map(e=>e.at+'　'+e.summary),files}
  }
  async listAgents(probe = false) {
    const configured = this.graph.agents()
    const discovered = await this.bridge.list(probe)
    const seen = new Set(discovered.map(agent => agent.id))
    return [
      ...discovered.map(agent => ({ ...agent, enabled: configured.some(entry => entry.id === agent.id && entry.enabled) })),
      ...configured.filter(agent => !seen.has(agent.id)).map(agent => ({ ...agent, available: false })),
    ]
  }
  async setAgent(id: string, enabled: boolean): Promise<void> {
    const candidate = (await this.bridge.list()).find(agent => agent.id === id)
    const known = this.graph.agents().find(agent => agent.id === id)
    const agent = candidate ?? known
    if (!agent || (enabled && !candidate?.available)) throw new Error('本地执行者不可用')
    this.graph.configureAgents([{ ...agent, available: candidate?.available ?? false, enabled }])
  }
  async taskView(job:BoundWork,native?:NativeAdapter,refresh=false):Promise<PanelSnapshot> {
    const graph=await this.graph.findGraph(job.jid)
    if (!graph) return {title:job.title,version:0,status:'等待制定计划',nodes:[],edges:[]}
    if (graph.workRoot!==job.jobDir) throw new Error('该任务图属于另一工作目录')
    if (refresh && !native) throw new Error('刷新执行进度需要所属的主控会话')
    return this.view(refresh && native ? await this.refresh(job,native) : graph)
  }
  async panelUrl(job:BoundWork,native:NativeAdapter) {
    return await this.panel.open(job.jid,()=>this.taskView(job,native,true),{
      listAgents: () => this.listAgents(),
      setAgent:(id,enabled) => this.setAgent(id,enabled),
      readFile:async(ref,sha256)=>{
        const path=await workPath(job.jobDir,ref)
        const bytes=await readFile(path)
        if(createHash('sha256').update(bytes).digest('hex')!==sha256) throw new Error('产物版本已改变')
        return bytes
      },
    })
  }
}
