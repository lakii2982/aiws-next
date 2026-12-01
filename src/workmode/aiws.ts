import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { callStdioTool } from './bridge.ts'

const exec = promisify(execFile)
const envelope = z.object({ok:z.boolean(),result:z.unknown().optional(),error:z.object({message:z.string(),code:z.string().optional()}).optional()})
const opened = z.object({ status:z.literal('opened'), project_id:z.string(),
  project_sources:z.object({items:z.array(z.object({name:z.string(),kind:z.string()}))}).optional(),
  work:z.object({job_id:z.string(),title:z.string(),work_context:z.object({project_brief:z.object({project:z.object({path:z.string()})})}),
  directories:z.array(z.object({project_id:z.string(),work:z.string()}))}) })
const resumed = z.object({
  job_id: z.string(),
  title: z.string(),
  scope: z.object({ project_ids: z.array(z.string()).min(1) }),
  directories: z.array(z.object({ project_id: z.string(), work: z.string() })),
  work_context: z.object({ project_brief: z.object({ project: z.object({path:z.string()}) }).nullish() }).optional(),
})
const choices = z.object({
  status:z.literal('candidates'),
  match:z.enum(['none','ambiguous']),
  reason:z.string(),
  intent:z.string(),
  projects:z.array(z.object({project_id:z.string(),name:z.string(),aliases:z.array(z.string()).optional()}).passthrough()).optional(),
  tasks:z.array(z.object({job_id:z.string(),title:z.string(),project_ids:z.array(z.string()).optional()}).passthrough()).optional(),
  closed_tasks:z.array(z.object({job_id:z.string(),title:z.string(),project_ids:z.array(z.string()).optional()}).passthrough()).optional(),
  has_more_projects:z.boolean().optional(),
}).passthrough()
export interface BoundWork { jid:string; title:string; jobDir:string; projectId:string; projectDir?:string; sources?:string[] }
export interface WorkChoices {
  status:'candidates'
  match:'none'|'ambiguous'
  reason:string
  intent:string
  projects?: {project_id:string;name:string;aliases?:string[]}[]
  tasks?: {job_id:string;title:string;project_ids?:string[]}[]
  closed_tasks?: {job_id:string;title:string;project_ids?:string[]}[]
  has_more_projects?:boolean
}
export type OpenResult = BoundWork | WorkChoices
export interface OpenRequest { sessionId:string; project?:string; jid?:string; intent:string; requestId?:string; newTask?:boolean }

/** Resolve one job-owned item without following links or accepting an absolute or parent path. */
export async function workPath(root:string, item:string, createDirs=false) {
  if (!item || isAbsolute(item) || item.split(/[\\/]/).some(part=>!part || part==='..' || part==='.')) throw new Error('需要任务内相对路径')
  let at=await realpath(root)
  for (const part of item.split(/[\\/]/)) {
    at=join(at,part)
    if (createDirs) await mkdir(at, {mode:0o700}).catch(error=>{if(error.code!=='EEXIST') throw error})
    if ((await lstat(at)).isSymbolicLink()) throw new Error('任务文件路径含符号链接')
  }
  return at
}
function packagedScript() {
  const here=dirname(fileURLToPath(import.meta.url))
  return [resolve(here,'../scripts/work-readback.py'),resolve(here,'../../scripts/work-readback.py')].find(existsSync)
}
/** Uses the public AI Workspace MCP to open a task and register versioned local work. */
export class StandardWorkspace {
  readonly root:string
  readonly launcher:string
  constructor(root=process.env.AIWS_WORKSPACE, launcher=process.env.AIWS_MCP_LAUNCHER) {
    if (!root || !isAbsolute(root)) throw new Error('请将 AIWS_WORKSPACE 设置为已初始化的本地工作区绝对路径')
    this.root=root
    this.launcher=launcher || join(dirname(root),'aiws_core','aiws')
    if (!isAbsolute(this.launcher)) throw new Error('AIWS_MCP_LAUNCHER 需要绝对路径')
  }
  private readonly claims = new Map<string, Promise<{token:string; before:number; revision:number}>>()

  /** Core may require a task lease when a workspace already uses a shared backend. */
  async call(name:string,input:object): Promise<unknown> {
    const args = input as {jid?:string; revision?:number; lease_token?:string}
    if (!args.jid || args.lease_token || !['save_orchestration','checkout_draft','commit_draft','checkpoint_job'].includes(name)) {
      return this.request(name,input)
    }
    const jid = args.jid
    const claimFile = join(process.env.DSH_HOME || join(homedir(),'.dsh'), '.aiws-next-claims',
      createHash('sha256').update(this.root).digest('hex'), createHash('sha256').update(jid).digest('hex')+'.json')
    const existing = await this.savedToken(claimFile)
    try {
      return await this.request(name, existing ? {...input,lease_token:existing} : input)
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('LEASE_REQUIRED · ')) throw error
    }
    let claim = this.claims.get(jid)
    if (!claim) {
      claim = this.claim(jid,claimFile,existing).finally(() => this.claims.delete(jid))
      this.claims.set(jid,claim)
    }
    const lease = await claim
    // Acquiring our own lease advances Core's revision. Never skip any other writer's revision.
    return this.request(name,{...input, lease_token:lease.token, ...(args.revision === lease.before ? {revision:lease.revision} : {})})
  }

  private async savedToken(file: string): Promise<string | undefined> {
    try {
      const data = z.object({token:z.string(),expires:z.number()}).parse(JSON.parse(await readFile(file,'utf8')))
      return data.expires > Date.now()/1000 ? data.token : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async claim(jid: string, file: string, stale: string | undefined) {
    const current = z.object({revision:z.number().int()}).parse(await this.request('get_orchestration',{jid}))
    const fresh = await this.savedToken(file)
    if (fresh && fresh !== stale) return {token:fresh,before:current.revision,revision:current.revision}
    const result = z.object({job_id:z.literal(jid), revision:z.number().int(),
      lease:z.object({token:z.string().min(1),expires:z.number()})}).parse(
      await this.request('claim_job',{jid,owner:'AIWS NEXT 本地工作主控',revision:current.revision,ttl:300}))
    await mkdir(dirname(file),{recursive:true,mode:0o700})
    const temp = file+'.'+randomUUID()+'.tmp'
    await writeFile(temp,JSON.stringify(result.lease),{mode:0o600,flag:'wx'})
    await rename(temp,file)
    return {token:result.lease.token,before:current.revision,revision:result.revision}
  }

  private async request(name:string,input:object) {
    const reply=envelope.parse(await callStdioTool(this.launcher,['--mcp'],name,input,{...process.env,AIWS_WORKSPACE:this.root}))
    if(!reply.ok) throw new Error([reply.error?.code, reply.error?.message || 'AI Workspace 操作失败'].filter(Boolean).join(' · '))
    return reply.result
  }
  async open(r:OpenRequest):Promise<OpenResult> {
    // A controller may receive a speculative new_task from its model before
    // the person has selected a project.  Ask AI Workspace for candidates in
    // that case instead of turning a normal intake step into a tool failure.
    const newTask=Boolean(r.newTask && r.project)
    // The key stays the same when DSH retries this user request after a timeout.
    // It is generated only after a project has been explicitly selected.
    const requestId=newTask ? r.requestId || createHash('sha256')
      .update(['aiws-next',r.sessionId,r.project,r.intent].join('\u0000')).digest('hex') : r.requestId
    const response=await this.call('open_work',{intent:r.intent,project:r.project,jid:r.jid,session_id:r.sessionId,new_task:newTask,request_id:requestId})
    const unresolved=choices.safeParse(response)
    if (unresolved.success) return unresolved.data
    const parsed=opened.safeParse(response)
    if (!parsed.success) throw new Error('AI Workspace 返回了无法识别的接单结果：'+JSON.stringify(response).slice(0,1500))
    const {project_id:projectId,work}=parsed.data
    const dir=work.directories.find(d=>d.project_id===projectId)
    if(!dir) throw new Error('AI Workspace 未返回该项目的工作目录')
    const jobDir=await workPath(this.root,dir.work,true)
    const projectDir=await workPath(this.root,work.work_context.project_brief.project.path)
    const sources=(parsed.data.project_sources?.items || []).filter(item=>item.kind==='file').map(item=>'资料/'+item.name)
    return {jid:work.job_id,title:work.title,jobDir,projectId,projectDir,sources}
  }
  /**
   * Restore only the task that AI Workspace has durably bound to this exact
   * DSH session.  It deliberately does not search recent work: a flow view
   * must never borrow another conversation's graph.
   */
  async resumeSession(sessionId: string, hint?: { jid: string; projectId: string }): Promise<BoundWork | undefined> {
    try {
      const binding = await this.call('resume_session', { session_id: sessionId })
      let parsed = resumed.safeParse(binding)
      if (!parsed.success) {
        const identity = z.object({job_id:z.string()}).safeParse(binding)
        if (identity.success) parsed = resumed.safeParse(await this.call('resume_job',{jid:identity.data.job_id,detail:'full'}))
      }
      if (!parsed.success) throw new Error('AI Workspace 返回的会话绑定缺少任务范围或工作目录')
      const { job_id: jid, title, scope, directories } = parsed.data
      const projectId = hint?.jid === jid && scope.project_ids.includes(hint.projectId) ? hint.projectId
        : scope.project_ids.length === 1 ? scope.project_ids[0] : undefined
      if (!projectId) throw new Error('该任务涉及多个项目，请在主会话选定本次工作的项目')
      const directory = directories.find(item => item.project_id === projectId)
      if (!directory) throw new Error('AI Workspace 当前项目缺少工作目录')
      const contextPath = scope.project_ids.length === 1 ? parsed.data.work_context?.project_brief?.project.path : undefined
      const projectPath = contextPath ?? z.object({path:z.string()}).parse(await this.call('get_project',{project_id:projectId})).path
      return { jid, title, projectId, jobDir: await workPath(this.root, directory.work),
        projectDir: projectPath ? await workPath(this.root, projectPath) : undefined }
    } catch (error) {
      // An unbound session is a normal empty state.  Do not turn a missing
      // durable binding into a global or most-recent-task fallback.
      const bindingFile = createHash('sha256').update(sessionId).digest('hex') + '.json'
      if (error instanceof Error && (error.message.includes('Cannot read ' + bindingFile + ': FileNotFoundError')
        || /(?:session (?:is )?not bound|unknown session)/i.test(error.message))) return undefined
      throw error
    }
  }
  async inputPath(job:BoundWork,ref:string) {
    if (ref.startsWith('资料/') && job.projectDir) return workPath(job.projectDir,ref)
    if (!/^(工作稿|过程材料)\//u.test(ref)) throw new Error('请选择当前项目资料或当前任务登记的工作稿、过程材料')
    return workPath(job.jobDir,ref)
  }
  async readArtifact(jobDir:string, ref:string) {
    const path=await workPath(jobDir,ref)
    const file=await stat(path)
    if (!file.isFile() || file.size>32*1024*1024) throw new Error('只支持任务内 32 MB 以内的文件')
    const data=await readFile(path)
    const sha256=createHash('sha256').update(data).digest('hex')
    const suffix=extname(path).toLowerCase()
    if (['.xlsx','.docx'].includes(suffix)) {
      const script=packagedScript()
      if(!script) throw new Error('缺少 Office 读回组件')
      // Use the same bytes for evidence and hash, even if a worker replaces its candidate meanwhile.
      const child=exec('python3',['-I',script,'-',suffix],{timeout:15000,maxBuffer:512*1024})
      child.child.stdin?.on('error',()=>{})
      child.child.stdin?.end(data)
      const {stdout}=await child
      return {ref,sha256,...z.object({text:z.string(),truncated:z.boolean()}).parse(JSON.parse(stdout))}
    }
    if (!['.md','.txt','.json','.csv'].includes(suffix)) throw new Error('该格式不支持只读内容核验')
    return {ref,sha256,text:data.toString('utf8',0,30000),truncated:data.length>30000}
  }
  /** Mark an actual start without changing a plan-only task or overriding a person's blocked/review decision. */
  async beginExecution(job: BoundWork): Promise<void> {
    for (let attempt=0; attempt<3; attempt++) {
      const current = z.object({status:z.string(),revision:z.number()}).parse(await this.call('resume_job',{jid:job.jid}))
      if (['cancelled','completed'].includes(current.status)) throw new Error('该任务已结束，不能继续派工')
      if (current.status !== 'new') return
      try {
        await this.call('checkpoint_job',{jid:job.jid,revision:current.revision,patch:{status:'in_progress'}})
        return
      } catch (error) {
        if (attempt===2 || !(error instanceof Error) || !/revision changed/i.test(error.message)) throw error
      }
    }
  }
  async recordLocalReceipt(job: BoundWork, files: { ref: string; sha256: string }[]) {
    const receipt = 'DSH 主会话本地交付 ' + files.map(file => file.ref + ' SHA-256=' + file.sha256).join('，')
    const resumed = z.object({ revision: z.number(), completed: z.array(z.string()), status: z.string() })
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = resumed.parse(await this.call('resume_job', { jid: job.jid, detail: 'full' }))
      if (current.completed.includes(receipt)) return
      if (current.status === 'new') { await this.beginExecution(job); continue }
      if (['cancelled','completed'].includes(current.status)) throw new Error('已归档或取消的任务不能登记新交付')
      try {
        await this.call('checkpoint_job', { jid: job.jid, revision: current.revision,
          patch: { completed: [...current.completed, receipt], ...(current.status === 'in_progress' ? {status:'review'} : {}) } })
        return
      } catch (error) {
        if (attempt === 2 || !(error instanceof Error) || !/revision changed/i.test(error.message)) throw error
      }
    }
    throw new Error('任务状态持续变化，本次交付回执尚未登记，请重试')
  }
  /** Host-only import of worker-produced bytes, with versioned names and standard AIWS revision checks. */
  async registerDraft(job:BoundWork,ref:string,version:string) {
    if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(version)) throw new Error('无效的产物版本')
    const file=await workPath(job.jobDir,ref)
    if (!(await stat(file)).isFile() || (await stat(file)).size>32*1024*1024) throw new Error('不支持的文件大小')
    const bytes=await readFile(file), sha256=createHash('sha256').update(bytes).digest('hex')
    const name=version+'-'+basename(ref)
    const relativeDraft=join('工作稿',name)
    const draft=join(job.jobDir,relativeDraft)
    let create=true
    if(existsSync(draft)) {
      const current=await workPath(job.jobDir,relativeDraft)
      if(createHash('sha256').update(await readFile(current)).digest('hex')!==sha256) throw new Error('该版本的文件已经存在，内容不同')
      create=false
    }
    const checkout=z.object({copy_id:z.string(),path:z.string()}).parse(await this.call('checkout_draft',{jid:job.jid,project_id:job.projectId,name,create}))
    const copy=await workPath(this.root,checkout.path)
    await writeFile(copy,bytes)
    const committed=z.object({path:z.string(),hash:z.string()}).parse(await this.call('commit_draft',{jid:job.jid,copy_id:checkout.copy_id}))
    if(committed.hash!==sha256 || await workPath(this.root,committed.path)!==draft) throw new Error('登记后的文件位置或哈希不符')
    return {ref:relative(job.jobDir,draft).split(sep).join('/'),sha256,name}
  }
}
