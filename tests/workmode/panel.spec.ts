import { afterEach, describe, expect, it } from 'vitest'
import { WorkPanel, type PanelSnapshot } from '../../src/workmode/panel.ts'

const sample=(title:string):PanelSnapshot=>({title,version:1,status:'执行中',nodes:[{id:'start',title:'读材料',agent:'DSH',source:'DSH 子代理',status:'running',label:'执行中'}],edges:[]})
const opened:WorkPanel[]=[]
afterEach(()=>{for(const panel of opened.splice(0)) panel.close()})
describe('工作主控实时任务图',()=>{
  it('从只读链接获取本任务的最新版本，并隔离另一任务与未授权请求',async()=>{
    const panel=new WorkPanel();opened.push(panel)
    let task=sample('周会材料')
    const a=new URL(await panel.open('JOB-0001',()=>task))
    const b=new URL(await panel.open('JOB-0002',()=>sample('场地比选')))
    const api=new URL('/api/task',a),get=(ticket:URL)=>fetch(api,{headers:{Authorization:'Bearer '+ticket.hash.slice(1)}})
    expect((await fetch(api)).status).toBe(403)
    expect((await get(a)).status).toBe(200)
    task={...task,status:'待验收',version:2}
    expect(await (await get(a)).json()).toMatchObject({jid:'JOB-0001',version:2,status:'待验收'})
    expect(await (await get(b)).json()).toMatchObject({jid:'JOB-0002',version:1})
    expect((await fetch(new URL('/live.js',a))).status).toBe(200)
    expect(await (await fetch(new URL('/',a))).text()).toContain('flowViewport')
  })
  it('代理设置需显式操作和本机凭据，只提供登记在本任务的文件',async()=>{
    const panel=new WorkPanel();opened.push(panel)
    let enabled=false, reads=0
    const digest='a'.repeat(64)
    const a=new URL(await panel.open('JOB-1',()=>({...sample('测试'),files:[{ref:'工作稿/版本.xlsx',name:'版本.xlsx',sha256:digest}]}),{
      listAgents:async()=>[{id:'kimi',name:'Kimi',available:true,enabled,protocol:'acp'}],
      setAgent:async(_,value)=>{enabled=value},readFile:async()=>{reads++;return Buffer.from('测试')},
    }))
    const post=(path:string,body:object,origin=a.origin)=>fetch(new URL(path,a),{method:'POST',headers:{Authorization:'Bearer '+a.hash.slice(1),Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)})
    expect((await post('/api/agents',{id:'kimi',enabled:true},'https://example.invalid')).status).toBe(403)
    expect(enabled).toBe(false)
    expect((await post('/api/agents',{id:'kimi',enabled:true})).status).toBe(200)
    expect(enabled).toBe(true)
    expect((await post('/api/file',{ref:'其他任务/版本.xlsx',sha256:digest})).status).toBe(404)
    expect(reads).toBe(0)
    expect(await (await post('/api/file',{ref:'工作稿/版本.xlsx',sha256:digest})).text()).toBe('测试')
  })
})
