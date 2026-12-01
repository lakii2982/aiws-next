import { lstat, mkdtemp, mkdir, realpath, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ensureJobDirectory, StandardWorkspace, workPath } from '../../src/workmode/aiws.ts'

describe('工作主控的只读核对',()=>{
  it('计算同一文件的哈希和内容，并限制在已绑定的任务内',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ws-read-'))
    try{
      const workspace=new StandardWorkspace(root,join(root,'aiws'))
      const folder=await workPath(root,'工作稿',true)
      await writeFile(join(folder,'备忘.md'),'会议记录')
      expect(await workspace.readArtifact(root,'工作稿/备忘.md')).toMatchObject({text:'会议记录',sha256:expect.stringMatching(/^[a-f0-9]{64}$/)})
      await expect(workspace.readArtifact(root,'../其他任务')).rejects.toThrow()
      await mkdir(join(root,'旁边'))
      await symlink(join(root,'旁边'),join(folder,'链接'))
      await expect(workPath(root,'工作稿/链接/任意.md')).rejects.toThrow('符号链接')
    }finally{await rm(root,{recursive:true,force:true})}
  })

  it('把未确认的项目返回为候选，不把它作为异常或创建任务',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ws-intake-'))
    try {
      const workspace=new StandardWorkspace(root,join(root,'aiws'))
      const call=vi.spyOn(workspace,'call').mockResolvedValue({
        status:'candidates', match:'none', reason:'no_project', intent:'整理本周事项',
        created:{project:false,task:false},
        projects:[{project_id:'PRJ-0001',name:'青瞳',aliases:['qingtong']}],
      })
      await expect(workspace.open({sessionId:'chat-1',intent:'整理本周事项',newTask:true})).resolves.toMatchObject({
        status:'candidates', reason:'no_project', projects:[{project_id:'PRJ-0001',name:'青瞳'}],
      })
      expect(call).toHaveBeenCalledWith('open_work',expect.objectContaining({new_task:false,request_id:undefined}))
    } finally { await rm(root,{recursive:true,force:true}) }
  })

  it('在项目已经确认后为同一项新工作生成稳定的幂等请求号',async()=>{
    const root=await mkdtemp(join(tmpdir(),'ws-intake-key-'))
    try {
      const workspace=new StandardWorkspace(root,join(root,'aiws'))
      const call=vi.spyOn(workspace,'call').mockResolvedValue({
        status:'candidates', match:'none', reason:'no_task', intent:'整理本周事项',
        created:{project:false,task:false}, projects:[{project_id:'PRJ-0001',name:'青瞳'}],
      })
      await workspace.open({sessionId:'chat-1',project:'PRJ-0001',intent:'整理本周事项',newTask:true})
      await workspace.open({sessionId:'chat-1',project:'PRJ-0001',intent:'整理本周事项',newTask:true})
      const first=(call.mock.calls[0]![1] as {request_id:string}).request_id
      const second=(call.mock.calls[1]![1] as {request_id:string}).request_id
      expect(first).toMatch(/^[a-f0-9]{64}$/)
      expect(second).toBe(first)
    } finally { await rm(root,{recursive:true,force:true}) }
  })
  it.each(['regular', 'compact', 'minimal', 'multi-project'] as const)('opens and restores a %s Core brief without creating material or a second job', async form => {
    const root = await mkdtemp(join(tmpdir(),'ws-core-brief-'))
    try {
      const path = '项目/试用'
      const pid = 'PRJ-0008', jid = 'JOB-0001'
      const dir = {project_id:pid,work:path+'/工作/'+jid}
      await mkdir(join(root,path,'工作'),{recursive:true})
      const workspace = new StandardWorkspace(root,join(root,'aiws'))
      const detail = {job_id:jid,title:'办公试用',scope:{project_ids: form === 'multi-project' ? ['PRJ-0002','PRJ-0003',pid] : [pid]}, directories:[dir]}
      const compact = {job_id:jid, status:'new', revision:1, brief_budget:{limit:16384},expand:{operation:'resume_job',jid,detail:'full'}}
      const brief = form === 'regular' ? {...detail, work_context:{project_brief:{project:{path}}}} :
        form === 'minimal' ? compact : {...compact, ...detail, directories:form === 'multi-project' ? [] : [dir]}
      const calls = vi.spyOn(workspace,'call').mockImplementation(async (name,args) => {
        if (name === 'open_work') return {status:'opened',match:'unique',project_id:pid,work:brief,
          session_binding:{session_id:'fixture',jid,state:'bound'},project_sources:{items:[{kind:'file',name:'纪要.md'}]}}
        if (name === 'resume_session') return brief
        if (name === 'resolve_job' && (args as {jid:string}).jid === jid) return {match:'unique',task:detail}
        if (name === 'get_project' && (args as {project_id:string}).project_id === pid) return {project_id:pid,path}
        throw new Error('unexpected call '+name)
      })
      const expected = {jid, projectId:pid, projectDir:await realpath(join(root,path)), jobDir:join(await realpath(root),dir.work)}
      await expect(workspace.open({sessionId:'fixture',project:pid,intent:'整理事项',newTask:true})).resolves.toMatchObject({...expected,sources:['资料/纪要.md']})
      await expect(workspace.resumeSession('fixture',{jid,projectId:pid})).resolves.toMatchObject(expected)
      expect(calls.mock.calls.filter(([name]) => name === 'open_work')).toHaveLength(1)
      await expect(lstat(expected.jobDir)).rejects.toMatchObject({code:'ENOENT'})
      await ensureJobDirectory(expected.jobDir)
      expect((await lstat(expected.jobDir)).isDirectory()).toBe(true)
    } finally { await rm(root,{recursive:true,force:true}) }
  })

  it('refuses a different session, task or project and does not print a raw business payload', async () => {
    const workspace = new StandardWorkspace('/unused','/unused/aiws')
    const call = vi.spyOn(workspace,'call')
    const request = {sessionId:'here',jid:'JOB-0001',intent:'整理'}
    const opened = {status:'opened',project_id:'PRJ-0008',work:{job_id:request.jid}}
    call.mockResolvedValueOnce({...opened,session_binding:{session_id:'elsewhere',jid:request.jid,state:'bound'}})
    await expect(workspace.open(request)).rejects.toThrow('会话绑定不一致')
    call.mockResolvedValueOnce({...opened,work:{job_id:'JOB-0002'}})
    await expect(workspace.open(request)).rejects.toThrow('任务号与请求不一致')
    call.mockResolvedValueOnce(opened).mockResolvedValueOnce({match:'unique',task:{
      job_id:request.jid,title:'内部材料',scope:{project_ids:['PRJ-0002']},directories:[{project_id:'PRJ-0008',work:'wrong'}]}})
    await expect(workspace.open(request)).rejects.toThrow('任务不属于所选项目')
    call.mockResolvedValueOnce({status:'opened',intent:'内部材料'})
    await expect(workspace.open(request)).rejects.toThrow(/^接单回包缺少有效字段（project_id、work）/)
  })
  it('claims only when Core requires it, preserves concurrent revisions and never exposes an ownership token to the model', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aiws-claim-'))
    vi.stubEnv('DSH_HOME',root)
    try {
      const workspace = new StandardWorkspace(root,join(root,'aiws'))
      const calls: {name:string;args:Record<string,unknown>}[] = []
      vi.spyOn(workspace as unknown as {request(name:string,args:Record<string,unknown>):Promise<unknown>},'request')
        .mockImplementation(async (name,args) => {
          calls.push({name,args})
          if (name === 'get_orchestration') return {revision:8}
          if (name === 'claim_job') return {job_id:'JOB-1', revision:9, lease:{token:'fixture-claim',expires:Date.now()/1000+300}}
          if (!args.lease_token) throw new Error('LEASE_REQUIRED · Claim required')
          return {ok:true}
        })
      expect(await workspace.call('save_orchestration',{jid:'JOB-1',revision:7,plan:{}})).toEqual({ok:true})
      expect(calls.at(-1)?.args).toMatchObject({revision:7,lease_token:'fixture-claim'})
      await workspace.call('checkout_draft',{jid:'JOB-1'})
      expect(calls.filter(c=>c.name === 'claim_job')).toHaveLength(1)
      expect(calls.at(-1)?.args).toMatchObject({lease_token:'fixture-claim'})
    } finally { vi.unstubAllEnvs(); await rm(root,{recursive:true,force:true}) }
  })

})
