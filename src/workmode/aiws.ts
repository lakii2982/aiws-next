import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { z } from 'zod'
import { callStdioTool } from './bridge.ts'

const exec = promisify(execFile)
const envelope = z.object({ok:z.boolean(),result:z.unknown().optional(),error:z.object({message:z.string()}).optional()})
const opened = z.object({ status:z.literal('opened'), project_id:z.string(),
  project_sources:z.object({items:z.array(z.object({name:z.string(),kind:z.string()}))}).optional(),
  work:z.object({job_id:z.string(),title:z.string(),work_context:z.object({project_brief:z.object({project:z.object({path:z.string()})})}),
  directories:z.array(z.object({project_id:z.string(),work:z.string()}))}) })
export interface BoundWork { jid:string; title:string; jobDir:string; projectId:string; projectDir?:string; sources?:string[] }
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
  async call(name:string,input:object) {
    const reply=envelope.parse(await callStdioTool(this.launcher,['--mcp'],name,input,{...process.env,AIWS_WORKSPACE:this.root}))
    if(!reply.ok) throw new Error(reply.error?.message || 'AI Workspace 操作失败')
    return reply.result
  }
  async open(r:OpenRequest):Promise<BoundWork> {
    if (r.newTask && (!r.project || !r.requestId)) throw new Error('新任务需要已确认项目和稳定的请求号')
    const response=await this.call('open_work',{intent:r.intent,project:r.project,jid:r.jid,session_id:r.sessionId,new_task:r.newTask??false,request_id:r.requestId})
    const parsed=opened.safeParse(response)
    if (!parsed.success) throw new Error('请先确认项目或任务：'+JSON.stringify(response).slice(0,1500))
    const {project_id:projectId,work}=parsed.data
    const dir=work.directories.find(d=>d.project_id===projectId)
    if(!dir) throw new Error('AI Workspace 未返回该项目的工作目录')
    const jobDir=await workPath(this.root,dir.work,true)
    const projectDir=await workPath(this.root,work.work_context.project_brief.project.path)
    const sources=(parsed.data.project_sources?.items || []).filter(item=>item.kind==='file').map(item=>'资料/'+item.name)
    return {jid:work.job_id,title:work.title,jobDir,projectId,projectDir,sources}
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
  async recordLocalReceipt(job: BoundWork, files: { ref: string; sha256: string }[]) {
    const receipt = 'DSH 主会话本地交付 ' + files.map(file => file.ref + ' SHA-256=' + file.sha256).join('，')
    const resumed = z.object({ revision: z.number(), completed: z.array(z.string()), status: z.string() })
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = resumed.parse(await this.call('resume_job', { jid: job.jid, detail: 'full' }))
      if (current.completed.includes(receipt)) return
      if (['cancelled','completed'].includes(current.status)) throw new Error('已归档或取消的任务不能登记新交付')
      try {
        await this.call('checkpoint_job', { jid: job.jid, revision: current.revision,
          patch: { completed: [...current.completed, receipt] } })
        return
      } catch (error) {
        if (attempt === 2 || !(error instanceof Error) || !/revision changed/i.test(error.message)) throw error
      }
    }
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
