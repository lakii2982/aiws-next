import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { StandardWorkspace, workPath } from '../../src/workmode/aiws.ts'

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
})
